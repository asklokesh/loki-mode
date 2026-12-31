// `loki stats`: stages (where the time of delivered work went), --outcomes (this repository's runs, from their own event logs) and --metering (usage per period, read from the Control Plane).
// The session panel this command used to print read files of the removed loop that nothing writes, so every gate and review in it was 0; what became of
// Loki's changes is `loki report scorecard`.
import { usdText } from "../measures/compute.ts";
import { connectAgain, hubHeaders, namedHub } from "../util/credential_env.ts";
import { join } from "node:path";
import { lokiDir } from "../util/paths.ts";
import { repoRuns } from "../util/repo_record.ts";
import { BOLD, NC } from "../util/colors.ts";
import { localStages } from "../measures/local.ts";
import { tokensSay, type StagesAnswer } from "../measures/stages.ts";
import { readEvents } from "../engine10/events.ts";
import { labelVersionOf, labelVersionWords } from "../engine10/types.ts";
import { contextRecallMedian } from "../util/context_pack.ts";
import { sizingAgreement } from "../engine10/sizing.ts";
import { quoteAccuracy } from "../runner/router/cost_preview.ts";
import { projectRun } from "../../../packages/control-plane/src/server/runs.ts"; import { runJsonState } from "../../../packages/control-plane/src/server/diffstat.ts";
import { cacheReadShare, computeOutcomes, loweredIn, outcomesReport, ruleSay } from "../../../packages/control-plane/src/server/routes/stats.ts";
import { readResult } from "../../../packages/control-plane/src/server/integrity.ts";
import { getVersion } from "../version.ts";

function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

// ---- Outcomes (L002): engine10 runs, read from each run's events.jsonl ----
//
// Every run of the repository on this machine counts, wherever it worked (util/repo_record.ts repoRuns): a run works in a worktree of its own by default.
// Each run goes through the control plane's own projection (runs.ts projectRun)
// and metrics (routes/stats.ts computeOutcomes), so these numbers equal what
// GET /v1/stats/outcomes reports for the same runs.

type Outcome = ReturnType<typeof computeOutcomes>;
type LocalRun = ReturnType<typeof projectRun> & { labelVersion: number };

function localRuns(found: readonly { id: string; dir: string }[], since: string | null): LocalRun[] {
  const out: LocalRun[] = [];
  for (const { id, dir } of found) {
    const evs = readEvents(join(dir, "events.jsonl"));
    if (evs.length === 0) continue;
    const row = projectRun(evs, "local", id, () => runJsonState(dir, "receipt.json"));
    if (since === null || (row.startedAt !== null && row.startedAt >= since)) out.push({ ...row, labelVersion: labelVersionOf(evs.find((e) => e.type === "run.started")?.data) });
  }
  return out;
}

const nm = "not measured";
const fmtPct = (v: number | null): string => (v === null ? nm : `${(v * 100).toFixed(1)}%`);
const fmtNum = (v: number | null, unit = ""): string => (v === null ? nm : `${v}${unit}`);

function outcomeLines(o: Outcome, indent: string): string[] {
  const c = o.cost_per_verified_usd, w = o.wall_s.all;
  const row = (k: string, v: string, n: string) => `${indent}${padRight(k, 24)}${padRight(v, 22)}${n}`;
  const lines = [
    row("Cost per VERIFIED run", c.value === null ? nm : usdText(c.value), `n=${c.n} verified priced runs (${c.priced_runs} priced, ${c.unpriced_runs} unpriced)`),
    row("First-pass rate", fmtPct(o.first_pass_rate.value), `n=${o.first_pass_rate.n} verifiable runs`),
    row("Sessions p50 / p90", o.sessions.n ? `${o.sessions.p50} / ${o.sessions.p90}` : nm, `n=${o.sessions.n}`),
    row("Fix rounds", o.fix_rounds.n ? `${o.fix_rounds.total} (mean ${o.fix_rounds.mean})` : nm, `n=${o.fix_rounds.n}`),
    row("Escalations", o.escalations.n ? `${o.escalations.total} (mean ${o.escalations.mean})` : nm, `n=${o.escalations.n}`),
    row("Cache-read share", fmtPct(o.cache_read_share.value), `n=${o.cache_read_share.n}`),
    row("Wall time p50 / p95", w.n ? `${fmtNum(w.p50, "s")} / ${fmtNum(w.p95, "s")}` : nm, `n=${w.n}`),
  ];
  for (const [size, s] of Object.entries(o.wall_s.by_size)) lines.push(row(`  ${size}`, `${fmtNum(s.p50, "s")} / ${fmtNum(s.p95, "s")}`, `n=${s.n}`));
  if (o.runs_tampered) lines.push(`${indent}${o.runs_tampered} tampered run(s) count only as failures.`);
  return lines;
}

