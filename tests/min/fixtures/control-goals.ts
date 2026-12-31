import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Hub's page of one goal (#goal/<id>), the goal rows in the work lists and the long goal checkbox in New work. Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: control-ui.ts owns the shell and the run views, control-programs-routes.ts the routes; no fixture owns this page.
// G1 to G8 draw GoalsView (one goal) and GoalRows (its row in a list) from fixed data. G17 reads a real record through the real `loki status` and the real route, and holds the fixed data to what they send.
// G9 to G16 run the whole built UI in a real browser against a stand-in server on a free loopback port: no model, no Hub process. The browser is the installed
// Chrome, else Playwright's own. With neither, they print SKIP here and FAIL in CI.
// Planted defects (run 2026-12-19, each restored after; the legs that went red):
//   P1 Goals.tsx lists a held part under Done: G1. P2 the rows keep the order they were read in: G2. P3 a dropped line counts as proven: G3. P4 a proof the
//   Hub found changed still reads as proof: G3. P5 a part without a run gets a chip: G4. P6 an unpriced goal costs $0.00: G5. P7 the line that says long goals
//   are new ignores the registry: G6. P8 a failed read says there is no goal: G7. P9 the parts done as a percent: G1, G8. P10 a goal somebody stopped still
//   asks for an answer: G2, G8. P11 StartBox.tsx does not send the checkbox: G9. P12 the text box has no label: G10. P13 the focus does not follow an opened
//   goal on a phone: G11. P14 an answer does not name its run: G12.
// After the review (same way, run 2026-12-19; P1, P3, P4, P10, P11 and P14 were run again):
//   P15 Continue drops the new limit: G14, G15. P16 a goal held at its limit goes on without a word about it: G15. P17 a part shows the record's own note: G1.
//   P18 an answered question keeps its buttons: G13. P19 the question on screen is not held there: G13. P20 a stop is over at once: G1, G14. P21 the focus is
//   lost after a stop: G14. P22 a goal just started is not looked for: G16. P23 no Refresh on the empty page: G7. P24 the route sends no lines: G17. P25
//   `loki status` does not name a stopped goal: G17.
// Goals as rows (lane 8, 12.0.0; each turned its leg red and was restored): programs.ts goalBucket lists a stopped goal under Running (G2); a goal has no row in All (G2);
//   the goal page has no way back to the list it came from (G7); Escape on a goal page stays there (G11).
// Usage: bun control-goals.ts <repo root>   (LOKI_GOALS_SHOTS=<dir> also writes screenshots, desktop and 375 px, light and dark)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2]!, CP = join(ROOT, "packages/control-plane"), UI = join(CP, "ui");
// LOKI_LEG runs only the legs whose name matches it (a regular expression), to work on one; unset, every leg runs.
const ONLY = new RegExp(process.env.LOKI_LEG ?? "");
const leg = async (name: string, f: () => unknown): Promise<void> => { if (!ONLY.test(name)) return; try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${String((e as Error).message ?? e).split("\n").slice(0, 4).join(" ").slice(0, 600)}`); } };
const ok = (c: unknown, why: string): void => { if (!c) throw new Error(why); };
const eq = (a: unknown, b: unknown, why: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${why}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const has = (t: string, w: string): void => ok(t.includes(w), `missing "${w}" in: ${t.slice(0, 500)}`), hasNot = (t: string, w: string): void => ok(!t.includes(w), `"${w}" must not be in: ${t.slice(0, 500)}`);

const gp = await import(join(UI, "src/components/Goals.tsx"));
const { evidenceOf, REGISTRY } = await import(join(ROOT, "loki-ts/src/cli/registry.ts"));
const { renderToStaticMarkup } = await import(join(UI, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(UI, "node_modules/react/index.js"));

// ---- fixed data: the program object of `loki status --json` with what the Hub's route adds ----
type O = Record<string, unknown>;
const NOW = Date.parse("2026-12-19T12:00:00Z"), at = (min: number): string => new Date(NOW - min * 60_000).toISOString();
const run = (id: string, label: string | null): O => ({ source_id: "0123456789abcdef", run_id: id, label, cost_usd: 1.25 });
const part = (id: string, title: string, state: string, o: O = {}): O => ({ id, wave: 1, title, state, run_id: null, receipt: null, note: null, label: null, run: null, ...o });
/** The notes below are the driver's own words (loki-ts/src/plan/driver.ts history, plan/record.ts recoverProgram): written for a terminal, never shown as they are. */
const LANDED = "landed on loki/program-a1a1a1a1 at 3f2a1b9c0d1e (checks green on the merged tree)", NOT_LANDED = "VERIFIED on its own base but not landed: merge conflict in src/team.ts; a fix part rebuilds it next round", GONE = `its commit ${"3f2a1b9c".repeat(5)} is not in refs/heads/loki/program-a1a1a1a1`;
const done = (id: string, title: string, o: O = {}): O => part(id, title, "done", { note: LANDED, run_id: `e10-${id}`, receipt: `.loki/runs/e10-${id}/receipt.json`, label: "VERIFIED", run: run(`e10-${id}`, "VERIFIED"), ...o });
const line = (id: string, text: string, state: string, by: string | null = null, reason: string | null = null): O => ({ id, text, state, proven_by: by ? { part: by, receipt: `.loki/runs/e10-${by}/receipt.json` } : null, reason });
const promised = (lines: O[]): O => ({ proven: lines.filter((l) => l["state"] === "proven").length, total: lines.length, open: lines.filter((l) => l["state"] === "open").length, dropped: lines.filter((l) => l["state"] === "dropped").map(({ id, text, reason }) => ({ id, text, reason })), lines });
const PARTS = [done("p1", "Store each team's own settings"), done("p2", "Let an owner invite people by email"), part("p3", "Show who joined and when", "running", { run_id: "e10-p3", run: run("e10-p3", "RUNNING") }),
  part("p4", "Let an owner remove a person", "held", { run_id: "e10-p4", receipt: ".loki/runs/e10-p4/receipt.json", label: "NOT_PROVEN", run: run("e10-p4", "NOT_PROVEN") }), part("p5", "Write the help page", "held", { note: "waits on p3, p4, which did not land" }),
  part("p6", "Send a note when an invite is used", "not started"), part("p7", "Keep a record of every change", "lost", { run_id: "e10-p7", label: "VERIFIED", note: GONE }), part("p8", "Show a notice to new people", "held", { run_id: "e10-p8", receipt: ".loki/runs/e10-p8/receipt.json", label: "VERIFIED", run: run("e10-p8", "VERIFIED"), note: NOT_LANDED }), part("p3", "An earlier try", "superseded", { run_id: "e10-p3a", label: "FAILED" })];
const LINES = [line("a1", "Each team sees only its own settings", "proven", "p1"), line("a2", "An owner can invite a person by email", "proven", "p2"), line("a3", "The team page shows who joined and when", "open"), line("a4", "An owner can remove a person", "open"), line("a5", "An invite can be used once", "proven", "p2"), line("a6", "Invites work over text message", "dropped", null, "this project has no text message service")];
const RESUME_REVISION = "4".repeat(64);
const goal = (id: string, o: O = {}): O => ({ resume_revision: RESUME_REVISION, program_id: id.padEnd(16, "0"), change_id: `program-${id.padEnd(16, "0")}`, goal: "Let teams share one account. Owners invite people, see who joined, and can remove them.", repo: "web", record: `.loki/milestones/${id.padEnd(16, "0")}.json`, wave: 2, state: "running", waiting_for: null,
  counts: {}, parts: PARTS, acceptance: promised(LINES), questions: [], answers: 1, wanted: o["state"] === "stopped" ? "stopped" : "running", stop_reason: null, usd_so_far: 4.2, cost_measured: 3, cost_runs: 5, elapsed_s: 8040, opened_by: { host: "studio", pid: 4242, this_host: true, alive: o["state"] !== "stopped" }, next: "Nothing to do. To steer it: loki answer --text \"<your direction>\" (the next round's planner reads it).", pull_request: null, ...o });
const ASK = { part: "p4", run_id: "e10-p4", question: "Should a removed person keep the files they made?", answer_with: 'loki answer e10-p4 --text "<your answer>"' };
const ASK2 = { part: "p5", run_id: "e10-p5", question: "Which languages should the help page have?", answer_with: 'loki answer e10-p5 --text "<your answer>"' };
const ALL_PROVEN = promised(LINES.slice(0, 5).map((l) => line(l["id"] as string, l["text"] as string, "proven", "p1"))), doneParts = [PARTS[0]!, PARTS[1]!];
const G = {
  working: goal("a1"), asking: goal("b2", { repo: "api", goal: "Move the billing code to the new provider", state: "running", questions: [ASK] }), askStopped: goal("b3", { state: "stopped", wanted: "running", questions: [ASK, ASK2], opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }),
  limit: goal("c3", { state: "waiting", waiting_for: { reason: "usage_limit", resets_at: at(-90) } }), login: goal("c4", { state: "waiting", waiting_for: { reason: "login", resets_at: null } }),
  stopped: goal("d4", { repo: "shop", goal: "Make checkout work without an account", state: "stopped", stop_reason: "3 rounds in a row closed no goal line that was open before the round", opened_by: { host: "studio", pid: 1, this_host: true, alive: false }, next: "Run loki start here: it continues the program." }),
  capped: goal("d6", { repo: "pay", goal: "Let people pay by invoice", state: "stopped", wanted: "held", stop_reason: "the user's cap was reached", opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }),
  stopping: goal("d7", { wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" }), changed: goal("f8", { goal: "Put the old handbook online", state: "finished", parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") }), PARTS[1]!], acceptance: ALL_PROVEN }),
  died: goal("d5", { state: "stopped", wanted: "running", opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }), unknown: goal("e5", { state: "unknown", opened_by: { host: "other-mac", pid: 9, this_host: false, alive: null } }),
  finished: goal("f6", { repo: "docs", goal: "Put the handbook online", state: "finished", parts: doneParts, acceptance: ALL_PROVEN, pull_request: { url: "https://github.com/acme/docs/pull/31", draft: true } }),
  short: goal("f7", { state: "finished", acceptance: promised(LINES) }), planning: goal("a9", { wave: 0, parts: [], acceptance: promised([]), usd_so_far: null, cost_measured: 0, cost_runs: 0, elapsed_s: null, answers: 0 }),
};
const answer = (programs: O[], skipped: O[] = []): O => ({ read_at: at(0), programs, skipped });
const read = (data: unknown, o: O = {}): O => ({ data, error: null, status: data ? 200 : 0, loading: false, at: NOW, ...o });
const idOf0 = (g: O): string => g["program_id"] as string;
const draw = (p: O): string => renderToStaticMarkup(createElement(gp.GoalsView, { now: NOW, codeOnly: false, back: { href: "#needs", label: "Needs you" }, ...p }));
const wl = await import(join(UI, "src/components/WorkList.tsx"));
// The lists are the server's own answer (routes/work.ts listWork over a store with no runs), with each goal's list by the server's rule, so no leg here repeats either.
const { listWork } = await import(join(CP, "src/server/routes/work.ts")), { goalBucket } = await import(join(CP, "src/server/routes/programs.ts")), noRuns = (await import(join(CP, "src/db/migrate.ts"))).openDb(":memory:").db;
const placed = (g: O): O => ({ origin: null, ...g, bucket: goalBucket(g) });
const listed = (goals: O[], q: O = {}): O => listWork(noRuns, { ...q, goals: goals.map(placed) } as never) as O;
// The lists' own rules for goals (WorkList.tsx goalsOn, goalSummary), under the words of each tab's state.
const TABS: Record<string, string> = { needs: "waiting", running: "running", delivered: "merged", history: "closed", all: "all" };
const onTab = (goals: O[], list: string, q = "", repo?: string): O[] => wl.goalsOn(goals.map(placed), TABS[list], q, repo) as O[];
const rowOf = (g: O): { title: string; facts: string; state: string; href: string } => wl.goalSummary(placed(g));
const record = (g: O, codeOnly = false): string => renderToStaticMarkup(createElement(gp.GoalRecord, { g, codeOnly }));
const words = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const idsOf = (goals: O[]): string[] => goals.map((g) => (g["program_id"] as string).replace(/0+$/, ""));
const one = (g: O, o: O = {}): string => draw({ list: read(answer([g])), id: g["program_id"], one: read(g), ...o });
const writerFixture = (() => {
  const program = "a".repeat(16), repo = "acme/payments", request = "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf", operator = "ada";
  const item_id = "q-b69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf", request_ref = "req-" + request;
  const members = [
    { alias: ".", host: "github.com", repo, base_ref: "refs/heads/main", base_sha: "b".repeat(40), start_sha: "b".repeat(40) },
    { alias: "orders", host: "github.com", repo: "acme/orders", base_ref: "refs/heads/main", base_sha: "c".repeat(40), start_sha: "c".repeat(40) },
  ];
  const workspace_sha256 = createHash("sha256").update(JSON.stringify(["loki.goal.writers/1",
    members.map(m => [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])])).digest("hex");
  const heads = ["d".repeat(40), "e".repeat(40)];
  const heads_sha256 = createHash("sha256").update(JSON.stringify(["loki.goal.writer-heads/1",
    members.map((m, i) => [m.alias, m.repo, heads[i]])])).digest("hex");
  const assignment_sha256 = "2".repeat(64), composite_sha256 = "3".repeat(64), expectation_sha256 = "4".repeat(64);
  const result_sha256 = "5".repeat(64), review_sha256 = "6".repeat(64);
  const commits = members.map((m, i) => ({ id: m.repo, base: m.base_sha, head: heads[i]! }));
  const assignment = { owner: operator, request_ref, expectation_sha256, assignment_sha256, workspace_sha256 };
  const progress = { phase: "settled", lease_epoch: 1, worker_claim_sha256: "7".repeat(64), result_sha256, review_sha256,
    heads_sha256, updated_at: at(1) };
  const work = { state: "done", repo, item_id, operator, request_ref, assignment_sha256, workspace_sha256, program_id: program, progress };
  const workspaceChecks = { checked: true, name: "orders", held: null, composite_sha256, expectation_sha256, members: commits, observations: [] };
  const goal = { ...G.finished, goal: "Restore the order writers.", goal_sha256: program + "a".repeat(48), program_id: program, repo, fresh: true,
    assignment_work: work, hub_request: { owner: "owner", request_ref: request, assignment }, workspace_checks: workspaceChecks };
  const scope = { program, repo, item_id, result_sha256, assignment_sha256, workspace_sha256, heads_sha256, composite_sha256, members: commits };
  const target = "orders", environment = "preview" as const;
  const protected_members = members.map((m, i) => ({ ...m, head: heads[i]!, tree: String(1 + i).repeat(40),
    archive_sha256: String(3 + i).repeat(64) }));
  const approval = { target, environment, review_sha256, assignment_sha256, workspace_sha256, heads_sha256, composite_sha256,
    protected_sha256: "a".repeat(64) };
  const ready = { program, target, targets: [target], environment, rehearsal: true as const, ready: true, held: null, protected_members,
    steps: commits.map(({ id, head }) => ({ service: id, commit: head })), approval };
  const receipt = { ...approval, rehearsed: true as const, program, move_id: "ship-20261219T100000Z-a2b3c4" };
  const terminal = { ...ready, ready: false, approval: undefined, receipt, writer_evidence: { item_id, result_sha256, repo } };
  const recovery = { item_id, repo, request_ref, operator, updated_at: at(1), assignment_sha256, program_id: program, phase: "reconcile" as const,
    settlement: { review_sha256, integrated_head: heads[0]!, composite_sha256, plan_revision: "8".repeat(64),
      worker: "first", lease_epoch: 1 as const, workspace: { workspace_sha256, members }, heads_sha256, result_sha256 } };
  const reconcile = { ...terminal, receipt: undefined, review_only: { ...approval, confirm_move: receipt.move_id } };
  return { goal, scope, work, progress, workspaceChecks, ready, terminal, reconcile, recovery };
})();

function singleRehearsalFixture(now: number) {
  const { goal, ready, scope, work } = writerFixture, { agreement, pending } = writerObservation(now);
  const { workspace_sha256: _workspace, ...assignment } = goal.hub_request.assignment;
  const { workspace_sha256: _workSpace, ...assigned } = work;
  const { heads_sha256: _heads, review_sha256: _review, ...progress } = work.progress;
  const { workspace_sha256: _scopeSpace, heads_sha256: _scopeHeads, ...basis } = scope;
  const { workspace_sha256: _approvalSpace, heads_sha256: _approvalHeads, ...writerApproval } = ready.approval;
  const member = ready.protected_members[0]!, single = { scope_kind: "single_repository" as const, single_sha256: "8".repeat(64) };
  const approval = { ...writerApproval, ...single };
  const workSingle = { ...assigned, ...single, composite_sha256: approval.composite_sha256, program_head: member.head, base_sha: member.base_sha, agreement,
    progress: { ...progress, phase: "committed" as const, start_watch: "rq-20261219100100-a2b3c4d5", resume_watch: "rq-20261219100200-a2b3c4d5",
      plan_revision: "7".repeat(64), hub_plan_sha256: "9".repeat(64), terminal: { assignment_sha256: approval.assignment_sha256,
        outcome_id: agreement.id, output_sha256: work.progress.result_sha256, receipt_target: "3".repeat(64), receipt_digest: "4".repeat(64) } } };
  const singleGoal = { ...goal, assignment_work: workSingle, workspace_checks: undefined,
    hub_request: { ...goal.hub_request, assignment } };
  const writer_evidence = { ...pending.writer_evidence, ...single };
  const preview = { ...ready, ...single, approval, protected_members: [member], steps: ready.steps.slice(0, 1), writer_evidence };
  const receipt = { ...approval, environment: pending.environment, move_id: pending.receipt.move_id, program: pending.program, rehearsed: true as const };
  const staged = { ...pending, ...single, receipt, protected_members: [member], steps: preview.steps, writer_evidence };
  return { goal: singleGoal, scope: { ...basis, ...single, members: scope.members.slice(0, 1), agreement }, preview, staged, agreement };
}

function pairedRehearsalFixture(now: number, observed = false) {
  const s = singleRehearsalFixture(now);
  const { observer: _observer, ...unmeasured } = s.agreement;
  const agreement = observed ? s.agreement : unmeasured;
  const members = writerFixture.recovery.settlement.workspace.members, peer = members[1]!;
  const receiver_sha256 = createHash("sha256").update(JSON.stringify([
    "loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha])).digest("hex");
  const receiver = { members: [members[0]!, peer] as [typeof peer, typeof peer], receiver_sha256 };
  const pin = { scope_kind: "paired_receiver" as const, receiver_sha256 };
  const work = { ...s.goal.assignment_work, ...pin, receiver, agreement };
  const goal = { ...s.goal, assignment_work: work,
    hub_request: { ...s.goal.hub_request, assignment: { ...s.goal.hub_request.assignment, receiver_sha256 } },
    workspace_checks: { ...writerFixture.workspaceChecks, members: [s.scope.members[0]!, { id: peer.repo, base: peer.base_sha, head: peer.start_sha }] } };
  const { terminal: _terminal, ...progress } = work.progress;
  const settled = { ...goal, assignment_work: { ...work, progress: { ...progress, phase: "settled", review_sha256: "6".repeat(64) } } };
  const scope = { ...s.scope, ...pin, receiver, agreement };
  const writer_evidence = { ...s.preview.writer_evidence, ...pin };
  const preview = { ...s.preview, ...pin, receiver, approval: { ...s.preview.approval, ...pin }, writer_evidence };
  const { observation, ...stage } = s.staged;
  const staged = { ...stage, ...pin, receiver, receipt: { ...stage.receipt, ...pin }, writer_evidence };
  const { approval: _approval, writer_evidence: _output, protected_members: _archives, ...plan } = preview;
  const held = { ...plan, ready: false, held: "Confirm the pinned receiver installation in this environment and any earlier stage. The Hub can change only the primary." };
  return { goal, settled, scope, preview, held, staged, observation };
}

function requesterHistoryFixture(now: number) {
  const { recovery } = writerFixture, agreement_sha256 = "8".repeat(64);
  const time = (offset: number) => new Date(now + offset).toISOString();
  return { item_id: recovery.item_id, request_ref: recovery.request_ref, repo: recovery.repo,
    repo_key: "github.enterprise.test:8443/" + recovery.repo, project: "checkout",
    title: "Verify refund behavior", created_at: time(-500_000), updated_at: time(-400_000), observer_configured: true,
    phase: "committed" as const, agreement_sha256,
    agreement: { metric: "refund_errors", baseline: 2, direction: "decrease" as const, target: 0, window_seconds: 60 },
    outcome_history: { scope: "rehearsal" as const, environment: "staging" as const, state: "met" as const, generation: 2,
      value: 0, samples: 21, observed_at: time(-2_000), expires_at: time(-1_000), prior_misses: 1, agreement_sha256, evidence_sha256: "d".repeat(64) },
    rehearsal_evidence: { agreement_sha256, evidence_sha256: "d".repeat(64), installation_sha256: "a".repeat(64),
      release_sha256: "b".repeat(64), deployed_at: time(-200_000), incident: { state: "target_restored" as const,
        miss_sha256: "c".repeat(64), missed_at: time(-100_000), repair_sha256: "e".repeat(64), reported_at: time(-80_000),
        restored_sha256: "d".repeat(64), restored_at: time(-1_900) } } };
}

// These are public Hub projections. The UI checks shape and readback. The
// live writer fixture in control-queue exercises the observer signature.
function writerObservation(now: number, catalog = false) {
  const { goal, terminal, work } = writerFixture;
  const when = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const record = (seconds: number, suffix: string) => "ship-" + when(seconds).replace(/[-:]/g, "").slice(0, 15) + "Z-" + suffix;
  const environment = "staging" as const, target = terminal.target;
  const receipt = { ...terminal.receipt, environment, move_id: record(-240, "111111"), review_sha256: "1".repeat(64) };
  const observer = { observer_sha256: "9".repeat(64), target, environment, min_samples: 2, max_age_s: 600 };
  const agreement = { id: goal.hub_request.assignment.expectation_sha256, goal_sha256: goal.goal_sha256, owner: work.operator,
    request_ref: work.request_ref, metric: catalog ? "rehearsal_manifest_available" : "order_errors",
    baseline: catalog ? 0 : 1, direction: catalog ? "increase" as const : "decrease" as const, target: catalog ? 1 : 0, window_seconds: 60,
    observer, observation: "pending" as const };
  const assigned = { ...goal, hub_consent: "approved", assignment_work: { ...work, agreement } };
  const boundary = { boundary_sha256: "b".repeat(64), installation_sha256: "c".repeat(64), release_sha256: receipt.protected_sha256,
    expectation_sha256: agreement.id, goal_sha256: agreement.goal_sha256 };
  const deployed_at = when(-240);
  const observation = { ...boundary, deployed_at, observer_sha256: observer.observer_sha256, next_generation: 1, observation: "pending" as const };
  const pending = { ...terminal, environment, receipt, observation };
  const window = (generation: number, value: number, end: number) => {
    const report = { schema: "loki.outcome-window/1" as const, boundary_sha256: boundary.boundary_sha256, generation,
      started_at: when(end - 60), ended_at: when(end), observed_at: when(end + 1), samples: 3, value, complete: true as const,
      signature: "ab".repeat(64) };
    const { signature: _signature, complete: _complete, schema: _schema, ...fields } = report;
    const sha256 = createHash("sha256").update(JSON.stringify([report.schema, report.boundary_sha256, generation,
      report.started_at, report.ended_at, report.observed_at, report.samples, value, true])).digest("hex");
    const measurement = { ...fields, ...boundary, target, environment, move: receipt.move_id, scope: "rehearsal" as const,
      composite_sha256: receipt.composite_sha256, sha256, record: record(end + 2, generation === 1 ? "222222" : "444444"),
      timing: { deployed_at, admitted_at: when(end + 2) }, expires_at: when(end + observer.max_age_s), prior_misses: generation - 1 };
    return { report, measurement };
  };
  const first = window(1, catalog ? 0 : 1, -120), second = window(2, catalog ? 1 : 0, -10);
  const point = (m: typeof first.measurement) => ({ record: m.record, sha256: m.sha256, admitted_at: m.timing.admitted_at, generation: m.generation });
  const incident = { state: "open", miss: first.measurement.record, miss_sha256: first.measurement.sha256,
    opened_at: first.measurement.timing.admitted_at, origin: point(first.measurement) };
  const repair = { reference: "fix-42", by: "owner", reported_at: when(-100), record: record(-100, "333333") };
  const request_history = { state: "confirmed" as const };
  const missed = { ...pending, observation: { ...observation, request_history, observation: "missed", next_generation: 2, measurement: { ...first.measurement, incident } } };
  const waiting = { ...missed, observation: { ...missed.observation, measurement: { ...first.measurement,
    incident: { ...incident, state: "awaiting_observation", repair } } } };
  const restored = { ...point(second.measurement), started_at: second.measurement.started_at };
  const recovered = { ...pending, observation: { ...observation, request_history, next_generation: 3, observation: "met",
    measurement: { ...second.measurement, incident: { ...incident, state: "target_restored", repair, restored_by: restored.record, restored },
      timing: { ...second.measurement.timing, first_met_at: restored.admitted_at, first_restored_at: restored.admitted_at } } } };
  return { assigned, agreement, pending, missed, waiting, recovered, first: first.report, second: second.report };
}
/** A section of the page, by its name. */
const block = (html: string, title: string): string => { const i = html.indexOf(`<section class="lk-sect" aria-label="${title}"`); ok(i >= 0, `no section "${title}"`); return html.slice(i, html.indexOf("</section>", i)); };
const li = (html: string, text: string): string => { const m = [...html.matchAll(/<li[\s>][\s\S]*?<\/li>|<tr data-row[\s\S]*?<\/tr>/g)].find((x) => x[0].includes(text.replace(/'/g, "&#x27;"))); ok(m, `no row "${text}"`); return m![0]; };

await leg("workspace: a failed refresh hides the old commit and leaves the goal's own status alone", () => {
  const head = "a".repeat(40), g = { ...G.finished, workspace_checks: { checked: true, name: "shop", held: null, members: [{ id: "acme/docs", base: "b".repeat(40), head }], observations: [] } };
  const fresh = one(g), stale = one(g, { one: read(g, { error: "Not available", status: 503 }) });
  has(fresh, head); has(fresh, "No workspace test was recorded.");
  hasNot(stale, head); has(stale, "The workspace checks could not be refreshed."); hasNot(stale, "Review the pull request when you are ready.");
  hasNot(one(G.finished), "Workspace checks");
});

await leg("customer outcome uses exact goal identity and only renders a current scoped measurement as met", async () => {
  const { goalOutcomeView } = await import(join(CP, "src/server/routes/programs.ts"));
  const { outcomeId, programKey } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const goal_sha256 = programKey(String(G.finished.goal)), program_id = goal_sha256.slice(0, 16);
  const expectation = { goal_sha256, request_ref: "checkout-7", owner: "payments", metric: "order_errors",
    baseline: 1, direction: "decrease" as const, target: 0, window_seconds: 60,
    observer: { public_key: "8".repeat(64), max_age_s: 120, min_samples: 2, target: "checkout", environment: "staging" as const } };
  const id = outcomeId(expectation);
  const measurement = { goal_sha256, expectation_sha256: id, composite_sha256: "a".repeat(64),
    release_sha256: "b".repeat(64), installation_sha256: "c".repeat(64), boundary_sha256: "d".repeat(64),
    scope: "deployment", move: "ship-20261219T115700Z-123456", record: "ship-20261219T115910Z-abcdef",
    target: "checkout", environment: "staging", value: 0, samples: 2, generation: 2, sha256: "e".repeat(64),
    started_at: at(2), ended_at: at(1), observed_at: at(1), expires_at: at(-1), prior_misses: 1,
    signature: "never-export", observer_report: { file: "/private-window" } };
  const miss = { miss: "ship-20261219T115610Z-000001", miss_sha256: "9".repeat(64), opened_at: at(4) };
  const repair = { record: "ship-20261219T115710Z-000002", reference: "ticket-42", reported_at: at(3) };
  const raw = { ...expectation, id, observation: "met", measurement: { ...measurement,
    incident: { ...miss, state: "target_restored", repair, restored_by: measurement.record } } };
  const outcome = goalOutcomeView(raw, goal_sha256, NOW);
  ok(outcome, "canonical outcome projected");
  for (const secret of [expectation.observer.public_key, "never-export", "/private-window"]) hasNot(JSON.stringify(outcome), secret);
  eq(goalOutcomeView(raw, "1".repeat(64)), null, "different goal cannot reuse outcome");
  eq(goalOutcomeView({ ...raw, measurement: { ...measurement, expectation_sha256: "2".repeat(64) } }, goal_sha256, NOW)?.observation,
    "unavailable", "different expectation cannot carry a measurement");
  eq(goalOutcomeView(raw, goal_sha256, NOW - 120_000)?.observation, "unavailable", "future report refused");
  eq(goalOutcomeView(raw, goal_sha256, NOW + 60_000)?.observation, "stale", "expiry boundary is exclusive");
  const g = { ...G.finished, goal_sha256, program_id, ledger: { outcome, lines: [], shown: 0, open: 0, dropped: 0, asks: { total: 0, open: [] }, days: null } };
  const confirmed = one(g);
  has(confirmed, "Target met in this window"); has(confirmed, "1 earlier observation window missed the target");
  for (const state of [read({ ...g, fresh: false }), read(g, { loading: true }), read(g, { error: "Forbidden", status: 403 })])
    hasNot(one(g, { one: state }), "Target met in this window");
  eq(goalOutcomeView({ ...raw, measurement }, goal_sha256, NOW)?.observation, "unavailable", "missing incident cannot prove recovery");
  const withIncident = (incident: O, options: O = {}) => goalOutcomeView({ ...raw,
    measurement: { ...measurement, ...options, incident } }, goal_sha256, NOW);
  const repaired = withIncident({ ...miss, state: "target_restored", repair: { ...repair, private_note: "never-export-repair" },
    restored_by: measurement.record });
  const incidentGoal = (outcome: O | null) => ({ ...g, ledger: { ...g.ledger, outcome } });
  has(one(incidentGoal(repaired)), "A fresh independent window met the target after the incident.");
  hasNot(JSON.stringify(repaired), "never-export-repair");
  hasNot(one(incidentGoal(repaired), { one: read({ ...incidentGoal(repaired), fresh: false }) }), "A fresh independent window met the target after the incident.");
  const early = withIncident({ ...miss, state: "target_restored", repair: { ...repair, reported_at: at(1) }, restored_by: measurement.record });
  eq(early?.observation, "unavailable", "a window started before the reported repair cannot restore the target");
  const unconfirmed = withIncident({ ...miss, state: "awaiting_observation", repair });
  eq(unconfirmed?.observation, "unavailable", "a passing value cannot use an unresolved incident");
  const waiting = goalOutcomeView({ ...raw, observation: "missed", measurement: { ...measurement, value: 1,
    incident: { miss: measurement.record, miss_sha256: measurement.sha256, opened_at: at(1),
      state: "awaiting_observation", repair: { ...repair, reported_at: at(0) } } } }, goal_sha256, NOW);
  hasNot(one(incidentGoal(waiting)), "Target met in this window");
  has(one(incidentGoal(waiting)), "Operator repair reference recorded. Awaiting a qualifying independent window.");
  const priorRestored = { record: "ship-20261219T115540Z-000005", sha256: "7".repeat(64),
    generation: 2, started_at: at(6), admitted_at: at(5) };
  const recoveryMiss = { ...miss, opened_at: at(8) }, recoveryRepair = { ...repair, reported_at: at(7), by: "Dana" };
  const timing = { deployed_at: at(10), goal_opened_at: at(20), admitted_at: at(1), first_met_at: at(5), first_restored_at: at(5), secret: "drop-timing" };
  const recoveredIncident = { ...recoveryMiss, state: "target_restored", repair: recoveryRepair, restored: priorRestored, restored_by: priorRestored.record };
  const retained = withIncident(recoveredIncident, { timing, generation: 3 });
  const retainedMeasure = (retained?.measurement ?? {}) as O;
  eq([(retainedMeasure.incident as O)?.restored_by, (retainedMeasure.timing as O)?.first_restored_at], [priorRestored.record, at(5)],
    "later fresh observation retains the first qualifying recovery and exact timing");
  hasNot(JSON.stringify(retained), "drop-timing");
  eq(withIncident({ ...recoveredIncident, restored_by: measurement.record }, { timing, generation: 3 })?.observation,
    "unavailable", "mismatched earlier recovery receipt is refused");
  eq(withIncident(recoveredIncident, { timing: { ...timing, admitted_at: at(-1) }, generation: 3 })?.observation,
    "unavailable", "future admission cannot establish a current outcome");
  const replacement = { scope: "rehearsal", goal_sha256, expectation_sha256: id, move: measurement.move,
    composite_sha256: measurement.composite_sha256, release_sha256: measurement.release_sha256,
    installation_sha256: measurement.installation_sha256, boundary_sha256: measurement.boundary_sha256,
    target: "checkout", environment: "staging", deployed_at: at(3), state: "awaiting_reference",
    source: { move: "ship-20261219T115500Z-000042", boundary_sha256: "4".repeat(64), installation_sha256: "5".repeat(64),
      composite_sha256: "6".repeat(64), release_sha256: "7".repeat(64), ...miss } };
  const pending = (supplied: O, observation = "pending") =>
    goalOutcomeView({ ...expectation, id, observation, replacement: supplied }, goal_sha256, NOW);
  eq(((pending(replacement)?.replacement ?? {}) as O).move, replacement.move, "pending replacement is shown without inventing a measurement");
  for (const override of [{ scope: "deployment" }, { expectation_sha256: "1".repeat(64) }, { environment: "preview" },
    { deployed_at: at(-1) }, { release_sha256: replacement.source.release_sha256 },
    { composite_sha256: replacement.source.composite_sha256 }, { target: "other" }])
    eq(pending({ ...replacement, ...override })?.replacement, undefined, "incorrect replacement cannot provide a recovery action");
  eq(pending(replacement, "stale")?.replacement, undefined, "stale replacement cannot provide a recovery action");
  const first = { record: measurement.record, sha256: measurement.sha256, started_at: measurement.started_at,
    admitted_at: at(1), state: "missed" };
  const missedAgain = { ...replacement, state: "missed_again", first_window: first };
  const afterReplacement = (replacement: O, passed = false) => goalOutcomeView({ ...expectation, id, replacement,
    observation: passed ? "met" : "missed", measurement: { ...measurement, scope: "rehearsal", generation: 1,
      prior_misses: 0, timing: { deployed_at: at(3), admitted_at: at(1), ...(passed ? { first_met_at: at(1) } : {}) },
      ...(passed ? {} : { value: 1, incident: { state: "open", miss: first.record, miss_sha256: first.sha256, opened_at: first.admitted_at } }) }
  }, goal_sha256, NOW);
  eq(afterReplacement(missedAgain)?.observation, "missed", "a negative first window remains visible without an operator repair");
  eq((afterReplacement(missedAgain)?.replacement as O)?.state, "missed_again", "the prior installation is retained alongside the new miss");
  const restored = { ...replacement, state: "restored", first_window: { ...first, state: "met" } };
  eq(afterReplacement(restored, true)?.observation, "unavailable", "a positive first window alone cannot clear the prior miss");
  eq(afterReplacement({ ...restored, repair }, true)?.observation, "met", "an exact earlier repair and later measured first window are reported");
  eq(afterReplacement({ ...restored, repair: { ...repair, reported_at: at(1) } }, true)?.observation, "unavailable",
    "a repair accepted after the fresh window began cannot receive credit");
  const other = { ...g, repo: "another checkout" };
  const switched = draw({ list: read(answer([g, other])), one: read(g), id: program_id, repo: other.repo });
  hasNot(switched, "Target met in this window");
  hasNot(one(g, { one: read(g, { error: "Forbidden", status: 403 }) }), String(measurement.sha256));
  hasNot(one({ ...g, workspace_checks: { checked: false, held: "unavailable" } }), "Target met in this window");
  hasNot(one({ ...g, workspace_checks: { checked: true, name: "checkout", held: "approval withdrawn", expectation_sha256: id,
    composite_sha256: measurement.composite_sha256, members: [], observations: [] } }), "Target met in this window");
  hasNot(one({ ...g, workspace_checks: { checked: true, name: "checkout", held: null, expectation_sha256: id,
    composite_sha256: "6".repeat(64), members: [], observations: [] } }), "Target met in this window");
});

await leg("G1 one row per goal: its first sentence, its repository, a chip in words and one plain sentence for every state", () => {
  const say = (k: keyof typeof G): string => gp.sentenceOf(G[k]);
  eq(say("working"), "Working on part 3 of 8.", "running"); eq(say("asking"), "Waiting for you: 1 question.", "a question"); eq(say("askStopped"), "Waiting for you: 2 questions.", "its process ended with questions open"); eq(say("capped"), "Waiting for you: the spending limit you set is used up.", "held at its limit"); eq(gp.nextOf(G.capped), "Set a new limit below to go on. Finished parts are kept.", "and what to do about it");
  hasNot(one(G.capped), "Waiting on you"); // said once, not twice
  eq([say("stopping"), gp.sentenceOf({ ...G.stopping, parts: doneParts }), gp.sentenceOf({ ...G.stopping, state: "stopped", opened_by: { ...(G.stopping["opened_by"] as O), alive: false } })], ["Stopping. Part 3 of 8 is still running.", "Stopping. Loki is ending the step it is on.", "Stopped by you."], "a stop is not over while something works");
  eq(say("stopped"), "Stopped: 3 rounds in a row proved nothing new.", "stopped with a reason"); eq(say("died"), "Stopped: nothing is working on it now.", "stopped with none recorded");
  eq(say("finished"), "Finished: 5 of 5 lines proven.", "finished"); eq(say("short"), "Finished with 2 lines not proven and 1 dropped.", "finished short");
  ok(/^Waiting for your AI provider's usage limit to reset, /.test(say("limit")), say("limit")); eq(say("login"), "Waiting for you: sign in to your AI provider again.", "login"); ok(say("unknown").includes("another computer (other-mac)"), say("unknown"));
  // it waits for a person while its process lives: the row, the page's chip, its sentence and the next step say so, never "Running" or that it plans
  const asks = (o: O): O => placed(goal("w1", { parts: doneParts, ...o })), waits = [asks({ plan_waits: true }), asks({ ledger: { lines: [], asks: { open: [{ id: "Q1", kind: "question", text: "Which currency?" }] } } })];
  eq(waits.map((g) => [g["bucket"], gp.chipOf(g).word, gp.sentenceOf(g), rowOf(g).facts.split(" · ")[2]]), [["needs", "Needs you", "Waiting for you: its plan, before it builds.", "Waiting for you: its plan, before it builds."], ["needs", "Needs you", "Waiting for you: 1 question.", "Waiting for you: 1 question."]], "a goal that waits for a person");
  for (const g of waits) hasNot(words(one(g)), "Planning the next parts");
  eq(say("planning"), "Planning the first parts.", "no part yet"); eq(gp.sentenceOf(goal("x", { parts: doneParts })), "Planning the next parts. 2 of 2 are done.", "between rounds");
  eq(gp.sentenceOf(goal("x", { parts: [PARTS[0], { ...PARTS[2], id: "q" }, PARTS[2]] })), "Working on parts 2 and 3 of 3.", "two at once");
  eq(["stopped by you (loki control stop --all, 2026-12-19T10:00:00Z)", "stopped by you in the Loki Hub", "cancelled; run loki start to continue", "stopped by a signal"].map((stop_reason) => gp.sentenceOf(goal("x", { state: "stopped", stop_reason }))), ["Stopped by you.", "Stopped by you.", "Stopped: cancelled.", "Stopped: the program working on it was ended."], "a reason without its command");
  const r = rowOf(G.working); eq([r.title, r.facts], ["Let teams share one account.", "Long goal · web · Working on it in parts."], "the row"); eq([r.state, idsOf(onTab([G.working], "running"))], ["running", ["a1"]], "its mark and its tab");
  eq([G.asking, G.finished, G.stopped].map((g) => rowOf(g).state), ["waiting", "closed", "closed"], "a row's mark is its list's: a finished goal is closed, never merged");
  eq([G.asking, G.finished, G.short, G.stopped, G.stopping, G.changed].map((g) => [gp.chipOf(g).word, gp.chipOf(g).weight ?? ""]), [["Needs you", "look"], ["Finished", ""], ["Finished", "look"], ["Stopped", "quiet"], ["Stopping", "quiet"], ["Finished", "look"]], "the chips");
  const p = block(one(G.working), "Parts"), groups = [...p.matchAll(/<tr class="lk-grouphead">\s*<td[^>]*>\s*<span class="lk-line">([^<]+?)\s*<span/g)].map((m) => m[1]!.trim()); eq(groups, ["Running", "Done", "Not started", "Needs another try"], "the parts in their groups");
  ok(words(p).startsWith("Parts 2 of 8 done"), words(p).slice(0, 80)); const held = p.slice(p.indexOf("Needs another try")); has(held, "Let an owner remove a person"); has(words(held), "Its result was not proven, so Loki plans it again."); hasNot(p.slice(p.indexOf(">Done "), p.indexOf(">Not started ")), "Let an owner remove a person");
  has(words(p), "It needs Show who joined and when and Let an owner remove a person first, so Loki plans it again.");
  // each part's sentence comes from its state; the driver's own words stand under Details only
  has(words(li(p, "Show a notice to new people")), "Finished and proven, but it did not fit with the other parts, so Loki builds it again."); has(words(li(p, "Keep a record of every change")), "Its work is no longer on the goal's branch, so Loki plans it again."); eq(words(li(p, "Store each team")), "Store each team's own settings Verified", "a done part needs no note");
  for (const raw of ["landed on", "refs/heads", "merged tree", "which did not land"]) hasNot(words(p), raw); has(words(record(G.working)), `What Loki wrote about the parts Store each team's own settings: ${LANDED}`); has(words(li(block(one(G.asking), "Parts"), "Let an owner remove a person")), "It needs your answer."); has(words(block(one(goal("f9", { state: "finished" })), "Parts")), "Left out of the result"); has(words(block(one(G.stopped), "Parts")), "Stopped midway 1 Show who joined and when It stopped with the goal, and goes on when you continue it."); hasNot(p, "An earlier try"); has(words(p), "1 earlier part was planned again and is not listed.");
});

