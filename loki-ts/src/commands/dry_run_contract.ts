// `loki start ... --dry-run --json`: the machine-readable form of the dry run, read by the Hub's contract preview
// (packages/control-plane/src/server/routes/contract.ts). New file: start.ts owns the text dry run (dryRunStart) and is run here unchanged with its
// output captured; no module composes the acceptance lines, the merge plan and the cost estimate the run would start with.
// Nothing here calls a model or writes to the repository. What it reads, each with the function the run itself uses:
//   acceptance: an issue's own acceptance list (fetchIssue then issueAcceptance, as intake does), a text task's list on the work road
//               (issueAcceptance, as intake does), and .loki/contract.json (readContract, as intake's snapshotContract does).
//   merges:     prBasePlan, the supervisor's decision before any spend (one bounded fetch of the target, as the run makes).
//   estimate:   estimateFor, the estimator `loki start` prints and `loki estimate` reads (history, else the benchmark prior, else none).
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ParsedStartOpts } from "./start.ts";

export interface AcceptanceLine { line: string; source: "issue" | "task" | "contract" }
export interface ContractPreview {
  ok: boolean;
  exit: number;
  reason: string | null;
  input: { kind: "issue" | "text" | "prd"; value: string };
  lines: string[];
  warnings: string[];
  acceptance: AcceptanceLine[];
  merges: { state: "yes" | "no" | "unknown"; action: string; target: string | null; line: string | null } | null;
  estimate: { usd_low: number; usd_high: number; minutes: number | null; source: string; size?: "large" } | null; // size: COST-SIZE, the issue sized large before the run (cost_preview.ts sizeForIssue)
  estimate_line: string | null;
  cannot: string[];
}

const ISSUE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,8}$/;
const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,8}$/;
const MAX_LINE = 500;
// A line read from an issue or a file is data: printed without control characters and cut, never run.
const clean = (s: string): string => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_LINE);
/** The last non-empty line of an error message (a failed child's message carries its whole command first). */
const lastLine = (m: string): string => m.split("\n").map((l) => l.trim()).filter((l) => l !== "").pop() ?? m;
const splitLines = (s: string): string[] => s.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l !== "");

export interface ContractDeps {
  dryRun?: (o: ParsedStartOpts, repoDir: string, env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void) => Promise<number>;
  fetchIssue?: (ref: string) => { title: string; body: string; labels?: string[] };
}