function renderOutcomes(rows: LocalRun[], json: boolean, dirs: readonly string[]): string {
  const report = outcomesReport(rows);
  const cr = contextRecallMedian(dirs); // L022: how often the brief named the files the run changed
  const qa = quoteAccuracy(dirs); // FR09: how accurate the start-line quote was
  const sizing = sizingAgreement(dirs); // #971: how often the size read before the build was the size the change turned out to be
  const rule = { since: null, by: getVersion(), lowered: loweredIn(rows) }; // the day is the Hub's to say; this machine keeps none
  if (json) {
    const read = (r: LocalRun) => readResult({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1, reread: r.reread ?? null });
    const runs = rows.map((r) => ({
      run_id: r.runId, origin_repo: r.originRepo, status: r.endedAt ? "completed" : "running",
      verdict: read(r).word, lowered: read(r).lowered,
      size: r.size, sessions: r.totalSessions, fix_rounds: r.fixRounds, escalations: r.escalations,
      input_tokens: r.inputTokens, cache_read_tokens: r.cacheReadTokens, cache_creation_tokens: r.cacheCreationTokens, cache_read_share: cacheReadShare(r),
      cost_usd: r.costUsd, wall_s: r.wallS,
    }));
    return JSON.stringify({ source: "events.jsonl", runs_total: rows.length, ...report, context_recall: { median: cr.median, n: cr.n, last_sealed_runs: cr.runs_considered }, quote_accuracy: qa, sizing: { runs: sizing.runs, model_agrees: sizing.model_agrees, word_rule_agrees: sizing.rule_agrees }, rule, runs }, null, 2);
  }
  const lines = [`${BOLD}Loki Mode -- run outcomes${NC} (${rows.length} runs, ${report.runs_finished} finished, those in a worktree of their own included)`, ""];
  lines.push(...outcomeLines(report, "  "));
  lines.push(`  ${padRight("Context recall (median)", 24)}${padRight(cr.median === null ? nm : `${(cr.median * 100).toFixed(1)}%`, 22)}n=${cr.n} of the last ${cr.runs_considered} sealed runs`);
  lines.push(`  ${padRight("Quote accuracy", 24)}${padRight(qa.n === 0 ? nm : `${qa.within_range} of ${qa.n} in range, median error ${Math.round((qa.median_abs_pct_error ?? 0) * 100)}%`, 22)}n=${qa.n} of the last 50 sealed runs`);
  lines.push(`  ${padRight("Size read at intake", 24)}${padRight(sizing.runs === 0 ? nm : `right in ${sizing.model_agrees} of ${sizing.runs}`, 22)}the word rule would be right in ${sizing.rule_agrees} of ${sizing.runs}`);
  const apart = "by_label_version" in report ? Object.entries(report.by_label_version ?? {}).sort(([a], [b]) => Number(b) - Number(a)).slice(1) : [];
  for (const [v, o] of apart) lines.push(`  Counted apart, ${labelVersionWords(Number(v))}: ${o.runs_finished} finished, cost per VERIFIED run ${o.cost_per_verified_usd.value === null ? nm : usdText(o.cost_per_verified_usd.value)}`);
  const repos = Object.entries(report.by_repo);
  if (repos.length > 1) for (const [repo, o] of repos) lines.push("", `${BOLD}${repo}${NC}`, ...outcomeLines(o, "  "));
  if (rule.lowered > 0) lines.push("", ruleSay(rule));
  return lines.join("\n");
}

// ---- Stages: where the time and dollars of the pieces delivered in the last 30 days went ----

const dollars = (usd: number | null): string => (usd === null ? nm : `${usd.toFixed(2)} dollars`);

function renderStages(a: StagesAnswer): string {
  const lines = [a.say, ""];
  for (const r of a.rows) {
    lines.push(`  ${padRight(r.name, 46)}${padRight(r.text, 16)}${padRight(r.whose === "Loki" ? dollars(r.usd) : "", 18)}${padRight(r.share_pct === null ? "" : `${r.share_pct}%`, 6)}n=${r.n}`);
    for (const b of r.parts ?? []) {
      lines.push(`    ${padRight(b.name, 44)}${padRight(b.minutes === null ? nm : `${b.minutes} min`, 16)}${padRight(dollars(b.usd), 18)}${padRight(b.share_pct === null ? "" : `${b.share_pct}%`, 6)}sessions=${b.sessions}`);
      const tokens = tokensSay(b);
      if (tokens) lines.push(`      ${tokens}`);
    }
    if (r.note) lines.push(`    ${r.note}`);
    if (r.longest && r.do) lines.push(`    ${r.do.say}`);
  }
  lines.push("", a.money_say);
  return lines.join("\n");
}

// ---- Entry point ----

export type StatsResult = {
  exitCode: number;
  stdout: string;
  stderr?: string;
};