await leg("G2 each goal is a row on one list by the same names as a piece of work: Needs you while it waits on a person (a usage limit is the provider's wait), Delivered once finished, History once stopped, else Running; All holds every one", () => {
  const list = [G.finished, G.limit, G.working, G.stopped, G.askStopped, G.asking, G.login, G.stopping];
  const on = (l: string): string[] => idsOf(onTab(list, l));
  eq(on("needs"), ["b3", "b2", "c4"], "Needs you"); eq(on("running"), ["c3", "a1"], "Running"); eq(on("delivered"), [], "no goal is called merged: nothing has read its pull request"); eq(on("history"), ["f6", "d4", "d7"], "Closed holds the finished and the stopped"); eq(on("all").length, 8, "All");
  eq([G.limit, G.login, G.finished, G.asking].map((g) => gp.waitsFor(g) !== null), [false, true, false, true], "who waits on a person");
  eq(gp.waitsFor(goal("x", { state: "stopped", wanted: "held", stop_reason: "waiting for login: the provider login failed or expired" })).say, "sign in to your AI provider again", "a goal held for a sign-in"); has(gp.nextOf(G.login), "run claude auth login");
  eq(gp.nextOf(goal("x", { parts: [{ id: "p1", wave: 1, title: "t", state: "running", run_id: null, receipt: null, note: null, where: { say: "s", waits: true } }] })), "One part waits for you. See Waiting on you below.", "a part on a runner that waits for a person is the next step");
  eq([idsOf(onTab(list, "needs", "BILLING")), idsOf(onTab(list, "needs", "zebra")), idsOf(onTab(list, "all", "", "api"))], [["b2"], [], ["b2"]], "the search words and the repository pick leave goals out");
  eq(listed(list)["counts"], { needs: 4, running: 2, delivered: 1, history: 2, all: 8, held_deploys: 0, odd: 0 }, "counts: one for each goal on its list, and in All; Needs you counts what waits (13.6.0), and one of the three goals asks two questions");
  eq([G.askStopped, G.asking, G.login].map((g) => (listed([g])["counts"] as O)["needs"]), [2, 1, 1], "what each of the three waits for");
  eq(rowOf(G.asking).href, `#goal/${idOf0(G.asking)}?repo=api`, "its row opens its page in its own checkout");
});

await leg("G3 a promised line is proven by a named part with a link to its run, or not proven yet, or dropped with the written reason; the count is of proven lines only", () => {
  const b = block(one(G.working), "What the goal promised"); ok(words(b).startsWith("What the goal promised 3 of 6 proven"), words(b).slice(0, 90));
  const a = li(b, "Each team sees only its own settings"); has(words(a), "Proven by Store each team's own settings Proven"); has(a, 'href="#run/0123456789abcdef/e10-p1"');
  const open = li(b, "The team page shows who joined"); has(words(open), "Not proven yet"); hasNot(open, "Proven by"); const gone = li(b, "Invites work over text message"); has(words(gone), "Why: this project has no text message service Dropped"); hasNot(words(gone), "Proven");
  has(words(li(block(one(G.short), "What the goal promised"), "An owner can remove a person")), "Not proven"); hasNot(words(block(one(G.short), "What the goal promised")), "yet");
  has(words(one(G.changed)), "Finished, but 5 proofs were changed afterwards and need a check."); has(words(block(one(G.changed), "What the goal promised")), "0 of 5 proven, 5 to check"); eq(gp.chipOf(G.changed).weight, "look", "the open goal's mark says the same");
  // an older Loki only counts the lines: the counts and the dropped ones, and where the words are
  const { lines: _l, ...counted } = promised(LINES) as O & { lines: unknown }, c = words(block(one(goal("a1", { acceptance: counted })), "What the goal promised")); has(c, "3 of 6 proven"); has(c, "2 lines are not proven yet."); has(c, "Why: this project has no text message service Dropped");
  // the Hub checks the receipt itself: a proof that was changed after sealing is not shown as proof
  const broken = goal("a1", { parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") }), ...PARTS.slice(1)] }), t = li(block(one(broken), "What the goal promised"), "Each team sees only its own settings"); has(words(t), "do not rely on it"); hasNot(t, ">Proven<"); has(words(block(one(broken), "What the goal promised")), "2 of 6 proven, 1 to check"); has(li(block(one(broken), "Parts"), "Store each team"), 'data-proof="Failed"');
});

await leg("G4 a part without a run has no link and no chip; one with a run links to that run's page and carries its label", () => {
  const p = block(one(G.working), "Parts"); for (const t of ["Write the help page", "Send a note when an invite is used"]) { const r = li(p, t); hasNot(r, "<a "); hasNot(r, 'data-proof'); }
  const held = li(p.slice(p.indexOf("Needs another try")), "Let an owner remove a person"), d = li(p, "Let an owner invite people"); has(d, 'href="#run/0123456789abcdef/e10-p2"'); has(d, 'data-proof="Verified"'); has(held, 'data-proof="Not proven"'); has(li(block(one(goal("a1", { parts: PARTS.map((x) => ({ ...x, run: null })) })), "Parts"), "Let an owner invite people"), 'data-proof="Verified"'); // no Hub row: the receipt's own label
  const lost = li(p, "Keep a record of every change"); hasNot(lost, "<a "); hasNot(lost, "data-proof"); hasNot(li(p, "Show who joined and when"), "data-proof"); // the Hub has no row for that run; a running part has no result yet
});

await leg("G5 the cost says not measured, or how many parts are priced, and never a zero", () => {
  const cost = (o: O): string => { const h = record(goal("a1", o)); ok(!h.includes("$0.00") && !one(goal("a1", o)).includes("$0.00"), "a zero price"); return words(/<dt>Cost so far<\/dt><dd>([\s\S]*?)<\/dd>/.exec(h)![1]!); };
  eq(cost({}), "$4.20 (3 of 5 parts priced)", "some priced"); eq(cost({ cost_measured: 5 }), "$4.20", "all priced"); eq(cost({ usd_so_far: null, cost_measured: 0 }), "not measured", "none priced"); eq(cost({ usd_so_far: null, cost_measured: 0, cost_runs: 0 }), "no part has run yet", "none run");
  const h = one(G.working), outside = words(h.replace(/<aside[\s\S]*?<\/aside>/g, "")), inside = words(record(G.working)); for (const w of ["$", "4242", ".loki", "loki answer", "e10-"]) hasNot(outside, w); has(inside, "2h 14m since the first part started"); has(inside, "this computer (studio), process 4242, working now"); ok(/<button[^>]*aria-expanded="false"[^>]*>(?:(?!<\/button>)[\s\S])*Details/.test(block(h, "Details")) && !/<details[^>]* open/.test(h), "Details are closed");
});

await leg("G6 the page says long goals are new exactly while the registry's evidence for them is code only", () => {
  const f = REGISTRY.find((c: { name: string }) => c.name === "start").flags.find((x: { name: string }) => x.name === "--program"); eq(gp.unprovenYet(), evidenceOf(f).cls === "code-only", "the registry's word");
  const was = f.evidence; try { f.evidence = { cls: "code-only", basis: "x" }; eq(gp.unprovenYet(), true, "code only"); f.evidence = { cls: "real-run", basis: "x" }; eq(gp.unprovenYet(), false, "a real run"); } finally { f.evidence = was; }
  const NEW = "Long goals are new: no run on a real project has been recorded yet. Each finished part carries its own proof."; has(words(record(G.working, true)), NEW); hasNot(words(record(G.working)), "Long goals are new"); has(one(G.working, { codeOnly: true }), ">Preview</span>"); hasNot(one(G.working, { codeOnly: false }), ">Preview</span>");
});

await leg("G7 loading, an error, a goal that is gone and the wrong machine each have their own sentence and a way back to the list the goal was opened from", () => {
  const t = (o: O): string => words(draw({ id: "zz", ...o })); has(t({ list: read(null, { loading: true }), one: null }), "Reading the goal");
  const bad = t({ list: read(null), one: read(null, { error: "The Hub did not answer.", status: 0 }) }); has(bad, "The Hub did not answer."); has(bad, "Needs you"); hasNot(bad, "not shown on this machine");
  const not = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there."; has(t({ list: read(null, { error: "loopback only", status: 403 }), one: null }), not); hasNot(t({ list: read(null, { error: "loopback only", status: 403 }), one: null }), "loopback");
  has(t({ list: read(answer([G.working])), one: read(null, { status: 404, error: "x" }) }), "This goal is not shown on this machine now."); has(draw({ list: read(null), id: "zz", one: read(null, { status: 404, error: "x" }), back: { href: "#running", label: "Running" } }), 'href="#running"');
  const kept = draw({ list: read(answer([G.working]), { error: "The Hub did not answer.", status: 0 }), id: idOf0(G.working), one: read(G.working, { error: "The Hub did not answer.", status: 0 }) }); has(words(kept), "Working on part 3 of 8."); has(words(kept), "Could not read this goal again. The Hub did not answer.");
  has(draw({ list: read(answer([G.working])), id: idOf0(G.working), one: read(G.working) }), 'class="lk-btn lk-plain lk-tap" href="#needs"');
});

await leg("a finished build stays out of Delivered until its attached outcome is currently evidenced", async () => {
  const { goalBucket, goalOutcomeFinish } = await import(join(CP, "src/server/routes/programs.ts"));
  const { needsOfGoal } = await import(join(CP, "src/server/routes/needs.ts"));
  const { goalLine } = await import(join(UI, "src/lib/model.ts"));
  const future = new Date(Date.now() + 60_000).toISOString(), expired = new Date(Date.now() - 1000).toISOString();
  const build = { ...G.finished, outcome_required: true };
  const scenario = (observation: string, value: number, expires_at = future, scope = "deployment") => ({
    ...build, ledger: { outcome: { observation, direction: "decrease", target: 0,
      measurement: { value, expires_at, scope, environment: "staging", sha256: "1".repeat(64) } } },
  });
  const met = scenario("met", 0), missed = scenario("missed", 1), stale = scenario("missed", 1, expired);
  const pending = { ...build, ledger: { outcome: { observation: "pending" } } }, bad = { ...build, ledger: { outcome: null } };
  eq([G.finished, met, missed, stale, pending, bad, scenario("met", 0, future, "rehearsal")].map(g => goalBucket(g)),
    ["delivered", "delivered", "needs", "history", "history", "history", "history"], "only a fresh measured deployment can deliver the explicit outcome");
  const view = (g: O) => ({ ...g, bucket: goalBucket(g), outcome_finish: goalOutcomeFinish(g) });
  has(goalLine(view(met)), "met in staging"); has(goalLine(view(stale)), "last measurement missed");
  has(gp.sentenceOf(view(pending)), "awaiting measurement"); has(gp.nextOf(view(missed)), "linked incident");
  const waits = needsOfGoal(view(missed), () => null);
  eq(waits.map((n: any) => n.actions.map((a: any) => [a.id, a.label])), [[["open", "Open outcome evidence"]]],
    "a finished miss offers evidence instead of continuing the build");
});

await leg("G8 no percent, no sample text, no score and no estimate; a question is above everything else, and a finished goal has nothing to press", () => {
  for (const g of Object.values(G)) { const t = words(draw({ list: read(answer(Object.values(G))), id: g["program_id"], one: read(g), codeOnly: true })); const m = /.{0,20}(%|\bsample|\bdemo\b|lorem|\bscore|\blevel|estimate|remaining|time left).{0,20}/i.exec(t); ok(!m, `a word that does not belong: ${m?.[0]}`); ok(!/<progress|role="progressbar"/.test(draw({ list: read(answer([g])) })), "a progress bar"); }
  const a = one(G.asking), order = ["Waiting on you", "What the goal promised", "Parts", "Step in", "Details"].map((x) => a.indexOf(`aria-label="${x}"`)); ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1]!)), `the order ${order.join()}`); has(words(a), "About the part: Let an owner remove a person"); has(a, ASK.question);
  const two = words(one(G.askStopped)); has(two, "Also waiting Which languages should the help page have? Answer this one"); has(two, "Answer below, then continue the goal."); has(two, "Continue this goal");
  const lone = one(goal("b4", { questions: [ASK2] })); has(words(lone), ASK2.question); has(lone, "Your answer</label><textarea"); const off = one(goal("b4", { state: "stopped", questions: [ASK] })); hasNot(one(G.stopping), "Continue this goal"); hasNot(one(G.stopping), "<textarea"); has(words(one(G.stopped)), "A limit you set before is not carried over, so set it again here if you want one."); hasNot(off, "Waiting on you"); has(words(off), "It left 1 question open: continue it first, then answer here.");
  hasNot(one(G.working), "Waiting on you"); const f = one(G.finished); hasNot(f, "<textarea"); hasNot(f, "Step in"); has(f, "https://github.com/acme/docs/pull/31"); hasNot(one(G.working), "On GitHub"); hasNot(one(G.unknown), "<textarea");
  const long = goal("a1", { goal: `Share an account. ${"More words about it. ".repeat(60)}` }); has(words(one(long)), "The whole goal Share an account. More words"); has(one(G.working), "Let teams share one account.</h1>"); has(words(block(one(G.working), "The goal")), "Owners invite people, see who joined, and can remove them."); eq(words(one(G.working)).split("Let teams share one account.").length, 2, "its first sentence is not said twice");
  const evil = one(goal("a1", { goal: "<img src=x onerror=alert(1)>", pull_request: { url: "javascript:alert(1)", draft: null } })); ok(!/<img|href="javascript/.test(evil), "markup from a record was drawn");
  const src = readFileSync(join(UI, "src/components/Goals.tsx"), "utf8") + readFileSync(import.meta.path, "utf8"); ok(!/[\u2013\u2014]|\p{Extended_Pictographic}/u.test(src), "a dash or picture character in the source");
});
await leg("G8stale a goal read again keeps the answer and direction boxes, with their actions held", () => {
  const h = one(G.asking, { one: read({ ...G.asking, fresh: false }) }); has(h, "Your answer</label><textarea"); has(h, "Tell it something");
  ok(/<button[^>]*aria-disabled="true"[^>]*>(?:(?!<\/button>).)*Stop<\/button>/.test(h), "Stop is not held"); // its words do not disable it, so only the hold does
});
await leg("G8changed a shown line whose proof was changed is not counted, and something is left", () => {
  const g = goal("a1", { parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") })], ledger: { shown: 1, open: 0, dropped: 0, asks: { total: 0, open: [] }, days: null,
    lines: [{ id: "L1", text: "Each team sees only its own settings", state: "shown", shown_by: { order: "p1", statement: ".loki/runs/e10-p1/receipt.json" }, carried_by: ["p1"] }] } });
  const w = words(block(one(g), "The goal, line by line")); has(w, "0 of 1 shown"); has(w, "1 line needs checking."); hasNot(w, "Nothing is left");
});
await leg("G8leave a failed re-read of the leave is said while the older list stays", () => {
  const h = renderToStaticMarkup(createElement(gp.GrantsView, { goal: "a1", repo: "api", error: "The Hub did not answer.", onChanged: () => undefined,
    grants: [{ id: "g1", actions: ["pr.open"], repos: ["api"], targets: [], until: "2099-01-01T00:00:00Z", limit: 5, used: 0, limit_usd: null, used_usd: 0, taken_back_at: null, taken_back_by: null }] }));
  has(words(h), "Its leave could not be read"); has(words(h), "The Hub did not answer."); has(words(h), "Take back");
});
await leg("G8b a linked stopped goal distinguishes planning, Go recorded and an unavailable request", () => {
  const request_ref = "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf";
  const linked = { ...G.stopped, hub_request: { owner: "owner", request_ref } };
  const planning = words(one({ ...linked, hub_consent: "awaiting", plan_waits: false }));
  has(planning, "Continue planning"); has(planning, "Building waits"); has(planning, request_ref);
  const waiting = words(one({ ...linked, hub_consent: "awaiting", plan_waits: true }));
  has(waiting, "Review the plan"); hasNot(waiting, "Continue local goal");
  const recorded = words(one({ ...linked, hub_consent: "recorded", plan_waits: false }));
  has(recorded, "Continue local goal"); has(recorded, "Hub recorded your Go"); has(recorded, "without opening a pull request automatically");
  const unavailable = words(one({ ...linked, request_unavailable: true }, { onActed: () => undefined }));
  has(unavailable, "Refresh goal"); hasNot(unavailable, "Continue local goal"); hasNot(unavailable, request_ref);
  const assignment = { owner: "delegate-ops", request_ref: "assigned-order-8", expectation_sha256: "1".repeat(64), assignment_sha256: "2".repeat(64) };
  const delegated = words(one({ ...linked, hub_consent: "recorded", hub_request: { ...linked.hub_request, assignment } }));
  has(delegated, "Machine owner"); has(delegated, "delegate-ops"); has(delegated, "assigned-order-8"); has(delegated, request_ref); has(delegated, "Open the original worker assignment"); hasNot(delegated, "Continue local goal");
  const missingRecord = words(one({ ...linked, hub_consent: "recorded", resume_revision: undefined }));
  has(missingRecord, "confirm its saved record and checkout"); hasNot(missingRecord, "Continue local goal");
  const scoped = { ...linked, hub_consent: "recorded", hub_request: { ...linked.hub_request, assignment },
    assignment_work: { state: "leased", repo: "acme/payments", item_id: "q-payments-9", change_id: "change-payment",
      operator: assignment.owner, request_ref: assignment.request_ref, assignment_sha256: assignment.assignment_sha256,
      agreement: { metric: "wrong_amounts", direction: "decrease", baseline: 5, target: 1, window_seconds: 90 } } };
  const active = one(scoped, { onAssignmentOpen: () => undefined });
  for (const fact of ["Worker lease confirmed", "acme/payments", "q-payments-9", "wrong_amounts", "90 seconds", "still has to confirm it"]) has(active, fact);
  has(active, "Open assigned run"); hasNot(active, "#work/change-payment"); hasNot(active, "Continue local goal");
  const progress = { phase: "approved", lease_epoch: 1, worker_claim_sha256: "3".repeat(64),
    start_watch: "rq-20260101000000-abcdef12", plan_revision: "4".repeat(64), hub_plan_sha256: "5".repeat(64),
    updated_at: "2026-01-01T00:00:01.000Z" };
  const withProgress = (state: string, change = {}) => ({ ...scoped, assignment_work: { ...scoped.assignment_work, state,
    progress: { ...progress, ...change } } });
  const approved = one(withProgress("leased"));
  for (const fact of ["Owner approved the plan", "Assignment trace references", "Lease epoch", "Owner start watch",
    progress.start_watch, progress.plan_revision, progress.hub_plan_sha256]) has(approved, fact);
  has(approved.toLowerCase(), `datetime="${progress.updated_at.toLowerCase()}"`);
  hasNot(approved, "Continue local goal");
  const paused = one(withProgress("paused"));
  has(paused, "Work is paused"); hasNot(paused, "Owner approved the plan"); hasNot(paused, progress.start_watch);
  const committed = one(withProgress("done", { phase: "committed", result_sha256: "6".repeat(64) }));
  has(committed, "Worker result recorded"); has(committed, "Worker result digest"); has(committed, "does not measure the goal");
  const settled = { phase: "settled", result_sha256: "6".repeat(64), review_sha256: "7".repeat(64) };
  const reopened = one(withProgress("done", settled));
  has(reopened, "Owner recorded existing signed local output"); has(reopened, "Settlement review digest");
  has(reopened, "does not measure the goal"); hasNot(reopened, "Worker result recorded");
  hasNot(one(withProgress("done", { ...settled, review_sha256: undefined })), "Owner recorded existing signed local output");
  hasNot(one(withProgress("leased", settled)), "Owner recorded existing signed local output");
  const unknownDone = one(withProgress("done", { phase: "committed", result_sha256: "invalid" }));
  has(unknownDone, "Queue item marked done"); hasNot(unknownDone, "Worker result recorded");
  const reconciliation = one(withProgress("done", { phase: "reconcile" }));
  has(reconciliation, "Worker result needs reconciliation"); hasNot(reconciliation, "Worker result recorded");
  hasNot(reconciliation, "Review retained assignments");
  has(one(withProgress("done", { phase: "reconcile" }), { assignmentOwner: true }), "#goal/assignments");
  const future = one(withProgress("leased", { updated_at: "2099-01-01T00:00:01.000Z" }));
  has(future, "Worker lease confirmed"); hasNot(future, "Owner approved the plan");
  const malformedWatch = one(withProgress("leased", { start_watch: "<secret>" }));
  hasNot(malformedWatch, "Owner start watch"); hasNot(malformedWatch, "&lt;secret&gt;");
  const revoked = one({ ...scoped, hub_request: undefined, hub_consent: undefined, request_unavailable: true,
    assignment_work: { ...scoped.assignment_work, state: "access_unavailable", progress } }, { onAssignmentOpen: () => undefined });
  has(revoked, "Operator access unavailable"); hasNot(revoked, "Worker lease confirmed"); hasNot(revoked, "Continue local goal");
  hasNot(revoked, "Open assigned run"); hasNot(revoked, "Assignment trace references");
  const stale = one(scoped, { one: read({ ...withProgress("leased"), fresh: false }) });
  hasNot(stale, "q-payments-9"); hasNot(stale, "Open assigned run"); hasNot(stale, "Continue local goal");
  hasNot(stale, "Assignment trace references");
  const malformed = words(one({ ...linked, hub_consent: "recorded", hub_request: { ...linked.hub_request, assignment: { ...assignment, assignment_sha256: "invalid" } } }, { onActed: () => undefined }));
  has(malformed, "Refresh goal"); hasNot(malformed, "Continue local goal"); hasNot(malformed, assignment.request_ref);
});

