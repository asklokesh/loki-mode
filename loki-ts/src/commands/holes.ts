// loki control holes: find the known holes in the dependency files of this folder, keep them, follow them. `scan` and `list` need no Hub; `fix`, `decide`,
// `rule` and `report` use the Hub's own records. The worker's `scan` queue item calls scanItem. Findings are judged by supply/findings.ts only.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { atomicWriteJson } from "../util/atomic.ts";
import { safeGit } from "../util/safe_git.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { depFilesAt, privateNames, readDeps } from "../supply/lock_read.ts";
import type { Pkg } from "../supply/lock_read.ts";
import { holeAt, holeScanner } from "../supply/scanner.ts";
import type { HoleScanner, PkgRef, ScanAnswer, ScanFailureKind } from "../supply/scanner.ts";
import { exploitedList } from "../supply/exploited.ts";
import type { ExploitedEntry } from "../supply/exploited.ts";
import { reachOf } from "../supply/reach.ts";
import { estateOf } from "../wide/estate.ts";
import type { Reach } from "../supply/reach.ts";
import { candidateVersions, holeCounts, order, plan, reconcile, reportRows, stateOf } from "../supply/findings.ts";
import type { DecisionKind, Finding, Joined, Rule, ScanRecord, StepKind } from "../supply/findings.ts";

export interface HolesHub { url: string; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }> }
export interface HolesDeps { hub?: HolesHub | null; url?: string; fetchImpl?: typeof fetch; out?: (s: string) => void; err?: (s: string) => void; cwd?: string; now?: () => Date; scanner?: HoleScanner }

export const HOLES_USAGE = `Usage: loki control holes <command>
  scan [--json]                     Read the dependency files of this folder, ask what holes are known, keep the answer here and send it to the Hub when one answers
  list [--json]                     The holes kept for this folder, most urgent first, each with where it stands
  fix [--group KEY]                 Ask the Hub to start a fix for the holes of this repository (one pull request for the safe steps); a Hub is needed
  decide KEY does-not-apply|accept|go-breaking|withdraw --reason TEXT [--until DATE]
                                    Your decision on one hole, kept with your name (a person only; an agent's session is refused)
  rule [--set FILE]                 Show the organisation's rule (fix-by days, private name prefixes), or set it from a JSON file (an admin)
  report [--csv] [--json]           One row per hole with every decision, the fix and the time open
  import FILE.sarif --repo OWNER/NAME
                                    Put another scanner's findings on the Hub
  imported [--json]                 The imported findings, most dangerous and oldest first
  fix-imported KEY... [--yes]       Show the expected cost; with --yes, start one fix per repository (a person only)
What leaves this machine with the default scanner: the ecosystem, the name and the version of each public package. Never code, a path or a repository name.
`;

type Code = number;
const DAY = 86_400_000;
const REACH_RANK: Record<Reach, number> = { called: 0, imported: 1, "cannot tell": 1, "tests only": 2, "not imported": 3 };
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The folder's own place for what was found. Only the findings and the answers to the versions asked about; no code. */
const storeAt = (repoDir: string): string => join(repoDir, ".loki", "holes", "findings.json");
interface Kept { version: 1; repo: string; commit: string; at: string; findings: Finding[]; known: ScanAnswer["versions"]; not_read: string[]; not_asked: number }
function readKept(repoDir: string): Kept | null {
  try { const k = JSON.parse(readFileSync(storeAt(repoDir), "utf8")) as Kept; return k && k.version === 1 && Array.isArray(k.findings) ? k : null; } catch { return null; }
}
function writeKept(repoDir: string, k: Kept): void { mkdirSync(join(repoDir, ".loki", "holes"), { recursive: true }); atomicWriteJson(storeAt(repoDir), k); }

/** "owner/name" from the origin when there is one, else the folder's name. */
export function repoNameOf(repoDir: string, env: NodeJS.ProcessEnv): string {
  let url = ""; try { url = safeGit(repoDir, ["config", "--get", "remote.origin.url"], { env }).trim(); } catch { /* no origin */ }
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? m[1]! : resolve(repoDir).split("/").pop() || "repo";
}
function headCommit(repoDir: string, env: NodeJS.ProcessEnv): string { try { return safeGit(repoDir, ["rev-parse", "HEAD"], { env }).trim() || "unknown"; } catch { return "unknown"; } }

