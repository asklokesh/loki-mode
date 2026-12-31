// `loki metrics`: the numbers of Montrics from the command line. With a Hub set it prints what GET /v1/montrics answers; with none it prints the same
// figures from this checkout's own runs (measures/local.ts) and says which numbers need the Hub. Every figure line is a Figure's text
// and note, made by measures/compute.ts from the one table in measures/defs.ts; the stands of Asked are counts of its rows, as the Hub counts them.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { originRepo } from "../integrations/delivery.ts";
import { safeGit } from "../util/safe_git.ts";
import { connectAgain, hubHeaders, namedHub } from "../util/credential_env.ts";
import { costPerKeptText, csvOf, figure, kindName, levelsAnswer, rowsOf, type LevelsAnswer } from "../measures/compute.ts";
import { SIX, STANDS } from "../measures/defs.ts";
import { KEPT_MIN } from "../measures/kept.ts";
import { localFacts } from "../measures/local.ts";
import { lastDays, type Figure, type MeasureId, type Period, type Scope } from "../measures/types.ts";

const DAY = 86_400_000;
const HELP = [
  "Usage: loki metrics [--from <day>] [--to <day>] [--days <n>] [--repo <owner/name>] [--json] [--csv] [--by model [--kind <kind>] [--agents [--write]]]",
  "",
  "The six numbers of Montrics: delivered, kept (reviewed or checked, and still standing), waiting on people, not delivered, time to delivered and spent.",
  "The text report then says what was asked, where each of those pieces stands, and what came back.",
  "Times are UTC. With a Hub set (LOKI_CONTROL_URL) they are the Hub's; with none they are counted from this checkout's own runs and",
  "what its repository record last read of their pull requests; what only the Hub can answer is said to need it.",
  "  --days <n>      The last n days, today included (default 30)",
  "  --from, --to    First and last day, as YYYY-MM-DD (the last day is included)",
  "  --repo          Only this repository",
  "  --json          The page as JSON",
  "  --csv           The figures as CSV",
  "  --by model      What each model did: settled changes (and which model Loki would choose), loki review eval, loki practice.",
  `                  A result is given from ${KEPT_MIN} runs; review eval and practice are this machine's records, not narrowed by days`,
  "  --kind <kind>   With --by model: the changes of this kind only (all changes, docs, tests, dependencies, schema, user interface, code, kind not known)",
  "  --agents        With --by model: one Claude Code agent for each kind of change where the record chose a model, printed",
  "  --write         With --agents: write them as .claude/agents/loki-<kind>.md; a file Loki did not write is left as it is",
  "",
  "A weekly report: loki metrics --days 7",
  "loki metrics prometheus prints the Hub's Prometheus text (GET /v1/metrics).",
].join("\n");
const NEEDS_HUB: readonly MeasureId[] = ["delivered", "kept", "time_to_delivered", "came_back"];
/** What the repository record can answer once it has read the outcome of a pull request. */
const FROM_RECORD: ReadonlySet<MeasureId> = new Set(["delivered", "kept", "came_back"]);
const isDay = (v: string | undefined): v is string => v !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`));

interface Opts { period: Period; scope: Scope; json: boolean; csv: boolean; byModel: boolean; kind?: string; agents?: boolean; write?: boolean }
function parse(argv: readonly string[], now: number): Opts | string {
  let from: string | undefined, to: string | undefined, days = 30, json = false, csv = false, byModel = false, agents = false, write = false, kind: string | undefined;
  const scope: Scope = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, next = (): string | undefined => argv[++i];
    if (a === "--json") json = true;
    else if (a === "--csv") csv = true;
    else if (a === "--agents") agents = true;
    else if (a === "--write") write = true;
    else if (a === "--by") { if (next() !== "model") return "--by takes: model"; byModel = true; }
    else if (a === "--kind") { const v = next(); if (!v) return "--kind needs a value"; kind = v; }
    else if (a === "--from") from = next();
    else if (a === "--to") to = next();
    else if (a === "--repo") { const v = next(); if (!v) return "--repo needs a value"; scope.repo = v; }
    else if (a === "--days") { const v = Number(next()); if (!Number.isInteger(v) || v < 1 || v > 3650) return "--days needs a whole number from 1 to 3650"; days = v; }
    else return `Unknown option: ${a} (see: loki metrics --help)`;
  }
  if ((from !== undefined && !isDay(from)) || (to !== undefined && !isDay(to))) return "--from and --to need a day as YYYY-MM-DD";
  if (kind && !byModel) return "--kind works with --by model";
  if (agents && (!byModel || json)) return "--agents works with --by model, as text";
  if (write && !agents) return "--write works with --agents";
  if (!from && !to) return { period: lastDays(days, now), scope, json, csv, byModel, kind, agents, write };
  const end = to ? Date.parse(`${to}T00:00:00Z`) + DAY : now;
  const start = from ? Date.parse(`${from}T00:00:00Z`) : end - days * DAY;
  if (start >= end) return "--from must be before --to";
  return { period: { from: new Date(start).toISOString(), to: new Date(end).toISOString() }, scope, json, csv, byModel, kind, agents, write };
}

/** The top of this checkout, where Claude Code reads its project agents; the folder itself outside git. */
const checkoutTop = (dir: string): string => { try { return safeGit(dir, ["rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] }).trim() || dir; } catch { return dir; } };
/** What is at a path: "none", a plain "file" or "dir", or "other" (a link is never followed). */
const kindAt = (path: string): "none" | "file" | "dir" | "other" => { try { const s = lstatSync(path); return s.isFile() ? "file" : s.isDirectory() ? "dir" : "other"; } catch { return "none"; } };

/** --agents: prints the agent files the record supports; --write puts them under .claude/agents/ and replaces only Loki's own. */
async function agentsOf(a: LevelsAnswer, write: boolean, repoDir: string, env: NodeJS.ProcessEnv, out: (s: string) => void): Promise<number> {
  const { agentFiles, AGENT_HEAD } = await import("../measures/evidence.ts"), { checkerModels, resolveModelPolicy } = await import("../runner/router/policy.ts");
  const top = checkoutTop(repoDir), policy = resolveModelPolicy({ env, adapter: "claude", runModel: "", repoDir: top });
  if ("error" in policy) { out(`nothing was written: ${policy.error}`); return 2; } // which models check the work is not known
  const files = agentFiles(a.rows, [checkerModels(env, "claude", ""), policy.checker].flatMap((c) => Object.values(c)).map((x) => x.model));
  if (!files.length) { out("nothing to write: the record chose no model for any kind of change."); return 0; }
  const folder = join(top, ".claude", "agents");
  if (!write) {
    for (const f of files) out(`.claude/agents/${f.name}.md\n\n${f.text}`);
    out("Nothing was written. Add --write to write these files.");
    return 0;
  }
  if ([join(top, ".claude"), folder].some((d) => !["none", "dir"].includes(kindAt(d)))) { out(".claude/agents is a link or a file here, so nothing was written."); return 1; }
  mkdirSync(folder, { recursive: true });
  for (const f of files) {
    const at = join(folder, `${f.name}.md`), there = kindAt(at);
    if (there !== "none" && !(there === "file" && readFileSync(at, "utf8").startsWith(AGENT_HEAD))) { out(`left as it is, Loki did not write it: .claude/agents/${f.name}.md`); continue; }
    writeFileSync(at, f.text);
    out(`wrote .claude/agents/${f.name}.md: ${kindName(f.kind)} changes on ${f.model}`);
  }
  return 0;
}

const lines = (figs: readonly Figure[]): string[] => figs.flatMap((g) => [`${g.name}: ${g.text || "not measured"}`, ...(g.note ? [`  ${g.note}`] : [])]);

/** What was asked, where each of those pieces stands, and what came back, as GET /v1/montrics sends it. */
interface Account { asked: Figure; stands: readonly { stand: string; n: number }[]; came_back: Figure }
const accountLines = (a: Account): string[] => [...lines([a.asked]), ...a.stands.map((s) => `  ${s.n} ${s.stand}`), ...lines([a.came_back])];

/** Filtered here too, so a Hub that does not know ?kind= still answers only what was asked. */
const ofKind = (a: LevelsAnswer, kind: string | undefined): LevelsAnswer => (kind ? { ...a, rows: a.rows.filter((r) => kindName(r.kind) === kindName(kind)) } : a);
const levelLines = (a: LevelsAnswer): string[] => [
  a.say,
  "",
  ...a.rows.map((r) => `${r.model}, ${kindName(r.kind)}: ${r.kept_text}${r.enough ? `; cost per kept change ${r.cost_per_kept}` : ""}${r.would_choose ? "; Loki would choose it" : ""}`),
  "",
  ...(a.kind_match ? [a.kind_match] : []),
  a.note,
];

export async function runMetrics(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch, repoDir: string = process.cwd(), now: number = Date.now()): Promise<number> {
  const out = (s: string): void => void process.stdout.write(`${s}\n`), err = (s: string): void => void process.stderr.write(`${s}\n`);
  if (argv.includes("--help") || argv.includes("-h")) { out(HELP); return 0; }
  const prom = argv[0] === "prometheus";
  const o = parse(prom ? argv.slice(1) : argv, now);
  if (typeof o === "string") { err(`loki metrics: ${o}`); return 2; }
  if (o.byModel && (o.csv || prom)) { err("loki metrics: --by model prints text or --json"); return 2; }
  let url: string | null = namedHub(env);
  if (!url) { try { url = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { url = null; } }
  if (prom) {
    if (!url) { err("loki metrics prometheus: no Hub is running. Start it with: loki dashboard"); return 1; }
    try {
      const r = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/metrics`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) }), text = r.ok ? await r.text() : "";
      if (!text) { err(`loki metrics prometheus: the Hub answered ${r.status}${r.ok ? " with nothing" : ""}`); return 1; }
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      return 0;
    } catch (e) { err(`loki metrics prometheus: the Hub could not be read (${e instanceof Error ? e.message : String(e)})`); return 1; }
  }
  /** The pull request levels, then this machine's review eval and practice records. */
  const byModel = async (a: LevelsAnswer & { needs_hub?: true }): Promise<number> => {
    if (o.agents && !a.needs_hub) return agentsOf(a, !!o.write, repoDir, env, out);
    if (o.agents) { out(`nothing to write: ${a.say}`); return 0; }
    const { evidenceLines, modelEvidence, noEvidence } = await import("../measures/evidence.ts");
    const e = modelEvidence(repoDir, o.scope.repo);
    if (o.json) { out(JSON.stringify({ ...a, ...e }, null, 2)); return 0; }
    if (!a.needs_hub && !a.rows.length && noEvidence(e)) out("Nothing is on record about any model for this repository yet.\n");
    out("Pull requests Loki opened");
    (a.needs_hub ? [a.say] : levelLines(a)).forEach(out);
    evidenceLines(e).forEach(out);
    return 0;
  };
  if (o.agents) { // the agents of a checkout come from its own record only
    const own = originRepo(repoDir), other = o.scope.repo && o.scope.repo.toLowerCase() !== own;
    if (o.write && other) { err(`loki metrics: --write puts agents in this checkout, and it is not ${o.scope.repo}`); return 2; }
    if (url && !own && !o.scope.repo) { out("nothing to write: this folder has no GitHub origin, so its own record cannot be read from the Hub."); return 0; }
    if (url && own && !o.scope.repo) o.scope.repo = own;
  }
  if (url) {
    const base = url.replace(/\/+$/, ""), q = new URLSearchParams({ from: o.period.from, to: o.period.to, ...(o.scope.repo ? { repo: o.scope.repo } : {}), ...(o.kind ? { kind: o.kind } : {}) });
    try {
      if (o.byModel) {
        const r = await fetchImpl(`${base}/v1/montrics/levels?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) });
        if (!r.ok) { err(`loki metrics: the Hub answered ${r.status}${connectAgain(env, url, r.status)}`); return 1; }
        return await byModel(ofKind((await r.json()) as LevelsAnswer, o.kind));
      }
      const r = await fetchImpl(`${base}/v1/montrics${o.csv ? ".csv" : ""}?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) });
      if (!r.ok) { err(`loki metrics: the Hub answered ${r.status}${connectAgain(env, url, r.status)}`); return 1; }
      if (o.csv) { process.stdout.write(await r.text()); return 0; }
      const page = (await r.json()) as { say: string; six: Figure[]; scorecard?: Figure[]; cost_per_delivered: string; cost_per_kept?: string; account?: Account; outside?: { decisions?: { wrong_approvals: { n: number; of: number }; wrong_holds: { n: number; of: number }; undecided: number } } };
      if (o.json) { out(JSON.stringify(page, null, 2)); return 0; }
      out(page.say);
      out("");
      lines(page.six).forEach(out);
      lines(page.scorecard ?? []).forEach(out); // an older Hub sends none
      out(`Cost per delivered piece: ${page.cost_per_delivered}`);
      if (page.cost_per_kept) out(`Cost per such change: ${page.cost_per_kept}`); // an older Hub sends none
      if (page.account) accountLines(page.account).forEach(out); // an older Hub sends none
      const d = page.outside?.decisions, share = (x: { n: number; of: number }): string => (x.of ? `${x.n} of ${x.of}` : "not known");
      if (d) out(`Wrong approvals: ${share(d.wrong_approvals)} merged changes later taken back or repaired. Wrong holds: ${share(d.wrong_holds)} merged changes that stood as delivered. Outcome not decided: ${d.undecided}.`);
      out("");
      out(`The page, with every number's rows: ${base}/#montrics (times are UTC)`);
      return 0;
    } catch (e) { err(`loki metrics: the Hub could not be read (${e instanceof Error ? e.message : String(e)})`); return 1; }
  }
  const facts = localFacts(repoDir, now), address = (id: MeasureId): string => id;
  if (o.byModel) {
    // with pull requests and not one outcome read, the record cannot say what was kept
    if (facts.read_at.prs === null && facts.pieces.some((x) => x.pr !== null)) return byModel({ rows: [], note: "", say: "The outcome of no pull request was read here, so these levels need the Hub.", needs_hub: true });
    const { checkerModels } = await import("../runner/router/policy.ts");
    const never = Object.values(checkerModels(env, "claude", "")).map((x) => x.model).filter(Boolean);
    return byModel(ofKind(levelsAnswer(facts, o.scope, o.period, address, never), o.kind));
  }
  const six = SIX.map((id) => figure(id, facts, o.scope, o.period, address));
  // a pull request with no stored outcome still waits for a look, and may be merged already: said
  const open = new Set(rowsOf("waiting", facts, { ...o.scope, wait: "review" }, o.period).map((r) => r.piece_id)), wait = six.find((g) => g.id === "waiting");
  const unread = facts.pieces.filter((x) => open.has(x.id) && x.pr?.state === null).length;
  if (wait && unread) wait.note += `; ${unread} of them opened a pull request whose outcome was not read here, so it may be merged already`;
  // with pull requests and not one outcome read, the record cannot say what was merged
  const answers = facts.read_at.prs !== null || !facts.pieces.some((x) => x.pr !== null);
  const needs = new Set(NEEDS_HUB.filter((id) => !(answers && FROM_RECORD.has(id)))), shown = six.filter((g) => !needs.has(g.id)), perKept = needs.has("kept") ? null : costPerKeptText(facts, o.scope, o.period);
  const say = "Counted from this checkout's own runs and what its repository record last read of their pull requests. The work queue, what a person marked as seen, teams and goals are read by the Hub.";
  if (o.csv) { process.stdout.write(csvOf(shown, o.period)); return 0; }
  if (o.json) { out(JSON.stringify({ say, six: shown, ...(perKept === null ? {} : { cost_per_kept: perKept }), needs_hub: [...needs].filter((id) => SIX.includes(id)) }, null, 2)); return 0; }
  out(say);
  out("");
  for (const g of six) {
    if (needs.has(g.id)) out(`${g.name}: needs the Hub`);
    else lines([g]).forEach(out);
  }
  if (perKept !== null) out(`Cost per such change: ${perKept}`);
  const rows = rowsOf("asked", facts, o.scope, o.period), back = figure("came_back", facts, o.scope, o.period, address);
  const asked = figure("asked", facts, o.scope, o.period, address), queued = new Set(rows.filter((r) => r.result === "waiting on people").map((r) => r.piece_id));
  const maybe = facts.pieces.filter((x) => queued.has(x.id) && x.pr?.state === null).length; // the same warning the Waiting line carries
  if (maybe) asked.note = [asked.note, `${maybe} of those waiting on people opened a pull request whose outcome was not read here, so it may be merged already`].filter(Boolean).join("; ");
  accountLines({
    asked,
    stands: STANDS.flatMap((stand) => { const n = rows.filter((r) => r.result === stand).length; return n ? [{ stand, n }] : []; }),
    came_back: needs.has("came_back") ? { ...back, value: null, text: "Not measured" } : back, // with no outcome read, never 0
  }).forEach(out);
  out("");
  out("Set LOKI_CONTROL_URL or run loki control serve to see all six. Times are UTC.");
  return 0;
}