const STATS_HELP = [
  `${BOLD}Loki Mode -- run statistics${NC}`,
  "",
  "Usage: loki stats stages | --outcomes | --metering [options]",
  "",
  "  stages          Where the time, dollars and tokens of the work delivered in the last 30 days went, one line per part,",
  "                  from this repository's runs on this computer (no Hub needed); takes --json",
  "",
  "Options:",
  "  --json          JSON output (machine-readable)",
  "  --outcomes      Outcomes of this repo's runs, those in a worktree of their own included: cost per VERIFIED run,",
  "                  first-pass rate, sessions, fix rounds, escalations, cache-read",
  "                  share, wall time percentiles, median context recall and quote accuracy",
  "                  (how often the start-line cost quote held, last 50 sealed runs), each with its n",
  "  --since <ISO>   With --outcomes: only runs started at or after this date",
  "  --metering      Usage per organisation, team, repository or Change for one UTC period, read from",
  "                  the Control Plane (owner token): runs, dollars (empty and \"not priced\" when any run",
  "                  is unpriced), tokens, sessions, measured share, runs started unmetered. CSV, or --json.",
  "                  --by org|team|repo|change (default org), --period day|week|month (default month),",
  "                  --at <ISO> (default now), or --since <ISO> --until <ISO>",
  "  --help, -h      Show this help and exit",
  "",
  "What became of the changes Loki labelled: loki report scorecard",
].join("\n");

export function computeStats(argv: readonly string[]): StatsResult {
  let showJson = false;
  let showOutcomes = false;
  let showStages = false;
  let since: string | null = null;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return { exitCode: 0, stdout: STATS_HELP };
    }
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") showJson = true;
    else if (arg === "--outcomes") showOutcomes = true;
    else if (arg === "stages") showStages = true;
    else if (arg === "--since" || arg.startsWith("--since=")) {
      const v = arg === "--since" ? argv[++i] : arg.slice("--since=".length);
      if (v === undefined || !/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(Date.parse(v))) {
        return { exitCode: 2, stdout: "", stderr: "--since needs an ISO date or timestamp (see: loki stats --help)" };
      }
      since = new Date(v).toISOString();
    } else {
      return {
        exitCode: 2,
        stdout: "",
        stderr: `Unknown option: ${arg} (see: loki stats --help)`,
      };
    }
  }

  if (showStages) {
    if (showOutcomes || since !== null) return { exitCode: 2, stdout: "", stderr: "loki stats stages takes --json only (see: loki stats --help)" };
    const answer = localStages(process.cwd());
    return { exitCode: 0, stdout: showJson ? JSON.stringify(answer, null, 2) : renderStages(answer) };
  }

  if (!showOutcomes) return { exitCode: 2, stdout: "", stderr: "loki stats needs stages, --outcomes or --metering; the session panel is gone (use: loki report scorecard)" };
  const found = repoRuns(process.cwd(), lokiDir());
  return { exitCode: 0, stdout: renderOutcomes(localRuns(found, since), showJson, found.map((r) => r.dir)) };
}

/** B3 metering: `loki stats --metering [--by org|team|repo|change] [--period day|week|month] [--at ISO | --since ISO --until ISO] [--json]`.
 *  Reads GET /v1/cost/metering from the Control Plane (LOKI_CONTROL_URL, else a running local one; the owner token from hubHeaders) and
 *  prints its CSV (default) or JSON. The figures are the server's; nothing is computed here. Exit 0, 1 when the server cannot answer, 2 usage. */
export async function runMetering(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<StatsResult> {
  const q = new URLSearchParams(); let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, key = ({ "--by": "by", "--period": "period", "--at": "at", "--since": "since", "--until": "until" } as Record<string, string>)[a];
    if (a === "--metering") continue;
    if (a === "--json") { json = true; continue; }
    if (a === "--csv") continue;
    if (key && argv[i + 1] !== undefined) { q.set(key, argv[++i]!); continue; }
    return { exitCode: 2, stdout: "", stderr: `${key ? `${a} needs a value` : `Unknown option with --metering: ${a}`} (see: loki stats --help)` };
  }
  if (!json) q.set("format", "csv");
  let url: string | null = namedHub(env);
  if (!url) { try { url = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { url = null; } }
  if (!url) return { exitCode: 1, stdout: "", stderr: "loki stats --metering: no Control Plane is reachable (set LOKI_CONTROL_URL or run `loki control serve`)" };
  try {
    const r = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/cost/metering?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) });
    const body = await r.text();
    if (!r.ok) return { exitCode: r.status === 400 ? 2 : 1, stdout: "", stderr: `loki stats --metering: the Control Plane answered ${r.status}${connectAgain(env, url, r.status) || `: ${body.slice(0, 300)}`}` };
    return { exitCode: 0, stdout: body.replace(/\n$/, "") };
  } catch (e) { return { exitCode: 1, stdout: "", stderr: `loki stats --metering: the Control Plane did not answer (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` }; }
}

export async function runStats(argv: readonly string[]): Promise<number> {
  if (argv.includes("--metering") && !argv.some((a) => a === "--help" || a === "-h")) { const m = await runMetering(argv); if (m.stdout) console.log(m.stdout); if (m.stderr) console.error(m.stderr); return m.exitCode; } // B3: no deprecation pointer (no report session form)
  const r = computeStats(argv);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  return r.exitCode;
}