await leg("G8history requester outcome requires a matching retained agreement, terminal phase and defensible dates", () => {
  const row = requesterHistoryFixture(NOW), o = row.outcome_history;
  eq(wl.requestedOutcomeHistory(row, NOW), o, "a dated elapsed rehearsal remains historical evidence");
  eq(wl.requestedOutcomeHistory({ ...row, phase: "settled", outcome_history: { ...o, value: 1, state: "missed" } }, NOW)?.state,
    "missed", "a retained miss is independent of how the worker result was recorded");
  for (const changed of [
    { phase: "executing" }, { observer_configured: false }, { agreement_sha256: "f".repeat(64) },
    { outcome_history: { ...o, value: 1 } }, { outcome_history: { ...o, samples: 0 } },
    { outcome_history: { ...o, prior_misses: 2 } }, { outcome_history: { ...o, environment: "production" } },
    { outcome_history: { ...o, observed_at: o.expires_at } }, { outcome_history: { ...o, observed_at: new Date(NOW + 1).toISOString() } },
    { outcome_history: { ...o, evidence_sha256: "0".repeat(64) } },
  ]) eq(wl.requestedOutcomeHistory({ ...row, ...changed } as typeof row, NOW), undefined, "unknown, foreign or contradictory evidence stays held");
  const e = row.rehearsal_evidence, i = e.incident;
  eq(wl.requestedRehearsalEvidence(row, NOW), e, "first signed restoration can be admitted after its observation time");
  const { restored_at: _at, restored_sha256: _sha, ...reported } = i;
  eq(wl.requestedRehearsalEvidence({ ...row, outcome_history: { ...o, value: 1, state: "missed" },
    rehearsal_evidence: { ...e, incident: { ...reported, state: "awaiting_observation" } } }, NOW)?.incident?.state,
  "awaiting_observation", "a repair reference beside a miss can only await fresh observation");
  for (const changed of [
    { ...e, agreement_sha256: "f".repeat(64) }, { ...e, evidence_sha256: "f".repeat(64) },
    { ...e, installation_sha256: "0".repeat(64) }, { ...e, deployed_at: o.expires_at },
    { ...e, incident: { ...i, restored_sha256: i.miss_sha256 } },
    { ...e, incident: { ...i, restored_at: i.missed_at } },
  ]) eq(wl.requestedRehearsalEvidence({ ...row, rehearsal_evidence: changed }, NOW), undefined, "mixed or impossible timeline is withheld");
});

await leg("G8single the owner can review one protected archive behind its exact committed worker receipt", async () => {
  const { goal, scope, preview, staged, agreement } = singleRehearsalFixture(NOW);
  const learning = await import(join(UI, "src/components/Learning.tsx"));
  has(one(goal, { assignmentOwner: true }), "Review local targets");
  hasNot(one(goal, { assignmentOwner: false }), "Review local targets");
  const missingReceipt = one({ ...goal, assignment_work: { ...goal.assignment_work,
    progress: { ...goal.assignment_work.progress, terminal: undefined } } }, { assignmentOwner: true });
  has(missingReceipt, "The current local rehearsal approval could not be confirmed.");
  has(missingReceipt, "Review original assignment evidence");
  has(missingReceipt, "item=" + goal.assignment_work.item_id);
  hasNot(missingReceipt, "Review local targets");
  hasNot(one(goal, { assignmentOwner: true, one: read({ ...goal, fresh: false }) }), "Review local targets");
  for (const changed of [
    { ...goal.assignment_work, state: "held" },
    { ...goal.assignment_work, base_sha: goal.assignment_work.program_head },
    { ...goal.assignment_work, progress: { ...goal.assignment_work.progress, terminal: undefined } },
    { ...goal.assignment_work, progress: { ...goal.assignment_work.progress, phase: "settled" } },
    { ...goal.assignment_work, workspace_sha256: "2".repeat(64) },
  ]) hasNot(one({ ...goal, assignment_work: changed }, { assignmentOwner: true }), "Review local targets");
  ok(gp.matchesRehearsal(preview, scope, "preview"), "one exact archive can be reviewed within the explicit single scope");
  ok(gp.matchesRehearsal(staged, scope, "staging"), "same single scope admits exact isolated staging receipt");
  ok(gp.currentObservation(staged, agreement, NOW), "original stage and observer permit local measurement");
  ok(learning.localEvidence(staged, scope.repo, scope.program, staged.target, "staging", NOW), "Learning reopens the exact single protected archive");
  for (const bad of [
    { ...preview, scope_kind: undefined, single_sha256: undefined },
    { ...preview, approval: { ...preview.approval, workspace_sha256: "2".repeat(64) } },
    { ...preview, protected_members: [{ ...preview.protected_members[0]!, head: "b".repeat(40) }] },
    { ...preview, steps: [...preview.steps, preview.steps[0]!] },
    { ...preview, writer_evidence: { ...preview.writer_evidence, single_sha256: "3".repeat(64) } },
  ]) ok(!gp.matchesRehearsal(bad as typeof preview, scope, "preview"), "mixed scope, mismatched result or wrong archive cannot enable preview");
  ok(!gp.currentObservation({ ...staged, observation: { ...staged.observation, observer_sha256: "f".repeat(64) } }, agreement, NOW),
    "a changed observer cannot admit single-repository evidence");
  ok(!learning.localEvidence(staged, scope.repo, scope.program, staged.target, "preview", NOW), "a staging receipt cannot answer a preview link");
});

await leg("G8paired only the approved primary can rehearse beside the original read-only receiver", () => {
  const { goal, settled, scope, preview, held, staged, observation } = pairedRehearsalFixture(NOW);
  const show = (row: O) => one(row, { assignmentOwner: true });
  const work = goal.assignment_work, receiver = work.receiver, changed = "f".repeat(64);
  has(show(goal), "Worker result recorded");
  has(show(settled), "Owner recorded existing signed local output");
  has(show(settled), "Settlement review digest");
  for (const row of [goal, settled]) {
    const html = show(row);
    has(html, "Review local targets");
    has(html, "The Hub only installs the primary repository archive.");
    has(html, "Local rehearsal leaves the business outcome unmeasured.");
    hasNot(one(row, { assignmentOwner: false }), "Review local targets");
  }
  for (const invalid of [
    { ...work, scope_kind: "single_repository" }, { ...work, workspace_sha256: changed },
    { ...work, receiver: { ...receiver, receiver_sha256: changed } },
    { ...work, receiver: { ...receiver, members: [...receiver.members].reverse() } },
    { ...work, agreement: { ...work.agreement, id: changed } },
    { ...work, agreement: { ...work.agreement, observer: { observer_sha256: "invalid" } } },
    { ...work, progress: { ...work.progress, terminal: undefined } },
    { ...work, progress: { ...settled.assignment_work.progress, review_sha256: undefined } },
  ]) hasNot(show({ ...goal, assignment_work: invalid }), "Review local targets");
  const [home, peer] = goal.workspace_checks.members;
  for (const members of [[home], [home, { ...peer, head: "f".repeat(40) }]])
    hasNot(show({ ...goal, workspace_checks: { ...goal.workspace_checks, members } }), "Review local targets");
  ok(gp.matchesRehearsal(held, scope, "preview"), "the receiver installation hold is readable");
  ok(gp.matchesRehearsal(preview, scope, "preview") && gp.matchesRehearsal(staged, scope, "staging"), "the same approved pair reaches both stages");
  for (const invalid of [
    { ...preview, scope_kind: "single_repository" }, { ...preview, receiver_sha256: changed },
    { ...preview, receiver: undefined }, { ...preview, receiver: { ...receiver, members: [...receiver.members].reverse() } },
    { ...preview, receiver: { ...receiver, members: [receiver.members[0], { ...receiver.members[1], start_sha: "f".repeat(40) }] } },
    { ...preview, approval: { ...preview.approval, workspace_sha256: changed } },
    { ...preview, approval: { ...preview.approval, receiver_sha256: changed } },
    { ...preview, writer_evidence: { ...preview.writer_evidence, receiver_sha256: changed } },
    { ...preview, steps: writerFixture.ready.steps }, { ...held, approval: preview.approval },
  ]) ok(!gp.matchesRehearsal(invalid, scope, "preview"), "a different scope, second writer or held approval must stay unavailable");
  ok(!gp.matchesRehearsal({ ...staged, observation }, scope, "staging"), "an unobserved agreement cannot borrow another request's measurement");
});

await leg("G8paired-observation signed paired rehearsal evidence keeps the receiver and original receipt pinned", async () => {
  const { localEvidence } = await import(join(UI, "src/components/Learning.tsx"));
  const { goal, scope, staged } = pairedRehearsalFixture(NOW, true);
  const watches = writerObservation(NOW);
  hasNot(one(goal, { assignmentOwner: true }), "Local rehearsal leaves the business outcome unmeasured.");
  const missed = { ...staged, observation: { ...watches.missed.observation, request_history: { state: "confirmed" as const } } };
  const waiting = { ...staged, observation: { ...watches.waiting.observation, request_history: { state: "confirmed" as const } } };
  const recovered = { ...staged, observation: { ...watches.recovered.observation, request_history: { state: "confirmed" as const } } };
  const read = (plan: Parameters<typeof localEvidence>[0]) => localEvidence(plan, scope.repo, scope.program, staged.target, "staging", NOW);
  for (const plan of [missed, waiting, recovered])
    ok(gp.matchesRehearsal(plan, scope, "staging") && gp.currentObservation(plan, scope.agreement, NOW), "exact opted-in stage can reopen the signed report projection");
  ok(read(missed)?.state === "missed" && !read(missed)?.recovered, "a signed miss remains visible");
  ok(read(waiting)?.repair === "fix-42" && !read(waiting)?.recovered, "an operator reference supplies no recovery");
  ok(read(recovered)?.state === "met" && read(recovered)?.recovered, "fresh signed recovery can be shown in Learning");
  for (const plan of [
    { ...recovered, receiver: undefined },
    { ...recovered, receiver_sha256: "f".repeat(64) },
    { ...recovered, writer_evidence: { ...recovered.writer_evidence, receiver_sha256: "f".repeat(64) } },
    { ...recovered, observation: { ...recovered.observation, release_sha256: "e".repeat(64) } },
    { ...recovered, observation: { ...recovered.observation, request_history: undefined } },
    { ...recovered, observation: { ...recovered.observation, request_history: { state: "unavailable" } } },
  ]) ok(!read(plan as Parameters<typeof localEvidence>[0]), "Learning never mixes receipt, worker, receiver or outcome evidence");
});

await leg("G8learning requires original request confirmation for every observed rehearsal scope", async () => {
  const { localEvidence } = await import(join(UI, "src/components/Learning.tsx"));
  const { recovered, missed } = writerObservation(NOW);
  const single = singleRehearsalFixture(NOW), paired = pairedRehearsalFixture(NOW, true);
  for (const plan of [recovered, single.staged, paired.staged]) {
    const read = (observation: O) => localEvidence(
      { ...plan, observation } as Parameters<typeof localEvidence>[0], "acme/payments", plan.program, plan.target, "staging", NOW);
    ok(read(recovered.observation)?.recovered, "confirmed signed recovery can be reopened");
    ok(read(missed.observation)?.state === "missed", "a corroborated newer miss can be reopened independently");
    for (const request_history of [undefined, { state: "unavailable" }, { state: "awaiting_window" },
      { state: "pending", kind: "window", review_sha256: "5".repeat(64) }, { state: "confirmed", kind: "window" }]) {
      ok(!read({ ...recovered.observation, request_history }), "a local report cannot stand in for confirmed request history");
    }
  }
});

await leg("G8rehearsal only the current owner sees controls for the exact two terminal writers", () => {
  const { goal, scope, work, workspaceChecks, ready, terminal } = writerFixture;
  const owner = { assignmentOwner: true };
  const show = (g: O, props: O = {}) => one(g, { ...owner, ...props });
  has(show(goal), "Local delivery rehearsal");
  has(show(goal), "Review local targets");
  has(show(goal), 'aria-label="Goal evidence"');
  for (const target of ["hub-request", "assignment", "workspace", "rehearsal", "outcome", "parts"]) {
    has(show(goal), `aria-controls="goal-${target}"`);
    has(show(goal), `<h2 id="goal-${target}"`);
  }
  hasNot(show(goal, { assignmentOwner: false }), 'aria-controls="goal-rehearsal"');
  const held = show({ ...goal, assignment_work: { ...work, state: "held" } });
  has(block(held, "Result"), "Queue item held");
  has(block(held, "What to do now"), "Check retained evidence");
  hasNot(held, 'aria-controls="goal-rehearsal"');
  const { agreement } = writerObservation(NOW);
  const archivedWork = { ...work, agreement, approval_history: { state: "retained", revision: "b".repeat(64), outcome_id: agreement.id } };
  const historical = { ...goal, hub_request: undefined, request_unavailable: true, assignment_work: archivedWork };
  const savedApproval = show(historical);
  has(savedApproval, "Original plan approval"); has(savedApproval, "The original worker lease ended");
  has(savedApproval, archivedWork.approval_history.revision);
  for (const action of ["Review local targets", "Record approval receipt", "Continue local goal", "Rehearse staging"])
    hasNot(savedApproval, action);
  hasNot(show(historical, { assignmentOwner: false }), "Original plan approval");
  hasNot(show(historical, { one: read(historical, { loading: true }) }), "Original plan approval");
  for (const change of [{ state: "leased" }, { state: "access_unavailable" }, { request_ref: "foreign" },
    { agreement: { ...agreement, id: "f".repeat(64) } }, { agreement: { ...agreement, goal_sha256: "1".repeat(64) } },
    { progress: { ...work.progress, plan_revision: "d".repeat(64) } }])
    hasNot(show({ ...historical, assignment_work: { ...archivedWork, ...change } }), "Original plan approval");
  const noProof = show({ ...goal, assignment_work: { ...work, progress: undefined } });
  has(block(noProof, "What to do now"), "no confirmed worker result");
  has(noProof, "Check assignment");
  const stale = show(goal, { one: read({ ...goal, fresh: false }) });
  has(block(stale, "Result"), "worker result is unconfirmed");
  const resuming = { ...goal, state: "running" };
  const refreshing = show(resuming, { one: read(resuming, { loading: true }) });
  has(refreshing, "Assignment unconfirmed");
  hasNot(refreshing, "Merge locally and preview");
  const scopeChanged = { ...resuming, workspace_checks: { ...workspaceChecks, held: "changed" } };
  has(show(scopeChanged), "Check workspace");
  hasNot(show(scopeChanged), "Review local targets");
  hasNot(stale, 'aria-controls="goal-assignment"');
  hasNot(show(goal), "Merge locally and preview");
  hasNot(show(goal, { assignmentOwner: false }), "Local delivery rehearsal");
  hasNot(show(goal, { one: read({ ...goal, fresh: false }) }), "Local delivery rehearsal");
  ok(/<button[^>]+aria-disabled="true"[^>]*>Review local targets<\/button>/.test(show(goal, { one: read(goal, { loading: true }) })),
    "refreshing goal detail keeps the review action disabled");
  for (const unrelated of [
    { ...goal, assignment_work: { ...work, program_id: "f".repeat(16) } },
    { ...goal, assignment_work: { ...work, workspace_sha256: "0".repeat(64) } },
    { ...goal, assignment_work: { ...work, state: "access_unavailable" } },
    { ...goal, assignment_work: { ...work, progress: { ...work.progress, heads_sha256: undefined } } },
    { ...goal, workspace_checks: { ...workspaceChecks, members: workspaceChecks.members.slice(0, 1) } },
    { ...goal, workspace_checks: { ...workspaceChecks, members: [workspaceChecks.members[0], workspaceChecks.members[0]] } },
    { ...goal, workspace_checks: { ...workspaceChecks, held: "another writer is missing" } },
  ]) { hasNot(show(unrelated), "Review local targets"); hasNot(show(unrelated), "Merge locally and preview"); }
  ok(gp.matchesRehearsal(ready, scope, "preview"), "the ready plan matches both exact revisions");
  ok(gp.matchesRehearsal(terminal, scope, "preview", ready.target), "the owner can reopen the exact terminal receipt");
  const { reconcile } = writerFixture;
  ok(gp.matchesRehearsal(reconcile, scope, "preview"), "a lost Hub write offers receipt-only reconciliation");
  const noTarget = { ...ready, ready: false, approval: undefined, held: "No target exists on the other writer." };
  ok(gp.matchesRehearsal(noTarget, scope, "preview"), "held evidence can be shown without authorizing a mutation");
  ok(gp.matchesRehearsal({ ...noTarget, target: "", targets: [], steps: [] }, scope, "preview"), "no configured targets is an explicit hold");
  for (const bad of [
    { ...ready, program: "f".repeat(16) },
    { ...ready, target: "foreign", targets: ["foreign"] },
    { ...noTarget, observation: writerObservation(NOW).pending.observation },
    { ...reconcile, approval: ready.approval },
    { ...reconcile, receipt: terminal.receipt },
    { ...reconcile, ready: true },
    { ...reconcile, review_only: { ...reconcile.review_only, confirm_move: "unknown" } },
    { ...reconcile, writer_evidence: undefined },
    { ...ready, targets: [ready.target, ready.target] },
    { ...ready, steps: ready.steps.slice(0, 1) },
    { ...ready, protected_members: undefined },
    { ...ready, protected_members: [...ready.protected_members].reverse() },
    { ...ready, protected_members: ready.protected_members.slice(0, 1) },
    { ...ready, protected_members: ready.protected_members.map(m => ({ ...m, tree: "" })) },
    { ...ready, protected_members: ready.protected_members.map(m => ({ ...m, archive_sha256: "0".repeat(64) })) },
    { ...ready, protected_members: ready.protected_members.map(m => ({ ...m, base_sha: m.head })) },
    { ...ready, approval: { ...ready.approval, protected_sha256: "0".repeat(64) } },
    { ...terminal, writer_evidence: { ...terminal.writer_evidence, result_sha256: "5".repeat(63) + "a" } },
    { ...ready, steps: [ready.steps[0]!, { ...ready.steps[1]!, commit: "f".repeat(40) }] },
    { ...ready, steps: [ready.steps[0]!, { ...ready.steps[1]!, service: "foreign/repo" }] },
    { ...ready, approval: { ...ready.approval, review_sha256: "0".repeat(64) } },
    { ...ready, approval: { ...ready.approval, assignment_sha256: "f".repeat(64) } },
    { ...ready, approval: { ...ready.approval, heads_sha256: "f".repeat(64) } },
    { ...ready, approval: { ...ready.approval, composite_sha256: "f".repeat(64) } },
    { ...ready, approval: { ...ready.approval, workspace_sha256: "f".repeat(64) } },
    { ...terminal, receipt: { ...terminal.receipt, program: "f".repeat(16) } },
    { ...terminal, receipt: { ...terminal.receipt, move_id: "unconfirmed" } },
  ]) ok(!gp.matchesRehearsal(bad, scope, "preview", ready.target), "a foreign or incomplete read cannot expose rehearsal controls");
  ok(!gp.matchesRehearsal(ready, scope, "staging"), "preview approval cannot appear as staging");
});

await leg("G8windows the owner can submit only a complete report for the displayed observation boundary", () => {
  const { agreement, pending, missed, waiting, first, second } = writerObservation(NOW);
  const parse = (raw: string, now = NOW) => gp.readSignedWindow(raw, pending.observation, agreement, now);
  const exact = JSON.stringify(first);
  eq(parse(exact), first, "the ten original scalar fields are preserved");
  for (const changed of [{ observer_sha256: undefined }, { observer_sha256: "7".repeat(64) },
    { goal_sha256: "f".repeat(64) }, { expectation_sha256: "e".repeat(64) }])
    eq(gp.readSignedWindow(exact, { ...pending.observation, ...changed }, agreement, NOW), null, "an unconfirmed observer or goal cannot admit a report");
  eq(gp.readSignedWindow(exact, pending.observation, { ...agreement, observer: { ...agreement.observer, observer_sha256: undefined } }, NOW),
    null, "the approved observer digest is mandatory");
  for (const raw of [
    "", "null", "[]", "{" + exact, " ".repeat(4096) + exact, '{"value":0,' + exact.slice(1),
    exact.replace('"value"', '"va\\u006cue"'), JSON.stringify(second),
    ...[{ complete: false }, { schema: "other" }, { signature: undefined }, { signature: "f".repeat(127) },
      { value: "0" }, { samples: 1 }, { samples: 2.5 }, { boundary_sha256: "e".repeat(64) }, { generation: 0 },
      { started_at: first.ended_at }, { started_at: at(6), ended_at: at(5) }, { observed_at: first.started_at },
      { observed_at: at(-1) }, { public_key: "8".repeat(64) }, { state: "met" }, { path: "/private/observer" }]
      .map(change => JSON.stringify({ ...first, ...change })),
  ]) eq(parse(raw), null, "a malformed, foreign, future or incomplete report cannot be submitted");
  eq(parse(exact, Date.parse(first.ended_at) + agreement.observer.max_age_s * 1000), null, "exact expiration is already stale");
  const earlier = (start: number, value: number) => ({ ...second, value, started_at: new Date(NOW + start * 1000).toISOString(),
    ended_at: new Date(NOW + (start + 60) * 1000).toISOString(), observed_at: new Date(NOW + (start + 61) * 1000).toISOString() });
  const check = (report: typeof second, view: Parameters<typeof gp.readSignedWindow>[1]) =>
    gp.readSignedWindow(JSON.stringify(report), view, agreement, NOW);
  eq(check(second, missed.observation), null, "a pass cannot clear a miss before the owner records the repair");
  eq(check(earlier(-110, 0), waiting.observation), null, "a successful window must start after the repair");
  const negative = earlier(-110, 1);
  eq(check(negative, waiting.observation), negative, "negative evidence before the repair remains recordable without overlap");
  eq(check(earlier(-121, 1), missed.observation), null, "even a missed window cannot overlap the previous observation");
  eq(check(second, waiting.observation), second, "a complete later recovery report can reach signature admission");
  const replacement = { ...pending.observation, replacement: { state: "awaiting_reference" } };
  eq(check({ ...first, value: 0 }, replacement), null, "a positive replacement cannot clear its preceding miss without repair");
  eq(check(first, replacement), first, "a negative first replacement window remains recordable");
});

await leg("G8outcome guidance sends an assigned writer owner to the exact local rehearsal", () => {
  const { assigned, agreement, missed } = writerObservation(NOW);
  const ledger = { outcome: { ...agreement, observation: "missed", measurement: missed.observation.measurement },
    lines: [], shown: 0, open: 0, dropped: 0, asks: { total: 0, open: [] }, days: null };
  const writer = { ...assigned, ledger };
  const section = (g: O, assignmentOwner: boolean) => block(one(g, { assignmentOwner }), "Customer outcome");
  const owner = section(writer, true);
  has(owner, "Open Local delivery rehearsal and review the exact target and move.");
  hasNot(owner, "loki deploy outcome");
  const single = { ...writer, hub_request: { ...writer.hub_request,
    assignment: { ...writer.hub_request.assignment, workspace_sha256: undefined } },
    assignment_work: { ...writer.assignment_work, workspace_sha256: undefined, single_sha256: "1".repeat(64) } };
  hasNot(section(single, true), "loki deploy outcome");
  has(section(single, false), "Ask the machine owner");
  const operator = section(writer, false);
  has(operator, "Ask the machine owner to review the original assignment");
  hasNot(operator, "--repair-ref");
  const ordinary = { ...writer, hub_request: undefined, assignment_work: undefined,
    ledger: { ...ledger, outcome: { ...ledger.outcome, measurement: { ...missed.observation.measurement, scope: "deployment" } } } };
  has(section(ordinary, true), "Terminal commands for this installation");
});

await leg("G8recovery dates the correction and holds until a fresh, exact signed window", () => {
  const { agreement, pending, missed, waiting, recovered } = writerObservation(NOW);
  const pin = "1".repeat(64);
  const visibility = (request_history: O | undefined) => gp.observationHistory({ ...missed.observation, request_history }).state;
  eq(gp.observationHistory(pending.observation).state, "empty", "no shared record before first window");
  eq(visibility({ state: "awaiting_window" }), "awaiting_window", "incomplete later report withholds credit");
  eq(visibility(undefined), "unavailable", "local measurement does not imply shared confirmation");
  eq(visibility({ state: "pending", kind: "repair", review_sha256: pin }), "pending", "specific repair awaits projection");
  eq(visibility({ state: "pending", kind: "window", review_sha256: "0".repeat(64) }), "unavailable", "empty review pin");
  eq(visibility({ state: "confirmed", kind: "window" }), "unavailable", "mixed projection");
  eq(visibility({ state: "confirmed" }), "confirmed", "current shared record");
  const summary = (plan: Parameters<typeof gp.currentObservation>[0], now = NOW) => {
    const outcome = gp.currentObservation(plan, agreement, now);
    return outcome ? renderToStaticMarkup(createElement(gp.RehearsalRecoverySummary, { outcome })) : "";
  };
  for (const [plan, text] of [[missed, "Miss open. Repair reference pending"],
    [waiting, "Repair recorded. Independent recovery proof pending"]] as const) {
    const html = summary(plan);
    has(html, text); has(html, plan.observation.measurement.incident.opened_at);
    hasNot(html, "Independent observation confirmed local recovery");
  }
  const repair = waiting.observation.measurement.incident.repair;
  has(summary(waiting), repair.reported_at); has(summary(waiting), repair.reference);
  const met = summary(recovered);
  has(met, "Independent observation confirmed local recovery");
  has(met, recovered.observation.measurement.incident.restored.admitted_at);
  has(met, "evidence applies to the rehearsal only");
  const expired = summary(recovered, Date.parse(recovered.observation.measurement.expires_at));
  has(expired, "Current recovery is unconfirmed"); hasNot(expired, "Independent observation confirmed local recovery");
  const v = pending.observation, receipt = pending.receipt;
  const predecessor = { move: "ship-20260101T000000Z-111111", miss: "ship-20260101T000000Z-222222", miss_sha256: "a".repeat(64),
    opened_at: "2026-01-01T00:00:00.000Z", composite_sha256: "4".repeat(64), boundary_sha256: "4".repeat(64),
    installation_sha256: "4".repeat(64), release_sha256: "4".repeat(64) };
  const replacement = { ...v, scope: "rehearsal", target: pending.target, environment: pending.environment,
    move: receipt.move_id, composite_sha256: receipt.composite_sha256, source: predecessor, state: "awaiting_reference" };
  ok(!!gp.currentObservation({ ...pending, observation: { ...v, replacement } }, agreement, NOW), "the exact replacement can retain the original miss");
  for (const moved of [{ ...replacement, move: predecessor.miss }, { ...replacement, installation_sha256: "f".repeat(64) }])
    ok(!gp.currentObservation({ ...pending, observation: { ...v, replacement: moved } }, agreement, NOW), "foreign replacement must hold even before its first window");
});