export type ScanOutcome = { ok: true; record: ScanRecord; unread: string[]; not_asked: number } | { ok: false; kind: ScanFailureKind | "files"; why: string; retryable: boolean };

/** Reads the files as they are in the folder, asks once with every candidate fix version added until nothing new comes, measures reach, and puts it in the one
 *  record the Hub also takes. prev: what is kept, so the record's reach and exploited lists cover them. Never throws; a scanner that cannot answer is a failure,
 *  never an empty result. */
export async function scanRepo(repoDir: string, env: NodeJS.ProcessEnv, o: { rule: Rule | null; repo?: string; scanner?: HoleScanner; list?: ReturnType<typeof exploitedList>; now?: () => Date } = { rule: null }): Promise<ScanOutcome> {
  const files = depFilesAt(repoDir, null);
  if (files === null) return { ok: false, kind: "files", why: "the dependency files of this folder could not be read", retryable: false };
  const priv = await privateNames(repoDir, env, o.rule ? { private_prefixes: o.rule.private_prefixes, send_unknown: o.rule.send_unknown } : null);
  const { packages, reads } = readDeps(files, priv);
  const unread = reads.filter((r) => r.state !== "read" || r.withheld > 0).map((r) => `${r.path}: ${r.why}`);
  const scanner = o.scanner ?? holeScanner(env["LOKI_HOLE_SCANNER"]);
  const head = { files, packages, reads };
  let versions: readonly PkgRef[] = [], answer: ScanAnswer | null = null;
  const known: ScanAnswer["versions"] = {};
  for (;;) {
    const r = await scanner.scan({ head, base: null, versions }, priv, env);
    if (!r.ok) return { ok: false, kind: (r as { kind?: ScanFailureKind }).kind ?? "network", why: r.reason, retryable: r.retryable };
    answer = r.value;
    const before = Object.keys(known).length;
    Object.assign(known, answer.versions);
    const asked = candidateVersions(reconcile([], recordOf(answer, "x", "x", "x", packages, {}, {}), o.rule).next, known);
    // stop when an ask adds no new answer: a version the scanner has no key for would otherwise be asked again for ever
    if (!asked.length || Object.keys(known).length === before && versions.length > 0) break;
    versions = asked;
  }
  const at = (o.now ?? (() => new Date()))().toISOString();
  const reach: Record<string, { reach: Reach; at: string[] }> = {};
  for (const h of answer.head.holes) {
    const pk = packages.find((p) => p.ecosystem === h.ecosystem && p.name === h.name && p.file === h.file && p.version === h.version);
    const got = pk ? reachOf(repoDir, h, pk) : { reach: "cannot tell" as Reach, at: [] as string[] };
    const k = holeAt(h), prev = reach[k];
    if (!prev || REACH_RANK[got.reach] < REACH_RANK[prev.reach]) reach[k] = got;
  }
  let exploited: Record<string, ExploitedEntry> = {};
  if (answer.head.holes.length) {
    const l = await (o.list ?? exploitedList()).fetch(env);
    if (l.ok) exploited = l.value.ids; // a list that did not answer leaves the order by danger, and never hides a row
  }
  answer = { ...answer, versions: known };
  return { ok: true, record: recordOf(answer, o.repo ?? repoNameOf(repoDir, env), headCommit(repoDir, env), at, packages, reach, exploited), unread, not_asked: answer.withheld };
}
const recordOf = (answer: ScanAnswer, repo: string, commit: string, at: string, packages: readonly Pkg[], reach: ScanRecord["reach"], exploited: ScanRecord["exploited"]): ScanRecord => ({ repo, commit, at, answer, packages, reach, exploited });

// -- the Hub -------------------------------------------------------------------------------------------------------

export function hubOf(url: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): HolesHub {
  const headers = { ...hubHeaders(env, url), "content-type": "application/json" };
  return { url, call: async (method, path, body) => {
    try { const r = await fetchImpl(`${url}${path}`, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }), signal: AbortSignal.timeout(15_000) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }; }
    catch (e) { return { status: 0, body: { error: e instanceof Error ? e.message : String(e) } }; }
  } };
}
const said = (h: HolesHub, r: { status: number; body: Record<string, unknown> }): string => r.status === 0 ? `nothing answered at ${h.url}` : r.status === 404 ? `the Hub at ${h.url} does not know holes yet` : typeof r.body["error"] === "string" ? String(r.body["error"]) : `HTTP ${r.status}`;

