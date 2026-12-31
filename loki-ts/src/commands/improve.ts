// loki improve: why runs fail. Argument parsing, help, the `why` view of one run, and dispatch of every other subcommand to the module that owns it.
// New file: no command owns cross-run failure cause (stats --outcomes owns numbers per run, lessons owns PR lessons). Read and advise only:
// nothing here writes to a run folder, a receipt or an event log, and nothing changes a label, a check or a verdict.
import { dirname } from "node:path";
import { plainLine } from "../engine10/output.ts";
import { LAYER_PLAIN, type EvidenceRef, type StepBlame } from "../metrics/blame.ts";
import { readRunDir, recordOf, runsHere, type ImproveRecord, type LaneMain, type SkipReason } from "../metrics/improve.ts";

export const IMPROVE_HELP = `Usage: loki improve [subcommand] [flags]

Why runs in this repository end below VERIFIED, and what to change. Loki reads the records it already keeps
(run events, receipts, lessons). It makes no model call and no network call, and it never changes a label,
a check or a verdict.

  loki improve                         the ranked causes for this repository (same as: loki improve causes)
  loki improve why <run|latest>        who is responsible for one run, step by step
  loki improve loop                    candidate changes, their counts and history
                                       (the loop starts by itself and applies nothing until a person tries a note)
  loki improve loop promote <id>       apply one lesson candidate; rollback <id> takes it back
  loki improve loop accept <id>        record that you did an advice candidate (for a lesson: same as promote)
  loki improve loop propose <file>     offer a standards pack as a prompt pack candidate; no run uses it yet
  loki improve loop replay <id>        check a model change or prompt pack against the recorded runs (no model call)
  loki improve loop keep <id>          keep a model change or prompt pack whose trial has its runs
  loki improve loop refuse <id>        refuse a proposal; it is not proposed again here
  loki improve loop off|observe|enforce  the one switch for the loop
  loki improve mark <run> <item> right|wrong [--note <text>]   mark the blame (item: blame) or a reviewer finding (its number)
  loki improve agreement               how often blame and reviewer findings were marked right, with counts
  loki improve export allow|deny       allow (from now on) or stop export for this checkout
  loki improve export --training --out <file>   write the training file from runs made after the allow

Flags: --json (the full record), --detail (rule, layer, confidence and evidence), --since <30d|12h|YYYY-MM-DD> (causes)
Settings: LOKI_IMPROVE_LOOP=off|observe|enforce (default observe), LOKI_IMPROVE_WINDOW (30 newest runs),
LOKI_RUN_KIND=eval|bench|test marks a run that is never exported. If you run evaluations or benchmarks in a
checkout where export is allowed, start them with LOKI_RUN_KIND=bench, or their runs can be exported too.
`;

const SKIP_PLAIN: Readonly<Record<SkipReason, string>> = {
  no_event_log: "it has no event log", running: "it is still running", cancelled: "it was cancelled", refused: "Loki refused to start it",
  discarded: "it was discarded", unreadable: "its event log could not be read",
};
/** One printable line with no braces (they read as a record, not a sentence). */
const say = (v: unknown, max = 300): string => plainLine(v, max).replace(/[{}]/g, (c) => (c === "{" ? "(" : ")"));
const refText = (r: EvidenceRef): string => `${r.source === "event" ? `event ${r.seq} ${r.type}` : "receipt"} ${r.field} = ${JSON.stringify(r.value)}`;

const TRUST_PLAIN = { sealed: "from the sealed record", live: "provisional: the record is not sealed yet", broken: "unknown: the record does not check out" } as const;
/** Where the run's time and rounds went. A value the record cannot give reads "unknown", never 0. */
function factLines(r: ImproveRecord): string[] {
  const f = r.facts;
  if (!f || !r.trust) return [];
  const or = <T>(v: T | null, w: (x: T) => string): string => (v === null ? "unknown" : w(v));
  const secs = (n: number): string => `${Math.round(n * 10) / 10}s`;
  return ["", `Time and rounds (${TRUST_PLAIN[r.trust]}):`,
    `  stages: ${or(f.stages_s, (x) => Object.entries(x).map(([k, n]) => `${say(k, 30)} ${secs(n)}`).join(", ") || "none")}`,
    `  unnamed time: ${or(f.unnamed_s, secs)}; before the first model call: ${or(f.before_first_call_s, secs)}`,
    `  fix rounds: ${or(f.fix_rounds, String)}; closed no hold: ${or(f.rounds_no_hold, String)}; repeats: ${or(f.repeats, String)}`,
    `  reviews thrown away: ${or(f.thrown_reviews, (t) => `${t.n}, ${or(t.usd, (u) => `$${u.toFixed(2)}`)}${t.unpriced ? ` (${t.unpriced} not priced)` : ""}`)}`,
    `  judge verdicts on holds that stayed: ${or(f.judged, (j) => j.map((x) => `${say(x.kind, 80)}: ${say(x.outcome, 30)}`).join("; ") || "none")}`];
}

