'use strict';

/**
 * Loki Mode Policy Engine - Core Evaluation Engine
 *
 * Loads policies from .loki/policies.json (primary) or .loki/policies.yaml (fallback).
 * Evaluates policies synchronously at enforcement points:
 *   - pre_execution: before agent actions
 *   - pre_deployment: before deployment
 *   - resource: token/provider constraints
 *   - data: secret/PII scanning
 *
 * Performance target: < 10ms per evaluation (synchronous, no I/O during eval).
 * File I/O only on init and reload (watched via fs.watchFile).
 *
 * When no policy file exists: all evaluations return ALLOW with zero overhead.
 *
 * decide() wraps evaluate() and also returns a decision record (action, scope
 * matched, rule matched, result, inputs, policy file revision, id) that callers
 * emit as a policy.decided event. A require_approval decision whose id has a
 * recorded approval (.loki/policy/approvals.jsonl) is lifted to allow; an
 * approval never lifts a deny.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const childProcess = require('child_process');
const { Decision, evaluateRule, scanContent, validatePreExecution,
  validatePreDeployment, validateResource, validateData,
  validateApprovalGate, validateAutonomy, validateRule, allowedActions, RULE_EVALUATORS,
  NAMED_ONLY_ACTIONS, SCOPE_KEYS, AUTONOMY_ACTION_KEYS, SECRET_PATTERNS } = require('./types');

const RESULT_OF = { ALLOW: 'allow', DENY: 'deny', REQUIRE_APPROVAL: 'require_approval' };
const RANK = { allow: 0, require_approval: 1, deny: 2 };

/** JSON with object keys sorted at every depth, so equal inputs hash equally. */
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
      .map(function (k) { return JSON.stringify(k) + ':' + canonicalJson(v[k]); }).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

/** Case-insensitive match of one scope value (both trimmed); `*` in a pattern matches any run of characters. */
function scopeValueMatches(pattern, value) {
  const re = new RegExp('^' + String(pattern).trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
  return re.test(String(value).trim());
}

/**
 * The repository a remote or pull request url names, as scope.repo compares it:
 * "owner/repo" for github.com, "<host>/<full path>" for any other host (so a
 * gitlab group path or an Azure DevOps project never matches a bare
 * owner/repo rule). Accepts https, http, ssh, git and scp forms; drops user
 * info, port, a trailing ".git" or "/.git", a "/pull/<n>" tail and doubled
 * slashes. null when the url cannot be read (a rule scoped by repo then
 * applies if it denies or requires approval).
 */
function repoFromRemote(url) {
  const u = String(url || '').trim();
  let host = null, p = null, m;
  if ((m = /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i.exec(u))) { host = m[1]; p = m[2]; }
  else if ((m = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(u))) { host = m[1]; p = m[2]; }
  if (!host || !p) return null;
  host = host.toLowerCase().replace(/^www\./, '');
  p = p.replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/pull\/\d+.*$/, '').replace(/(\/\.git|\.git)$/, '').replace(/\/+$/, '');
  if (!p || /(^|\/)\.\.?(\/|$)/.test(p)) return null;
  if (host === 'github.com') return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p) ? p : null;
  return host + '/' + p;
}

// -------------------------------------------------------------------
// Signed approvals (review M1): the receipt's Ed25519 key, no second scheme
// -------------------------------------------------------------------

/** Same key file name and precedence as loki-ts util/receipt_signer.ts loadSigningKey (inline PEM, then KEY_FILE, then
 *  ~/.loki/keys/receipt-ed25519.pem). Never generates a key: an approval made without the receipt key is refused. */
const RECEIPT_KEY_BASENAME = 'receipt-ed25519.pem';
function loadReceiptKey() {
  try {
    const inline = (process.env.LOKI_RECEIPT_SIGNING_KEY || '').trim();
    let pem = inline;
    if (!inline) {
      const given = (process.env.LOKI_RECEIPT_SIGNING_KEY_FILE || '').trim();
      pem = fs.readFileSync(given || path.join(process.env.HOME || os.homedir(), '.loki', 'keys', RECEIPT_KEY_BASENAME));
    }
    const k = crypto.createPrivateKey(pem);
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch (_) { return null; }
}
/** RFC 7638 thumbprint, the kid receipt_signer.ts kidOf derives. */
function kidOf(pub) {
  return crypto.createHash('sha256').update('{"crv":"Ed25519","kty":"OKP","x":"' + pub.export({ format: 'jwk' }).x + '"}').digest().toString('base64url');
}
/** canonicalJson with non-ASCII escaped as receipt_signer.ts canonicalJson does, the bytes a signature covers. */
function signingBytes(body) {
  return Buffer.from(canonicalJson(body).replace(/[\u0080-\uffff]/g, function (c) { return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); }));
}
/** { ...body, signature: { alg: "EdDSA", kid, sig } }, the shape receipt_signer.ts gives a signed deploy record. */
function signRecord(body, key) {
  return Object.assign({}, body, { signature: { alg: 'EdDSA', kid: kidOf(crypto.createPublicKey(key)), sig: crypto.sign(null, signingBytes(body), key).toString('base64url') } });
}
/** Why a signed record does not verify against `key`, or null when it does. */
function signatureProblem(rec, key) {
  const sg = rec && rec.signature;
  if (!sg || typeof sg !== 'object' || typeof sg.sig !== 'string' || typeof sg.kid !== 'string') return 'it is not signed';
  if (!key) return 'no receipt signing key on this machine to check its signature';
  const pub = crypto.createPublicKey(key);
  if (sg.kid !== kidOf(pub)) return 'it is signed by another key (kid ' + sg.kid.slice(0, 12) + ')';
  const body = Object.assign({}, rec); delete body.signature;
  let ok = false;
  try { ok = crypto.verify(null, signingBytes(body), pub, Buffer.from(sg.sig, 'base64url')); } catch (_) { ok = false; }
  return ok ? null : 'its signature does not verify';
}
/** Secret-shaped text (types.js SECRET_PATTERNS, the data-policy scanner's list) masked before a note is stored. */
function redactNote(text) {
  let t = String(text);
  SECRET_PATTERNS.forEach(function (re) { t = t.replace(new RegExp(re.source, re.flags.indexOf('g') === -1 ? re.flags + 'g' : re.flags), '[REDACTED]'); });
  return t;
}
/** Printed with a merge or deploy decision that a local approval can answer (no approval_source: github_review). */
const LOCAL_APPROVAL_NOTE = "a local approval (loki policy approve) is same-machine evidence: it shows this machine's signing key signed it, not that a second person approved; approval_source: github_review on the rule requires a second GitHub account";

/**
 * Where a used approval is marked (review item 7): outside every checkout, under the Loki data directory
 * (LOKI_DATA_DIR, else ~/.loki: the root the signing key lives under), so deleting a line in a checkout or
 * copying an approval to a second checkout or worktree does not make it good again. One line per use, keyed by
 * the approval's signature. Same OS user still: this stops a file edit and a copied checkout, not a build session
 * that sets out to defeat it.
 */
function usedStorePath() {
  return path.join(process.env.LOKI_DATA_DIR || path.join(process.env.HOME || os.homedir(), '.loki'), 'policy', 'approvals-used.jsonl');
}
/** Signatures of used approvals. A missing store is empty; a store that exists but cannot be read throws (fail closed). */
function readUsedSignatures() {
  let text = '';
  try { text = fs.readFileSync(usedStorePath(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return new Set(); throw e; }
  const out = new Set();
  text.split('\n').forEach(function (l) { try { const x = JSON.parse(l); if (x && typeof x.sig === 'string') out.add(x.sig); } catch (_) { /* torn line */ } });
  return out;
}

function mainCheckout(gitDir) {
  // what git requires before it takes the folder for a repository (a valid HEAD, objects, refs): anything less and git answers for a parent folder
  // a symlinked HEAD is left to git, which judges it by where the link points
  try { return fs.lstatSync(path.join(gitDir, 'HEAD')).isFile() && /^(?:ref:\s*refs\/|[0-9a-f]{40})/.test(fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8')) && ['objects', 'refs'].every(function (x) { return fs.statSync(path.join(gitDir, x)).isDirectory(); }) && !fs.existsSync(path.join(gitDir, 'commondir')); } catch (_) { return false; }
}

/**
 * The directory whose .loki holds the policy for `dir` (review A2 item 3). Loki writes .loki/.gitignore with `*`, so
 * the policies file is untracked and absent in a linked worktree; reading there found no policy and allowed
 * everything. Only a linked worktree is redirected: its git dir differs from the common git dir, and `dir` maps to
 * the same relative path in the main worktree (the directory above the common git dir). Anything else (the main
 * worktree, a subproject directory, not in git, a bare common dir) returns `dir` unchanged, as before.
 * `git rev-parse --path-format=absolute` needs git 2.31; an older git echoes the flag, and --git-dir with its
 * commondir file is resolved by hand.
 */
function policyRoot(dir) {
  const d = path.resolve(dir || process.cwd());
  // A main checkout says so on disk: a .git folder with its own HEAD and objects and no commondir is both git dir and common dir, so the answer
  // below would be `d`. A Hub reads the policy hundreds of times in one delivery request, and a slow request can outlast the report that allows it.
  if (!process.env.GIT_DIR && !process.env.GIT_COMMON_DIR && mainCheckout(path.join(d, '.git'))) return d;
  // Give policy reads the current scoped Git environment explicitly. Bun may
  // otherwise pass the process startup environment to spawnSync.
  const git = function (args) {
    try { const r = childProcess.spawnSync('git', ['-C', d].concat(args), { env: process.env, encoding: 'utf8', timeout: 5000 }); return r.status === 0 ? r.stdout.replace(/\n$/, '') : null; } catch (_) { return null; }
  };
  const one = function (x) { return x && x.indexOf('\n') === -1 && path.isAbsolute(x) ? x : null; };
  let gdir = one(git(['rev-parse', '--path-format=absolute', '--git-dir']));
  let common = gdir ? one(git(['rev-parse', '--path-format=absolute', '--git-common-dir'])) : null;
  if (!gdir || !common) {
    const gd = git(['rev-parse', '--git-dir']);
    if (!gd || gd.indexOf('\n') !== -1) return d;
    gdir = path.resolve(d, gd);
    let rel = null;
    try { rel = fs.readFileSync(path.join(gdir, 'commondir'), 'utf8').trim(); } catch (_) { rel = null; }
    common = rel ? path.resolve(gdir, rel) : gdir;
  }
  const real = function (x) { try { return fs.realpathSync(x); } catch (_) { return path.resolve(x); } };
  if (real(gdir) === real(common) || path.basename(common) !== '.git') return d; // not a linked worktree
  const top = one(git(['rev-parse', '--show-toplevel']));
  if (!top) return d;
  const rel = path.relative(real(top), real(d));
  return path.join(path.dirname(common), rel.startsWith('..') ? '' : rel);
}

/** The env var the engine sets in every build session's environment (loki-ts engine10/session.ts childEnv). */
const SESSION_MARKER = 'LOKI_E10_STAGE';

/** The append-only file for decisions and approvals made outside a run (merge, deploy, approve). */
function policyLogPath(projectDir) { return path.join(projectDir, '.loki', 'policy', 'events.jsonl'); }
function approvalsPath(projectDir) { return path.join(projectDir, '.loki', 'policy', 'approvals.jsonl'); }

// A checkout marker may only disqualify a grant. Older markers identify it
// by decision and issue time. New ones also distinguish same-time approvals.
function deployedHere(rows, approval) {
  const digest = sha256(canonicalJson(approval));
  return rows.some(row => row.used === approval.decision_id && row.approval_at === approval.at &&
    (row.approval_sha256 === undefined || row.approval_sha256 === digest));
}

/** Valid JSON objects of a JSONL file; unreadable file or line is skipped. */
function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
  const out = [];
  text.split('\n').forEach(function (line) {
    if (!line.trim()) return;
    try { const x = JSON.parse(line); if (x && typeof x === 'object' && !Array.isArray(x)) out.push(x); } catch (_) { /* torn line */ }
  });
  return out;
}

// A change stream (lane A1, loki-ts/src/engine10/types.ts CHANGE GRAPH): an
// envelope-shaped log whose run id starts with "change-", holding no
// run.started; the Control Plane folds its events into data.change_id.
const CHANGE_STREAM_RUN = 'change-policy';
const CHANGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * change_id of the Loki run that sealed `commit`: the newest .loki/runs/<id>
 * whose receipt.json head_sha equals it and whose events.jsonl run.started
 * carries a valid change_id. null when none does (lane A1: the run that made a
 * PR or a commit is the record that links it to its Change).
 */
function runChangeIdForCommit(projectDir, commit) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(String(commit || ''))) return null;
  const runsDir = path.join(projectDir, '.loki', 'runs');
  let ids = [];
  try { ids = fs.readdirSync(runsDir).sort().reverse(); } catch (_) { return null; }
  for (let i = 0; i < ids.length; i++) {
    try { if (fs.lstatSync(path.join(runsDir, ids[i])).isSymbolicLink()) continue; } catch (_) { continue; } // a linked run dir is not this repo's record
    let receipt = null;
    try { receipt = JSON.parse(fs.readFileSync(path.join(runsDir, ids[i], 'receipt.json'), 'utf8')); } catch (_) { continue; }
    if (!receipt || receipt.head_sha !== commit) continue;
    const started = readJsonl(path.join(runsDir, ids[i], 'events.jsonl')).filter(function (e) { return e.type === 'run.started'; })[0];
    const cid = started && started.data ? started.data.change_id : null;
    if (typeof cid === 'string' && CHANGE_ID_RE.test(cid)) return cid;
  }
  return null;
}

/**
 * The Change a decision made outside a run belongs to: LOKI_CHANGE_ID when the
 * caller set a valid one; else the change_id of the run that sealed the subject
 * commit (the PR head for merge, the deployed commit for deploy); else
 * policy:<action>:<subject>, else policy:<action>:<first 16 of the decision id>
 * (a Change of its own).
 */
function changeIdFor(projectDir, action, subject, decisionId) {
  const env = process.env.LOKI_CHANGE_ID || '';
  if (CHANGE_ID_RE.test(env)) return env;
  const fromRun = runChangeIdForCommit(projectDir, subject);
  if (fromRun) return fromRun;
  const tail = typeof subject === 'string' && subject ? subject.replace(/[^A-Za-z0-9._:-]+/g, '-') : String(decisionId || '').slice(0, 16);
  return ('policy:' + String(action || 'none').replace(/[^A-Za-z0-9._:-]+/g, '-') + ':' + tail).slice(0, 128);
}

/** Bytes read from the end of the policy log to find the last seq; the cost of one append stays flat as the log grows. */
const SEQ_TAIL_BYTES = 8192;

/**
 * The next seq for the policy log: one above the highest integer seq among the
 * whole lines in its last SEQ_TAIL_BYTES (seq only rises, since every append
 * holds the lock). A partial first line of the tail is dropped; a torn line is
 * skipped. Only when the tail holds no line with an integer seq is the whole
 * file read, which gives the same answer the full read always gave.
 */
function nextPolicySeq(file) {
  let fd = null;
  let text = '';
  let cut = false;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - SEQ_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) { const n = fs.readSync(fd, buf, got, buf.length - got, start + got); if (n <= 0) break; got += n; }
    text = buf.subarray(0, got).toString('utf8');
    cut = start > 0;
  } catch (_) {
    return 0;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* closed */ } }
  }
  const lines = text.split('\n');
  if (cut) lines.shift();
  let seq = -1;
  lines.forEach(function (line) {
    if (!line.trim()) return;
    try { const e = JSON.parse(line); if (e && typeof e === 'object' && !Array.isArray(e) && Number.isInteger(e.seq) && e.seq > seq) seq = e.seq; } catch (_) { /* torn line */ }
  });
  if (seq >= 0) return seq + 1;
  if (!cut) return 0;
  let next = 0;
  readJsonl(file).forEach(function (e) { if (Number.isInteger(e.seq) && e.seq >= next) next = e.seq + 1; });
  return next;
}

/**
 * Append one event envelope ({v, seq, ts, run, type, stage, data}, the run log
 * shape) to the repo policy change stream in a single write. Every line carries
 * data.change_id, which a change stream requires.
 */
function appendPolicyEvent(projectDir, type, data) {
  if (!data || typeof data.change_id !== 'string' || !CHANGE_ID_RE.test(data.change_id)) throw new Error(type + ': change_id is required in a change stream');
  const file = policyLogPath(projectDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file + '.lock', function () {
    const seq = nextPolicySeq(file);
    const env = { v: 1, seq: seq, ts: new Date().toISOString(), run: CHANGE_STREAM_RUN, type: type, stage: null, data: data };
    fs.appendFileSync(file, JSON.stringify(env) + '\n');
    return env;
  });
}

/**
 * Run fn holding an exclusive-create lock file (review S3: concurrent appends read the same last seq). Waits up to 10 s,
 * taking over a lock older than 30 s (its writer died); throws when the lock cannot be had, so the caller records nothing
 * rather than a duplicate seq.
 */
