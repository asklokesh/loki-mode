'use strict';

/**
 * Loki Mode Audit Cross-Link (P3-9 unification).
 *
 * Anchors the run manifest (.loki/loki-run.json, written by the removed
 * legacy loop, so only older runs have one) into the agent audit chain
 * (src/audit/log.js, <project>/.loki/audit/audit.jsonl) as an
 * `audit_manifest_link` record, and verifies that anchor
 * (`loki audit link-manifest`, `loki audit verify-manifest`).
 *
 * The unified dashboard-chain verifier (crossLink, verifyUnified,
 * writeWitness) that read dashboard/audit.py's chain was removed: nothing
 * called it, and nothing writes that chain any more.
 */

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var { AuditLog } = require('./log');

var CROSSLINK_ACTION = 'audit_crosslink';
var MANIFEST_LINK_ACTION = 'audit_manifest_link';
var MANIFEST_FILE = 'loki-run.json';
var WITNESS_FILE = 'witness.jsonl';

/**
 * Resolve the path to the run manifest (bill-of-materials) at
 * <project>/.loki/loki-run.json. Its writer was the former autonomy/run.sh
 * (removed in v11.232.0), so only manifests from older runs exist. Override via
 * opts.manifestPath for tests / non-standard layouts (mirrors the
 * explicit-override idiom used by witnessFile / dashboardAuditDir).
 */
function defaultManifestPath(opts) {
  opts = opts || {};
  if (opts.manifestPath) return opts.manifestPath;
  return path.join((opts.projectDir || process.cwd()), '.loki', MANIFEST_FILE);
}

/**
 * Hash the manifest exactly as the former run.sh _loki_sha256 did: sha256 over the
 * raw file BYTES. We deliberately do NOT JSON.parse-then-re-stringify
 * (that would diverge from the on-disk bytes and be fragile
 * to formatting). We additionally best-effort parse the bytes only to lift
 * the manifest `schema` field into anchor metadata; a malformed manifest
 * still hashes its bytes and records schema:null rather than aborting.
 *
 * @returns {object} { present, sha256, schema } -- present:false when the
 *   file is absent (no fabricated hash).
 */
function hashManifest(manifestPath) {
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return { present: false, sha256: null, schema: null };
  }
  var buf = fs.readFileSync(manifestPath);
  var sha = crypto.createHash('sha256').update(buf).digest('hex');
  var schema = null;
  try {
    var parsed = JSON.parse(buf.toString('utf8'));
    if (parsed && typeof parsed.schema === 'string') schema = parsed.schema;
  } catch (_) { /* malformed manifest: hash bytes anyway, schema stays null */ }
  return { present: true, sha256: sha, schema: schema };
}

/**
 * Link the run manifest (loki-run.json, the build bill-of-materials) into
 * the agent audit chain so the manifest becomes hash-chained and
 * verifiable against the evidence chain.
 *
 * The manifest already embeds sha256 hashes of the evidence files
 * (test_results, coverage, ...) computed by its writer. By recording the
 * manifest's OWN byte-hash as an `audit_manifest_link` entry, the anchor
 * is protected by the agent chain's hash linkage, and the evidence hashes
 * inside the manifest become transitively hash-chained (mutating the
 * manifest to point at different evidence changes its byte-hash, which no
 * longer matches the anchored hash; mutating the anchor breaks chain
 * verification). We hash the manifest itself only -- we do NOT re-hash the
 * evidence files here (the writer already did, and the manifest pins them).
 *
 * HONEST behavior:
 *   - Manifest absent  -> no-op, returns { linked:false, present:false }.
 *     No fabricated link is recorded.
 *   - Manifest present -> hash recorded as an anchor; returns
 *     { linked:true, present:true, anchor, manifestSha256, ... }.
 *
 * Note: this records tamper-EVIDENCE (in-place edits are detected), not
 * tamper-PROOF against a full downstream chain rewrite -- that is what
 * writeWitness (external witness) is for.
 *
 * NOT auto-invoked by any run. The live caller is the on-demand
 * `loki audit link-manifest` command in autonomy/loki, which calls
 * audit.linkManifest({ projectDir }) through node.
 *
 * @param {object} [opts]
 * @param {string} [opts.projectDir]   project dir for the agent log + manifest
 * @param {string} [opts.logDir]       explicit agent log dir (tests)
 * @param {string} [opts.manifestPath] explicit manifest path (tests)
 * @param {string} [opts.who]          actor recorded on the anchor
 * @returns {object}
 */