/** Runs the text dry run with its output captured, then, only when it passed, adds what the run would start with. Prints one JSON object on stdout. */
export async function dryRunContract(o: ParsedStartOpts, repoDir: string, env: NodeJS.ProcessEnv, out: (s: string) => void = (s) => process.stdout.write(s), deps: ContractDeps = {}): Promise<number> {
  const spec = o.prdPath || o.specPath || "";
  const kind: ContractPreview["input"]["kind"] = !o.brief && (ISSUE_REF.test(spec) || ISSUE_URL.test(spec)) ? "issue" : !o.brief && spec !== "" && existsSync(spec) && statSync(spec).isFile() ? "prd" : "text";
  let so = "", se = "";
  const dryRun = deps.dryRun ?? (await import("./start.ts")).dryRunStart;
  const exit = await dryRun(o, repoDir, env, (s) => { so += s; }, (s) => { se += s; });
  const p: ContractPreview = { ok: exit === 0, exit, reason: null, input: { kind, value: clean(spec) }, lines: splitLines(so), warnings: splitLines(se), acceptance: [], merges: null, estimate: null, estimate_line: null, cannot: [] };
  if (exit !== 0) {
    p.reason = p.warnings.length > 0 ? p.warnings[p.warnings.length - 1]! : `the dry run exited ${exit}`;
    out(`${JSON.stringify(p)}\n`);
    return exit;
  }
  const seen = new Set<string>();
  const add = (line: string, source: AcceptanceLine["source"]): void => { const l = clean(line); if (l !== "" && !seen.has(`${source}\0${l}`)) { seen.add(`${source}\0${l}`); p.acceptance.push({ line: l, source }); } };
  const { issueAcceptance } = await import("../util/intent_card.ts");
  let sizeIssue: { title: string; body: string; labels: string[] } | undefined; // COST-SIZE: the estimate below is sized by this issue, as the run's start quote is
  if (kind === "issue") {
    try {
      const i = (deps.fetchIssue ?? (await import("../engine10/fetch_issue.ts")).fetchIssue)(spec);
      sizeIssue = { title: i.title, body: i.body, labels: Array.isArray(i.labels) ? i.labels : [] };
      const task = [i.title, i.body].filter((x) => typeof x === "string" && x !== "").join("\n\n"); // the task text intake builds from issue.json
      for (const l of issueAcceptance(task)) add(l, "issue");
      if (p.acceptance.length === 0) p.cannot.push("the issue has no acceptance list (no Acceptance criteria heading and no open checkboxes); the plan step writes the lines Loki holds itself to after the run starts");
    } catch (e) {
      p.cannot.push(`could not read the issue, so its acceptance lines are not shown: ${clean(lastLine((e as Error).message ?? String(e))).slice(0, 200)}`);
    }
  } else {
    const { workRoadOn } = await import("../engine10/types.ts");
    const text = kind === "prd" ? ((): string => { try { return readFileSync(spec, "utf8"); } catch { return ""; } })() : spec;
    if (workRoadOn(env)) for (const l of issueAcceptance(text)) add(l, "task");
    if (p.acceptance.length === 0) p.cannot.push("acceptance lines for this task are written by the plan step after the run starts (a model call), so none can be shown before spending");
  }
  const { contractEnabled, readContract } = await import("../features/contract.ts");
  if (contractEnabled(env)) { const c = readContract(repoDir); for (const x of c.contract?.criteria ?? []) add(x.text, "contract"); }
  if (o.noPr !== true) {
    try {
      const { prBasePlan } = await import("../util/base_guard.ts");
      const plan = prBasePlan(repoDir, { baseCurrent: env["LOKI_BASE_CURRENT"] === "1", env });
      p.merges = { state: plan.action === "refuse" ? "no" : plan.target === null ? "unknown" : "yes", action: plan.action, target: plan.target, line: plan.line === null ? null : clean(plan.line) };
      if (plan.action === "refuse" && plan.line) p.cannot.push(clean(plan.line));
    } catch (e) { p.merges = { state: "unknown", action: "unknown", target: null, line: clean(`the merge plan could not be read: ${(e as Error).message ?? String(e)}`).slice(0, 200) }; }
  }
  const { estimateFor, issueEstimate, previewOn, startText } = await import("../runner/router/cost_preview.ts");
  if (previewOn(env)) {
    const { resolveRunProvider } = await import("../runner/state.ts"), { resolveModel } = await import("../engine10/session.ts");
    const provider = resolveRunProvider(o.provider, env, repoDir).provider;
    const r = issueEstimate(estimateFor(repoDir, undefined, { model: resolveModel(provider), env }), repoDir, sizeIssue), large = r.sized ? { size: "large" as const } : {}, tag = r.sized ? `_${r.sized.size}` : "";
    p.estimate_line = startText(r);
    const mins = (s: number | null | undefined): number | null => (typeof s === "number" && s > 0 ? Math.max(1, Math.round(s / 60)) : null);
    const unsizedTime = r.sized?.basis === "factor"; // a multiplied quote states no minutes (the factor is measured on dollars only)
    if (r.ok) p.estimate = { usd_low: r.est.usd[0], usd_high: r.est.usd[1], minutes: unsizedTime ? null : mins(r.est.wall_mid_s), source: `history${tag}`, ...large };
    else if (r.thin) p.estimate = { usd_low: r.thin.usd[0], usd_high: r.thin.usd[1], minutes: unsizedTime || !r.thin.wall_s ? null : mins((r.thin.wall_s[0] + r.thin.wall_s[1]) / 2), source: `history_thin${tag}`, ...large };
    else if (r.prior) p.estimate = { usd_low: r.prior.usd[0], usd_high: r.prior.usd[1], minutes: unsizedTime ? null : mins(r.prior.wall_mid_s), source: `rough_prior${tag}`, ...large };
  }
  { const { resolveRunProvider } = await import("../runner/state.ts"), provider = resolveRunProvider(o.provider, env, repoDir).provider; if (provider !== "claude") p.cannot.push(`provider ${provider} has no Claude Code Task-tool subagents (providers/${provider}.sh)`); } // mirrors the route's capability_differences (autonomy/route.sh)
  out(`${JSON.stringify(p)}\n`);
  return 0;
}