function withLock(lockFile, fn) {
  const deadline = Date.now() + 10000;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let fd = null;
    try { fd = fs.openSync(lockFile, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.unlinkSync(lockFile); continue; } } catch (_) { continue; }
      if (Date.now() > deadline) throw new Error('the policy log is locked by another writer (' + lockFile + ')');
      Atomics.wait(nap, 0, 0, 5 + Math.floor(Math.random() * 20));
      continue;
    }
    try { fs.writeSync(fd, String(process.pid)); return fn(); } finally {
      try { fs.closeSync(fd); } catch (_) { /* closed */ }
      try { fs.unlinkSync(lockFile); } catch (_) { /* gone */ }
    }
  }
}

// -------------------------------------------------------------------
// Policy YAML: a strict subset (review A2 item 1)
// -------------------------------------------------------------------

/**
 * Parse the YAML subset a policy file may use, and refuse everything else with
 * the line number and the reason, so a form the reader does not understand is a
 * load error (fail-closed) and never silently ends the parse early.
 * Supported: block maps (`key: value`, quoted keys), block lists (`- item`,
 * `- key: value` items holding a map, a lone `-` above an indented map, a list at
 * its key's own indent), one-line scalars (plain, "double" or 'single' quoted,
 * true/false/null/~, numbers), one-line flow lists of scalars (`[a, b]`), full-line
 * and trailing ` #` comments, one leading `---`.
 * Refused: an unexpected deeper line (a multi-line plain scalar, a continuation),
 * a block scalar (| or >), a flow map ({...}), a nested flow list, an anchor (&),
 * alias (*), merge key (<<) or tag (!), a key with no value, a line that is not
 * `key: value` or a list item where one is expected, a tab in indentation, a
 * duplicate key, a second document (--- or ... after content), an unclosed quote.
 * JSON (policies.json) is read by JSON.parse and is always accepted.
 */
function parseSimpleYaml(text) {
  if (typeof text !== 'string') return null;
  const lines = text.replace(/^﻿/, '').split('\n').map(function (l) { return l.replace(/\r$/, ''); });
  let i = 0, seenDoc = false;
  for (; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    if (t === '---' && !seenDoc) { seenDoc = true; continue; }
    break;
  }
  for (let k = i; k < lines.length; k++) {
    const ln = lines[k];
    const lead = /^[ \t]*/.exec(ln)[0];
    if (lead.indexOf('\t') !== -1 && ln.trim() && !ln.trim().startsWith('#')) yamlFail(k, 'a tab in the indentation (indent with spaces)');
    if (/^(---|\.\.\.)(\s|$)/.test(ln)) yamlFail(k, 'a second YAML document or a document end marker');
  }
  if (i >= lines.length) return {};
  const first = _indentOf(lines[i]);
  if (first !== 0) yamlFail(i, 'the first key is indented');
  const out = _parseBlock(lines, i, 0);
  const rest = _nextContent(lines, out.endIdx);
  if (rest < lines.length) yamlFail(rest, 'a line indented less than its block or outside any key');
  return out.value;
}

function yamlFail(idx, why) { throw new Error('line ' + (idx + 1) + ': ' + why + ' is not supported (supported YAML: block maps and lists, one-line scalars, one-line [a, b] lists, comments; JSON is always accepted)'); }

function _indentOf(line) { return line.length - line.replace(/^ +/, '').length; }

/** Index of the next line that is not blank and not a full-line comment. */
function _nextContent(lines, from) {
  let j = from;
  while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
  return j;
}