/** The versions of the same checkout go to the Hub with its scan, under the name the scan was taken for. A put that is not taken never fails the scan. */
async function putVersions(hub: HolesHub, repoDir: string, repo: string): Promise<string> {
  try {
    const r = await hub.call("PUT", "/v1/estate", { repo, facts: estateOf(repoDir) });
    if (r.status === 200) return "kept";
    const why = r.status === 0 ? `nothing answered at ${hub.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`;
    return `not kept: ${why}`;
  } catch (e) {
    return `not kept: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** The worker's `scan` item: the scan runs in the checkout the worker holds and is put to the Hub, which reconciles it. The item completes with what was
 *  found; a scan that could not run fails with its kind so the Hub can tell a lasting cause (sign-in, setting, quota, blocked) from a passing one. */
export async function scanItem(hub: HolesHub, repoDir: string, repo: string | null, env: NodeJS.ProcessEnv, o: { scanner?: HoleScanner; list?: ReturnType<typeof exploitedList> } = {}): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: string; kind: string }> {
  let rule: Rule | null = null;
  const rr = await hub.call("GET", "/v1/holes/rule");
  if (rr.status === 200 && rr.body["rule"] && typeof rr.body["rule"] === "object") rule = rr.body["rule"] as Rule;
  const s = await scanRepo(repoDir, env, { rule, ...(repo ? { repo } : {}), ...(o.scanner ? { scanner: o.scanner } : {}), ...(o.list ? { list: o.list } : {}) });
  if (!s.ok) return { ok: false, error: s.why, kind: s.kind };
  const put = await hub.call("PUT", "/v1/holes/scans", s.record);
  if (put.status !== 200) return { ok: false, error: `the Hub did not take the scan: ${said(hub, put)}`, kind: put.status === 0 ? "network" : "blocked" };
  const versions = await putVersions(hub, repoDir, s.record.repo);
  return { ok: true, result: { versions, repo: s.record.repo, commit: s.record.commit, found: put.body["found"] ?? [], gone: put.body["gone"] ?? [], back: put.body["back"] ?? [], not_read: s.unread.length } };
}

// -- local rows ---------------------------------------------------------------------------------------------------

function steps(k: Kept): Map<string, StepKind> {
  const m = new Map<string, StepKind>();
  for (const g of plan(k.findings, k.known)) for (const s of g.steps) m.set(`${s.ecosystem}|${s.name}|${s.file}`, s.kind);
  return m;
}
function rowsOf(k: Kept, now: string): { f: Finding; j: Joined; state: ReturnType<typeof stateOf>["state"]; say: string }[] {
  const st = steps(k);
  return order(k.findings, now).map((f) => {
    const j: Joined = { decision: null, step: st.get(`${f.ecosystem}|${f.name}|${f.file}`) ?? null, change: null, running: false };
    const s = stateOf(f, j, now);
    return { f, j, state: s.state, say: s.say };
  });
}
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

function headline(c: ReturnType<typeof holeCounts>): string {
  return `${plural(c.open, "known hole")} still listed (${c.past_fix_by} past fix-by, ${c.came_back} came back), ${c.gone} gone, ${c.waiting} waiting on a person, ${c.not_judged} not judged.`;
}

// -- the command --------------------------------------------------------------------------------------------------

const DECISIONS: Record<string, DecisionKind> = { "does-not-apply": "does_not_apply", accept: "accept_until", "go-breaking": "go_breaking", withdraw: "withdraw" };

export async function holesCmd(rest: string[], env: NodeJS.ProcessEnv, d: HolesDeps = {}): Promise<Code> {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  const now = (d.now ?? (() => new Date()))().toISOString(), cwd = d.cwd ?? process.cwd();
  const args = rest.filter((a) => a !== "--help" && a !== "-h");
  if (!args.length || args.length !== rest.length || args[0] === "help") { out(HOLES_USAGE); return 0; }
  const [act, ...more] = args;
  const flags: Record<string, string> = {}, pos: string[] = [];
  let bad: string | null = null;
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!, m = /^--(group|reason|until|set|repo)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? more[++i]; if (v === undefined || flags[m[1]!] !== undefined) bad = a; else flags[m[1]!] = v; }
    else if (a === "--json" || a === "--csv" || a === "--yes") flags[a.slice(2)] = "1"; else if (a.startsWith("--")) bad = a; else pos.push(a);
  }
  const json = flags["json"] === "1";
  const usage = (): Code => { err(`${bad ? `loki control holes ${act}: unexpected ${bad}\n` : ""}${HOLES_USAGE}`); return 2; };
  const hub = d.hub ?? (d.url ? hubOf(d.url, env, d.fetchImpl) : null);
  const repoDir = ((): string => { try { return safeGit(cwd, ["rev-parse", "--show-toplevel"], { env }).trim() || cwd; } catch { return cwd; } })();

  if (act === "scan") {
    if (bad || pos.length || flags["group"] || flags["reason"] || flags["until"] || flags["set"]) return usage();
    const prev = readKept(repoDir);
    const s = await scanRepo(repoDir, env, { rule: null, ...(d.scanner ? { scanner: d.scanner } : {}), now: () => new Date(now) });
    if (!s.ok) { err(`loki control holes scan: the scan did not run (${s.kind}): ${s.why}${s.retryable ? ". Try again later." : ""}\nNothing is shown as zero.\n`); return 1; }
    const r = reconcile(prev?.findings ?? [], s.record, null);
    writeKept(repoDir, { version: 1, repo: s.record.repo, commit: s.record.commit, at: s.record.at, findings: r.next, known: s.record.answer.versions, not_read: s.unread, not_asked: s.not_asked });
    let hubSaid = "kept in this folder only (no Hub answered)";
    if (hub) {
      const put = await hub.call("PUT", "/v1/holes/scans", s.record);
      const versions = put.status === 200 ? await putVersions(hub, repoDir, s.record.repo) : null;
      const also = versions === "kept" ? ", with the versions of this folder" : `. Versions ${versions}`;
      hubSaid = put.status === 200 ? `sent to the Hub at ${hub.url}${also}` : put.status === 0 ? hubSaid : `kept here; the Hub did not take it: ${said(hub, put)}`;
    }
    const k = readKept(repoDir)!, rows = rowsOf(k, now), c = holeCounts(rows, now);
    if (json) { out(`${JSON.stringify({ repo: k.repo, commit: k.commit, at: k.at, found: r.found, gone: r.gone, back: r.back, not_judged: r.not_judged, not_read: s.unread, not_asked: s.not_asked, counts: c })}\n`); return 0; }
    out(`${headline(c)}\nThis scan found ${r.found.length} new, ${r.gone.length} gone, ${r.back.length} back. Result ${hubSaid}.\n`);
    for (const u of s.unread) out(`Not read in full: ${u}\n`);
    if (s.not_asked) out(`${plural(s.not_asked, "name")} were not asked about (private or of unknown origin).\n`);
    return 0;
  }

  if (act === "list") {
    if (bad || pos.length) return usage();
    const k = readKept(repoDir);
    if (!k) { err("loki control holes list: nothing is kept for this folder yet. Run: loki control holes scan\n"); return 1; }
    const rows = rowsOf(k, now), c = holeCounts(rows, now);
    if (json) { out(`${JSON.stringify({ repo: k.repo, scanned_at: k.at, counts: c, not_read: k.not_read, not_asked: k.not_asked, holes: rows.map((r) => ({ key: r.f.key, state: r.state, say: r.say, severity: r.f.severity, name: r.f.name, versions: r.f.versions, ids: r.f.ids, reach: r.f.reach, fixed: r.f.fixed })) })}\n`); return 0; }
    out(`${headline(c)} Last scanned ${k.at.slice(0, 10)}${Date.parse(now) - Date.parse(k.at) > DAY ? " (more than a day ago)" : ""}.\n`);
    for (const r of rows) out(`${r.state.padEnd(18)} ${r.f.severity.padEnd(8)} ${r.f.name} ${r.f.versions.join(",")}  ${r.f.ids[0] ?? r.f.group}  ${r.say}\n`);
    for (const u of k.not_read) out(`Not read in full: ${u}\n`);
    if (k.not_asked) out(`${plural(k.not_asked, "name")} were not asked about.\n`);
    return 0;
  }

  if (act === "report" && !hub) {
    const k = readKept(repoDir);
    if (!k) { err("loki control holes report: nothing is kept for this folder yet. Run: loki control holes scan\n"); return 1; }
    const rows = reportRows(rowsOf(k, now).map((r) => ({ f: r.f, j: r.j, state: r.state, decisions: [] })), now);
    return printReport(rows, flags["csv"] === "1", out);
  }

  if (!hub) { err(`loki control holes ${act}: this needs a Hub, and none is set\n`); return 1; }
  if (act === "import" || act === "imported" || act === "fix-imported") return importedCmd(act, { hub, pos, flags, bad: bad !== null, env, cwd, out, err, usage });
  if (act === "report") {
    if (bad || pos.length) return usage();
    const r = await hub.call("GET", `/v1/holes/report${flags["csv"] === "1" ? "?format=csv" : ""}`);
    if (r.status !== 200) { err(`loki control holes report: ${said(hub, r)}\n`); return 1; }
    if (flags["csv"] === "1" && typeof r.body["csv"] === "string") { out(String(r.body["csv"])); return 0; }
    out(`${JSON.stringify(r.body)}\n`); return 0;
  }
  if (act === "fix") {
    if (bad || pos.length || flags["reason"] || flags["until"] || flags["set"]) return usage();
    const k = readKept(repoDir), repo = k?.repo ?? repoNameOf(repoDir, env), groups = flags["group"] ? [flags["group"]] : [];
    const r = await hub.call("POST", "/v1/holes/fix", { repo, groups, by: userInfo().username });
    if (r.status !== 200) { err(`loki control holes fix: ${said(hub, r)}\n`); return 1; }
    const started = Array.isArray(r.body["started"]) ? (r.body["started"] as { key: string; run: string | null }[]) : [], refused = Array.isArray(r.body["refused"]) ? (r.body["refused"] as { key: string; why: string }[]) : [];
    for (const s of started) out(`Started ${s.key}${s.run ? ` (run ${s.run})` : ""}\n`);
    for (const f of refused) out(`Not started ${f.key}: ${f.why}\n`);
    if (!started.length && !refused.length) out("Nothing to fix.\n");
    return refused.length && !started.length ? 1 : 0;
  }
  if (act === "decide") {
    const [key, what, extra] = pos, kind = what ? DECISIONS[what] : undefined;
    if (bad || !key || !kind || extra !== undefined || flags["group"] || flags["set"] || (kind !== "withdraw" && !flags["reason"]) || (kind === "accept_until" && !flags["until"])) return usage();
    if (agentSeated(env)) { err("loki control holes decide: a decision is a person's; an agent's session cannot make one\n"); return 1; }
    if (flags["until"] && !Number.isFinite(Date.parse(flags["until"]))) { err("loki control holes decide: --until must be a date such as 2027-03-01\n"); return 2; }
    const r = await hub.call("POST", `/v1/holes/${encodeURIComponent(key)}/decide`, { kind, reason: flags["reason"] ?? null, until: flags["until"] ?? null });
    if (r.status !== 200) { err(`loki control holes decide: ${said(hub, r)}\n`); return 1; }
    out(`Kept: ${what} for ${key}, by ${userInfo().username}.\n`); return 0;
  }
  if (act === "rule") {
    if (bad || pos.length || flags["group"] || flags["reason"] || flags["until"]) return usage();
    if (flags["set"] !== undefined) {
      if (agentSeated(env)) { err("loki control holes rule: only a person can change the rule\n"); return 1; }
      const file = resolve(cwd, flags["set"]);
      if (!existsSync(file)) { err(`loki control holes rule: ${file} is not there\n`); return 2; }
      let rule: unknown; try { rule = JSON.parse(readFileSync(file, "utf8")); } catch { err(`loki control holes rule: ${file} is not JSON\n`); return 2; }
      const current = await hub.call("GET", "/v1/holes/rule");
      if (current.status !== 200) { err(`loki control holes rule: ${said(hub, current)}\n`); return 1; }
      const revision = text(current.body["revision"]);
      if (!/^[a-f0-9]{64}$/.test(revision)) { err("loki control holes rule: the Hub did not return a rule revision\n"); return 1; }
      const r = await hub.call("PUT", "/v1/holes/rule", { rule, revision });
      if (r.status !== 200) { err(`loki control holes rule: ${said(hub, r)}\n`); return 1; }
      out(`The rule is set${text(r.body["sha256"]) ? ` (sha256:${text(r.body["sha256"]).slice(0, 16)})` : ""}.\n`); return 0;
    }
    const r = await hub.call("GET", "/v1/holes/rule");
    if (r.status !== 200) { err(`loki control holes rule: ${said(hub, r)}\n`); return 1; }
    out(r.body["rule"] ? `${JSON.stringify(r.body["rule"], null, 2)}\n` : "No fix-by rule is set.\n"); return 0;
  }
  return usage();
}

interface ImportedRun { hub: HolesHub; pos: string[]; flags: Record<string, string>; bad: boolean; env: NodeJS.ProcessEnv; cwd: string; out: (s: string) => void; err: (s: string) => void; usage: () => Code }
/** Findings from other scanners. Every sentence is the Hub's; a finding's words are shown and never read as anything else. */
async function importedCmd(act: "import" | "imported" | "fix-imported", a: ImportedRun): Promise<Code> {
  const { hub, pos, flags, env, out, err } = a;
  const fail = (why: string): Code => { err(`loki control holes ${act}: ${why}\n`); return 1; };
  if (a.bad) return a.usage();
  if (act === "import") {
    if (pos.length !== 1 || !flags["repo"]) return a.usage();
    let sarif: unknown;
    try { sarif = JSON.parse(readFileSync(resolve(a.cwd, pos[0]!), "utf8")); } catch { return fail(`${pos[0]} could not be read as JSON`); }
    const r = await hub.call("PUT", "/v1/holes/imports", { repo: flags["repo"], sarif });
    if (r.status !== 200) return fail(said(hub, r));
    out(`${text(r.body["say"])}\n`);
    for (const n of (r.body["not_read"] as string[] | undefined) ?? []) out(`Not read: ${n}\n`);
    return 0;
  }
  const list = await hub.call("GET", "/v1/holes/imported");
  if (list.status !== 200) return fail(said(hub, list));
  const rows = (list.body["rows"] as { key: string; repo: string; rule: string; file: string; line: number | null; severity: string; text: string; state: string }[] | undefined) ?? [];
  if (act === "imported") {
    if (pos.length) return a.usage();
    if (flags["json"] === "1") { out(`${JSON.stringify(list.body)}\n`); return 0; }
    out(`${text(list.body["say"])}\n`);
    for (const r of rows) out(`${r.state.padEnd(8)} ${r.severity.padEnd(8)} ${r.key}  ${r.repo} ${r.file}${r.line === null ? "" : `:${r.line}`}  ${r.rule}  ${r.text}\n`);
    return 0;
  }
  if (!pos.length) return a.usage();
  if (agentSeated(env)) return fail("a person starts these, not an agent's session");
  for (const repo of new Set(rows.filter((r) => pos.includes(r.key)).map((r) => r.repo))) {
    const c = await hub.call("GET", `/v1/expected?repo=${encodeURIComponent(repo)}&text=${encodeURIComponent(`Fix ${rows.filter((r) => r.repo === repo && pos.includes(r.key)).length} scanner findings`)}`);
    out(`${repo}: ${c.status === 200 ? String(c.body["say"]) : said(hub, c)}\n`);
  }
  if (flags["yes"] !== "1") { out("Nothing was started. Run it again with --yes to start.\n"); return 2; }
  const r = await hub.call("POST", "/v1/holes/imported/fix", { keys: pos, yes: true });
  if (r.status !== 200) return fail(said(hub, r));
  out(`${text(r.body["say"])}\n`);
  return r.body["ok"] === true ? 0 : 1;
}

function printReport(rows: Record<string, string | number | null>[], csv: boolean, out: (s: string) => void): Code {
  if (!csv) { out(`${JSON.stringify(rows)}\n`); return 0; }
  const cols = rows.length ? Object.keys(rows[0]!) : [];
  const cell = (v: string | number | null): string => { const s = v === null ? "" : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  out(`${[cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c] ?? null)).join(","))].join("\n")}\n`);
  return 0;
}
