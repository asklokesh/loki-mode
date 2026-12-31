// Operator steering for engine10 runs: `loki steer` and chat /steer append to .loki/HUMAN_INPUT.md. Before a plan or
// implement session starts, that file is read, appended to the brief as a delimited guidance block (after the
// byte-stable prefix and body, before the closing FINISH_LINE, like the time note), then archived so it applies once.
// Each steer carries a header `## Operator directive rev N (ts) actor=A source=cli|chat|<url>` (written by cmd_steer); consuming it
// appends one record per header to .loki/intent-revisions.jsonl (rev, ts, actor, source, chars, sha256 of the body; never the text).
// A direction from the Loki Hub carries source=hub:<id>@<run id> (control-plane routes/steer.ts): it is addressed to that one run. A consumer that
// knows its own run id discards a Hub directive addressed to another run (one left in the inbox after its run ended): it is never applied, never
// recorded as a revision (so Seal never reads it as a late steer), and the caller is told so it can emit steer.discarded. A directive with no Hub
// address (cli, chat, a URL, or an older Hub's bare hub:<id>) is applied exactly as before.
import { appendFileSync, closeSync, constants, fstatSync, readdirSync, lstatSync, mkdirSync, linkSync, openSync, readFileSync, readSync, renameSync, statSync, lutimesSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { FINISH_LINE, ISSUE_FINISH_LINE, TEXT_FINISH_LINE } from "../engine10/types.ts";

export const STEER_MAX_BYTES = 1024 * 1024;
export const STEER_STAGES: ReadonlySet<string> = new Set(["plan", "implement"]);
export const STEER_BEGIN = "--- BEGIN OPERATOR GUIDANCE (from loki steer) ---";
export const STEER_END = "--- END OPERATOR GUIDANCE ---";

/** Test seams: run right after the claim rename, and right after the claimed file is opened (before the read). */
export interface SteerHooks { afterClaim?: (claimed: string) => void; afterOpen?: (claimed: string) => void; beforeRestore?: () => void; afterArchive?: () => void; link?: typeof linkSync }

/** Moves an exclusively-owned file to `<prefix>.md` (or `<prefix>-N.md`) without ever replacing an existing archive: linkSync fails with EEXIST atomically, then the private name is dropped.
 *  Only a filesystem that cannot hard-link (EPERM, ENOTSUP, EXDEV, EMLINK; also directories) gets a random-suffix rename. A failed unlink after a good link keeps the link's name. Returns the archive's base name. */
function archiveTo(logs: string, prefix: string, src: string, link: typeof linkSync = linkSync, onLinked?: (name: string) => void): string {
  for (let i = 0; ; i++) {
    const name = i === 0 ? `${prefix}.md` : `${prefix}-${i}.md`;
    try { link(src, join(logs, name)); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "EMLINK") throw e;
      const name2 = `${prefix}-${randomBytes(4).toString("hex")}.md`; renameSync(src, join(logs, name2)); onLinked?.(name2); return name2;
    }
    // onLinked runs while the claim still exists: the applied record and marker are durable before the claim goes, so a kill in this window leaves a claim the sweep can prove unapplied.
    onLinked?.(name);
    try { unlinkSync(src); } catch { /* the archive is complete; a leftover private name is harmless */ }
    return name;
  }
}

/** A claim older than this is orphaned even if its pid answers: a dead consumer's pid can be recycled by an unrelated process, and kill(pid, 0) would then succeed forever. */
export const STEER_CLAIM_MAX_AGE_MS = 10 * 60 * 1000;

/** Durable "applied" marker for a normal archive, written only after its revisions were recorded. Not matched by the human-input-*.md archive pattern. */
const appliedMarker = (logs: string, archive: string): string => join(logs, `.applied-${archive}`);

/** True when the claim is a regular file that a human-input-*.md archive already shares an inode with AND that sharing is proven harmless: the archive is an ORPHAN or REJECTED one (already reported), or a normal one whose applied marker exists
 *  (unlink failed after a good record). A normal archive without a marker means the consumer died before the steer was applied or recorded: false, so the sweep reports it. Never reads content: a FIFO would hang and a repeated steer text must not be dropped. */
function orphanAlreadyArchived(logs: string, claim: string): boolean {
  const c = lstatSync(claim);
  if (!c.isFile()) return false;
  for (const a of readdirSync(logs)) {
    if (!/^human-input-.*\.md$/.test(a)) continue;
    try {
      const s = statSync(join(logs, a));
      if (s.ino !== c.ino || s.dev !== c.dev) continue;
      if (/^human-input-(ORPHAN|REJECTED)-/.test(a) || existsSync(appliedMarker(logs, a))) return true;
    } catch { /* unreadable archive: not a match */ }
  }
  return false;
}