/** Split `key: rest` (a quoted key may hold a colon); null when the line is not a key. */
function _splitKey(trimmed, idx) {
  let key, after;
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const q = trimmed[0], end = trimmed.indexOf(q, 1);
    if (end === -1) yamlFail(idx, 'an unclosed quoted key');
    key = trimmed.slice(1, end); after = trimmed.slice(end + 1);
    if (!/^\s*:(\s|$)/.test(after)) return null;
    after = after.replace(/^\s*:/, '');
  } else {
    const m = /:(\s|$)/.exec(trimmed);
    if (!m) return null;
    key = trimmed.slice(0, m.index).trim(); after = trimmed.slice(m.index + 1);
    if (key === '<<') yamlFail(idx, 'a merge key (<<)');
    if (/^[&*!?|>{[\-]/.test(key) || key === '') yamlFail(idx, 'this key form');
  }
  return { key: key, rest: after.trim() };
}

/**
 * One value written on its line: '' when the value is empty (only a comment),
 * else { v } for a scalar or a one-line flow list. Refuses the forms the reader does not parse.
 */
function _lineValue(raw, idx) {
  const s = raw.trim();
  if (s === '' || s.startsWith('#')) return '';
  const c = s[0];
  if (c === '|' || c === '>') yamlFail(idx, 'a block scalar (| or >)');
  if (c === '&') yamlFail(idx, 'an anchor (&)');
  if (c === '*') yamlFail(idx, 'an alias (*)');
  if (c === '!') yamlFail(idx, 'a tag (!)');
  if (c === '{') yamlFail(idx, 'a flow map ({...}); write the map as indented key: value lines');
  if (c === '@' || c === '`') yamlFail(idx, 'a value starting with ' + c);
  if (c === '"' || c === "'") {
    const q = _quoted(s, idx);
    if (!/^(\s+#.*)?$/.test(q.rest)) yamlFail(idx, 'text after a quoted value');
    return { v: q.v };
  }
  if (c === '[') {
    const body = _stripComment(s);
    if (!body.endsWith(']')) yamlFail(idx, 'a flow list that does not close on its line');
    const inner = body.slice(1, -1).trim();
    if (inner === '') return { v: [] };
    if (/[[\]{}]/.test(inner)) yamlFail(idx, 'a flow map or a nested list inside a flow list');
    return { v: inner.split(',').map(function (part) {
      const p = part.trim();
      if (p === '') yamlFail(idx, 'an empty item in a flow list');
      if (/^[&*!|>@`]/.test(p)) yamlFail(idx, 'this flow list item');
      if (p[0] === '"' || p[0] === "'") { const q = _quoted(p, idx); if (q.rest.trim()) yamlFail(idx, 'a comma inside a quoted flow list item'); return q.v; }
      return _parseScalar(p);
    }) };
  }
  return { v: _parseScalar(_stripComment(s)) };
}

/** A quoted scalar at the start of s: { v, rest }. Double quotes take \" and \\ escapes. */
function _quoted(s, idx) {
  const q = s[0];
  let v = '', j = 1;
  for (; j < s.length; j++) {
    const ch = s[j];
    if (q === "'" && ch === "'" && s[j + 1] === "'") { v += "'"; j++; continue; }
    if (q === '"' && ch === '\\' && j + 1 < s.length) {
      const nx = s[j + 1];
      v += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx; j++; continue;
    }
    if (ch === q) return { v: v, rest: s.slice(j + 1) };
    v += ch;
  }
  yamlFail(idx, 'an unclosed quote (a quoted value must end on its line)');
}

/** A git conflict marker at the start of a line: a file mid-merge is refused, never half-read. */
const CONFLICT_MARKER = /^(<{7}|={7}|>{7})( |$)/m;

/** An unquoted scalar loses a trailing " #" comment; a value that is only a comment is empty. */
function _stripComment(v) {
  if (v.startsWith('#')) return '';
  const m = /\s#/.exec(v);
  return m ? v.slice(0, m.index).trimEnd() : v;
}

function _setKey(obj, key, value, idx) {
  if (Object.prototype.hasOwnProperty.call(obj, key)) yamlFail(idx, 'a duplicate key "' + key + '"');
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') yamlFail(idx, 'the key "' + key + '"');
  obj[key] = value;
}

/** A block map whose keys sit at exactly baseIndent. */
function _parseBlock(lines, startIdx, baseIndent) {
  const result = {};
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
    const indent = _indentOf(line);
    if (indent < baseIndent) break; // dedent: back to the parent
    if (indent > baseIndent) yamlFail(i, 'a line indented deeper than its block (a multi-line value or a continuation line)');
    if (trimmed === '-' || trimmed.startsWith('- ')) yamlFail(i, 'a list item where a "key: value" line is expected');
    if (/^[{[]/.test(trimmed)) yamlFail(i, 'a flow map or list where a "key: value" line is expected');
    const kv = _splitKey(trimmed, i);
    if (!kv) yamlFail(i, 'a line that is not "key: value"');
    const val = _lineValue(kv.rest, i);
    if (val !== '') { _setKey(result, kv.key, val.v, i); i++; continue; }
    const n = _nextContent(lines, i + 1);
    const nIndent = n < lines.length ? _indentOf(lines[n]) : -1;
    const nTrim = n < lines.length ? lines[n].trim() : '';
    const isItem = nTrim === '-' || nTrim.startsWith('- ');
    if (n < lines.length && isItem && nIndent >= indent) { // a list may sit at the key's own indent
      const arr = _parseArray(lines, n, nIndent);
      _setKey(result, kv.key, arr.value, i);
      i = arr.endIdx;
    } else if (n < lines.length && nIndent > indent) {
      const nested = _parseBlock(lines, n, nIndent);
      _setKey(result, kv.key, nested.value, i);
      i = nested.endIdx;
    } else {
      yamlFail(i, 'a key with no value ("' + kv.key + ':" with nothing under it; write null or [] if that is meant)');
    }
  }
  return { value: result, endIdx: i };
}

/** A block list whose dashes sit at exactly baseIndent. An item holding a map is parsed as a block at the item's text column. */
function _parseArray(lines, startIdx, baseIndent) {
  const result = [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
    const indent = _indentOf(line);
    if (indent < baseIndent) break;
    if (indent > baseIndent) yamlFail(i, 'a line indented deeper than its list item');
    if (!(trimmed === '-' || trimmed.startsWith('- '))) break; // a key at the list's indent: the parent map goes on
    if (trimmed === '-') { // a lone "-": the item is the indented map below it
      const j = _nextContent(lines, i + 1);
      const ji = j < lines.length ? _indentOf(lines[j]) : -1;
      if (ji <= indent) yamlFail(i, 'an empty list item');
      const t = lines[j].trim();
      if (t === '-' || t.startsWith('- ')) yamlFail(j, 'a list nested directly in a list');
      const nested = _parseBlock(lines, j, ji);
      result.push(nested.value);
      i = nested.endIdx;
      continue;
    }
    const content = trimmed.slice(1).replace(/^ +/, '');
    const col = indent + (trimmed.length - content.length);
    if (content.startsWith('- ') || content === '-') yamlFail(i, 'a list nested directly in a list');
    if (/^[{[&*!|>@`]/.test(content)) { const fv = _lineValue(content, i); result.push(fv.v); i++; continue; } // refuses all but a one-line [a, b]
    const kv = (content[0] === '"' || content[0] === "'") ? (/^(["'])[^]*?\1\s*:(\s|$)/.test(content) ? _splitKey(content, i) : null) : _splitKey(content, i);
    if (!kv) {
      const v = _lineValue(content, i);
      if (v === '') yamlFail(i, 'an empty list item');
      result.push(v.v);
      i++;
      continue;
    }
    // "- key: value": the item is a map whose keys sit at col; parse it as a block with the dash blanked
    const saved = lines[i];
    lines[i] = ' '.repeat(col) + content;
    const nested = _parseBlock(lines, i, col);
    lines[i] = saved;
    result.push(nested.value);
    i = nested.endIdx;
  }
  return { value: result, endIdx: i };
}

function _parseScalar(v) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  // Strip quotes
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.substring(1, v.length - 1);
  }
  const n = Number(v);
  if (!isNaN(n) && v !== '') return n;
  return v;
}

/** Read, check and parse one policy file: { parsed, revision } or a throw (a load error, fail-closed). */
function readPolicyFile(file) {
  const bytes = fs.readFileSync(file);
  const content = bytes.toString('utf8');
  if (CONFLICT_MARKER.test(content)) throw new Error('the file holds git conflict markers');
  let parsed;
  if (file.endsWith('.json')) { parsed = JSON.parse(content); jsonDuplicateKey(content); } else {
    try { parsed = parseSimpleYaml(content); } catch (e) { throw new Error(file + ': ' + e.message); }
    if (!parsed || !Object.keys(parsed).length) throw new Error(file + ': the file holds no policy (empty or only comments); a torn write is refused, not read as allow');
  }
  normalizePolicies(parsed);
  return { parsed: parsed, revision: sha256(bytes) };
}

/** Throws on the first object key repeated in one JSON object (JSON.parse would keep the last one silently). */
function jsonDuplicateKey(text) {
  const stack = [];
  let i = 0, expectKey = false;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1, str = '';
      for (; j < text.length && text[j] !== '"'; j++) { if (text[j] === '\\') { str += text[j] + text[j + 1]; j++; } else str += text[j]; }
      const top = stack[stack.length - 1];
      if (top && top.obj && expectKey) {
        const key = JSON.parse('"' + str + '"'); // decoded, so "m\u0065rge" is merge
        if (top.keys.has(key)) throw new Error('duplicate key "' + key + '" in one JSON object (a duplicate key is refused, not silently replaced)');
        top.keys.add(key); expectKey = false;
      }
      i = j + 1; continue;
    }
    if (c === '{') { stack.push({ obj: true, keys: new Set() }); expectKey = true; }
    else if (c === '[') { stack.push({ obj: false }); }
    else if (c === '}' || c === ']') { stack.pop(); }
    else if (c === ',') { const top = stack[stack.length - 1]; expectKey = !!(top && top.obj); }
    i++;
  }
}

/** Top-level keys of a policies file: what engine.js, types.js and claude_permissions.js read, and the documented legacy sections. */
const TOP_LEVEL_KEYS = ['autonomy', 'actions', 'rules', 'scope', 'approval_ttl_hours', 'pre_execution', 'pre_deployment', 'resource', 'data', 'approval_gates', 'claude_permissions', 'budgets', 'production', 'deploy_targets'];

/**
 * A deploy target: a host and where it lands, for example vercel-preview. `deploy_targets` in the project's policies file maps each target a
 * person said yes to, once, to { by, at } (`loki policy approve deploy:<target>`, or the question `loki deploy --execute` asks). It only ever
 * answers "may Loki deploy there"; what may be deployed stays with the receipt, `autonomy`, `actions` and `rules`.
 */
const TARGET_RE = /^[a-z][a-z0-9]{1,30}-(preview|staging|production)$/;
function yesErrors(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return ['deploy_targets must be a map of target to { by, at }'];
  const errors = [];
  Object.keys(map).forEach(function (k) {
    const v = map[k];
    if (!TARGET_RE.test(k)) errors.push('deploy_targets.' + k + ': not a target (expected <host>-preview, <host>-staging or <host>-production)');
    else if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.by !== 'string' || !v.by.trim() || typeof v.at !== 'string' || !v.at.trim()) errors.push('deploy_targets.' + k + ' must hold by (who said yes) and at (when)');
  });
  return errors;
}
/** True for a policies file that holds nothing but the yes of a person for deploy targets. It sets no policy, so it must not replace the global one or count as one. */
function onlyTargets(file) {
  if (!file || !file.endsWith('.json')) return false;
  try {
    const keys = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
    return keys.length === 1 && keys[0] === 'deploy_targets';
  } catch (_) { return false; }
}

/**
 * Lower-case (and trim) what names an action or a result, so "Merge" and
 * "MERGE" mean merge: rules[].action, rules[].result, rules[].approval_source
 * and the keys of actions.
 */
function normalizePolicies(parsed) {
  const p = parsed && typeof parsed === 'object' ? (parsed.policies || parsed) : null;
  if (!p || typeof p !== 'object') return;
  if (Array.isArray(p.rules)) {
    p.rules.forEach(function (r) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return;
      ['action', 'result', 'approval_source'].forEach(function (k) { if (typeof r[k] === 'string') r[k] = r[k].trim().toLowerCase(); });
    });
  }
  if (p.actions && typeof p.actions === 'object' && !Array.isArray(p.actions)) {
    const out = {};
    Object.keys(p.actions).forEach(function (k) {
      const v = p.actions[k];
      out[k.trim().toLowerCase()] = typeof v === 'string' ? v.trim().toLowerCase() : v;
    });
    p.actions = out;
  }
}

/**
 * The errors that make a policy file unusable for action decisions: rules is
 * not a list, an entry of rules does not validate, actions is not a map or
 * names an unknown action, scope is not a map. Any of them denies every action
 * (fail-closed): a deny the reader cannot see must never turn into an allow.
 */
function structuralErrors(parsed) {
  const errors = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['the policy file is not a map'];
  const p = parsed.policies || parsed;
  const allowed = 'allowed: ' + TOP_LEVEL_KEYS.join(', ') + ', or all of them under one policies key';
  if (parsed.policies !== undefined) {
    if (!parsed.policies || typeof parsed.policies !== 'object' || Array.isArray(parsed.policies)) return ['policies must be a map'];
    Object.keys(parsed).forEach(function (k) { if (k !== 'policies') errors.push('unknown top-level key "' + k + '" beside policies (' + allowed + ')'); });
  }
  Object.keys(p).forEach(function (k) { if (TOP_LEVEL_KEYS.indexOf(k) === -1) errors.push('unknown top-level key "' + k + '" (' + allowed + ')'); });
  if (p.rules !== undefined) {
    if (!Array.isArray(p.rules)) errors.push('rules must be a list');
    else {
      const seen = {};
      p.rules.forEach(function (r, i) {
        const v = validateRule(r); if (!v.valid) errors.push('rules[' + i + ']: ' + v.errors.join(', '));
        const n = r && typeof r.name === 'string' ? r.name.trim() : '';
        if (!n) return;
        // review A2 item 4: each rule is a requirement answered by its own id, keyed by name; global:, actions. and autonomy name the engine's own
        if (/^(global:|actions\.|autonomy$|policy-file$)/i.test(n)) errors.push('rules[' + i + ']: the name "' + n + '" is reserved (global:, actions., autonomy, policy-file)');
        if (seen[n.toLowerCase()] !== undefined) errors.push('rules[' + i + ']: the name "' + n + '" is used by rules[' + seen[n.toLowerCase()] + '] too (rule names must be unique)');
        else seen[n.toLowerCase()] = i;
      });
    }
  }
  if (p.actions !== undefined) {
    if (!p.actions || typeof p.actions !== 'object' || Array.isArray(p.actions)) errors.push('actions must be a map of action to allow, deny or require_approval');
    else Object.keys(p.actions).forEach(function (k) { if (AUTONOMY_ACTION_KEYS.indexOf(k) === -1) errors.push('actions.' + k + ': unknown action'); });
  }
  if (p.scope !== undefined && (!p.scope || typeof p.scope !== 'object' || Array.isArray(p.scope))) errors.push('scope must be a map');
  if (p.approval_ttl_hours !== undefined && !(typeof p.approval_ttl_hours === 'number' && p.approval_ttl_hours > 0)) errors.push('approval_ttl_hours must be a positive number');
  if (p.budgets !== undefined) budgetErrors(p.budgets).forEach(function (e) { errors.push(e); });
  if (p.production !== undefined) productionErrors(p.production).forEach(function (e) { errors.push(e); });
  if (p.deploy_targets !== undefined) yesErrors(p.deploy_targets).forEach(function (e) { errors.push(e); });
  return errors;
}

// PRODUCTION (#1013, #1012, #1011). `production` names the deploy targets that are allowed (the allow list: a target or an environment that is not
// listed is refused), the people who answer a held change, and the kinds of change that may merge without a reviewer. The deploy step
// (loki-ts/src/ship) reads the block through production(). A block the engine cannot read is a structural error, so it denies every action.
const PRODUCTION_KEYS = ['targets', 'approvers', 'merge_without_review', 'data_class'];
const DATA_CLASSES = ['public', 'internal', 'confidential', 'restricted'];
const TARGET_KEYS = ['name', 'approvers', 'change_windows', 'environments', 'provider', 'pipeline', 'kubernetes', 'gitops', 'command', 'local', 'secrets_from', 'url', 'health_path', 'database', 'read_only_checks', 'preview_writes', 'errors', 'phase_effects', 'journey_monitor', 'numbers', 'availability', 'exposure', 'service', 'traces'];
// A provider is any lowercase name; the deploy step refuses one Loki has no adapter for and says which it has (ship/adapters/index.ts), so there is one list.
const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET_STEPS = ['deploy', 'migrations', 'tests', 'checks'];
const ENVIRONMENTS = ['preview', 'staging', 'production'];
const TARGET_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOLD_CLASSES = ['production-data', 'sign-in', 'payments', 'personal-data', 'infrastructure', 'permissions'];
const isMap = function (v) { return !!v && typeof v === 'object' && !Array.isArray(v); };
const isText = function (v) { return typeof v === 'string' && v.trim() !== '' && v.length <= 300 && !/[\u0000-\u001f\u007f]/.test(v); };
const isTextList = function (v) { return Array.isArray(v) && v.every(isText); };

function unknownKeys(map, allowed, at) {
  return Object.keys(map).filter(function (k) { return allowed.indexOf(k) === -1; }).map(function (k) { return at + '.' + k + ': unknown key (expected ' + allowed.join(', ') + ')'; });
}

/** One map of plain text values under a target: every key in `allowed`, every key of `needed` present. */
function textMapErrors(map, allowed, needed, at) {
  if (!isMap(map)) return [at + ' must be a map'];
  const errors = unknownKeys(map, allowed, at);
  needed.forEach(function (k) { if (map[k] === undefined) errors.push(at + '.' + k + ' is required'); });
  allowed.forEach(function (k) { if (map[k] !== undefined && !isText(map[k]) && !(typeof map[k] === 'number' && map[k] >= 0)) errors.push(at + '.' + k + ' must be one line of text or a number'); });
  return errors;
}

// One deployment serves one environment: without {environment} in its address a build moved to preview would replace the one in production.
const KUBE_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
function signedImageTemplate(image) {
  if (!isText(image) || !image.endsWith(':{commit}')) return false;
  const repository = image.slice(0, -':{commit}'.length);
  const [registry, ...path] = repository.split('/');
  const [host, port, extra] = registry.split(':');
  if (repository.length > 255 || !path.length || extra !== undefined) return false;
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return false;
  if (!port && host !== 'localhost' && !host.includes('.')) return false;
  return host.split('.').every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
    && path.every(part => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part));
}

function kubernetesErrors(k, environments, at) {
  const errors = [];
  if (k.image_signer !== undefined) {
    if (typeof k.image_signer !== 'string' || !/^[a-f0-9]{64}$/.test(k.image_signer) || /^0{64}$/.test(k.image_signer))
      errors.push(at + '.image_signer must be a nonzero raw Ed25519 public key in lowercase hex');
    if (!signedImageTemplate(k.image))
      errors.push(at + '.image must be a lowercase registry/path:{commit} when image_signer is set');
  }
  ['namespace', 'deployment', 'container'].forEach(function (f) { if (k[f] !== undefined && !KUBE_NAME.test(String(k[f]).split('{environment}').join('x'))) errors.push(at + '.' + f + ' must be a Kubernetes name (a-z 0-9 - .), and may hold {environment}'); });
  ['context', 'image'].forEach(function (f) { if (isText(k[f]) && /^-|\s/.test(k[f])) errors.push(at + '.' + f + ' must not start with a dash or hold a space'); });
  if (isText(k.image) && k.image.indexOf('{commit}') === -1) errors.push(at + '.image must hold {commit}, so each build has an image of its own');
  if (Array.isArray(environments) && environments.length > 1 && !['namespace', 'deployment', 'context'].some(function (f) { return isText(k[f]) && k[f].indexOf('{environment}') !== -1; })) errors.push(at + ': this target has ' + environments.length + ' environments, so put {environment} in its namespace, deployment or context; otherwise each of them would replace the others');
  return errors;
}

function gitopsErrors(g, environments, at) {
  const pins = ['image_signer', 'controller_signer', 'controller_id'];
  const errors = textMapErrors(g, ['repo', 'branch', 'path', 'image', 'port', 'namespace', 'host', 'gateway', 'replicas', ...pins], ['repo', 'path', 'image', 'port'], at);
  if (!isMap(g)) return errors;
  if (pins.some(key => g[key] !== undefined)) {
    if (![g.image_signer, g.controller_signer].every(key => typeof key === 'string' && /^(?!0{64}$)[a-f0-9]{64}$/.test(key)) ||
        g.image_signer === g.controller_signer || typeof g.controller_id !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(g.controller_id))
      errors.push(at + ' requires distinct nonzero Ed25519 image_signer and controller_signer keys and a controller_id of 1 to 96 safe characters');
    if (!signedImageTemplate(g.image))
      errors.push(at + '.image must be a fixed lowercase registry/path:{commit} for signed controller observations');
    if (g.replicas !== undefined && (!Number.isSafeInteger(g.replicas) || g.replicas < 1))
      errors.push(at + '.replicas must be at least 1 for signed controller observations');
  }
  if (isText(g.image) && g.image.indexOf('{commit}') === -1) errors.push(at + '.image must hold {commit}, so each build has an image of its own');
  if (g.port !== undefined && !(typeof g.port === 'number' && Number.isInteger(g.port) && g.port >= 1 && g.port <= 65535)) errors.push(at + '.port must be a whole number from 1 to 65535');
  if (g.replicas !== undefined && !(typeof g.replicas === 'number' && Number.isInteger(g.replicas) && g.replicas >= 0)) errors.push(at + '.replicas must be a whole number');
  ['repo', 'path', 'branch'].forEach(function (f) { if (isText(g[f]) && /^-|\s/.test(g[f])) errors.push(at + '.' + f + ' must not start with a dash or hold a space'); });
  if (isText(g.path) && g.path.split(/[\\/]/).some(function (s) { return s === '..' || s.toLowerCase() === '.git'; })) errors.push(at + '.path must stay inside the repository');
  // as for a deployment above: each environment needs files, a namespace and an address of its own, or a build moved to preview would replace production
  if (Array.isArray(environments) && environments.length > 1) ['path', 'namespace'].concat(g.host === undefined ? [] : ['host']).forEach(function (f) { if (!(isText(g[f]) && g[f].indexOf('{environment}') !== -1)) errors.push(at + '.' + f + ' must hold {environment}, because this target has ' + environments.length + ' environments; otherwise each of them would replace the others'); });
  return errors;
}

function commandErrors(c, at) {
  if (!isMap(c)) return [at + ' must be a map'];
  const errors = unknownKeys(c, ['deploy', 'rollback', 'plan', 'health', 'remove', 'serving', 'isolate', 'restore'], at);
  ['deploy', 'rollback'].forEach(function (f) { if (c[f] === undefined) errors.push(at + '.' + f + ' is required'); });
  ['deploy', 'rollback', 'plan', 'health', 'remove', 'serving', 'isolate', 'restore'].forEach(function (f) { if (c[f] !== undefined && !(isTextList(c[f]) && c[f].length > 0)) errors.push(at + '.' + f + ' must be a list of text: the program, then its arguments (no shell)'); });
  return errors;
}

function localErrors(l, environments, at) {
  if (!isMap(l)) return [at + ' must be a map'];
  const errors = unknownKeys(l, ['start', 'port'], at);
  if (l.start === undefined) errors.push(at + '.start is required');
  else if (!(isTextList(l.start) && l.start.length > 0)) errors.push(at + '.start must be a list of text: the program, then its arguments (no shell)');
  if (Array.isArray(environments) && environments.length > 1) errors.push(at + ': one port runs one build, so a local target has one environment; list another target, with a port of its own, for the next one');
  if (l.port === undefined) errors.push(at + '.port is required');
  else if (!(typeof l.port === 'number' && Number.isInteger(l.port) && l.port >= 1 && l.port <= 65535)) errors.push(at + '.port must be a whole number from 1 to 65535');
  return errors;
}

function secretsFromErrors(f, at) {
  if (!isMap(f)) return [at + ' must be a map'];
  const errors = unknownKeys(f, ['kubernetes_secret', 'namespace', 'context', 'steps'], at);
  if (f.kubernetes_secret === undefined) errors.push(at + '.kubernetes_secret is required: the name of the Secret to read the keys from');
  ['kubernetes_secret', 'namespace'].forEach(function (k) { if (f[k] !== undefined && !(isText(f[k]) && KUBE_NAME.test(f[k]))) errors.push(at + '.' + k + ' must be a Kubernetes name (a-z 0-9 - .)'); });
  if (f.context !== undefined && !(isText(f.context) && !/^-|\s/.test(f.context))) errors.push(at + '.context must not start with a dash or hold a space');
  if (f.steps !== undefined && !(Array.isArray(f.steps) && f.steps.length > 0 && f.steps.every(function (x) { return SECRET_STEPS.indexOf(x) !== -1; }))) errors.push(at + '.steps must list one or more of ' + SECRET_STEPS.join(', '));
  return errors;
}

// Absolute UTC intervals, inclusive at start and exclusive at end.
function utcInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace(/(\d{2})Z$/, '$1.000Z') ? time : NaN;
}

function windowOpen(target, now) {
  return target.change_windows === undefined || target.change_windows.some(w => Date.parse(w.start) <= now && now < Date.parse(w.end));
}

// Optional watch and service fields. A target without them reads as before.
const httpAddress = function (v) { return isText(v) && /^https?:\/\/[^\s/@]+(\/[^\s]*)?$/.test(v); };
const isSeconds = function (v) { return typeof v === 'number' && Number.isFinite(v) && v > 0; };
function watchFieldErrors(t, at) {
  const errors = [];
  if (t.numbers !== undefined) {
    if (!Array.isArray(t.numbers) || !t.numbers.length) errors.push(at + '.numbers must list one or more watched numbers');
    else t.numbers.forEach(function (n, i) {
      const k = at + '.numbers[' + i + ']';
      if (!isMap(n)) { errors.push(k + ' must be a map'); return; }
      errors.push(...unknownKeys(n, ['name', 'url', 'field', 'direction', 'limit', 'kind', 'window_s', 'unit'], k));
      if (!isText(n.name) || !isText(n.field) || !httpAddress(n.url)) errors.push(k + ' requires name, field and an http or https url with no user name in it');
      if (n.direction !== 'max' && n.direction !== 'min') errors.push(k + '.direction must be max or min');
      if (typeof n.limit !== 'number' || !Number.isFinite(n.limit)) errors.push(k + '.limit must be a number');
      if (n.kind !== undefined && ['latency', 'integrity', 'cost', 'affected'].indexOf(n.kind) === -1) errors.push(k + '.kind must be latency, integrity, cost or affected');
      if (n.window_s !== undefined && !isSeconds(n.window_s)) errors.push(k + '.window_s must be a positive number');
      if (n.unit !== undefined && !isText(n.unit)) errors.push(k + '.unit must be one line of text');
    });
  }
  const a = t.availability;
  if (a !== undefined && (!isMap(a) || unknownKeys(a, ['target', 'window_s'], at).length || typeof a.target !== 'number' || !(a.target > 0 && a.target <= 1) ||
      (a.window_s !== undefined && !isSeconds(a.window_s))))
    errors.push(at + '.availability requires a target above 0 and at most 1, and may set window_s');
  if (isMap(a) && a.window_s === undefined && t.errors === undefined) errors.push(at + '.availability.window_s is required when the target has no errors watch: one sample shows no availability');
  const x = t.exposure;
  if (x !== undefined) {
    if (!isMap(x) || unknownKeys(x, ['limit_percent', 'window_s'], at).length || typeof x.limit_percent !== 'number' || !(x.limit_percent > 0 && x.limit_percent < 100) ||
        (x.window_s !== undefined && !isSeconds(x.window_s)))
      errors.push(at + '.exposure requires limit_percent above 0 and below 100, and may set window_s');
    if (t.provider !== 'pipeline' || !Array.isArray(t.environments) || t.environments.indexOf('production') === -1)
      errors.push(at + '.exposure requires provider pipeline with a production environment');
  }
  const s = t.service;
  if (s !== undefined) {
    if (!isMap(s)) errors.push(at + '.service must be a map');
    else {
      errors.push(...unknownKeys(s, ['owner', 'budget', 'recovery', 'review_at'], at + '.service'));
      if (s.owner !== undefined && !isText(s.owner)) errors.push(at + '.service.owner must be one line of text');
      const b = s.budget;
      if (b !== undefined && (!isMap(b) || unknownKeys(b, ['amount', 'currency', 'period', 'url', 'field'], at).length ||
          typeof b.amount !== 'number' || !(b.amount >= 0) || !isText(b.currency) || (b.period !== undefined && !isText(b.period)) ||
          (b.url !== undefined && !httpAddress(b.url)) || (b.field !== undefined && !isText(b.field))))
        errors.push(at + '.service.budget requires amount and currency, and may set period, url and field');
      const r = s.recovery;
      if (r !== undefined && (!isMap(r) || unknownKeys(r, ['plan', 'exercised_at'], at).length || !isText(r.plan) ||
          (r.exercised_at !== undefined && !isText(r.exercised_at))))
        errors.push(at + '.service.recovery requires plan, and may set exercised_at');
      if (s.review_at !== undefined && !isText(s.review_at)) errors.push(at + '.service.review_at must be a date');
    }
  }
  const tr = t.traces;
  if (tr !== undefined && (!isMap(tr) || unknownKeys(tr, ['url', 'file'], at).length || (tr.url === undefined) === (tr.file === undefined) ||
      (tr.url !== undefined && !httpAddress(tr.url)) ||
      (tr.file !== undefined && (!isText(tr.file) || /^[\\/]|^-/.test(tr.file) || tr.file.split(/[\\/]/).indexOf('..') !== -1))))
    errors.push(at + '.traces requires one of url or file (a path inside the repository)');
  return errors;
}

function targetErrors(t, at) {
  if (!isMap(t)) return [at + ' must be a map'];
  const errors = unknownKeys(t, TARGET_KEYS, at);
  errors.push(...watchFieldErrors(t, at));
  if (typeof t.name !== 'string' || !TARGET_NAME.test(t.name)) errors.push(at + '.name must be 1 to 40 of a-z 0-9 -');
  if (!Array.isArray(t.environments) || t.environments.length === 0 || !t.environments.every(function (e) { return ENVIRONMENTS.indexOf(e) !== -1; })) errors.push(at + '.environments must list one or more of ' + ENVIRONMENTS.join(', '));
  if (typeof t.provider !== 'string' || !PROVIDER_NAME.test(t.provider)) errors.push(at + '.provider must be the name of a deploy provider: lowercase letters, digits and -');
  if (t.approvers !== undefined && (!isTextList(t.approvers) || !t.approvers.length ||
      t.approvers.some(name => name.trim() !== name) || new Set(t.approvers).size !== t.approvers.length))
    errors.push(at + '.approvers must list distinct service owner names');
  if (t.change_windows !== undefined && (!Array.isArray(t.change_windows) || !t.change_windows.length ||
      !t.change_windows.every(w => isMap(w) && !unknownKeys(w, ['start', 'end'], at).length && utcInstant(w.start) < utcInstant(w.end))))
    errors.push(at + '.change_windows must list UTC start and end instants in increasing order');
  if (t.pipeline !== undefined) {
    let pipeline = t.pipeline;
    if (isMap(pipeline) && pipeline.guarded_rollback !== undefined) {
      if (t.provider !== 'pipeline' || pipeline.guarded_rollback !== true)
        errors.push(at + '.pipeline.guarded_rollback requires provider pipeline and the value true');
      pipeline = { ...pipeline };
      delete pipeline.guarded_rollback;
    }
    if (isMap(pipeline) && (pipeline.image !== undefined || pipeline.image_signer !== undefined)) {
      if (t.provider !== 'pipeline' || t.database !== undefined || !signedImageTemplate(pipeline.image) ||
          typeof pipeline.image_signer !== 'string' || !/^(?!0{64}$)[a-f0-9]{64}$/.test(pipeline.image_signer) ||
          !isText(pipeline.repo) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pipeline.repo) ||
          !isText(pipeline.ref) || !/^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(pipeline.ref) ||
          !isText(pipeline.workflow) || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/.test(pipeline.workflow))
        errors.push(at + '.pipeline requires an image template, signing key, repo, branch ref, workflow filename and no database for signed rollouts');
    }
    errors.push(...textMapErrors(pipeline, ['workflow', 'ref', 'repo', 'watch_s', 'poll_s', 'image', 'image_signer'], ['workflow'], at + '.pipeline'));
  }
  else if (t.provider === 'pipeline') errors.push(at + '.pipeline is required: it names the workflow file of your own pipeline');
  if (t.kubernetes !== undefined) textMapErrors(t.kubernetes, ['namespace', 'deployment', 'container', 'image', 'image_signer', 'context', 'rollout_s'], ['namespace', 'deployment', 'image'], at + '.kubernetes').forEach(function (e) { errors.push(e); });
  else if (t.provider === 'kubernetes') errors.push(at + '.kubernetes is required: it names the namespace, the deployment and the image (with {commit} in it)');
  if (isMap(t.kubernetes)) {
    if (t.kubernetes.image_signer !== undefined && t.provider !== 'kubernetes')
      errors.push(at + '.kubernetes.image_signer requires provider kubernetes');
    errors.push(...kubernetesErrors(t.kubernetes, t.environments, at + '.kubernetes'));
  }
  if (t.gitops !== undefined) {
    gitopsErrors(t.gitops, t.environments, at + '.gitops').forEach(function (e) { errors.push(e); });
    if (isMap(t.gitops) && t.provider !== 'gitops' &&
        ['image_signer', 'controller_signer', 'controller_id'].some(key => t.gitops[key] !== undefined))
      errors.push(at + '.gitops controller observation requires provider gitops');
  }
  else if (t.provider === 'gitops') errors.push(at + '.gitops is required: it names the repo, the path, the image (with {commit} in it) and the port');
  if (t.command !== undefined) commandErrors(t.command, at + '.command').forEach(function (e) { errors.push(e); });
  else if (t.provider === 'command') errors.push(at + '.command is required: it lists the deploy and rollback commands');
  if (t.local !== undefined) localErrors(t.local, t.environments, at + '.local').forEach(function (e) { errors.push(e); });
  else if (t.provider === 'local') errors.push(at + '.local is required: it names the start command and the port');
  if (t.secrets_from !== undefined) secretsFromErrors(t.secrets_from, at + '.secrets_from').forEach(function (e) { errors.push(e); });
  if (t.url !== undefined && t.provider === 'local') errors.push(at + '.url does not go with provider local: the app answers on the port you named on this machine');
  if (t.url !== undefined) textMapErrors(t.url, ENVIRONMENTS, [], at + '.url').forEach(function (e) { errors.push(e); });
  if (isMap(t.url)) ENVIRONMENTS.forEach(function (e) { if (t.url[e] !== undefined && !/^https?:\/\/[^\s/@]+(\/[^\s]*)?$/.test(t.url[e])) errors.push(at + '.url.' + e + ' must be an http or https address with no user name in it'); });
  if (t.health_path !== undefined && !(isText(t.health_path) && t.health_path[0] === '/')) errors.push(at + '.health_path must start with /');
  if (t.database !== undefined) {
    const db = isMap(t.database) ? { ...t.database } : t.database;
    if (isMap(db) && db.drain !== undefined) {
      const d = db.drain, key = at + '.database.drain';
      delete db.drain;
      const identifier = v => isText(v) && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(v);
      if (t.provider !== 'rehearsal' || !Array.isArray(t.environments) || t.environments.includes('production'))
        errors.push(key + ' requires a local preview or staging rehearsal');
      if (!isMap(d) || Object.keys(d).some(k => !['schema', 'partitions', 'table', 'column', 'compatible_schemas'].includes(k)) ||
          !identifier(d.table) || !identifier(d.column) ||
          /^(sqlite_|loki_queue_)/i.test(d.table) || !isText(d.schema) || !isTextList(d.partitions) ||
          !d.partitions.length || new Set(d.partitions).size !== d.partitions.length)
        errors.push(key + ' requires schema, unique partitions and the previous reader table and column');
      else if (d.compatible_schemas !== undefined && (!isTextList(d.compatible_schemas) || d.compatible_schemas.length > 32 ||
          d.compatible_schemas.some(v => v.trim() !== v || v.toLowerCase() === d.schema.trim().toLowerCase()) ||
          new Set(d.compatible_schemas).size !== d.compatible_schemas.length))
        errors.push(key + '.compatible_schemas must list up to 32 distinct compatible schemas excluding the retiring schema');
    }
    if (isMap(db) && db.engine !== undefined) {
      if (db.engine !== 'postgres' || t.provider !== 'rehearsal' || t.database.drain === undefined)
        errors.push(at + '.database.engine takes postgres, and only beside drain on a rehearsal target');
      delete db.engine;
    }
    textMapErrors(db, ['provider', 'project', 'database', 'role'], [], at + '.database').forEach(function (e) { errors.push(e); });
  }
  if (isMap(t.database) && t.database.provider !== undefined && !(typeof t.database.provider === 'string' && PROVIDER_NAME.test(t.database.provider))) errors.push(at + '.database.provider must be the name of a database provider: lowercase letters, digits and -');
  if (isMap(t.database) && t.database.provider !== undefined && (t.database.provider === 'rehearsal') !== (t.provider === 'rehearsal')) errors.push(at + '.database.provider: a rehearsal goes with a rehearsal, and a real provider with a real one');
  if (t.read_only_checks !== undefined && !isTextList(t.read_only_checks)) errors.push(at + '.read_only_checks must be a list of script paths');
  if (t.journey_monitor !== undefined) {
    const m = t.journey_monitor, key = at + '.journey_monitor';
    if (t.provider === 'local' || t.provider === 'rehearsal' || !Array.isArray(t.environments) ||
        !(t.environments.includes('staging') || t.environments.includes('production')))
      errors.push(key + ' requires staging or production on a provider other than local or rehearsal');
    if (!isMap(m) || Object.keys(m).length !== 4)
      errors.push(key + ' requires exactly version, public_key, max_age_s and auto_rollback');
    else {
      errors.push(...unknownKeys(m, ['version', 'public_key', 'max_age_s', 'auto_rollback'], key));
      if (m.version !== 1) errors.push(key + '.version must be 1');
      if (typeof m.public_key !== 'string' || !/^[a-f0-9]{64}$/.test(m.public_key))
        errors.push(key + '.public_key must be a raw Ed25519 public key in lowercase hex');
      if (!Number.isSafeInteger(m.max_age_s) || m.max_age_s < 30 || m.max_age_s > 300)
        errors.push(key + '.max_age_s must be a whole number from 30 to 300 seconds');
      if (typeof m.auto_rollback !== 'boolean') errors.push(key + '.auto_rollback must be true or false');
    }
  }
  if (t.phase_effects !== undefined) {
    const e = t.phase_effects, key = at + '.phase_effects';
    if (t.provider !== 'rehearsal' || t.health_path !== '/health' || !isMap(t.url) ||
        !ENVIRONMENTS.every(function (name) { return /^http:\/\/127\.0\.0\.1:[0-9]+\/[a-zA-Z0-9_/-]+$/.test(t.url[name]); }) ||
        Object.keys(t).some(function (k) { return !['name', 'environments', 'provider', 'url', 'health_path', 'phase_effects'].includes(k); })) {
      errors.push(key + ' requires a local loopback rehearsal with only health checks');
    }
    if (!isMap(e) || e.version !== 1 || !Number.isInteger(e.max_age_s) || e.max_age_s < 1 || e.max_age_s > 3600)
      errors.push(key + ' requires version 1 and max_age_s from 1 to 3600 seconds');
    else {
      errors.push(...unknownKeys(e, ['version', 'max_age_s', 'match_operations', 'expected_operations_sha256', 'expected_outcomes_sha256', 'report_keys'], key));
      if (e.match_operations !== undefined && e.match_operations !== true)
        errors.push(key + '.match_operations must be true when present');
      if (e.expected_operations_sha256 !== undefined && (e.match_operations !== true ||
          typeof e.expected_operations_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.expected_operations_sha256)))
        errors.push(key + '.expected_operations_sha256 requires match_operations and a lowercase SHA-256 digest');
      if (e.expected_outcomes_sha256 !== undefined || e.report_keys !== undefined) {
        const hex = function (s) { return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s); };
        const keys = e.report_keys;
        if (!hex(e.expected_operations_sha256) || !hex(e.expected_outcomes_sha256) || e.match_operations !== true)
          errors.push(key + ' requires both expected digests and match_operations for signed outcomes');
        if (!isMap(keys) || Object.keys(keys).length !== 2 || !hex(keys.sender) || !hex(keys.receiver) || keys.sender === keys.receiver)
          errors.push(key + '.report_keys requires distinct sender and receiver Ed25519 public keys in lowercase hex');
      }
    }
  }
  if (t.preview_writes !== undefined) {
    const w = t.preview_writes, key = at + '.preview_writes';
    const digest = function (s) { return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s); };
    if (!Array.isArray(t.environments) || !t.environments.includes('preview')) errors.push(key + ' requires a preview environment');
    if (!isMap(w)) errors.push(key + ' must name a trusted local handler and the hashes of its checks');
    else {
      errors.push(...unknownKeys(w, ['handler', 'sha256', 'checks'], key));
      if (!isText(w.handler) || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.mjs$/.test(w.handler)) errors.push(key + '.handler must be a relative .mjs file');
      if (!digest(w.sha256)) errors.push(key + '.sha256 must be the SHA-256 of the approved handler');
      if (!Array.isArray(w.checks) || !w.checks.length || w.checks.length > 32 || !w.checks.every(digest) || new Set(w.checks).size !== w.checks.length) errors.push(key + '.checks must list 1 to 32 different SHA-256 hashes of approved HTTP checks');
    }
  }
  if (t.errors !== undefined) textMapErrors(t.errors, ['url', 'field', 'window_s', 'max_new'], ['url', 'field'], at + '.errors').forEach(function (e) { errors.push(e); });
  return errors;
}

