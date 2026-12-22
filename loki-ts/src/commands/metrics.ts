// `loki metrics`: the numbers of Montrics from the command line. With a Hub set it prints what GET /v1/montrics answers; with none it prints the same
// figures from this checkout's own runs (measures/local.ts) and says which numbers need the Hub. It adds nothing up itself: every line is a Figure's text
// and note, made by measures/compute.ts from the one table in measures/defs.ts.
import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import { csvOf, figure, rowsOf } from "../measures/compute.ts";
import { SIX } from "../measures/defs.ts";
import { localFacts } from "../measures/local.ts";
import { lastDays, type Figure, type MeasureId, type Period, type Scope } from "../measures/types.ts";

const DAY = 86_400_000;
const HELP = [
  "Usage: loki metrics [--from <day>] [--to <day>] [--days <n>] [--repo <owner/name>] [--json] [--csv]",
  "",
  "The six numbers of Montrics: delivered, still standing, waiting on people, not delivered, time to delivered and spent, with the cost per delivered piece.",
  "Times are UTC. With a Hub set (LOKI_CONTROL_URL) they are the Hub's; with none they are counted from this checkout's own runs, and",
  "pull requests, deploys, teams and goals, which only the Hub reads, are said to need it.",
  "  --days <n>      The last n days, today included (default 30)",
  "  --from, --to    First and last day, as YYYY-MM-DD (the last day is included)",
  "  --repo          Only this repository",
  "  --json          The page as JSON",
  "  --csv           The figures as CSV",
  "",
  "loki metrics prometheus prints the Hub's Prometheus text (GET /v1/metrics).",
].join("\n");
const NEEDS_HUB: ReadonlySet<MeasureId> = new Set(["delivered", "standing_known", "time_to_delivered"]);
const isDay = (v: string | undefined): v is string => v !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`));

interface Opts { period: Period; scope: Scope; json: boolean; csv: boolean }
function parse(argv: readonly string[], now: number): Opts | string {
  let from: string | undefined, to: string | undefined, days = 30, json = false, csv = false;
  const scope: Scope = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, next = (): string | undefined => argv[++i];
    if (a === "--json") json = true;
    else if (a === "--csv") csv = true;
    else if (a === "--from") from = next();
    else if (a === "--to") to = next();
    else if (a === "--repo") { const v = next(); if (!v) return "--repo needs a value"; scope.repo = v; }
    else if (a === "--days") { const v = Number(next()); if (!Number.isInteger(v) || v < 1 || v > 3650) return "--days needs a whole number from 1 to 3650"; days = v; }
    else return `Unknown option: ${a} (see: loki metrics --help)`;
  }
  if ((from !== undefined && !isDay(from)) || (to !== undefined && !isDay(to))) return "--from and --to need a day as YYYY-MM-DD";
  if (!from && !to) return { period: lastDays(days, now), scope, json, csv };
  const end = to ? Date.parse(`${to}T00:00:00Z`) + DAY : now;
  const start = from ? Date.parse(`${from}T00:00:00Z`) : end - days * DAY;
  if (start >= end) return "--from must be before --to";
  return { period: { from: new Date(start).toISOString(), to: new Date(end).toISOString() }, scope, json, csv };
}

const lines = (figs: readonly Figure[]): string[] => figs.flatMap((g) => [`${g.name}: ${g.text}`, ...(g.note ? [`  ${g.note}`] : [])]);

export async function runMetrics(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch, repoDir: string = process.cwd(), now: number = Date.now()): Promise<number> {
  const out = (s: string): void => void process.stdout.write(`${s}\n`), err = (s: string): void => void process.stderr.write(`${s}\n`);
  if (argv.includes("--help") || argv.includes("-h")) { out(HELP); return 0; }
  const prom = argv[0] === "prometheus";
  const o = parse(prom ? argv.slice(1) : argv, now);
  if (typeof o === "string") { err(`loki metrics: ${o}`); return 2; }
  let url: string | null = env["LOKI_CONTROL_URL"] ? hubUrl(env, env["LOKI_CONTROL_URL"]) : null;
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
  if (url) {
    const base = url.replace(/\/+$/, ""), q = new URLSearchParams({ from: o.period.from, to: o.period.to, ...(o.scope.repo ? { repo: o.scope.repo } : {}) });
    try {
      const r = await fetchImpl(`${base}/v1/montrics${o.csv ? ".csv" : ""}?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) });
      if (!r.ok) { err(`loki metrics: the Hub answered ${r.status}`); return 1; }
      if (o.csv) { process.stdout.write(await r.text()); return 0; }
      const page = (await r.json()) as { say: string; six: Figure[]; cost_per_delivered: string };
      if (o.json) { out(JSON.stringify(page, null, 2)); return 0; }
      out(page.say);
      out("");
      lines(page.six).forEach(out);
      out(`Cost per delivered piece: ${page.cost_per_delivered}`);
      out("");
      out(`The page, with every number's rows: ${base}/#montrics (times are UTC)`);
      return 0;
    } catch (e) { err(`loki metrics: the Hub could not be read (${e instanceof Error ? e.message : String(e)})`); return 1; }
  }
  const facts = localFacts(repoDir, now), address = (id: MeasureId): string => id;
  const six = SIX.map((id) => figure(id, facts, o.scope, o.period, address));
  // no pull request is read here, so work that opened one waits for a look exactly as on a Hub that has not read it yet: said, because it may be merged already
  const unread = rowsOf("waiting", facts, { ...o.scope, wait: "review" }, o.period).length, wait = six.find((g) => g.id === "waiting");
  if (wait && unread) wait.note += `; ${unread} of them opened a pull request, which only the Hub reads, so it may be merged already`;
  const say = "Counted from this checkout's own runs. Pull requests, the work queue, what a person marked as seen, deploys, teams and goals are read by the Hub, so what was delivered and what stood needs it.";
  if (o.csv) { process.stdout.write(csvOf(six.filter((g) => !NEEDS_HUB.has(g.id)), o.period)); return 0; }
  if (o.json) { out(JSON.stringify({ say, six: six.filter((g) => !NEEDS_HUB.has(g.id)), needs_hub: [...NEEDS_HUB] }, null, 2)); return 0; }
  out(say);
  out("");
  for (const g of six) {
    if (NEEDS_HUB.has(g.id)) out(`${g.name}: needs the Hub`);
    else lines([g]).forEach(out);
  }
  out("");
  out("Set LOKI_CONTROL_URL or run loki control serve to see all six. Times are UTC.");
  return 0;
}