/** Claims left by a consumer that died between the claim and the archive (pid dead, or claim older than STEER_CLAIM_MAX_AGE_MS): archive each and report it unapplied, so Seal refuses instead of the steer vanishing.
 *  A claim that shares an inode with any human-input-*.md archive is only removed, never re-archived or re-reported. ENOENT on the claim means another sweeper handled it: not stranded. */
function sweepOrphans(logs: string, stamp: string, unapplied: (reason: string) => void, link?: typeof linkSync, nowMs: number = Date.now()): void {
  let names: string[];
  try { names = readdirSync(logs); } catch { return; }
  // Bound marker growth: a marker whose archive is gone proves nothing and is dropped.
  const present = new Set(names);
  for (const n of names) if (n.startsWith(".applied-") && !present.has(n.slice(".applied-".length))) { try { unlinkSync(join(logs, n)); } catch { /* best effort */ } }
  for (const n of names) {
    const m = /^\.claim-(\d+)-[0-9a-f]+$/.exec(n);
    if (!m || Number(m[1]) === process.pid) continue;
    let alive = true;
    try { process.kill(Number(m[1]), 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
    if (alive) {
      let ageMs = 0;
      try { ageMs = nowMs - statSync(join(logs, n)).mtimeMs; } catch { continue; }
      if (ageMs <= STEER_CLAIM_MAX_AGE_MS) continue;
    }
    try {
      if (orphanAlreadyArchived(logs, join(logs, n))) { unlinkSync(join(logs, n)); continue; }
      archiveTo(logs, `human-input-ORPHAN-${stamp}`, join(logs, n), link); unapplied("orphaned claim");
    } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; unapplied(`steer stranded at .loki/logs/${n}`); }
  }
}

/** source=hub:<16 hex>@<run id>: a Hub direction addressed to one run. */
export const HUB_ADDRESSED = /^hub:([0-9a-f]{16})@([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
/** source=mcp@<run id>: a direction an editor addressed to one run (loki_v10_tell). */
const MCP_ADDRESSED = /^mcp@([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
export interface DiscardedDirective { rev: number | null; source: string; run: string }
/** Who is reading the inbox: the current run's id, and where a discarded directive is reported. Absent: every directive applies (the old behaviour). */
export interface SteerScope { runId?: string; onDiscard?: (d: DiscardedDirective[]) => void }
/** Splits the inbox text at its directive headers and drops each Hub or editor directive addressed to a run other than runId. Text before the first header
 *  and every directive without a Hub address are kept byte for byte. Pure. */
export function dropForeign(text: string, runId: string): { kept: string; discarded: DiscardedDirective[] } {
  const keep: string[] = [], discarded: DiscardedDirective[] = [];
  let drop = false;
  for (const line of text.split("\n")) {
    const m = REV_HDR.exec(line);
    if (m) {
      const to = HUB_ADDRESSED.exec(m[4] ?? "")?.[2] ?? MCP_ADDRESSED.exec(m[4] ?? "")?.[1];
      drop = !!to && to !== runId;
      if (drop) discarded.push({ rev: Number(m[1]), source: m[4]!, run: to! });
    }
    if (!drop) keep.push(line);
  }
  return { kept: discarded.length ? keep.join("\n").trim() : text, discarded };
}

/** Reads and archives .loki/HUMAN_INPUT.md. Returns its text, or null when absent, empty, a symlink, oversize or opted out (LOKI_PROMPT_INJECTION=0/false).
 *  Claim first: the inbox file is atomically renamed to its unique archive name, then read to EOF. A steer written after the claim creates a fresh inbox file for the next consume, so none is lost or half-read. */
export function consumeSteer(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date(), sink?: IntentRevision[], hooks?: SteerHooks, scope?: SteerScope): string | null {
  if (/^(0|false)$/i.test(env.LOKI_PROMPT_INJECTION ?? "")) return null;
  const f = join(repoDir, ".loki", "HUMAN_INPUT.md");
  // One mechanism for every steer that could not be consumed (unwritable logs dir, oversize, non-file entry, any throw): an `unapplied` record in the sink, which Seal always refuses.
  const unapplied = (reason: string): void => { sink?.push({ rev: 0, source: null, actor: null, sha: "", at: now().getTime(), unapplied: true, reason }); };
  let fd = -1, claimed = "";
  try {
    const logs = join(repoDir, ".loki", "logs");
    mkdirSync(logs, { recursive: true });
    const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    sweepOrphans(logs, stamp, unapplied, hooks?.link, now().getTime());
    // A private, unique claim name: the rename can never collide with another consumer, and the archive name is chosen later by archiveTo.
    claimed = join(logs, `.claim-${process.pid}-${randomBytes(6).toString("hex")}`);
    try { renameSync(f, claimed); } catch (e) { claimed = ""; if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    // rename keeps the steer's original mtime; stamp the claim so its age counts from the claim, not from when the operator wrote it.
    try { const t = now(); lutimesSync(claimed, t, t); } catch { /* best effort: an unstamped claim only risks an early orphan report */ }
    hooks?.afterClaim?.(claimed);
    const reject = (tag: string, reason: string): null => { archiveTo(logs, `human-input-REJECTED-${tag}-${stamp}`, claimed, hooks?.link); claimed = ""; unapplied(reason); return null; };
    // A directory or special file goes back in place (the remedy deletes it). linkSync fails atomically with EEXIST when a fresh steer is there; a directory (EPERM) is renamed back, which a fresh regular file refuses with ENOTDIR. Either refusal quarantines.
    const notFile = (): null => {
      hooks?.beforeRestore?.();
      let restored = false;
      try {
        // Only a directory may be renamed back (a fresh regular file refuses with ENOTDIR). Anything else uses an atomic link; any link failure quarantines, never a rename that could replace a fresh steer.
        if (lstatSync(claimed).isDirectory()) renameSync(claimed, f); else (hooks?.link ?? linkSync)(claimed, f);
        restored = true;
      } catch { /* quarantine below */ }
      if (!restored) return reject("NOTFILE", "not a regular file");
      try { if (!lstatSync(claimed, { throwIfNoEntry: false })?.isDirectory()) unlinkSync(claimed); } catch { /* leftover private name */ }
      claimed = ""; unapplied("not a regular file"); return null;
    };
    // O_NOFOLLOW (O_NONBLOCK so a FIFO cannot hang the open); every check and the read use this fd. On Windows both flags are undefined and act as 0.
    try { fd = openSync(claimed, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
      const l = lstatSync(claimed, { throwIfNoEntry: false });
      if (!l) throw e;
      if (l.isSymbolicLink() || (e as NodeJS.ErrnoException).code === "ELOOP") { rmSync(claimed, { force: true }); unapplied("symlink"); return null; }
      if (!l.isFile()) return notFile();
      if (l.size > STEER_MAX_BYTES) return reject("TOOLARGE", "over 1 MiB"); // oversize but unreadable: still quarantined
      throw e;
    }
    if (!fstatSync(fd).isFile()) return notFile();
    hooks?.afterOpen?.(claimed);
    // Read to EOF (never trust a size taken earlier): a writer still holding the old inode may append until the read returns 0.
    const chunks: Buffer[] = [], buf = Buffer.alloc(65536);
    let total = 0;
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      total += n;
      if (total > STEER_MAX_BYTES) { closeSync(fd); fd = -1; return reject("TOOLARGE", "over 1 MiB"); }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const read = Buffer.concat(chunks).toString("utf8").trim();
    // A Hub direction addressed to another run is taken out before anything is recorded or returned; the whole file is still archived below.
    const scoped = scope?.runId ? dropForeign(read, scope.runId) : { kept: read, discarded: [] };
    if (scoped.discarded.length) { try { scope?.onDiscard?.(scoped.discarded); } catch { /* reporting never blocks the consume */ } }
    const text = scoped.kept;
    const src = claimed;
    archiveTo(logs, `human-input-${stamp}`, src, hooks?.link, (archive) => {
      // Record first, mark second, unlink last (in archiveTo). Any failure here is reported now; the claim is then dropped because the archive holds the text.
      try { hooks?.afterArchive?.(); if (text !== "") { const recs = recordRevisions(repoDir, text, archive, now()); sink?.push(...recs); } writeFileSync(appliedMarker(logs, archive), `${now().toISOString()}\n`); } catch { unapplied("steer applied but its revision record failed"); }
    });
    claimed = "";
    return text === "" ? null : text;
  } catch {
    if (claimed) {
      try { archiveTo(join(repoDir, ".loki", "logs"), `human-input-${now().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}`, claimed, hooks?.link); unapplied("logs dir unwritable or file unreadable"); } catch { unapplied(`steer stranded at .loki/logs/${basename(claimed)}`); }
    } else try { if (lstatSync(f, { throwIfNoEntry: false })) unapplied("logs dir unwritable or file unreadable"); } catch { /* unreadable: nothing more to learn */ }
    return null;
  }
  finally { if (fd >= 0) try { closeSync(fd); } catch { /* already closed */ } }
}

const REV_HDR = /^## Operator directive rev (\d+) \(([^)]*)\) actor=(\S*) source=(\S*)\s*$/;
/** Builds the in-memory revision records from the parsed steer headers (pure: no file access) and appends them to the audit file. The audit file is agent-writable
 *  and best effort: a missing, unreadable or replaced file only affects rev numbering and the append, never the returned records. */
function recordRevisions(repoDir: string, text: string, archived: string, at: Date): IntentRevision[] {
  const file = join(repoDir, ".loki", "intent-revisions.jsonl");
  let last = 0;
  try { for (const l of readFileSync(file, "utf8").split("\n")) { try { last = Math.max(last, Number((JSON.parse(l) as { rev?: unknown }).rev) || 0); } catch { /* skip a torn line */ } } } catch { /* unreadable: numbering restarts at 0 */ }
  const parts: { rev: number | null; ts: string | null; actor: string | null; source: string | null; body: string[] }[] = [{ rev: null, ts: null, actor: null, source: null, body: [] }];
  for (const line of text.split("\n")) {
    const m = REV_HDR.exec(line);
    if (m) parts.push({ rev: Number(m[1]), ts: m[2]!, actor: m[3] || null, source: m[4] || null, body: [] });
    else parts[parts.length - 1]!.body.push(line);
  }
  const recs: IntentRevision[] = [], out: string[] = [];
  for (const p of parts) {
    const body = p.body.join("\n").trim();
    if (p.rev === null && body === "") continue;
    const rev = p.rev !== null && p.rev > last ? p.rev : last + 1, sha = createHash("sha256").update(body).digest("hex");
    last = rev;
    recs.push({ rev, source: p.source, actor: p.actor, sha, at: at.getTime() });
    out.push(JSON.stringify({ rev, ts: p.ts, actor: p.actor, source: p.source, chars: body.length, sha256: sha, consumed_at: at.toISOString(), archived }));
  }
  try { if (out.length) appendFileSync(file, `${out.join("\n")}\n`); } catch { /* audit log is best effort */ }
  return recs;
}

export interface IntentRevision { rev: number; source: string | null; actor: string | null; sha: string; at: number; unapplied?: boolean; reason?: string }
/** Revisions consumed at or after sinceMs (epoch ms), by rev. Only the engine-written consumed_at counts, never the operator-supplied header ts; an older run's records and torn lines are skipped. */
export function readIntentRevisions(repoDir: string, sinceMs = 0): IntentRevision[] {
  const out: IntentRevision[] = [];
  try {
    for (const l of readFileSync(join(repoDir, ".loki", "intent-revisions.jsonl"), "utf8").split("\n")) {
      if (!l) continue;
      try {
        const r = JSON.parse(l) as { rev?: unknown; source?: unknown; actor?: unknown; sha256?: unknown; consumed_at?: unknown }, at = Date.parse(String(r.consumed_at));
        if (Number.isFinite(at) && at >= sinceMs) out.push({ rev: Number(r.rev) || 0, source: typeof r.source === "string" ? r.source : null, actor: typeof r.actor === "string" ? r.actor : null, sha: typeof r.sha256 === "string" ? r.sha256 : "", at });
      } catch { /* torn line */ }
    }
  } catch { /* no steers */ }
  return out.sort((a, b) => a.rev - b.rev);
}

/** Revisions (kept in machine memory by withSteer, never re-read from the agent-writable repo file) consumed at or after the latest Wall authoring STARTED (the Wall session never receives steers, so a tie is a late steer):
 *  the Wall was written from an older intent. Empty when no Wall ran, so a pre-Wall revision never stales it; a re-authored Wall (later start) clears earlier ones. */
export function staleWallRevisions(revs: readonly IntentRevision[] | undefined, timeline: readonly { stage: string; startMs: number }[] | undefined): IntentRevision[] {
  const starts = (timeline ?? []).filter((t) => t.stage === "wall").map((t) => t.startMs), from = starts.length ? Math.max(...starts) : Infinity;
  return (revs ?? []).filter((r) => r.unapplied === true || r.at >= from); // an unapplied steer (never consumed) refuses whatever the Wall timeline says
}

const STEER_REMEDY: Record<string, string> = { symlink: "The symlink was removed.", "not a regular file": "It is a directory or special file.", "over 1 MiB": "The oversize file was moved to .loki/logs/.", "logs dir unwritable or file unreadable": "Make .loki/logs a writable directory. A steer that was already claimed is archived as .loki/logs/human-input-*.md; one still at .loki/HUMAN_INPUT.md is unreadable, so delete it.", "orphaned claim": "A steer claimed by a crashed run was archived as .loki/logs/human-input-ORPHAN-*.md (or human-input-*.md if the run died before applying it); it was not applied, so re-send it.", "steer applied but its revision record failed": "The steer reached the session but its revision could not be recorded; check .loki is writable.", unknown: "Make .loki/logs writable." };
/** User-facing Seal refusal for a non-empty stale list: says what happened and what to do. */
export function staleReason(stale: readonly IntentRevision[]): string {
  const bad = stale.filter((r) => r.unapplied), late = stale.filter((r) => !r.unapplied);
  if (bad.length) { const why = [...new Set(bad.map((r) => r.reason ?? "unknown"))]; return `a steer in .loki/HUMAN_INPUT.md could not be applied (${why.join("; ")}); this run cannot be sealed. ${[...new Set(why.map((w) => STEER_REMEDY[w] ?? (w.startsWith("steer stranded at ") ? "Recover or delete the stranded file named above; it was not archived." : STEER_REMEDY.unknown!)))].join(" ")} A steer left in place is read after the Wall starts and blocks the next run too: delete .loki/HUMAN_INPUT.md and re-run with loki "<task with the steer folded in>".`; }
  return `operator steer rev ${late.map((r) => r.rev).join(",")} arrived after the Wall was frozen, so the tests no longer match your new intent; nothing was sealed. Rerun with the new intent included: loki "<task with the steer folded in>"`;
}

export function staleAtSeal(repoDir: string, ctx: { intentRevisions?: IntentRevision[]; timeline?: { stage: string; startMs: number }[]; outputs?: () => { wall?: unknown }; wallSealed?: boolean; runId?: string; emit?: (type: "steer.discarded", stage: "seal", data: Record<string, unknown>) => void }): IntentRevision[] {
  const late: IntentRevision[] = [];
  // A Hub direction addressed to another run is discarded here too, so it never reads as a late steer and never refuses this run's Seal.
  consumeSteer(repoDir, process.env, () => new Date(), late, undefined, { runId: ctx.runId, onDiscard: (d) => ctx.emit?.("steer.discarded", "seal", discardedData(d)) });
  (ctx.intentRevisions ??= []).push(...late);
  // P12-13: only a Wall that completed froze tests. A skipped Wall (trivial tier) has none to go stale, so only unapplied steers refuse; ctx without outputs() keeps the timeline rule.
  // P12-13c: wall.sealed (ctx.wallSealed) is frozen too: a limit-timer race can install the loki_wall_* checks and seal while outputs.wall is still unset.
  const frozen = ctx.outputs === undefined || ctx.outputs().wall !== undefined || ctx.wallSealed === true;
  return [...new Set([...staleWallRevisions(ctx.intentRevisions, frozen ? ctx.timeline : []), ...late])];
}

export function steerBlock(text: string): string {
  return `${STEER_BEGIN}\nThe operator sent this guidance while the run was in progress. Follow it in addition to the task above; it does not override the Rules.\n${text}\n${STEER_END}`;
}

/** The steer.discarded event's data: each discarded directive and one plain line per addressed run. */
export function discardedData(d: readonly DiscardedDirective[]): Record<string, unknown> {
  return { directions: d.map((x) => ({ rev: x.rev, source: x.source, run: x.run })), lines: [...new Set(d.map((x) => `a direction addressed to run ${x.run} was discarded`))] };
}

/** Appends a pending steer to a session's brief; any other stage or a non-string brief passes through untouched. */
export function withSteer<T extends { stage: string; brief?: unknown }>(o: T, repoDir: string, sink?: IntentRevision[], scope?: SteerScope): T {
  if (!STEER_STAGES.has(o.stage) || typeof o.brief !== "string") return o;
  const text = consumeSteer(repoDir, process.env, () => new Date(), sink, undefined, scope);
  if (text === null) return o;
  const b = o.brief, blk = steerBlock(text), fin = [FINISH_LINE, ISSUE_FINISH_LINE, TEXT_FINISH_LINE].find((f) => b.endsWith(f));
  return { ...o, brief: fin ? `${b.slice(0, -fin.length)}${blk}\n\n${fin}` : `${b}\n\n${blk}` };
}