function productionErrors(p) {
  if (!isMap(p)) return ['production must be a map'];
  const errors = unknownKeys(p, PRODUCTION_KEYS, 'production');
  const names = {};
  if (p.targets !== undefined && !Array.isArray(p.targets)) errors.push('production.targets must be a list');
  (Array.isArray(p.targets) ? p.targets : []).forEach(function (t, i) {
    targetErrors(t, 'production.targets[' + i + ']').forEach(function (e) { errors.push(e); });
    if (t && names[t.name]) errors.push('production.targets[' + i + ']: the name ' + t.name + ' is used twice');
    if (t) names[t.name] = true;
  });
  if (p.approvers !== undefined && !Array.isArray(p.approvers)) errors.push('production.approvers must be a list');
  (Array.isArray(p.approvers) ? p.approvers : []).forEach(function (a, i) {
    const at = 'production.approvers[' + i + ']';
    if (!isMap(a)) { errors.push(at + ' must be a map'); return; }
    unknownKeys(a, ['name', 'team', 'classes'], at).forEach(function (e) { errors.push(e); });
    if (!isText(a.name)) errors.push(at + '.name must name one person');
    if (a.team !== undefined && !isText(a.team)) errors.push(at + '.team must be one team name');
    if (a.classes !== undefined && !(Array.isArray(a.classes) && a.classes.length > 0 && a.classes.every(function (c) { return HOLD_CLASSES.indexOf(c) !== -1; }))) errors.push(at + '.classes must list one or more of ' + HOLD_CLASSES.join(', '));
  });
  if (p.merge_without_review !== undefined && !isTextList(p.merge_without_review)) errors.push('production.merge_without_review must be a list of change categories');
  if (p.data_class !== undefined && DATA_CLASSES.indexOf(p.data_class) === -1) errors.push('production.data_class must be one of ' + DATA_CLASSES.join(', '));
  return errors;
}

// B3 BUDGETS. `budgets` is a list of spend limits, each for one scope (a repository, an organisation, or a team of an organisation) and one
// calendar period in UTC (day; week from Monday 00:00; month from the 1st 00:00). Only the spend action reads them: a run start asks
// `spend` with the period usage the Control Plane reports. A block the engine cannot read is a structural error, so it denies every action.
const BUDGET_PERIODS = ['day', 'week', 'month'];
const BUDGET_KEYS = ['name', 'org', 'team', 'repo', 'period', 'max_usd', 'max_tokens', 'max_runs'];
const BUDGET_LIMITS = ['max_usd', 'max_tokens', 'max_runs'];
const isWhole = function (v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0; };

function budgetErrors(list) {
  if (!Array.isArray(list)) return ['budgets must be a list'];
  const errors = [];
  const seen = {};
  list.forEach(function (b, i) {
    const at = 'budgets[' + i + ']';
    if (!b || typeof b !== 'object' || Array.isArray(b)) { errors.push(at + ': must be a map'); return; }
    Object.keys(b).forEach(function (k) { if (BUDGET_KEYS.indexOf(k) === -1) errors.push(at + '.' + k + ': unknown key (expected ' + BUDGET_KEYS.join(', ') + ')'); });
    if (typeof b.name !== 'string' || !b.name.trim()) errors.push(at + ': name is required');
    else if (seen[b.name.trim().toLowerCase()]) errors.push(at + ': name ' + b.name.trim() + ' is used twice');
    else seen[b.name.trim().toLowerCase()] = true;
    ['org', 'team', 'repo'].forEach(function (k) {
      if (b[k] !== undefined && (typeof b[k] !== 'string' || !b[k].trim() || b[k].indexOf('*') !== -1)) errors.push(at + '.' + k + ' must be one exact name (no list, no *)');
    });
    const scoped = (b.repo !== undefined ? 1 : 0) + (b.org !== undefined && b.team === undefined ? 1 : 0) + (b.team !== undefined ? 1 : 0);
    if (scoped !== 1 || (b.repo !== undefined && (b.org !== undefined || b.team !== undefined)) || (b.team !== undefined && b.org === undefined)) {
      errors.push(at + ': scope must be exactly one of repo, org, or org with team');
    }
    if (BUDGET_PERIODS.indexOf(b.period) === -1) errors.push(at + '.period must be one of: ' + BUDGET_PERIODS.join(', '));
    if (!BUDGET_LIMITS.some(function (k) { return b[k] !== undefined; })) errors.push(at + ': names no limit (max_usd, max_tokens or max_runs)');
    if (b.max_usd !== undefined && !(typeof b.max_usd === 'number' && Number.isFinite(b.max_usd) && b.max_usd >= 0)) errors.push(at + '.max_usd must be a non-negative number of US dollars');
    ['max_tokens', 'max_runs'].forEach(function (k) { if (b[k] !== undefined && !isWhole(b[k])) errors.push(at + '.' + k + ' must be a non-negative whole number'); });
  });
  return errors;
}

/** The UTC calendar period holding nowMs: { since, until } as ISO strings, since inclusive and until exclusive. until is when the budget resets. */
function periodWindow(period, nowMs) {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  let s, u;
  if (period === 'day') { s = Date.UTC(y, m, day); u = Date.UTC(y, m, day + 1); }
  else if (period === 'week') { const back = (d.getUTCDay() + 6) % 7; s = Date.UTC(y, m, day - back); u = Date.UTC(y, m, day - back + 7); }
  else { s = Date.UTC(y, m, 1); u = Date.UTC(y, m + 1, 1); }
  return { since: new Date(s).toISOString(), until: new Date(u).toISOString() };
}

/** Whole micro-dollars (1e-6 USD), the unit every budget comparison is made in: a limit is rounded once to the nearest micro-dollar. */
const usdMicros = function (usd) { return Math.round(usd * 1e6); };
const fmtUsd = function (micros) { return '$' + (micros / 1e6).toFixed(2); };

// -------------------------------------------------------------------
// Policy Engine class
// -------------------------------------------------------------------

