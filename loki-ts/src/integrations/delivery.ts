// C2 DELIVERY STAGE: the delivery record of a Change after its pull request. New file: no module owned deploy.recorded outside a run, the
// delivery settings or the pipeline watch. Dark: nothing here runs unless the settings file ${LOKI_DATA_DIR:-~/.loki}/delivery.json exists and
// validates. Two kinds of deploy.recorded event, both appended to one change stream, <repo>/.loki/delivery/events.jsonl (run change-delivery):
//   performed: `loki deploy --execute` ran it. The event data is signed (Ed25519, the receipt key, the loki.deploy/1 signature shape) only when
//     the deploy record it cites is signed by the same key, so the Control Plane can verify it before it counts (lesson 5: no signature, no count).
//   observed: a pipeline Loki did not run (GitHub Actions, read through gh). Never signed, never counted, always shown as observed.
// Nothing here changes a deploy's exit code or output; a failure is one stderr line.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync, appendFileSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { canonicalJson, kidOf, loadSigningKey, pubFor } from "../util/receipt_signer.ts";
import { repoRuns } from "../util/repo_record.ts";
import { validateEnvelope } from "../engine10/events.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { CHANGE_ID_RE, type Obj } from "../engine10/types.ts";
import { githubActionsObserver, type GhExec } from "./github.ts";

export const DELIVERY_STREAM_RUN = "change-delivery";
export const PERFORMED_SOURCE = "performed:loki";
export const OBSERVED_GITHUB = "observed:github_actions";
export const deliveryStreamPath = (repoDir: string): string => join(repoDir, ".loki", "delivery", "events.jsonl");
export const deliverySettingsPath = (env: NodeJS.ProcessEnv = process.env): string => join(env.LOKI_DATA_DIR || join(env.HOME || homedir(), ".loki"), "delivery.json");

export interface RepoPipeline { provider: "github_actions"; workflow: string; environment: string }
export interface DeliverySettings { record_deploys: boolean; repos: Record<string, RepoPipeline>; failed_recheck_hours: number }
export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW_RE = /^[A-Za-z0-9][A-Za-z0-9 ._\/-]{0,99}$/, ENV_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The settings, null when the file is absent (the lane is off), or a problem: a file that does not validate turns everything off and says why. */
export function loadDeliverySettings(env: NodeJS.ProcessEnv = process.env): { settings: DeliverySettings | null; problem: string | null } {
  const f = deliverySettingsPath(env);
  if (!existsSync(f)) return { settings: null, problem: null };
  let raw: unknown;
  try { if (statSync(f).size > 64_000) throw new Error("larger than 64 KB"); raw = JSON.parse(readFileSync(f, "utf8")); } catch (e) { return { settings: null, problem: `${f}: ${(e as Error).message}` }; }
  const bad = (why: string) => ({ settings: null, problem: `${f}: ${why}` });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("not a JSON object");
  const o = raw as Obj;
  for (const k of Object.keys(o)) if (k !== "record_deploys" && k !== "repos" && k !== "failed_recheck_hours") return bad(`unknown key ${JSON.stringify(k.slice(0, 40))}`);
  if (o.record_deploys !== undefined && typeof o.record_deploys !== "boolean") return bad("record_deploys must be true or false");
  const fh = o.failed_recheck_hours;
  if (fh !== undefined && (typeof fh !== "number" || !Number.isFinite(fh) || fh < 0 || fh > 720)) return bad("failed_recheck_hours must be a number from 0 to 720");
  const repos: Record<string, RepoPipeline> = {};
  if (o.repos !== undefined) {
    if (typeof o.repos !== "object" || o.repos === null || Array.isArray(o.repos)) return bad("repos must be an object keyed by owner/name");
    const entries = Object.entries(o.repos as Obj);
    if (entries.length > 500) return bad("more than 500 repos");
    for (const [name, v] of entries) {
      if (!REPO_RE.test(name)) return bad(`repo key ${JSON.stringify(name.slice(0, 60))} is not owner/name`);
      const p = v as Obj;
      if (typeof p !== "object" || p === null || Array.isArray(p)) return bad(`repos.${name} must be an object`);
      for (const k of Object.keys(p)) if (!["provider", "workflow", "environment"].includes(k)) return bad(`repos.${name}: unknown key ${JSON.stringify(k.slice(0, 40))}`);
      if (p.provider !== "github_actions") return bad(`repos.${name}.provider must be "github_actions" (Harness and Jenkins are not built)`);
      if (typeof p.workflow !== "string" || !WORKFLOW_RE.test(p.workflow)) return bad(`repos.${name}.workflow must be a workflow file or name (1 to 100 of A-Z a-z 0-9 space . _ / -)`);
      if (typeof p.environment !== "string" || !ENV_RE.test(p.environment)) return bad(`repos.${name}.environment must be 1 to 64 of A-Z a-z 0-9 . _ -`);
      repos[name.toLowerCase()] = { provider: "github_actions", workflow: p.workflow, environment: p.environment };
    }
  }
  return { settings: { record_deploys: o.record_deploys === true, repos, failed_recheck_hours: typeof fh === "number" ? fh : 24 }, problem: null };
}