await leg("G8assign owner inbox shows exact offers and holds stale or ambiguous actions", async () => {
  const { goalAssignmentInboxAvailable } = await import(join(ROOT, "packages/control-plane/ui/src/api.ts"));
  const goalHash = "a".repeat(64), assignment = "b".repeat(64), request_ref = "req-a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf";
  const offer = { assignment_sha256: assignment, repo: "acme/payments", item_id: "q-pay-1", request_ref, operator: "requester",
    worker: "payments-worker", lease_epoch: 1, expires_at: at(-1), goal: "Fix a wrong payment amount.", provider: "claude", model: "sonnet",
    program_id: goalHash.slice(0, 16), action: "accept", agreement: { id: "c".repeat(64), goal_sha256: goalHash, request_ref,
      owner: "requester", metric: "payment_errors", direction: "decrease", baseline: 1, target: 0, window_seconds: 60 } };
  const inbox = (offers: O[], more: O = {}) => renderToStaticMarkup(createElement(gp.GoalAssignmentInboxView, {
    owner: true, data: { enabled: true, offers }, now: NOW, back: { href: "#work", label: "Work" }, onChoose: () => undefined, ...more,
  }));
  const ready = inbox([offer]);
  has(ready, "Find assignment"); has(ready, "Queue item ID");
  const observer = { observer_sha256: "f".repeat(64), target: "billing", environment: "preview", min_samples: 20, max_age_s: 600 };
  const measured = (observation: O) => inbox([{ ...offer, agreement: { ...offer.agreement, observer: observation } }]);
  has(measured(observer), "Review acceptance"); has(measured(observer), "billing in preview");
  for (const invalid of [{ ...observer, environment: "production" }, { ...observer, observer_sha256: "0".repeat(64) },
    { ...observer, min_samples: 0 }, { ...observer, additional: true }]) hasNot(measured(invalid), "Review acceptance");
  for (const fact of ["Review acceptance", "Awaiting owner acceptance", "payments-worker", "payment_errors", "Decrease from 1 to 0",
    "60 seconds", request_ref, "q-pay-1", 'href="#work"']) has(ready, fact);
  hasNot(ready, "Continue approved plan");
  const review = inbox([{ ...offer, action: "review" }]);
  has(review, "Review original plan"); has(review, `#goal/${offer.program_id}?repo=acme%2Fpayments`);
  has(review, "assignment=" + assignment); hasNot(review, "Review continuation");
  hasNot(inbox([{ ...offer, action: "resume" }]), "Review continuation");
  const revision = "d".repeat(64), resume = { ...offer, action: "resume", approved_revision: revision };
  has(inbox([resume]), "Review continuation");
  const members = writerFixture.recovery.settlement.workspace.members;
  const peer = members[1]!;
  const receiver = { members: [members[0]!, peer] as [typeof peer, typeof peer], receiver_sha256: createHash("sha256").update(JSON.stringify([
    "loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha,
  ])).digest("hex") };
  const paired = inbox([{ ...resume, receiver }]);
  has(paired, "Review continuation"); has(paired, "Writable"); has(paired, "Read-only for integration proof");
  has(paired, peer.host + "/" + peer.repo); has(paired, peer.start_sha);
  for (const invalid of [
    { ...resume, receiver, workspace: writerFixture.recovery.settlement.workspace },
    { ...resume, receiver: { ...receiver, members: [peer, members[0]] } },
    { ...resume, receiver: { ...receiver, members: [members[0], { ...peer, start_sha: "9".repeat(40) }] } },
  ]) hasNot(inbox([invalid]), "Review continuation");
  const resumeKey = JSON.stringify([assignment, "resume", revision, undefined]);
  hasNot(inbox([resume], { attempted: new Map([[resumeKey, "unconfirmed"]]) }), "Review continuation");
  has(inbox([resume], { attempted: new Map([[resumeKey, "recoverable"]]) }), "Review request recovery");
  hasNot(inbox([{ ...resume, approved_revision: "e".repeat(64) }], { attempted: new Map([[resumeKey, "recoverable"]]) }), "Review request recovery");
  hasNot(inbox([{ ...resume, expires_at: at(1) }]), "Review continuation");
  hasNot(inbox([offer, resume]), "Review continuation");
  hasNot(inbox([offer], { owner: false }), request_ref);
  hasNot(inbox([offer], { data: { enabled: false, offers: [offer] } }), request_ref);
  const recovery = { item_id: "q-a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf", repo: offer.repo, request_ref,
    operator: offer.operator, phase: "executing", updated_at: new Date(NOW - 1000).toISOString(),
    assignment_sha256: assignment, program_id: offer.program_id };
  const original = { id: recovery.item_id, repo: recovery.repo, kind: "goal", state: "queued", ending: "held",
    held_cause: "unknown_act", request: { by: recovery.operator, local_goal: { invocation: request_ref.slice(4) } } };
  eq(gp.originalGoalQueueState(recovery, { item: original }, NOW), "held", "current held queue state matches the original request");
  for (const item of [{ ...original, id: "q-different" }, { ...original, repo: "other/repo" }, { ...original, kind: "start", request: undefined },
    { ...original, request: { ...original.request, by: "another-operator" } },
    { ...original, request: { ...original.request, local_goal: { invocation: "another-request" } } }])
    eq(gp.originalGoalQueueState(recovery, { item }, NOW), null, "an unrelated or simulated start cannot answer the original goal");
  eq(gp.originalGoalQueueState(recovery, { item: { ...original, kind: "start" } }, NOW), "held",
    "a legacy start can answer only with matching retained local-goal request and operator");
  eq(gp.originalGoalQueueState(recovery, { item: { ...original, state: "leased", lease_expires_at: new Date(NOW - 1).toISOString() } }, NOW),
    "expired", "a lease row can remain after its worker reservation expired");
  eq(gp.originalGoalQueueState(recovery, { item: { ...original, state: "leased", lease_expires_at: null } }, NOW),
    null, "missing expiry cannot establish current worker status");
  eq(gp.originalGoalQueueState(recovery, { item: { ...original, state: "done" } }, NOW), "done",
    "a terminal queue read is only the queue state");
  const disconnected = inbox([], { data: { enabled: false, offers: [], recovery: [recovery], recovery_more: true } });
  ok(goalAssignmentInboxAvailable({ enabled: false, offers: [], recovery: [recovery] }), "disabled worker feature keeps the inbox discoverable");
  ok(goalAssignmentInboxAvailable({ enabled: false, offers: [], recovery_unavailable: true }), "unavailable recovery can still be explained");
  ok(!goalAssignmentInboxAvailable({ enabled: false, offers: [], recovery: [] }), "disabled empty worker inbox stays out of navigation");
  for (const fact of ["Assignment needs review", "Worker execution recorded", "Last recorded phase",
    "The inbox offers no current worker action", "Check original queue item", "More assignments need review", recovery.item_id, request_ref]) has(disconnected, fact);
  hasNot(disconnected, "Review acceptance"); hasNot(disconnected, "Review continuation");
  hasNot(disconnected, "#goal/" + offer.program_id);
  const second = { ...recovery, item_id: "q-b69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf", request_ref: undefined,
    program_id: undefined, assignment_sha256: undefined };
  const two = inbox([], { data: { enabled: true, offers: [], recovery: [recovery, second] } });
  has(two, `aria-labelledby="goal-assignment-recovery-${recovery.item_id}"`);
  has(two, `aria-labelledby="goal-assignment-recovery-${second.item_id}"`);
  const overlap = inbox([resume], { data: { enabled: true, offers: [resume], recovery: [recovery] },
    attempted: new Map([[resumeKey, "recoverable"]]) });
  has(overlap, "Assignment needs review"); hasNot(overlap, "Review request recovery");
  const unknown = { ...recovery, operator: undefined, request_ref: undefined, program_id: undefined,
    assignment_sha256: undefined, phase: "unknown" };
  const partial = inbox([], { data: { enabled: true, offers: [], recovery: [unknown], recovery_unavailable: true } });
  has(partial, "No worker progress confirmed"); has(partial, "Some recovery evidence is unavailable");
  hasNot(partial, "No current worker assignments"); hasNot(partial, request_ref);
  const ambiguous = inbox([], { data: { enabled: true, offers: [], recovery: [recovery, { ...recovery, phase: "approved" }] } });
  has(ambiguous, "Some retained records could not be matched"); hasNot(ambiguous, request_ref);
  hasNot(inbox([], { owner: false, data: { enabled: true, offers: [], recovery: [recovery] } }), request_ref);

  const heldOutput = { ...recovery, phase: "reconcile" as const, settlement: {
    review_sha256: "e".repeat(64), integrated_head: "f".repeat(40), composite_sha256: "1".repeat(64),
    plan_revision: revision, worker: offer.worker, lease_epoch: 1 as const, result_sha256: "2".repeat(64),
  } };
  const heldInbox = { enabled: true, offers: [], recovery: [heldOutput] };
  const reviewProps = { data: heldInbox, onSettle: () => undefined };
  const exact = { ...heldInbox, lookup_item: heldOutput.item_id, recent_decisions: [] };
  const route = "#goal/assignments", selector = "?item=" + exact.lookup_item;
  eq(gp.assignmentLookup(route), undefined, "plain inbox");
  eq(gp.assignmentLookup(route + selector), heldOutput.item_id, "selected item");
  for (const suffix of ["?item=", "?item=invalid", selector + "&item=" + exact.lookup_item, selector + "&extra=1"])
    eq(gp.assignmentLookup(route + suffix), null, "one unambiguous queue item");
  const selected = (data: O) => inbox([], { ...reviewProps, data, lookup: exact.lookup_item });
  has(selected(exact), "Review retained evidence"); has(selected(exact), "All assignments");
  has(selected({ ...exact, recovery: [] }), "This assignment is unavailable for review");
  for (const data of [heldInbox, { ...exact, recovery_more: true }, { ...exact, lookup_item: "q-wrong" },
    { ...exact, offers: [offer] }, { ...exact, recovery: [heldOutput, heldOutput] }]) {
    hasNot(selected(data), "Review retained evidence"); has(selected(data), "could not confirm");
  }
  const completed = { item_id: exact.lookup_item, repo: heldOutput.repo, program_id: heldOutput.program_id,
    assignment_sha256: heldOutput.assignment_sha256, result_sha256: heldOutput.settlement.result_sha256, finished_at: heldOutput.updated_at };
  const completedInbox = { ...exact, enabled: false, recovery: [], completed_assignment: completed };
  const finished = selected(completedInbox);
  has(finished, "Worker finish recorded"); has(finished, "Review original worker result");
  hasNot(finished, "unavailable for review"); hasNot(finished, "Review retained evidence");
  for (const response of [{ ...completedInbox, recovery: [heldOutput] },
    { ...completedInbox, completed_assignment: { ...completed, item_id: "q-wrong" } },
    { ...completedInbox, completed_assignment: { ...completed, repo: "attacker.test/acme/api" } },
    { ...completedInbox, completed_assignment: { ...completed, result_sha256: "0".repeat(64) } },
    { ...completedInbox, completed_assignment: { ...completed, finished_at: "unknown" } }]) {
    has(selected(response), "could not confirm"); hasNot(selected(response), "Review original worker result");
  }
  hasNot(inbox([], { owner: false, data: completedInbox, lookup: exact.lookup_item }), completed.result_sha256);
  const offered = inbox([], reviewProps);
  has(offered, "Review retained evidence");
  has(offered, "checks signed local evidence when you submit");
  hasNot(offered, "Signed local output available for review");
  hasNot(offered, "Owner recorded existing output");
  hasNot(inbox([], { ...reviewProps, owner: false }), "Review retained evidence");
  hasNot(inbox([], { ...reviewProps, loading: true }), "Review retained evidence");
  hasNot(inbox([], { ...reviewProps, data: { ...heldInbox, recovery_unavailable: true } }), "Review retained evidence");
  hasNot(inbox([], { ...reviewProps, data: { ...heldInbox, offers: [offer] } }), "Review retained evidence");
  hasNot(inbox([], { ...reviewProps, settlementBlocked: new Set([heldOutput.item_id]) }), "Review retained evidence");
  hasNot(inbox([], { ...reviewProps, data: { ...heldInbox, recovery: [] } }), "Review retained evidence");
  const writer = writerFixture.recovery;
  const heldWriter = (row: O) => inbox([], { ...reviewProps, data: { ...heldInbox, recovery: [row] } });
  has(heldWriter(writer), "Review retained evidence");
  for (const row of [
    { ...writer, phase: "unknown" }, { ...writer, phase: "claimed" }, { ...writer, phase: "settled" },
    { ...writer, operator: undefined },
    { ...writer, settlement: { ...writer.settlement, result_sha256: undefined } },
    { ...writer, settlement: { ...writer.settlement, result_sha256: "0".repeat(64) } },
    { ...writer, settlement: { ...writer.settlement, heads_sha256: "0".repeat(64) } },
    { ...writer, settlement: { ...writer.settlement, workspace: { ...writer.settlement.workspace, members: writer.settlement.workspace.members.slice(0, 1) } } },
  ]) hasNot(heldWriter(row), "Review retained evidence");

  const ack = { settled: true as const, item_id: heldOutput.item_id, assignment_sha256: assignment,
    review_sha256: heldOutput.settlement.review_sha256, result_sha256: "2".repeat(64) };
  const calls: string[] = [];
  const checkPin = (id: string, body: { item_id: string; review_sha256: string }) => {
    eq(id, assignment, "exact assignment");
    eq(body, { item_id: ack.item_id, review_sha256: ack.review_sha256 }, "exact settlement body");
  };
  const transport = {
    readInbox: async (item?: string) => { eq(item, ack.item_id, "review the exact queue item"); calls.push("preview"); return exact; },
    settle: async (id: string, body: { item_id: string; review_sha256: string }) => {
      calls.push("write"); checkPin(id, body); throw new Error("lost reply");
    },
    reopen: async (id: string, body: { item_id: string; review_sha256: string }) => {
      calls.push("read"); checkPin(id, body); return ack;
    },
  };
  const receiverOutput = { ...heldOutput, settlement: { ...heldOutput.settlement, receiver } };
  const receiverInbox = { ...exact, recovery: [receiverOutput] };
  has(selected(receiverInbox), "Review retained evidence");
  hasNot(selected({ ...receiverInbox, recovery: [{ ...receiverOutput, settlement: { ...receiverOutput.settlement, heads_sha256: "9".repeat(64) } }] }),
    "Review retained evidence");
  const movedPeer = { ...peer, base_sha: "9".repeat(40), start_sha: "9".repeat(40) };
  const changedRoster = { ...receiverOutput, settlement: { ...receiverOutput.settlement,
    receiver: { ...receiver, members: [members[0]!, movedPeer] as [typeof peer, typeof peer] } } };
  eq(await gp.reconcileGoalSettlement(receiverOutput, false, () => true, () => calls.push("hold"),
    { ...transport, readInbox: async () => { calls.push("preview"); return { ...receiverInbox, recovery: [changedRoster] }; } }),
  "changed", "a changed read-only receiver cannot settle original output");
  eq(calls.splice(0), ["preview"], "changed paired settlement uses readback only");
  const trySettlement = (readOnly: boolean, use = transport, current = () => true) =>
    gp.reconcileGoalSettlement(heldOutput, readOnly, current, () => calls.push("hold"), use);
  eq(await trySettlement(false), "confirmed", "lost response is recovered from exact receipt");
  eq(calls.splice(0), ["preview", "hold", "write", "read"], "only one mutation");
  eq(await trySettlement(true, { ...transport, reopen: async () => { calls.push("read"); return { ...ack, review_sha256: "3".repeat(64) }; } }),
    "unconfirmed", "unrelated receipt stays unconfirmed");
  eq(calls.splice(0), ["read"], "manual recovery never writes");
  eq(await trySettlement(true, { ...transport, reopen: async () => { calls.push("read"); return { ...ack, result_sha256: "3".repeat(64) }; } }),
    "unconfirmed", "a contradictory terminal result cannot settle the observed preview");
  eq(calls.splice(0), ["read"], "contradictory result triggers no mutation");
  eq(await trySettlement(false, { ...transport, readInbox: async () => ({ ...exact, lookup_item: "q-wrong" }) }),
    "changed", "an uncorroborated lookup cannot authorize settlement");
  eq(await trySettlement(false, { ...transport, readInbox: async () => ({ ...exact, recovery: [
    { ...heldOutput, settlement: { ...heldOutput.settlement, integrated_head: "4".repeat(40) } },
  ] }) }), "changed", "stale displayed output cannot authorize a write");
  eq(calls.splice(0), [], "changed review makes neither write nor receipt request");
  eq(await trySettlement(false, transport, () => false), "cancelled", "changed owner view invalidates preflight");
  eq(calls.splice(0), ["preview"], "no mutation after leaving original owner view");

  const planned = { ...recovery, phase: "reconcile" as const, planning_close: {
    review_sha256: ack.review_sha256, start_watch: "rq-20260101000000-abcdef12",
    worker: offer.worker, lease_epoch: 1 as const, plan_revision: revision,
  } };
  const closeInbox = { ...heldInbox, recovery: [planned] };
  const closeProps = { ...reviewProps, data: closeInbox };
  has(inbox([], closeProps), "Review expired plan");
  hasNot(inbox([], closeProps), "Review retained evidence");
  for (const changed of [
    { ...planned, settlement: heldOutput.settlement }, { ...planned, phase: "executing" },
    { ...planned, planning_close: { ...planned.planning_close, start_watch: "<untrusted>" } },
    { ...planned, planning_close: { ...planned.planning_close, review_sha256: "0".repeat(64) } },
  ]) hasNot(inbox([], { ...reviewProps, data: { ...closeInbox, recovery: [changed] } }), "Review expired plan");
  const closed = { closed: true as const, item_id: ack.item_id, assignment_sha256: assignment, review_sha256: ack.review_sha256 };
  const closeTransport = { ...transport, readInbox: async (item?: string) => { eq(item, ack.item_id, "exact planning item"); calls.push("preview"); return { ...exact, ...closeInbox }; },
    reopen: async () => { calls.push("read"); return closed; } };
  eq(await gp.reconcileGoalSettlement(planned, false, () => true, () => calls.push("hold"), closeTransport), "confirmed",
    "a lost closure response reopens exactly that decision");
  eq(calls.splice(0), ["preview", "hold", "write", "read"], "planning closure has only one owner mutation");
  eq(await gp.reconcileGoalSettlement(planned, true, () => true, () => calls.push("hold"), transport), "unconfirmed",
    "a settlement is never a planning closure receipt");
  eq(calls.splice(0), ["read"], "manual planning readback cannot write");
  eq(await gp.reconcileGoalSettlement(planned, false, () => true, () => calls.push("hold"), transport), "changed",
    "an existing output cannot be cancelled as unbuilt");
  eq(calls.splice(0), ["preview"], "the newly available output blocks the mutation");

  const history = { kind: "planning_closure", item_id: closed.item_id, repo: offer.repo, finished_at: at(2),
    program_id: offer.program_id, confirmed: true, assignment_sha256: assignment, review_sha256: closed.review_sha256 };
  const past = (rows: O[], owner = true) => inbox([], { owner, data: { enabled: true, offers: [], recent_decisions: rows } });
  has(past([history]), "Expired plan closed");
  hasNot(past([history]), "Review expired plan");
  hasNot(past([history], false), "Receipt references");
  hasNot(past([history, history]), "Expired plan closed");
  const settled = { ...history, kind: "settlement", result_sha256: ack.result_sha256 };
  has(past([settled]), "Existing output recorded");
  hasNot(past([{ ...settled, result_sha256: "invalid" }]), "Existing output recorded");
  const hidden = past([{ ...settled, confirmed: false }]);
  has(hidden, "Decision unconfirmed"); hasNot(hidden, history.review_sha256); hasNot(hidden, "Open recorded work");
});

await leg("G20 two open goals that change one repository are named; finished work and a goal with no origin are not matched", async () => {
  const { goalOverlaps } = await import(join(CP, "src/server/routes/work.ts"));
  const g = (id: string, bucket: string, origin: string | null, more: string[] = []) => ({ program_id: id, goal: id, bucket, origin, repo: "web", changes_repos: more });
  const got = goalOverlaps([g("a", "running", "Acme/API"), g("b", "needs", "acme/web", ["acme/api"]), g("c", "delivered", "acme/api"), g("d", "running", null), g("e", "running", null)]);
  eq(got, { shared: [{ repo: "acme/api", goals: [{ program_id: "a", goal: "a" }, { program_id: "b", goal: "b" }] }], unread: 2 }, "overlaps");
});
await leg("G8c duplicate goal checkout requires an explicit link before any action", () => {
  const a = { ...G.stopped, repo: "one/web" }, b = { ...G.stopped, repo: "two/web" };
  const dashboard = read(answer([a, b]));
  const bare = one(a, { list: dashboard });
  has(bare, "Choose the goal checkout"); has(bare, "repo=one%2Fweb"); has(bare, "repo=two%2Fweb");
  hasNot(bare, 'data-testid="goal-continue"');
  const exact = one(b, { list: dashboard, repo: "two/web" });
  has(exact, 'data-testid="goal-continue"');
  const mixed = one(a, { list: dashboard, repo: "two/web" });
  hasNot(mixed, 'data-testid="goal-continue"');
  const assignment = { repo: "acme/payments", item_id: "q-9", change_id: "change-payment" };
  const run = { origin_repo: assignment.repo, change_id: assignment.change_id, started_by: "queue:q-9" };
  ok(gp.assignmentRunMatches(assignment, run), "only the exact queue item and repository enable assignment navigation");
  ok(!gp.assignmentRunMatches(assignment, { ...run, started_by: "queue:q-8" }), "a different item is refused");
  ok(!gp.assignmentRunMatches(assignment, { ...run, origin_repo: "other/payments" }), "a different repository is refused");

});

// ---- what the real routes send: a goal's record on disk, read by the real `loki status`, sent by the real route, drawn by the page ----
const ROUTES = join(CP, "src/server/routes/programs.ts");
await leg("G18 a part says where it runs, a part that waits is listed, and each repository says whose turn it is to merge", () => {
  const say = "No live runner has worked on acme/api yet. If none holds it, start one there with loki queue work.";
  const out = goal("g1", { parts: [done("p1", "Store each team's own settings"), part("p3", "Show who joined and when", "running", { where: { say, waits: true, no_runner: true } })] });
  const page = one(out); has(words(block(page, "Parts")), say); has(words(block(page, "Waiting on you")), `Part Show who joined and when: ${say}`); // the phone summary draws only in a browser
  const url = (n: number): string => `https://github.com/acme/r/pull/${n}`, repos = [{ name: ".", parts_done: 1, parts: 1, pull_request: url(1), draft: false }, { name: "acme/api", parts_done: 1, parts: 1, pull_request: url(2), draft: false }];
  const two = goal("g2", { state: "finished", repos, merge_order: [".", "acme/api"] });
  // Finishing a goal proves no merge. The host can already have merged one or all of its pull requests.
  const merged = { prs: { checking: false, states: { [url(1)]: { state: "merged" }, [url(2)]: { state: "merged" } } } };
  const single = one(G.finished, { prs: { checking: false, states: { "https://github.com/acme/docs/pull/31": { state: "merged", checked_at: at(0), merged_at: at(1) } } } });
  has(single, ">View pull request</a>"); hasNot(single, ">Draft</a>"); has(words(single), "Merged");
  const wasDraft = { ...two, repos: [{ ...repos[0]!, draft: true }, repos[1]!] };
  const rows = block(one(wasDraft, merged), "Repositories of this goal");
  has(words(rows), "Merged."); has(rows, ">View pull request</a>"); hasNot(rows, ">Draft</a>"); hasNot(rows, ">Open</a>");
  has(words(block(one(wasDraft, { prs: { checking: false, states: { [url(1)]: { state: "closed" } } } }), "Repositories of this goal")), "Closed without merging.");
  has(words(one(G.finished)), "This goal is finished. Check the pull request on the code host to see whether it merged.");
  has(words(one(two, merged)), "This goal is finished. Check each pull request on the code host to see whether it merged.");
  has(gp.nextOf({ ...two, workspace_checks: { held: "missing proof" } }), "Check the workspace record");
  has(gp.nextOf({ ...G.changed, repos }), "Look at the lines marked Check this");
  has(gp.nextOf({ ...G.finished, pull_request: null }), "Each finished part below carries its own proof.");
  has(words(rows), "Planned merge order"); hasNot(words(rows), "merge and deploy each pull request");
  has(words(one(wasDraft, { prs: { checking: false, states: { [url(1)]: { state: "open" } } } })), "Check whether the pull request is still a draft.");
  const turns = (first: string): string => words(block(one(two, { prs: { checking: false, states: { [url(1)]: { state: first }, [url(2)]: { state: "open" } } } }), "Repositories of this goal"));
  has(turns("open"), "Merge this one now."); has(turns("open"), "Merge after web (this folder)."); has(turns("merged"), "Merged."); has(turns("merged"), "Merge this one now."); hasNot(turns("merged"), "Merge after");
  hasNot(words(one(two)), "Merge this one now.");
  // red when: a finished goal waits for a repository that opened no pull request
  const bare = goal("g3", { state: "finished", repos: [{ ...repos[0]!, pull_request: null }, repos[1]!], merge_order: [".", "acme/api"] });
  const last = words(block(one(bare, { prs: { checking: false, states: { [url(2)]: { state: "open" } } } }), "Repositories of this goal"));
  has(last, "Merge this one now."); hasNot(last, "Merge after");
});
await leg("G19 where a part runs is read from the queue's own row and the runners the Hub knows, held to the caller's organisation", async () => {
  // Red when partWheres skips the runner list (a), reads a held item as waiting for a runner (c), or drops its organisation filter (d).
  const { partWheres } = await import(ROUTES), { actorStore } = await import(join(CP, "src/server/actor.ts"));
  const { db, sqlite } = (await import(join(CP, "src/db/migrate.ts"))).openDb(":memory:"), at = new Date().toISOString();
  const put = (id: string, repo: string, held: string | null): void => void sqlite.query("insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at, org_id, held_reason) values (?, 'start', ?, ?, '{}', 'queued', ?, ?, 'acme', ?)").run(id, repo, `${repo}#1`, at, at, held);
  put("q1", "acme/api", null); put("q2", "acme/web", null); put("q3", "acme/api", "Over the budget.");
  // red when: partWheres counts a computer that only ran acme/web by hand (kind cli) as a runner that takes queued work
  sqlite.query("insert into runners (org_id, id, name, kind, first_seen, last_heard_at) values ('acme', 'c1', 'laptop', 'cli', ?, ?)").run(at, at);
  db.insert((await import(join(CP, "src/db/schema.ts"))).runs).values({ sourceId: "0000000000000002", runId: "r02", orgId: "acme", originRepo: "acme/web", startedAt: at, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
  sqlite.query("insert into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values ('acme', '0000000000000002', 'r02', 'c1', ?)").run(at);
  sqlite.query("insert into runners (org_id, id, name, kind, first_seen, last_heard_at) values ('acme', 'r1.queue', 'build-2', 'queue', ?, ?)").run(at, at);
  db.insert((await import(join(CP, "src/db/schema.ts"))).runs).values({ sourceId: "0000000000000001", runId: "r01", orgId: "acme", originRepo: "acme/api", startedAt: at, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
  sqlite.query("insert into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values ('acme', '0000000000000001', 'r01', 'r1.queue', ?)").run(at);
  const g = { remote_hub: "http://127.0.0.1:1" }, look = (item: string): { say: string; waits: boolean; no_runner?: true } => partWheres(db, sqlite, g, [{ state: "running", remote: { item, attempt: 1 } }])[0];
  const same = (got: unknown, want: unknown, what: string): void => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}`); };
  same(look("q1"), { say: "Waits in the queue for a runner that holds acme/api.", waits: false }, "a live runner holds it");
  same(look("q2"), { say: "No live runner has worked on acme/web yet. If none holds it, start one there with loki queue work.", waits: true, no_runner: true }, "no runner holds it");
  same(look("q3"), { say: "Waits for you on the Hub: Over the budget.", waits: true }, "held for a person");
  same(actorStore.run({ kind: "token", orgId: "other" } as never, () => look("q3")), { say: "Its item is in the queue of another Hub (127.0.0.1:1).", waits: false }, "another organisation reads nothing of the row");
});
if (!existsSync(ROUTES)) console.log("SKIP G17: this tree has no goal routes yet (server/routes/programs.ts)");
else await leg("G17 the real route's answer has every field the fixed data here has, with the words of each promised line, and a stopped goal stays in it", async () => {
  const t = realpathSync(mkdtempSync(join(tmpdir(), "loki-control-goals-real-"))), was = process.env["HOME"];
  try {
    process.env["HOME"] = join(t, "home"); const web = join(t, "web"), bin = join(t, "loki"), LK = join(ROOT, "loki-ts/src"); for (const d of [join(t, "home/.loki/dashboard"), web, join(t, "hub")]) mkdirSync(d, { recursive: true });
    for (const d of [web, join(t, "hub")]) execFileSync("git", ["init", "-q", d]); writeFileSync(join(t, "home/.loki/dashboard/projects.json"), JSON.stringify({ projects: { web: { path: web } } })); writeFileSync(bin, `#!/bin/sh\nexec bun --no-env-file --config=/dev/null "${join(LK, "cli.ts")}" "$@"\n`, { mode: 0o755 });
    const rg = await import(join(LK, "plan/record.ts")), { createApp } = await import(join(CP, "src/server/app.ts")), p = rg.openProgram(web, "Let teams share one account. Owners invite people.");
    rg.addAcceptance(p, 1, [{ text: "Each team sees only its own settings" }, { text: "An owner can invite a person by email" }]); rg.addProgramWave(p, [{ id: "p1", title: "Store each team's own settings", slice: "x" }, { id: "p2", title: "Invite people by email", slice: "x" }]); rg.startPart(p, "p1", { run_id: "e10-p1", worktree: null });
    Object.assign(rg.findPart(p.rec, "p1"), { state: "done", result: { verdict: "VERIFIED", rc: 0, head_sha: null, receipt: ".loki/runs/e10-p1/receipt.json" } }); rg.proveLine(p, p.rec.acceptance[0].id, { part: "p1", receipt: ".loki/runs/e10-p1/receipt.json" }); p.rec.wanted = "running"; rg.writeProgram(p.path, p.rec);
    const outcomeFile = join(t, "outcome.json"), observerKey = "7".repeat(64);
    writeFileSync(outcomeFile, JSON.stringify({ goal_sha256: p.rec.spec_sha256, request_ref: "team-settings",
      owner: "team-access", metric: "wrong_team_reads", baseline: 1, direction: "decrease", target: 0, window_seconds: 60,
      observer: { public_key: observerKey, max_age_s: 120, min_samples: 2, target: "account", environment: "staging" } }), { mode: 0o600 });
    const expectationId = await rg.attachProgramOutcome(web, outcomeFile);
    const app = createApp({ dbPath: join(t, "control.db"), repoDir: join(t, "hub"), answerDir: join(t, "answers"), loopbackOnly: true, startBin: bin }), id = p.rec.spec_sha256.slice(0, 16);
    const call = async (path: string, method = "GET"): Promise<O> => { const a = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) }), { requestIP: () => ({ address: "127.0.0.1" }) }); ok(a.status === 200, `${method} ${path}: ${a.status}`); return (await a.json()) as O; };
    const pin = "1".repeat(64), nextPin = "2".repeat(64), source = "the owner in the Loki Hub";
    const decisionGoal = rg.openProgram(web, "Fixture for plan revision compare and append");
    const currentRevision = (record: typeof decisionGoal.rec) => record.answers.length ? nextPin : pin;
    const commit = (revision: string, words: string, by = source) =>
      rg.recordPlanAnswer(decisionGoal.path, decisionGoal.rec.spec_sha256, revision, words, by, currentRevision);
    eq([commit(nextPin, "go"), commit(pin, "go"), commit(pin, "go"), commit(pin, "change L1: revise"), commit(pin, "go", "other")],
      ["changed", "ok", "same", "changed", "changed"], "one decision per revision with exact lost-reply recovery");
    const recordedGoal = rg.readProgram(web, decisionGoal.rec.goal)!;
    const agreement = { goal_sha256: recordedGoal.rec.spec_sha256, request_ref: "request-8", owner: "operator", metric: "errors",
      baseline: 1, direction: "decrease" as const, target: 0, window_seconds: 1 };
    const sidecar = rg.outcomePath(recordedGoal), agreementId = rg.outcomeId(agreement);
    writeFileSync(sidecar, JSON.stringify({ id: agreementId, expectation: agreement }), { mode: 0o600 });
    const checkpoint = "3".repeat(64);
    const decide = (choice: { outcome?: typeof agreement; outcome_id?: string }) => rg.recordPlanAnswer(recordedGoal.path,
      recordedGoal.rec.spec_sha256, checkpoint, "go", source, () => checkpoint, choice);
    eq([decide({}), decide({ outcome: agreement }), decide({ outcome_id: agreementId }), decide({ outcome_id: agreementId })],
      ["outcome_changed", "outcome_changed", "ok", "same"], "existing agreement requires explicit acknowledgment and disallows repeated paste");
    decisionGoal.rec.complete = true;
    rg.writeProgram(decisionGoal.path, decisionGoal.rec);
    const persistedDecision = rg.readProgram(web, decisionGoal.rec.goal)?.rec.answers;
    eq(persistedDecision?.map(a => [a.text, a.plan_revision]), [["go", pin], ["go", checkpoint]], "a driver write retains the accepted decision and acknowledgment");
    const got = await call(`/v1/programs/${id}`), missing = (want: O, have: O, at: string): string[] => Object.keys(want).filter((k) => !(k in have)).map((k) => `${at}${k}`);
    eq([...missing(G.working, got, ""), ...missing(G.working["acceptance"] as O, got["acceptance"] as O, "acceptance."), ...missing(PARTS[0]!, (got["parts"] as O[])[0]!, "parts[].")], [], "fields the page is drawn from here that the route does not send");
    const outcome = (got.ledger as O).outcome as O;
    eq([got.goal_sha256, outcome.goal_sha256, outcome.id, outcome.observation],
      [p.rec.spec_sha256, p.rec.spec_sha256, expectationId, "pending"], "CLI ledger reaches the exact Hub goal");
    hasNot(JSON.stringify(got), observerKey);
    has(one(got), "Awaiting measurement");
    const b = block(one(got), "The goal, line by line"); has(words(li(b, "Each team sees only its own settings")), "Shown by Store each team's own settings"); has(words(li(b, "An owner can invite a person by email")), "Not shown yet"); // this Loki sends its ledger; the page of a Loki that does not is drawn by the legs above
    await call(`/v1/programs/${id}/stop`, "POST"); for (const g of [((await call("/v1/programs"))["programs"] as O[])[0], await call(`/v1/programs/${id}`)]) eq([g?.["program_id"], g?.["wanted"], g?.["stop_reason"]], [id, "stopped", "stopped by you in the Loki Hub"], "a stopped goal is still there");
    const old = rg.readGoalResume(web, p.rec.goal);
    ok(old, "stopped goal is pinnable");
    eq((await call(`/v1/programs/${id}`)).resume_revision, old!.pin.revision, "detail exposes exact checkout and record revision");
    const attempt = async (resume_goal: unknown): Promise<void> => {
      const response = await app.app.fetch(new Request("http://127.0.0.1/v1/start", {
        method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" },
        body: JSON.stringify({ target: p.rec.goal, repo: "web", program: true, resume_goal }),
      }), { requestIP: () => ({ address: "127.0.0.1" }) });
      eq([response.status, (await response.json() as O).code], [409, "goal_resume_changed"], "changed resume refused at Hub admission");
    };
    const opened = rg.openProgram(web, p.rec.goal, undefined, undefined, old!.pin);
    eq([opened.created, opened.path, opened.rec.waves.length], [false, p.path, p.rec.waves.length],
      "a current pin opens the existing record and preserves its work");
    const afterOpen = rg.readGoalResume(web, p.rec.goal)!;
    const altered = rg.readProgram(web, p.rec.goal)!;
    altered.rec.stop_reason = "changed in the original checkout";
    rg.writeProgram(altered.path, altered.rec);
    await attempt(afterOpen.pin);
    const latest = rg.readGoalResume(web, p.rec.goal)!;
    await attempt({ ...latest.pin, request_ref: "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf" });
    unlinkSync(p.path);
    await attempt(latest.pin);
    try {
      rg.openProgram(web, p.rec.goal, undefined, undefined, latest.pin);
      throw new Error("a pinned continuation was allowed to recreate its record");
    } catch (error) {
      ok(error instanceof rg.ProgramWriteError, "driver record open rejects a removed goal");
    }
    ok(!existsSync(p.path), "a vanished record never becomes a new goal");
    app.close();
  } finally { process.env["HOME"] = was; rmSync(t, { recursive: true, force: true }); }
});