class PolicyEngine {
  /**
   * @param {string} projectDir - Root directory of the project (contains .loki/)
   * @param {object} [options]
   * @param {boolean} [options.watch=false] - Watch policy file for changes
   */
  constructor(projectDir, options) {
    this._workDir = path.resolve(projectDir || process.cwd()); // where the command runs (its origin; a linked worktree's runs)
    this._projectDir = policyRoot(this._workDir); // the main checkout: its policies file, approvals and decision log govern every worktree
    this._options = options || {};
    this._policies = null;       // parsed policy object (cached)
    this._policyPath = null;     // resolved path to policy file
    this._loaded = false;
    this._watcher = null;
    this._validationErrors = [];
    this._revision = null;       // sha256 of the policy file bytes (run.started policy_revision)
    this._structuralErrors = []; // a rules list, rule, actions map or scope block the engine cannot read: every action is denied
    this._globalPath = null;     // the global policy file when a project file is the policy
    this._globalPolicies = null; // its parsed content (only its deny and require_approval entries and its scope are used)
    this._globalRevision = null; // sha256 of its bytes
    this._originRepo = undefined; // owner/repo from git, read once and only when a rule names repo

    this._init();
  }

  // -----------------------------------------------------------------
  // Initialization
  // -----------------------------------------------------------------

  _init() {
    const lokiDir = path.join(this._projectDir, '.loki');
    const jsonPath = path.join(lokiDir, 'policies.json');
    const yamlPath = path.join(lokiDir, 'policies.yaml');

    // The dashboard writes policies to ~/.loki/policies.json
    // (dashboard/api_v2.py:75,105 via LOKI_DATA_DIR, default ~/.loki) while this
    // reader only ever looked project-local. The ONE existing writer therefore
    // fed a file this reader never opened, and an operator who created a policy
    // through the UI got no enforcement at all and no error saying why.
    //
    // Project-local still WINS: a repo that ships its own policy must not be
    // silently overridden by a machine-global one. The global file is a
    // fallback, consulted only when the project defines nothing.
    const globalDir = path.join(
      process.env.LOKI_DATA_DIR || path.join(os.homedir(), '.loki'));
    const globalJson = path.join(globalDir, 'policies.json');
    const globalYaml = path.join(globalDir, 'policies.yaml');

    // Try JSON first, then YAML, project-local before global. When both a
    // project and a global file exist, the project file is the policy and the
    // global file's deny and require_approval rules and actions still apply
    // (the strictest wins), so a repository cannot drop an organisation deny.
    const found = fs.existsSync(jsonPath) ? jsonPath : fs.existsSync(yamlPath) ? yamlPath : null;
    this._targetsPath = found; // where the person's yes for a deploy target is kept, whether or not the file sets a policy
    // a policies.json that holds only that yes hides no policies.yaml beside it: the YAML file is then the policy
    const projectPath = !onlyTargets(found) ? found : fs.existsSync(yamlPath) ? yamlPath : null;
    if (this._workDir !== this._projectDir) {
      // review A2 item 3: a policies file inside a linked worktree is not the policy; refuse it rather than skip it silently
      const own = ['policies.json', 'policies.yaml'].map(function (f) { return path.join(this._workDir, '.loki', f); }, this).filter(function (f) { return fs.existsSync(f); })[0];
      if (own) {
        this._policyPath = own;
        this._validationErrors = ['Failed to load policy file: ' + own + ' is in a linked git worktree; the main checkout ' + this._projectDir + ' holds the policy for every worktree. Move the rules to ' + path.join(this._projectDir, '.loki') + ' and delete this file'];
        this._policies = null;
        this._loaded = true;
        return;
      }
    }
    const globalPath = fs.existsSync(globalJson) ? globalJson : fs.existsSync(globalYaml) ? globalYaml : null;
    if (projectPath && globalPath && path.resolve(globalPath) !== path.resolve(projectPath)) this._globalPath = globalPath;
    if (projectPath) {
      this._policyPath = projectPath;
    } else if (globalPath) {
      this._policyPath = globalPath;
    } else {
      // No policy file -- zero overhead mode
      this._policies = null;
      this._loaded = true;
      return;
    }

    this._loadPolicies();

    if (this._options.watch) {
      this._startWatcher();
    }
  }

  _loadPolicies() {
    if (!this._policyPath) return;

    try {
      const read = readPolicyFile(this._policyPath);
      this._revision = read.revision;
      const parsed = read.parsed;

      this._validationErrors = this._validatePolicies(parsed);
      this._structuralErrors = structuralErrors(parsed);
      if (this._globalPath) {
        let g;
        try { g = readPolicyFile(this._globalPath); } catch (e) { throw new Error('global policy file ' + this._globalPath + ': ' + e.message); }
        this._globalRevision = g.revision;
        this._globalPolicies = g.parsed;
        const self = this;
        structuralErrors(g.parsed).forEach(function (e) { self._structuralErrors.push('global: ' + e); });
      }
      if (this._validationErrors.length > 0) {
        // Still load, but track errors
      }

      this._policies = parsed;
      this._loaded = true;
    } catch (err) {
      this._validationErrors = ['Failed to load policy file: ' + err.message];
      this._policies = null;
      this._loaded = true;
    }
  }

  _validatePolicies(parsed) {
    const errors = [];
    if (!parsed || typeof parsed !== 'object') {
      errors.push('Policy file must be a YAML/JSON object');
      return errors;
    }

    const policies = parsed.policies || parsed;

    validateAutonomy(policies).forEach(function (e) { errors.push('autonomy: ' + e); });

    if (policies.pre_execution && Array.isArray(policies.pre_execution)) {
      const knownRuleKeys = Object.keys(RULE_EVALUATORS);
      policies.pre_execution.forEach(function (entry, i) {
        const result = validatePreExecution(entry);
        if (!result.valid) {
          errors.push('pre_execution[' + i + ']: ' + result.errors.join(', '));
        }
        // Warn when rule string doesn't match any known evaluator (likely typo).
        // This is a warning (not a hard error) to preserve forward-compatibility
        // for future custom rule strings.
        if (entry && typeof entry.rule === 'string') {
          const recognized = knownRuleKeys.some(function (k) {
            return entry.rule === k || entry.rule.startsWith(k);
          });
          if (!recognized) {
            errors.push('pre_execution[' + i + ']: warning: rule "' + entry.rule + '" is not recognized by any built-in evaluator and will always pass');
          }
        }
      });
    }
    if (policies.pre_deployment && Array.isArray(policies.pre_deployment)) {
      policies.pre_deployment.forEach(function (entry, i) {
        const result = validatePreDeployment(entry);
        if (!result.valid) {
          errors.push('pre_deployment[' + i + ']: ' + result.errors.join(', '));
        }
      });
    }
    if (policies.resource && Array.isArray(policies.resource)) {
      policies.resource.forEach(function (entry, i) {
        const result = validateResource(entry);
        if (!result.valid) {
          errors.push('resource[' + i + ']: ' + result.errors.join(', '));
        }
      });
    }
    if (policies.data && Array.isArray(policies.data)) {
      policies.data.forEach(function (entry, i) {
        const result = validateData(entry);
        if (!result.valid) {
          errors.push('data[' + i + ']: ' + result.errors.join(', '));
        }
      });
    }
    if (policies.approval_gates && Array.isArray(policies.approval_gates)) {
      policies.approval_gates.forEach(function (entry, i) {
        const result = validateApprovalGate(entry);
        if (!result.valid) {
          errors.push('approval_gates[' + i + ']: ' + result.errors.join(', '));
        }
      });
    }
    if (policies.rules !== undefined) {
      if (!Array.isArray(policies.rules)) {
        errors.push('rules must be a list');
      } else {
        policies.rules.forEach(function (entry, i) {
          const result = validateRule(entry);
          if (!result.valid) errors.push('rules[' + i + ']: ' + result.errors.join(', '));
        });
      }
    }
    if (policies.scope !== undefined) {
      if (!policies.scope || typeof policies.scope !== 'object' || Array.isArray(policies.scope)) {
        errors.push('scope must be an object keyed by: ' + SCOPE_KEYS.join(', '));
      } else {
        Object.keys(policies.scope).forEach(function (k) {
          if (SCOPE_KEYS.indexOf(k) === -1) errors.push('scope.' + k + ': unknown scope key (expected ' + SCOPE_KEYS.join(', ') + ')');
          else if (typeof policies.scope[k] !== 'string' || policies.scope[k] === '') errors.push('scope.' + k + ' must be a non-empty string');
        });
      }
    }

    return errors;
  }

  _startWatcher() {
    if (!this._policyPath || this._watcher) return;
    const self = this;
    // fs.watchFile uses polling, works on all platforms
    fs.watchFile(this._policyPath, { interval: 1000 }, function () {
      self._loadPolicies();
    });
    this._watcher = true;
  }

  // -----------------------------------------------------------------
  // Public: evaluate
  // -----------------------------------------------------------------

  /**
   * Evaluate policies for a given enforcement point.
   *
   * @param {string} enforcementPoint - One of: pre_execution, pre_deployment, resource, data
   * @param {object} context - Contextual data for evaluation
   * @returns {{ allowed: boolean, decision: string, reason: string, requiresApproval: boolean, violations: Array }}
   */
  evaluate(enforcementPoint, context) {
    return this._evaluate(enforcementPoint, context).result;
  }

  /**
   * evaluate() plus what decided it: meta.rule (the rule, actions.<a>,
   * autonomy or pre_deployment entry that decided, null when nothing did),
   * meta.scope (the matched rule's scope keys), meta.named (the policy names
   * this action) and meta.inputScope (the scope values the rules were matched
   * against).
   */
  _evaluate(enforcementPoint, context, opts) {
    const meta = { rule: null, scope: null, named: false, inputScope: {} };
    return { result: this._evaluateWith(enforcementPoint, context, meta, opts || {}), meta: meta };
  }

  /** opts.approvedAction: the action gate's require_approval has a valid approval, so it counts as allow; the rest of the point still decides. */
  _evaluateWith(enforcementPoint, context, meta, opts) {
    // No policies loaded: instant ALLOW
    if (!this._policies) {
      return {
        allowed: true,
        decision: Decision.ALLOW,
        reason: 'No policies configured',
        requiresApproval: false,
        violations: [],
      };
    }

    const policies = this._policies.policies || this._policies;

    // A file the engine cannot read whole decides nothing but deny for every action, and names it, so no caller skips it.
    if (enforcementPoint === 'pre_deployment' && context && context.action && this._structuralErrors.length) {
      const why = 'policy file is invalid (fail-closed): ' + this._structuralErrors.join('; ');
      meta.rule = 'policy-file'; meta.scope = null; meta.named = true;
      return { allowed: false, decision: Decision.DENY, reason: why, requiresApproval: false, violations: [{ name: 'policy-file', action: 'deny', reason: why }] };
    }
    // Autonomy ladder, actions.<a> and scoped rules: only consulted for a pre_deployment check that names an action.
    if (enforcementPoint === 'pre_deployment' && context && context.action) {
      const gate = this._decideAction(policies, context, meta);
      if (gate && !(opts && opts.approvedAction && gate.decision === Decision.REQUIRE_APPROVAL)) return gate;
    }

    const entries = policies[enforcementPoint];
    // pre_deployment gates (passed_gates) judge pr, push and deploy. merge, run, spend and incident are not deployments and
    // send no passed_gates, so a gate list must not deny every one of them (review S1).
    if (enforcementPoint === 'pre_deployment' && context && NAMED_ONLY_ACTIONS.indexOf(context.action) !== -1 && Array.isArray(entries) && entries.length) {
      return { allowed: true, decision: Decision.ALLOW, reason: 'pre_deployment gates do not apply to ' + context.action, requiresApproval: false, violations: [] };
    }

    if (!entries || !Array.isArray(entries) || entries.length === 0) {
      return {
        allowed: true,
        decision: Decision.ALLOW,
        reason: 'No policies defined for ' + enforcementPoint,
        requiresApproval: false,
        violations: [],
      };
    }

    const ctx = context || {};
    const violations = [];
    let requiresApproval = false;

    switch (enforcementPoint) {
      case 'pre_execution':
        this._evaluatePreExecution(entries, ctx, violations);
        break;
      case 'pre_deployment':
        this._evaluatePreDeployment(entries, ctx, violations);
        break;
      case 'resource':
        this._evaluateResource(entries, ctx, violations);
        break;
      case 'data':
        this._evaluateData(entries, ctx, violations);
        break;
      default:
        return {
          allowed: true,
          decision: Decision.ALLOW,
          reason: 'Unknown enforcement point: ' + enforcementPoint,
          requiresApproval: false,
          violations: [],
        };
    }

    // Check for approval requirements
    for (let i = 0; i < violations.length; i++) {
      if (violations[i].action === 'require_approval') {
        requiresApproval = true;
      }
    }

    const denied = violations.some(function (v) { return v.action === 'deny'; });
    const decider = violations.filter(function (v) { return v.action === (denied ? 'deny' : 'require_approval'); })[0];
    if (decider) { meta.rule = decider.name === undefined ? null : String(decider.name); meta.scope = null; }

    if (denied) {
      return {
        allowed: false,
        decision: Decision.DENY,
        reason: violations.map(function (v) { return v.name + ': ' + v.reason; }).join('; '),
        requiresApproval: false,
        violations: violations,
      };
    }

    if (requiresApproval) {
      return {
        allowed: false,
        decision: Decision.REQUIRE_APPROVAL,
        reason: violations.map(function (v) { return v.name + ': ' + v.reason; }).join('; '),
        requiresApproval: true,
        violations: violations,
      };
    }

    return {
      allowed: true,
      decision: Decision.ALLOW,
      reason: 'All policies passed',
      requiresApproval: false,
      violations: [],
    };
  }

  // -----------------------------------------------------------------
  // Enforcement evaluators (all synchronous)
  // -----------------------------------------------------------------