const say = (line: string): void => { try { process.stderr.write(`${line.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").slice(0, 400)}\n`); } catch { /* nothing more */ } };
const str = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The status a loki.deploy/1 record proves, from the values the deploy code set (never from the event writer's say-so). */
export function statusOfRecord(rec: Obj): "succeeded" | "failed" | "rolled_back" {
  if (rec.rollback_attempted === true && rec.rollback_exit === 0) return "rolled_back";
  if (rec.exit_code !== 0 || rec.health_status === "FAILED_HEALTH") return "failed";
  return "succeeded";
}
export const environmentOfRecord = (rec: Obj): string => str(rec.destination) ?? "production";

/** The signature body of an event: every data key but signature. */
const body = (d: Obj): Obj => Object.fromEntries(Object.entries(d).filter(([k]) => k !== "signature"));

/** sha256 of the exact bytes a signature covers (the canonical body): one deploy is one hash however its signature string was re-encoded. */
export const signedBodyHash = (d: Obj): string => createHash("sha256").update(canonicalJson(body(d))).digest("hex");

/** Whether a signed object (the loki.deploy/1 signature shape) verifies with the key a resolver gives for its kid. The signature must be in the one
 *  encoding the signer writes (unpadded base64url of 64 bytes, decoded and re-encoded to the same string): padding, the other alphabet or flipped
 *  unused bits decode to the same bytes and would otherwise pass as a different event. */
export function signatureHolds(d: Obj, keyFor: (kid: string) => ReturnType<typeof pubFor>): boolean {
  const s = d.signature as { alg?: unknown; kid?: unknown; sig?: unknown } | undefined;
  if (!s || typeof s !== "object" || s.alg !== "EdDSA" || typeof s.kid !== "string" || typeof s.sig !== "string") return false;
  const raw = Buffer.from(s.sig, "base64url");
  if (raw.length !== 64 || raw.toString("base64url") !== s.sig) return false;
  const pub = keyFor(s.kid);
  if (!pub) return false;
  try { return verify(null, Buffer.from(canonicalJson(body(d))), pub, Buffer.from(s.sig, "base64url")); } catch { return false; }
}

/** The newest decision of the repo policy stream for a deploy of `commit` (A2 records it under .loki/policy/events.jsonl): its id is the
 *  deploy event's decision_id, so request, run, decision, approval and deploy are one chain on the Change. */
function deployDecision(repoDir: string, commit: string): Obj | null {
  let text = "";
  try { text = readFileSync(join(repoDir, ".loki", "policy", "events.jsonl"), "utf8"); } catch { return null; }
  let hit: Obj | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { type?: unknown; data?: Obj };
      const d = e.data;
      if (e.type === "policy.decided" && d && d.action === "deploy" && (d.inputs as Obj | undefined)?.subject === commit) hit = d;
    } catch { /* torn line */ }
  }
  return hit;
}

/** lane A2's resolver (src/policies/engine.js runChangeIdForCommit) when the installed engine exports it, else null. One resolver, never a second. */
function a2Resolver(): ((dir: string, commit: string) => string | null) | null {
  try {
    const here = dirname(new URL(import.meta.url).pathname);
    for (const p of [join(here, "..", "..", "..", "src", "policies", "engine.js"), join(here, "..", "..", "src", "policies", "engine.js")]) {
      if (!existsSync(p)) continue;
      const m = createRequire(p)(p) as { runChangeIdForCommit?: (dir: string, commit: string) => string | null };
      return typeof m.runChangeIdForCommit === "function" ? m.runChangeIdForCommit : null;
    }
  } catch { /* not available */ }
  return null;
}