function linkManifest(opts) {
  opts = opts || {};
  var manifestPath = defaultManifestPath(opts);
  var h = hashManifest(manifestPath);
  if (!h.present) {
    return {
      linked: false, present: false, manifestPath: manifestPath,
      reason: 'run manifest absent (no-op)',
    };
  }
  var log = new AuditLog(opts);
  var anchor = log.record({
    who: opts.who || 'audit-manifest-link',
    what: MANIFEST_LINK_ACTION,
    where: manifestPath,
    why: 'link run manifest (bill-of-materials) into agent audit chain',
    metadata: {
      manifestPath: manifestPath,
      manifestSha256: h.sha256,
      manifestSchema: h.schema,
    },
  });
  log.flush();
  log.destroy();
  return {
    linked: true, present: true, manifestPath: manifestPath,
    manifestSha256: h.sha256, manifestSchema: h.schema, anchor: anchor,
  };
}

/**
 * Read the witnessed agent-chain high-water mark.
 *
 * The witness file (witness.jsonl) records, on each append, the agent
 * chain's `agentEntries` count at witness time. Because the file is
 * append-only and the agent chain only grows, the MAX recorded
 * `agentEntries` is a lower bound on how long the agent chain has ever
 * legitimately been. If the live chain is now SHORTER than that, the
 * trailing portion of the chain was truncated -- which a bare
 * verifyChain() (genesis-to-tip linkage with no count anchor) cannot
 * detect, because a truncated prefix re-links cleanly.
 *
 * @returns {object} { present, highWater } -- highWater:0 and
 *   present:false when no witness file / no usable counts exist.
 */
/**
 * Reconcile every witnessed agent tip against the CURRENT chain.
 *
 * Why this exists, measured: the agent chain hash is unkeyed over public
 * fields from a constant genesis (log.js:16,127-134), so anyone who can write
 * the log can recompute a fully consistent chain over invented history --
 * verifyChain() returns valid:true for it. A witness pins what the tip really
 * was at a point in time, which is the one thing the forger cannot retroactively
 * change once it has left the machine. See docs/AUDIT-CHAIN-THREAT-MODEL.md.
 *
 * Before this, writeWitness recorded that tip and NOTHING ever compared it to
 * the live chain: verifyWitnessFile only checks the witness file's own
 * monotonicity. A witness nobody reconciles is not a control.
 *
 * The comparison must be PREFIX-based, not tip-equality: the chain legitimately
 * grows after a witness is taken, so a differing live tip is normal. What is
 * NOT normal is entry N of the current chain hashing differently than when a
 * witness saw N entries. That is a rewrite of already-witnessed history.
 *
 * Honest states, never collapsed:
 *   checked   - at least one witness was reconciled against the chain
 *   no_records- no witness file, or none carrying a usable tip. NOT a pass.
 *   unreadable- the chain or witness file could not be read. NOT a pass.
 *
 * @returns {{state:string, valid:boolean, witnessesChecked:number,
 *            rewrittenAt:(number|null), reason:(string|undefined)}}
 */