  _evaluatePreExecution(entries, context, violations) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const result = evaluateRule(entry.rule, context);
      // result: true = pass, false = fail, null = unknown rule (pass)
      if (result === false) {
        violations.push({
          name: entry.name,
          action: entry.action || 'deny',
          reason: 'Rule violated: ' + entry.rule,
        });
      }
    }
  }

  /**
   * Decide an action (pr|push|deploy) against `autonomy` and `actions`.
   * Returns a DENY / REQUIRE_APPROVAL result, or null when the action is
   * permitted (or no autonomy is configured). An unknown level fails closed.
   */
  _evaluateAutonomy(policies, action) {
    const level = NAMED_ONLY_ACTIONS.indexOf(action) !== -1 ? undefined : policies.autonomy; // merge/run/spend/incident: the level never decides them
    const override = policies.actions && typeof policies.actions === 'object' ? policies.actions[action] : undefined;
    if (level === undefined && override === undefined) return null;
    const mk = function (decision, reason) {
      return {
        allowed: false,
        decision: decision,
        reason: reason,
        requiresApproval: decision === Decision.REQUIRE_APPROVAL,
        violations: [{ name: 'autonomy', action: decision === Decision.DENY ? 'deny' : 'require_approval', reason: reason }],
      };
    };
    if (level !== undefined && !allowedActions(level)) return mk(Decision.DENY, 'unknown autonomy level "' + level + '" (fail-closed)'); // level is checked first: an actions.<a> allow never rescues an invalid level
    if (override === 'deny') return mk(Decision.DENY, 'actions.' + action + ' is deny');
    if (override === 'require_approval') return mk(Decision.REQUIRE_APPROVAL, 'actions.' + action + ' requires approval');
    if (override === 'allow') return null;
    if (override !== undefined) return mk(Decision.DENY, 'actions.' + action + ' has an unknown value (fail-closed)');
    const allowed = allowedActions(level);
    if (!allowed) return mk(Decision.DENY, 'unknown autonomy level "' + level + '" (fail-closed)');
    const key = action === 'push' ? 'pr' : action;
    if (allowed[key] === true) return null;
    return mk(Decision.DENY, 'autonomy ' + level + ' does not permit ' + action);
  }

  /**
   * One action against the autonomy ladder, actions.<a> and the scoped rules.
   * The strictest wins (deny over require_approval over allow); on a tie the
   * ladder decides, then the most specific rule, then the first in the file.
   * Returns the blocking result or null (permitted so far), and fills meta.
   */
  _decideAction(policies, context, meta) {
    const action = context.action;
    const namedOnly = NAMED_ONLY_ACTIONS.indexOf(action) !== -1;
    const actions = policies.actions && typeof policies.actions === 'object' && !Array.isArray(policies.actions) ? policies.actions : {};
    const override = actions[action];
    const rules = (Array.isArray(policies.rules) ? policies.rules : []).concat(this._inheritedRules());
    const unlisted = action === 'deploy' ? this._unlistedTarget(policies, context) : null;
    if (unlisted) {
      meta.named = true;
      meta.rule = 'production.targets';
      meta.scope = null;
      meta.inputScope = this._resolveScope(policies, context, rules);
      meta.requirements = [];
      return { allowed: false, decision: Decision.DENY, reason: unlisted, requiresApproval: false, violations: [{ name: 'production.targets', action: 'deny', reason: unlisted }] };
    }
    meta.named = override !== undefined || rules.some(function (r) { return r && r.action === action; })
      || (!namedOnly && policies.autonomy !== undefined);
    meta.inputScope = this._resolveScope(policies, context, rules);

    const gate = this._evaluateAutonomy(policies, action);
    meta.inheritedScope = this._globalPolicies ? this._resolveScope(policies, context, rules, true) : meta.inputScope;
    const ruled = this._evaluateRules(rules, context, meta.inputScope, meta.inheritedScope);
    if (action === 'spend') {
      const bud = this._evaluateBudgets(policies, context, meta);
      if (bud && (!ruled.block || RANK[RESULT_OF[bud.decision]] > RANK[RESULT_OF[ruled.block.decision]])) { ruled.block = bud; ruled.rule = meta.budgetRule; ruled.scope = meta.budgetScope; ruled.allowRule = null; }
    }
    const rank = function (r) { return r ? RANK[RESULT_OF[r.decision]] : -1; };
    // review A2 item 4: every matching require_approval rule and the action gate is a requirement of its own, each answered by its own source
    const reqs = [];
    if (gate && gate.decision === Decision.REQUIRE_APPROVAL) reqs.push({ rule: override !== undefined ? 'actions.' + action : 'autonomy', source: 'local' });
    ruled.matches.forEach(function (m) { if (m.res === 'require_approval' && !reqs.some(function (q) { return q.rule === m.name; })) reqs.push({ rule: m.name, source: m.source }); });
    meta.requirements = reqs;
    if (gate && rank(gate) >= rank(ruled.block)) {
      const badLevel = !namedOnly && policies.autonomy !== undefined && !allowedActions(policies.autonomy);
      meta.rule = !badLevel && override !== undefined ? 'actions.' + action : 'autonomy';
      meta.scope = null;
      return gate;
    }
    if (ruled.block) { meta.rule = ruled.rule; meta.scope = ruled.scope; meta.approvalSource = ruled.approvalSource; return ruled.block; }
    if (ruled.allowRule) { meta.rule = ruled.rule; meta.scope = ruled.scope; }
    else if (override === 'allow') meta.rule = 'actions.' + action;
    else if (!namedOnly && policies.autonomy !== undefined) meta.rule = 'autonomy';
    else if (meta.budgets) meta.rule = 'budgets';
    return null;
  }

  /** Why a deploy is not to a target on the allow list (production.targets), or null when it is or when no list is set. */
  _unlistedTarget(policies, context) {
    const list = policies.production && Array.isArray(policies.production.targets) ? policies.production.targets : null;
    if (!list) return null;
    const names = list.map(function (t) { return t.name; }).join(', ') || 'none';
    if (typeof context.target !== 'string' || !context.target) return 'this deploy names no target, and .loki/policies.json lists the allowed ones (' + names + '); use: loki deploy to <environment> --target <name>, or add --target <name>';
    const t = list.filter(function (x) { return x.name === context.target; })[0];
    if (!t) return 'target ' + context.target + ' is not on the allow list in .loki/policies.json (allowed: ' + names + ')';
    if (t.environments.indexOf(context.environment) === -1) return 'target ' + t.name + ' is not allowed in ' + String(context.environment || 'an unnamed environment') + ' (allowed: ' + t.environments.join(', ') + ')';
    if (!windowOpen(t, Date.now())) return 'target ' + t.name + ' is outside its change windows';
    return null;
  }

  /**
   * The production block and the team this repository belongs to, for the deploy step: { targets, approvers, merge_without_review, team }, or null when
   * the policy file has none. Throws when the policy file cannot be read whole, so a broken file never reads as "nothing is set".
   */
  production() {
    if (this.hasLoadErrors()) throw new Error(this._validationErrors.join('; '));
    if (this._structuralErrors.length) throw new Error(this._structuralErrors.join('; '));
    const p = this._policies ? (this._policies.policies || this._policies) : null;
    if (!p || p.production === undefined) return null;
    const list = function (v) { return Array.isArray(v) ? v : []; };
    const team = p.scope && typeof p.scope.team === 'string' && p.scope.team.trim() ? p.scope.team.trim() : null;
    return { targets: list(p.production.targets), approvers: list(p.production.approvers), merge_without_review: list(p.production.merge_without_review), team: team, ...(p.production.data_class !== undefined ? { data_class: p.production.data_class } : {}) };
  }

  /**
   * The global file's entries that still apply under a project file: its rules
   * that deny or require approval (an unknown result counts as deny) and its
   * actions.<a> deny or require_approval, as rules named global:actions.<a>.
   */
  _inheritedRules() {
    const g = this._globalPolicies && typeof this._globalPolicies === 'object' ? (this._globalPolicies.policies || this._globalPolicies) : null;
    if (!g) return [];
    const out = [];
    (Array.isArray(g.rules) ? g.rules : []).forEach(function (r, i) {
      if (r && typeof r === 'object' && r.result !== 'allow') out.push(Object.assign({}, r, { name: 'global:' + (typeof r.name === 'string' && r.name ? r.name : 'rules[' + i + ']'), _inherited: true }));
    });
    const acts = g.actions && typeof g.actions === 'object' && !Array.isArray(g.actions) ? g.actions : {};
    Object.keys(acts).forEach(function (a) {
      if (acts[a] === 'deny' || acts[a] === 'require_approval') out.push({ name: 'global:actions.' + a, action: a, result: acts[a], _inherited: true });
    });
    return out;
  }

  /**
   * The strictest matching rule for context.action: { block, rule, scope, allowRule }.
   * A scope key the rule names but the context cannot resolve (no git origin, no
   * scope block) does not stop a deny or require_approval rule: it applies, and
   * the reason says which key was unresolved. It does stop an allow rule.
   */
  _evaluateRules(rules, context, projectScope, globalScope) {
    let best = null;
    const matches = [];
    rules.forEach(function (r, i) {
      const scope = r && r._inherited && globalScope ? globalScope : projectScope; // an inherited global rule: context, global scope block, origin
      if (!r || typeof r !== 'object' || r.action !== context.action) return;
      let spec = 0;
      const unresolved = [];
      const restrictive = r.result !== 'allow';
      for (let k = 0; k < SCOPE_KEYS.length; k++) {
        const key = SCOPE_KEYS[k];
        if (r[key] === undefined) continue;
        if (scope[key] === undefined) {
          if (!restrictive) return;
          unresolved.push(key); spec++; continue;
        }
        const pats = Array.isArray(r[key]) ? r[key] : [r[key]];
        if (!pats.some(function (p) { return scopeValueMatches(p, scope[key]); })) return;
        spec++;
      }
      if (r.max_usd !== undefined || r.max_tokens !== undefined) {
        const over = (typeof r.max_usd === 'number' && typeof context.usd === 'number' && context.usd > r.max_usd)
          || (typeof r.max_tokens === 'number' && typeof context.tokens === 'number' && context.tokens > r.max_tokens);
        if (!over) return;
      }
      const known = r.result === 'allow' || r.result === 'deny' || r.result === 'require_approval';
      const res = known ? r.result : 'deny';
      matches.push({ name: typeof r.name === 'string' && r.name ? r.name : 'rules[' + i + ']', res: res, source: r.approval_source === 'github_review' ? 'github_review' : 'local' });
      if (!best || RANK[res] > RANK[best.res] || (RANK[res] === RANK[best.res] && spec > best.spec)) {
        best = { r: r, res: res, spec: spec, known: known, unresolved: unresolved, name: typeof r.name === 'string' && r.name ? r.name : 'rules[' + i + ']' };
      }
    });
    if (!best) return { block: null, rule: null, scope: null, allowRule: null, matches: matches };
    const matched = {};
    SCOPE_KEYS.forEach(function (k) { if (best.r[k] !== undefined) matched[k] = best.r[k]; });
    const scopeOut = Object.keys(matched).length ? matched : null;
    if (best.res === 'allow') return { block: null, rule: best.name, scope: scopeOut, allowRule: best.r, matches: matches };
    const approvalSource = best.res === 'require_approval' && best.r.approval_source === 'github_review' ? 'github_review' : 'local';
    const reason = (!best.known ? 'rule ' + best.name + ' has an unknown result (fail-closed)'
      : best.res === 'deny' ? 'rule ' + best.name + ' denies ' + context.action
        : 'rule ' + best.name + ' requires approval for ' + context.action)
      + (best.unresolved.length ? ' (scope ' + best.unresolved.join(', ') + ' could not be resolved, so the rule applies)' : '');
    const decision = best.res === 'deny' ? Decision.DENY : Decision.REQUIRE_APPROVAL;
    return {
      block: {
        allowed: false,
        decision: decision,
        reason: reason,
        requiresApproval: decision === Decision.REQUIRE_APPROVAL,
        violations: [{ name: best.name, action: best.res, reason: reason }],
      },
      rule: best.name,
      scope: scopeOut,
      allowRule: null,
      approvalSource: approvalSource,
      matches: matches,
    };
  }

  /**
   * Scope values the rules are matched against: the caller's context.scope
   * first, then the policy file's own `scope` block; repo falls back to the
   * git origin (read only when a rule for this action names repo).
   */
  _resolveScope(policies, context, rules, globalOnly) {
    const asMap = function (x) { return x && typeof x === 'object' && !Array.isArray(x) ? x : {}; };
    const g = this._globalPolicies && typeof this._globalPolicies === 'object' ? (this._globalPolicies.policies || this._globalPolicies) : {};
    // globalOnly (review A2 item 4): the scope an inherited global rule is matched against, which a project scope block cannot change
    const fileScope = globalOnly ? asMap(g.scope) : Object.assign({}, asMap(g.scope), asMap(policies.scope));
    const ctxScope = asMap(context.scope);
    const s = {};
    SCOPE_KEYS.forEach(function (k) {
      let v = ctxScope[k] !== undefined ? ctxScope[k] : fileScope[k];
      if (typeof v !== 'string') return;
      v = v.trim();
      if (k === 'repo' && /^[a-z][a-z0-9+.-]*:\/\/|^[^@/\s]+@[^:/\s]+:/i.test(v)) v = repoFromRemote(v) || ''; // a url (the pull request's, from loki merge) becomes the canonical repo
      if (v) s[k] = v;
    });
    // review A2 item 6: a caller that could not read the repository (loki merge when gh cannot read the pull request) says so; the
    // checkout's origin is then not a stand-in (a fork origin would dodge a repo rule), so a scoped deny or require_approval applies
    const unresolved = Array.isArray(context.scope_unresolved) ? context.scope_unresolved : [];
    unresolved.forEach(function (k) { delete s[k]; });
    if (s.repo === undefined && unresolved.indexOf('repo') === -1 && rules.some(function (r) { return r && r.action === context.action && r.repo !== undefined; })) {
      const o = this._gitOriginRepo();
      if (o) s.repo = o;
    }
    return s;
  }

  /** B3: the project file's budgets and the global file's (named global:<name>; a repository cannot drop an organisation's budget). */
  _allBudgets(policies) {
    const g = this._globalPolicies && typeof this._globalPolicies === 'object' ? (this._globalPolicies.policies || this._globalPolicies) : null;
    const own = policies && Array.isArray(policies.budgets) ? policies.budgets.map(function (b) { return { b: b, name: b.name.trim() }; }) : [];
    const inherited = g && Array.isArray(g.budgets) ? g.budgets.map(function (b) { return { b: b, name: 'global:' + b.name.trim() }; }) : [];
    return own.concat(inherited);
  }

  /** True when a loaded policy (project or global) declares a budgets key, valid or not. */
  declaresBudgets() {
    const has = function (x) { const p = x && typeof x === 'object' ? (x.policies || x) : null; return !!p && typeof p === 'object' && p.budgets !== undefined; };
    return has(this._policies) || has(this._globalPolicies);
  }

  /** B3: the repository a run here belongs to for budgets: the git origin (the origin_repo its events ship under), never a checkout scope block. */
  budgetRunRepo() {
    const o = this._gitOriginRepo();
    return o ? o.toLowerCase() : null;
  }

  /**
   * B3: the budgets that may apply to a run in this checkout, each with its period window (context.now, an ISO time, else now):
   * [{ name, scope: { org?, team?, repo? }, period, since, until, max_usd?, max_tokens?, max_runs?, unresolved? }].
   * A repo budget applies when it names this run's repository. An org or team budget is listed for every run: whether the run's repository is
   * in that organisation or team is the Control Plane's answer (usage.applies), from its own lists, never this checkout's scope block (lesson 1).
   * With no git origin the run's repository is unknown: every budget is listed with unresolved, and the spend decision denies (fail-closed).
   */
  budgetPlan(context) {
    const policies = this._policies ? (this._policies.policies || this._policies) : null;
    if (!policies || this._structuralErrors.length) return [];
    const ctx = context && typeof context === 'object' ? context : {};
    const list = this._allBudgets(policies);
    if (list.length === 0) return [];
    const runRepo = this.budgetRunRepo();
    const nowMs = typeof ctx.now === 'string' && !Number.isNaN(Date.parse(ctx.now)) ? Date.parse(ctx.now) : Date.now();
    const out = [];
    list.forEach(function (x) {
      const b = x.b, want = {};
      ['org', 'team', 'repo'].forEach(function (k) { if (b[k] !== undefined) want[k] = b[k].trim().toLowerCase(); });
      if (want.repo !== undefined && runRepo && want.repo !== runRepo) return;
      const w = periodWindow(b.period, nowMs);
      const e = { name: x.name, scope: want, period: b.period, since: w.since, until: w.until };
      BUDGET_LIMITS.forEach(function (k) { if (b[k] !== undefined) e[k] = b[k]; });
      if (!runRepo) e.unresolved = ['repo'];
      out.push(e);
    });
    return out;
  }

  /**
   * B3: the spend decision over the budgets that may apply. context.usage maps a budget name to the period usage the caller read from the
   * Control Plane ({ usd_micros, tokens, runs, unpriced_runs, applies? } or { error, not_determinable? }); usd_micros is the measured dollars
   * (priced runs plus priced sessions), so unpriced runs are not in it and the reason says so. A budget denies when used >= limit (whole
   * micro-dollars, tokens, runs), when the run's repository is unknown, when usage is missing or unreadable, or when the server says usage is
   * not determinable (a team or organisation with no repositories). applies false: the budget is not this run's. context.offline true (the
   * operator's LOKI_BUDGET_OFFLINE=1, set by the process that starts the run): no usage was read, every budget is listed as unchecked and none
   * decides, so the run starts under its per-run cap only. Fills meta.budgets with one status per budget.
   */
  _evaluateBudgets(policies, context, meta) {
    const plan = this.budgetPlan(context);
    if (plan.length === 0) return null;
    meta.named = true;
    const usage = context.usage && typeof context.usage === 'object' && !Array.isArray(context.usage) ? context.usage : {};
    const offline = context.offline === true;
    const status = [];
    let deny = null;
    plan.forEach(function (p) {
      const label = 'budget ' + p.name + ' (' + Object.keys(p.scope).map(function (k) { return k + ' ' + p.scope[k]; }).join(', ') + ', ' + p.period + ')';
      const st = { name: p.name, scope: p.scope, period: p.period, since: p.since, resets_at: p.until };
      status.push(st);
      if (offline) { st.state = 'unchecked'; st.error = 'LOKI_BUDGET_OFFLINE=1: usage not read'; return; }
      if (p.unresolved) { st.state = 'unresolved'; if (!deny) deny = { p: p, why: label + ': this run\'s repository (git origin) is unknown, so the budget cannot be checked (fail-closed)' }; return; }
      const u = usage[p.name];
      if (u && typeof u === 'object' && u.applies === false) { st.state = 'not_applicable'; return; }
      const ok = u && typeof u === 'object' && u.error === undefined && isWhole(u.usd_micros) && isWhole(u.tokens) && isWhole(u.runs);
      if (!ok) {
        const why = u && typeof u.error === 'string' ? u.error : 'no usage was read for this period';
        st.state = u && u.not_determinable === true ? 'not_determinable' : 'unread'; st.error = why;
        if (!deny) deny = { p: p, why: label + ': ' + (st.state === 'not_determinable' ? why : 'usage for this period could not be read (' + why + '), so the budget cannot be checked (fail-closed; LOKI_BUDGET_OFFLINE=1 starts under the per-run cap only)') };
        return;
      }
      const unpriced = isWhole(u.unpriced_runs) ? u.unpriced_runs : 0;
      st.usd_used_micros = u.usd_micros; st.tokens_used = u.tokens; st.runs_used = u.runs; st.unpriced_runs = unpriced;
      const over = [];
      if (p.max_usd !== undefined) {
        const lim = usdMicros(p.max_usd);
        st.usd_limit_micros = lim; st.headroom_usd_micros = Math.max(lim - u.usd_micros, 0);
        if (u.usd_micros >= lim) over.push(fmtUsd(u.usd_micros) + ' used of ' + fmtUsd(lim) + (unpriced ? ' (' + unpriced + ' unpriced run(s) are not in the dollar figure)' : ''));
      }
      if (p.max_tokens !== undefined) { st.tokens_limit = p.max_tokens; if (u.tokens >= p.max_tokens) over.push(u.tokens + ' tokens used of ' + p.max_tokens); }
      if (p.max_runs !== undefined) { st.runs_limit = p.max_runs; if (u.runs >= p.max_runs) over.push(u.runs + ' runs started of ' + p.max_runs); }
      st.state = over.length ? 'exceeded' : 'ok';
      if (over.length && !deny) deny = { p: p, why: label + ': ' + over.join('; ') + '; resets ' + p.until };
    });
    meta.budgets = status;
    if (!deny) return null;
    meta.budgetRule = 'budget:' + deny.p.name;
    meta.budgetScope = deny.p.scope;
    return { allowed: false, decision: Decision.DENY, reason: deny.why, requiresApproval: false, violations: [{ name: meta.budgetRule, action: 'deny', reason: deny.why }] };
  }

  _gitOriginRepo() {
    if (this._originRepo !== undefined) return this._originRepo;
    this._originRepo = null;
    try {
      const r = childProcess.spawnSync('git', ['-C', this._workDir, 'remote', 'get-url', 'origin'], { env: process.env, encoding: 'utf8', timeout: 5000 }); // get-url applies url.insteadOf
      if (r.status === 0) this._originRepo = repoFromRemote(r.stdout);
    } catch (_) { /* no git: repo stays unknown, so no repo-scoped rule matches */ }
    return this._originRepo;
  }

  // -----------------------------------------------------------------
  // Public: decide (evaluate plus a decision record) and approvals
  // -----------------------------------------------------------------

  /**
   * evaluate() plus the decision record callers emit as policy.decided, in
   * the lane A1 shape (PolicyDecidedData) plus extra keys:
   *   { id, action, scope?, rule, decision, reason, inputs, policy_revision, named, approval? }
   * scope (the matched rule's scope keys) is absent when no scoped rule decided.
   * record is null when no policy file is loaded (nothing to record).
   * A require_approval decision with a recorded approval for its id (same
   * policy revision, a non-empty context.subject) becomes allow; the result
   * then reads "approved by ...". An approval never lifts a deny.
   */
  decide(enforcementPoint, context) {
    const ctx = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
    const ev = this._evaluate(enforcementPoint, ctx);
    // Preserve existing decision IDs. A project scope may hide the repo that
    // an inherited rule actually matched, so pin both for this move only.
    this._lastDeployScope = ctx.action === 'deploy' && ev.meta.inheritedScope
      ? sha256(canonicalJson([ev.meta.inputScope, ev.meta.inheritedScope])) : null;
    if (!this._policies) return { result: ev.result, record: null };
    const inputs = {};
    Object.keys(ctx).forEach(function (k) { if (k !== 'scope' && k !== 'content' && k !== 'github_review') inputs[k] = ctx[k]; }); // github_review is an answer to the decision, not part of it
    if (typeof ctx.content === 'string') inputs.content_sha256 = sha256(ctx.content); // scanned content is never recorded, only its hash
    inputs.point = enforcementPoint;
    inputs.scope = ev.meta.inputScope;
    const action = typeof ctx.action === 'string' ? ctx.action : null;
    const id = sha256(canonicalJson(this._globalRevision ? [action, ev.meta.rule, inputs, this._revision, this._globalRevision] : [action, ev.meta.rule, inputs, this._revision]));
    const record = { id: id, action: action };
    if (ev.meta.scope) record.scope = ev.meta.scope;
    record.rule = ev.meta.rule;
    record.decision = RESULT_OF[ev.result.decision] || 'deny';
    record.reason = ev.result.reason;
    record.inputs = inputs;
    record.policy_revision = this._revision;
    if (this._globalRevision) record.global_policy_revision = this._globalRevision;
    record.named = ev.meta.named;
    if (ev.meta.budgets) record.budgets = ev.meta.budgets;
    let result = ev.meta.budgets ? Object.assign({}, ev.result, { budgets: ev.meta.budgets }) : ev.result;
    if (record.decision === 'require_approval') {
      // review A2 item 4: every matching require_approval rule and action gate is answered separately, each by its own source;
      // the decision is allow only when all are. A local approval answers only the requirement whose id it signed.
      const self = this;
      const reqs = (ev.meta.requirements || []).slice();
      if (!reqs.length) reqs.push({ rule: ev.meta.rule, source: ev.meta.approvalSource === 'github_review' ? 'github_review' : 'local' });
      const idFor = function (rule) {
        return rule === ev.meta.rule ? id : sha256(canonicalJson(self._globalRevision ? [action, rule, inputs, self._revision, self._globalRevision] : [action, rule, inputs, self._revision]));
      };
      record.requirements = reqs.map(function (q) { return { rule: q.rule, source: q.source, id: idFor(q.rule), answered: false }; });
      const anyGh = reqs.some(function (q) { return q.source === 'github_review'; });
      if (reqs.some(function (q) { return q.source === 'local'; }) && (action === 'merge' || action === 'deploy')) record.approval_note = LOCAL_APPROVAL_NOTE; // review: the safe default is visible at decision time
      if (anyGh) record.approval_source = 'github_review';
      const subject = typeof ctx.subject === 'string' && ctx.subject !== '' ? ctx.subject : null;
      const ignored = [], approvals = [];
      let gh = null;
      if (subject && anyGh) {
        // review M1d: only an approving GitHub review on this head by someone other than the pull request's author answers
        // a github_review rule (the caller, loki merge, reads it through gh); a local approval does not count.
        const gr = ctx.github_review && typeof ctx.github_review === 'object' ? ctx.github_review : null;
        const by = gr && typeof gr.by === 'string' ? gr.by.trim() : '';
        const author = typeof ctx.pr_author === 'string' ? ctx.pr_author.trim() : '';
        const why = !gr ? null : !by ? 'it names no reviewer' : gr.head !== subject ? 'it reviewed another head' : !author ? 'the pull request author is unknown' : by.toLowerCase() === author.toLowerCase() ? 'the reviewer is the pull request author' : null;
        if (gr && why) ignored.push('GitHub review by ' + (by || '?').slice(0, 80) + ' ignored: ' + why);
        if (gr && !why) gh = { by: by, head: gr.head };
      }
      if (subject) {
        record.requirements.forEach(function (q) {
          if (q.source === 'github_review') { if (gh) { q.answered = true; q.by = gh.by; } return; }
          const a = self.findApproval(q.id);
          if (self.approvalProblems && self.approvalProblems.length) self.approvalProblems.forEach(function (w) { ignored.push(w); });
          if (a) { q.answered = true; q.by = a.by; approvals.push({ q: q, a: a }); }
        });
      }
      if (ignored.length) record.approval_ignored = ignored;
      this._lastApprovals = approvals.map(function (x) { return x.a; }); // consumeApproval marks each of these used
      this._lastApproval = approvals.length ? approvals[0].a : null;
      const open = record.requirements.filter(function (q) { return !q.answered; });
      const multi = record.requirements.length > 1;
      if (subject && !open.length) {
        // Answered: everything else at this point (the pre_deployment gates) decides again with the action as allow,
        // so an approval never lifts more than an allow would (review M2).
        const ev2 = this._evaluate(enforcementPoint, ctx, { approvedAction: true });
        const main = record.requirements.filter(function (q) { return q.rule === ev.meta.rule; })[0] || record.requirements[0];
        const mainA = approvals.filter(function (x) { return x.q === main; })[0];
        record.approval = main.source === 'github_review' ? { id: id, source: 'github_review', by: gh.by, head: gh.head } : { id: main.id, by: mainA.a.by, at: mainA.a.at };
        if (multi) record.approvals = record.requirements.map(function (q) { return { rule: q.rule, source: q.source, id: q.id, by: q.by }; });
        record.decision = RESULT_OF[ev2.result.decision] || 'deny';
        const what = multi ? 'approvals for ' + record.requirements.map(function (q) { return q.rule; }).join(', ') : main.source === 'github_review' ? 'GitHub review' : 'approval for decision ' + id.slice(0, 12);
        if (ev2.result.allowed) {
          result = {
            allowed: true,
            decision: Decision.ALLOW,
            reason: multi ? 'approved: ' + record.requirements.map(function (q) { return q.rule + ' by ' + q.by; }).join('; ') + ' (decision ' + id.slice(0, 12) + ')'
              : main.source === 'github_review' ? 'approved by GitHub review from ' + gh.by + ' on head ' + String(gh.head).slice(0, 12) + ' (decision ' + id.slice(0, 12) + ')'
                : 'approved by ' + mainA.a.by + ' at ' + mainA.a.at + ' (decision ' + id.slice(0, 12) + ')',
            requiresApproval: false,
            violations: [],
          };
        } else {
          result = Object.assign({}, ev2.result, { reason: ev2.result.reason + ' (the ' + what + ' covers only ' + (multi ? 'those rules' : record.rule) + ')' });
          record.rule = ev2.meta.rule;
        }
        record.reason = result.reason;
      } else if (multi) {
        const how = function (q) { return q.source === 'github_review' ? 'an approving GitHub review of the pull request head by someone other than its author' : 'record it with: loki policy approve ' + q.id; };
        result = Object.assign({}, result, { reason: 'approval required by each of ' + record.requirements.length + ' rules, each answered on its own; unanswered: ' + open.map(function (q) { return q.rule + ' (' + how(q) + ')'; }).join('; ') });
        record.reason = result.reason;
      }
    }
    return { result: result, record: record };
  }

  // Keep pending requirements approvable without spending an existing approval.
  preflightDeploy(context) {
    if (this.hasLoadErrors()) throw new Error('the deployment policy could not be read');
    const { result, record } = this.decide('pre_deployment', context);
    if (record && record.named) this.recordDecision(record);
    return { ...result, record };
  }

  /**
   * The valid approval for a decision id, or null. The signature is the only
   * thing trusted: the signed body itself carries the approver, the time, the
   * decision id and the policy revision, and those are what is checked (kid and
   * signature against this machine's receipt key, a non-empty approver and time,
   * the current policy revision and global revision, unused, unexpired). The
   * approval.recorded event is written for the record only; it is an unsigned
   * line anyone can append, so it is not required (review item 8). The recorded
   * require_approval decision under the id is a consistency check (approve()
   * refuses an id never decided), not a control against a file edit. Every line
   * that fails is ignored and its reason is kept in this.approvalProblems.
   */
  findApproval(decisionId) {
    this.approvalProblems = [];
    const rows = readJsonl(approvalsPath(this._projectDir));
    const lines = rows.filter(function (a) { return a.decision_id === decisionId && a.used === undefined; });
    if (!lines.length) return null;
    const key = loadReceiptKey();
    const self = this;
    let decided = null, used = null;
    for (let i = 0; i < lines.length; i++) {
      const a = lines[i];
      const why = (function () {
        if (typeof a.by !== 'string' || !a.by.trim() || typeof a.at !== 'string' || !a.at.trim()) return 'it has no approver or no time';
        const sp = signatureProblem(a, key); if (sp) return sp;
        if (a.policy_revision !== self._revision || (a.global_policy_revision || null) !== (self._globalRevision || null)) return 'it was made under another policy revision';
        if (used === null) {
          try { used = readUsedSignatures(); } catch (e) { used = e; }
        }
        if (used instanceof Error) return 'the approval-use store ' + usedStorePath() + ' cannot be read (' + (used.code || used.message) + '), so whether it was used cannot be checked (fail-closed)';
        if (used.has(a.signature.sig)) return 'it was already used once (an approval is good for one decision; uses are kept in ' + usedStorePath() + ')';
        if (a.action === 'deploy' && deployedHere(rows, a)) return 'it was already used once in this checkout; the machine use record is missing';
        const ttl = self._approvalTtlHours();
        if (ttl !== null && !(Date.now() - Date.parse(a.at) <= ttl * 3600000)) return 'it expired (approval_ttl_hours ' + ttl + ')';
        if (decided === null) decided = self._recordedDecision(decisionId);
        if (!decided || decided.decision !== 'require_approval') return 'no require_approval decision is recorded under its id';
        return null;
      })();
      if (!why) return a;
      this.approvalProblems.push('approval by ' + String(a.by || '?').slice(0, 80) + ' ignored: ' + why);
    }
    return null;
  }

  /** approval_ttl_hours from the project file, else the global file; null when neither sets a positive number. */
  _approvalTtlHours() {
    const p = this._policies ? (this._policies.policies || this._policies) : {};
    const g = this._globalPolicies ? (this._globalPolicies.policies || this._globalPolicies) : {};
    const ok = function (x) { return typeof x === 'number' && x > 0 ? x : null; };
    const a = ok(p.approval_ttl_hours), b = ok(g.approval_ttl_hours);
    return a !== null && b !== null ? Math.min(a, b) : a !== null ? a : b; // a project file can shorten the global ttl, never lengthen it
  }

  /**
   * Mark the approval that lifted a decision as used (review S5, item 7): one approval answers one decision, once.
   * Called by check.js when the gate acts on the decision (LOKI_POLICY_RECORD=1), never by a probe. The mark that
   * decides goes to the machine's use store (usedStorePath, outside the checkout) under an exclusive lock.
   * Deployments also require a checkout marker in case that store is later lost or truncated.
   */
  consumeApproval(record, observeDeploy) {
    if (!record || !record.approval || record.decision !== 'allow') return false;
    const list = (this._lastApprovals || []).slice(); // a GitHub review is read from GitHub each time; only local approvals are marked
    if (!list.length) { if (record.approval.source === 'github_review') return false; throw new Error('the approval to mark is unknown'); }
    const store = usedStorePath();
    fs.mkdirSync(path.dirname(store), { recursive: true, mode: 0o700 });
    const dir = this._projectDir;
    const observing = record.action === 'deploy' && typeof observeDeploy === 'function';
    const entries = [];
    list.forEach(function (a) {
      if (!a || !a.signature || typeof a.signature.sig !== 'string') throw new Error('the approval to mark is unknown');
      const line = JSON.stringify({ v: 1, sig: a.signature.sig, kid: a.signature.kid, decision_id: a.decision_id, approval_at: a.at, at: new Date().toISOString(), project_dir: dir }) + '\n';
      const deploy = record.action === 'deploy', file = approvalsPath(dir);
      const copy = { v: 1, used: a.decision_id, approval_at: a.at, at: new Date().toISOString() };
      const mark = () => withLock(store + '.lock', function () {
        if (readUsedSignatures().has(a.signature.sig)) throw new Error('the approval was already used');
        if (deploy && deployedHere(readJsonl(file), a)) throw new Error('the deployment approval was already used in this checkout');
        fs.appendFileSync(store, line, { mode: 0o600 });
        if (observing) entries.push(sha256(line));
      });
      if (deploy) {
        withLock(file + '.lock', function () {
          mark();
          fs.appendFileSync(file, JSON.stringify({ ...copy, approval_sha256: sha256(canonicalJson(a)) }) + '\n');
          if (!deployedHere(readJsonl(file), a)) throw new Error('the deployment use was not recorded in this checkout');
        });
      } else {
        mark();
        try { fs.appendFileSync(file, JSON.stringify(copy) + '\n'); } catch (_) { /* optional outside deploy */ }
      }
    });
    if (observing) {
      observeDeploy({ id: record.id, scope: this._lastDeployScope, entries: entries, approvals: list.map(function (a) { return sha256(canonicalJson(a)); }) });
    }
    return true;
  }

  // Read back a use already committed by check.js. This never issues a decision,
  // changes findApproval, or marks a used approval available to a new request.
  stillRecordsDeployUse(context, use) {
    if (this.hasLoadErrors() || !context || context.action !== 'deploy' || !use || !Array.isArray(use.approvals)) return false;
    const { record } = this.decide('pre_deployment', context);
    if (!record || record.id !== use.id || !this._lastDeployScope || this._lastDeployScope !== use.scope ||
        !['allow', 'require_approval'].includes(record.decision) ||
        !record.requirements || !record.requirements.length || record.requirements.length !== use.approvals.length ||
        !Array.isArray(use.entries) || use.entries.length !== record.requirements.length) return false;
    const lines = readJsonl(approvalsPath(this._projectDir));
    // Require the one exact use written by this move. A later use of the
    // same signature, a truncated row, or a restored store cannot replace it.
    const used = new Map();
    const history = fs.readFileSync(usedStorePath(), 'utf8');
    if (!history.endsWith('\n')) return false;
    for (const line of history.split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (!row || typeof row.sig !== 'string') return false;
      used.set(row.sig, used.has(row.sig) ? null : line);
    }
    const key = loadReceiptKey(), ttl = this._approvalTtlHours();
    let lastValid = Infinity;
    const intact = record.requirements.every((q, i) => {
      if (q.source !== 'local') return false;
      const matches = lines.filter(a => a.decision_id === q.id && a.used === undefined && sha256(canonicalJson(a)) === use.approvals[i]);
      if (matches.length !== 1) return false;
      const a = matches[0], original = this._recordedDecision(q.id);
      if (ttl !== null) lastValid = Math.min(lastValid, Date.parse(a.at) + ttl * 3600000);
      return !!original && original.decision === 'require_approval' && !signatureProblem(a, key) &&
        !!used.get(a.signature.sig) && sha256(used.get(a.signature.sig) + '\n') === use.entries[i] &&
        a.policy_revision === this._revision && (a.global_policy_revision || null) === (this._globalRevision || null);
    });
    return intact && Date.now() <= lastValid;
  }

  /** The last require_approval policy.decided record with this id (else the last of any kind), from the repo change stream or a run log; null when none. */
  _recordedDecision(decisionId) {
    const dir = this._projectDir;
    const files = [policyLogPath(dir)];
    this._checkouts().forEach(function (top) {
      const runsDir = path.join(top, '.loki', 'runs');
      try {
        fs.readdirSync(runsDir).sort().forEach(function (r) {
          try { if (!fs.lstatSync(path.join(runsDir, r)).isSymbolicLink()) files.push(path.join(runsDir, r, 'events.jsonl')); } catch (_) { /* gone */ }
        });
      } catch (_) { /* no runs */ }
    });
    let found = null, asked = null;
    files.forEach(function (f) {
      readJsonl(f).forEach(function (e) {
        if (e.type !== 'policy.decided' || !e.data) return;
        const req = Array.isArray(e.data.requirements) ? e.data.requirements.filter(function (q) { return q && q.id === decisionId; })[0] : null;
        if (e.data.id !== decisionId && !req) return;
        // review A2 item 4: the view of one requirement: its rule and its own approval source
        const view = req ? Object.assign({}, e.data, { id: decisionId, rule: req.rule, approval_source: req.source === 'github_review' ? 'github_review' : undefined }) : e.data;
        found = view;
        if (e.data.decision === 'require_approval') asked = view;
      });
    });
    return asked || found; // the decision as it was asked: a later allow (an approval used) or deny (a use that could not be marked) under the same id does not hide it
  }

  /** The main checkout, the directory the command runs in, and every linked worktree (a run in a linked worktree writes its run log there). */
  _checkouts() {
    const out = [this._projectDir];
    const add = function (p) { if (p && out.indexOf(p) === -1) out.push(p); };
    add(this._workDir);
    try {
      const r = childProcess.spawnSync('git', ['-C', this._projectDir, 'worktree', 'list', '--porcelain'], { env: process.env, encoding: 'utf8', timeout: 5000 });
      if (r.status === 0) r.stdout.split('\n').forEach(function (l) { if (l.indexOf('worktree ') === 0) add(l.slice(9)); });
    } catch (_) { /* no git */ }
    return out;
  }

  /**
   * Record that `by` approves one require_approval decision. The decision must
   * have been recorded (policy.decided in .loki/policy/events.jsonl or in a run
   * log under .loki/runs) under the current policy revision. Appends the
   * approval to .loki/policy/approvals.jsonl and an approval.recorded event to
   * .loki/policy/events.jsonl. Returns { ok, approval, existing } or { ok: false, error }.
   */
  approve(decisionId, by, note) {
    if (process.env[SESSION_MARKER]) return { ok: false, error: 'refused: this shell is inside a Loki build session (' + SESSION_MARKER + ' is set); a build session must not approve a policy decision' };
    if (!/^[0-9a-f]{64}$/.test(String(decisionId || ''))) return { ok: false, error: 'decision id must be 64 lowercase hex characters' };
    const who = String(by || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
    if (!who) return { ok: false, error: 'who approves is unknown: pass --by <name> or set LOKI_ACTOR' };
    if (!this._policies) return { ok: false, error: 'no policy file is loaded, so there is nothing to approve' };
    const dir = this._projectDir;
    const found = this._recordedDecision(decisionId);
    if (!found) return { ok: false, error: 'no recorded policy decision has id ' + decisionId };
    const key = loadReceiptKey();
    if (!key) return { ok: false, error: 'no receipt signing key: approvals are signed with the receipt key (LOKI_RECEIPT_SIGNING_KEY_FILE or ~/.loki/keys/' + RECEIPT_KEY_BASENAME + '); run loki start once to create it' };
    if (found.approval_source === 'github_review') return { ok: false, error: 'decision ' + decisionId.slice(0, 12) + ' needs an approving GitHub review on the pull request head by someone other than its author; a local approval does not count' };
    if (found.decision !== 'require_approval') return { ok: false, error: 'decision ' + decisionId.slice(0, 12) + ' is ' + found.decision + '; only a require_approval decision can be approved' };
    if (found.policy_revision !== this._revision) return { ok: false, error: 'the policies file changed since decision ' + decisionId.slice(0, 12) + ' was made; run the command again for a new decision' };
    const prior = this.findApproval(decisionId);
    if (prior) return { ok: true, approval: prior, existing: true };
    const subject = found.inputs && typeof found.inputs.subject === 'string' ? found.inputs.subject : '';
    const gitOut = function (args) { try { const r = childProcess.spawnSync('git', ['-C', dir].concat(args), { encoding: 'utf8', timeout: 5000 }); return r.status === 0 ? r.stdout.trim() : ''; } catch (_) { return ''; } };
    let osUser = null; try { osUser = os.userInfo().username || null; } catch (_) { osUser = null; }
    const gitEmail = gitOut(['config', 'user.email']) || null;
    // Is the approver the author of the change? Known when the decision names the pull request's author (merge), or when the
    // subject is a commit this checkout has (its author email against the approver's git email); null when it cannot be known.
    let isAuthor = null;
    const prAuthor = found.inputs && typeof found.inputs.pr_author === 'string' ? found.inputs.pr_author.trim().toLowerCase() : '';
    if (prAuthor) isAuthor = prAuthor === who.toLowerCase();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(subject) && gitEmail) {
      const ae = gitOut(['log', '-1', '--format=%ae', subject]).toLowerCase();
      if (ae) isAuthor = isAuthor === true || ae === gitEmail.toLowerCase();
    }
    const body = {
      v: 1,
      decision_id: decisionId,
      action: typeof found.action === 'string' ? found.action : null,
      policy_revision: this._revision,
      by: who,
      os_user: osUser,
      git_email: gitEmail,
      approver_is_author: isAuthor,
      source: 'local',
      at: new Date().toISOString(),
      note: typeof note === 'string' && note ? redactNote(note.replace(/[\x00-\x1f\x7f]+/g, ' ')).slice(0, 500) : null,
    };
    if (this._globalRevision) body.global_policy_revision = this._globalRevision;
    const approval = signRecord(body, key);
    // Both or neither (review S4): the approval line goes first; if its approval.recorded event cannot be written the
    // approvals file is cut back to its old size, and the caller gets an error, never a half-recorded approval.
    const ap = approvalsPath(dir);
    let before = 0;
    try {
      fs.mkdirSync(path.dirname(ap), { recursive: true });
      try { before = fs.statSync(ap).size; } catch (_) { before = 0; }
      fs.appendFileSync(ap, JSON.stringify(approval) + '\n');
    } catch (e) {
      return { ok: false, error: 'approval not recorded: ' + e.message };
    }
    const data = {
      action: approval.action || 'unknown', decision: 'approved', approver: approval.by, via: 'cli', os_user: approval.os_user, git_email: approval.git_email, approver_is_author: approval.approver_is_author,
      decision_id: approval.decision_id, at: approval.at, policy_revision: approval.policy_revision,
      change_id: typeof found.change_id === 'string' && CHANGE_ID_RE.test(found.change_id) ? found.change_id : changeIdFor(dir, approval.action, subject, decisionId),
    };
    if (approval.note) data.reason = approval.note;
    try {
      appendPolicyEvent(dir, 'approval.recorded', data);
    } catch (e) {
      let kept = false;
      try { fs.truncateSync(ap, before); } catch (_) { kept = true; }
      return { ok: false, error: 'approval not recorded: its approval.recorded event could not be written (' + e.message + ')' + (kept ? '; the approval line could not be removed and is ignored, because it has no event' : '; nothing was kept') };
    }
    return { ok: true, approval: approval, existing: false };
  }

  /** The recorded yes for one deploy target of this project, { by, at }, or null. A file that does not load, or a malformed entry, is no yes. */
  targetYes(target) {
    if (!TARGET_RE.test(String(target || '')) || !this._targetsPath) return null;
    let map;
    try { const parsed = readPolicyFile(this._targetsPath).parsed; map = (parsed.policies || parsed).deploy_targets; } catch (_) { return null; }
    if (map === undefined || yesErrors(map).length) return null;
    return Object.prototype.hasOwnProperty.call(map, target) ? { by: map[target].by, at: map[target].at } : null;
  }

  /**
   * Record a person's yes for one deploy target in .loki/policies.json of the main checkout. Asked once: a second yes returns the first.
   * Every other key of the file is kept. A YAML policy file is never rewritten: the error carries the lines to add.
   */
  approveTarget(target, by) {
    if (process.env[SESSION_MARKER]) return { ok: false, error: 'refused: this shell is inside a Loki build session (' + SESSION_MARKER + ' is set); a build session must not say yes to a deploy target' };
    if (!TARGET_RE.test(String(target || ''))) return { ok: false, error: 'not a deploy target: ' + target + ' (expected <host>-preview, <host>-staging or <host>-production, for example vercel-preview)' };
    const who = String(by || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
    if (!who) return { ok: false, error: 'who says yes is unknown: pass --by <name> or set LOKI_ACTOR' };
    if (this._workDir !== this._projectDir && this.hasLoadErrors()) return { ok: false, error: this._validationErrors.join('; ') };
    const prior = this.targetYes(target);
    if (prior) return { ok: true, existing: true, approval: Object.assign({ target: target }, prior) };
    const yes = { by: who, at: new Date().toISOString() };
    if (this._targetsPath && !this._targetsPath.endsWith('.json')) {
      return { ok: false, error: 'the policy file is ' + this._targetsPath + ', which Loki does not rewrite. Add these lines to it:\ndeploy_targets:\n  ' + target + ':\n    by: ' + JSON.stringify(yes.by) + '\n    at: ' + JSON.stringify(yes.at) };
    }
    const file = path.join(this._projectDir, '.loki', 'policies.json');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const ignore = path.join(path.dirname(file), '.gitignore');
      if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n'); // as a run leaves it: the yes must not make the tree the deploy gate reads a changed one
      withLock(file + '.lock', function () {
        const root = fs.existsSync(file) ? readPolicyFile(file).parsed : {};
        const holder = root.policies || root;
        const had = holder.deploy_targets === undefined ? {} : holder.deploy_targets;
        const problems = yesErrors(had);
        if (problems.length) throw new Error(problems.join('; '));
        had[target] = yes;
        holder.deploy_targets = had;
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(root, null, 2) + '\n');
        fs.renameSync(tmp, file);
      });
    } catch (e) { return { ok: false, error: 'the yes was not recorded: ' + e.message }; }
    return { ok: true, existing: false, approval: Object.assign({ target: target }, yes) };
  }

  /**
   * Write one deploy target under production.targets of the main checkout's .loki/policies.json: the first place set up from the Hub.
   * Judged by the same rules as a hand-written one before anything is written, under the same lock as a yes, every other key kept.
   * approvers, merge_without_review and deploy_targets are not touched. A YAML policy file is never rewritten: the error carries the lines.
   */
  addTarget(target) {
    const no = function (code, error) { return { ok: false, code: code, error: error }; };
    if (process.env[SESSION_MARKER]) return no('agent_refused', 'refused: this shell is inside a Loki build session (' + SESSION_MARKER + ' is set); a build session must not set up a deploy target');
    if (this.hasLoadErrors() || this._structuralErrors.length) return no('policy_unreadable', this._validationErrors.concat(this._structuralErrors).join('; '));
    const bad = targetErrors(target, 'production.targets[new]');
    if (bad.length) return no('bad_target', bad.join('; '));
    const dir = path.join(this._projectDir, '.loki');
    if (fs.existsSync(path.join(dir, 'policies.yaml'))) return no('policy_not_json', JSON.stringify({ production: { targets: [target] } }, null, 2));
    const file = path.join(dir, 'policies.json');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const ignore = path.join(dir, '.gitignore');
      if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n'); // as for a yes: the tree the deploy gate reads stays unchanged
      let refused = null;
      withLock(file + '.lock', function () {
        const root = fs.existsSync(file) ? readPolicyFile(file).parsed : {};
        const holder = root.policies || root;
        const had = holder.production === undefined ? {} : holder.production;
        const problems = productionErrors(had);
        if (problems.length) { refused = no('policy_unreadable', problems.join('; ')); return; }
        const targets = had.targets || [];
        if (targets.some(function (t) { return t.name === target.name; })) { refused = no('has_target', 'a target named ' + target.name + ' is there already'); return; }
        had.targets = targets.concat([target]);
        holder.production = had;
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(root, null, 2) + '\n');
        fs.renameSync(tmp, file);
      });
      if (refused) return refused;
    } catch (e) { return no('policy_unreadable', 'the target was not written: ' + e.message); }
    return { ok: true };
  }

  /**
   * Record that a gate refused an action because the policy file could not be evaluated (it does not load, or the check
   * timed out): a policy.decided deny with rule policy-file. Works on a file that does not parse; the revision is the
   * sha256 of its bytes when they can be read.
   */
  recordUnevaluable(action, subject, reason) {
    let rev = this._revision;
    if (!rev && this._policyPath) { try { rev = sha256(fs.readFileSync(this._policyPath)); } catch (_) { rev = null; } }
    const id = sha256(canonicalJson([action, 'policy-file', { point: 'pre_deployment', action: action, subject: subject || null }, rev]));
    return appendPolicyEvent(this._projectDir, 'policy.decided', {
      id: id, action: String(action || 'unknown'), rule: 'policy-file', decision: 'deny', reason: 'policies file cannot be evaluated: ' + String(reason || 'unknown').slice(0, 500),
      inputs: { point: 'pre_deployment', action: action, subject: subject || null }, policy_revision: rev, named: true,
      change_id: changeIdFor(this._projectDir, action, subject, id),
    });
  }

  /** Append a policy.decided event for a record to the repo policy change stream (decisions made outside a run). */
  recordDecision(record) {
    if (!record) return null;
    const subject = record.inputs && typeof record.inputs.subject === 'string' ? record.inputs.subject : '';
    const changeId = changeIdFor(this._projectDir, record.action, subject, record.id);
    const ghq = Array.isArray(record.requirements) ? record.requirements.filter(function (q) { return q.source === 'github_review' && q.answered; })[0] : null;
    if (record.decision === 'allow' && record.approval && (record.approval.source === 'github_review' || ghq)) {
      appendPolicyEvent(this._projectDir, 'approval.recorded', {
        action: record.action || 'unknown', decision: 'approved', approver: ghq ? ghq.by : record.approval.by, via: 'github',
        decision_id: ghq ? ghq.id : record.id, head: subject, at: new Date().toISOString(), policy_revision: this._revision, change_id: changeId,
      });
    }
    return appendPolicyEvent(this._projectDir, 'policy.decided', Object.assign({}, record, { change_id: changeId }));
  }

  /** sha256 of the loaded policy file bytes, or null when none is loaded. */
  getRevision() {
    return this._revision;
  }

  _evaluatePreDeployment(entries, context, violations) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.gates || !Array.isArray(entry.gates)) continue;

      const passedGates = context.passed_gates || [];
      for (let g = 0; g < entry.gates.length; g++) {
        if (passedGates.indexOf(entry.gates[g]) === -1) {
          violations.push({
            name: entry.name,
            action: entry.action || 'deny',
            reason: 'Required gate not passed: ' + entry.gates[g],
          });
        }
      }
    }
  }

  _evaluateResource(entries, context, violations) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];

      // Provider restriction check
      if (entry.providers && Array.isArray(entry.providers)) {
        if (context.provider && entry.providers.indexOf(context.provider) === -1) {
          violations.push({
            name: entry.name,
            action: entry.action || 'deny',
            reason: 'Provider "' + context.provider + '" not in approved list: ' + entry.providers.join(', '),
          });
        }
      }

      // Token budget check
      if (entry.max_tokens && context.tokens_consumed !== undefined) {
        if (context.tokens_consumed >= entry.max_tokens) {
          violations.push({
            name: entry.name,
            action: entry.on_exceed === 'require_approval' ? 'require_approval' : 'deny',
            reason: 'Token budget exceeded: ' + context.tokens_consumed + ' >= ' + entry.max_tokens,
          });
        }
      }
    }
  }

  _evaluateData(entries, context, violations) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!context.content) continue;

      const findings = scanContent(context.content, entry.type);
      if (findings.length > 0) {
        violations.push({
          name: entry.name,
          action: entry.action || 'deny',
          reason: entry.type + ' detected: ' + findings.length + ' finding(s)',
          findings: findings,
        });
      }
    }
  }

  // -----------------------------------------------------------------
  // Public: accessors
  // -----------------------------------------------------------------

  /**
   * Whether any policies are loaded.
   */
  hasPolicies() {
    return this._policies !== null;
  }

  /**
   * Get validation errors from last load.
   */
  getValidationErrors() {
    return this._validationErrors;
  }

  /**
   * Whether a policy file is present on disk but could not be parsed/loaded
   * into a usable policy object.
   *
   * This is the fail-closed discriminator: it is true only when a policy file
   * exists (_policyPath set) yet parsing failed (_policies === null). It is
   * deliberately NOT keyed off getValidationErrors() length, because a valid
   * policy file can still carry soft warnings (e.g. an unrecognized rule
   * string) while parsing cleanly into a non-null _policies object. Those
   * warnings must not disable enforcement.
   *
   * When no policy file exists at all, _policyPath is null and this returns
   * false, preserving the legitimate "no policies -> allow" behavior.
   *
   * @returns {boolean}
   */
  hasLoadErrors() {
    return this._policyPath !== null && this._policies === null;
  }

  /**
   * Stop watching the policy file.
   */
  destroy() {
    if (this._watcher && this._policyPath) {
      fs.unwatchFile(this._policyPath);
      this._watcher = null;
    }
  }

  /**
   * Force reload policies from disk.
   */
  reload() {
    this._loadPolicies();
  }
}

/** policyRoot as a static (the exports list is left as it was): `node -e` callers in autonomy/loki and tests resolve the same checkout. */
PolicyEngine.policyRoot = policyRoot;

// -------------------------------------------------------------------
// Exports
// -------------------------------------------------------------------

module.exports = { windowOpen, PolicyEngine, parseSimpleYaml, allowedActions, canonicalJson, repoFromRemote, policyLogPath, approvalsPath, runChangeIdForCommit };