/** A run in .loki/runs whose receipt.json names `commit` as its head: its id, the change_id its run.started recorded, the receipt path and digest. */
export interface SealingRun { runId: string; changeId: string | null; receiptPath: string; receiptSha256: string | null }
/** The newest 500 run folders of this repository, those of runs that worked in a worktree of their own (the default) included. */
const newestRunDirs = (repoDir: string): string[] => repoRuns(repoDir).slice(-500).reverse().map((r) => r.dir);
/** The runs whose receipt sealed `commit`, newest first (at most the newest 500 run directories; a linked directory is skipped, as A2's resolver does). */
export function runsThatSealed(repoDir: string, commit: string): SealingRun[] {
  const dirs = newestRunDirs(repoDir);
  const out: SealingRun[] = [];
  for (const dir of dirs) {
    try { if (lstatSync(dir).isSymbolicLink()) continue; } catch { continue; }
    let rc: Obj;
    try { const p = join(dir, "receipt.json"); if (statSync(p).size > 2_000_000) continue; rc = JSON.parse(readFileSync(p, "utf8")) as Obj; } catch { continue; }
    if (rc.head_sha !== commit) continue;
    let changeId: string | null = null;
    try {
      for (const line of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) {
        if (!line.includes("run.started")) continue;
        const e = JSON.parse(line) as { type?: string; data?: Obj };
        if (e.type === "run.started") { const c = str(e.data?.change_id); changeId = c && CHANGE_ID_RE.test(c) ? c : null; break; }
      }
    } catch { /* no change id */ }
    out.push({ runId: basename(dir), changeId, receiptPath: join(dir, "receipt.json"), receiptSha256: str(rc.receipt_sha256) });
  }
  return out;
}

/** The Change a deploy of `commit` belongs to, and the run that binds it (M3). LOKI_CHANGE_ID is honoured only when it is a valid change id AND a run
 *  of that Change sealed this commit; otherwise it is ignored with the reason and the normal rule applies: lane A2's resolver (the newest run whose
 *  receipt sealed the commit) names the Change and that run binds it. Not linked, with the reason, when no run sealed the commit. */
export async function linkDeploy(repoDir: string, commit: string, env: NodeJS.ProcessEnv = process.env): Promise<{ changeId: string; run: SealingRun; note: string } | { why: string }> {
  const sealing = runsThatSealed(repoDir, commit);
  let note = "";
  const set = env.LOKI_CHANGE_ID?.trim();
  if (set) {
    const hit = CHANGE_ID_RE.test(set) ? sealing.find((r) => r.changeId === set) : undefined;
    if (hit) return verified(set, hit, note);
    note = CHANGE_ID_RE.test(set) ? `LOKI_CHANGE_ID=${set} was ignored: no run of that Change sealed commit ${commit.slice(0, 12)}; ` : "LOKI_CHANGE_ID is not a change id (1 to 128 of A-Z a-z 0-9 . _ : -), so it was ignored; ";
  }
  const r = a2Resolver();
  if (!r) return { why: `${note}this install's policy engine has no runChangeIdForCommit` };
  let cid: string | null = null;
  try { cid = r(repoDir, commit); } catch { cid = null; }
  const run = cid ? sealing.find((x) => x.changeId === cid) : undefined;
  if (!cid || !run) return { why: `${note}no Loki run receipt in .loki/runs sealed commit ${commit.slice(0, 12)} (a deploy of something Loki did not build)` };
  return verified(cid, run, note);
}
/** S2: a link is trusted only when the run's receipt verifies (engine10 verify_cmd verifyReceipt: its digest, its log and its signature against this
 *  machine's keys). A hand-written receipt.json, a bogus signature or one no key here can check means not linked. The digest the event carries is the
 *  one the verifier computed, not the file's own field. */
async function verified(changeId: string, run: SealingRun, note: string): Promise<{ changeId: string; run: SealingRun; note: string } | { why: string }> {
  let v: { verdict: string; reasons: string[]; receiptSha256?: string };
  try { v = await (await import("../engine10/verify_cmd.ts")).verifyReceipt(run.receiptPath); } catch (e) { v = { verdict: "UNCHECKED", reasons: [(e as Error).message] }; }
  if (v.verdict !== "VERIFIED" || !v.receiptSha256) return { why: `${note}the receipt of run ${run.runId}, which sealed this commit, does not verify (${v.verdict}${v.reasons[0] ? `: ${v.reasons[0].slice(0, 160)}` : ""})` };
  return { changeId, run: { ...run, receiptSha256: v.receiptSha256 }, note };
}