/** The plain `why` text: sentences first; --detail adds the rule, layer key, confidence and each evidence reference. */
export function renderWhy(r: ImproveRecord, detail: boolean): string {
  const lines: string[] = [];
  const tampered = !!r.blame?.steps.some((s) => s.rule === "B01");
  const head = `Run ${say(r.run_id, 80)}${r.verdict ? ` ended ${say(r.verdict, 40)}` : r.finished ? " ended" : " has no final record"}${tampered ? ", but its event log was changed outside Loki, so Loki reads it as FAILED" : ""}.`;
  lines.push(head);
  if (r.status === "skipped") { lines.push(`It is not blamed: ${SKIP_PLAIN[r.skip ?? "unreadable"]}.`); return lines.join("\n") + "\n"; }
  if (r.status === "ok" || !r.blame) { lines.push("Nothing held it below VERIFIED, so there is nothing to blame.", ...factLines(r)); return lines.join("\n") + "\n"; }
  const b = r.blame, p = b.primary;
  lines.push(`Responsible: ${LAYER_PLAIN[p.layer]}.`);
  lines.push(`Why: ${say(p.plain)}`);
  const stepLine = (s: StepBlame, i: number): string[] => {
    const out = [`  ${i + 1}. ${say(s.step, 40)}: ${say(s.plain)}`];
    if (detail) {
      out.push(`     rule ${s.rule}, layer ${s.layer}, confidence ${s.confidence ?? "none"}, cause ${JSON.stringify(s.cause)}${s.subject ? `, subject ${JSON.stringify(s.subject)}` : ""}`);
      for (const ref of s.evidence) out.push(`     evidence: ${refText(ref)}`);
      if (!s.evidence.length) out.push("     evidence: none");
    }
    return out;
  };
  if (b.steps.length > 1 || detail) { lines.push("", "Step by step:"); b.steps.forEach((s, i) => lines.push(...stepLine(s, i))); }
  if (r.findings.length) {
    lines.push("", "Reviewer findings:");
    r.findings.forEach((f, i) => lines.push(`  ${i + 1}. ${say(f.text)}`));
  }
  lines.push(...factLines(r));
  lines.push("", `Is this right? Mark it: loki improve mark ${say(r.run_id, 80)} blame right|wrong${r.findings.length ? " (or a finding by its number)" : ""}`);
  if (detail) lines.push(`Record: rules version ${b.rules_v}, sealed receipt ${r.sealed ? "yes" : "no"}, run kind ${r.run_kind}.`);
  return lines.join("\n") + "\n";
}

async function runWhy(argv: readonly string[], repoDir: string, env: NodeJS.ProcessEnv): Promise<number> {
  let json = false, detail = false, run: string | null = null;
  for (const a of argv) {
    if (a === "--json") json = true;
    else if (a === "--detail") detail = true;
    else if (a.startsWith("-")) { process.stderr.write(`loki improve why: unknown flag ${say(a, 40)}\n`); return 2; }
    else if (run === null) run = a;
    else { process.stderr.write("loki improve why: one run at a time\n"); return 2; }
  }
  if (run === null) { process.stderr.write("loki improve why: name a run (or latest). Usage: loki improve why <run|latest>\n"); return 2; }
  const at = new Map(runsHere(repoDir, env).map((r) => [r.id, r.dir])); // the same list mark takes its latest from
  if (run === "latest" || run === "last") { const id = [...at.keys()].at(-1); if (!id) { process.stdout.write("No runs in this repository yet.\n"); return 0; } run = id; }
  const dir = at.get(run);
  if (!dir) { process.stderr.write(`loki improve why: no run named ${say(run, 80)} in this repository\n`); return 2; }
  const rec: ImproveRecord = recordOf(readRunDir(dirname(dir), run));
  if (rec.status !== "skipped") { const v = (await import("../metrics/improve_causes.ts")).viewRun(repoDir, dirname(dir), run); rec.trust = v.trust; rec.facts = v.facts; }
  process.stdout.write(json ? JSON.stringify({ schema: "loki.improve.why/1", record: rec }, null, 2) + "\n" : renderWhy(rec, detail));
  return 0;
}

const SUBS = new Set(["causes", "why", "loop", "mark", "agreement", "export"]);
/** `loki improve ...`: 0 on any report (no runs and unreadable inputs included), 2 on a usage error or a refused action. */
export async function runImprove(argv: readonly string[], repoDir: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const first = argv[0];
  if (first === "--help" || first === "-h" || first === "help" || (first !== undefined && SUBS.has(first) && argv.slice(1).some((a) => a === "--help" || a === "-h"))) { process.stdout.write(IMPROVE_HELP); return 0; }
  const sub = first === undefined || first.startsWith("-") ? "causes" : first, rest = first === undefined || first.startsWith("-") ? argv : argv.slice(1);
  if (!SUBS.has(sub)) { process.stderr.write(`loki improve: unknown subcommand '${say(sub, 40)}'. Run 'loki improve --help'.\n`); return 2; }
  if (sub === "why") return runWhy(rest, repoDir, env);
  const lane: LaneMain = sub === "causes" ? (await import("../metrics/improve_causes.ts")).runCauses
    : sub === "loop" ? (await import("../metrics/improve_loop.ts")).runLoop
    : sub === "mark" ? (await import("../metrics/improve_data.ts")).runMark
    : sub === "agreement" ? (await import("../metrics/improve_data.ts")).runAgreement
    : (await import("../metrics/improve_data.ts")).runExport;
  return await lane(rest);
}