function reconcileWitnessedPrefix(opts) {
  opts = opts || {};
  var witnessFile = opts.witnessFile ||
    path.join((opts.projectDir || process.cwd()), '.loki', 'audit', WITNESS_FILE);

  if (!fs.existsSync(witnessFile)) {
    return { state: 'no_records', valid: true, witnessesChecked: 0,
      rewrittenAt: null,
      reason: 'no witness file; witnessed-prefix reconciliation did not run' };
  }

  var records = [];
  try {
    var content = fs.readFileSync(witnessFile, 'utf8').trim();
    if (!content) {
      return { state: 'no_records', valid: true, witnessesChecked: 0,
        rewrittenAt: null, reason: 'witness file is empty' };
    }
    var lines = content.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var rec;
      try { rec = JSON.parse(lines[i]); } catch (_) { continue; }
      if (rec && typeof rec.agentEntries === 'number' &&
          typeof rec.agentTipHash === 'string' && rec.agentTipHash) {
        records.push(rec);
      }
    }
  } catch (e) {
    return { state: 'unreadable', valid: false, witnessesChecked: 0,
      rewrittenAt: null,
      reason: 'witness file unreadable: ' + String((e && e.message) || e) };
  }

  if (records.length === 0) {
    return { state: 'no_records', valid: true, witnessesChecked: 0,
      rewrittenAt: null,
      reason: 'witness file carries no usable agent tip' };
  }

  var entries;
  try {
    var log = new AuditLog(opts);
    entries = log.readEntries();
    log.destroy();
  } catch (e) {
    return { state: 'unreadable', valid: false, witnessesChecked: 0,
      rewrittenAt: null,
      reason: 'agent chain unreadable: ' + String((e && e.message) || e) };
  }

  var checked = 0;
  for (var j = 0; j < records.length; j++) {
    var r = records[j];
    var n = r.agentEntries;
    if (n <= 0) continue;
    // Fewer entries than were witnessed is truncation of witnessed history.
    if (entries.length < n) {
      return { state: 'checked', valid: false, witnessesChecked: checked,
        rewrittenAt: entries.length,
        reason: 'audit chain has ' + entries.length + ' entries but a witness ' +
          'recorded ' + n + '; witnessed history was truncated' };
    }
    // Entry n-1 is the tip AS WITNESSED. Its stored hash must still match.
    var atWitness = entries[n - 1];
    var liveHash = atWitness && atWitness.hash;
    if (liveHash !== r.agentTipHash) {
      return { state: 'checked', valid: false, witnessesChecked: checked,
        rewrittenAt: n,
        reason: 'entry ' + n + ' hashes ' + String(liveHash).slice(0, 16) +
          '... but a witness recorded ' + String(r.agentTipHash).slice(0, 16) +
          '...; witnessed history was rewritten' };
    }
    checked++;
  }

  if (checked === 0) {
    return { state: 'no_records', valid: true, witnessesChecked: 0,
      rewrittenAt: null,
      reason: 'no witness recorded a positive entry count' };
  }
  return { state: 'checked', valid: true, witnessesChecked: checked,
    rewrittenAt: null };
}

function witnessAgentHighWater(opts) {
  opts = opts || {};
  var witnessFile = opts.witnessFile ||
    path.join((opts.projectDir || process.cwd()), '.loki', 'audit', WITNESS_FILE);
  if (!fs.existsSync(witnessFile)) {
    return { present: false, highWater: 0, witnessFile: witnessFile };
  }
  var content = fs.readFileSync(witnessFile, 'utf8').trim();
  if (!content) return { present: false, highWater: 0, witnessFile: witnessFile };
  var lines = content.split('\n');
  var high = 0;
  var sawCount = false;
  for (var i = 0; i < lines.length; i++) {
    var rec;
    try { rec = JSON.parse(lines[i]); } catch (_) { continue; }
    if (rec && typeof rec.agentEntries === 'number') {
      sawCount = true;
      if (rec.agentEntries > high) high = rec.agentEntries;
    }
  }
  return { present: sawCount, highWater: high, witnessFile: witnessFile };
}