/** Append one envelope to the delivery stream under an exclusive-create lock (5 s wait, a lock older than 30 s is taken over). Throws on failure. */
export function appendDeliveryEvent(repoDir: string, data: Obj, now: () => Date = () => new Date(), type: string = "deploy.recorded"): Obj {
  const file = deliveryStreamPath(repoDir), lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    let fd: number | null = null;
    try { fd = openSync(lock, "wx"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 30_000) { unlinkSync(lock); continue; } } catch { continue; }
      if (Date.now() > deadline) throw new Error(`the delivery stream is locked by another writer (${lock})`);
      Bun.sleepSync(5 + Math.floor(Math.random() * 20));
      continue;
    }
    try {
      writeSync(fd, `${process.pid}`);
      // S4: the next seq is the number of lines already in the file; no line's content (a hand-written seq) chooses it
      let seq = 0;
      try { seq = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").length; } catch { seq = 0; }
      const env = { v: 1, seq, ts: now().toISOString().replace(/\.\d+Z$/, "Z"), run: DELIVERY_STREAM_RUN, type, stage: null, data };
      const why = validateEnvelope(env);
      if (why) throw new Error(why);
      appendFileSync(file, `${JSON.stringify(env)}\n`);
      return env;
    } finally {
      try { closeSync(fd); } catch { /* closed */ }
      try { unlinkSync(lock); } catch { /* gone */ }
    }
  }
}

/** The envelopes of the delivery stream (at most the newest 5000 lines are read); unreadable lines are skipped. */
export function readStream(repoDir: string, types: readonly string[] = ["deploy.recorded"]): Obj[] {
  let text = "";
  try { const f = deliveryStreamPath(repoDir); if (lstatSync(f).isSymbolicLink()) return []; text = readFileSync(f, "utf8"); } catch { return []; }
  const out: Obj[] = [];
  for (const line of text.split("\n").slice(-5001)) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line) as Obj; if (e && typeof e === "object" && types.includes(e.type as string) && typeof e.data === "object" && e.data !== null) out.push(e); } catch { /* torn */ }
  }
  return out;
}

/** `loki deploy --execute` calls this (through `loki internal delivery-record <record>`) after it wrote its signed record. Writes one
 *  deploy.recorded event for the deploy's Change, or nothing. Never throws; the return is for tests (the shell ignores it). */
export async function recordPerformedDeploy(repoDir: string, recordPath: string, env: NodeJS.ProcessEnv = process.env): Promise<"recorded" | "off" | "skipped"> {
  try {
    const { settings, problem } = loadDeliverySettings(env);
    if (problem) { say(`loki deploy: delivery settings ignored: ${problem}`); return "off"; }
    if (!settings || !settings.record_deploys) return "off";
    let raw: Buffer;
    try { if (statSync(recordPath).size > 1_000_000) throw new Error("larger than 1 MB"); raw = readFileSync(recordPath); } catch (e) { say(`loki deploy: the deploy is not on its Change: cannot read ${recordPath}: ${(e as Error).message}`); return "skipped"; }
    const rec = JSON.parse(raw.toString("utf8")) as Obj;
    if (rec.schema !== "loki.deploy/1") { say(`loki deploy: the deploy is not on its Change: ${recordPath} is not a loki.deploy/1 record`); return "skipped"; }
    if (rec.rehearsal === true || rec.provider === "rehearsal" || rec.scope === "rehearsal" || rec.scope === "offline_simulation") return "skipped";
    const commit = str(rec.head_sha) ?? "";
    if (!SHA_RE.test(commit)) { say("loki deploy: the deploy is not on its Change: the record names no commit"); return "skipped"; }
    const link = await linkDeploy(repoDir, commit, env);
    if ("why" in link) { say(`loki deploy: the deploy is not linked to a Change: ${link.why}; nothing was recorded for a Change (the deploy record is in .loki/deploys)`); return "skipped"; }
    if (link.note) say(`loki deploy: ${link.note.replace(/; $/, "")}`);
    const changeId = link.changeId;
    const decision = deployDecision(repoDir, commit);
    const url = str(rec.deployed_url);
    const data: Obj = {
      change_id: changeId, environment: environmentOfRecord(rec), status: statusOfRecord(rec), commit, source: PERFORMED_SOURCE,
      run_id: link.run.runId, receipt_sha256: link.run.receiptSha256,
      started_at: str(rec.started_at), finished_at: str(rec.finished_at), health: str(rec.health_status),
      record_sha256: createHash("sha256").update(raw).digest("hex"), record_kid: str((rec.signature as Obj | undefined)?.kid),
      decision_id: decision && decision.decision === "allow" ? str(decision.id) : null,
      url: url && url.length <= 300 && /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~\/-]*)?$/.test(url) ? url : null,
      ...(str((rec.preview as Obj | undefined)?.label) ? { preview: str((rec.preview as Obj).label) } : {}),
      ...(rec.rollback_attempted === true ? { rollback: { exit: typeof rec.rollback_exit === "number" ? rec.rollback_exit : null, post_health: str(rec.post_rollback_health) } } : {}),
    };
    // signed only when the record it cites is signed by the local key and still verifies: a deploy with unsigned evidence never counts
    const key = loadSigningKey(false);
    if (!str(data.finished_at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(String(data.finished_at))) say("loki deploy: the deploy record has no finished_at, so the event is written unsigned (a Change orders deploys by their signed finish time; this one is listed, not counted)");
    else if (key && signatureHolds(rec, (kid) => pubFor(kid)) && (rec.signature as Obj).kid === kidOf(createPublicKey(key))) {
      data.signature = { alg: "EdDSA", kid: kidOf(createPublicKey(key)), sig: Buffer.from(sign(null, Buffer.from(canonicalJson(data)), key)).toString("base64url") };
    } else say("loki deploy: the deploy record is not signed by this machine's receipt key, so its Change lists the deploy as unsigned (not counted)");
    appendDeliveryEvent(repoDir, data);
    return "recorded";
  } catch (e) {
    say(`loki deploy: the deploy is not on its Change: ${(e as Error).message}`);
    return "skipped";
  }
}