if (existsSync(ROUTES)) await leg("G18 a goal's stopped part is one card with its goal: Needs you, Work and the list by state count it once", async () => {
  const t = realpathSync(mkdtempSync(join(tmpdir(), "loki-control-goals-one-"))), was = process.env["HOME"];
  try {
    process.env["HOME"] = join(t, "home"); const web = join(t, "web"), bin = join(t, "loki"), LK = join(ROOT, "loki-ts/src"); for (const d of [join(t, "home/.loki/dashboard"), web, join(t, "hub")]) mkdirSync(d, { recursive: true });
    for (const d of [web, join(t, "hub")]) execFileSync("git", ["init", "-q", d]); writeFileSync(join(t, "home/.loki/dashboard/projects.json"), JSON.stringify({ projects: { web: { path: web } } })); writeFileSync(bin, `#!/bin/sh\nexec bun --no-env-file --config=/dev/null "${join(LK, "cli.ts")}" "$@"\n`, { mode: 0o755 });
    const rg = await import(join(LK, "plan/record.ts")), { createApp } = await import(join(CP, "src/server/app.ts")), p = rg.openProgram(web, "Let teams share one account.");
    rg.addAcceptance(p, 1, [{ text: "An owner can remove a person" }]); rg.addProgramWave(p, [{ id: "p1", title: "Let an owner remove a person", slice: "x" }]); rg.startPart(p, "p1", { run_id: "e10-p1", worktree: null });
    Object.assign(rg.findPart(p.rec, "p1"), { state: "held", result: { verdict: "NOT_PROVEN", rc: 1, head_sha: null, receipt: ".loki/runs/e10-p1/receipt.json" } }); p.rec.wanted = "held"; rg.writeProgram(p.path, p.rec);
    const app = createApp({ dbPath: join(t, "control.db"), repoDir: join(t, "hub"), answerDir: join(t, "answers"), loopbackOnly: true, startBin: bin }), id = p.rec.spec_sha256.slice(0, 16);
    const call = async (path: string, body?: O): Promise<O> => { const a = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method: body ? "POST" : "GET", headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), { requestIP: () => ({ address: "127.0.0.1" }) }); ok(a.status === 200, `${path}: ${a.status}`); return (await a.json()) as O; };
    const ev = (seq: number, type: string, data: O): O => ({ v: 1, seq, ts: new Date().toISOString(), run: "e10-p1", type, stage: null, data });
    await call("/v1/ingest", { source: "s1", run_id: "e10-p1", events: [ev(0, "run.started", { provider: "claude", model: "haiku", task_source: "text", change_id: `program-${id}` }), ev(1, "run.completed", { verdict: "NOT_PROVEN" })] });
    eq((((await call("/v1/programs"))["programs"] as O[])[0]!)["bucket"], "needs", "the goal waits on a person");
    const needs = await call("/v1/needs"), list = await call("/v1/work"), byState = await call("/v1/work?state=all");
    eq((needs["items"] as O[]).map((n) => n["id"]), [`goal:${id}`], "one card, the goal's");
    eq([needs["total"], (list["counts"] as O)["needs"]], [1, 1], "Needs you and Work");
    eq([(byState["work"] as O[]).length, (byState["states"] as O)["all"], (byState["states"] as O)["waiting"]], [0, 0, 0], "the list by state leaves the part to the goal's row");
    app.close();
  } finally { process.env["HOME"] = was; rmSync(t, { recursive: true, force: true }); }
});