/**
 * Verify the run-manifest link against the evidence chain.
 *
 * Composes THREE checks (mirroring verifyUnified rather than a bare disk-vs
 * -recorded compare):
 *   1. Agent chain integrity (AuditLog.verifyChain()). This catches an
 *      edit to the ANCHOR entry itself (e.g. someone rewrites the recorded
 *      manifestSha256), not just an edit to the manifest file.
 *   2. Manifest reconciliation: re-hash the on-disk manifest and require
 *      it to equal the hash recorded by the MOST RECENT manifest-link
 *      anchor. A mutated manifest no longer matches -> tamper detected.
 *   3. Trailing-truncation detection via the append-only witness file.
 *      verifyChain() validates previousHash linkage from genesis with NO
 *      count anchor, so an attacker who edits .loki/loki-run.json AND
 *      truncates .loki/audit/audit.jsonl to drop the trailing
 *      manifest-link anchor leaves a SHORTER but internally-consistent
 *      chain that verifies clean (and reports present:false, which a
 *      caller must NOT read as a pass). We cross-check the witness file's
 *      recorded agentEntries high-water mark against the live chain
 *      length: if the chain is now shorter than a previously-witnessed
 *      count, the trail was truncated and we return valid:false with
 *      truncationSuspected:true.
 *
 * HONEST empty cases (distinguishable from a real pass via `present` and
 * `truncationSuspected`):
 *   - No anchor recorded yet -> { present:false, ... }. valid is true ONLY
 *     when no witness exists or the chain still meets the witnessed
 *     high-water mark; a witnessed-then-truncated chain reports
 *     valid:false + truncationSuspected:true even on this absent-anchor
 *     path, so an absent anchor can never be silently read as verified.
 *   - Anchor exists but the manifest file is now gone -> manifest.valid
 *     is false (the pinned manifest is missing/cannot be reconciled).
 *
 * @param {object} [opts] projectDir / logDir / manifestPath as linkManifest.
 * @returns {object} { valid, present, truncationSuspected, chain, manifest, witness }
 */
function verifyManifestLink(opts) {
  opts = opts || {};
  var manifestPath = defaultManifestPath(opts);

  var log = new AuditLog(opts);
  var chain = log.verifyChain();
  var entries = log.readEntries();
  log.destroy();

  // Trailing-truncation guard: compare the live chain length against the
  // highest agentEntries count any witness ever recorded. A shrink means
  // the chain was truncated below a point it provably once reached.
  var hw = witnessAgentHighWater(opts);
  var chainLen = typeof chain.entries === 'number' ? chain.entries : entries.length;
  var truncationSuspected = hw.present && chainLen < hw.highWater;
  var witnessInfo = {
    present: hw.present,
    witnessedHighWater: hw.highWater,
    currentChainLength: chainLen,
    truncationSuspected: truncationSuspected,
  };

  var anchors = entries.filter(function (e) {
    return e.what === MANIFEST_LINK_ACTION;
  });

  if (anchors.length === 0) {
    return {
      valid: !!chain.valid && !truncationSuspected,
      present: false,
      truncationSuspected: truncationSuspected,
      chain: chain,
      witness: witnessInfo,
      manifest: {
        present: false,
        valid: !truncationSuspected,
        reason: truncationSuspected
          ? 'audit chain truncated below witnessed length ' + hw.highWater +
            ' (current ' + chainLen + '); manifest-link anchor may have been ' +
            'dropped by trailing-truncation -- absent anchor is NOT a pass'
          : 'no manifest-link anchor recorded',
      },
    };
  }

  // Most recent anchor pins the current manifest state.
  var anchor = anchors[anchors.length - 1];
  var pinned = (anchor.metadata && anchor.metadata.manifestSha256) || null;

  var current = hashManifest(manifestPath);
  var manifest = {
    present: true,
    valid: true,
    manifestPath: manifestPath,
    pinnedSha256: pinned,
    currentSha256: current.sha256,
    anchorSeq: anchor.seq,
    error: null,
  };

  if (!current.present) {
    manifest.valid = false;
    manifest.error = 'manifest pinned by anchor seq ' + anchor.seq +
      ' is missing on disk';
  } else if (current.sha256 !== pinned) {
    manifest.valid = false;
    manifest.error = 'manifest hash mismatch at anchor seq ' + anchor.seq +
      ' (manifest tampered after linking)';
  }

  return {
    valid: !!chain.valid && manifest.valid && !truncationSuspected,
    present: true,
    truncationSuspected: truncationSuspected,
    chain: chain,
    witness: witnessInfo,
    manifest: manifest,
  };
}

module.exports = {
  linkManifest: linkManifest,
  verifyManifestLink: verifyManifestLink,
  witnessAgentHighWater: witnessAgentHighWater,
  reconcileWitnessedPrefix: reconcileWitnessedPrefix,
  hashManifest: hashManifest,
  defaultManifestPath: defaultManifestPath,
  CROSSLINK_ACTION: CROSSLINK_ACTION,
  MANIFEST_LINK_ACTION: MANIFEST_LINK_ACTION,
};