/** owner/name of the repo's origin on github.com, lower case, or null. */
export function originRepo(repoDir: string): string | null {
  try {
    const r = spawnSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 5000 });
    const m = /github\.com[/:]([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec((r.stdout ?? "").trim());
    return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
  } catch { return null; }
}

/** The Change of a pull request in this repo: the run.started change_id of the newest run (at most 500 run dirs) whose pr.opened names it. */
export function changeIdForPr(repoDir: string, prNumber: number, repo: string | null = null): string | null {
  const dirs = newestRunDirs(repoDir);
  for (const dir of dirs) {
    let text = "";
    try { text = readFileSync(join(dir, "events.jsonl"), "utf8"); } catch { continue; }
    let cid: string | null = null, hit = false;
    for (const line of text.split("\n")) {
      if (!line.includes("run.started") && !line.includes("pr.opened")) continue;
      try {
        const e = JSON.parse(line) as { type?: string; data?: Obj };
        if (e.type === "run.started") cid = str(e.data?.change_id);
        const url = String(e.data?.url ?? "");
        if (e.type === "pr.opened" && new RegExp(`/pull/${prNumber}(?:[/?#]|$)`).test(url) && (!repo || url.toLowerCase().includes(`github.com/${repo}/pull/`))) hit = true;
      } catch { /* torn */ }
    }
    if (hit && cid && CHANGE_ID_RE.test(cid)) return cid;
  }
  return null;
}

/** One pipeline observation for a merged pull request: writes an observed deploy.recorded when the workflow run for the merge commit is new or
 *  changed status. Returns a line for the caller, or null when nothing was read. A gh failure or rate limit writes nothing and prints one line. */
export async function observePr(repoDir: string, repo: string, prNumber: number, changeId: string, pipe: RepoPipeline, gh: GhExec): Promise<string | null> {
  const obs = await githubActionsObserver(gh, pipe.workflow).observe({ repo, pr: prNumber });
  if (!obs.ok) { say(`loki deploy status: ${repo}#${prNumber}: ${obs.reason}; the previous value stays`); return null; }
  if (obs.value === null) return null;
  const v = obs.value;
  if (!v.merged) return `pull request ${repo}#${prNumber} is not merged`;
  if (!v.run) return `pull request ${repo}#${prNumber} merged as ${v.mergeCommit.slice(0, 12)}; no ${pipe.workflow} run for that commit yet`;
  // the last status seen for this run, not any: a re-run keeps its id and can return to a status recorded before
  const last = readStream(repoDir).filter((e) => { const d = e.data as Obj; return d.source === OBSERVED_GITHUB && d.pipeline_run_id === v.run!.id; }).at(-1);
  const seen = (last?.data as Obj | undefined)?.status === v.run.status;
  if (!seen) {
    appendDeliveryEvent(repoDir, {
      change_id: changeId, environment: pipe.environment, status: v.run.status, commit: v.mergeCommit, source: OBSERVED_GITHUB, pr: `${repo}#${prNumber}`,
      pipeline_run_id: v.run.id, url: v.run.url, observed_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), started_at: v.run.startedAt,
    });
  }
  return null;
}