// ---- the whole UI in a real browser ----
const { chromium } = await import(join(CP, "node_modules/playwright-core/index.mjs"));
const launch = async () => { for (const o of [{ channel: "chrome" }, {}]) { try { return await chromium.launch({ ...o, timeout: 20_000 }); } catch { /* try the next one */ } } return null; };
const dir = mkdtempSync(join(tmpdir(), "loki-control-goals-")), shots = process.env["LOKI_GOALS_SHOTS"];
let browser: Awaited<ReturnType<typeof launch>> = null, server: ReturnType<typeof Bun.serve> | null = null;
try {
  browser = await launch();
  if (!browser) console.log(process.env["CI"] ? "FAIL G9 to G16: no Chrome on this machine, and this is CI" : "SKIP G9 to G16: no Chrome on this machine");
  else {
    cpSync(join(UI, "public/fonts"), join(dir, "fonts"), { recursive: true });
    const built = await Bun.build({ entrypoints: [join(UI, "src/main.tsx")], outdir: dir, target: "browser", external: ["/fonts/*"], define: { "process.env.NODE_ENV": '"production"' } });
    ok(built.success, `the UI did not build: ${built.logs.join(" ").slice(0, 300)}`);
    writeFileSync(join(dir, "index.html"), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki Hub</title><link rel="icon" href="data:,"><link rel="stylesheet" href="main.css"></head><body><div id="root"></div><script type="module" src="main.js"></script></body></html>');
    // The stand-in answers as the real routes do (server/routes/programs.ts): a stop is written in the record and the goal stays listed; its driver ends when it ends
    // (ended()); an answer is stored at once, but a status that began before it still lists the question (lag); a start opens the goal a moment later (opening).
    let programs: O[] = [], denied = false, lag = false, opening = 0, localGoalConsent: boolean | undefined;
    let operatorIntake = false, operatorReceipt = "remote", singleGoalObserver: O | null | undefined, singleCheckoutReady = true;
    let dependencyGoalOffer: O | null | undefined;
    let pairedGoalOffer: O | undefined;
    let writerRole: "owner" | "operator" | undefined, rehearsalRead: ((query: URLSearchParams) => unknown) | undefined;
    let assignedWorkRead: ((path: string) => unknown) | undefined;
    let approvalPlan: O | undefined, recoveryRead: O | undefined, requestedRead: ((query: URLSearchParams) => Response) | undefined;
    let completedRead: ((item: string) => Response) | undefined;
    const assignedItem = "q-f367c193-962e-4747-9302-e51a56c23449";
    const assignedOperator = "checkout-operator";
    const fixtureWriters = [
      { alias: ".", host: "github.com", repo: "acme/payments", base_ref: "refs/heads/main", base_sha: "a".repeat(40), start_sha: "a".repeat(40) },
      { alias: "orders", host: "github.com", repo: "acme/orders", base_ref: "refs/heads/main", base_sha: "b".repeat(40), start_sha: "b".repeat(40) },
    ];
    const fixtureWorkspace = { members: fixtureWriters, intake_sha256: "5".repeat(64),
      observer: { observer_sha256: "6".repeat(64), target: "orders", environment: "staging", max_age_s: 90, min_samples: 8 },
      workspace_sha256: createHash("sha256").update(JSON.stringify(["loki.goal.writers/1",
      fixtureWriters.map(m => [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])])).digest("hex") };
    const alter = (id: string, f: (g: O) => O): void => { programs = programs.map((g) => (g["program_id"] === id ? { ...g, ...f(g) } : g)); };
    const ended = (id: string, o: O = {}): void => alter(id, (g) => ({ state: "stopped", opened_by: { ...(g["opened_by"] as O), alive: false }, parts: (g["parts"] as O[]).map((p) => (p["state"] === "running" ? { ...p, note: "its process is gone; loki start here resumes it" } : p)), ...o }));
    const posts: { path: string; body: O }[] = [], says: Record<string, () => Response> = {};
    const EFFECT = "No new part starts. A part that is running now finishes its own work first.";
    const CARD = { summary: ASK.question, choices: ["Yes, keep them", "No, delete them"], details: `${ASK.question} The goal does not say.`, source: "model", decidable: true };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (req) => {
      const u = new URL(req.url), p = u.pathname, json = (b: unknown, status = 200): Response => Response.json(b, { status });
      if (req.method === "POST") {
        posts.push({ path: p, body: (await req.json().catch(() => ({}))) as O }); if (says[p]) return says[p]!();
        const gid = p.split("/")[3]!, sent = posts.at(-1)!.body;
        if (p === "/v1/start" && operatorIntake && sent.local_goal)
          return json({ ok: true, state: "queued", queued: true, item_id: assignedItem, run_id: null, source_id: null, runs: [], poll: "/v1/queue/items/" + assignedItem });
        if (p.endsWith("/answer") && !lag) alter(gid, (g) => ({ questions: (g["questions"] as O[]).filter((q) => q["run_id"] !== sent["run_id"]) }));
        if (p.endsWith("/answer") || p.endsWith("/steer")) return json({ ok: true, applies: "Read before the next round of parts." });
        if (p.endsWith("/stop")) { alter(gid, () => ({ wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" })); return json({ ok: true, effect: EFFECT }); }
        if (p === "/v1/start") { const go = (): void => { const had = programs.find((g) => g["goal"] === sent["target"]); programs = [{ ...G.working, ...had, goal: sent["target"], state: "running", wanted: "running", stop_reason: null, opened_by: G.working["opened_by"] }, ...programs.filter((g) => g !== had)]; }; if (sent["program"]) { if (opening) setTimeout(go, opening); else go(); } return json({ ok: true, state: "running", run_id: "e10-p3", source_id: "0123456789abcdef", pid: 1, command: "start" }); }
        return json({ ok: true, path: "x", resume: "" });
      }
      if (operatorIntake && p === "/v1/whoami") return json({ kind: "user", actor: `user:${assignedOperator}@acme`, user: assignedOperator,
        org: "acme", role: "member", token_id: "test-operator", scopes: ["runs:read","work:start"], held_to: ["acme/payments"] });
      if (operatorIntake && p === "/v1/work/assigned-requests" && requestedRead) return requestedRead(u.searchParams);
      if (writerRole && p === "/v1/whoami") return json(writerRole === "owner"
        ? { kind: "owner", actor: "owner", user: "owner", org: null, role: "owner", token_id: null, scopes: [], held_to: null }
        : { kind: "user", actor: "user:ada@acme", user: "ada", org: "acme", role: "operator", token_id: "writer-operator", scopes: ["runs:read"], held_to: ["acme/payments", "acme/orders"] });
      if (writerRole && p === "/v1/programs/assignments") return writerRole === "owner"
        ? (completedRead && u.searchParams.has("item") ? completedRead(u.searchParams.get("item")!) :
          json({ enabled: true, offers: [], recovery: [recoveryRead ?? writerFixture.recovery] })) : json({ error: "owner only" }, 403);
      if (rehearsalRead && p === "/v1/programs/" + writerFixture.scope.program + "/plan-delivery")
        return writerRole === "owner" ? json(rehearsalRead(u.searchParams)) : json({ error: "owner only" }, 403);
      if (approvalPlan && p === "/v1/programs/" + writerFixture.scope.program + "/plan")
        return writerRole === "owner" ? json(approvalPlan) : json({ error: "owner only" }, 403);
      if (operatorIntake && p === "/v1/goal-options") return json({ operator: assignedOperator, providers: ["claude"],
        destinations: [{ project: "checkout", repo: "acme/payments", ...(pairedGoalOffer ? { receiver: pairedGoalOffer } :
          singleCheckoutReady ? { checkout_ready: true, ...(dependencyGoalOffer === undefined ? { workspace: fixtureWorkspace } : { dependency: dependencyGoalOffer }),
            ...(singleGoalObserver === undefined ? {} : { observer: singleGoalObserver }) }
            : { checkout_ready: false }) }] });
      if (operatorIntake && p.startsWith("/v1/start-receipts/")) {
        const original = posts.find(entry => entry.path === "/v1/start" && entry.body.local_goal);
        return p === "/v1/start-receipts/" + original?.body.request_id
          ? json({ state: "accepted", mode: operatorReceipt, item_id: assignedItem })
          : json({ error: "No start receipt for this sign-in." },404);
      }
      if (denied && p.startsWith("/v1/programs")) return json({ error: "loopback only" }, 403);
      if (p === "/v1/programs") return json({ ...answer(programs.map(placed).map((g) => ({ ...g, parts: (g["parts"] as O[]).map(({ run: _r, ...x }) => x) }))), read_at: new Date().toISOString() });
      if (p.startsWith("/v1/programs/")) { const g = programs.find((x) => x["program_id"] === p.split("/")[3]); return g ? json(placed(g)) : json({ error: "no goal with this id on this machine", code: "program_not_found" }, 404); }
      if (assignedWorkRead) { const found = assignedWorkRead(p); if (found) return json(found); }
      if (p === "/v1/runs/0123456789abcdef/e10-p4") return json({ question: CARD });
      if (p === "/v1/providers") return json({ providers: [{ id: "claude", installed: true }, { id: "opencode", installed: true }] });
      if (p === "/v1/repos") return json({ repos: ["web", "api"], default_repo: "web" });
      if (p === "/v1/work") { const q = Object.fromEntries(u.searchParams); return json({ ...listed(programs, { bucket: q["bucket"], q: q["q"], label: q["label"], repo: q["repo"] }), states: { queued: 0, running: 0, waiting: 0, ready: 0, merged: 0, closed: 0, all: 0 }, caps: { act: !operatorIntake, start: true, queue: operatorIntake, repo_local: null, local_goal_consent: operatorIntake ? false : localGoalConsent, ...(operatorIntake ? { assigned_goals: true, start: true } : {}) } }); }
      if (p === "/v1/pr-state") return json({ states: {}, checking: false });
      if (p === "/v1/stream") return new Response(new ReadableStream({ start() { /* held open: no run changes */ } }), { headers: { "content-type": "text/event-stream" } });
      if (p === "/v1/runs") return json({ runs: [], next_cursor: null });
      if (p === "/health") return json({ version: "0.0.0", installed_version: "0.0.0" });
      if (p.startsWith("/v1/")) return json({ error: "not served by the stand-in" }, 404);
      return new Response(Bun.file(join(dir, p === "/" ? "index.html" : p.slice(1))));
    } });
    const url = `http://127.0.0.1:${server.port}/`, axeSrc = readFileSync(join(CP, "node_modules/axe-core/axe.min.js"), "utf8"), ALL = [G.working, G.finished, G.asking, G.stopped];
    const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 375, height: 812 } } as const;
    const open = async (size: keyof typeof SIZES, scheme: "light" | "dark", hash: string, until: string) => {
      const ctx = await browser!.newContext({ viewport: SIZES[size], colorScheme: scheme, reducedMotion: "reduce" }), page = await ctx.newPage(), errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message)); page.setDefaultTimeout(10_000);
      await page.goto(`${url}#${hash}`); await page.waitForSelector(until, { state: "attached" });
      return { page, errors, close: () => ctx.close() };
    };
    const idOf = (g: O): string => g["program_id"] as string;

    await leg("G9 the New work checkbox sends program: true, and the dialog then leads to All work, where the goal is in every state, and not to the run of one part; without it nothing about a goal is sent", async () => {
      const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      const inParts = page.locator("dialog").getByLabel("Work on it in parts (a long goal)");
      try {
        await page.click('button[aria-label="New work"]'); eq(await page.evaluate("[...document.querySelectorAll('[id]')].map((e) => e.id).filter((id, i, all) => all.indexOf(id) !== i)"), [], "an empty Hub shows the box twice, and every id is still used once, so the dialog's label belongs to the dialog's box");
        await page.fill('dialog textarea', "Let teams share one account"); await page.click('dialog [data-testid=select][aria-label="Where"]'); await page.click('.lk-menu [role^=menuitem]:has-text("web")');
        await inParts.check(); if (shots) await page.screenshot({ path: join(shots, "desktop-light-new-work.png") });
        await page.evaluate(axeSrc); eq(await page.evaluate("axe.run(document.querySelector('dialog')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes[0].html.slice(0, 120)))"), [], "axe on the dialog");
        await page.click('button:text-is("Start the goal")'); eq(await page.getAttribute('dialog a:text-is("Follow it")', "href"), "#work", "where the goal is followed: the one list that holds it while it builds and while its plan waits for a go");
        const { request_id, ...goalBody } = posts.at(-1)!.body;
        ok(typeof request_id === "string" && /^[a-f0-9-]{36}$/i.test(request_id), "goal launch keeps its request identity");
        eq([posts.at(-1)!.path, goalBody], ["/v1/start", { target: "Let teams share one account", repo: "web", program: true }], "what was sent");
        await inParts.check(); await page.fill('dialog textarea', "https://github.com/acme/web/issues/12"); await page.waitForSelector('dialog [role="alert"]:has-text("not as an issue link")'); ok(await page.isDisabled('button:text-is("Start the goal")'), "an issue is not a long goal"); await inParts.uncheck();
        await page.fill('dialog textarea', "Fix the footer"); await page.click('dialog .lk-acts button:text-is("Start")'); await page.waitForFunction("!document.querySelector('dialog textarea').value");
        const { request_id: ordinaryRequest, ...ordinary } = posts.at(-1)!.body;
        ok(typeof ordinaryRequest === "string" && ordinaryRequest !== request_id, "ordinary start has its own identity");
        eq(ordinary, { target: "Fix the footer", repo: "web" }, "an ordinary start");
        await page.setViewportSize(SIZES.phone); if (shots) await page.screenshot({ path: join(shots, "phone-light-new-work.png") });
      } finally { await close(); programs = []; }
    });
    await leg("G9b Tab and Shift+Tab out of an open Select go where they go from the closed one: focus is not lost", async () => {
      const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      const pick = 'dialog [data-testid=select][aria-label="Where"]', at = (): Promise<unknown> => page.evaluate("document.activeElement.outerHTML.slice(0, 200)");
      try {
        await page.click('button[aria-label="New work"]');
        for (const key of ["Tab", "Shift+Tab"]) {
          await page.focus(pick); await page.keyboard.press(key); const closed = await at();
          await page.focus(pick); await page.keyboard.press("Enter"); await page.waitForFunction("(document.activeElement.getAttribute('role') || '').startsWith('menuitem')");
          await page.keyboard.press(key); await page.waitForSelector(".lk-menu", { state: "detached" }); eq(await at(), closed, `${key} from the open menu`);
        }
      } finally { await close(); }
    });
    await leg("G10 axe-core finds nothing on the list with goals in it and on a goal, at desktop width and at 375 px, light and dark, Details closed and open; nothing scrolls sideways", async () => {
      const bad: string[] = [];
      for (const size of ["desktop", "phone"] as const) for (const scheme of ["light", "dark"] as const) for (const [name, hash, ps] of [["list", "all", ALL], ["working", `goal/${idOf(G.working)}`, ALL], ["asking", `goal/${idOf(G.asking)}`, ALL], ["finished", `goal/${idOf(G.finished)}`, ALL], ["stopped", `goal/${idOf(G.stopped)}`, ALL], ["limit", `goal/${idOf(G.capped)}`, [...ALL, G.capped]], ["stopping", `goal/${idOf(G.stopping)}`, [...ALL, G.stopping]], ["none", "home", []]] as const) {
        programs = [...ps];
        const { page, errors, close } = await open(size, scheme, hash, name === 'none' ? '[data-testid=startbox] textarea' : name === 'list' ? '[data-row^="goal:"], [data-testid=list-row]' : name === 'asking' ? '[aria-label="Answers to choose from"]' : '[data-testid=goal-page] h1'), where = `${size} ${scheme} ${name}`;
        try {
          if (shots) {
            await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}.png`) });
            if (name !== "none" && !(name === "list" && size === "phone")) {
              // The desktop list no longer opens a goal alongside its rows.
              const h = await page.locator(name === "list" ? "main" : "[data-testid=goal-page]").evaluate((el) => el.scrollHeight);
              await page.setViewportSize({ width: SIZES[size].width, height: Math.min(4000, h + 130) });
              // Wait for a resized viewport to paint before the browser captures its lower edge.
              await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))");
              await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}-whole.png`) });
              await page.setViewportSize(SIZES[size]);
            }
          }
          await page.evaluate("document.querySelectorAll('details').forEach((d) => { d.open = true; })"); await page.evaluate(axeSrc);
          const found = (await page.evaluate("axe.run(document.querySelector('main')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.html.slice(0, 90) + ' ' + (n.any[0] ? n.any[0].message : '')).join(' | ')))")) as string[];
          bad.push(...found.map((f) => `${where}: ${f}`));
          const wide = await page.evaluate("[document.documentElement, ...document.querySelectorAll('.lk-scroll, .lk-split, .lk-pbody')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth).join()");
          if (wide) bad.push(`${where}: sideways scroll ${wide}`); bad.push(...errors.map((e) => `${where}: page error ${e}`));
        } finally { await close(); }
      }
      if (shots) for (const b of bad) console.error(b);
      ok(bad.length === 0, `${bad.length} findings, the first: ${bad[0]}`);
    });
    await leg("G11 from the keyboard: j steps onto a goal row without opening it, Enter opens it, Escape goes back to the list it came from; on a phone the goal replaces the list and the arrows scroll", async () => {
      programs = [...ALL]; const hash = (p: { evaluate: (f: string) => Promise<unknown> }): Promise<unknown> => p.evaluate("location.hash");
      const { page, close } = await open("desktop", "light", "all", 'main a[href^="#goal/"]');
      try {
        await page.keyboard.press("j"); await page.waitForFunction("(document.activeElement.getAttribute('href') || '').startsWith('#goal/')").catch(async () => { throw new Error(`j did not focus a goal row: active ${await page.evaluate("document.activeElement.outerHTML.slice(0, 120)")}, rows ${await page.evaluate("document.querySelectorAll('tr[data-row]').length")}`); }); eq(await hash(page), "#all", "j only moves the focus onto a goal row");
        await page.keyboard.press("Enter"); await page.waitForSelector('[data-testid=goal-page] h1'); ok(String(await hash(page)).startsWith("#goal/"), "Enter opens it");
        await page.keyboard.press("Escape"); await page.waitForFunction("location.hash === '#all'"); await page.waitForSelector('main a[href^="#goal/"]');
        await page.goto(`${url}#goal/${idOf(G.asking)}`); await page.waitForSelector('[data-testid=goal-page] h1'); await page.keyboard.press("ArrowDown"); eq(await hash(page), `#goal/${idOf(G.asking)}`, "an arrow does not change the goal");
      } finally { await close(); }
    });
    await leg("G12 a question is answered on the page with the run's own offered answers, and a direction is sent; a refusal shows its sentence and keeps the text", async () => {
      programs = [...ALL]; posts.length = 0; const id = idOf(G.asking), { page, close } = await open("desktop", "light", `goal/${id}`, '[aria-label="Answers to choose from"]');
      try {
        await page.click('button:text-is("Write your own answer")'); await page.getByLabel("Your answer").fill("x"); await page.click('[aria-label="Answers to choose from"] button:text-is("Yes, keep them")'); await page.waitForSelector('[data-testid=goal-page] [role="status"]:has-text("Your answer was sent. Read before the next round of parts.")');
        eq(posts, [{ path: `/v1/programs/${id}/answer`, body: { run_id: "e10-p4", text: "Yes, keep them", repo: "api" } }], "the goal's own answer route"); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")'); ok(await page.isVisible('[data-testid=goal-page] [role="status"]:has-text("Your answer was sent.")'), "what became of the answer stays after the question is gone");
        const box = page.getByLabel("Tell it something"), steer = `/v1/programs/${id}/steer`, refusal = "Another run is working in this folder, and it would read this too. Send it when that run ends."; says[steer] = () => Response.json({ error: refusal }, { status: 409 });
        ok(await page.isDisabled('[data-testid=goal-page] button:text-is("Send")'), "nothing to send yet"); await box.fill("Keep the old invoices readable"); await page.click('[data-testid=goal-page] button:text-is("Send")'); await page.waitForSelector(`[data-testid=goal-page] [role="alert"]:has-text("${refusal}")`); eq(await box.inputValue(), "Keep the old invoices readable", "the text is kept");
        delete says[steer]; await page.click('[data-testid=goal-page] button:text-is("Send")'); await page.waitForSelector('[data-testid=goal-step-in] [role="status"]:has-text("Sent. Read before the next round of parts.")'); eq(posts.at(-1), { path: steer, body: { text: "Keep the old invoices readable", repo: "api" } }, "the direction"); eq(await box.inputValue(), "", "the box is empty again");
        let release: () => void = () => undefined; const held = new Promise<void>((done) => { release = done; });
        await page.route((u) => u.pathname === steer, async (route) => { await held; await route.fulfill({ json: { ok: true, applies: "Read before the next round of parts." } }); });
        await box.fill("First thought"); await Promise.all([page.waitForRequest((r) => new URL(r.url()).pathname === steer), page.click('[data-testid=goal-page] button:text-is("Send")')]);
        await box.fill("Second thought"); release(); await page.waitForSelector('[data-testid=goal-step-in] [role="status"]:has-text("Sent.")'); eq(await box.inputValue(), "Second thought", "newer typing is kept");
      } finally { await close(); }
    });
    await leg("G12leave a money limit that cannot be read is refused, never dropped", async () => {
      programs = [G.working]; posts.length = 0; const { page, close } = await open("desktop", "light", `goal/${idOf(G.working)}`, 'button:text-is("Give leave")');
      try {
        await page.click('button:text-is("Give leave")'); await page.getByLabel("Until (date)").fill("2099-01-01");
        const spend = page.getByLabel("Most to spend in dollars (optional)"), give = page.getByRole("button", { name: "Give", exact: true });
        await spend.fill("fifty"); await page.getByText("Write the amount in dollars", { exact: false }).waitFor(); eq(await give.getAttribute("aria-disabled"), "true", "Give is held");
        await spend.fill("$50"); await give.click(); await page.waitForSelector('button:text-is("Give leave")');
        eq(posts.filter((x) => x.path === "/v1/grants").map((x) => x.body["limit_usd"]), [50], "one grant, with the limit");
      } finally { programs = []; await close(); }
    });
    await leg("G18close a re-read on focus keeps the open close review and its typed reason", async () => {
      const { settlement: _withheld, ...original } = writerFixture.recovery;
      writerRole = "owner"; recoveryRead = { ...original, close_without_replay: { item_id: original.item_id, lease_epoch: 1, assignment_sha256: "a".repeat(64), review_sha256: "b".repeat(64),
        worker: null, released_repositories: ["acme/payments"], released_repositories_complete: true, warning: "What the worker did is unknown." } };
      const { page, close } = await open("desktop", "light", "goal/assignments", '[data-testid="goal-assignment-recovery"]');
      try {
        await page.getByRole("button", { name: "Close without replay" }).click();
        const why = page.getByRole("textbox", { name: "Why are you closing it?" }); await why.fill("The machine is gone");
        let reads = 0; page.on("request", (r) => { if (new URL(r.url()).pathname === "/v1/programs/assignments") reads++; });
        await page.evaluate("window.dispatchEvent(new Event('focus'))"); await page.waitForTimeout(300);
        eq([reads, await why.inputValue()], [0, "The machine is gone"], "no read under the open review");
      } finally { recoveryRead = undefined; writerRole = undefined; await close(); }
    });
    await leg("G18mismatch a workspace that cannot be matched closes the dialog, so the reason is seen", async () => {
      const goal_sha256 = "d".repeat(64), request_ref = "req-a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf";
      const offer = { assignment_sha256: "e".repeat(64), repo: "acme/payments", item_id: "q-pay-1", request_ref, operator: "requester", worker: "payments-worker", lease_epoch: 1,
        expires_at: new Date(Date.now() + 600_000).toISOString(), goal: "Fix a wrong payment amount.", provider: "claude", model: "sonnet", program_id: goal_sha256.slice(0, 16), action: "accept",
        workspace: { members: fixtureWriters, workspace_sha256: "9".repeat(64) },
        agreement: { id: "c".repeat(64), goal_sha256, request_ref, owner: "requester", metric: "payment_errors", direction: "decrease", baseline: 1, target: 0, window_seconds: 60 } };
      writerRole = "owner"; posts.length = 0;
      const { page, close } = await open("desktop", "light", "goal/assignments", 'button:text-is("Refresh assignments")');
      try {
        await page.route((u) => u.pathname === "/v1/programs/assignments", (route) => route.fulfill({ json: { enabled: true, offers: [offer] } }));
        await page.click('button:text-is("Refresh assignments")'); await page.getByRole("button", { name: "Review acceptance" }).click();
        await page.getByRole("button", { name: "Accept assignment", exact: true }).click();
        await page.getByText("The workspace references could not be matched.", { exact: false }).waitFor();
        eq([await page.locator("dialog[open]").count(), posts.length], [0, 0], "the message is not behind a dialog, and nothing was sent");
      } finally { writerRole = undefined; await close(); }
    });
    const again = async (page: { click: (q: string) => Promise<unknown>; waitForSelector: (q: string) => Promise<unknown> }): Promise<void> => { await page.click('button:text-is("Refresh"):not([aria-disabled]):not([aria-busy])'); await page.waitForSelector('button:text-is("Refresh"):not([aria-disabled]):not([aria-busy])'); };
    await leg("G13 one answer for a question: its buttons are gone until the machine has read it; the question on screen and a half written answer stay when another question arrives", async () => {
      const q = goal("b2", { goal: "Move the billing code to the new provider", repo: "api", questions: [ASK2] }), id = idOf(q); programs = [q]; posts.length = 0; lag = true;
      const { page, errors, close } = await open("desktop", "light", `goal/${id}`, '[data-testid=goal-page] textarea'), shown = '[data-testid=goal-waiting] p > b';
      try {
        await page.getByLabel("Your answer").fill("English and Sp"); alter(id, () => ({ questions: [ASK, ASK2] })); await again(page); await page.waitForSelector('[data-testid=goal-page] :text("Also waiting")');
        eq([await page.textContent(shown), await page.getByLabel("Your answer").inputValue()], [ASK2.question, "English and Sp"], "nothing moved under the writer's hand");
        await page.click('[data-testid=goal-page] button:text-is("Answer this one")'); await page.waitForSelector('[aria-label="Answers to choose from"]'); eq(await page.textContent(shown), ASK.question, "the other one, when it is asked for"); await page.click(`[data-testid=goal-page] button[aria-label="Answer this one: ${ASK2.question}"]`); eq(await page.getByLabel("Your answer").inputValue(), "English and Sp", "the half written answer is kept");
        await page.click(`[data-testid=goal-page] button[aria-label="Answer this one: ${ASK.question}"]`); await page.click('[aria-label="Answers to choose from"] button:text-is("Yes, keep them")'); await page.waitForSelector('[data-testid=goal-page] :text("You answered: Yes, keep them")'); await again(page);
        eq([await page.textContent(shown), await page.locator('[aria-label="Answers to choose from"], [data-testid=goal-waiting] textarea').count(), posts.length], [ASK.question, 0, 1], "the machine still lists it: nothing to press again"); ok(await page.isVisible('[data-testid=goal-result]:has-text("Waiting for you: 1 question.")'), "only the open one is counted"); if (shots) await page.screenshot({ path: join(shots, "desktop-light-answered.png") });
        alter(id, () => ({ questions: [ASK2] })); await again(page); await page.waitForSelector(`${shown}:has-text("Which languages")`); eq(await page.getByLabel("Your answer").inputValue(), "English and Sp", "the next question, with what was written"); await page.click('button:text-is("Send the answer")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.map((x) => [x.body["run_id"], x.body["text"]]), [["e10-p4", "Yes, keep them"], ["e10-p5", "English and Sp"]], "one answer each"); eq(errors, [], "page errors");
      } finally { lag = false; await close(); }
    });
    await leg("G14 Stop asks once and can be taken back; it says what still runs until that ends, then Continue is there; a stopped goal, also one Loki gave up on, is found again after a reload", async () => {
      programs = [G.working]; posts.length = 0; const id = idOf(G.working), { page, errors, close } = await open("desktop", "light", `goal/${id}`, '[data-testid=goal-page] h1'), focus = (): Promise<unknown> => page.evaluate("document.activeElement.textContent");
      try {
        await page.click('[data-testid=goal-page] button:text-is("Stop")'); await page.waitForSelector("text=A part that is running finishes its own work first."); eq(await page.evaluate("!!document.activeElement.closest('dialog[open]')"), true, "the focus is in the question"); if (shots) await page.screenshot({ path: join(shots, "desktop-light-stop.png") });
        await page.keyboard.press("Escape"); await page.waitForFunction("document.activeElement.textContent === 'Stop'"); eq([posts.length, await page.evaluate("location.hash")], [0, `#goal/${id}`], "taken back: nothing sent, still here");
        await page.keyboard.press("Enter"); await page.click('button:text-is("Stop the goal")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopping. Part 3 of 8 is still running.")'); eq(posts, [{ path: `/v1/programs/${id}/stop`, body: { repo: "web" } }], "one stop");
        eq(await focus(), EFFECT, "the focus is on what the stop does, in the route's words"); eq(await page.locator('button:text-is("Continue")').count(), 0, "not before that part ends"); await again(page); ok(await page.isVisible('[data-testid=goal-result]:has-text("Stopping.")'), "still so after the machine was asked");
        ended(id); await again(page); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped by you.")'); hasNot((await page.textContent('[data-testid=goal-page]'))!, EFFECT); await page.reload(); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped by you.")'); eq(await page.evaluate("location.hash"), `#goal/${id}`, "still here after a reload");
        says["/v1/start"] = () => Response.json({ error: "Loki refused: a run is live in this folder.", code: "cli_refused" }, { status: 409 }); await page.click('button:text-is("Continue")'); await page.waitForSelector('[data-testid=goal-page] [role=alert]:has-text("a run is live in this folder")'); await page.waitForSelector('button:text-is("Continue"):not([aria-disabled]):not([aria-busy])');
        delete says["/v1/start"]; opening = 400; await page.locator('[data-testid=goal-page]').getByLabel("Stop at this cost (USD)").fill("12"); await page.click('summary:text-is("Provider and models")'); await page.locator('[data-testid=goal-page]').getByLabel("Provider").selectOption("claude"); await page.locator('[data-testid=goal-page]').getByLabel("Build model").selectOption("sonnet"); await page.click('button:text-is("Continue")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.at(-1), { path: "/v1/start", body: { target: G.working["goal"], repo: "web", provider: "claude", roles: { dev: "sonnet" }, budget: "12", program: true, resume_goal: { program_id: id, revision: RESUME_REVISION } } }, "the same goal, with what was set"); ok(await page.evaluate("document.activeElement !== document.body"), "the focus is not lost"); eq(errors, [], "page errors");
        programs = [G.stopped]; await page.goto(`${url}#goal/${idOf(G.stopped)}`); await page.reload(); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped: 3 rounds in a row proved nothing new.")'); ok(await page.isVisible('button:text-is("Continue"):not([aria-disabled]):not([aria-busy])'), "one Loki gave up on can be continued");
        denied = true; await page.reload(); await page.waitForSelector('[data-testid=empty]:has-text("open the Hub there")');
      } finally { denied = false; opening = 0; await close(); }
    });
    await leg("G15 a goal held at its spending limit goes on only with a new limit or an explicit no limit, and the request carries it", async () => {
      programs = [G.capped]; posts.length = 0; const { page, close } = await open("phone", "light", `goal/${idOf(G.capped)}`, '[data-testid=goal-page] h1'), box = page.getByLabel("New limit, in USD"), go = page.locator('button:text-is("Continue")');
      try {
        has((await page.textContent('[data-testid=goal-page]'))!, "What was spent under the old limit counts toward the new one"); ok(await go.isDisabled(), "not without a word about the limit"); await box.fill("a lot"); await page.waitForSelector('text=Write the limit as an amount in dollars'); ok(await go.isDisabled(), "not an amount"); await box.fill("7.50"); await go.click(); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.at(-1)!.body, { target: G.capped["goal"], repo: "pay", budget: "7.50", program: true, resume_goal: { program_id: idOf(G.capped), revision: RESUME_REVISION } }, "the new limit"); programs = [G.capped]; await page.reload(); await page.getByLabel("Go on with no limit").check(); await go.click(); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on")'); eq(posts.at(-1)!.body, { target: G.capped["goal"], repo: "pay", program: true, resume_goal: { program_id: idOf(G.capped), revision: RESUME_REVISION } }, "no limit, because a person said so");
      } finally { await close(); }
    });
    await leg("G16 a goal started from the New work dialog shows as a row under Running once Loki has opened it, without a reload", async () => {
      programs = []; opening = 1500; const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      try {
        await page.click('button[aria-label="New work"]'); await page.fill('dialog textarea', "Sell gift cards"); await page.locator("dialog").getByLabel("Work on it in parts (a long goal)").check(); await page.click('button:text-is("Start the goal")'); await page.click('dialog a:text-is("Follow it")');
        await page.waitForSelector('main a[href^="#goal/"]:has-text("Sell gift cards")'); if (shots) await page.screenshot({ path: join(shots, "desktop-light-starting.png") });
      } finally { opening = 0; await close(); }
    });
    await leg("G17 linked and runner goal setup explain different approval behavior before sending", async () => {
      localGoalConsent = true; programs = []; posts.length = 0;
      const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      try {
        await page.click('button[aria-label="New work"]');
        await page.fill('dialog textarea', "Track gift card redemption errors");
        await page.locator("dialog").getByLabel("Work on it in parts (a long goal)").check();
        await page.waitForSelector('dialog button:text-is("Prepare the goal plan")');
        const local = (await page.textContent("dialog"))!;
        has(local, "agree to a success metric"); has(local, "approval has no timeout"); has(local, "opens no pull request automatically");
        await page.locator("dialog").getByLabel("Run the parts on runners").check();
        await page.waitForSelector('dialog button:text-is("Start goal with runners")');
        const runners = (await page.textContent("dialog"))!;
        has(runners, "this Hub’s queue"); hasNot(runners, "approval has no timeout");
        eq(posts.length, 0, "switching setup modes starts nothing");
      } finally { localGoalConsent = undefined; await close(); }
    });
    await leg("G17b operator submits one scoped metric request and recovers only its queued receipt", async () => {
      operatorIntake = true; operatorReceipt = "remote"; programs = []; posts.length = 0;
      const { page, close } = await open("desktop", "light", "all", 'button[aria-label="New work"]');
      const brief = "Check refunds for café orders";
      try {
        await page.click('button[aria-label="New work"]');
        const dialog = page.locator("dialog[open]");
        const assign = dialog.getByLabel("Assign a measurable goal to a local worker");
        await dialog.getByRole("button", { name: "More options" }).click();
        const budget = dialog.getByLabel("Stop at this cost (USD)"), build = dialog.getByLabel("Model for the build");
        await budget.fill("12.50"); await build.selectOption("sonnet");
        await assign.click();
        ok(!await assign.isChecked(), "cost and model overrides keep the composer in ordinary mode");
        eq([await budget.inputValue(),await build.inputValue()],["12.50","sonnet"],"refusing assignment preserves explicit options");
        await dialog.getByText("Clear the cost limit, the provider or model overrides", { exact: false }).waitFor();
        await budget.fill("");
        await assign.click();
        ok(!await assign.isChecked(), "removing the cap leaves the explicit model override protected");
        await build.selectOption("");
        await assign.check();
        const workspace = dialog.getByLabel("Request changes across the declared workspace");
        ok(!await workspace.isChecked(), "the assigned request defaults to one repository");
        await workspace.check();
        await dialog.getByRole("list", { name: "Writable repositories" }).getByText("github.com/acme/orders").waitFor();
        await dialog.locator('[data-testid=select][aria-label="Provider"]').click();
        await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("claude"))').click();
        await dialog.locator("textarea").fill("  " + brief + "  ");
        await dialog.getByLabel("Metric ID").fill("refund_errors");
        await dialog.locator('[data-testid=select][aria-label="Direction"]').click();
        await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("Decrease"))').click();
        await dialog.getByLabel("Baseline").fill("2.5");
        await dialog.getByLabel("Target").fill("3");
        await dialog.getByLabel("Observation window (seconds)").fill("60");
        const submit = dialog.getByRole("button", { name: "Request owner review" });
        ok(await submit.isDisabled(), "an increase cannot satisfy a decrease agreement");
        eq(posts.length,0,"invalid metric sent no write");
        await dialog.getByLabel("Target").fill("0");
        const startPath = url + "v1/start";
        await page.route(startPath, async route => {
          const response = await route.fetch();
          await page.evaluate(() => localStorage.setItem("loki-control-token", "lkt_fixture_scope_changed"));
          await route.fulfill({ response });
        }, { times: 1 });
        await submit.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
        const check = dialog.getByRole("button", { name: "Check request status" });
        await check.waitFor();
        await dialog.locator('button:text-is("Request owner review"):not([aria-busy="true"])').waitFor();
        await page.evaluate(() => localStorage.removeItem("loki-control-token"));
        const { request_id, ...sent } = posts[0]!.body;
        ok(typeof request_id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(request_id), "the operator start has one request UUID");
        eq(posts.map(entry => entry.path),["/v1/start"],"one scoped operator write");
        const local = sent.local_goal as O;
        eq([local.workspace_sha256,local.intake_sha256], [fixtureWorkspace.workspace_sha256,fixtureWorkspace.intake_sha256],
          "explicit writer opt-in pins the displayed roster and Hub policy");
        eq(Object.keys(local).sort(), ["agreement", "intake_sha256", "project", "workspace_sha256"], "no writer paths, observer or caller-supplied roster are sent");
        eq([sent.target,sent.repo,sent.provider,sent.program,local.project],[brief,"acme/payments","claude",true,"checkout"],"the intended destination and provider");
        eq(local.agreement,{ goal_sha256: createHash("sha256").update(brief).digest("hex"), owner: assignedOperator, request_ref: "req-" + request_id,
          metric: "refund_errors", direction: "decrease", baseline: 2.5, target: 0, window_seconds: 60 }, "the agreement binds the exact normalized UTF-8 brief");
        eq(Object.keys(sent).sort(),["local_goal","program","provider","repo","target"],"no checkout, release, budget or observer is sent");
        await Promise.all([page.waitForResponse(r => r.url().endsWith("/v1/start-receipts/" + request_id)), check.click()]);
        await dialog.getByText("The receipt does not identify a queued assignment.", { exact: false }).waitFor();
        ok(await check.isVisible(),"a remote receipt cannot accept an assigned request");
        const rawDraftStored = await page.evaluate(plain => Object.values(localStorage).some(value =>
          value.includes(plain) || value.includes("refund_errors")), brief);
        ok(!rawDraftStored, "scope recovery keeps no brief or metric in local storage");
        await page.reload();
        await page.click('button[aria-label="New work"]');
        await check.waitFor();
        operatorReceipt = "queued";
        const receiptPath = url + "v1/start-receipts/" + request_id;
        await page.route(receiptPath, async route => {
          const response = await route.fetch();
          await page.evaluate(() => localStorage.setItem("loki-control-token", "lkt_fixture_scope_changed"));
          await route.fulfill({ response });
        }, { times: 1 });
        await Promise.all([page.waitForResponse(receiptPath), check.click()]);
        await dialog.locator('button:text-is("Check request status"):not([aria-disabled="true"])').waitFor();
        ok(await check.isVisible(), "a queued response from another current sign-in cannot clear the original reminder");
        await page.evaluate(() => localStorage.removeItem("loki-control-token"));
        await check.click();
        await dialog.getByText(`The Hub accepted queue item ${assignedItem}. Its execution is separate.`, { exact: false }).waitFor();
        eq(posts.length,1,"checking the original receipt never resubmits");
      } finally { operatorIntake = false; operatorReceipt = "remote"; await close(); }
    });
    await leg("G17b2 single-repository observer policy is displayed, freshly pinned and never resent", async () => {
      const observer = { observer_sha256: "7".repeat(64), target: "refunds", environment: "preview", max_age_s: 120, min_samples: 4 };
      operatorIntake = true; operatorReceipt = "queued"; singleGoalObserver = undefined; programs = []; posts.length = 0;
      const { page, close } = await open("phone", "light", "all", 'button[aria-label="New work"]');
      try {
        await page.getByRole("button", { name: "New work" }).click();
        const dialog = page.locator("dialog[open]");
        await dialog.getByRole("button", { name: "More options" }).click();
        await dialog.getByLabel("Assign a measurable goal to a local worker").check();
        const submit = dialog.getByRole("button", { name: "Request owner review" });
        const refresh = dialog.getByRole("button", { name: "Refresh projects" });
        const chooseProvider = async () => {
          await dialog.locator('[data-testid=select][aria-label="Provider"]').click();
          await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("claude"))').click();
        };
        await dialog.getByText("The business outcome will remain unmeasured.", { exact: false }).waitFor();
        await chooseProvider();
        await dialog.locator("textarea").fill("Verify that refunds are correct");
        await dialog.getByLabel("Metric ID").fill("refund_errors");
        await dialog.locator('[data-testid=select][aria-label="Direction"]').click();
        await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("Decrease"))').click();
        await dialog.getByLabel("Baseline").fill("2");
        await dialog.getByLabel("Target").fill("0");
        await dialog.getByLabel("Observation window (seconds)").fill("60");
        singleCheckoutReady = false;
        await submit.press("Enter");
        await dialog.getByText("The Hub checkout changed before submission.", { exact: false }).waitFor();
        eq(posts.length, 0, "checkout loss between review and submit produces no start request");
        await refresh.press("Enter");
        await dialog.getByText("This Hub is not serving the matching checkout.", { exact: false }).waitFor();
        ok(await submit.isDisabled(), "a scoped but unavailable checkout is not actionable");
        eq(await dialog.getByText("The business outcome will remain unmeasured.", { exact: false }).count(), 0,
          "an unavailable checkout cannot be mistaken for an unmeasured destination");
        singleCheckoutReady = true;
        await refresh.press("Enter");
        await chooseProvider();
        singleGoalObserver = null;
        await submit.press("Enter");
        await dialog.getByText("operator, project, workspace or observer changed", { exact: false }).waitFor();
        eq(posts.length, 0, "an unavailable policy cannot silently downgrade the displayed unmeasured request");
        await refresh.press("Enter");
        await dialog.getByText("The observer policy for this repository is unavailable.", { exact: false }).waitFor();
        ok(await submit.isDisabled(), "an explicitly unavailable observer holds the single-repository request");
        singleGoalObserver = observer;
        await refresh.press("Enter");
        await dialog.getByText("Each measurement needs at least 4 samples and stays current for 120 seconds.", { exact: false }).waitFor();
        await dialog.locator("summary").filter({ hasText: "Observer digest" }).press("Enter");
        await dialog.getByText(observer.observer_sha256, { exact: true }).waitFor();
        await chooseProvider();
        singleGoalObserver = { ...observer, max_age_s: 121 };
        await submit.press("Enter");
        await dialog.getByText("operator, project, workspace or observer changed", { exact: false }).waitFor();
        eq(posts.length, 0, "changing metadata with the same digest still requires another review");
        singleGoalObserver = observer;
        await refresh.press("Enter");
        await chooseProvider();
        const confirmed = page.waitForResponse(response => response.url().includes("/v1/start-receipts/"));
        await submit.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
        await confirmed;
        eq(posts.length, 1, "a double click cannot send another assignment");
        const sent = posts[0]!.body.local_goal as O;
        eq([Object.keys(sent).sort(), sent.observer_sha256], [["agreement", "observer_sha256", "project"], observer.observer_sha256],
          "only the reviewed digest accompanies the original single-repository request");
      } finally { operatorIntake = false; operatorReceipt = "remote"; singleGoalObserver = undefined; singleCheckoutReady = true; await close(); }
    });
    await leg("G17b3 assigned read-only peer requires explicit review and the exact current intake", async () => {
      const peer = fixtureWriters[1]!;
      const receiver_sha256 = createHash("sha256").update(JSON.stringify(["loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha])).digest("hex");
      const observer = { observer_sha256: "a".repeat(64), target: "orders", environment: "preview", min_samples: 2, max_age_s: 600 };
      const offer = { receiver_sha256, members: fixtureWriters, intake_sha256: "7".repeat(64), observer };
      operatorIntake = true; operatorReceipt = "queued"; pairedGoalOffer = offer; programs = []; posts.length = 0;
      const { page, close } = await open("phone", "light", "all", 'button[aria-label="New work"]');
      try {
        await page.getByRole("button", { name: "New work" }).click();
        const dialog = page.locator("dialog[open]");
        await dialog.getByRole("button", { name: "More options" }).click();
        await dialog.getByLabel("Assign a measurable goal to a local worker").check();
        const submit = dialog.getByRole("button", { name: "Request owner review" });
        const verifyPeer = dialog.getByLabel("Confirm the writable repository and read-only peer");
        const chooseProvider = async () => {
          await dialog.locator('[data-testid=select][aria-label="Provider"]').click();
          await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("claude"))').click();
        };
        await dialog.getByRole("heading", { name: `${peer.host}/${peer.repo}` }).waitFor();
        await dialog.getByText(peer.start_sha, { exact: true }).waitFor();
        await chooseProvider();
        await dialog.locator("textarea").fill("Verify that refunds match the contract");
        await dialog.getByLabel("Metric ID").fill("refund_errors");
        await dialog.locator('[data-testid=select][aria-label="Direction"]').click();
        await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("Decrease"))').click();
        await dialog.getByLabel("Baseline").fill("2");
        await dialog.getByLabel("Target").fill("0");
        await dialog.getByLabel("Observation window (seconds)").fill("60");
        ok(await submit.isDisabled(), "initial destination selection is no peer consent");
        eq(await dialog.getByLabel("Request changes across the declared workspace").count(), 0, "no writer roster fallback");
        await verifyPeer.check();
        pairedGoalOffer = { ...offer, intake_sha256: "8".repeat(64), observer: { ...observer, observer_sha256: "b".repeat(64), min_samples: 3 } };
        await submit.press("Enter");
        await dialog.getByText("operator, project, workspace or observer changed", { exact: false }).waitFor();
        eq(posts.length, 0, "regranted scope requires a fresh review");
        await dialog.getByRole("button", { name: "Refresh projects" }).press("Enter");
        // the box from before the refresh is still there for a moment: wait for the unchecked one, which a kept consent never becomes
        await verifyPeer.and(page.locator(":not(:checked)")).waitFor();
        ok(!(await verifyPeer.isChecked()), "refresh resets explicit peer consent");
        await dialog.getByText("Each measurement needs at least 3 samples", { exact: false }).waitFor();
        await dialog.getByText("Observer digest", { exact: true }).press("Enter");
        await dialog.getByText("b".repeat(64), { exact: true }).waitFor();
        await verifyPeer.check();
        await chooseProvider();
        const confirmed = page.waitForResponse(response => response.url().includes("/v1/start-receipts/"));
        await submit.press("Enter");
        await confirmed;
        eq(posts.length, 1, "the original confirmed request is submitted once");
        const submitted = posts[0]!.body.local_goal as O;
        eq([Object.keys(submitted).sort(), submitted.receiver_sha256, submitted.intake_sha256],
          [["agreement", "intake_sha256", "project", "receiver_sha256"], receiver_sha256, "8".repeat(64)],
          "only the exact read-only intake pins accompany the agreement");
      } finally { operatorIntake = false; operatorReceipt = "remote"; pairedGoalOffer = undefined; await close(); }
    });
    await leg("G17dependency requires an explicit primary-only review and never falls back to an ordinary goal", async () => {
      const observer = { observer_sha256: "7".repeat(64), target: "refunds", environment: "preview", max_age_s: 120, min_samples: 4 };
      const pin = "8".repeat(64), start = posts.length;
      operatorIntake = true; operatorReceipt = "queued"; programs = []; singleGoalObserver = observer;
      dependencyGoalOffer = { read_only: true, intake_sha256: pin };
      const { page, close } = await open("phone", "light", "all", 'button[aria-label="New work"]');
      try {
        await page.getByRole("button", { name: "New work" }).click();
        const dialog = page.locator("dialog[open]");
        await dialog.getByRole("button", { name: "More options" }).click();
        await dialog.getByLabel("Assign a measurable goal to a local worker").check();
        const confirm = dialog.getByLabel("Confirm primary-only work and the independent read-only check");
        await confirm.waitFor();
        eq(await dialog.getByText(pin, { exact: true }).count(), 0, "the dependency pin is opaque");
        eq(await dialog.getByLabel("Request changes across the declared workspace").count(), 0, "the dependency is not a workspace");
        const submit = dialog.getByRole("button", { name: "Request owner review" });
        const refresh = dialog.getByRole("button", { name: "Refresh projects" });
        const provider = async () => {
          await dialog.locator('[data-testid=select][aria-label="Provider"]').click();
          await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("claude"))').click();
        };
        await provider();
        await dialog.locator("textarea").fill("Verify that refunds match the contract");
        await dialog.getByLabel("Metric ID").fill("refund_errors");
        await dialog.locator('[data-testid=select][aria-label="Direction"]').click();
        await page.locator('.lk-menu [role^=menuitem]:has(span:text-is("Decrease"))').click();
        await dialog.getByLabel("Baseline").fill("2");
        await dialog.getByLabel("Target").fill("0");
        await dialog.getByLabel("Observation window (seconds)").fill("60");
        ok(await submit.isDisabled(), "primary-only intent requires explicit consent");
        await confirm.check();
        dependencyGoalOffer = undefined;
        await submit.press("Enter");
        await dialog.getByText("The independent read-only check changed before submission.", { exact: false }).waitFor();
        eq(posts.length, start, "removing the dependency before submit sends no request");
        await refresh.press("Enter");
        await dialog.getByText("The Hub could not confirm the independent read-only check.", { exact: false }).waitFor();
        ok(await submit.isDisabled(), "refresh cannot silently strip a reviewed dependency");
        dependencyGoalOffer = { read_only: true, intake_sha256: pin };
        await refresh.press("Enter");
        await confirm.waitFor();
        ok(!(await confirm.isChecked()), "new readback needs fresh consent");
        await confirm.check(); await provider();
        const receipt = page.waitForResponse(response => response.url().includes("/v1/start-receipts/"));
        await submit.press("Enter");
        await receipt;
        const sent = posts[start]!.body.local_goal as O;
        eq([posts.length - start, Object.keys(sent).sort(), sent.dependency_sha256, sent.observer_sha256],
          [1, ["agreement", "dependency_sha256", "observer_sha256", "project"], pin, observer.observer_sha256],
          "only the primary agreement and opaque dependency and observer pins are sent");
      } finally { dependencyGoalOffer = undefined; singleGoalObserver = undefined; operatorIntake = false; operatorReceipt = "remote"; await close(); }
    });
    await leg("G18approval the owner deep link reopens only the original historical approval", async () => {
      const { goal, work } = writerFixture;
      const { agreement } = writerObservation(NOW);
      const revision = "b".repeat(64);
      // The route's canonical repository and the Hub's local checkout label
      // can legitimately differ. The pin must bind both to the same record.
      const historical = { ...goal, repo: "checkout-payments", hub_request: undefined, request_unavailable: true,
        assignment_work: { ...work, agreement, approval_history: { state: "retained", revision, outcome_id: agreement.id } } };
      const link = (repo: string, pin: string) => `goal/${idOf(goal)}?repo=${encodeURIComponent(repo)}&assignment=${pin}`;
      const exact = link(work.repo, work.assignment_sha256), wrong = link(work.repo, "9".repeat(64));
      const writes = posts.length;
      programs = [historical]; writerRole = "owner";
      try {
        const { page, close } = await open("phone", "light", exact, '[aria-label="Past plan approval"]');
        let release: (() => void) | undefined;
        try {
          const approval = page.getByRole("region", { name: "Past plan approval" });
          const noAction = async () => {
            for (const name of ["Go", "Record approval receipt", "Continue local goal", "Review local targets", "Rehearse staging"])
              eq(await page.getByRole("button", { name, exact: true }).count(), 0, `${name} is unavailable in this view`);
            eq(posts.length, writes, "approval history never submits a write");
          };
          await approval.getByText("The original worker lease ended.", { exact: false }).waitFor();
          await approval.getByText("View approval references").click();
          await approval.getByText(revision, { exact: true }).waitFor();
          await noAction();
          const hold = new Promise<void>(resolve => { release = resolve; });
          const pinnedRead = (url: URL) => url.pathname === "/v1/programs/" + idOf(goal) &&
            url.searchParams.get("repo") === work.repo && url.searchParams.get("assignment") === work.assignment_sha256;
          await page.route(pinnedRead, async route => {
            await hold;
            await route.fulfill({ json: placed(historical) });
          }, { times: 1 });
          await Promise.all([page.waitForRequest(r => pinnedRead(new URL(r.url()))), page.getByRole("button", { name: "Refresh", exact: true }).click()]);
          await approval.waitFor({ state: "hidden" });
          await noAction();
          await page.evaluate(hash => { location.hash = hash; }, "#" + wrong);
          const error = page.getByText("The Hub could not confirm the original assigned goal.", { exact: true });
          await error.waitFor();
          const late = page.waitForResponse(r => pinnedRead(new URL(r.url())));
          release?.();
          await late;
          await error.waitFor();
          eq(await approval.count(), 0, "a late response for the old assignment cannot reveal history on the new link");
          await noAction();
          const wrongRepo = "acme/another-checkout";
          await Promise.all([page.waitForResponse(r => new URL(r.url()).searchParams.get("repo") === wrongRepo),
            page.evaluate(hash => { location.hash = hash; }, "#" + link(wrongRepo, work.assignment_sha256))]);
          await error.waitFor();
          eq(await approval.count(), 0, "the right assignment digest cannot authorize another checkout");
          await noAction();
          programs = [{ ...historical, fresh: false }];
          await Promise.all([page.waitForResponse(r => pinnedRead(new URL(r.url()))),
            page.evaluate(hash => { location.hash = hash; }, "#" + exact)]);
          await error.waitFor();
          eq(await approval.count(), 0, "an exact but stale read has no approval display");
          await noAction();
        } finally { release?.(); await close(); }
        programs = [historical]; writerRole = "operator";
        const operator = await open("desktop", "light", exact, '[data-testid="goal-page"]');
        try {
          await operator.page.getByText("The Hub could not confirm the original assigned goal.", { exact: true }).waitFor();
          eq(await operator.page.getByRole("region", { name: "Past plan approval" }).count(), 0, "operator receives no owner approval history");
          eq(posts.length, writes, "cross-context views do not submit requests");
        } finally { await operator.close(); }
      } finally { programs = []; writerRole = undefined; }
    });
    await leg("G18consent a receiver change or pending goal refresh blocks receipt recording", async () => {
      const { goal, work } = writerFixture, { agreement } = writerObservation(NOW);
      const receiver_sha256 = "c".repeat(64), revision = "b".repeat(64);
      const request = { ...goal.hub_request, assignment: { ...goal.hub_request.assignment, workspace_sha256: undefined, receiver_sha256 } };
      const assignment_work = { ...work, workspace_sha256: undefined, state: "leased", progress: undefined, agreement };
      const active = { ...goal, state: "running", wanted: "running", hub_request: request, hub_consent: "unconfirmed",
        assignment_work, workspace_checks: undefined, plan_waits: false };
      const pending = { program_id: idOf(goal), goal_sha256: goal.goal_sha256, text: "Review the linked checkout.", lines: [], how: [],
        shown: { at: at(1), on: "record", waits: true, until: null }, waiting: false, revision: null, hub_request: request,
        assignment_work, outcome_state: "confirmed", outcome: agreement,
        decision_readback: { state: "pending_retention", item_id: work.item_id, operator: work.operator, request_ref: work.request_ref,
          assignment_sha256: work.assignment_sha256, revision, outcome_id: agreement.id } };
      approvalPlan = { ...pending, hub_request: { ...request, assignment: { ...request.assignment, receiver_sha256: "d".repeat(64) } } };
      programs = [active]; writerRole = "owner";
      const writes = posts.length;
      const { page, close } = await open("desktop", "light", `goal/${idOf(goal)}?repo=${encodeURIComponent(work.repo)}`, '[data-testid="goal-plan"]');
      let releasePlan: (() => void) | undefined, releaseGoal: (() => void) | undefined;
      try {
        await page.getByText("The plan, request or signed-in account changed.", { exact: false }).waitFor();
        const record = page.getByRole("button", { name: "Record approval receipt", exact: true });
        eq(await record.count(), 0, "a different receiver does not inherit pending consent");
        approvalPlan = pending;
        await page.getByRole("button", { name: "Try again", exact: true }).click();
        await record.waitFor();
        const planPath = (url: URL) => url.pathname === `/v1/programs/${idOf(goal)}/plan`;
        const goalPath = (url: URL) => url.pathname === `/v1/programs/${idOf(goal)}`;
        const planHold = new Promise<void>(resolve => { releasePlan = resolve; });
        const goalHold = new Promise<void>(resolve => { releaseGoal = resolve; });
        await page.route(planPath, async route => { await planHold; await route.fulfill({ json: pending }); }, { times: 1 });
        await page.route(goalPath, async route => { await goalHold; await route.fulfill({ json: placed(active) }); }, { times: 1 });
        await Promise.all([page.waitForRequest(r => planPath(new URL(r.url()))), record.click()]);
        await Promise.all([page.waitForRequest(r => goalPath(new URL(r.url()))), page.getByRole("button", { name: "Refresh", exact: true }).click()]);
        await page.getByText("Refreshing goal and permissions. Actions are paused.", { exact: true }).waitFor();
        const readback = page.waitForResponse(r => planPath(new URL(r.url())));
        releasePlan?.();
        await readback;
        await page.waitForFunction(() => !document.querySelector('[data-testid="goal-plan"] button[aria-busy="true"]'));
        eq(posts.length, writes, "a delayed receipt response cannot write during goal refresh");
      } finally {
        releasePlan?.(); releaseGoal?.(); approvalPlan = undefined; programs = []; writerRole = undefined; await close();
      }
    });
    await leg("G18go an ambiguous Go holds the old plan through polling and leaves keyboard focus in the decision", async () => {
      const active = { ...G.working, plan_waits: true }, id = idOf(active), planPath = `/v1/programs/${id}/plan`;
      const plan = { program_id: id, goal_sha256: "a".repeat(64), text: "Review the change.",
        lines: [{ id: "L1", text: "Keep the invoice format", state: "open" }], shown: { at: at(1), on: "record", waits: true, until: null },
        waiting: true, revision: "b".repeat(64), outcome_state: "absent", how: ["go"] };
      programs = [active];
      const ctx = await browser!.newContext({ viewport: SIZES.phone, reducedMotion: "reduce" }), page = await ctx.newPage();
      let postCount = 0, readCount = 0, checking = false;
      let lostReply!: () => void, accessReply!: () => void;
      const pendingPost = new Promise<void>(resolve => { lostReply = resolve; });
      const pendingAccess = new Promise<void>(resolve => { accessReply = resolve; });
      await page.route(u => u.pathname === planPath, async route => {
        if (route.request().method() === "POST") {
          postCount++;
          await pendingPost;
          return route.fulfill({ status: 502, json: { error: "Approval response was lost." } });
        }
        readCount++;
        if (checking) {
          await pendingAccess;
          return route.fulfill({ status: 403, json: { error: "Plan access changed." } });
        }
        return route.fulfill({ json: plan });
      });
      try {
        await page.clock.install();
        await page.goto(`${url}#goal/${id}`);
        const go = page.getByRole("button", { name: "Go", exact: true });
        await go.waitFor();
        const define = page.getByRole("button", { name: "Define success" });
        await define.press("Enter");
        await page.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
        eq(await page.getByRole("heading", { name: "Success agreement" }).evaluate(el => el === document.activeElement), true,
          "cancelling the draft restores focus to its section");
        await Promise.all([page.waitForRequest(r => new URL(r.url()).pathname === planPath && r.method() === "POST"), go.press("Enter")]);
        const readsBeforePoll = readCount;
        await page.clock.runFor(6_000);
        eq([await go.count(), readCount, postCount], [0, readsBeforePoll, 1], "polling cannot reinstate a plan while Go is pending");
        checking = true;
        const refresh = page.waitForRequest(r => new URL(r.url()).pathname === planPath && r.method() === "GET");
        lostReply();
        await refresh;
        eq(await go.count(), 0, "an ambiguous response keeps Go held while exact readback is pending");
        accessReply();
        await page.getByRole("button", { name: "Check plan access again" }).waitFor();
        eq(await page.getByRole("group", { name: "Plan decision" }).evaluate(el => el === document.activeElement), true,
          "plan access loss keeps focus on the decision");
        eq(postCount, 1, "a denied readback never repeats approval");
      } finally { lostReply(); accessReply(); programs = []; await ctx.close(); }
    });
    await leg("G18loss the exact original queue read stays read-only across expiry, refusal and a mismatched response", async () => {
      const { settlement: _withheld, ...original } = writerFixture.recovery;
      const writes = posts.length;
      writerRole = "owner"; recoveryRead = original;
      const view = await open("phone", "light", "goal/assignments", '[data-testid="goal-assignment-recovery"]');
      const { page } = view;
      try {
        let state: "expired" | "refused" | "wrong" | "done" = "expired", reads = 0;
        await page.route(`**/v1/queue/items/${original.item_id}`, route => {
          reads++;
          eq(route.request().method(), "GET", "queue readback uses GET only");
          return state === "refused" ? route.fulfill({ status: 403, json: {} }) : route.fulfill({ json: {
            item: { id: original.item_id, kind: "goal", repo: state === "wrong" ? "another/repo" : original.repo,
              state: state === "done" ? "done" : "leased", lease_expires_at: new Date(Date.now() - 1000).toISOString(),
              request: { by: original.operator, local_goal: { invocation: original.request_ref!.slice(4) } } },
            offline_pair: { state: "settled", item_id: original.item_id },
          } });
        });
        const card = page.locator('[data-testid="goal-assignment-recovery"]'), read = card.getByRole("button", { name: "Check original queue item" });
        await read.press("Enter");
        await card.getByText("The original worker’s lease expired.", { exact: false }).waitFor();
        state = "wrong";
        await read.press("Enter");
        await card.getByText("The Hub could not confirm this queue item.", { exact: false }).waitFor();
        eq(await card.getByText("The original worker’s lease expired.", { exact: false }).count(), 0, "a mismatched read clears earlier expiry evidence");
        state = "done";
        await read.press("Enter");
        await card.getByText("The queue marked the item done.", { exact: false }).waitFor();
        eq(await card.getByText("Owner recorded existing output", { exact: false }).count(), 0, "queue state cannot stand in for a retained owner receipt");
        state = "refused";
        await read.press("Enter");
        await card.getByText("The Hub could not confirm this queue item.", { exact: false }).waitFor();
        eq(await card.getByText("The queue marked the item done.", { exact: false }).count(), 0, "denial removes the old queue facts");
        eq([reads, posts.length], [4, writes], "only four requested reads, with no settle, continue or retry write");
      } finally { recoveryRead = undefined; writerRole = undefined; await view.close(); }
    });
    await leg("G18finish owner exact-item search opens only the original committed worker receipt", async () => {
      const { goal } = singleRehearsalFixture(Date.now()), work = goal.assignment_work;
      const completed_assignment = { item_id: work.item_id, repo: work.repo, program_id: goal.program_id,
        assignment_sha256: work.assignment_sha256, result_sha256: work.progress.result_sha256, finished_at: work.progress.updated_at };
      const address = "goal/assignments?item=" + work.item_id;
      const writes = posts.length;
      writerRole = "owner"; programs = [goal];
      completedRead = item => Response.json({ lookup_item: item, enabled: false, offers: [], recovery: [], recent_decisions: [], completed_assignment });
      const view = await open("phone", "light", address, '[data-testid="goal-completed-assignment"]');
      const { page } = view;
      try {
        await page.getByRole("heading", { name: "Worker finish recorded" }).waitFor();
        const follow = page.getByRole("link", { name: "Review original worker result" });
        const target = new URL((await follow.getAttribute("href"))!, url);
        const q = new URLSearchParams(target.hash.split("?")[1]);
        eq([q.get("repo"), q.get("assignment"), q.get("finished-item"), q.get("finished-result")],
          [work.repo, work.assignment_sha256, work.item_id, work.progress.result_sha256], "source link carries exact finish identity");
        await follow.press("Enter");
        await page.getByText("Retained worker receipt", { exact: true }).waitFor();
        eq(await page.getByRole("heading", { name: "Assigned work", exact: true }).evaluate(el => el === document.activeElement),
          true, "keyboard navigation focuses the assigned work section");
        q.set("finished-result", "9".repeat(64));
        await page.goto(`${url}#goal/${goal.program_id}?${q}`);
        await page.getByText("The Hub could not confirm the original worker result.", { exact: true }).waitFor();
        eq(await page.getByText("Retained worker receipt", { exact: true }).count(), 0, "another result cannot reuse the displayed receipt");
        completedRead = () => Response.json({ error: "owner only" }, { status: 403 });
        await page.goto(`${url}#${address}`);
        await page.getByText("The Hub could not confirm current worker assignments.", { exact: true }).waitFor();
        eq([await follow.count(), posts.length], [0, writes], "scope loss removes the old link without any write");
      } finally { programs = []; completedRead = undefined; writerRole = undefined; await view.close(); }
    });
    await leg("G18outputhold the owner can inspect the original paired assignment without replay or settlement", async () => {
      const { settlement, ...original } = writerFixture.recovery;
      const members = settlement.workspace.members, peer = members[1]!;
      const receiver = { members, receiver_sha256: createHash("sha256").update(JSON.stringify([
        "loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha,
      ])).digest("hex") };
      const output_hold = { reason: "missing_authorized_output", disposition: "reconcile_without_replay",
        worker: settlement.worker, lease_epoch: 1, plan_revision: settlement.plan_revision,
        resume_watch: "rq-20261219100200-a2b3c4d5", receiver };
      const writes = posts.length;
      writerRole = "owner"; recoveryRead = { ...original, output_hold };
      const view = await open("phone", "light", "goal/assignments", '[data-testid="goal-assignment-recovery"]');
      const { page } = view;
      try {
        const card = page.getByRole("region", { name: "Trusted worker output is missing" });
        const pair = card.getByRole("region", { name: "Paired repositories" });
        await pair.getByText("Read-only for integration proof", { exact: false }).waitFor();
        await pair.getByText("github.com/acme/orders", { exact: true }).waitFor();
        await card.getByText("Retained program references", { exact: true }).press("Enter");
        await card.getByText(original.assignment_sha256, { exact: true }).waitFor();
        await card.getByText(output_hold.resume_watch, { exact: true }).waitFor();
        eq(await page.getByRole("button", { name: /Review retained evidence|Review expired plan|Review continuation|Check original queue item/ }).count(),
          0, "missing output offers no settlement, closure, continuation or misleading result readback");
        const check = card.getByRole("button", { name: "Check original evidence", exact: true });
        let deny = false, reads = 0;
        const checkPath = (url: URL) => url.pathname === "/v1/queue/items/" + original.item_id;
        await page.route(checkPath, route => {
          reads++;
          eq([route.request().method(), new URL(route.request().url()).searchParams.get("goal_evidence")],
            ["GET", original.assignment_sha256], "diagnostic reads the original assignment only");
          return deny ? route.fulfill({ status: 403, json: {} }) : route.fulfill({ json: {
            goal_output_evidence: { state: "local_only", item_id: original.item_id, assignment_sha256: original.assignment_sha256,
              plan_revision: output_hold.plan_revision, resume_watch: output_hold.resume_watch, receiver_sha256: receiver.receiver_sha256 },
          } });
        });
        await check.press("Enter");
        const localOnly = card.getByText("The local seal matches this assignment.", { exact: false });
        await localOnly.waitFor();
        deny = true;
        await check.press("Enter");
        await card.getByText("The original held evidence is unavailable.", { exact: false }).waitFor();
        eq([await localOnly.count(), reads], [0, 2], "a denied refresh clears old local-only evidence and never retries");
        const refresh = page.getByRole("button", { name: "Refresh assignments", exact: true });
        recoveryRead = { ...original, output_hold, settlement };
        await refresh.press("Enter");
        await page.getByText("Some retained records could not be matched.", { exact: false }).waitFor();
        eq([await card.count(), await page.getByRole("button", { name: "Review retained evidence" }).count()],
          [0, 0], "a contradictory result and hold hides both and cannot settle");
        recoveryRead = { ...original, output_hold: { ...output_hold, receiver: { ...receiver, receiver_sha256: "d".repeat(64) } } };
        await refresh.press("Enter");
        await card.getByText("The receiver references could not be confirmed.", { exact: false }).waitFor();
        eq([await pair.count(), await check.count(), posts.length], [0, 0, writes], "a mismatched peer stays hidden and recovery sends no writes");
      } finally { recoveryRead = undefined; writerRole = undefined; await view.close(); }
    });
    await leg("G18request an operator sees dated historical rehearsal evidence and loses it on a denied refresh", async () => {
      const row = requesterHistoryFixture(Date.now());
      const start = posts.length;
      operatorIntake = true;
      requestedRead = () => Response.json({ requests: [row], limited: false });
      const address = "work?" + new URLSearchParams({ requests: "1", item: row.item_id, request: row.request_ref });
      const view = await open("phone", "light", address, 'h1:text-is("Original goal request")');
      try {
        const { page } = view, evidence = page.getByRole("region", { name: "Last observed local rehearsal" });
        await page.getByText("Worker result recorded.", { exact: false }).waitFor();
        await evidence.getByText("Met the agreed target in staging.", { exact: false }).waitFor();
        await evidence.getByText("Its freshness window elapsed", { exact: false }).waitFor();
        await evidence.getByText("Earlier missed windows on this rehearsal", { exact: false }).waitFor();
        await evidence.getByText("Local rehearsal timeline", { exact: true }).press("Enter");
        await evidence.getByText("A fresh independent window confirmed the local target was restored", { exact: false }).waitFor();
        await evidence.getByText(row.rehearsal_evidence.incident.repair_sha256, { exact: true }).waitFor();
        await evidence.getByText("Local rehearsal timeline", { exact: true }).press("Enter");
        await evidence.getByText("Signed evidence reference", { exact: true }).press("Enter");
        await evidence.locator("details[open]").getByText(row.outcome_history.evidence_sha256, { exact: true }).waitFor();
        eq(await evidence.getByText("recovered", { exact: false }).count(), 0, "historical passage after a miss does not prove recovery");
        const link = page.getByRole("link", { name: "Open request evidence in Learning" });
        await link.press("Enter");
        const learning = page.getByRole("region", { name: "Original request learning" });
        await learning.getByText("Met the agreed target in staging.", { exact: false }).waitFor();
        await learning.getByText("Local rehearsal timeline", { exact: true }).press("Enter");
        await learning.getByText("A fresh independent window confirmed the local target was restored", { exact: false }).waitFor();
        requestedRead = () => Response.json({ requests: [{ ...row, repo_key: "github.enterprise.test:9443/" + row.repo }], limited: false });
        const refreshLearning = page.getByRole("button", { name: "Refresh requests" });
        await refreshLearning.press("Enter");
        await learning.getByText("This link could not confirm the original request and evidence", { exact: false }).waitFor();
        eq(await refreshLearning.evaluate(el => el === document.activeElement), true, "a readback holds keyboard focus on Refresh");
        eq(await evidence.count(), 0, "the same slug and request on a different host cannot reuse the Learning link");
        requestedRead = () => Response.json({ error: "revoked" }, { status: 403 });
        await page.getByRole("button", { name: "Refresh requests" }).press("Enter");
        await page.getByText("The Hub could not confirm this request with your current access.", { exact: false }).waitFor();
        eq([await evidence.count(), await page.getByText(row.title, { exact: true }).count(), posts.length], [0, 0, start],
          "a denied refresh removes historical evidence and writes nothing");
      } finally { requestedRead = undefined; operatorIntake = false; await view.close(); }
    });
    await leg("G18delivery the requester sees the original local receipts before any measurement", async () => {
      const { outcome_history: _past, rehearsal_evidence: _timeline, ...row } = requesterHistoryFixture(Date.now());
      const rehearsal_delivery = { scope: "rehearsal", item_id: row.item_id, request_ref: row.request_ref,
        agreement_sha256: row.agreement_sha256,
        stages: [{ environment: "preview", recorded_at: new Date(Date.now() - 2000).toISOString(), receipt_sha256: "b".repeat(64) }] };
      const start = posts.length;
      operatorIntake = true;
      requestedRead = () => Response.json({ requests: [{ ...row, rehearsal_delivery }], limited: false });
      const address = "work?" + new URLSearchParams({ requests: "1", item: row.item_id, request: row.request_ref });
      const view = await open("phone", "light", address, 'h1:text-is("Original goal request")');
      try {
        const { page } = view, delivery = page.getByRole("region", { name: "Local delivery receipts" });
        await delivery.getByText("No signed outcome is confirmed for this request yet.", { exact: false }).waitFor();
        await delivery.getByText("Current serving state and production delivery are unconfirmed", { exact: false }).waitFor();
        await delivery.getByText("Receipt reference for preview").press("Enter");
        await delivery.getByText(rehearsal_delivery.stages[0]!.receipt_sha256, { exact: true }).waitFor();
        eq(await page.getByRole("link", { name: "Open request evidence in Learning" }).count(), 0, "delivery alone supplies no learning observation");
        requestedRead = () => Response.json({ requests: [{ ...row,
          rehearsal_delivery: { ...rehearsal_delivery, agreement_sha256: "9".repeat(64) } }], limited: false });
        await page.getByRole("button", { name: "Refresh requests" }).press("Enter");
        await page.getByText("The Hub could not confirm rehearsal delivery for this request.", { exact: false }).waitFor();
        eq([await delivery.count(), posts.length], [0, start], "a mismatched receipt clears old evidence without writes");
      } finally { requestedRead = undefined; operatorIntake = false; await view.close(); }
    });
    await leg("G18peer requester reopens only the exact read-only receiver and clears disputed evidence", async () => {
      const { outcome_history: _past, rehearsal_evidence: _stage, ...source } = requesterHistoryFixture(Date.now());
      const [home, peer] = fixtureWriters;
      if (!home || !peer) throw new Error("receiver fixture needs both repositories");
      const receiver = { members: fixtureWriters, receiver_sha256: createHash("sha256").update(JSON.stringify([
        "loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha,
      ])).digest("hex") };
      const row = { ...source, repo: home.repo, repo_key: home.host + "/" + home.repo, observer_configured: false, receiver };
      const start = posts.length;
      operatorIntake = true;
      requestedRead = () => Response.json({ requests: [row], limited: false });
      const address = "work?" + new URLSearchParams({ requests: "1", item: row.item_id, request: row.request_ref });
      const view = await open("phone", "light", address, 'h1:text-is("Original goal request")');
      try {
        const { page } = view, scope = page.getByRole("region", { name: "Original repository scope" });
        const refresh = page.getByRole("button", { name: "Refresh requests" });
        await scope.getByText("Read-only for integration proof", { exact: true }).waitFor();
        await scope.getByText(peer.host + "/" + peer.repo, { exact: true }).waitFor();
        await scope.getByText(peer.start_sha, { exact: true }).waitFor();
        await scope.getByText("Receiver reference", { exact: true }).press("Enter");
        await scope.getByText(receiver.receiver_sha256, { exact: true }).waitFor();
        eq(await page.getByRole("link", { name: "Open request evidence in Learning" }).count(), 0, "no inferred delivery evidence");
        requestedRead = () => Response.json({ requests: [{ ...row, phase: "reconcile", receiver: null }], limited: false });
        await refresh.press("Enter");
        await page.getByText("The Hub could not confirm both original checkouts", { exact: false }).waitFor();
        eq(await scope.count(), 0, "unknown proof hides the repository identifiers");
        requestedRead = () => Response.json({ requests: [{ ...row, receiver: { ...receiver, receiver_sha256: "1".repeat(64) } }], limited: false });
        await refresh.press("Enter");
        await page.getByText("The Hub could not confirm this request with your current access.", { exact: false }).waitFor();
        eq([await scope.count(), posts.length], [0, start], "a mismatched receiver cannot reopen, authorize or replay work");
      } finally { requestedRead = undefined; operatorIntake = false; await view.close(); }
    });
    await leg("G18dependency a requester can refresh an opaque check without seeing peer details or implied recovery", async () => {
      const { outcome_history: _outcome, rehearsal_evidence: _evidence, ...original } = requesterHistoryFixture(Date.now());
      let dependency: O = { read_only: true, state: "required" };
      operatorIntake = true;
      requestedRead = () => Response.json({ requests: [{ ...original, dependency }], limited: false });
      const address = "work?" + new URLSearchParams({ requests: "1", item: original.item_id, request: original.request_ref });
      const { page, close } = await open("phone", "light", address, 'h1:text-is("Original goal request")');
      try {
        const check = page.getByRole("region", { name: "Independent read-only check" });
        const refresh = page.getByRole("button", { name: "Refresh requests" });
        await check.getByText("Awaiting a report from a separate read-only service.").waitFor();
        dependency = { read_only: true, state: "confirmed" };
        await refresh.press("Enter");
        await check.getByText("The current independent report was confirmed.", { exact: false }).waitFor();
        eq([await check.getByRole("link").count(), await page.getByRole("link", { name: "Open request evidence in Learning" }).count(),
          await page.getByText("Local rehearsal timeline", { exact: true }).count()], [0, 0, 0], "a reader report neither reveals the dependency nor proves recovery");
        dependency = { read_only: true, state: "unconfirmed" };
        await refresh.press("Enter");
        await check.getByText("The current independent report could not be confirmed.", { exact: false }).waitFor();
        dependency = { read_only: true, state: "confirmed", repo: "peer-secret/private" };
        await refresh.press("Enter");
        await page.getByText("The Hub could not confirm this request with your current access.", { exact: false }).waitFor();
        eq([await check.count(), await page.getByText("peer-secret/private", { exact: false }).count()], [0, 0],
          "reject extra identity fields without retaining the earlier check result");
      } finally { operatorIntake = false; requestedRead = undefined; await close(); }
    });
    await leg("G18requests an operator can seek past an empty slice and renew an expired cursor", async () => {
      const latest = requesterHistoryFixture(Date.now());
      const olderId = "2aeadacc-648f-470a-b3aa-5c92da67259d";
      const older = { ...latest, item_id: "q-" + olderId, request_ref: "req-" + olderId, title: "Earlier original request" };
      const one = "v".repeat(100), two = "w".repeat(100), reads: (string | null)[] = [];
      const start = posts.length;
      let denyOlder = false;
      operatorIntake = true;
      requestedRead = query => {
        const cursor = query.get("cursor");
        reads.push(cursor);
        if (!cursor) return Response.json({ requests: [latest], limited: true, next_cursor: one });
        if (cursor === one) return Response.json({ requests: [], limited: true, next_cursor: two });
        if (cursor === two && !denyOlder) return Response.json({ requests: [older], limited: false, next_cursor: null });
        return Response.json({ error: "Current scope no longer confirms the cursor." }, { status: 404 });
      };
      const view = await open("phone", "light", "work?requests=1", 'h1:text-is("My goal requests")');
      try {
        const { page } = view, next = page.getByRole("button", { name: "Older requests" });
        await page.getByRole("link", { name: latest.title }).waitFor();
        eq(await page.getByText("Local rehearsal timeline", { exact: true }).count(), 0, "the compact list leaves the timeline to the exact request");
        await next.press("Enter");
        await page.getByText("No requests were confirmed on this page.", { exact: true }).waitFor();
        eq(await page.getByRole("link", { name: latest.title }).count(), 0, "old rows clear on page change");
        await next.press("Enter");
        const link = page.getByRole("link", { name: older.title });
        await link.waitFor();
        const route = new URL(await link.getAttribute("href") ?? "", "http://127.0.0.1");
        const pins = new URLSearchParams(route.hash.split("?")[1]);
        eq([pins.get("item"), pins.get("request")], [older.item_id, older.request_ref], "exact older request link");
        await page.getByRole("button", { name: "Refresh requests" }).press("Enter");
        await link.waitFor();
        await page.getByRole("button", { name: "Newer requests" }).press("Enter");
        await page.getByText("No requests were confirmed on this page.", { exact: true }).waitFor();
        denyOlder = true;
        await next.press("Enter");
        await page.getByText("The Hub could not confirm this request with your current access.", { exact: false }).waitFor();
        eq(await link.count(), 0, "denied cursor does not reuse old evidence");
        await page.getByRole("button", { name: "Refresh requests" }).press("Enter");
        await page.getByRole("link", { name: latest.title }).waitFor();
        eq([reads, posts.length], [[null, one, two, two, one, two, null], start], "pagination, refresh and restart use read-only exact seeks");
      } finally { requestedRead = undefined; operatorIntake = false; await view.close(); }
    });
    await leg("G18assignment an owner opens the original attempt and keeps a historical return link", async () => {
      const { goal: original } = singleRehearsalFixture(Date.now());
      const change_id = "change-original-assignment", work = { ...original.assignment_work, change_id };
      const goal = { ...original, assignment_work: work };
      const source_id = "0123456789abcdef", originalRun = "e10-original", newerRun = "e10-newer";
      const originalAttempt = { source_id, run_id: originalRun, change_id };
      const newerAttempt = { source_id, run_id: newerRun, change_id };
      let duplicate = true;
      assignedWorkRead = path => {
        if (path === "/v1/work/" + change_id || decodeURIComponent(path).startsWith(`/v1/work/run:${source_id}/`)) return { work: { id: change_id, change_id, origin_repo: work.repo,
          latest: newerAttempt, runs: [newerAttempt, originalAttempt] } };
        const r = path === `/v1/runs/${source_id}/${originalRun}` ? originalAttempt :
          path === `/v1/runs/${source_id}/${newerRun}` ? newerAttempt : null;
        if (r) return { ...r, status: "ended", verdict: "VERIFIED", origin_repo: work.repo, title_full: "Original assignment attempt",
          started_by: duplicate || r === originalAttempt ? `queue:${work.item_id}` : "queue:q-another-item", ended_at: new Date().toISOString() };
      };
      writerRole = "owner"; programs = [goal];
      const view = await open("phone", "light", "goal/" + idOf(goal) + "?repo=acme%2Fpayments", 'button:text-is("Open assigned run")');
      try {
        const { page } = view, openRun = page.getByRole("button", { name: "Open assigned run" });
        await openRun.press("Enter");
        await page.getByRole("alert").filter({ hasText: "could not confirm a run" }).waitFor();
        duplicate = false;
        await openRun.press("Enter");
        await page.waitForURL(url => url.hash.startsWith(`#run/${source_id}/${originalRun}`));
        const backward = page.getByRole("link", { name: "Reopen original goal link" });
        await backward.waitFor();
        ok((await backward.getAttribute("href"))?.includes(`assignment=${work.assignment_sha256}`), "history reopens the original pinned goal");
        eq(await page.getByRole("link", { name: "Back to assigned work" }).count(), 0, "a missing current assignment receipt cannot present a confirmed return");
      } finally { assignedWorkRead = undefined; writerRole = undefined; programs = []; await view.close(); }
    });
    await leg("G18paired the owner sees a receiver hold and rejects a stale peer digest before fetching a new plan", async () => {
      const { settled, held, preview } = pairedRehearsalFixture(Date.now());
      const start = posts.length, reads: (string | null)[] = [];
      writerRole = "owner"; programs = [settled];
      rehearsalRead = query => { reads.push(query.get("assignment")); return reads.length === 1 ? held : preview; };
      const view = await open("phone", "light", "goal/" + idOf(settled) + "?repo=acme%2Fpayments", 'button:text-is("Review local targets")');
      const { page } = view;
      try {
        await page.getByRole("button", { name: "Review local targets" }).press("Enter");
        await page.getByText(held.held, { exact: false }).first().waitFor();
        const rehearse = page.getByRole("button", { name: "Rehearse local preview" });
        eq(await rehearse.count(), 0, "the held receiver offers no effect");
        await page.getByRole("button", { name: "Refresh evidence" }).press("Enter");
        await rehearse.waitFor();
        eq(await page.getByRole("list", { name: "Rehearsal order" }).getByRole("listitem").count(), 1,
          "the read-only receiver never appears as a rehearsal step");
        eq(await page.getByRole("link", { name: "Open this evidence in Learning" }).count(), 0, "unobserved scope has no Learning claim");
        const work = settled.assignment_work, [home, peer] = work.receiver.members;
        const changed = "9".repeat(40);
        programs = [{ ...settled, assignment_work: { ...work, receiver: { ...work.receiver, members: [home, { ...peer, base_sha: changed, start_sha: changed }] } },
          workspace_checks: { ...settled.workspace_checks, members: [settled.workspace_checks.members[0], { id: peer.repo, base: changed, head: changed }] } }];
        await page.getByRole("button", { name: "Refresh goal evidence" }).press("Enter");
        await rehearse.waitFor({ state: "detached" });
        await page.getByRole("button", { name: /^(Refresh evidence|Review local targets)$/ }).press("Enter");
        await page.getByRole("alert").filter({ hasText: "could not match" }).waitFor();
        eq(reads, [work.assignment_sha256, work.assignment_sha256], "changing both displayed peer heads cannot reuse the original receiver digest");
        eq(posts.length, start, "reviewing a receiver never writes");
      } finally { writerRole = undefined; programs = []; rehearsalRead = undefined; await view.close(); }
    });
    await leg("G18paired-observation direct Learning reopens only the current paired recovery", async () => {
      const now = Date.now(), { goal, preview, staged } = pairedRehearsalFixture(now, true);
      const { recovered } = writerObservation(now);
      const route = "goal/" + idOf(goal) + "?repo=acme%2Fpayments";
      const start = posts.length;
      const receipt = { ...preview.approval, rehearsed: true, program: preview.program, move_id: "ship-20261219T100000Z-abcd12" };
      const previewRead = { ...preview, ready: false, approval: undefined, receipt };
      const exact = { ...staged, observation: { ...recovered.observation, request_history: { state: "confirmed" as const } } };
      let stage: O = exact;
      writerRole = "owner"; programs = [goal]; rehearsalRead = query => {
        eq(query.get("assignment"), goal.assignment_work.assignment_sha256, "paired review and direct Learning use the original assignment");
        return query.get("environment") === "staging" ? stage : previewRead;
      };
      const { page, close } = await open("phone", "light", route, 'button:text-is("Review local targets")');
      try {
        await page.getByRole("button", { name: "Review local targets" }).press("Enter");
        await page.getByRole("button", { name: "Review staging" }).press("Enter");
        const link = page.getByRole("link", { name: "Open this evidence in Learning" });
        await link.waitFor();
        const href = await link.getAttribute("href");
        ok(href && href.includes("scope_kind=paired_receiver"), "paired Learning uses its own exact scope");
        await link.press("Enter");
        const region = page.getByRole("region", { name: "Local rehearsal evidence" });
        await region.getByText("Operator-reported repair", { exact: false }).waitFor();
        await region.getByRole("list", { name: "Writer and read-only peer" }).waitFor();
        stage = { ...exact, observation: { ...exact.observation, request_history: { state: "unavailable" as const } } };
        await page.reload();
        await page.getByText("This receipt could not be confirmed.", { exact: false }).waitFor();
        eq(await region.getByText("Operator-reported repair", { exact: false }).count(), 0, "lost request evidence suppresses the unchanged signed recovery");
        const [home, peer] = exact.receiver.members;
        stage = { ...exact, receiver: { ...exact.receiver,
          members: [home, { ...peer, base_sha: "f".repeat(40), start_sha: "f".repeat(40) }] } };
        await page.reload();
        await page.getByText("This receipt could not be confirmed.", { exact: false }).waitFor();
        eq(await region.getByText("Operator-reported repair", { exact: false }).count(), 0, "changed receiver suppresses the previous result");
        eq(posts.length, start, "historical readback sends no effect");
      } finally { writerRole = undefined; programs = []; rehearsalRead = undefined; await close(); }
    });
    await leg("G18single a one-repository owner can review and reopen local stage evidence without sending an effect", async () => {
      const now = Date.now(), { goal, preview, staged } = singleRehearsalFixture(now);
      const { recovered } = writerObservation(now);
      const route = "goal/" + idOf(goal) + "?repo=acme%2Fpayments";
      const start = posts.length;
      writerRole = "owner"; programs = [goal]; rehearsalRead = query => {
        eq(query.get("assignment"), goal.assignment_work.assignment_sha256, "the single plan selects its original assignment");
        return preview;
      };
      const view = await open("phone", "light", route, 'button:text-is("Review local targets")');
      const { page } = view;
      try {
        await page.getByRole("button", { name: "Review local targets" }).press("Enter");
        const order = page.getByRole("list", { name: "Rehearsal order" });
        await order.waitFor();
        eq(await order.getByRole("listitem").count(), 1, "the single scope exposes one exact protected archive");
        await page.getByRole("button", { name: "Rehearse local preview" }).press("Enter");
        const confirm = page.getByRole("dialog", { name: "Rehearse using the approved local archive?" });
        await confirm.getByText("Install the exact approved archive", { exact: false }).waitFor();
        await confirm.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
        await page.getByRole("button", { name: "Refresh goal evidence" }).press("Enter");
        await order.waitFor({ state: "detached" });
        eq(await page.getByRole("button", { name: "Rehearse local preview" }).count(), 0, "goal refresh clears a previously valid local approval");
        await page.getByRole("button", { name: "Refresh evidence" }).press("Enter");
        await order.waitFor();
        rehearsalRead = () => ({ ...preview, protected_members: [{ ...preview.protected_members[0]!, head: "f".repeat(40) }] });
        await page.getByRole("button", { name: "Refresh evidence" }).press("Enter");
        await page.getByRole("alert").filter({ hasText: "could not match" }).waitFor();
        eq(await page.getByRole("button", { name: "Rehearse local preview" }).count(), 0, "a changed protected head disables the old action");
        const previewReceipt = { ...preview.approval, rehearsed: true, program: preview.program, move_id: "ship-20261219T100000Z-abcd12" };
        rehearsalRead = query => query.get("environment") === "staging" ?
          { ...staged, receipt: { ...staged.receipt, protected_sha256: "b".repeat(64) } } :
          { ...preview, ready: false, approval: undefined, receipt: previewReceipt };
        await page.getByRole("button", { name: "Refresh evidence" }).press("Enter");
        await page.getByRole("button", { name: "Review staging" }).press("Enter");
        await page.getByRole("alert").filter({ hasText: "could not match" }).waitFor();
        rehearsalRead = query => query.get("environment") === "staging" ? staged :
          { ...preview, ready: false, approval: undefined, receipt: previewReceipt };
        await page.getByRole("button", { name: "Refresh evidence" }).press("Enter");
        await page.getByRole("button", { name: "Review staging" }).press("Enter");
        const link = page.getByRole("link", { name: "Open this evidence in Learning" });
        await link.waitFor();
        const evidence = page.getByRole("region", { name: "Independent observation" });
        await evidence.getByText("Waiting for the first signed window.", { exact: true }).waitFor();
        let stage: O = { ...staged, observation: { ...recovered.observation, request_history: undefined } };
        rehearsalRead = query => query.get("environment") === "staging" ? stage :
          { ...preview, ready: false, approval: undefined, receipt: previewReceipt };
        const refresh = page.getByRole("button", { name: "Refresh evidence" });
        await refresh.press("Enter");
        await evidence.getByText("Local window recorded. Request evidence is unconfirmed.", { exact: true }).waitFor();
        eq(await evidence.getByText("Independent observation confirmed local recovery", { exact: true }).count(), 0, "single recovery needs original request confirmation");
        eq(await link.count(), 0, "the unconfirmed single window offers no Learning link");
        stage = { ...staged, observation: recovered.observation };
        await refresh.press("Enter");
        await evidence.getByText("Independent observation confirmed local recovery", { exact: true }).waitFor();
        rehearsalRead = query => query.get("environment") === "staging" ? staged :
          { ...preview, ready: false, approval: undefined, receipt: previewReceipt };
        await refresh.press("Enter");
        await evidence.getByText("Waiting for the first signed window.", { exact: true }).waitFor();
        const href = await link.getAttribute("href");
        ok(href?.includes("learn-stage=staging") && href.includes("scope_kind=single_repository") &&
          href.includes("single_sha256=" + staged.single_sha256) && href.includes("learn-assignment=" + staged.receipt.assignment_sha256),
          "Learning pins the single scope, assignment and exact staging receipt");
        const relearn = new URL(href!, url);
        let ownerReads = 0, unrelatedReads = 0;
        page.on("request", req => {
          const path = new URL(req.url()).pathname;
          if (path === "/v1/programs/" + staged.program + "/plan-delivery") ownerReads++;
          if (["/v1/learning", "/v1/learning/rehearsals", "/v1/repo/knowledge"].includes(path)) unrelatedReads++;
        });
        rehearsalRead = query => {
          eq(query.get("assignment"), staged.receipt.assignment_sha256, "the Learning readback pins the same assignment");
          return staged;
        };
        await link.press("Enter");
        const learning = page.getByRole("region", { name: "Local rehearsal evidence" });
        await learning.getByText("Waiting for a signed observation.", { exact: true }).waitFor();
        ok(ownerReads > 0, "Learning reopened the signed owner scope");
        eq(unrelatedReads, 0, "a pinned Learning link does not open generic or offline learning");
        const readCount = ownerReads;
        relearn.hash += "&learn-assignment=" + staged.receipt.assignment_sha256;
        await page.goto(relearn.href);
        await page.getByText("This learning link is incomplete.", { exact: false }).waitFor();
        eq([await learning.count(), ownerReads, unrelatedReads], [0, readCount, 0], "ambiguous owner pin holds before any evidence read");
        eq(posts.length, start, "review, cancel and reopen issue no preview, stage or observer write");
      } finally { writerRole = undefined; programs = []; rehearsalRead = undefined; await view.close(); }
    });
    await leg("G18reader-request owner can hand off the exact single worker result while rehearsal is held", async () => {
      const { goal, preview } = singleRehearsalFixture(Date.now());
      const work = goal.assignment_work, route = `goal/${idOf(goal)}?repo=acme%2Fpayments`, start = posts.length;
      const request = { schema: "loki.receiver-request/1", enrollment_sha256: "2".repeat(64), receiver_sha256: "3".repeat(64),
        installation_sha256: "4".repeat(64), reader_scope_action: 5, item: work.item_id, program: preview.program,
        assignment_sha256: work.assignment_sha256, integrated_head: work.program_head, result_sha256: work.progress.result_sha256,
        composite_sha256: work.composite_sha256, finished_at: new Date(Date.now() - 60_000).toISOString() };
      const dependency = { read_only: true, confirmed: false, request };
      const held = { ...preview, approval: undefined, protected_members: undefined, ready: false, steps: [],
        held: "Waiting for signed independent evidence.", dependency };
      let read: O = held;
      programs = [goal]; writerRole = "owner";
      rehearsalRead = query => {
        eq(query.get("assignment"), work.assignment_sha256, "the reader handoff reopens the original assignment");
        return read;
      };
      const { page, close } = await open("phone", "light", route, 'button:text-is("Review local targets")');
      try {
        await page.getByRole("button", { name: "Review local targets" }).press("Enter");
        const report = page.getByRole("region", { name: "Independent read-only report" });
        const download = report.getByRole("button", { name: "Download report request" });
        await report.getByText("Rehearsal is held until", { exact: false }).waitFor();
        const saving = page.waitForEvent("download");
        await download.press("Enter");
        const file = await saving, chunks: Buffer[] = [];
        for await (const chunk of await file.createReadStream()) chunks.push(Buffer.from(chunk));
        eq([file.suggestedFilename(), JSON.parse(Buffer.concat(chunks).toString("utf8"))], ["loki-receiver-request.json", request],
          "the handoff contains only the exact portable request pins");
        eq([await report.getByRole("button", { name: "Copy report request" }).count(),
          await page.getByRole("button", { name: "Rehearse local preview" }).count()], [1, 0], "a held request has no rehearsal approval");
        const refresh = page.getByRole("button", { name: "Refresh evidence" });
        const unavailable = page.getByRole("alert").filter({ hasText: "could not match" });
        for (const invalid of [
          { ...held, dependency: { ...dependency, request: { ...request, integrated_head: "f".repeat(40) } } },
          { ...held, dependency: { ...dependency, request: { ...request, repo: "peer/private" } } },
          { ...preview, dependency },
          preview,
        ]) {
          read = invalid;
          await refresh.press("Enter");
          await unavailable.waitFor();
          eq(await refresh.evaluate(node => document.activeElement === node), true, "the same keyboard control retains focus through a failed read");
          eq([await download.count(), await page.getByRole("button", { name: "Rehearse local preview" }).count()], [0, 0],
            "changed, extra, contradictory or missing evidence cannot reopen this review");
        }
        read = { ...preview, dependency: { ...dependency, confirmed: true } };
        await refresh.press("Enter");
        await report.getByText("The signed report matched this worker result.", { exact: false }).waitFor();
        const rehearse = page.getByRole("button", { name: "Rehearse local preview" });
        await rehearse.waitFor();
        eq(posts.length, start, "handoff and readback make no changes");
        const path = `/v1/programs/${preview.program}/rehearse`;
        says[path] = () => { read = held; return Response.json({ error: "Lost rehearsal reply" }, { status: 503 }); };
        await rehearse.press("Enter");
        await page.getByRole("dialog", { name: "Rehearse using the approved local archive?" }).getByRole("button", { name: "Rehearse local preview" }).press("Enter");
        const check = page.getByRole("button", { name: "Check original receipt" });
        await check.waitFor();
        await page.getByRole("alert").filter({ hasText: "This check cannot start a rehearsal." }).waitFor();
        eq(await rehearse.count(), 0, "an ambiguous rehearsal response removes the write action");
        await check.press("Enter");
        await page.getByRole("alert").filter({ hasText: "This check cannot start a rehearsal." }).waitFor();
        eq(posts.slice(start), [{ path, body: preview.approval }], "checking the original receipt never repeats the rehearsal");
      } finally { delete says[`/v1/programs/${preview.program}/rehearse`]; programs = []; writerRole = undefined; rehearsalRead = undefined; await close(); }
    });
    await leg("G18writers the owner reopens two-writer rehearsal and settlement evidence without sending a write", async () => {
      const { goal, ready, terminal, recovery } = writerFixture;
      const route = "goal/" + idOf(goal) + "?repo=acme%2Fpayments";
      const start = posts.length;
      programs = [goal]; writerRole = "owner"; rehearsalRead = () => ready;
      try {
        const { page, close } = await open("desktop", "light", route, 'button:text-is("Review local targets")');
        try {
          await page.getByRole("button", { name: "Review local targets" }).click();
          const order = page.getByRole("list", { name: "Rehearsal order" });
          await order.waitFor();
          eq(await order.getByRole("listitem").allTextContents(), ready.steps.map(s => s.service + " " + s.commit), "both reviewed revisions are present in order");
          await page.getByRole("button", { name: "Merge locally and preview", exact: true }).click();
          const confirm = page.getByRole("dialog", { name: "Merge in the local copy and preview?" });
          await confirm.waitFor();
          rehearsalRead = () => ({ ...ready, protected_members: ready.protected_members.map((m, i) =>
            i ? { ...m, archive_sha256: "9".repeat(64) } : m) });
          await confirm.getByRole("button", { name: "Merge locally and preview", exact: true }).click();
          await page.getByRole("alert").filter({ hasText: "The plan changed." }).waitFor();
          eq(posts.length, start, "a changed archive with an otherwise identical review sends no rehearsal request");
          rehearsalRead = () => ({ ...ready, steps: ready.steps.map((s, i) => i ? { ...s, commit: "f".repeat(40) } : s) });
          await page.getByRole("button", { name: "Refresh evidence" }).click();
          await page.getByRole("alert").filter({ hasText: "could not match" }).waitFor();
          ok(await page.getByRole("list", { name: "Rehearsal order" }).count() === 0, "a replaced writer head clears the stale plan");
          rehearsalRead = () => writerFixture.reconcile;
          await page.getByRole("button", { name: "Refresh evidence" }).click();
          await page.getByRole("button", { name: "Record existing move" }).click();
          const recover = page.getByRole("dialog", { name: "Record this local move?" });
          await recover.getByText("will not run the deployment again", { exact: false }).waitFor();
          await recover.getByRole("button", { name: "Cancel", exact: true }).click();
          ok(!(await page.getByRole("button", { name: "Merge locally and preview" }).count()),
            "a pending receipt cannot repeat the provider action");
          eq(posts.length, start, "reviewing an existing move never writes");
          rehearsalRead = () => terminal;
          await page.getByRole("button", { name: "Refresh evidence" }).click();
          await page.getByText(terminal.receipt.move_id, { exact: true }).waitFor();
          await page.getByText("Customer outcomes require a separate observation.", { exact: false }).waitFor();
          ok(await page.getByRole("button", { name: "Merge locally and preview", exact: true }).count() === 0, "a terminal receipt does not offer another rehearsal");
          rehearsalRead = () => ({ ...ready, environment: "staging", ready: false, approval: undefined, held: "Confirm the matching preview before staging." });
          await page.getByRole("button", { name: "Review staging" }).click();
          await page.getByText("Confirm the matching preview before staging.", { exact: false }).waitFor();
          ok(await page.getByRole("button", { name: "Rehearse staging" }).count() === 0, "staging hold has no write action");
          await page.evaluate(() => { location.hash = "#goal/assignments"; });
          await page.getByRole("button", { name: "Review retained evidence" }).click();
          const settlement = page.getByRole("dialog", { name: "Review retained output evidence" });
          await settlement.getByText("reopens the signed proof from disk", { exact: false }).waitFor();
          await settlement.getByText(recovery.settlement.result_sha256, { exact: true }).waitFor();
          await settlement.getByText("github.com/acme/orders", { exact: true }).waitFor();
          await settlement.getByRole("button", { name: "Cancel", exact: true }).click();
          eq(posts.length, start, "review and cancellation never write");
        } finally { await close(); }
        writerRole = "operator";
        // a goal is read with the machine scope (server/auth.ts), which this operator does not hold
        const operator = await open("desktop", "light", route, '[data-testid=goal-page]:has-text("Goals are not shown here")');
        try {
          await Promise.all([operator.page.waitForResponse(r => r.url().endsWith("/v1/whoami") && r.status() === 200), operator.page.reload()]);
          await operator.page.locator('[data-testid=goal-page]:has-text("Goals are not shown here")').waitFor();
          eq(await operator.page.getByRole("button", { name: "Review local targets" }).count(), 0, "the scoped operator has no owner rehearsal action");
          eq(posts.length, start, "the operator view cannot request either action");
        } finally { await operator.close(); }
      } finally { programs = []; writerRole = undefined; rehearsalRead = undefined; }
    });
    await leg("G18windows only a reopened owner receipt can confirm a missed or recovered rehearsal window", async () => {
      const { assigned, pending, missed, waiting, recovered, first, second } = writerObservation(Date.now());
      const path = "/v1/programs/" + assigned.program_id + "/observation", start = posts.length;
      const route = "goal/" + assigned.program_id + "?repo=acme%2Fpayments";
      const pins = { receipt: pending.receipt, expectation_sha256: pending.observation.expectation_sha256,
        boundary_sha256: pending.observation.boundary_sha256 };
      let stage: O = { ...pending, observation: { ...pending.observation, observer_sha256: "6".repeat(64) } };
      programs = [assigned]; writerRole = "owner";
      rehearsalRead = query => query.get("environment") === "staging" ? stage : writerFixture.terminal;
      try {
        const { page, close, errors } = await open("desktop", "light", route, 'button:text-is("Review local targets")');
        try {
          const button = (name: string) => page.getByRole("button", { name, exact: true });
          const text = (value: string) => page.getByText(value, { exact: false }).waitFor();
          const nav = page.getByRole("navigation", { name: "Goal evidence" });
          const originalRoute = page.url();
          const originalSize = page.viewportSize();
          await page.setViewportSize({ width: 360, height: 800 });
          for (const [label, target] of [["Worker", "assignment"], ["Local delivery", "rehearsal"]] as const) {
            const jump = nav.getByRole("button", { name: label });
            await jump.focus(); await page.keyboard.press("Enter");
            eq(await page.evaluate(() => document.activeElement?.id), "goal-" + target, "keyboard jump lands on the evidence heading");
            eq(page.url(), originalRoute, "review keeps the same goal and checkout");
          }
          ok(await nav.evaluate(node => node.scrollWidth <= node.clientWidth), "narrow evidence controls wrap");
          if (originalSize) await page.setViewportSize(originalSize);
          const evidence = page.getByRole("region", { name: "Independent observation" });
          const box = evidence.getByRole("textbox", { name: "Signed observation JSON" });
          const submit = button("Import signed report");
          const refresh = async () => {
            await button("Refresh evidence").click();
            await page.waitForSelector('button:text-is("Refresh evidence"):not([aria-disabled="true"]):not([aria-busy="true"])');
          };
          await button("Review local targets").click();
          await button("Review staging").waitFor();
          eq(await evidence.count(), 0, "a staging observer is unavailable on preview");
          await button("Review staging").click();
          await text("signed measurement history for this move is unavailable");
          eq(await submit.count(), 0, "a changed observer cannot offer an import");
          stage = { ...pending, observation: { ...pending.observation, release_sha256: "d".repeat(64) } };
          await refresh();
          await text("signed measurement history for this move is unavailable");
          eq(await submit.count(), 0, "a different protected group cannot receive a report even while pending");
          stage = pending;
          await refresh();
          await text("Waiting for the first signed window.");
          const download = page.waitForEvent("download");
          await button("Download observer request").press("Enter");
          const saved = await download;
          const chunks: Buffer[] = [];
          for await (const chunk of await saved.createReadStream()) chunks.push(Buffer.from(chunk));
          const hint = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          eq([saved.suggestedFilename(), hint.scope, hint.move, hint.assignment_sha256, hint.protected_sha256,
            hint.boundary_sha256, hint.installation_sha256, hint.next_generation, hint.min_samples, hint.window_seconds],
          ["loki-observer-request.json", "rehearsal", pending.receipt.move_id, pending.receipt.assignment_sha256, pending.receipt.protected_sha256,
            pending.observation.boundary_sha256, pending.observation.installation_sha256, 1, assigned.assignment_work.agreement.observer.min_samples, 60],
          "the observer request carries this rehearsal and only public measurement instructions");
          for (const key of ["token", "signature", "public_key", "report", "owner", "request_ref"]) ok(!(key in hint), `keep ${key} out of the download`);
          const file = evidence.getByLabel("Choose signed observation file");
          await file.setInputFiles({ name: "too-big.json", mimeType: "application/json", buffer: Buffer.alloc(4097) });
          await text("Choose a signed JSON report of up to 4 KiB.");
          ok(await submit.isDisabled(), "oversized report cannot be imported");
          await file.setInputFiles({ name: "wrong.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ ...first, generation: 9 })) });
          await text("This file does not match the current report");
          ok(await submit.isDisabled(), "a file for another generation cannot be imported");
          await file.setInputFiles({ name: "report.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(first)) });
          await text("Report loaded for review.");
          ok(await submit.isEnabled(), "the selected report awaits manual import");
          eq(posts.length, start, "downloading and choosing a report send no write");
          await refresh();
          eq(await box.inputValue(), "", "refresh discards the selected file's draft");
          await page.evaluate(() => {
            const original = File.prototype.text;
            File.prototype.text = function () {
              const contents = original.call(this);
              return new Promise<string>(resolve => window.addEventListener("fixture-read-file", () => {
                File.prototype.text = original;
                void contents.then(resolve);
              }, { once: true }));
            };
          });
          await file.setInputFiles({ name: "delayed.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(first)) });
          await text("Reading the signed report file.");
          await refresh();
          await page.evaluate(async () => {
            window.dispatchEvent(new Event("fixture-read-file"));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          });
          eq(await box.inputValue(), "", "a file finishing after refresh cannot restore a stale draft");
          ok(await submit.isDisabled(), "a stale file never enables import");
          await box.fill(JSON.stringify({ ...first, complete: false }));
          await text("Check the report format");
          ok(await submit.isDisabled(), "an incomplete report has no action");
          await again(page);
          await button("Review local targets").click();
          await button("Review staging").click();
          await box.waitFor();
          eq(await box.inputValue(), JSON.stringify({ ...first, complete: false }), "a typed report survives a goal re-read");
          await box.fill(JSON.stringify(first));
          await text("Signature check pending.");
          stage = { ...pending, observation: { ...pending.observation, installation_sha256: "8".repeat(64) } };
          await submit.click();
          await text("could not confirm this entry");
          eq(posts.length, start, "a changed installation at preflight sends no write");
          stage = pending;
          await refresh();
          await box.fill(JSON.stringify(first));
          // A plausible POST response is insufficient without a matching new GET.
          says[path] = () => Response.json(missed);
          await submit.click();
          await page.waitForSelector('button:text-is("Import signed report")[aria-disabled="true"]:not([aria-busy="true"])');
          await text("could not confirm this entry");
          eq(posts.slice(start), [{ path, body: { ...pins, report: first } }], "one request carries only the reviewed receipt and complete signed window");
          eq(await button("Record repair reference").count(), 0, "an unreopened miss offers no repair");
          stage = missed;
          await refresh();
          await text("The last window missed the target.");
          await box.fill(JSON.stringify(second));
          await text("A successful recovery window must follow the recorded repair.");
          ok(await submit.isDisabled(), "a passing window needs an exact repair reference before import");
          await box.fill(JSON.stringify({ ...second, value: first.value }));
          await text("Signature check pending.");
          ok(await submit.isEnabled(), "the owner can still import a later missed window");
          eq(posts.length, start + 1, "previewing a later miss sends nothing");
          const repair = evidence.getByRole("textbox", { name: "Repair reference" });
          await repair.fill("../wrong");
          ok(await button("Record repair reference").isDisabled(), "no paths in a reference");
          await repair.fill("fix-42");
          // Lose the next two POST responses. The exact signed readback is enough.
          const lostReply = (next: O) => { stage = next; return Response.json({ error: "private-transport-detail" }, { status: 503 }); };
          says[path] = () => lostReply(waiting);
          await button("Record repair reference").click();
          await text("Repair recorded. Independent recovery proof pending"); await text("Ask the configured observer to start a new signed window after the repair was recorded.");
          await text("The last window missed the target.");
          eq(posts.at(-1), { path, body: { ...pins, repair: { miss: missed.observation.measurement.record, reference: "fix-42" } } },
            "the owner submits a reference for this miss without choosing an actor");
          says[path] = () => lostReply(recovered);
          await box.fill(JSON.stringify(second));
          await submit.click();
          await text("The last window met the local target.");
          eq(posts.at(-1), { path, body: { ...pins, report: second } }, "fresh generation on the same installation");
          eq(posts.length, start + 3, "no repeated reports, repairs or deployments");
          eq(await box.inputValue(), "", "the recorded report is cleared");
          const shown = await evidence.innerText();
          has(shown, "order_errors");
          for (const hidden of [first.signature, "private-transport-detail", "Production delivered"]) hasNot(shown, hidden);
          stage = { ...recovered, observation: { ...recovered.observation, request_history: { state: "pending", kind: "window", review_sha256: "5".repeat(64) } } };
          await refresh();
          await text("Local window recorded. Request evidence is unconfirmed.");
          await button("Update request history").waitFor();
          eq(await evidence.getByText("Independent observation confirmed local recovery", { exact: true }).count(), 0, "workspace recovery stays held until linked to the request");
          eq(await submit.count(), 0, "linking the existing window is separate from importing another report");
          eq(posts.length, start + 3, "reviewing unlinked evidence repeats no action");
          eq(errors, [], "no client exceptions during signed report review");
        } finally { await close(); }
        writerRole = "operator";
        const operator = await open("phone", "dark", route, '[data-testid=goal-page]:has-text("Goals are not shown here")');
        try {
          eq(await operator.page.getByRole("button", { name: "Review local targets" }).count(), 0, "operator cannot open writer evidence");
          eq(await operator.page.getByRole("region", { name: "Independent observation" }).count(), 0, "operator has no import form");
          eq(posts.length, start + 3, "no additional writes on operator view");
        } finally { await operator.close(); }
      } finally { delete says[path]; programs = []; writerRole = undefined; rehearsalRead = undefined; }
    });
    await leg("G18correction reviews once, reads back an ambiguous correction and still requires a fresh window", async () => {
      const { assigned, missed, waiting, second } = writerObservation(Date.now(), true);
      const route = `goal/${assigned.program_id}?repo=acme%2Fpayments`, start = posts.length;
      const path = `/v1/programs/${assigned.program_id}/local-correction`;
      const miss = missed.observation.measurement.record, review_sha256 = "5".repeat(64), action_sha256 = "6".repeat(64);
      const offer = { state: "available", miss, review_sha256, reference: "fix-42", description: "Restore the approved local amount." };
      const held = { ...waiting, observation: { ...waiting.observation, measurement: { ...waiting.observation.measurement,
        incident: { ...waiting.observation.measurement.incident, effect: { state: "awaiting_effect",
          hold: "ship-20261219T100000Z-abcd12", action_sha256 } } } } };
      const applied = { ...held, observation: { ...held.observation, correction: { ...offer, state: "applied", action_sha256 },
        measurement: { ...held.observation.measurement, incident: { ...held.observation.measurement.incident,
          effect: { ...held.observation.measurement.incident.effect, state: "applied", record: "ship-20261219T100001Z-abcd12", observed_at: second.started_at } } } } };
      let stage: O = { ...missed, observation: { ...missed.observation, catalog_enrollment_org: "acme", correction: offer } };
      programs = [assigned]; writerRole = "owner";
      rehearsalRead = query => query.get("environment") === "staging" ? stage : writerFixture.terminal;
      const { page, close } = await open("phone", "light", route, 'button:text-is("Review local targets")');
      try {
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const evidence = page.getByRole("region", { name: "Independent observation" });
        await button("Review local targets").press("Enter");
        await button("Review staging").press("Enter");
        const download = async (name: string) => {
          const saving = page.waitForEvent("download");
          await button(name).press("Enter");
          const file = await saving, chunks: Buffer[] = [];
          for await (const chunk of await file.createReadStream()) chunks.push(Buffer.from(chunk));
          return JSON.parse(Buffer.concat(chunks).toString("utf8"));
        };
        const enrollment = await download("Download catalog enrollment");
        eq(enrollment, { schema: "loki.rehearsal-catalog/1", org: "acme", item: missed.writer_evidence.item_id,
          program: missed.program, target: missed.target, environment: "staging", assignment_sha256: missed.receipt.assignment_sha256,
          move_id: missed.receipt.move_id, installation_sha256: missed.observation.installation_sha256,
          release_sha256: missed.observation.release_sha256, expectation_sha256: missed.observation.expectation_sha256,
          boundary_sha256: missed.observation.boundary_sha256, miss, miss_sha256: missed.observation.measurement.sha256,
          metric: "rehearsal_manifest_available" }, "the catalog download contains exactly the scoped owner enrollment");
        const observer = await download("Download observer request");
        ok(!("org" in observer) && !("item" in observer) && !("miss_sha256" in observer), "observer handoff omits catalog enrollment details");
        const review = button("Review local correction");
        await review.press("Enter");
        const confirmation = page.getByRole("dialog", { name: "Apply this local correction?" });
        await confirmation.getByText(offer.description, { exact: false }).waitFor();
        eq(posts.length, start, "review does not apply a correction");
        says[path] = () => Response.json({ error: "Lost reply" }, { status: 503 });
        await confirmation.getByRole("button", { name: "Apply local correction" }).press("Enter");
        const check = button("Check correction status");
        await check.waitFor();
        eq([await review.count(), await button("Record repair reference").count(), await button("Import signed report").count()],
          [0, 0, 0], "a stale available projection after submission offers only status");
        const pins = { receipt: missed.receipt, expectation_sha256: missed.observation.expectation_sha256,
          boundary_sha256: missed.observation.boundary_sha256, miss, review_sha256 };
        eq(posts.slice(start), [{ path, body: { ...pins, mode: "apply" } }], "the approved correction sends only receipt pins");
        stage = { ...missed, observation: { ...missed.observation, correction: { ...offer, state: "reserved" } } };
        await button("Refresh evidence").press("Enter");
        const unfinished = button("Review unfinished correction");
        await unfinished.press("Enter");
        const resume = page.getByRole("dialog", { name: "Finish this local correction?" });
        await resume.getByText(offer.description, { exact: false }).waitFor();
        eq(posts.length, start + 1, "a stopped reservation still needs fresh owner confirmation");
        eq([await check.count(), await button("Record repair reference").count()], [0, 0], "the stopped reservation offers exact resume only");
        says[path] = () => {
          stage = { ...applied, observation: { ...applied.observation, correction: { ...applied.observation.correction, state: "unconfirmed" } } };
          return Response.json({ error: "Lost reply" }, { status: 503 });
        };
        await resume.getByRole("button", { name: "Confirm and finish" }).press("Enter");
        await check.waitFor();
        eq(posts.slice(start + 1), [{ path, body: { ...pins, mode: "resume" } }], "resume sends only the original consent pins");
        eq([await review.count(), await unfinished.count(), await button("Import signed report").count(),
          await evidence.getByText("Local correction confirmed at", { exact: false }).count()], [0, 0, 0, 0],
          "a signed effect without the Hub observation receipt still offers only reconciliation");
        says[path] = () => { stage = applied; return Response.json({ error: "Lost reply" }, { status: 503 }); };
        await check.press("Enter");
        await evidence.getByText("Local correction confirmed at", { exact: false }).waitFor();
        eq(posts.slice(start + 2), [{ path, body: { ...pins, mode: "reconcile" } }], "a lost reply only allows exact status reconciliation");
        const box = evidence.getByRole("textbox", { name: "Signed observation JSON" });
        await box.fill(JSON.stringify(second));
        ok(await button("Import signed report").isDisabled(), "an independent window starting at the effect time cannot be imported");
        eq(await evidence.getByText("Independent observation confirmed local recovery", { exact: true }).count(), 0,
          "effect readback does not establish recovery");
        stage = { ...applied, observation: { ...applied.observation, correction: undefined } };
        await button("Refresh evidence").press("Enter");
        await evidence.getByText("Refresh evidence for the original move to recover the exact status.").waitFor();
        eq([await review.count(), await button("Record repair reference").count(), await button("Import signed report").count()],
          [0, 0, 0], "an effect without its Hub proof holds actions even when correction metadata disappears");
        eq(await evidence.getByText("Local correction confirmed at", { exact: false }).count(), 0,
          "an effect does not earn confirmation when the applicable correction projection is missing");
      } finally { delete says[path]; rehearsalRead = undefined; writerRole = undefined; programs = []; await close(); }
    });
    await leg("G18 a goal opened from Home returns to the same Home panel in this tab", async () => {
      programs = [G.working];
      const home = "#home?flow=needs";
      const { page, close } = await open("desktop", "light", home.slice(1), 'button[aria-label="New work"]');
      try {
        await page.evaluate((target: string) => { location.hash = target; }, `#goal/${idOf(G.working)}?repo=web`);
        const back = page.locator('[data-testid=goal-page] a:text-is("Home")');
        await back.waitFor();
        eq(await back.getAttribute("href"), home, "back restores the originating Home panel");
        await back.click();
        eq(await page.evaluate("location.hash"), home, "the same Home panel is visible again");
      } finally { await close(); }
    });
  }
} catch (e) { console.log(`FAIL G9 to G16 setup: ${String((e as Error).message).slice(0, 400)}`); }
finally { await browser?.close().catch(() => undefined); await server?.stop(true); rmSync(dir, { recursive: true, force: true }); }
process.exit(0);