const when = (d: Obj): string => str(d.finished_at) ?? str(d.observed_at) ?? str(d.started_at) ?? "-";
/** Lines describing the deploys of one Change from the local stream; empty when none. Every value is from the stream, sanitized for a terminal. */
export function deployLines(repoDir: string, changeId: string): string[] {
  const clean = (s: unknown): string => String(s ?? "-").replace(UNSAFE_TERMINAL_CHARS_RE, "?").slice(0, 120);
  const key = (() => { const k = loadSigningKey(false); return k ? createPublicKey(k) : null; })();
  const out: string[] = [];
  for (const e of readStream(repoDir)) {
    const d = e.data as Obj;
    if (d.change_id !== changeId) continue;
    const observed = String(d.source ?? "").startsWith("observed:");
    const signed = !observed && key !== null && signatureHolds(d, (kid) => (kidOf(key) === kid ? key : undefined));
    const how = observed ? `observed (${clean(String(d.source).slice(9))}, not signed by Loki)` : signed ? "performed by Loki, signed" : "performed by Loki, UNSIGNED (not counted)";
    const rb = d.rollback && typeof d.rollback === "object" ? `; rollback exit ${clean((d.rollback as Obj).exit)}, health after ${clean((d.rollback as Obj).post_health)}` : "";
    out.push(`  ${clean(d.environment)}${d.preview ? ` (${clean(d.preview)})` : ""}: ${clean(d.status)} at ${clean(when(d))} (${how})${d.url ? ` ${clean(d.url)}` : ""}${rb}`);
  }
  return out;
}

/** `loki deploy status <change-id | pr-number | pull request url>`: what the delivery stream says about one Change, after reading the configured
 *  pipeline once when the argument is a pull request. Only reached when the delivery settings file exists (the shell checks first). */
export async function runDeliveryStatus(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, gh?: GhExec): Promise<number> {
  const repoDir = env.LOKI_E10_REPO_DIR ?? process.cwd();
  const arg = argv[0];
  if (!arg || argv.length > 1 || arg.startsWith("-")) { process.stderr.write("Usage: loki deploy status <change-id | pr-number | pull request url>\n"); return 2; }
  const { settings, problem } = loadDeliverySettings(env);
  if (problem) say(`loki deploy status: delivery settings ignored: ${problem}`);
  let changeId: string | null = null, prNum: number | null = null, repo = originRepo(repoDir);
  const pm = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})\/pull\/(\d{1,7})\/?$/.exec(arg) ?? (/^#?(\d{1,7})$/.exec(arg) ? [arg, repo, arg.replace("#", "")] : null);
  if (pm) {
    prNum = Number(pm[2]); repo = pm[1] ? String(pm[1]).toLowerCase() : null;
    changeId = changeIdForPr(repoDir, prNum, arg.startsWith("https:") ? repo : null); // a URL names its repository; a bare number does not
    if (!changeId) { process.stdout.write(`No Change in this repository opened pull request #${prNum}.\n`); return 1; }
  } else if (CHANGE_ID_RE.test(arg)) changeId = arg;
  else { process.stderr.write(`loki deploy status: '${arg.slice(0, 60)}' is not a change id or pull request\n`); return 2; }
  const notes: string[] = [];
  const pipe = settings && repo ? settings.repos[repo] : undefined;
  if (prNum !== null && repo && pipe) {
    const n = await observePr(repoDir, repo, prNum, changeId, pipe, gh ?? defaultGhExec);
    if (n) notes.push(n);
  }
  const lines = deployLines(repoDir, changeId);
  process.stdout.write(`Change ${changeId}${prNum !== null ? ` (pull request #${prNum})` : ""}\n`);
  for (const n of notes) process.stdout.write(`  ${n}\n`);
  process.stdout.write(lines.length ? `Deploys:\n${lines.join("\n")}\n` : "Deploys: none recorded\n");
  return 0;
}

/** gh with a fixed argv, no shell, 15 s, as the Control Plane's defaultGh. */
export const defaultGhExec: GhExec = async (argv) => {
  const r = spawnSync("gh", argv, { env: process.env, encoding: "utf8", timeout: 15_000, maxBuffer: 2_000_000, shell: false });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
