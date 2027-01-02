import "./home-guard.ts";
import { createHash } from "node:crypto";
// The Hub's newer pages (#925 to #1024) and its text fields (#814), as data for the browser legs of control-ui.ts: one fixed answer for each route, the
// pages to look at, and what a person types into each field with what must be sent. New file: control-ui.ts runs the browser and holds the older pages'
// answers inside its own block; nothing could be read from there. No test here, and no number that a real Hub showed.
const ago = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

/** What a person writes: long, with quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, a path with "..", an address and several lines. */
export const WORDS = `- Please keep the "Save" button where it is: it's what people click first (see docs/ui/settings.md)... and don't change the public API.
- Import the totals from ../utils, not from ./old; 50% of the rows & every "Cancel" link are wrong on iOS 26/27.

The page is https://shop.example.com/settings?tab=team#people. ${"Say why in the pull request, and keep the change small. ".repeat(12)}`.trim();
/** The same in one line, for a field that holds one. */
export const LINE = `the "Save" button: it's what people click first (see docs/ui/settings.md)... don't change ../api & keep 50%`;

export const GOAL = "2b3c4d5e6f7a8b9c";
const GOAL_DIGEST = GOAL + "a".repeat(48);
const REPLACEMENT_GOAL = "a3b4c5d6e7f80910";
const REPLACEMENT_GOAL_DIGEST = REPLACEMENT_GOAL + "f".repeat(48);
const ledgerLine = (id: string, text: string, state: string, o: Record<string, unknown> = {}) => ({ id, text, state, carried_by: [], ...o });
const goal = {
  program_id: GOAL, goal: "Let teams share one account, with invites by email and a page that lists every member.", state: "waiting", bucket: "needs", origin: "acme/shop", repo: "acme/shop", waiting_for: { reason: "an answer", resets_at: null }, change_id: `program-${GOAL}`, record: ".loki/milestones/x.json", wave: 2,
  questions: [{ part: "p2", run_id: "e10-g2", question: "Who may invite somebody: every member, or only the person who opened the account?", answer_with: "x" }],
  parts: [{ id: "p1", wave: 1, title: "Invites by email", state: "done", run_id: "e10-g1", receipt: null, note: null }, { id: "p2", wave: 2, title: "The page that lists every member", state: "held", run_id: "e10-g2", receipt: null, note: null }],
  acceptance: { proven: 1, total: 4, open: 2, dropped: [], lines: [] }, answers: 1, usd_so_far: 4.2, cost_measured: 2, cost_runs: 2, elapsed_s: 5400, opened_by: { host: "studio", pid: 1, this_host: true, alive: true }, next: "x", pull_request: null,
  ledger: { lines: [ledgerLine("L1", "A member can invite somebody by email", "shown", { shown_by: { order: "p1", statement: ".loki/runs/e10-g1/receipt.json" }, carried_by: ["p1"] }), ledgerLine("L2", "The page lists every member with their role", "open", { carried_by: ["p2"] }), ledgerLine("L3", "An invite can be taken back", "open", { proposed_drop: "the mail service cannot unsend" }), ledgerLine("L4", "The account can be handed over", "dropped", { dropped: { reason: "one owner is enough for now", agreed_by: "ana", at: ago(20) } })], shown: 1, open: 2, dropped: 1, asks: { total: 1, open: [{ id: "Q1", kind: "drop", text: "drop L3" }] }, days: 1.5 },
};
export const need = (id: string, kind: string, title: string, why: string, o: Record<string, unknown> = {}) => ({ id, kind, title, repo: "acme/shop", why, at: ago(2), link: "#run/s/ask", run: { source_id: "s", run_id: "ask" }, question: null, items: [], pr_url: null, goal: null, ...o });
const question = { summary: "Should the total be rounded for each line, or once at the end?", choices: ["For each line", "Once at the end"], decidable: true, details: "Both ways are used in this project: src/cart.ts rounds each line, src/invoice.ts rounds once." };

const checksOf = (o: Record<string, unknown> = {}) => ({ health: { status: "healthy", url: "https://shop.example.com", note: "answered 200" }, scripts: [{ script: "checks/pay-by-card.sh", ok: true, note: "passed" }], errors: { state: "watched", note: "0 new errors in 300 seconds (2 allowed)", new_errors: 0, allowed: 2 }, ...o });
const shipLine = (id: string, kind: string, environment: string | null, at: number, data: Record<string, unknown>, o: Record<string, unknown> = {}) => ({ id, kind, at: ago(at), target: environment ? "web" : null, environment, commit: "4f1c2ab9d0e8", by: null, trusted: true, data, ...o });
const place = (environment: string, o: Record<string, unknown> = {}) => ({ target: "web", environment, commit: "4f1c2ab9d0e8", state: "live", healthy: true, url: "https://shop.example.com", at: ago(20), verified: true, rehearsal: false, database: null, ...o });
const slice = (name: string, step: string, o: Record<string, unknown> = {}) => ({ slice: name, step, tests: step === "planned" ? null : 48, held_out: step === "planned" ? null : 12, branch_pct: step === "planned" ? null : 81.4, runtime: step === "planned" ? null : "Python 2.7.18", built: null, proven: null, held: null, targets: [], ...o });
const fact = (id: string, state: string, title: string, o: Record<string, unknown> = {}) => ({ id, source: "acme/shop", kind: "rule", title, text: title, date: "2026-12-10T00:00:00Z", commit: "4f1c2ab9d0e8", url: null, path: "src/money/round.ts", state, ...o });
const record = (o: Record<string, unknown>) => ({ type: "action", id: "1", ts: ago(3), actor: "user:mia@acme", action: "run.answer", target: "s/ask", result: "200", detail: null, repo: "acme/shop", issue: null, started_by: null, session: null, trigger: null, login_kind: null, runner: null, provider: null, model: null, loki_version: null, pr_url: null, cost_usd: null, ...o });

const event = (seq: number, type: string, stage: string | null, data: Record<string, unknown>) => ({ v: 1, seq, ts: new Date(Date.parse("2026-12-20T10:00:00Z") + seq * 60_000).toISOString(), run: "x", type, stage, data });
const rounds = [event(0, "run.started", null, { provider: "claude", model: "small-model", adapter: "claude-code" }), event(1, "stage.started", "implement", {}), event(2, "session.started", "implement", { model: "small-model" }), event(3, "cost", "implement", { usd: 1.25, model: "small-model" }),
  event(4, "stage.completed", "implement", {}), event(5, "next.decided", "fix", { round: 0, next: "change_model", reason: "The same test failed twice", by: "model", fallback: false }), event(6, "route.escalated", "fix", { from: "small-model", to: "strong-model", reason: "The same test failed twice", by: "model" }),
  event(7, "stage.started", "fix", {}), event(8, "session.started", "fix", { model: "strong-model" }), event(9, "cost", "fix", { usd: 0.8 }), event(10, "fix.round", "fix", { round: 1, model: "strong-model", escalated: true, withheld: 1, groups: [{ signature: "vitest:tests/total.test.ts", count: 2, sample: "x" }] }),
  event(11, "stage.completed", "fix", {}), event(12, "run.completed", null, { verdict: "VERIFIED", not_proven: [] })];

/** A change that is live in production of two repositories: Deploys draws it as one card that can be taken back. */
const move = { id: "program-20261220T110000Z-a1", kind: "program", at: ago(22), target: "web", environment: "production", by: "ana", trusted: true, data: { program: GOAL, composite_sha256: "a".repeat(64), order: ["api", "."], moved: [{ step: "api", end: "accepted" }, { step: ".", end: "accepted" }], rolled_back: [], reverse: false, rehearsal: false, ok: true }, titles: { api: "acme/api", ".": "acme/shop" } };
/** The one button of an edited record asks for a sentence first; Needs you and the run's page both draw it from this. */
const notTrusted = { id: "not_trusted", label: "Do not trust this run", primary: true, method: "POST", path: "/v1/runs/s/edited/distrust", body: {}, ask: [{ name: "why", label: "Why", required: true }], confirm: null, instead: null };
const edited = { kind: "edited", say: "Its record was edited after it was signed.", record: "edited" };
/** The Connections section, fixed: one group of each kind that has rows, a default row, a stand-in row that passed, a row that was removed, a row that was never asked. */
export const CONNECTIONS = (() => {
  const base = { is_default: false, stand_in: false, can: ["Reads the issue and opens a pull request for it."], cannot: [], key_where: null, mark: "not run", mark_words: "not run", against: null, checked_at: null, last_answered_at: null, last_answer: null, last_note: null, off: false, actions: ["test", "remove"], remove_instead: null };
  const row = (kind: string, name: string, title: string, o: Record<string, unknown> = {}) => ({ ...base, id: `${kind}/${name}`, kind, name, title, ...o });
  return {
    read_at: "2026-12-22T09:00:00.000Z",
    groups: [["code-host", "Where the code lives"], ["deploy", "Where apps go"], ["database", "Databases"], ["secrets", "Where keys are kept"], ["notices", "Where you are told"], ["model", "Model endpoints"], ["trigger", "When work starts by itself"]].map(([kind, title]) => ({ kind, title })),
    rows: [
      row("code-host", "git", "Plain git", { is_default: true, actions: ["test"], remove_instead: "Plain git is what Loki falls back to, so it cannot be removed.", can: ["Pushes a branch to the remote."], cannot: [{ call: "openOrUpdatePr", why: "plain git has no pull requests." }], mark: "stand-in", mark_words: "passed on a test copy", against: "a local folder standing in for the remote", checked_at: "2026-12-22T08:00:00.000Z", stand_in: true, last_answered_at: "2026-12-22T08:30:00.000Z", last_answer: "answered", last_note: "It answered." }),
      row("code-host", "github", "GitHub", { key_where: "the gh login on this machine" }),
      row("deploy", "kubernetes", "Kubernetes", { key_where: "a kubeconfig file", off: true, actions: ["test", "put_back"] }),
      row("database", "postgres", "Postgres", { key_where: "the secret store, under DATABASE_URL" }),
      row("secrets", "file", "A file of keys", { is_default: true, actions: ["test"] }),
      row("notices", "webhook", "A webhook", { key_where: "LOKI_WEBHOOK_URL in this Hub's settings" }),
      row("model", "endpoint", "A model endpoint", { last_answered_at: "2026-12-22T08:45:00.000Z", last_answer: "did not answer", last_note: "It did not answer." }),
      row("trigger", "schedule", "A schedule", { can: ["Starts a job at the times a five-field cron names."], key_where: "A schedule needs no key.", actions: ["test"], remove_instead: "A job names what starts it in its file; change the file." }),
    ],
  };
})();

// ---- 13.13: a change with its reading, a recurring job, the door of an app with its plan, and where a person is told ----
const act = (id: string, label: string, path: string, o: Record<string, unknown> = {}) => ({ id, label, primary: false, method: "POST", path, body: {}, ask: [], confirm: null, instead: null, ...o });
const CONFIRM = { name: "confirm", label: "Type production to confirm", required: true };
const change = (id: string, title: string, reading: "look" | "routine", o: Record<string, unknown> = {}) => need(id, "approval", title, "Loki finished it and holds it for you.", {
  pr_url: "https://github.com/acme/shop/pull/12", link: "#run/s/many", run: { source_id: "s", run_id: id }, items: reading === "look" ? [{ id: "i1", plain: "The filter was not tried on a phone.", file: "src/orders/Filter.tsx" }] : [], actions: [act("open_pr", "Open the pull request", "/v1/x")],
  risk: { tier: reading === "look" ? "high" : "low", reading, reasons: reading === "look" ? ["It changes how people sign in.", "It adds a column to a table that holds orders."] : ["It changes words on one page."], not_checked: reading === "look" ? ["The migration was not run on a copy of the real data."] : [], kind: "auth", record: { kind: "auth", calls: 2, wrong: 2 }, mine: null,
    look: reading === "look" ? [{ path: "src/server/session/refresh-token-middleware.ts", line: 118, why: "The check on the token moved.", href: "https://github.com/acme/shop/pull/12/files" }, { path: "db/0042_orders.sql", line: null, why: "A column is added.", href: null }] : [],
    wrong_call: act("wrong_call", "Loki read the risk wrong", "/v1/needs/wrong-call", { ask: [{ name: "said", label: "Too high or too low", required: true }, { name: "note", label: "Why", required: false }] }) }, ...o });
const WORD: Record<string, string> = { green: "Working", red: "Needs a look", off: "Off", waits: "Waits for your yes" };
const job = (name: string, lamp: string, lamp_why: string, o: Record<string, unknown> = {}) => ({ id: name, name, repo: "github.com/acme/shop", file: `loki/jobs/${name}.json`, sha256: "a".repeat(64), when: "every day at 02:00 (UTC)", what: "Remove code nothing uses", where: "github.com/acme/shop", leave: "nothing beyond a draft; up to 20 starts; until 2027-01-31", owner: "ana", stand_in: "ben", off: lamp === "off", off_by: null, off_at: null, waits: lamp === "waits" ? "moved" : null, on_by: lamp === "off" || lamp === "waits" ? null : "ana", next_due: lamp === "off" || lamp === "waits" ? null : ago(-9), lamp, lamp_word: WORD[lamp], lamp_why,
  runs: [], runs_total: 0, usd_total: null, usd_runs: 0, pace_usd_week: null, pace_say: "not measured", call: null, moved_from: null, trace_id: null, actions: lamp === "waits" ? [act("on", "Turn on", "/v1/jobs/x/on"), act("off", "Leave it off", "/v1/jobs/x/off")] : lamp === "off" ? [act("on", "Turn on", "/v1/jobs/x/on")] : [act("run_once", "Run once now", "/v1/jobs/x/run"), act("off", "Turn off", "/v1/jobs/x/off")], ...o });
const JOBS = [
  job("nightly-tidy", "green", "The last start was on time, and a run followed.", { runs_total: 2, usd_total: 1.7, usd_runs: 1, pace_usd_week: 11.9, pace_say: "about $11.90 a week at this pace", trace_id: "a".repeat(32), runs: [
    { firing: "f1", due_at: ago(15), fired_at: ago(15), cause: "schedule", late: false, state: "fired", note: null, by: null, run: { source_id: "s", run_id: "rounds" }, label: "VERIFIED", usd: 1.7 },
    { firing: "f2", due_at: ago(39), fired_at: ago(36), cause: "schedule", late: true, state: "fired", note: "2 earlier times were missed.", by: null, run: { source_id: "s", run_id: "many" }, label: "NOT_PROVEN", usd: null }] }),
  job("release-notes", "red", "The last start was refused: the folder is in use by another run.", { when: 'when a signed web call comes from the sender "jobs/build.key"', next_due: null, call: "http://127.0.0.1:47000/v1/jobs/release-notes/fire", runs: [{ firing: "f3", due_at: ago(2), fired_at: ago(2), cause: "webhook", late: false, state: "refused", note: "The folder is in use by another run.", by: null, run: null, label: null, usd: null }] }),
  job("old-nightly", "waits", "It was an old schedule. It is off and starts nothing until you turn it on.", { owner: "Nobody owns this job yet. Name an owner and a stand-in in its file.", stand_in: "", moved_from: "schedules.json:old-nightly" })];
const WEB_DEPLOY = "ship-20261218T100000Z-aaaa01", API_DEPLOY = "ship-20261221T091000Z-aaaa02";
const DOOR = [{ target: "web", open: { environment: "production", url: "https://shop.example.com" }, actions: [act("put_staging", "Put it in staging", "/v1/ship/to", { body: { repo: "github.com/acme/shop", target: "web", environment: "staging" } }), act("put_live", "Put it live", "/v1/ship/to", { body: { repo: "github.com/acme/shop", target: "web", environment: "production" }, ask: [CONFIRM] }),
  act("take_back", "Take back live", "/v1/ship/rollback", { body: { repo: "github.com/acme/shop", target: "web", environment: "production", expected_deploy: WEB_DEPLOY }, ask: [{ name: "reason", label: "Reason", required: true }, CONFIRM], confirm: null })] }];
const PLAN = { digest: "d".repeat(64), can_decide: true, plans: [{ target: "web", environment: "production", provider: "kubernetes", commit: "4f1c2ab9d0e8", keys_from: "the secret store", ok: true, changes: ["Replace build 9b8c7d6 with 4f1c2ab", "Run 1 migration: adds the column orders.note", "Keep 3 copies running"], note: "The old build stays until the new one answers.", blocked: [], next: null, tried: { adapter: "kubernetes", mark: "stand-in", words: "passed on a stand-in", against: "a local cluster", checked_at: ago(50) } }] };
const CHOICE = { person: "ana", say: null, channels: ["slack", "email"], available: [["webhook", false], ["email", true], ["slack", true], ["teams", true]].map(([channel, set]) => ({ channel, set, off: false, where: set ? `LOKI_${String(channel).toUpperCase()} in this Hub's settings` : "", stand_in: false })),
  record: [{ question_key: "s/ask/1", channel: "slack", outcome: "failed", note: "It answered 500", stand_in: false, at: ago(3), run: { source_id: "s", run_id: "ask" } }, { question_key: "s/ask/1", channel: "email", outcome: "delivered", note: null, stand_in: true, at: ago(3), run: { source_id: "s", run_id: "ask" } }] };

/** A finished goal with two writing repositories, as the owner's page reads it: control-goals.ts and the rehearsal fields below share it. finished: a finished goal of the caller; at: minutes ago. */
export const writerFixtureOf = (finished: Record<string, unknown>, at: (min: number) => string) => {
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
  const goal = { ...finished, goal: "Restore the order writers.", goal_sha256: program + "a".repeat(48), program_id: program, repo, fresh: true,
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
};

// These are public Hub projections. The UI checks shape and readback. The
// live writer fixture in control-queue exercises the observer signature.
export function writerObservationOf(writerFixture: ReturnType<typeof writerFixtureOf>, now: number, catalog = false) {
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
/** One fixed answer for each route, by its path. row: a run row of control-ui.ts. */
export function pageAnswers(row: (o: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  const run = (id: string, o: Record<string, unknown> = {}) => row({ source_id: "s", run_id: id, origin_repo: "acme/shop", issue_ref: "acme/shop#4", title: "Round the invoice totals to two decimals", provider: "claude", model: "small-model", started_at: ago(5), ended_at: ago(4), verdict: "VERIFIED", status: "completed", cost_usd: 2.05, elapsed_s: 1260,
    stages: ["intake", "plan", "implement", "prove", "seal"].map((stage) => ({ stage, status: "completed", duration_s: 60, started_at: ago(5), completed_at: ago(4) })), stages_completed: ["intake", "plan", "implement", "prove", "seal"], receipt: null, not_proven: [], acceptance: [], ...o });
  const open = Array.from({ length: 40 }, (_, i) => `outside stated scope: src/part-${i + 1}/index.ts (the "db" folder)`);
  const tenants = [{ id: "main", name: "Ana's work", owner: true, people: 1, repos: [] }, { id: "acme", name: "Acme", owner: false, people: 3, repos: ["acme/shop", "acme/api"] }];
  const counts = { needs: 1, running: 1, delivered: 1, history: 0, all: 3 };
  const facet = (...v: string[]) => ({ values: v.map((value) => ({ value, n: 1 })), more: false });
  const replacement = {
    ...goal, program_id: REPLACEMENT_GOAL, goal_sha256: REPLACEMENT_GOAL_DIGEST, fresh: true,
    goal: "Lower order errors in the staging rehearsal.", state: "finished", bucket: "history",
    workspace_checks: { checked: true, name: "Order service", held: null, expectation_sha256: "1".repeat(64),
      composite_sha256: "2".repeat(64), members: [], observations: [] },
    ledger: { ...goal.ledger, outcome: {
      id: "1".repeat(64), goal_sha256: REPLACEMENT_GOAL_DIGEST, request_ref: "order-8", owner: "orders",
      metric: "order_errors", baseline: 1, target: 0, direction: "decrease", window_seconds: 60,
      observation: "pending", observer: { target: "orders", environment: "staging", min_samples: 1, max_age_s: 600 },
      replacement: { scope: "rehearsal", goal_sha256: REPLACEMENT_GOAL_DIGEST, expectation_sha256: "1".repeat(64),
        move: "move-b", composite_sha256: "2".repeat(64), release_sha256: "3".repeat(64), installation_sha256: "4".repeat(64),
        boundary_sha256: "5".repeat(64), target: "orders", environment: "staging", deployed_at: ago(1), state: "awaiting_reference",
        source: { move: "move-a", composite_sha256: "6".repeat(64), release_sha256: "7".repeat(64),
          installation_sha256: "8".repeat(64), boundary_sha256: "9".repeat(64),
          miss: "receipt-original-miss", miss_sha256: "a".repeat(64), opened_at: ago(2) } },
    } },
  };
  return {
    "/health": { version: "13.0.0", installed_version: "13.0.0", pid: 1 },
    "/v1/runs": { runs: [], total: 0, next_cursor: null },
    "/v1/changes": { changes: [], total: 0, next_cursor: null },
    "/v1/pr-state": { states: {}, checking: false },
    "/v1/work": { work: [], total: 0, runs: 0, next_cursor: null, goals: [goal], counts, results: { pieces: 0, ended: 0, verified: 0, unchecked: 0, spend_usd: 0, unpriced: 0, cost_per_verified_usd: null, cost_per_verified_n: 0 }, facets: { actors: facet(), models: facet(), runners: facet(), repos: facet("acme/shop", "acme/api") }, caps: { act: true, queue: false, repo_local: null, start: true, start_who: null } },
    "/v1/whoami": { kind: "owner", actor: "ana" },
    "/v1/repos": { repos: ["shop", "api"], default_repo: "shop" },
    "/v1/workspace": { repos: [], folders: {}, recorded: Array.from({ length: 14 }, (_, i) => `acme/service-${String(i + 1).padStart(2, "0")}`) },
    "/v1/programs": { read_at: ago(0), skipped: [], programs: [goal] },
    [`/v1/programs/${GOAL}`]: { ...goal, read_at: ago(0) },
    [`/v1/programs/${REPLACEMENT_GOAL}`]: replacement,
    [`/v1/programs/${GOAL}/plan`]: { program_id: GOAL, goal_sha256: GOAL_DIGEST, outcome_state: "absent", revision: "a".repeat(64), text: "Plan", lines: [{ id: "L1", text: "A member can invite somebody by email", state: "open" }], shown: { at: ago(0.1), on: "record", waits: true, until: null }, waiting: true, how: ["go"] },
    "/v1/grants": [], "/v1/org/caps": { caps: [] }, "/v1/org/sign-in": { provider: null }, "/v1/stop": { stops: [] }, "/v1/runners": { runners: [], thresholds: { live_s: 180, gone_s: 86400 } },
    "/v1/needs": { total: 9, next_cursor: null, can: { answer: true }, others: 0, changes: [change("ch1", "Sign people out after an hour without use", "look"), change("ch2", "Say Sign out, not Log off", "routine"), change("ch3", "Fix a typing error on the help page", "routine")], items: [need("jobs:moved", "hold", "Your old schedules are recurring jobs now", "They are off. Turn on what should start by itself again.", { run: null, link: "#work?view=jobs", repo: "github.com/acme/shop", actions: [act("on", "Turn them all on", "/v1/jobs/on", { primary: true }), act("off", "Leave them all off", "/v1/jobs/off"), act("seen", "I have read what was left out", "/v1/jobs/left-out")],
      jobs: ["nightly-tidy", "weekly-review"].map((name, i) => ({ id: name, name, repo: "github.com/acme/shop", when: i ? "every Monday at 09:00" : "every day at 02:00", what: "Remove code nothing uses", note: i ? "It was turned off before, too." : null, actions: [act("on", "Turn on", `/v1/jobs/${name}/on`), act("off", "Leave it off", `/v1/jobs/${name}/off`)] })), left_out: [{ repo: "github.com/acme/shop", name: "morning-report", why: "it printed a report and started no work" }] }),
      need("a", "question", "Round the invoice totals to two decimals", "It needs a decision from you.", { question }),
      need("b", "approval", "Add a search filter to the orders page", "Loki finished it and holds it for you.", { items: [{ id: "i1", plain: "The filter was not tried on a phone.", file: "src/orders/Filter.tsx" }], pr_url: "https://github.com/acme/shop/pull/12", link: "#run/s/many" }),
      need("c", "hold", "Move the settings page to the new layout", "Sign in to your AI provider again, then it goes on.", { run: null, link: `#goal/${GOAL}` }),
      need("d", "hold", "A deploy to production", "The error count rose after it. Take it back or accept it, in a terminal.", { run: null, link: "#deploys?repo=github.com%2Facme%2Fshop" }),
      need("e", "hold", "Keep the search text after a reload", "Its record was edited after it was signed.", { run: { source_id: "s", run_id: "edited" }, link: "#run/s/edited", odd: edited, actions: [notTrusted] })] },
    "/v1/runs/s/edited": run("edited"),
    "/v1/work/edited": PIECE({ id: "edited", change_id: "edited",
      latest: { ...ATTEMPT, run_id: "edited" }, shown: { ...ATTEMPT, run_id: "edited" },
      runs: [{ ...ATTEMPT, run_id: "edited" }] })["/v1/work/rounds"],
    // the run page asks for its work by the run's own id
    "/v1/work/run:s/edited": PIECE({ id: "edited", change_id: "edited",
      latest: { ...ATTEMPT, run_id: "edited" }, shown: { ...ATTEMPT, run_id: "edited" },
      runs: [{ ...ATTEMPT, run_id: "edited" }] })["/v1/work/rounds"],
    "/v1/work/foreign-detail": PIECE()["/v1/work/rounds"],
    "/v1/runs/s/publication-held": run("publication-held", { receipt: { sha256: "a".repeat(64), signed: true, verdict: "VERIFIED", path: ".loki/runs/publication-held/receipt.json" } }),
    "/v1/runs/s/publication-held/publish": { source_id: "s", run_id: "publication-held", receipt_sha256: "a".repeat(64), state: "unconfirmed" },
    "/v1/runs/s/edited/result": { lines: { label: "EDITED", done: "Its record was edited, so what was done is not known.", left: "Look at the change yourself.", who: "you", next: "Do not merge it on this record.", command: null, left_items: [], left_raw: null, left_count: 1, can_rerun: false, ended: "finished" }, odd: edited, actions: [notTrusted] },
    "/v1/runs/s/rounds/safety": { trace: { id: null, link: null }, agents: [], network: { reached: [], refused: [], commands: 0, denied: 0, sessions: 2, log_sha256: null, source: "none" }, watch: [], trust: { state: "trusted", why: null, by: null, at: null } },
    "/v1/runs/s/ask": run("ask", { status: "blocked", verdict: "BLOCKED", blocked_question: question.summary, question }),
    "/v1/runs/s/live": run("live", { status: "running", verdict: null, ended_at: null, current_stage: "implement", stages_completed: ["intake", "plan"] }),
    "/v1/runs/s/live/steer": { feed: [{ id: "d1", kind: "direction", at: ago(1), status: "applied", line: "Direction applied", preview: "Use blue" }], can_steer: true, why_not: null, can_stop_after_step: true },
    "/v1/runs/s/many": run("many", { verdict: "NOT_PROVEN", not_proven: open, not_proven_plain: open.map((raw) => ({ raw, plain: raw, holds: "no", kind: "scope" })) }),
    "/v1/runs/s/rounds": run("rounds", { receipt: { sha256: "a".repeat(64), signed: true, verdict: "VERIFIED", path: ".loki/runs/rounds/receipt.json" } }),
    "/v1/runs/s/rounds/events": { events: rounds, next_after: null },
    "/v1/runs/s/rounds/app-proof": { problem: null, videos: 1, reach: "this_computer", page: { id: "p_0123456789abcdef", path: "/proof/p_0123456789abcdef", run_id: "rounds", videos: false, shared_at: ago(1), current: true }, proof: { app: "acme/shop", run_id: "rounds", made_at: ago(4), commit: "4f1c2ab9d0e8", label: "NOT PROVEN", label_version: "1", unproven: "1 line was not shown to work.", live_url: "https://preview.example.com", lines: [
      { n: 1, line: "The total has two decimals", state: "shown", here: { state: "shown", transcript: null, video: null, video_kept_back: false, reason: "saw 3 rows" }, live: { state: "shown", transcript: null, video: null, video_kept_back: false, reason: "saw 3 rows" }, reason: "" }, { n: 2, line: "A guest can pay", state: "not_shown", here: { state: "shown", transcript: null, video: null, video_kept_back: false, reason: "the page said paid" }, live: { state: "not_shown", transcript: null, video: null, video_kept_back: false, reason: "the button is missing" }, reason: "not shown on the live link" }] } },
    "/v1/knowledge": { sources: [{ id: "a", name: "acme/shop", kind: "code", synced_at: ago(30), commit: "4f1c2ab9d0e8", items: { current: 212, stale: 3, retired: 9 }, behind: true, note: null }, { id: "b", name: "confluence:SHOP", kind: "documents", synced_at: ago(2), commit: null, items: { current: 41, stale: 0, retired: 1 }, behind: false, note: null }] },
    "/v1/knowledge/facts": { total: 266, next_cursor: "50", measured: { at: ago(26), stale: { cases: 9, served: 0 }, leaks: { cases: 12, served: 0 } }, facts: [
      fact("1", "stale", "Money is rounded once, at the end of an invoice", { why_stale: "src/money/round.ts changed on 2026-12-19", text: "Money is rounded once, at the end of an invoice. Rounding each line gave totals that were a cent off." }),
      fact("2", "current", "Refunds over 200 need a manager", { source: "confluence:SHOP", kind: "page", commit: null, path: null, url: "https://acme.example.com/wiki/refunds" }), fact("3", "retired", "Prices are kept in cents", { why_stale: "its check failed: npm run check:prices" })] },
    "/v1/ship/history": { can_decide: true, repos: [{ repo: "github.com/acme/shop", door: DOOR, programs: [move], environments: [place("production", { deploy: WEB_DEPLOY, commit: "9b8c7d6e5f4a" }), place("production", { deploy: API_DEPLOY, target: "api", state: "held", verified: false }), place("staging", { state: "held", verified: false }), place("preview", { state: "unknown", healthy: false, url: null })], history: [
      shipLine(API_DEPLOY, "deploy", "production", 7, { end: "held" }, { target: "api" }),
      shipLine(WEB_DEPLOY, "deploy", "production", 72, { end: "accepted", statement: "deploys/ship-1.json", checks: checksOf(), decision: { action: "accept", reason: "the app answers and every check that ran passed", by: "rule" } }, { commit: "9b8c7d6e5f4a" }),
      shipLine("ship-20261220T100000Z-b2", "deploy", "production", 24, { end: "rolled back", statement: "deploys/ship-2.json", checks: checksOf({ health: { status: "FAILED_HEALTH", url: null, note: "answered 500" }, scripts: [{ script: "checks/pay-by-card.sh", ok: false, note: "the pay button did nothing" }] }), decision: { action: "roll_back", reason: "the app answered 500 after the deploy", by: "model" }, rolled_back: { ok: true, to: "9b8c7d6e5f4a", data: { note: "no migration was recorded for reversal" } } }),
      shipLine("ship-20261220T120000Z-c3", "yes", "production", 21, {}, { by: "ana" }), shipLine("ship-20261221T090000Z-e5", "deploy", "staging", 6, { end: "held", checks: checksOf({ errors: { state: "watched", note: "7 new errors in 300 seconds (2 allowed)", new_errors: 7, allowed: 2 } }), decision: { action: "hold", reason: "the error count rose after it", by: "model" } }),
      shipLine("ship-20261221T100000Z-f6", "approval", null, 4, { class: "production-data", note: "one new column, nothing is removed" }, { by: "sam" })] }] },
    "/v1/transforms": { unread: [{ repo: "crm", id: "mod-20261201T100000Z-abc124" }], moves: [{ id: "mod-20261220T100000Z-abc123", repo: "old-billing", to: "python3", branch: "loki/transform-mod-20261220T100000Z-abc123", old_commit: "4f1c2ab9d0e8", started_at: "2026-12-20T10:00:00Z", pr_url: "https://github.com/acme/billing/pull/4", slices: [
      slice("invoice_totals", "proven", { proven: { compared: 48, commit: "b" }, targets: [{ target: "staging", side: "new", at: "2026-12-20T10:00:00Z", by: "ana" }, { target: "production", side: "new", at: "2026-12-21T10:00:00Z", by: "ana" }] }), slice("tax_rates", "proven", { proven: { compared: 48, commit: "b" }, targets: [{ target: "staging", side: "old", at: "2026-12-21T10:00:00Z", by: "ana" }] }),
      slice("refunds", "held", { held: { at_step: "prove", reasons: ["2 recorded tests differ", "test 4: 10.00 became 10.0"] } }), slice("monthly_export", "captured"), slice("yearly_report", "planned")] }] },
    "/v1/repos/issues": { repo: "acme/shop", key: "github.com/acme/shop", prs_checked: true, truncated: false, can_start: true, cannot_start_why: null, checkouts: [], issues: [{ number: 4, title: "Round the invoice totals", url: "https://github.com/acme/shop/issues/4", labels: ["bug"], updated_at: ago(9), covered_by_pr: null, last_run: null }] },
    "/v1/connections": CONNECTIONS,
    "/v1/jobs": { read_at: ago(0), keeper: { alive: true, last_tick_at: ago(0) }, bad: [{ repo: "github.com/acme/api", file: "loki/jobs/weekly.json", why: "when.cron cannot be read: it has 4 fields, not 5." }], jobs: JOBS },
    "/v1/notices/choice": CHOICE,
    "/v1/ship/plan": PLAN,
    "/v1/providers": { providers: [{ id: "claude", installed: true, version: "2.1.0", auth_present: false, tiers: {} }, { id: "opencode", installed: true, version: "1.0.0", auth_present: false, tiers: {} }], catalog_updated: null },
    "/v1/orgs": { orgs: tenants },
    "/v1/org/members": { org: "main", members: [{ user_id: "mia", role: "operator", email: "mia@example.com", name: "Mia Lindqvist" }, { user_id: "sam@example.com", role: "viewer", email: null, name: null }, { user_id: "ana", role: "owner", email: "ana@example.com", name: "Ana" }] },
    "/v1/org/people": { org: "main", month: "2026-12", people: [["mia", "operator", "mia@example.com", "Mia Lindqvist"], ["sam@example.com", "viewer", null, null], ["ana", "owner", "ana@example.com", "Ana"]].map(([user_id, role, email, name]) => ({ user_id, role, email, name, last_seen: null, spent_usd: 0, unpriced_runs: 0 })) },
    "/v1/org/tokens": { org: "main", tokens: [{ id: "t1", name: "nightly-report", org_id: "main", user_id: null, role: "viewer", scopes: ["runs:read"], created_at: ago(900), expires_at: null, revoked_at: null, last_used_at: ago(3) }] },
    "/v1/org/endpoints": { org: "main", endpoints: [{ host: "*.models.example.net", set_by: "ana", set_at: ago(200) }, { host: "api.example.com", set_by: "ana", set_at: ago(200) }] },
    "/v1/org/retention": { org: "main", retention: { runs: null, events: 90, audit: 400, facts: null } },
    "/v1/audit/records": { next_cursor: "x", facets: { people: ["ana", "mia", "user:mia@acme"], actions: ["endpoint.add", "run.answer", "run.end", "run.start"] }, records: [record({}),
      record({ type: "run", action: "run.start", id: "s/rounds", target: "s/rounds", result: null, actor: "mia", started_by: "cli", session: "attended", provider: "claude", model: "small-model", loki_version: "13.0.0" }), record({ action: "endpoint.add", target: "main", result: "ok", detail: "*.models.example.net, api.example.com", actor: "ana", repo: null })] },
  };
}

/** What control-ui.ts looks at in a browser: a name, the address, and what shows that it is drawn. */
export const PAGES: readonly [name: string, hash: string, ready: string][] = [
  ["home-opens-the-merged-attempt", "#home", 'a[href="#run/s/rounds"]:has(span:text-is("Round the invoice totals"))'],
  ["work-holds-actions-while-checking", "#work?repo=acme%2Fchecking", '[aria-label="List of work"]:has(a span:text-is("Checking work")):not(:has(button:text-is("Stop")))'],
  ["foreign-work-detail", "#work/foreign-detail", "[data-testid=detail-wait] >> text=The Hub returned a different piece of work."],
  ["publication-held-on-open", "#run/s/publication-held", "text=Publication is unconfirmed."],
  ["needs-you", "#needs/answer", "h1"], ["goal-ledger", `#goal/${GOAL}`, "text=Who is needed now"], ["rounds", "#run/s/rounds/rounds", "text=strong-model"], ["app-proof", "#run/s/rounds/proof", "text=A guest can pay"], ["knowledge", "#knowledge", "text=Prices are kept in cents"],
  ["deploys", "#deploys", "text=Production of web"], ["scorecard", "#deploys?tab=scorecard", "[data-testid=tile]"], ["recurring-jobs", "#work/recurring", "text=nightly"], ["moves", "#moves", "text=old-billing to python3"], ["org-people", "#org/members", "text=Mia Lindqvist"], ["start-box", "#settings/start", "h1"], ["runners-stop", "#settings/runners", "h1"], ["edited", "#run/s/edited", "text=Do not trust this run"],
  ["org-endpoints", "#org/endpoints", "text=Allow host"], ["org-retention", "#org/retention", "text=Logs of finished runs"], ["org-tenants", "#org/tenants", "text=Add an organisation"], ["org-tokens", "#org/tokens", "text=nightly-report"], ["org-audit", "#org/audit", "h1"],
  ["connections", "#settings/connections", "h1"],
  ["replacement-rehearsal", `#goal/${REPLACEMENT_GOAL}`, 'summary:text-is("Terminal commands for this replacement")'],
];

type Page = { reload: () => Promise<unknown>; click: (s: string) => Promise<void>; fill: (s: string, v: string) => Promise<void>; selectOption: (s: string, v: string) => Promise<unknown>; route: (url: string, answer: (r: { fulfill: (x: { json: unknown }) => Promise<void> }) => Promise<void>) => Promise<unknown> };
/** One text field: its file and the page it is on, how to reach it, what is typed, and then one of three: `sends`, what the server must be sent; `goes`, the
 *  address the page must open; or neither, for a search box, which must keep the words and show no error. refuses: typed into a field that holds a name or an
 *  amount, words are answered with this sentence and stay in the box; sending is then tried with `typed`. */
export interface Field {
  name: string; file: string; at: string; box: string; typed: string; reach?: (p: Page) => Promise<void>; press?: string; sends?: { path: string; pick: (body: any) => unknown; want: unknown }; goes?: string; refuses?: string;
  /** the second press, for a form that shows what it is about to do first */ then?: string;
  /** Scope and consequences that must appear before the second press can send a mutation. */ review?: string[];
  /** A changed confirmation may show an error but must never send this operation. */ blocks?: string;
  /** what the page must show after press, for a form that sends nothing */ shows?: string;
  /** the same box of the source as an entry above, on another page */ again?: boolean;
  /** typed one key at a time, for a box whose words the page takes apart while they are typed */ keys?: boolean;
}
const search = (name: string, file: string, at: string, box: string, reach?: Field["reach"]): Field => ({ name, file, at, box, typed: LINE, ...(reach ? { reach } : {}) });
/** A read answered for one field only, so the pages the other legs look at stay as they are. The page is read again. */
const serve = async (p: any, answers: Record<string, unknown>, status = 200): Promise<void> => {
  for (const [path, json] of Object.entries(answers)) await p.route(`**${path}`, (r: any) => (r.request().method() === "GET" ? r.fulfill({ status, json }) : r.fallback()));
  await p.reload();
};
const then = (...steps: ((p: any) => Promise<unknown>)[]) => async (p: any): Promise<void> => { for (const s of steps) await s(p); };
// ---- answers read only by the fields below, served for one field at a time (serve) ----
const ACT = (id: string, label: string, path: string, ask: unknown[] = [], body: Record<string, unknown> | null = {}) => ({ id, label, path, body, ask });
const HOLES = {
  "/v1/holes": { holes: [{ key: "h1", repo: "acme/shop", name: "left-pad", versions: ["1.0.0"], file: "package.json", ecosystem: "npm", ids: ["GHSA-1"], severity: "high", state: "open", say: "A newer release fixes it.", actions: [ACT("decide_hole", "Accept the risk", "/v1/holes/decide", [{ name: "reason", label: "Why" }, { name: "until", label: "Until" }], { key: "h1" })] }], counts: { open: 1, past_fix_by: 0, gone: 0, came_back: 0, waiting: 0, not_judged: 0 }, repos: [{ repo: "acme/shop", scanned_at: ago(1), not_read: [], names_not_asked_about: 0 }], can: { decide: true, fix: true, scan: true } },
  "/v1/holes/groups": { groups: [] },
  "/v1/holes/rule": { can_edit: true, revision: "b".repeat(64), rule: { fix_by_days: {}, open_at_once: null, use_list_date: false, rescan_hours: null, hold_new_at: null, private_prefixes: [], send_unknown: false } },
};
const DELIVERY = { "/v1/ship/delivery*": { repo: "github.com/acme/shop", available_targets: [{ name: "staging", target_sha256: "a".repeat(64), rehearsal: true }, { name: "production", target_sha256: "b".repeat(64), rehearsal: false }], state: { on: false, by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 }, say: "Changes are not delivered here.", will: ["Merge"], still_yours: ["Deciding"], price: { per_change_usd: null, say: "No price is known yet." }, limit_say: "none", journeys: { confirmed: 0, shown_to_fail: 0, say: "No journey yet." }, host: { can_arm: true, say: "This code host is ready." }, changes: [], batches: [], taken_back: [], can: ["on"] } };
const NOTED = { "/v1/learning?*": { repo: "acme/shop", local: true, can_act: true, loop: null, loop_say: "", alone: null, alone_say: "", people: null, read: { say: "1 note waits for you." }, approved: [], review_notes: [{ id: "n-1", text: "Round money once", pr_url: "https://github.com/acme/shop/pull/7", number: 7, shown: "a".repeat(64), from: "review" }] } };
const ASKING_JOB = { "/v1/jobs": { read_at: ago(0), keeper: { alive: true, last_tick_at: ago(0) }, bad: [], jobs: [{ ...JOBS[0], actions: [ACT("hand", "Hand to somebody", "/v1/jobs/nightly-tidy/hand", [{ name: "to", label: "Who takes it over", required: true }])] }] } };
const SHARE = { "/v1/share": { on: true, port: 47000, addresses: [{ url: "http://10.0.0.2:47000", kind: "ip" }], names: [], encrypted: false, cert: null, sign_in: "invite", public_url: null } };
const SSO = { "/v1/org/sign-in*": { org: "main", provider: null, draft: null, domains: [], hub_address: "https://loki.example.com", enabled: true, required: false, last_test: null } };
const wideView = (id: string, o: Record<string, unknown>) => ({ id, text: "Stop using the old logger", stage: "scope_waiting", asked_by: { kind: "person", id: "ana" }, asked_at: ago(2), signs: [], waves: [{ n: 0, repos: ["acme/shop"], started_at: null, ended_at: null }], counts: { sources: 3, read: 3, in: 1, unsure: 2, out: 1, unread: 0, left_out: 0, good: 0, not_good: 0, running: 0, waiting: 0, pr_open: 0, pr_merged: 0, pr_closed: 0, spent_usd: null, unpriced: 0 }, plan: { pilot: 1, wave_size: null, at_once: 2, ask_each_wave: true, draft_pr: true, stop_at_usd: null, per_owner_open: null }, way: null, held: null, stopped: null, needs: [], can: { act: true, whole: true, start: true, why_not: null }, left: null, ...o });
const wideItem = (repo: string, o: Record<string, unknown> = {}) => ({ repo, source_id: "a", folder: "/x", place: "in", placed_by: { kind: "loki", id: "loki" }, reason: "It imports the old logger.", hits: [{ path: "src/a.ts", line: 3, text: "oldlog.write(1)" }], hits_total: 1, hits_more: false, needs: [], owners: ["ana"], pilot_why: null, tries: [], state: "not_started", wave: null, sampled: false, ...o });
const wide = (id: string, view: Record<string, unknown>, items: unknown[]) => ({ [`/v1/wide/${id}`]: wideView(id, view), [`/v1/wide/${id}/items*`]: { items, next: null } });
const SCOPE = wide("w1", {}, [wideItem("acme/shop"), wideItem("acme/api", { place: "unsure" }), wideItem("acme/web", { place: "unsure" }), wideItem("acme/docs", { place: "out", sampled: true })]);
const WAY = wide("w2", { stage: "way_waiting", way: { text: "Change the import.", sha256: "b".repeat(64), written_by: { kind: "loki", id: "loki" }, written_at: ago(1), from_runs: ["r1"], approved_at: null, approved_by: null, not_shown: [] } }, [wideItem("acme/shop", { wave: 0, state: "ended" })]);
const HELD = wide("w3", { stage: "held", held: { kind: "repos", why: "One did not come out good.", repos: ["acme/shop"], waits: [] } }, [wideItem("acme/shop", { wave: 0, state: "ended" })]);
const MERGE = wide("w4", { stage: "held", held: { kind: "waits_merge", why: "A library waits for its owners.", repos: [], waits: [{ repo: "acme/lib", pr_url: "https://github.com/acme/lib/pull/1", owners: ["ana"] }] } }, []);
/** The door pages: a browser nobody has signed in. Every read under /v1 is refused and the door is answered. */
const atDoor = (door: Record<string, unknown>, invite?: Record<string, unknown>) => async (p: any): Promise<void> => {
  await p.route("**/v1/**", (r: any) => (r.request().method() === "GET" ? r.fulfill({ status: 401, json: { error: "no" } }) : r.fallback()));
  await serve(p, { "/auth/door": DOOR_OF(door), ...(invite ? { "/auth/invite/tok1": invite } : {}) });
};
const INVITE = { state: "open", org: "acme", org_name: "Acme", role: "member", ends_at: "2027-01-01T00:00:00Z", by: "Ana" };
const EMAIL = "mia.o'neil+hub@example.com", NAME = "Mia O'Neil-Lindqvist";
const startBox = async (p: Page): Promise<void> => p.click('button[aria-label="New work"]');
const options = async (p: Page): Promise<void> => {
  await startBox(p);
  await p.fill("dialog textarea", LINE);
  await p.click('dialog button:has-text("More options")');
};
const opencode = async (p: Page): Promise<void> => {
  await options(p);
  await p.selectOption('dialog label:has-text("Provider") select >> nth=0', "opencode");
};
const leave = async (p: Page): Promise<void> => {
  await p.click('button:has-text("Give leave")');
  await p.fill('internal:label="Until (date)"i', "2027-01-31");
};
const ssoField = (label: string, kind: "OIDC" | "SAML", typed: string, pick: (b: any) => unknown): Field[] => [{ name: `Company sign-in: ${label}`, file: "Org.tsx", at: "#settings/access", reach: then((p) => serve(p, SSO), (p) => p.click(`section[aria-label="Company sign-in"] >> text="${kind}"`)), box: `role=textbox[name="${label}"i]`, typed, press: 'section[aria-label="Company sign-in"] button:text-is("Save")', sends: { path: "/v1/org/sign-in", pick, want: typed } }];
const planField = (label: string, typed: string, pick: (plan: any) => unknown, want: unknown): Field[] => [{ name: `Plan of a wide change: ${label}`, file: "Wide.tsx", at: "#wide/w1", reach: then((p) => serve(p, SCOPE), (p) => p.click('button:has-text("Plan settings")')), box: `role=textbox[name="${label}"i]`, typed, keys: true, press: 'button:text-is("Save the plan")', sends: { path: "/v1/wide/w1/scope", pick: (b) => pick(b.plan), want } }];
/** The naming column of a table is at least 200 px wide, on a narrow window and with the side panel open, and the page itself never scrolls sideways. Work's first column is its state, so the column is found by its head.
 *  Plant (written, not run): Table.tsx NAME_MIN = 0. */
const nameWidths = async (p: any): Promise<void> => {
  const APPS = "What is live where", PANEL = "#deploys?open=github.com%2Facme%2Fshop%7Cweb";
  for (const [hash, table, head, width] of [["#deploys", APPS, "App", 1000], ["#deploys", APPS, "App", 1199], ["#deploys", APPS, "App", 1440], [PANEL, APPS, "App", 1000], [PANEL, APPS, "App", 1280], [PANEL, APPS, "App", 1440], ["#knowledge", "What is known", "Fact", 1000], ["#all?table=1", "Work", "Title", 1000]] as const) {
    await p.setViewportSize({ width, height: 900 });
    await p.evaluate((h: string) => { location.hash = h; }, hash);
    await p.waitForSelector(`table[aria-label="${table}"] tbody tr[data-row]`);
    if (hash === PANEL) await p.waitForSelector("aside.lk-panel");
    await p.waitForTimeout(300);
    const got = await p.evaluate(([t, h]: string[]) => {
      const el = document.querySelector(`table[aria-label="${t}"]`)!, th = [...el.querySelectorAll("th")].find((x) => x.textContent === h), page = el.closest(".lk-scroll");
      return { name: Math.round(th?.getBoundingClientRect().width ?? 0), over: page ? page.scrollWidth - page.clientWidth : 0 };
    }, [table, head]);
    if (got.name < 200 || got.over > 1) throw new Error(`${hash} at ${width} px: the column "${head}" is ${got.name} px wide, and the page scrolls sideways by ${got.over} px`);
  }
};
const wideStart = then(startBox, (p) => p.fill("dialog textarea", LINE), (p) => p.click('role=checkbox[name="In every repository it applies to"i]'));
const START = 'dialog[open] .lk-acts button:text-matches("^Start")', GIVE = 'button:text-is("Give")', DAY = "2027-02-28";
const sent = WORDS.replace(/^-/, "*");
const MONDAYS = "Remove code nothing uses, then open a pull request, every Monday"; // a new job says how often in its own words
/** One part of Connections, turned on: its form is drawn only then. */
const partOn = (name: string, answers: Record<string, unknown>, kind = "connect") => (p: any): Promise<void> => serve(p, { "/v1/switches": { switches: [{ name, on: true, by: "ana", at: ago(4), say: "It is on.", group: "leaves", kind, spends: null }], groups: [{ key: "leaves", label: "What leaves", names: [name] }], profiles: [], last_setup: null, can: { set: true } }, ...answers });
const opened = async (p: any): Promise<void> => { await p.waitForSelector(".lk-pgroup"); await p.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; })); };
const CONNECT = "#settings/connections";
const numbers = (o: Record<string, unknown> = {}) => ({ sources: [{ id: "prom", name: "Prometheus", address: "https://prom.example.com", key_ref: null, last_test: null }], watched: [], on: true, say: "Loki reads your metrics source.", can: { source: true, watch: true }, mark: "not run", ...o });
const UNREAD = numbers({ watched: [{ id: "n1", repo: "acme/shop", work: null, query: "up", state: "watching", before: null, after: null, line: "up is watched.", at: ago(1), live: false, reads_at: null }] });
const STATIONS = { "/v1/stations": { stations: [], asks: [], on: true, say: "Loki asks your own steps.", can: { set: true, lift: true } } };
const EVENTS = { "/v1/events/out": { out: null, sent: [], on: true, say: "No address is set.", can: { set: true } } };
const CATALOG = [{ id: "docs", title: "Docs suite", fields: [{ name: "workspace", label: "Workspace" }], client: [], key: "API key", unattended: { say: "Runs may read without a person." }, approve: "An admin of the suite approves Loki once.", notes: [] }];
const TOOLS = { "/v1/tools": { catalog: CATALOG, servers: [], say: "No server is set.", can: { change: true } } };
// a connection nobody approved yet, with one read tool and one write tool whose kept rule still says allow while Writes is off
const NOT_APPROVED = "An admin of the suite has not approved Loki yet.";
const HELD_TOOLS = { "/v1/tools": { catalog: CATALOG, say: "One connection.", can: { change: true }, servers: [{ id: "t1", name: "Docs", address: "https://docs.example.com/mcp", catalog: "docs", state: "not_approved", do: NOT_APPROVED, writes: false, key_kept: true, removed: false, calls_7d: 0,
  uses: { prefix: "https://docs.example.com/", read: { tool: "read_page", arg: "id" }, write: null }, tools: [{ name: "read_page", description: "Reads a page.", rule: "allow", read_only: true, held: null }, { name: "make_page", description: "Makes a page.", rule: "allow", read_only: false, held: null }] }] } };
const AGENTS = { "/v1/a2a/tasks": { card_address: "https://loki.example.com/card.json", card_mark: "", tasks: [], callers: [], say: "No task yet.", can: { cancel: true, change: true } } };
const CHAT = {
  "/v1/chat/door": { adapter: "slack", mode: "socket", signing_ref: "", token_ref: "env:LOKI_SLACK_TOKEN", app_token_ref: "", keys: [{ key: "token_ref", label: "Bot token", help: "It starts with xoxb.", from: "missing" }], bot_name: null, address: null, manifest: "", setup_url: null, steps: [], last_test: null, mark: "not run", say: "Not connected yet.", can: { change: true, keys: true } },
  "/v1/chat/people": { people: [], members: [{ id: "ana", label: "Ana" }], adapter: "slack", say: "Nobody is matched.", mark: "not run", can: { change: true } },
};
const SIGNALS = { "/v1/proposals": { proposals: [], repos: ["acme/shop"], recent: [], address: "https://loki.example.com/signals", mark: "not run", say: "Nothing is proposed.", can: { decide: true } }, "/v1/signals/sources": { sources: [], kinds: ["github", "rule"], say: "No source is set.", can: { change: true, add: true } } };
const PLAYBOOKS = { "/v1/playbooks": { playbooks: [{ id: "pb1", name: "Release notes", body: "Write them from the merged changes.", state: "kept", by: "ana", at: ago(5), runs: 0 }], say: "One playbook.", start_receipts: true, can: { write: true, run: true } }, "/v1/expected*": { expected: { text: "About $1" }, say: "About $1 and ten minutes." } };
const ESTATE = { "/v1/estate": { rules: [], rows: [{ repo: "acme/shop", facts: [{ key: "runtime:node", value: "22", evidence: "package.json" }] }], say: "One repository was read.", can: { rule: true } }, "/v1/wide*": { wide: [] } };
const POOLS = { "/v1/teams/pools": { teams: [{ team: "web", name: "Web team", spent_usd: 12, pool_usd: null, owner: null, people: 2, repos: 1 }], month: "2026-12", say: "No pool is set.", can: { set: true } } };
const READY_SCOPE = { repo: "acme/shop", org: "acme", project: "orders", host: "ghe.example.invalid" };
const READY_ANSWER = { owner: "acme", scan_host: READY_SCOPE.host, rows: [{ repo: READY_SCOPE.repo, state: "not_read", first_error: null, recipe_file: null,
  commit: "1".repeat(40), at: ago(1), test_cmd: "npm test", inspection: "static_manifest", running_since: null, scan_scope: READY_SCOPE }],
  counts: { ready: 0, not_yet: 0, not_read: 1 }, scanning: false, say: "One repository is unread.", can: { scan: true, scan_repo: true, forget: true } };
const READY = { "/v1/org/ready*": READY_ANSWER };
const BACKLOG = { "/v1/backlog*": { take: null, take_offer: { sentence: "Loki takes up to 12 issues a day.", shown: "c".repeat(64) }, repo: "acme/shop", groups: [], sorted_at: null, on: true, say: "Not sorted yet.", can: { sort: true, take: true } } };
const PRACTICE = { "/v1/repo/practice*": { summary: null, lines: [], can_start: true, why_not: null, price: { usd: [1, 2], minutes: null, basis: "" } } };
const KEPT = { "/v1/knowledge/folder?*": { notice: "", files: [{ path: "rules/money.md", word: "note", subject: "Money is rounded once", run: null, commit: null, restsOn: [], old: null, by: null, committed: false, text: "Round once." }] }, "/v1/knowledge/folder/file*": { path: "rules/money.md", word: "note", subject: "Money is rounded once", run: null, commit: null, restsOn: [], old: null, by: null, committed: false, text: "Round once.", revision: "a".repeat(64) } };
const GUIDE = { "/v1/book*": { repo: "acme/shop", chapters: [{ key: "what", title: "What it is", sections: [{ id: "s1", title: "What it is", text: "A shop.", sources: [], made_at: ago(5) }] }], sections: [{ id: "s1", title: "What it is", text: "A shop.", sources: [], made_at: ago(5) }], edits: [], job: null, made_at: ago(5), say: "Written.", can: { make: true, edit: true, start: true } } };
const COST_LIMIT = { "/v1/montrics/cost-limit": { available: true, limit_usd: null, say: "No limit is set.", only_your_repositories: false, windows: [], can: { set: true } } };
const TARGET = { "/v1/montrics/target": { set: false, speed: "time_to_delivered", goal_ms: null, goal_text: "", base: { ms: null, n: 0 }, now: { ms: null, n: 0 }, day: 0, days: 30, verdict: "none", say: "No target is set.", by: null, at: null, can: { set: true } } };
/** The read of a page with something more in it. */
const amend = (path: string, more: Record<string, unknown>) => (p: any): Promise<void> => p.route(`**${path}`, async (r: any) => (r.request().method() === "GET" ? r.fulfill({ json: { ...(await (await r.fetch()).json().catch(() => ({}))), ...more } }) : r.fallback()));
const ATTEMPT = { source_id: "s", run_id: "rounds", status: "completed", started_at: ago(5), ended_at: ago(4), cost_usd: 2.05, elapsed_s: 1260, pr_url: null, label: "VERIFIED", model: "small-model" };
// the run page asks for its work by the run's own id, written as it goes on the wire (run:<source>/<run>); a work page by the piece's
export const PIECE = (o: Record<string, unknown> = {}) => { const piece = { work: { id: "rounds", change_id: "rounds", issue_ref: null, title: "Round the invoice totals", origin_repo: "acme/shop", label: "VERIFIED", reason: null, bucket: "delivered", waiting: null, ack: null, pr: null, attempts: 1, cost_usd_total: 2.05, latest: ATTEMPT, shown: ATTEMPT, runs: [ATTEMPT], app: null, trust: null, queue: null, odd: null, lines: null, ...o }, caps: { act: true, queue: true, repo_local: true, start: true }, checking: false }; return { "/v1/work/rounds": piece, "/v1/work/run%3As%2Frounds": piece }; };
const LIVE = { ...ATTEMPT, run_id: "live", status: "running", ended_at: null, label: null };
const LIVE_PIECE = { "/v1/work/run%3As%2Flive": { ...PIECE()["/v1/work/rounds"], work: { ...PIECE()["/v1/work/rounds"].work, id: "live", change_id: "live", label: null, latest: LIVE, shown: LIVE, runs: [LIVE] } } };
const CHANGED = "src/money/round.ts";
const ROAD = { ...PIECE(),
  "/v1/work/rounds/diff": { work_id: "rounds", here: true, base: "a".repeat(40), head: "b".repeat(40), files: [{ path: CHANGED, from: null, added: 1, removed: 0, kind: "code", why: "The change", promise: null, read: "unread", read_at: null }], folds: [], added: 1, removed: 0, say: null, code: null, since: null, read: { n: 0, of: 1 }, can_mark: true },
  "/v1/work/rounds/diff?*": { work_id: "rounds", head: "b".repeat(40), file: CHANGED, patch: { added: 1, removed: 0, lines: ["@@ -1,1 +1,2 @@", " const a = 1;", "+const b = 2;"], from: 0, more: 0 }, since: null, say: null, code: null },
  "/v1/work/rounds/remarks": { rows: [], kept: 0, host: { read: true, say: null }, can_remark: true, can_send: true, verdict: { can: true, as: "ana", on: "github.com", head: "b".repeat(40), last: null, url: null } },
};
export const changeSeen = then(amend("/v1/runs/s/rounds", { diff_stat: { base: "a".repeat(40), head: "b".repeat(40), files: [{ path: CHANGED, added: 1, removed: 0 }], added: 1, removed: 0 } }), (p) => serve(p, ROAD), (p) => p.click('text="See what changed"'));
const PREVIEW = { ...PIECE(), "/v1/preview?*": { previews: [], points: [], say: "", can: { decide: true, open: false, stop: false, remark: true }, of: { source: "s", run: "rounds" }, running: null }, "/v1/runs/s/rounds/seen": { say: "One answer.", pictures: [], answers: [{ request: "GET /total", before: { status: 200, body: "1" }, after: { status: 200, body: "2" }, changed: true }], left: [] } };
const NEW_APP = { ...PIECE({ origin_repo: null, app: { name: "todo-app", folder: "/apps/todo-app" } }), "/v1/repos/remote?*": { has: false, can: true } };
const EXPLAINED = { "/v1/runs/s/rounds/events*": { events: [...rounds, event(20, "judge", "prove", { key: "explain", parts: [{ says: "The total is rounded once.", at: "src/money/round.ts:12" }], ran: [] })], next_after: null } };
const PROPOSED = { "/v1/proposals": { proposals: [{ id: "pr1", title: "Card payments fail", why: "Three people said so", repo: null, signals: 3, customers: 3, sources: ["support"], state: "proposed", end: null, work: null, at: ago(2) }], repos: [], recent: [], address: "", mark: "real", say: "One proposal.", can: { decide: true } } };
const PLACE = { "/v1/ship/history": { can_decide: true, repos: [], no_place: [{ repo: "acme/shop" }] }, "/v1/ship/place*": { has: false, can: true, why_not: null, proposal: { target: "web", environment: "staging", start: "npm start", start_from: "package.json", port: 3000, lines: '{\n  "start": ["sh", "-c", "npm start"],\n  "port": 3000\n}\n', sha256: "d".repeat(64) } } };
const REFUSED = { "/v1/runs/s/rounds/safety": { repo: "acme/shop", trace: { id: null, link: null }, agents: [], network: { reached: [], refused: [{ host: "files.example.net", count: 2 }], commands: 3, denied: 2, sessions: 2, log_sha256: null, source: "proxy" }, watch: [], trust: { state: "trusted", why: null, by: null, at: null } } };
const TALK = { "/v1/talk/threads": { threads: [], say: "" } };
/** A goal's record with a reading to challenge, an open challenge to settle and a proposal to decide; the page reads it when it opens, so it is loaded again. */
const CHALLENGED = { [`/v1/goals/${GOAL}/challenges*`]: { outcome_read: "read", readings: [{ record: "r-1", sha256: "a".repeat(64), which: "current" }], disputed: true,
  challenges: [{ id: 1, record: "r-0", sha256: "b".repeat(64), reason: "A holiday week", by: "ana", at: ago(5), resolver: "bo", state: "open", resolved_by: null, resolved_at: null, resolution_reason: null, reading_shown: false }],
  proposals: [{ miss: "m-1", metric: "error_rate", direction: "decrease", target: 1, value: 2, change: "Runbook entry: check the queue", proposed_at: ago(5), state: "proposed", decided_by: null, decided_at: null, note: null }] } };
const challengedField = (name: string, label: string, typed: string, press: string, path: string, pick: (b: any) => unknown, first?: string): Field => ({
  name, file: "GoalChallenges.tsx", at: `#goal/${GOAL}`,
  reach: async (p: any) => { await serve(p, CHALLENGED); await p.reload(); if (first) await p.fill(`[data-testid=goal-challenges] >> role=textbox[name="${first}"i]`, NAME); },
  box: `[data-testid=goal-challenges] >> role=textbox[name="${label}"i]`, typed, press: `[data-testid=goal-challenges] button:text-is("${press}")`, sends: { path: `/v1/goals/${GOAL}/${path}`, pick, want: typed } });
const allow = then((p) => serve(p, REFUSED), (p) => p.click('button:has-text("What it reached and who acted")'), (p) => p.click('summary:has-text("What it reached, who acted")'), (p) => p.click('button[aria-label="Allow files.example.net"]'), (p) => p.click('button.lk-pick:has-text("Choose")'), (p) => p.click('[role=menuitemradio] >> nth=0'));
const door = (name: string, file: string, part: string, answers: Record<string, unknown>, label: string, typed: string, press: string, path: string, pick: (b: any) => unknown, first: Record<string, string> = {}, want: unknown = typed): Field => ({
  name, file, at: CONNECT, reach: then(partOn(part, answers), opened, async (p) => { for (const [l, v] of Object.entries(first)) await p.fill(`#part-${part} >> role=textbox[name="${l}"s]`, v); }),
  box: `#part-${part} >> role=textbox[name="${label}"s]`, typed, press: `#part-${part} button:text-is("${press}")`, sends: { path, pick, want } });
/** Settings, Connections with the company tools answered, and every fold of that part open: "Your own server" is one. */
const toolsOn = (answers: Record<string, unknown>) => then(partOn("tools", answers), opened, async (p: any) => { await p.waitForSelector("#part-tools [data-testid=tool-door] details"); await p.evaluate(() => document.querySelectorAll("#part-tools details").forEach((d) => { (d as HTMLDetailsElement).open = true; })); });
const ownTool = (name: string, label: string, typed: string, pick: (b: any) => unknown, first: Record<string, string>): Field => ({
  name, file: "ToolDoor.tsx", at: CONNECT, reach: then(toolsOn(TOOLS), async (p: any) => { for (const [l, v] of Object.entries(first)) await p.fill(`#part-tools >> role=textbox[name="${l}"s]`, v); }),
  box: `#part-tools >> role=textbox[name="${label}"s]`, typed, press: '#part-tools button:text-is("Add server")', sends: { path: "/v1/tools", pick, want: typed } });
/** The page of an app that names no place to run; the proposed lines are read by a press. */
const noPlace = then((p) => serve(p, PLACE), async (p) => { await p.click('button:text-is("Set up a place on this computer")'); });
const sender = (label: string, typed: string, key: string, kind: string): Field => ({ ...door(`A signal source: ${label}`, "Proposals.tsx", "signals", SIGNALS, label, typed, "Add source", "/v1/signals/sources", (b) => b[key]), reach: then(partOn("signals", SIGNALS), opened, async (p) => {
  const choose = async (nth: number, what: string): Promise<void> => { await p.click(`#part-signals button.lk-pick >> nth=${nth}`); await p.click(`[role=menuitemradio]:has-text("${what}")`); };
  await choose(0, kind === "rule" ? "Log line rule" : "github");
  await opened(p);
  if (kind === "github") await choose(1, "acme/shop");
  for (const [l, v] of [["Name", "Errors"], ["Environment variable", "SIGNAL_KEY"], ["Label", "bug"], ["Words a line must hold", "failed"]] as const) if (l !== label && (key !== "secret" || l !== "Environment variable") && await p.locator(`#part-signals >> role=textbox[name="${l}"s]`).count()) await p.fill(`#part-signals >> role=textbox[name="${l}"s]`, v);
}) });
// ---- answers and steps for the fields added since the list was last complete ----
/** A GET served by what its query asks for, so the words typed are seen to arrive whole. */
const serveWhere = async (p: any, path: string, answer: (u: URL) => unknown): Promise<void> => {
  await p.route(`**${path}`, (r: any) => { if (r.request().method() !== "GET") return r.fallback(); const json = answer(new URL(r.request().url())); return json === null ? r.fallback() : r.fulfill({ json }); });
  await p.reload();
};
const pick = async (p: any, label: string, choice: string): Promise<void> => { await p.click(`button[aria-label="${label}"]`); await p.click(`[role=menuitemradio]:has-text("${choice}")`); };
const fillAll = (p: any, values: Record<string, string>, scope = "") => Object.entries(values).reduce((done, [label, v]) => done.then(() => p.fill(`${scope}role=textbox[name="${label}"s]`, v)), Promise.resolve());
const FACT_TERMS = { "/v1/knowledge/facts*": { total: 1, next_cursor: null, measured: null, facts: [{ id: "f1", source: "acme/shop", kind: "rule", title: "Money is rounded once.", text: "Money is rounded once.", date: "2026-12-10T00:00:00Z", commit: null, url: null, path: null, state: "current", owner: null, review_by: null, expires: null, can: { terms: true } }] } };
const terms = (label: string, typed: string, key: string): Field => ({ name: `A fact's ${label.toLowerCase()}`, file: "Knowledge.tsx", at: "#knowledge", reach: then((p) => serve(p, FACT_TERMS), (p) => p.click('button:text-is("Edit")')),
  box: key === "owner" ? `role=textbox[name="${label}"s]` : `internal:label="${label}"s`, typed, press: 'button:text-is("Save")', sends: { path: "/v1/knowledge/facts/f1/terms", pick: (b) => b, want: { [key]: typed } }, again: key !== "owner" });
const IMPACT = (u: URL) => ({ preview: { org: "acme", team: u.searchParams.get("team"), repos: ["acme/shop"], usd: Number(u.searchParams.get("usd")), days: Number(u.searchParams.get("days")), spent: 12, reached: false, aged: { runs: 0, logs: 0 }, expiring: 0, protected: 0, expiring_logs: 0, protected_logs: 0, hold_status: "matched", preview_sha256: "a".repeat(64) } });
const teamPreview = async (p: any): Promise<void> => {
  await serveWhere(p, "/v1/teams/pools*", (u) => (u.searchParams.get("preview") ? IMPACT(u) : POOLS["/v1/teams/pools"]));
  await p.click('summary:has-text("Preview team spending and retention")');
  await p.selectOption('select[name="team"]', "web");
};
const DATA_PLACES = { "/v1/org/places*": { org: "main", store: { says: "Records are kept on this Hub.", hub_region: "eu-west", pin: null, refusal: null }, models: [] }, "/v1/audit/streams*": { streams: [] } };
const places = (p: any): Promise<void> => serve(p, DATA_PLACES);
const STREAM = { Name: "audit-eu", Address: "syslog+tls://logs.example.com:6514", "Where the secret is (optional, never the secret itself)": "env:AUDIT_KEY", "Header for the secret (optional)": "X-Audit-Key" };
const SENT_TO = 'section[aria-label="Audit records are sent to"]';
const stream = (label: keyof typeof STREAM, key: string | null): Field => ({ name: `An audit stream: ${label}`, file: "DataPlaces.tsx", at: "#settings/access", reach: then(places, (p) => fillAll(p, Object.fromEntries(Object.entries(STREAM).filter(([l]) => l !== label)), `${SENT_TO} >> `)),
  box: `${SENT_TO} >> role=textbox[name="${label}"s]`, typed: STREAM[label], press: `${SENT_TO} >> role=button[name="Add stream"s]`, sends: { path: `/v1/audit/streams/${STREAM.Name}`, pick: (b) => (key ? b[key] : b.url), want: key ? STREAM[label] : STREAM.Address } });
const LINKS = { "/v1/journey-links?*": { journeys: [{ id: "j1", words: "A guest pays by card" }], links: [], stale: [], complete: true, say: "No link is stated.", can: ["state"] } };
const TIMELINE = { "/v1/proposals?timeline=*": { request: "pr1", rows: [], notes: [], proposals: [{ id: "pr1", title: "Card payments fail", expected: null, suggested_measure: null, reading: null }] } };
const expectation = (label: string, typed: string, key: string): Field => ({ name: `What a proposal should bring: ${label}`, file: "Timeline.tsx", at: "#needs", reach: then((p) => serve(p, { "/v1/proposals": { ...PROPOSED["/v1/proposals"], can: { ...(PROPOSED["/v1/proposals"] as any).can, decide: true } } }), (p) => serve(p, TIMELINE), (p) => p.click('button:text-is("Show the timeline") >> nth=0'),
  (p) => fillAll(p, Object.fromEntries(Object.entries({ "Expected benefit": "Fewer failed payments", Measure: "failed payments a day" }).filter(([l]) => l !== label)))),
  box: `role=textbox[name="${label}"s]`, typed, press: 'button:text-is("Record what is expected")', sends: { path: "/v1/proposals/pr1/decide", pick: (b) => [b.act, b[key]], want: ["expect", typed] } });
const METRIC: Record<string, string> = { "Outcome owner ID": "ops", "Request reference": "charge-1", "Metric ID": "order_errors", Baseline: "2", Target: "0", "Observation window (seconds)": "60" };
const success = (label: string, typed: string, key: string, want: unknown = typed): Field => ({ name: `A success agreement: ${label}`, file: "PlanStep.tsx", at: `#goal/${GOAL}`, reach: async (p) => {
  await p.click('button:text-is("Define success")');
  await pick(p, "Direction", "Decrease");
  for (const [l, v] of Object.entries(METRIC)) if (l !== label) await p.getByLabel(l, { exact: true }).fill(v);
}, box: `internal:label="${label}"s`, typed, press: 'button:text-is("Review agreement")', then: 'button:text-is("Go")', sends: { path: `/v1/programs/${GOAL}/plan`, pick: (b) => b.outcome?.[key], want } });
const OWN_GOAL = { "/v1/queue/items?kind=goal*": { items: [{ id: "q-1", repo: "acme/shop", state: "queued", held_cause: null, lease_expires_at: null, updated_at: ago(1), request: { by: "mia", brief: "Round the totals" }, priority: 0 }], next_cursor: null } };
const ownGoal = then((p) => serve(p, OWN_GOAL), (p) => p.click('tr:has-text("Mia Lindqvist")'));
const REPAIR = { target: "shop", move: "ship-20261220T110000Z-a1", miss: "receipt-miss", missed_at: ago(30), repair: { record: "receipt-repair", reference: "fix-42", by: "owner", reported_at: ago(20) } };
const production = (answer: Record<string, unknown>) => async (p: any): Promise<void> => {
  await serve(p, { [`/v1/programs/${GOAL}`]: { ...goal, read_at: ago(0), ledger: { ...goal.ledger, outcome: { id: "1".repeat(64), goal_sha256: GOAL_DIGEST, request_ref: "order-8", owner: "orders", metric: "order_errors", baseline: 1, target: 0, direction: "decrease", window_seconds: 60, observation: "pending", observer: { target: "orders", environment: "production", min_samples: 1, max_age_s: 600 } } } } });
  await serve(p, { [`/v1/programs/${GOAL}/plan-delivery?environment=production*`]: { ...answer, saved_examples: [] } });
};
const ASSIGNED = "q-f367c193-962e-4747-9302-e51a56c23449";
const CLOSE = { item_id: ASSIGNED, lease_epoch: 1, assignment_sha256: "2".repeat(64), review_sha256: "6".repeat(64), worker: "first", released_repositories: ["acme/shop"], released_repositories_complete: true, warning: "Nothing is run again, and what the worker did stays unknown." };
const INBOX = { "/v1/programs/assignments": { enabled: true, offers: [], recovery: [{ item_id: ASSIGNED, repo: "acme/shop", updated_at: ago(2), phase: "unknown", close_without_replay: CLOSE }], recent_decisions: [] } };
/** The owner's two-writer goal with its local rehearsal on staging, after a missed window or before the first one. */
const rehearsal = (stage: "pending" | "missed") => {
  const made = Date.now(), fixture = writerFixtureOf({ ...goal, state: "finished", bucket: "history", waiting_for: null, questions: [], ledger: undefined, acceptance: { proven: 1, total: 1, open: 0, dropped: [], lines: [] },
    parts: [{ id: "p1", wave: 1, title: "Restore the order writers", state: "done", run_id: "e10-g1", receipt: null, note: null }] }, (min) => ago(min / 60));
  const seen = writerObservationOf(fixture, made), id = seen.assigned.program_id as string;
  return { seen, id, at: `#goal/${id}?repo=acme%2Fpayments`, reach: async (p: any): Promise<void> => {
    await serve(p, { [`/v1/programs/${id}`]: { ...seen.assigned, read_at: ago(0) }, [`/v1/programs/${id}?*`]: { ...seen.assigned, read_at: ago(0) } });
    await serveWhere(p, `/v1/programs/${id}/plan-delivery*`, (u) => (u.searchParams.get("environment") === "staging" ? seen[stage] : fixture.terminal));
    await p.click('button:text-is("Review local targets")');
    await p.click('button:text-is("Review staging")');
  } };
};
const REPAIRING = rehearsal("missed"), IMPORTING = rehearsal("pending"), REPORT = JSON.stringify(IMPORTING.seen.first);

const POLICY = { ...POOLS, "/v1/teams/pools?preview=1&team=web&usd=1250.5&days=400": { preview: { org: "main", team: "web", repos: ["acme/shop"], usd: 1250.5, days: 400, spent: 12, reached: false, aged: null, hold_status: "matched", hold_as_of: ago(2), hold_expires_at: ago(-48), expiring: 0, expiring_logs: 0, protected: 0, protected_logs: 0, preview_sha256: "a".repeat(64) } } };
/** Settings, People: the team preview, opened and filled. leave: the one box the field itself types into. */
const policy = (leave: string, owner = false) => async (p: any): Promise<void> => {
  await serve(p, POLICY);
  await p.click('summary:has-text("Preview team spending and retention")');
  await p.selectOption('select[name="team"]', "web");
  if (leave !== "usd") await p.fill('role=spinbutton[name="Monthly USD"i]', "1250.5");
  if (leave !== "days") await p.fill('role=spinbutton[name="Retention days"i]', "400");
  if (owner) await p.click('button:text-is("Preview")');
};
const INCIDENTS = { "/v1/knowledge?view=incidents&days=30": { status: "complete", incidents: [{ id: "INC-7", service: "pay", opened_at: ago(5), open: true, resolved_at: null, url: null }], why: [], read_at: ago(0) } };
const ITEM = "q-12345678-1234-4234-8234-123456789abc";
// Supply the listing only. The real review POST must reach the stand-in so tryField can check it.
const appId = "km-123456789012", appToken = "a".repeat(64), scopeRef = "hub/demo/" + appId;
const starter = `schemaVersion: 0.2.0
name: acme
repositories:
  - owner: acme
    name: shop
networkPolicy: {}
workerDefaults: { model: unbound }
x-autonomi:
  profile: 1
  scopeRef: ${scopeRef}
  autonomy: { requestedMode: observe }
`;
const editedYaml = starter + "# " + LINE + "\n";
const applicationListing = async (p: any) => {
  const place = "https://github.com/acme";
  const id = appId, review_token = appToken;
  const listing = { id, place, review_token, kind: "owner", listed: 1, need_kb: 1, free_kb: 2000, done_at: null,
    rows: [{ name: "acme/shop", address: place + "/shop", state: "to_add", size_kb: 1 }],
    factory: { id, name: "acme", scopeRef, repositories: ["acme/shop"], yaml: starter, requestedMode: "observe", effectiveMode: "observe",
      warnings: [], revision: "b".repeat(64), previous_revision: null, review_token, state: "preview", order: ["acme/shop"], edges: [] } };
  await serve(p, { "/v1/knowledge/connect*": { open: [], new: [], looked_at: null, factories: [] }, ["/v1/knowledge/connect/" + id + "*"]: listing });
  await p.route("**/v1/knowledge/connect", (r: any) => r.request().method() === "POST" && r.request().postDataJSON()?.place === place
    ? r.fulfill({ json: listing }) : r.fallback());
  await p.click('button:text-is("Applications")');
  await p.fill('dialog >> role=textbox[name="Checkout folder or organisation address"i]', place);
  await p.click('dialog button:text-is("Review repositories")');
};
const reviewed = (yaml: string): Field["sends"] => ({ path: "/v1/knowledge/connect", pick: b => [b.id, b.review_token, b.factory, b.yaml], want: [appId, appToken, "preview", yaml] });

export const FIELDS: readonly Field[] = [
  { name: "What to build, started", file: "StartBox.tsx", at: "#all", reach: startBox, box: 'dialog[open] textarea', typed: WORDS, press: START, sends: { path: "/v1/start", pick: (b) => b.target, want: sent } },
  { name: "What to build, its promise first", file: "StartBox.tsx", at: "#all", reach: startBox, box: 'dialog[open] textarea', typed: WORDS, press: 'dialog button:has-text("See what it promises")', sends: { path: "/v1/contract", pick: (b) => b.input, want: sent } },
  { name: "The folder name of a new app", file: "StartBox.tsx", at: "#all", reach: async (p) => { await startBox(p); await p.fill("dialog textarea", LINE); }, box: 'dialog input[aria-label="Folder name of the new app"]', typed: "round-the-totals", keys: true, press: START, sends: { path: "/v1/start", pick: (b) => b.new_app, want: "round-the-totals" } },
  { name: "The cost it stops at", file: "StartBox.tsx", at: "#all", reach: options, box: 'dialog >> role=textbox[name="Stop at this cost (USD)"i]', typed: "$1,250.50", press: START, sends: { path: "/v1/start", pick: (b) => b.budget, want: "1250.50" } },
  { name: "A model by its id", file: "RunChoices.tsx", at: "#all", reach: opencode, box: 'dialog input[aria-label="Model for the build"]', typed: "openrouter/some-lab/model-4.5:beta", press: START, sends: { path: "/v1/start", pick: (b) => b.roles.dev, want: "openrouter/some-lab/model-4.5:beta" } },
  { name: "The answer to a run's question", file: "QuestionCard.tsx", at: "#needs", reach: async (p) => { await p.click('button:text-is("Answer") >> nth=0'); await p.click('button:has-text("Write your own answer")'); }, box: 'role=textbox[name="Your answer"i]', typed: WORDS, press: 'button:has-text("Send the answer")', sends: { path: "/v1/runs/s/ask/answer", pick: (b) => b.answer, want: WORDS } },
  { name: "The answer to a goal's question", file: "Goals.tsx", at: `#goal/${GOAL}`, box: 'role=textbox[name="Your answer"i]', typed: WORDS, press: 'button:has-text("Send the answer")', sends: { path: `/v1/programs/${GOAL}/answer`, pick: (b) => b.text, want: WORDS } },
  { name: "Tell a goal something", file: "Goals.tsx", at: `#goal/${GOAL}`, box: 'role=textbox[name="Tell it something"i]', typed: WORDS, press: 'role=button[name="Send"s]', sends: { path: `/v1/programs/${GOAL}/steer`, pick: (b) => b.text, want: WORDS } },
  challengedField("Why a result is challenged", "Why this result is wrong", WORDS, "Challenge this result", "challenges", (b) => b.reason, "Who resolves it"),
  challengedField("Who resolves a challenge", "Who resolves it", NAME, "Challenge this result", "challenges", (b) => b.resolver, "Why this result is wrong"),
  challengedField("The reason a challenge is settled", "Reason for the resolution", WORDS, "Upheld", "challenges/1/resolve", (b) => b.reason),
  challengedField("The note on a runbook decision", "Note (optional)", LINE, "Accept", "runbook-proposals/m-1/decide", (b) => b.note),
  { name: "Tell a run something", file: "Steer.tsx", at: "#run/s/live/activity", reach: (p) => serve(p, LIVE_PIECE), box: "main textarea", typed: WORDS, press: 'role=button[name="Send"s]', sends: { path: "/v1/runs/s/live/steer", pick: (b) => b.text, want: WORDS } },
  { name: "A repository to set the check up in", file: "VerifySetup.tsx", at: "#repo/shop/checks", box: 'role=textbox[name="Repository on GitHub, as owner/name"i]', typed: "https://github.com/Acme/Web-App.git", refuses: "Give it as owner/name, or paste its GitHub address.", press: 'button:text-is("Set it up")', goes: "#repo/Acme%2FWeb-App/checks" },
  { name: "A repository to read checks of", file: "Checks.tsx", at: "#checks?show=all", reach: (p) => p.click('summary:has-text("Read another repository here")'), box: 'role=textbox[name="Repository on GitHub"i]', typed: "https://github.com/Acme/Web-App.git", refuses: "Write it as owner/name, the way it reads in its GitHub address.", press: 'button:has-text("Add it to this page")', sends: { path: "/v1/verify-pr/checks", pick: (b) => b.repo, want: "Acme/Web-App" } },
  { name: "A cost cap for picked issues", file: "RepoIssues.tsx", at: "#repo/acme%2Fshop/issues", reach: async (p) => { await p.click('input[aria-label="Select a row of Open issues"]'); await p.click('summary:has-text("Change how they start")'); }, box: 'role=textbox[name="Cost cap per run in USD (optional)"i]', typed: "$5", press: 'button:text-is("Start 1 issue")', sends: { path: "/v1/repos/start-issues", pick: (b) => b.per_run_usd, want: 5 } },
  { name: "A person to invite", file: "Org.tsx", at: "#org/members", reach: async (p) => { await p.route("**/v1/org/sign-in*", (r) => r.fulfill({ json: { provider: { kind: "oidc" }, enabled: true } })); await p.reload(); await p.click('button:text-is("Invite")'); }, box: 'role=textbox[name="Name or email"i]', typed: "sam.o-neil+hub@example.com", press: 'dialog button:text-is("Invite")', sends: { path: "/v1/org/members/sam.o-neil+hub@example.com", pick: (b) => b, want: { role: "member", add: true } } },
  { name: "A person's monthly cap", file: "Org.tsx", at: "#org/members", reach: (p) => p.click('tr:has-text("Mia Lindqvist")'), box: 'aside input[type=number]', typed: "40.5", press: 'aside form:has(input[type=number]) button:text-is("Save")', sends: { path: "/v1/org/caps", pick: (b) => b, want: { scope: "person", subject: "mia", usd: 40.5 } } },
  { name: "The repositories a person is held to", file: "Org.tsx", at: "#org/members", reach: (p) => p.click('tr:has-text("Mia Lindqvist")'), box: 'aside form textarea', typed: "acme/shop\nacme/api", press: 'aside form:has(textarea) button:text-is("Save")', sends: { path: "/v1/org/members/mia/scope", pick: (b) => b, want: { teams: [], repos: ["acme/shop", "acme/api"], expected: { teams: [], repos: [] } } } },
  { name: "A repository to add", file: "Repos.tsx", at: "#repos", reach: (p) => p.click('button:text-is("Add a repository")'), box: 'role=textbox[name="Repository on GitHub"i]', typed: "https://github.com/Acme/Web-App.git", refuses: "Write it as owner/name, the way it reads in its GitHub address.", press: 'dialog button:text-is("Add it")', sends: { path: "/v1/repos/add", pick: (b) => b.repo, want: "Acme/Web-App" } },
  { name: "Why a held build is accepted", file: "Deploys.tsx", at: "#deploys?open=github.com%2Facme%2Fshop%7Capi&at=production", reach: (p) => p.click('button:text-is("Accept this build")'), box: '[data-testid=decide] >> role=textbox[name="Reason"i]', typed: LINE, press: '[data-testid=decide] form button[type=submit]', sends: { path: "/v1/ship/accept", pick: (b) => [b.reason, b.expected_deploy], want: [LINE, API_DEPLOY] } },
  { name: "Production, typed to roll back", file: "Deploys.tsx", at: "#deploys?open=github.com%2Facme%2Fshop%7Capi&at=production", reach: async (p) => { await p.click('[data-testid=decide] button:text-is("Take back")'); await p.fill('[data-testid=decide] >> role=textbox[name="Reason"i]', LINE); }, box: 'role=textbox[name="Type production to take back"i]', typed: "production", press: '[data-testid=decide] form button[type=submit]', sends: { path: "/v1/ship/rollback", pick: (b) => [b.confirm, b.reason, b.expected_deploy], want: ["production", LINE, API_DEPLOY] } },
  { name: "Why a change is taken back", file: "ProgramMoves.tsx", at: `#deploys?open=change%3A${GOAL}`, reach: async (p) => { await p.click('aside button:text-is("Take back")'); await p.fill('role=textbox[name="Type production to take back"i]', "production"); }, box: 'role=textbox[name="Why it is taken back"i]', typed: LINE, press: 'form[aria-label="Take this change back"] button[type=submit]', sends: { path: "/v1/ship/program", pick: (b) => [b.rollback, b.reason], want: [true, LINE] } },
  { name: "Production, typed to take a change back", file: "ProgramMoves.tsx", at: `#deploys?open=change%3A${GOAL}`, reach: async (p) => { await p.click('aside button:text-is("Take back")'); await p.fill('role=textbox[name="Why it is taken back"i]', LINE); }, box: 'role=textbox[name="Type production to take back"i]', typed: "production", press: 'form[aria-label="Take this change back"] button[type=submit]', sends: { path: "/v1/ship/program", pick: (b) => [b.confirm, b.composite_sha256], want: ["production", "a".repeat(64)] } },
  { name: "What a button of Needs you asks for", file: "NeedsYou.tsx", at: "#needs", reach: async (p) => { await p.click('button:has-text("Do not trust this run") >> nth=0'); await p.click('aside button:has-text("Do not trust this run")'); }, box: 'aside >> role=textbox[name="Why"i]', typed: LINE, press: 'aside form button[type=submit]', sends: { path: "/v1/runs/s/edited/distrust", pick: (b) => b.why, want: LINE } },
  { name: "Production, typed to put an app live", file: "AppDoor.tsx", at: "#deploys?open=github.com%2Facme%2Fshop%7Cweb&at=production", reach: (p) => p.click('button:text-is("Put it live")'), box: '[data-testid=put] form input', typed: "production", press: '[data-testid=put] form button[type=submit]', sends: { path: "/v1/ship/to", pick: (b) => [b.confirm, b.digest], want: ["production", PLAN.digest] } },
  { name: "Why an app is taken back", file: "Deploys.tsx", at: "#deploys?open=github.com%2Facme%2Fshop%7Cweb&at=production", reach: async (p) => { await p.click('button:text-is("Take back live")'); await p.fill('[data-testid=decide] >> role=textbox[name="Type production to take back"i]', "production"); }, box: '[data-testid=decide] >> role=textbox[name="Reason"i]', typed: LINE, press: '[data-testid=decide] form button[type=submit]', sends: { path: "/v1/ship/rollback", pick: (b) => [b.reason, b.confirm, b.expected_deploy], want: [LINE, "production", WEB_DEPLOY] } },
  { name: "Whose yes a build in production is", file: "AppDoor.tsx", at: "#deploys?open=github.com%2Facme%2Fshop%7Cweb&at=production", reach: async (p) => { await p.route("**/v1/ship/plan*", (r) => r.fulfill({ json: { ...PLAN, plans: [{ ...PLAN.plans[0], blocked: ["a named approver has not said yes to this build"], next: "yes" }] } })); await p.click('button:text-is("Put it live")'); }, box: 'role=textbox[name="Your name, as the approvers list has it"i]', typed: "Mia O'Neil-Lindqvist", press: 'button:has-text("Say yes to this build")', sends: { path: "/v1/ship/yes", pick: (b) => [b.by, b.commit], want: ["Mia O'Neil-Lindqvist", PLAN.plans[0]!.commit] } },
  { name: "Why Loki read a change wrong", file: "NeedsYou.tsx", at: "#needs?open=ch1", reach: async (p) => { await p.click('aside summary:text-is("Details")'); await p.click('aside button:has-text("Loki read the risk wrong")'); await p.click('aside button[aria-label="Too high or too low"]'); await p.click('[role=menuitemradio]:has-text("Too high")'); }, box: 'aside >> role=textbox[name="Why (optional)"i]', typed: LINE, press: 'aside form:has([aria-label="Too high or too low"]) button[type=submit]', sends: { path: "/v1/needs/wrong-call", pick: (b) => [b.said, b.note], want: ["too_high", LINE] } },
  { name: "What a button of a run asks for", file: "WorkDetail.tsx", at: "#run/s/edited", reach: (p) => p.click('button:has-text("Do not trust this run")'), box: 'role=textbox[name="Why"i]', typed: WORDS.slice(0, 480), press: 'button:text-is("Do not trust this run")', sends: { path: "/v1/runs/s/edited/distrust", pick: (b) => b.why, want: WORDS.slice(0, 480) } },
  { name: "Why a run is not trusted", file: "Safety.tsx", at: "#run/s/rounds/record", reach: async (p) => { await p.click('button:has-text("What it reached and who acted")'); await p.click('summary:has-text("What it reached, who acted")'); await p.click('button:text-is("Mark as not trusted")'); }, box: 'role=textbox[name="Why is it not trusted?"i]', typed: WORDS.slice(0, 480), press: '.lk-line button:text-is("Mark as not trusted")', sends: { path: "/v1/runs/s/rounds/distrust", pick: (b) => b.why, want: WORDS.slice(0, 480) } },
  { name: "Why everything is stopped", file: "Runners.tsx", at: "#settings/runners", reach: async (p) => { await p.click('button[aria-label="More runner actions"]'); await p.click('[role=menuitem]:has-text("Stop everything")'); await p.fill('role=textbox[name="Type stop everything to confirm"i]', "stop everything"); }, box: 'role=textbox[name="Why are you stopping everything?"i]', typed: LINE, press: 'button:text-is("Stop everything now")', sends: { path: "/v1/stop", pick: (b) => b, want: { scope: "all", reason: LINE } } },
  { name: "New words for a line of the plan", file: "PlanStep.tsx", at: `#goal/${GOAL}`, reach: (p) => p.click('button[aria-label^="Change line L1"]'), box: 'role=textbox[name="New words for L1"i]', typed: LINE, press: 'button:has-text("Change the line")', sends: { path: `/v1/programs/${GOAL}/plan`, pick: (b) => [b.change, b.revision], want: [`change L1: ${LINE}`, "a".repeat(64)] } },
  { name: "A line to add to the plan", file: "PlanStep.tsx", at: `#goal/${GOAL}`, reach: (p) => p.click('button:has-text("Add a line")'), box: 'role=textbox[name="The new line, in your words"i]', typed: LINE, press: 'button:has-text("Add the line")', sends: { path: `/v1/programs/${GOAL}/plan`, pick: (b) => [b.change, b.revision], want: [`add line: ${LINE}`, "a".repeat(64)] } },
  { name: "Why an edge case has a rule, or does not apply", file: "PlanStep.tsx", at: `#goal/${GOAL}`,
    reach: (p) => serve(p, { [`/v1/programs/${GOAL}/plan*`]: { program_id: GOAL, goal_sha256: GOAL_DIGEST, outcome_state: "absent", revision: "a".repeat(64), text: "## Edge cases\n- late_case (a case arrives late): open", lines: [{ id: "L1", text: "A member can invite somebody by email", state: "open" }], shown: { at: ago(0.1), on: "record", waits: true, until: null }, waiting: true, how: ["go"] } }),
    box: 'role=textbox[name^="Edge case late_case"i]', typed: LINE, press: 'button:text-is("Set rule")', sends: { path: `/v1/programs/${GOAL}/plan`, pick: (b) => [b.change, b.revision], want: [`rule late_case: ${LINE}`, "a".repeat(64)] } },
  { name: "An optional success agreement sent with Go", file: "PlanStep.tsx", at: `#goal/${GOAL}`, reach: async p => {
    await p.click('button:text-is("Define success")');
    await p.fill('role=textbox[name="Outcome owner ID"s]', "ops");
    await p.fill('role=textbox[name="Request reference"s]', "charge-1");
    await p.click('button[aria-label="Direction"]');
    await p.click('[role=menuitemradio]:has-text("Decrease")');
    await p.fill('role=spinbutton[name="Baseline"s]', "2");
    await p.fill('role=spinbutton[name="Target"s]', "0");
    await p.fill('role=spinbutton[name="Observation window (seconds)"s]', "60");
  }, box: 'role=textbox[name="Metric ID"s]', typed: "order_errors", press: 'button:text-is("Review agreement")', then: 'button:text-is("Go")',
  sends: { path: `/v1/programs/${GOAL}/plan`, pick: b => [b.go, b.revision, b.outcome, b.outcome_id ?? null], want: [true, "a".repeat(64),
    { goal_sha256: GOAL_DIGEST, owner: "ops", request_ref: "charge-1", metric: "order_errors", direction: "decrease", baseline: 2, target: 0, window_seconds: 60 }, null] } },
  { name: "A Hub goal agreement inherits the machine owner and request", file: "PlanStep.tsx", at: `#goal/${GOAL}`, again: true, reach: async p => {
    await amend(`/v1/programs/${GOAL}*`, { hub_request: { owner: "owner", request_ref: "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf" } })(p); // the goal and its plan name the same request, or the plan is not drawn
    await serve(p, { [`/v1/programs/${GOAL}/plan*`]: {
      program_id: GOAL, goal_sha256: GOAL_DIGEST, outcome_state: "absent", revision: "b".repeat(64),
      hub_request: { owner: "owner", request_ref: "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf" }, text: "Plan", waiting: true,
      workspace_approval: { revision: "d".repeat(64), members: [
        { alias: ".", host: "github.com", repo: "acme/shop", base_ref: "refs/heads/main", base_sha: "1".repeat(40), start_sha: "2".repeat(40) },
        { alias: "api", host: "github.com", repo: "acme/api", base_ref: "refs/heads/main", base_sha: "3".repeat(40), start_sha: "4".repeat(40) },
      ] },
      lines: [{ id: "L1", text: "Track errors", state: "open" }], shown: { at: ago(0.1), on: "record", waits: true, until: null }, how: ["go"],
    } });
    await p.click('button:text-is("Define success")');
    await p.click('button[aria-label="Direction"]');
    await p.click('[role=menuitemradio]:has-text("Decrease")');
    await p.fill('role=spinbutton[name="Baseline"s]', "1");
    await p.fill('role=spinbutton[name="Target"s]', "0");
    await p.fill('role=spinbutton[name="Observation window (seconds)"s]', "60");
  }, box: 'role=textbox[name="Metric ID"s]', typed: "order_errors", press: 'button:text-is("Review agreement")', then: 'button:text-is("Go")',
  sends: { path: `/v1/programs/${GOAL}/plan`, pick: b => [b.go, b.revision, "workspace_approval" in b, b.outcome], want: [true, "b".repeat(64), false,
    { goal_sha256: GOAL_DIGEST, owner: "owner", request_ref: "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf", metric: "order_errors", direction: "decrease", baseline: 1, target: 0, window_seconds: 60 }] } },
  { name: "Leave for a goal: its repositories", file: "Goals.tsx", at: `#goal/${GOAL}`, reach: leave, box: 'role=textbox[name="Repositories (comma separated)"i]', typed: "acme/shop, acme/api", press: GIVE, sends: { path: "/v1/grants", pick: (b) => b.repos, want: ["acme/shop", "acme/api"] } },
  { name: "Leave for a goal: the last day", file: "Goals.tsx", at: `#goal/${GOAL}`, reach: leave, box: 'internal:label="Until (date)"i', typed: DAY, press: GIVE, sends: { path: "/v1/grants", pick: (b) => b.until, want: `${DAY}T23:59:59Z` } },
  { name: "Leave for a goal: how many times", file: "Goals.tsx", at: `#goal/${GOAL}`, reach: leave, box: 'internal:label="How many times"i', typed: "12", press: GIVE, sends: { path: "/v1/grants", pick: (b) => b.limit, want: 12 } },
  { name: "Leave for a goal: the most to spend", file: "Goals.tsx", at: `#goal/${GOAL}`, reach: leave, box: 'internal:label="Most to spend"i', typed: "7.5", press: GIVE, sends: { path: "/v1/grants", pick: (b) => b.limit_usd, want: 7.5 } },
  { name: "Leave for a goal: the one place it is for", file: "Goals.tsx", at: `#goal/${GOAL}`, reach: then(leave, (p) => p.click('text="Only this once"')), box: 'role=textbox[name="Target (the one place or package this is for)"i]', typed: "npm:@acme/ui-kit", press: GIVE, sends: { path: "/v1/grants", pick: (b) => b.targets[0], want: "npm:@acme/ui-kit" } },
  { name: "The first day of Montrics", file: "Montrics.tsx", at: "#montrics?period=dates", box: 'input[type=date] >> nth=0', typed: "2026-11-02" },
  { name: "The last day of Montrics", file: "Montrics.tsx", at: "#montrics?period=dates", box: 'input[type=date] >> nth=1', typed: "2026-12-19" },
  { name: "An endpoint to allow", file: "Admin.tsx", at: "#org/endpoints", box: 'section[aria-label="Places Loki may reach"] input', typed: "https://EU.example.org/v1/messages", press: 'button:has-text("Allow host")', sends: { path: "/v1/org/endpoints", pick: (b) => b, want: { host: "EU.example.org", allowed: true } } },
  { name: "Days to keep a record", file: "Admin.tsx", at: "#org/retention", box: 'section[aria-label="How long records are kept"] >> role=textbox[name="Audit records"i]', typed: " 730 ", refuses: "Write a whole number of days, such as 90, or leave it empty.", press: 'section[aria-label="How long records are kept"] button:text-is("Save")', sends: { path: "/v1/org/retention", pick: (b) => b, want: { audit: 730, expected: { runs: null, events: 90, audit: 400, facts: null } } } },
  { name: "The name of an organisation", file: "Admin.tsx", at: "#org/tenants", box: 'role=textbox[name="Add an organisation"i]', typed: `Acme "EU" & Sons: it's the north (Oslo)...`, press: 'button:has-text("Add it")', sends: { path: "/v1/orgs", pick: (b) => b, want: { id: "acme-eu-sons-it-s-the-north-oslo", name: `Acme "EU" & Sons: it's the north (Oslo)...` } } },
  { name: "A repository of an organisation", file: "Admin.tsx", at: "#org/tenants", box: 'input[aria-label="Add a repository to Acme"]', typed: "https://github.com/Acme/Web-App", press: 'td form button', sends: { path: "/v1/orgs/acme/repos", pick: (b) => b.repo, want: "Acme/Web-App" } },
  { name: "Why a known hole is let be", file: "Holes.tsx", at: "#holes", reach: then((p) => serve(p, HOLES), (p) => p.click('button:text-is("Accept the risk")'), (p) => p.fill('dialog >> role=textbox[name="Until"i]', DAY).catch(() => p.fill('dialog input[type=date]', DAY))), box: 'dialog >> role=textbox[name="Why"i]', typed: LINE, press: 'dialog footer button:text-is("Accept the risk")', sends: { path: "/v1/holes/decide", pick: (b) => [b.reason, b.until, b.key], want: [LINE, DAY, "h1"] } },
  { name: "Until when a known hole is let be", file: "Holes.tsx", at: "#holes", reach: then((p) => serve(p, HOLES), (p) => p.click('button:text-is("Accept the risk")'), (p) => p.fill('dialog >> role=textbox[name="Why"i]', LINE)), box: 'dialog input[type=date]', typed: DAY, press: 'dialog footer button:text-is("Accept the risk")', sends: { path: "/v1/holes/decide", pick: (b) => b.until, want: DAY } },
  { name: "Days to fix a hole", file: "Holes.tsx", at: "#holes", reach: then((p) => serve(p, HOLES), (p) => p.click('button:text-is("The rule")')), box: 'section[aria-label="The rule"] >> role=textbox[name="Critical"i]', typed: "14", keys: true, press: 'button:text-is("Save the rule")', sends: { path: "/v1/holes/rule", pick: (b) => [b.rule.fix_by_days, b.revision], want: [{ critical: 14 }, "b".repeat(64)] } },
  { name: "Private package prefixes", file: "Holes.tsx", at: "#holes", reach: then((p) => serve(p, HOLES), (p) => p.click('button:text-is("The rule")')), box: 'section[aria-label="The rule"] >> role=textbox[name^="Private package prefixes"i]', typed: "acme-, @acme/\ninternal.", keys: true, press: 'button:text-is("Save the rule")', sends: { path: "/v1/holes/rule", pick: (b) => b.rule.private_prefixes, want: ["acme-", "@acme/", "internal."] } },
  { name: "The money limit of delivery", file: "Learning.tsx", at: "#repo/acme%2Fshop/delivery", reach: (p) => serve(p, DELIVERY), box: 'role=spinbutton[name="Money limit in dollars (optional)"i]', typed: "25.5", press: 'role=switch[name="Deliver the changes of this repository"i]', sends: { path: "/v1/ship/delivery/on", pick: (b) => b.limit_usd, want: 25.5 } },
  { name: "When a note ends", file: "Learning.tsx", at: "#repo/acme%2Fshop/knowledge", reach: then((p) => serve(p, NOTED), (p) => p.click('summary:has-text("It replaces an older note, or has an end")')), box: 'role=textbox[name="Ends (you can leave this empty)"i]', typed: "@scope/round-money@19.2", keys: true, press: 'button:text-is("Yes, later runs may read it")', sends: { path: "/v1/learning/reviews/n-1/approve", pick: (b) => b.until, want: "@scope/round-money@19.2" } },
  { name: "The end date of delivery", file: "Learning.tsx", at: "#repo/acme%2Fshop/delivery", reach: (p) => serve(p, DELIVERY), box: 'internal:label="End date (optional)"i', typed: DAY, press: 'role=switch[name="Deliver the changes of this repository"i]', sends: { path: "/v1/ship/delivery/on", pick: (b) => String(b.until).slice(0, 10), want: DAY } },
  { name: "Where delivery deploys to", file: "Learning.tsx", at: "#repo/acme%2Fshop/delivery", reach: (p) => serve(p, DELIVERY), box: 'role=textbox[name="Where to deploy (optional)"i]', typed: "staging, production", keys: true, press: 'role=switch[name="Deliver the changes of this repository"i]', sends: { path: "/v1/ship/delivery/on", pick: (b) => [b.targets, b.target_sha256], want: [["staging", "production"], ["a".repeat(64), "b".repeat(64)]] } },
  { name: "What a button of a recurring job asks for", file: "Lines.tsx", at: "#work/recurring", reach: then((p) => serve(p, ASKING_JOB), (p) => p.click('text=nightly-tidy'), (p) => p.click('button:text-is("Hand to somebody")')), box: 'dialog >> role=textbox[name="Who takes it over"i]', typed: LINE, press: 'dialog footer button:text-is("Hand to somebody")', sends: { path: "/v1/jobs/nightly-tidy/hand", pick: (b) => b.to, want: LINE } },
  { name: "The name of a new job", file: "Lines.tsx", at: "#work/recurring", reach: then((p) => p.click('button:has-text("Add a recurring job")'), (p) => p.fill('dialog textarea', MONDAYS), (p) => p.fill('dialog >> role=textbox[name="Repository"i]', "acme/api")), box: 'dialog >> role=textbox[name="Name"i]', typed: "Nightly tidy: docs", press: 'dialog[open] button:text-is("Make the job")', sends: { path: "/v1/jobs", pick: (b) => b.name, want: "nightly-tidy-docs" } },
  { name: "The repository of a new job", file: "Lines.tsx", at: "#work/recurring", reach: then((p) => p.click('button:has-text("Add a recurring job")'), (p) => p.fill('dialog >> role=textbox[name="Name"i]', "tidy"), (p) => p.fill('dialog textarea', MONDAYS)), box: 'dialog >> role=textbox[name="Repository"i]', typed: "acme/billing-api", press: 'dialog[open] button:text-is("Make the job")', sends: { path: "/v1/jobs", pick: (b) => b.repo, want: "acme/billing-api" } },
  { name: "What a new job does", file: "Lines.tsx", at: "#work/recurring", reach: then((p) => p.click('button:has-text("Add a recurring job")'), (p) => p.fill('dialog >> role=textbox[name="Name"i]', "tidy"), (p) => p.fill('dialog >> role=textbox[name="Repository"i]', "acme/api")), box: 'dialog textarea', typed: MONDAYS, press: 'dialog[open] button:text-is("Make the job")', sends: { path: "/v1/jobs", pick: (b) => b.what, want: MONDAYS } },
  search("A part of Connections to find", "Settings.tsx", CONNECT, 'role=searchbox[name="Find a part"i]', then(partOn("tools", TOOLS), (p) => p.waitForSelector(".lk-pgroup"))),
  door("The name of a metrics source", "Moved.tsx", "numbers", { "/v1/numbers*": numbers() }, "Name", NAME, "Save source", "/v1/numbers/sources", (b) => b.name, { Address: "https://a.example.com" }),
  door("The address of a metrics source", "Moved.tsx", "numbers", { "/v1/numbers*": numbers() }, "Address", "https://prom.example.com/api?team=a&b=1", "Save source", "/v1/numbers/sources", (b) => b.address, { Name: "Prometheus" }),
  door("The secret name of a metrics source", "Moved.tsx", "numbers", { "/v1/numbers*": numbers() }, "Secret name", "env:PROM_KEY-2", "Save source", "/v1/numbers/sources", (b) => b.key_ref, { Name: "Prometheus", Address: "https://a.example.com" }),
  { name: "A number to watch", file: "Moved.tsx", at: "#deploys?repo=acme%2Fshop", reach: (p) => serve(p, { "/v1/numbers*": numbers() }), box: 'role=textbox[name="Number to watch"i]', typed: `sum(rate(http_errors{app="shop",code=~"5.."}[$window])) / 2`, press: 'button:text-is("Watch")', sends: { path: "/v1/numbers", pick: (b) => b.query, want: `sum(rate(http_errors{app="shop",code=~"5.."}[$window])) / 2` } },
  { name: "The window of a watched number", file: "Moved.tsx", at: "#deploys?repo=acme%2Fshop", reach: then((p) => serve(p, { "/v1/numbers*": numbers() }), (p) => p.fill('role=textbox[name="Number to watch"i]', "up")), box: 'role=textbox[name="Window in minutes"i]', typed: "90", press: 'button:text-is("Watch")', sends: { path: "/v1/numbers", pick: (b) => b.window_min, want: 90 } },
  { name: "When a watched change went live", file: "Moved.tsx", at: "#deploys?repo=acme%2Fshop", reach: then((p) => serve(p, { "/v1/numbers*": numbers() }), (p) => p.fill('role=textbox[name="Number to watch"i]', "up")), box: 'form >> internal:label="Went live at"i', typed: "2026-12-20T10:30", press: 'button:text-is("Watch")', sends: { path: "/v1/numbers", pick: (b) => b.live_at, want: new Date("2026-12-20T10:30").toISOString() } },
  { name: "When a number with no live time went live", file: "Moved.tsx", at: "#deploys?repo=acme%2Fshop", reach: (p) => serve(p, { "/v1/numbers*": UNREAD }), box: '[data-testid=watched-number] >> internal:label="Went live at"i', typed: "2026-12-20T10:30", press: 'button:text-is("Read")', sends: { path: "/v1/numbers/n1/read", pick: (b) => b.live_at, want: new Date("2026-12-20T10:30").toISOString() } },
  { name: "A line of a talk with Loki", file: "Talk.tsx", at: "#all", reach: then((p) => serve(p, TALK), startBox, (p) => p.click('dialog button:text-is("Talk")')), box: 'role=textbox[name="Your line"i]', typed: LINE, press: 'dialog button:text-is("Send")', sends: { path: "/v1/talk", pick: (b) => b.text, want: LINE } },
  { name: "A paragraph of the guide", file: "Book.tsx", at: "#repo/acme%2Fshop/guide", reach: then((p) => serve(p, GUIDE), (p) => p.click('button:text-is("Edit")')), box: 'role=textbox[name="Paragraph"i]', typed: WORDS, press: 'button:text-is("Propose this edit")', sends: { path: "/v1/book/sections/s1", pick: (b) => b.text, want: WORDS } },
  door("The name of a step of your own", "EventsOut.tsx", "stations", STATIONS, "Name", NAME, "Add", "/v1/stations", (b) => b.name, { Address: "https://a.example.com", "Secret name": "STEP_KEY" }),
  door("The address of a step of your own", "EventsOut.tsx", "stations", STATIONS, "Address", "https://steps.example.com/ask?a=1&b=2", "Add", "/v1/stations", (b) => b.address, { Name: "Legal", "Secret name": "STEP_KEY" }),
  door("The secret name of a step of your own", "EventsOut.tsx", "stations", STATIONS, "Secret name", "env:STEP_KEY-2", "Add", "/v1/stations", (b) => b.secret_ref, { Name: "Legal", Address: "https://a.example.com" }),
  door("The address events go to", "EventsOut.tsx", "events_out", EVENTS, "Address", "https://events.example.com/in?a=1&b=2", "Save", "/v1/events/out", (b) => b.address),
  door("The secret name of events", "EventsOut.tsx", "events_out", EVENTS, "Secret name (optional)", "env:EVENTS_KEY-2", "Save", "/v1/events/out", (b) => b.secret_ref, { Address: "https://a.example.com" }),
  { name: "How many past changes to practise on", file: "Practice.tsx", at: "#repo/acme%2Fshop/about", reach: then((p) => serve(p, PRACTICE), (p) => p.click('button:text-is("Practise on past changes")')), box: 'role=textbox[name="How many past changes"i]', typed: "12", refuses: "Write a whole number, 1 or more.", press: 'button:text-matches("^Start($|, )")', sends: { path: "/v1/repo/practice", pick: (b) => b.n, want: 12 } },
  { name: "The text and revision of a kept file", file: "KnowledgeFolder.tsx", at: "#repo/acme%2Fshop/knowledge", reach: then((p) => serve(p, KEPT), (p) => p.click('table[aria-label="What Loki keeps"] button:has-text("Actions")'), (p) => p.click('[role=menuitem]:has-text("Correct")')), box: 'role=textbox[name="Text of this file"i]', typed: WORDS, press: 'dialog .lk-acts button.lk-main, dialog footer button.lk-main', sends: { path: "/v1/knowledge/folder/file", pick: (b) => [b.text, b.revision], want: [WORDS, "a".repeat(64)] } },
  { name: "Why a refused place is allowed", file: "Safety.tsx", at: "#run/s/rounds/record", reach: allow, box: 'role=textbox[name="Why"i]', typed: LINE, press: 'button:text-matches("^Allow")', sends: { path: "/v1/grants", pick: (b) => b.why ?? b.note, want: LINE } },
  { name: "The dollars of a team", file: "TeamPools.tsx", at: "#org/members", reach: then((p) => serve(p, POOLS), (p) => p.click('text="Web team"'), (p) => p.fill('aside >> role=textbox[name="Owner (name or email)"i]', "Ana")), box: 'aside >> role=spinbutton[name="Dollars a month"i]', typed: "1250.5", press: 'aside button:text-is("Save team budget")', sends: { path: "/v1/teams/pools", pick: (b) => b.usd, want: 1250.5 } },
  { name: "Who owns the dollars of a team", file: "TeamPools.tsx", at: "#org/members", reach: then((p) => serve(p, POOLS), (p) => p.click('text="Web team"'), (p) => p.fill('aside >> role=spinbutton[name="Dollars a month"i]', "50")), box: 'aside >> role=textbox[name="Owner (name or email)"i]', typed: NAME, press: 'aside button:text-is("Save team budget")', sends: { path: "/v1/teams/pools", pick: (b) => b.owner, want: NAME } },
  { name: "The start command of an app with no place", file: "Deploys.tsx", at: "#deploys", reach: noPlace, box: 'role=textbox[name="Start command"i]', typed: `PORT=$PORT node "src/my server.js" --name='shop'`, press: '[data-testid=set-up-place] button:text-is("Set it up")', sends: { path: "/v1/ship/place", pick: (b) => b.start, want: `PORT=$PORT node "src/my server.js" --name='shop'` } },
  { name: "The port of an app with no place", file: "Deploys.tsx", at: "#deploys", reach: noPlace, box: 'role=textbox[name="Port"i]', typed: "4100", press: '[data-testid=set-up-place] button:text-is("Set it up")', sends: { path: "/v1/ship/place", pick: (b) => b.port, want: 4100 } },
  ownTool("The name of a tool server", "Name", NAME, (b) => b.name, { Address: "http://127.0.0.1:9000/mcp" }),
  ownTool("The address of a tool server", "Address", "http://127.0.0.1:9000/mcp?a=1&b=2", (b) => b.address, { Name: "Docs" }),
  { ...ownTool("The key of a tool server", "Key", "k-'a'\"b\"&c:1", (b) => b.key, { Name: "Docs", Address: "http://127.0.0.1:9000/mcp" }), box: '#part-tools input[type=password]' },
  ownTool("The variable a tool server's key is in", "Environment variable", "DOCS_KEY-2", (b) => b.key_ref, { Name: "Docs", Address: "http://127.0.0.1:9000/mcp" }),
  { name: "A field of a tool from the catalog", file: "ToolDoor.tsx", at: CONNECT, reach: then(toolsOn(TOOLS), (p) => p.click('#part-tools button:text-is("Docs suite")'), (p) => p.fill('#part-tools form input[type=password] >> nth=0', "made-up")), box: '#part-tools >> role=textbox[name="Workspace"s]', typed: LINE, press: '#part-tools button:text-is("Add")', sends: { path: "/v1/tools", pick: (b) => b.fields?.workspace, want: LINE } },
  // guard: a connection that is not approved says what to do
  { name: "A tool connection that is not approved shows what to do", file: "ToolDoor.tsx", at: CONNECT, again: true, reach: then(toolsOn(HELD_TOOLS), (p: any) => p.getByText(NOT_APPROVED).first().waitFor()), box: '#part-tools >> role=textbox[name="Name"s]', typed: NAME },
  // guard: no write tool can be allowed while Writes is off; the same open panel holds the "Use for goals and notes" box
  { name: "The link prefix of a tool, with every write held while Writes is off", file: "ToolDoor.tsx", at: CONNECT, reach: then(toolsOn(HELD_TOOLS), (p) => p.click('#part-tools tr[data-row] >> text="Docs"'), async (p: any) => {
    const rule = 'aside [aria-label="Rule for make_page"]';
    await p.locator(`${rule} button[aria-pressed="true"]:text-is("Refuse")`).waitFor();
    if (await p.locator(`${rule} button:enabled`).count()) throw new Error("a write can be allowed while Writes is off");
  }), box: 'aside >> role=textbox[name="Link prefix"s]', typed: "https://docs.example.com/p?a=1&b=2", press: 'aside button:text-is("Save")', sends: { path: "/v1/tools/t1/uses", pick: (b) => b.prefix, want: "https://docs.example.com/p?a=1&b=2" } },
  door("A service that may start work", "A2aDoor.tsx", "a2a", AGENTS, "Service name", NAME, "Add", "/v1/a2a/callers", (b) => b.caller, { "Limit in dollars": "5" }),
  door("The limit of a service", "A2aDoor.tsx", "a2a", AGENTS, "Limit in dollars", "12.50", "Add", "/v1/a2a/callers", (b) => b.limit_usd, { "Service name": "ci" }),
  { ...door("A key of team chat", "ChatDoor.tsx", "chat", CHAT, "", "xoxb-1:'a'&b", "Save", "/v1/chat/door/key/token_ref", (b) => b.value), box: '#part-chat input[type=password]' },
  door("The variable a key of team chat is in", "ChatDoor.tsx", "chat", CHAT, "Variable for: Bot token", "TEAM_BOT-2", "Save the names", "/v1/chat/door", (b) => b.token_ref),
  door("A person of team chat", "ChatDoor.tsx", "chat", CHAT, "Member ID", "U0:ab-9", "Match", "/v1/chat/people", (b) => b.chat_user),
  { name: "How many issues a day are taken", file: "BacklogGroups.tsx", at: "#repo/acme%2Fshop/issues", reach: then((p) => serve(p, BACKLOG), (p) => p.click('summary:text-is("Set it up")')), box: 'role=textbox[name="Issues a day"i]', typed: "12", press: 'button:text-is("Agree and start taking")', sends: { path: "/v1/backlog/take", pick: (b) => b.per_day, want: 12 } },
  { name: "The name of a playbook", file: "Playbooks.tsx", at: "#org/members", reach: then((p) => serve(p, PLAYBOOKS), (p) => p.click('button:text-is("Write a playbook")'), (p) => p.fill('dialog textarea', LINE)), box: 'dialog >> role=textbox[name="Name"s]', typed: NAME, press: 'dialog button:text-is("Save playbook")', sends: { path: "/v1/playbooks", pick: (b) => b.name, want: NAME } },
  { name: "How the work of a playbook is done", file: "Playbooks.tsx", at: "#org/members", reach: then((p) => serve(p, PLAYBOOKS), (p) => p.click('button:text-is("Write a playbook")'), (p) => p.fill('dialog >> role=textbox[name="Name"s]', "Notes")), box: 'dialog textarea', typed: WORDS, press: 'dialog button:text-is("Save playbook")', sends: { path: "/v1/playbooks", pick: (b) => b.body, want: WORDS } },
  { name: "The repository a playbook runs in", file: "Playbooks.tsx", at: "#org/members", reach: then((p) => serve(p, PLAYBOOKS), (p) => p.click('button:text-is("Run")'), (p) => p.fill('dialog textarea', LINE)), box: 'dialog >> role=textbox[name="Repository (owner/name)"i]', typed: "acme/Web-App.2", press: 'dialog button:text-is("See the expected cost")', then: 'dialog button:text-is("Start")', sends: { path: "/v1/playbooks/pb1/run", pick: (b) => [b.repo, /^[a-f0-9-]{36}$/i.test(b.request_id)], want: ["acme/Web-App.2", true] } },
  { name: "What a playbook is run for", file: "Playbooks.tsx", at: "#org/members", reach: then((p) => serve(p, PLAYBOOKS), (p) => p.click('button:text-is("Run")'), (p) => p.fill('dialog >> role=textbox[name="Repository (owner/name)"i]', "acme/shop")), box: 'dialog >> role=textbox[name="Goal"i]', typed: WORDS, press: 'dialog button:text-is("See the expected cost")', then: 'dialog button:text-is("Start")', sends: { path: "/v1/playbooks/pb1/run", pick: (b) => b.goal, want: WORDS } },
  { name: "The name of a playbook made from a run", file: "Playbooks.tsx", at: "#run/s/rounds/record", reach: then((p) => serve(p, { ...PIECE(), ...PLAYBOOKS }), (p) => p.click('summary:text-is("Save as playbook")')), box: 'role=textbox[name="Playbook name"i]', typed: NAME, press: 'button:text-is("Save as playbook")', sends: { path: "/v1/playbooks", pick: (b) => b.name, want: NAME } },
  { name: "Whose repositories are scanned", file: "OrgReady.tsx", at: "#org/members", reach: (p) => serve(p, READY), box: 'role=textbox[name="Organisation or owner"i]', typed: "Acme-Web", press: 'button:text-is("Review owner scan")', then: 'dialog button:text-is("Start scan")', review: ["Acme-Web", READY_SCOPE.host, "download dependencies"], sends: { path: "/v1/org/ready/scan", pick: (b) => b, want: { owner: "Acme-Web", host: READY_SCOPE.host } } },
  { name: "One repository scan requires scoped owner consent", file: "Table.tsx", again: true, at: "#org/members", reach: then((p) => serve(p, READY), async (p: any) => {
    await p.getByText("Manifest inspected", { exact: true }).waitFor();
    await p.getByText("Build and tests unchecked.", { exact: false }).waitFor();
  }), box: 'role=searchbox[name="Search readiness repositories"i]', typed: READY_SCOPE.repo, press: 'button[aria-label="Review scan for acme/shop"]', then: 'dialog button:text-is("Start scan")', review: [READY_SCOPE.host, READY_SCOPE.repo, "Hub organisation", "orders", "download dependencies"], sends: { path: "/v1/org/ready/scan", pick: (b) => b, want: { only: READY_SCOPE } } },
  { name: "Changed repository scan scope cannot dispatch", file: "Table.tsx", again: true, at: "#org/members", reach: then((p) => serve(p, READY), (p: any) => p.route("**/v1/org/ready?*", (r: any) => {
    const next = { ...READY_SCOPE, host: "replacement.example.invalid" };
    return r.fulfill({ json: { ...READY_ANSWER, scan_host: next.host, scan_scope: next, rows: [{ ...READY_ANSWER.rows[0], scan_scope: next }] } });
  })), box: 'role=searchbox[name="Search readiness repositories"i]', typed: READY_SCOPE.repo, press: 'button[aria-label="Review scan for acme/shop"]', then: 'dialog button:text-is("Start scan")', review: [READY_SCOPE.host], blocks: "/v1/org/ready/scan", shows: "The readiness update could not be confirmed." },
  { name: "Safe fixes a day", file: "Holes.tsx", at: "#holes", reach: then((p) => serve(p, HOLES), (p) => p.click('button:text-is("The rule")')), box: 'role=textbox[name="Safe fixes Loki starts by itself each day"i]', typed: "3", press: 'button:text-is("Save the rule")', sends: { path: "/v1/holes/rule", pick: (b) => b.rule.fix_safe_a_day, want: 3 } },
  { name: "The cost limit on Montrics", file: "DriftLine.tsx", at: "#montrics", reach: then((p) => serve(p, COST_LIMIT)), box: 'role=spinbutton[name="Limit per accepted change, in US dollars"i]', typed: "2.5", press: '[data-testid="drift"] button:text-is("Save")', sends: { path: "/v1/montrics/cost-limit", pick: (b) => b.usd, want: 2.5 } },
  { name: "The target of Montrics", file: "Montrics.tsx", at: "#montrics", reach: then((p) => serve(p, TARGET), (p) => p.click('button:has-text("Set a target")')), box: 'role=spinbutton[name="At most"i]', typed: "2.5", press: 'button:text-is("Set target")', sends: { path: "/v1/montrics/target", pick: (b) => b.goal_ms, want: 9_000_000 } },
  ...([["Name", NAME, "name", "rule"], ["Words a line must hold", `"card declined" & it's late`, "rule", "rule"], ["Environment variable", "SIGNAL_KEY-2", "secret_ref", "rule"], ["Label", "bug: from a customer", "label", "github"]] as const).map(([label, typed, key, kind]) => sender(label, typed, key, kind)),
  { ...sender("Secret", "s-'a'\"b\"&c:1", "secret", "rule"), box: '#part-signals input[type=password]' },
  { name: "What a rule of versions is about", file: "Estate.tsx", at: "#wide", reach: then((p) => serve(p, ESTATE), (p) => p.fill('role=textbox[name="At least version"i]', "22")), box: 'role=textbox[name="What (for example runtime:node)"i]', typed: "package:@acme/ui-kit", press: 'button:text-is("Add rule")', sends: { path: "/v1/estate/rules", pick: (b) => b.key, want: "package:@acme/ui-kit" } },
  { name: "The least version of a rule", file: "Estate.tsx", at: "#wide", reach: then((p) => serve(p, ESTATE), (p) => p.fill('role=textbox[name="What (for example runtime:node)"i]', "runtime:node")), box: 'role=textbox[name="At least version"i]', typed: "22.1.0-rc.1", press: 'button:text-is("Add rule")', sends: { path: "/v1/estate/rules", pick: (b) => b.version, want: "22.1.0-rc.1" } },
  { name: "The repository a proposal starts in", file: "Proposals.tsx", at: "#needs", reach: then((p) => serve(p, PROPOSED), (p) => p.click('button:text-is("Accept")')), box: 'dialog >> role=textbox[name="Repository (owner/name)"i]', typed: "acme/Web-App.2", press: 'dialog button:text-is("See the expected cost")', sends: { path: "/v1/proposals/pr1/decide", pick: (b) => [b.act, b.repo, b.yes ?? false], want: ["accept", "acme/Web-App.2", false] } },
  { name: "A remark on a part of the explanation", file: "Explained.tsx", at: "#run/s/rounds/promised", reach: then((p) => serve(p, { ...PIECE(), ...EXPLAINED }), (p) => p.click('summary:has-text("Remark on src/money/round.ts:12")')), box: 'role=textbox[name="Your remark"s]', typed: WORDS, press: 'button:text-is("Send the remark")', sends: { path: "/v1/runs/s/rounds/retry", pick: (b) => b.note, want: `About src/money/round.ts:12: "The total is rounded once."\n${WORDS}` } },
  { name: "A remark on a line of the change", file: "Explained.tsx", at: "#run/s/rounds", reach: then(changeSeen, (p) => p.click(`[data-testid=change-view] button:has-text("${CHANGED}")`), (p) => p.click('.lk-dl.is-add button')), box: 'role=textbox[name^="Your remark on"i]', typed: WORDS, press: 'button:text-is("Keep the remark")', sends: { path: "/v1/work/rounds/remarks", pick: (b) => b.words, want: WORDS } },
  { name: "Your words for a pull request", file: "Explained.tsx", at: "#run/s/rounds", reach: changeSeen, box: 'role=textbox[name="Your words for the pull request"i]', typed: WORDS, press: 'button:text-is("Ask for changes")', sends: { path: "/v1/work/rounds/verdict", pick: (b) => b.words, want: WORDS } },
  { name: "What should change in what is seen", file: "PreviewPoint.tsx", at: "#run/s/rounds", reach: (p) => serve(p, PREVIEW), box: 'role=textbox[name="What should change here?"i]', typed: WORDS, press: 'button:text-is("Keep this remark")', sends: { path: "/v1/preview/points", pick: (b) => b.text, want: WORDS } },
  { name: "The name of a new repository", file: "GitHubCard.tsx", at: "#run/s/rounds", reach: (p) => serve(p, NEW_APP), box: 'role=textbox[name="Private repository name"i]', typed: "todo-app_2.x", press: 'button:text-is("Make a private repository")', sends: { path: "/v1/repos/remote", pick: (b) => b.name, want: "todo-app_2.x" } },
  search("Search the versions read", "Estate.tsx", "#wide", 'role=searchbox[name="Filter by repository or version"i]', (p) => serve(p, ESTATE)),
  { name: "The certificate file", file: "Settings.tsx", at: "#settings/hub", reach: then((p) => serve(p, SHARE), (p) => p.click('button:has-text("Add a certificate")'), (p) => p.fill('role=textbox[name="Key file"i]', "/etc/loki/hub.key")), box: 'role=textbox[name="Certificate file"i]', typed: "/Users/ana's certs/hub (new).crt", press: 'button:text-is("Use this certificate")', sends: { path: "/v1/share", pick: (b) => b.cert.cert_file, want: "/Users/ana's certs/hub (new).crt" } },
  { name: "The key file", file: "Settings.tsx", at: "#settings/hub", reach: then((p) => serve(p, SHARE), (p) => p.click('button:has-text("Add a certificate")'), (p) => p.fill('role=textbox[name="Certificate file"i]', "/etc/loki/hub.crt")), box: 'role=textbox[name="Key file"i]', typed: "/etc/loki/hub.key", press: 'button:text-is("Use this certificate")', sends: { path: "/v1/share", pick: (b) => b.cert.key_file, want: "/etc/loki/hub.key" } },
  { name: "Other names for the Hub", file: "Settings.tsx", at: "#settings/hub", reach: then((p) => serve(p, SHARE), (p) => p.click('button:has-text("Other names for this Hub")')), box: 'role=textbox[name="Names"i]', typed: "loki.example.com, hub.example.org", keys: true, press: 'button:text-is("Save names")', sends: { path: "/v1/share", pick: (b) => b.names, want: ["loki.example.com", "hub.example.org"] } },
  { name: "The address of a new Hub", file: "Setup.tsx", at: "#setup", reach: then((p) => serve(p, { "/auth/door": DOOR_OF() }), (p) => p.click('summary:has-text("Hub address")')), box: 'role=textbox[name="The address people will type to reach this Hub"i]', typed: "https://loki.example.com:8443", keys: true, press: 'button:text-is("Save the address")', sends: { path: "/v1/share", pick: (b) => b.public_url, want: "https://loki.example.com:8443" } },
  { name: "The first admin's name", file: "Setup.tsx", at: "#setup", reach: then((p) => serve(p, { "/auth/door": DOOR_OF() }), (p) => p.fill('role=textbox[name="Your email address"i]', EMAIL)), box: 'role=textbox[name="Your name"i]', typed: NAME, press: 'button:text-is("Create profile")', sends: { path: "/v1/setup/admin", pick: (b) => b.name, want: NAME } },
  { name: "The first admin's address", file: "Setup.tsx", at: "#setup", reach: then((p) => serve(p, { "/auth/door": DOOR_OF() }), (p) => p.fill('role=textbox[name="Your name"i]', NAME)), box: 'role=textbox[name="Your email address"i]', typed: EMAIL, press: 'button:text-is("Create profile")', sends: { path: "/v1/setup/admin", pick: (b) => b.email, want: EMAIL } },
  { name: "A token to sign in with", file: "SignIn.tsx", at: "#needs", reach: then(atDoor({}), (p) => p.click('summary:has-text("Other ways")'), (p) => p.route("**/v1/whoami", (r: any) => (r.request().headers()["authorization"] === "Bearer lkb_Abc-123_x" ? r.fulfill({ json: { kind: "owner", actor: "ana" } }) : r.fulfill({ status: 401, json: {} })))), box: 'role=textbox[name="Token"i] >> nth=0', typed: "lkb_Abc-123_x", press: '.signin button:text-is("Sign in")', goes: "#needs" },
  { name: "A work address to find the company sign-in", file: "SignIn.tsx", at: "#needs", reach: atDoor({ here: false, discover: true }), box: 'role=textbox[name="Work email"i]', typed: EMAIL, press: 'button:text-is("Continue")', sends: { path: "/auth/discover", pick: (b) => b.email, want: EMAIL } },
  { name: "The name of a person who joins", file: "SignIn.tsx", at: "#join/tok1", reach: then(atDoor({ here: false }, INVITE), (p) => p.fill('role=textbox[name="Your email address"i]', EMAIL)), box: 'role=textbox[name="Your name"i]', typed: NAME, press: 'button:text-is("Join")', sends: { path: "/invite/tok1", pick: (b) => b.name, want: NAME } },
  { name: "The address of a person who joins", file: "SignIn.tsx", at: "#join/tok1", reach: then(atDoor({ here: false }, INVITE), (p) => p.fill('role=textbox[name="Your name"i]', NAME)), box: 'role=textbox[name="Your email address"i]', typed: EMAIL, press: 'button:text-is("Join")', sends: { path: "/invite/tok1", pick: (b) => b.email, want: EMAIL } },
  ...ssoField("Issuer address", "OIDC", "https://login.example.com/realms/acme", (b) => b.issuer),
  ...ssoField("Client id", "OIDC", "loki-hub.apps:42", (b) => b.client_id),
  ...ssoField("Client secret place", "OIDC", "file:/etc/loki/sso secret", (b) => b.client_secret),
  ...ssoField("Entity id of the provider", "SAML", "https://login.example.com/entity?a=1&b=2", (b) => b.issuer),
  ...ssoField("Sign-in address of the provider", "SAML", "https://login.example.com/saml", (b) => b.sso_url),
  ...ssoField("Certificate of the provider", "SAML", "-----BEGIN CERTIFICATE-----\nMIIBszCCARwCCQD+/=\n-----END CERTIFICATE-----", (b) => b.idp_cert),
  ...ssoField("Address people use for this Hub", "OIDC", "https://loki.example.org", (b) => b.base_url),
  ...ssoField("Field that holds the groups", "OIDC", "memberOf", (b) => b.group_claim),
  { name: "A group of the company sign-in", file: "Org.tsx", at: "#settings/access", reach: then((p) => serve(p, SSO), (p) => p.click('button:has-text("Add a group")')), box: 'role=textbox[name="Group"s]', typed: `Platform "core" (EU), on-call`, press: 'section[aria-label="Company sign-in"] button:text-is("Save")', sends: { path: "/v1/org/sign-in", pick: (b) => b.group_roles, want: { [`Platform "core" (EU), on-call`]: "member" } } },
  { name: "E-mail domains of the company sign-in", file: "Org.tsx", at: "#settings/access", reach: (p) => serve(p, SSO), box: 'role=textbox[name="E-mail domains"i]', typed: "example.com, @Example.org", keys: true, press: 'button:text-is("Save domains")', sends: { path: "/v1/org/sign-in", pick: (b) => b.domains, want: ["example.com", "example.org"] } },
  { name: "Where many repositories are", file: "ReposAddMany.tsx", at: "#repos", reach: async (p) => { await serve(p, { "/v1/knowledge/connect*": { open: [], new: [], looked_at: null } }); await p.click('button:text-is("Add a repository")'); await p.click('button:text-is("Add many at once")'); }, box: 'dialog >> role=textbox[name="Checkout folder or organisation address"i]', typed: "/Users/ana/My Code (work)/acme's", press: 'dialog button:text-is("Review repositories")', sends: { path: "/v1/knowledge/connect", pick: (b) => b.place, want: "/Users/ana/My Code (work)/acme's" } },
  { name: "Application name", file: "ReposAddMany.tsx", at: "#repos", reach: applicationListing, box: 'dialog >> role=textbox[name="Application name"i]', typed: LINE, press: 'dialog button:text-is("Review changes")', sends: reviewed(starter.replace("name: acme", "name: " + JSON.stringify(LINE))) },
  { name: "Application YAML", file: "ReposAddMany.tsx", at: "#repos", reach: then(applicationListing, p => p.click('dialog button:has-text("Configuration and source")')), box: 'dialog >> role=textbox[name="factory.yaml"i]', typed: editedYaml, press: 'dialog button:text-is("Review changes")', sends: reviewed(editedYaml) },
  { name: "Why everything is stopped, typed to confirm", file: "Runners.tsx", at: "#settings/runners", reach: async (p) => { await p.click('button[aria-label="More runner actions"]'); await p.click('[role=menuitem]:has-text("Stop everything")'); await p.fill('role=textbox[name="Why are you stopping everything?"i]', LINE); }, box: 'role=textbox[name="Type stop everything to confirm"i]', typed: "stop everything", keys: true, press: 'button:text-is("Stop everything now")', sends: { path: "/v1/stop", pick: (b) => b.reason, want: LINE } },
  { name: "Text a repository that needs a change holds", file: "StartBox.tsx", at: "#all", reach: wideStart, box: 'role=textbox[name="Text to look for (optional)"i]', typed: `oldlog.write("a", 'b') && x<y`, press: 'dialog button:has-text("Find the repositories")', sends: { path: "/v1/wide", pick: (b) => b.signs[0].query, want: `oldlog.write("a", 'b') && x<y` } },
  { name: "An example done by hand", file: "StartBox.tsx", at: "#all", reach: wideStart, box: 'role=textbox[name="Repository and commit"i]', typed: "payments@3f2a9c1", press: 'dialog button:has-text("Find the repositories")', sends: { path: "/v1/wide", pick: (b) => b.example, want: { kind: "commit", ref: "payments@3f2a9c1" } } },
  { name: "Why one repository is in or out", file: "Wide.tsx", at: "#wide/w1", reach: then((p) => serve(p, SCOPE), (p) => p.click('button:text-is("acme/shop")')), box: 'aside >> role=textbox[name="Your reason, kept with the decision"i]', typed: LINE, press: 'aside button:text-is("Leave it out")', sends: { path: "/v1/wide/w1/scope", pick: (b) => b.set, want: [{ repo: "acme/shop", to: "out", reason: LINE }] } },
  { name: "Why all the unsure ones are in", file: "Wide.tsx", at: "#wide/w1", reach: (p) => serve(p, SCOPE), box: 'main >> role=textbox[name="Your reason, kept with the decision"i]', typed: LINE, press: 'button:text-is("All need the change")', sends: { path: "/v1/wide/w1/scope", pick: (b) => b.set.map((x: any) => x.reason), want: [LINE, LINE] } },
  ...planField("Repositories in the pilot", "3", (b) => b.pilot, 3),
  ...planField("Repositories per wave", "5", (b) => b.wave_size, 5),
  ...planField("Runs at once", "4", (b) => b.at_once, 4),
  ...planField("Stop starting runs at this amount in USD", "12.50", (b) => b.stop_at_usd, 12.5),
  ...planField("At most this many open pull requests per owner", "2", (b) => b.per_owner_open, 2),
  { name: "The way of a wide change", file: "Wide.tsx", at: "#wide/w2", reach: (p) => serve(p, WAY), box: 'role=textbox[name="The way"i]', typed: WORDS, press: 'button:text-is("Save my edit")', sends: { path: "/v1/wide/w2/way", pick: (b) => b.text, want: WORDS } },
  { name: "A note for the next try", file: "Wide.tsx", at: "#wide/w3", reach: then((p) => serve(p, HELD), (p) => p.click('button.lk-pick:has-text("Choose")'), (p) => p.click('[role=menuitemradio]:has-text("Try again")')), box: 'role=textbox[name="Note for acme/shop"i]', typed: LINE, press: 'button:text-is("Go on")', sends: { path: "/v1/wide/w3/go", pick: (b) => b.items, want: [{ repo: "acme/shop", do: "again", note: LINE }] } },
  { name: "Why a left out repository needs the change", file: "Wide.tsx", at: "#wide/w1", reach: then((p) => serve(p, SCOPE), (p) => p.click('button:has-text("I left out")')), box: 'role=textbox[name="Why acme/docs needs the change"i]', typed: LINE, press: 'button:text-is("This one needs it")', sends: { path: "/v1/wide/w1/scope", pick: (b) => b.set[0].reason, want: LINE } },
  { name: "A version that is not merged yet", file: "Wide.tsx", at: "#wide/w4", reach: then((p) => serve(p, MERGE), (p) => p.click('button:has-text("Version to use")')), box: 'role=textbox[name="A version that is not merged yet"i]', typed: "2.4.0-rc1+build.7", press: 'button:text-is("The others can go now")', sends: { path: "/v1/wide/w4/go", pick: (b) => b.use_version, want: "2.4.0-rc1+build.7" } },
  { name: "Why a wide change is stopped", file: "Wide.tsx", at: "#wide/w1", reach: then((p) => serve(p, SCOPE), (p) => p.click('button:text-is("Stop this change")')), box: 'role=textbox[name="Why stop?"i]', typed: LINE, press: 'button:text-is("Stop it")', sends: { path: "/v1/wide/w1/stop", pick: (b) => b.reason, want: LINE } },
  { name: "The name of a saved view", file: "WorkList.tsx", at: "#all", reach: then((p) => p.click('button[aria-label="More for this list"]'), (p) => p.click('[role^=menuitem]:has-text("Save view")')), box: 'dialog >> role=textbox[name="Name"i]', typed: `Mine "this week" & late`, press: 'dialog button:text-is("Save view")', sends: { path: "/v1/views", pick: (b) => b.name, want: `Mine "this week" & late` } },
  search("Search the log of a run", "Run.tsx", "#run/s/rounds/activity", 'input[aria-label="Search the log"]'),
  search("Search a long menu", "Controls.tsx", "#all", 'input[aria-label="Search the list"]', then((p) => serve(p, { "/v1/repos": { repos: Array.from({ length: 14 }, (_, i) => `service-${i + 1}`), default_repo: null } }), startBox, (p) => p.click('dialog button[aria-label="Where"]'))),
  terms("Owner", NAME, "owner"),
  terms("Review by", DAY, "review_by"),
  terms("Last day", DAY, "expires"),
  { name: "Why a request is closed without running it again", file: "Home.tsx", at: "#goal/assignments", reach: then((p) => serve(p, INBOX), (p) => p.click('button:text-is("Close without replay")')), box: 'dialog >> role=textbox[name="Why are you closing it?"s]', typed: LINE, press: 'dialog button:text-is("Close, effects unknown")', sends: { path: `/v1/queue/items/${ASSIGNED}/cancel`, pick: (b) => [b.close_without_replay, b.reason, b.review_sha256], want: [true, LINE, CLOSE.review_sha256] } },
  { name: "The goal assignment to find", file: "Goals.tsx", at: "#goal/assignments", reach: (p) => serve(p, INBOX), box: 'role=textbox[name="Queue item ID"s]', typed: ASSIGNED, press: 'button:text-is("Find assignment")', goes: `#goal/assignments?item=${ASSIGNED}` },
  { name: "The reference of a repair", file: "Goals.tsx", at: REPAIRING.at, reach: REPAIRING.reach, box: 'role=textbox[name="Repair reference"s]', typed: "INC-2026.104:fix_42", press: 'button:text-is("Record repair reference")', sends: { path: `/v1/programs/${REPAIRING.id}/observation`, pick: (b) => b.repair?.reference, want: "INC-2026.104:fix_42" } },
  { name: "A signed observation pasted", file: "Goals.tsx", at: IMPORTING.at, reach: IMPORTING.reach, box: 'role=textbox[name="Signed observation JSON"s]', typed: REPORT, press: 'button:text-is("Import signed report")', sends: { path: `/v1/programs/${IMPORTING.id}/observation`, pick: (b) => b.report, want: IMPORTING.seen.first } },
  success("Outcome owner ID", "team:ops.eu-1", "owner"),
  success("Request reference", "REQ-2026.104", "request_ref"),
  success("Baseline", "12.5", "baseline", 12.5),
  success("Target", "0.25", "target", 0.25),
  success("Observation window (seconds)", "3600", "window_seconds", 3600),
  { name: "The priority of a person's goal", file: "Org.tsx", at: "#org/members", reach: ownGoal, box: 'role=spinbutton[name="Priority, -100 to 100, higher first"s]', typed: "-25", press: 'button:text-is("Save priority")', sends: { path: "/v1/queue/items/q-1/priority", pick: (b) => b.priority, want: -25 } },
  { name: "Why a goal is handed over", file: "Org.tsx", at: "#org/members", reach: then(ownGoal, (p) => pick(p, "Hand acme/shop: Round the totals to", "Ana")), box: 'role=textbox[name="Reason (optional)"s]', typed: LINE, press: 'button:text-is("Hand over")', then: 'dialog button:text-is("Hand over")', sends: { path: "/v1/queue/items/q-1/handover", pick: (b) => b.reason, want: LINE } },
  { name: "Who allowed a repair", file: "Learning.tsx", at: `#goal/${GOAL}`, reach: production({ authorize: REPAIR }), box: 'role=textbox[name="Person who allowed the repair (optional)"s]', typed: "Mia.O_Neil+ops@example.com", press: 'button:text-is("Authorize this repair")', then: 'dialog button:text-is("Authorize repair")', sends: { path: `/v1/programs/${GOAL}/regression-example`, pick: (b) => [b.act, b.allowed_by], want: ["authorize", "Mia.O_Neil+ops@example.com"] } },
  { name: "When a saved example is reviewed", file: "Learning.tsx", at: `#goal/${GOAL}`, reach: production({ save: { ...REPAIR, authorized_at: ago(15), authorized_by: "owner", restored: { sha256: "d".repeat(64), started_at: ago(12), ended_at: ago(11) } } }), box: 'internal:label="Review this example by"s', typed: DAY, press: 'button:text-is("Save example")', sends: { path: `/v1/programs/${GOAL}/regression-example`, pick: (b) => [b.act, b.review_by], want: ["save", `${DAY}T00:00:00.000Z`] } },
  { name: "The region records are pinned to", file: "DataPlaces.tsx", at: "#settings/access", reach: places, box: 'role=textbox[name="Region"s]', typed: "eu-central-1", press: 'button:text-is("Pin")', then: 'dialog button:text-is("Pin")', sends: { path: "/v1/org/region", pick: (b) => b.region, want: "eu-central-1" } },
  stream("Name", null), // the name is in the address it is sent to
  stream("Address", null),
  stream("Where the secret is (optional, never the secret itself)", "secret"),
  stream("Header for the secret (optional)", "auth_header"),
  { name: "What a journey is linked to", file: "JourneyLinks.tsx", at: "#repo/Acme%2FWeb-App/checks", reach: (p) => serve(p, LINKS), box: 'role=textbox[name="Name or id"s]', typed: `the "payments" service (EU): v2`, press: 'button:text-is("Add a link")', sends: { path: "/v1/journey-links", pick: (b) => [b.repo, b.journey, b.id], want: ["Acme/Web-App", "j1", `the "payments" service (EU): v2`] } },
  expectation("Expected benefit", LINE, "benefit"),
  expectation("Measure", `"failed" payments: a day`, "measure"),
  expectation("Unit, if it has one", "% (p95)", "unit"),
  { name: "The pull request to preview", file: "VerifySetup.tsx", at: "#repo/Acme%2FWeb-App/checks", reach: then((p) => serve(p, { "/v1/verify-pr/setup*": { repo: "Acme/Web-App", default_branch: "main", installed: null, file: "on: pull_request\n", file_no_action: "on: pull_request\n", link: "https://github.com/Acme/Web-App/new/main?filename=x&value=y", fit: null } }),
    (p) => serve(p, { "/v1/verify-pr/preview?*pr=123": { repo: "Acme/Web-App", number: 123, head: "a".repeat(40), base: "b".repeat(40), branch: "main", files: 3 } })), box: 'role=textbox[name="Open pull request number"s]', typed: "123", press: 'button:text-is("Preview pull request")', shows: "Acme/Web-App #123 changes 3 files." },
  { name: "The days of incidents to read", file: "SystemMap.tsx", at: "#knowledge", reach: then((p) => serve(p, { "/v1/knowledge?view=incidents&days=45": { status: "off", why: ["No ticketing system is connected."], say: "No ticketing system is connected.", items: [], rows: [] } }), (p) => p.click('button:has-text("System map")'), (p) => p.click('button:has-text("Incidents in the ticketing system")')), box: 'role=textbox[name="Recent days"s]', typed: "45", press: 'button:text-is("Read")', shows: "No ticketing system is connected." },
  { name: "A team's cap to preview", file: "Settings.tsx", at: "#org/members", reach: then(teamPreview, (p) => p.fill('input[name="days"]', "90")), box: 'input[name="usd"]', typed: "1250.5", press: 'button:text-is("Preview")', shows: "Proposed monthly cap $1,250.50 and retention 90 days." },
  { name: "A team's days of retention to preview", file: "Settings.tsx", at: "#org/members", reach: then(teamPreview, (p) => p.fill('input[name="usd"]', "50")), box: 'input[name="days"]', typed: "365", press: 'button:text-is("Preview")', shows: "Proposed monthly cap $50.00 and retention 365 days." },
  { name: "Who owns a previewed team budget", file: "Settings.tsx", at: "#org/members", reach: then(teamPreview, (p) => p.fill('input[name="usd"]', "50"), (p) => p.fill('input[name="days"]', "90"), (p) => p.click('button:text-is("Preview")')), box: 'label:has-text("Budget owner") input', typed: NAME, press: 'button:text-is("Review application")', shows: `assign ${NAME} as budget owner` },
  search("Search people", "Org.tsx", "#org/members", 'input[aria-label="Search people"]'),
  { ...search("Search work", "Table.tsx", "#all", 'input[aria-label="Search in list"]'), again: true },
  { ...search("Search work, after the naming column of the tables was measured", "Table.tsx", "#all", 'input[aria-label="Search in list"]', nameWidths), again: true },
  search("Search everything", "Palette.tsx", "#all", 'dialog[open] input[role="combobox"][aria-label="Search or do anything"]', (p) => p.click('button[aria-label="Search or do anything"]')),
  { ...search("The text of a filter bar", "Table.tsx", "#knowledge", 'input[aria-label="Search facts"]'), keys: true },
  search("Filter the lines of a run", "WorkDetail.tsx", "#run/s/many/open", 'input[aria-label^="Filter "]', async (p) => { await p.click('button:has-text("Other notes")'); await p.click('button:has-text("Files changed outside")'); }),
  { again: true, name: "A goal assignment to find", file: "Goals.tsx", at: "#goal/assignments", reach: (p) => serve(p, { "/v1/programs/assignments": { enabled: true, offers: [] } }), box: 'role=textbox[name="Queue item ID"i]', typed: ITEM, press: 'button:text-is("Find assignment")', goes: `#goal/assignments?item=${ITEM}` },
  { again: true, name: "How far back incidents are read", file: "SystemMap.tsx", at: "#knowledge", reach: then((p) => serve(p, INCIDENTS), (p) => p.click('button:has-text("System map")'), (p) => p.click('button:has-text("Incidents in the ticketing system")')), box: 'role=textbox[name="Recent days"i]', typed: "30", press: 'form:has-text("Recent days") button:text-is("Read")', shows: "INC-7" },
  { again: true, name: "The budget owner of a team", file: "Settings.tsx", at: "#org/members", reach: policy("", true), box: 'role=textbox[name="Budget owner"i]', typed: NAME, press: 'button:text-is("Review application")', shows: `assign ${NAME} as budget owner` },
  { again: true, name: "The dollars of a team preview", file: "Settings.tsx", at: "#org/members", reach: policy("usd"), box: 'role=spinbutton[name="Monthly USD"i]', typed: "1250.5", press: 'button:text-is("Preview")', shows: "Proposed monthly cap $1,250.50 and retention 400 days." },
  { again: true, name: "The retention days of a team preview", file: "Settings.tsx", at: "#org/members", reach: policy("days"), box: 'role=spinbutton[name="Retention days"i]', typed: "400", press: 'button:text-is("Preview")', shows: "Proposed monthly cap $1,250.50 and retention 400 days." },
  { again: true, name: "The team's name, typed to apply its policy", file: "Controls.tsx", at: "#org/members", reach: then(policy("", true), (p) => p.fill('role=textbox[name="Budget owner"i]', "Ana"), (p) => p.click('button:text-is("Review application")')), box: 'dialog >> role=textbox[name="Type web to confirm"i]', typed: "web", keys: true, press: 'dialog button:text-is("Apply budget and retention")', sends: { path: "/v1/teams/pools", pick: (b) => [b.team, b.owner, b.usd, b.days, b.apply_retention, b.preview_sha256], want: ["web", "Ana", 1250.5, 400, true, "a".repeat(64)] } },
  { again: true, name: "The terms of a learned fact", file: "Knowledge.tsx", at: "#knowledge", reach: then((p) => serve(p, { "/v1/knowledge/facts": { total: 1, next_cursor: null, measured: null, facts: [fact("1", "current", "Refunds over 200 need a manager", { owner: "", review_by: "", expires: "", can: { terms: true } })] } }), (p) => p.click('table[aria-label="What is known"] button:text-is("Edit")')), box: 'table[aria-label="What is known"] >> role=textbox[name="Owner"s]', typed: NAME, press: 'table[aria-label="What is known"] button:text-is("Save")', sends: { path: "/v1/knowledge/facts/1/terms", pick: (b) => b.owner, want: NAME } },
];
/** Fields that are the same words in another state of the page, so the fields above stand for them: a goal's new limit is read as the start box reads its cost. */
export const SAME: Readonly<Record<string, number>> = { "Goals.tsx": 1 };

/** Text boxes of the source that nobody types into, with the reason: the count of the 814 row leaves out this many of a file. */
export const NOT_TYPED: readonly { file: string; n: number; why: string }[] = [
  { file: "ApplicationOverview.tsx", n: 1, why: "read only: the ticket preview to copy" },
  { file: "Goals.tsx", n: 1, why: "a file chooser: a report is picked from disk, no words are typed (control-goals.ts picks one)" },
  { file: "Admin.tsx", n: 1, why: "read only: a link or a command to copy" },
  { file: "Org.tsx", n: 1, why: "read only: the invite link to copy" },
  { file: "Controls.tsx", n: 2, why: "the two parts every other field is drawn with (TextField and TextArea); each use is counted where it is" },
  { file: "Controls.tsx", n: 1, why: "the typed word of a confirm dialog: only the parts page of development draws it, no page of the Hub" },
];
export interface HubStandIn { url: string; sent: { path: string; body: any }[]; stop: () => void }
/** API misses are explicit 404s. Only files that Vite actually built are static responses. */
export async function hubAsset(dist: string, path: string): Promise<Response> {
  if (!path.startsWith("/") || path.split("/").includes("..") || /^\/(?:v1|auth|open)\//.test(path)) return Response.json({ error: "not found" }, { status: 404 });
  const file = Bun.file(`${dist}${path === "/" ? "/index.html" : path}`);
  return await file.exists() ? new Response(file) : new Response("Not found", { status: 404 });
}
/** more: the answers that depend on the query (Montrics), asked first. A Hub that answers with these pages' data, keeps what it was sent, and gives 404 for the rest, as an older server would. */
export function serveHub(dist: string, row: (o: Record<string, unknown>) => Record<string, unknown>, more: (u: URL) => Response | null = () => null): HubStandIn {
  const answers = pageAnswers(row);
  const sent: HubStandIn["sent"] = [];
  const json = (x: unknown, status = 200): Response => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(q) {
    const u = new URL(q.url);
    const path = decodeURIComponent(u.pathname);
    if (path === "/v1/stream" || path.endsWith("/stream")) return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(": open\n\n")) }), { headers: { "content-type": "text/event-stream" } });
    if (path === "/v1/verify-pr/checks") {
      sent.push({ path, body: Object.fromEntries(u.searchParams) });
      return json({ repo: u.searchParams.get("repo"), read_at: ago(0), truncated: false, prs: [] });
    }
    if (q.method !== "GET") {
      sent.push({ path, body: await q.json().catch(() => null) });
      return json({ ok: true, state: "queued", queued: true, item_id: "q-1", orgs: (answers["/v1/orgs"] as { orgs: unknown[] }).orgs, endpoints: [], retention: (answers["/v1/org/retention"] as { retention: unknown }).retention });
    }
    const said = more(u);
    if (said) return said;
    if (path === "/v1/work" && u.searchParams.get("state")) {
      const checking = u.searchParams.get("repo") === "acme/checking";
      const homeMerged = u.searchParams.get("state") === "merged" && u.searchParams.get("limit") === "5";
      const base = answers[path] as { work: unknown[] };
      const latest = { ...ATTEMPT, source_id: "second-source", run_id: "same-title-retry", verdict: "FAILED" };
      const piece = PIECE({ attempts: 2, latest, runs: [latest, ATTEMPT], state: "merged" })["/v1/work/rounds"].work;
      const work = checking ? [{ ...piece, origin_repo: "acme/checking", title: "Checking work", state: "running" }] : homeMerged ? [piece] : base.work;
      return json({ ...base, work, facets: { repos: ["acme/shop", "acme/api"].map((value) => ({ value, n: 1 })), people: [] }, states: { all: work.length }, total: work.length, hidden: { count: 0 }, checking });
    }
    if (path in answers) return json(answers[path]);
    return hubAsset(dist, path);
  } });
  return { url: `http://127.0.0.1:${server.port}/`, sent, stop: () => void server.stop(true) };
}

/** Types into one field as a person would and says what is wrong, or nothing. p: an open page of the stand-in at the field's address. */
export async function tryField(p: any, f: Field, hub: HubStandIn): Promise<string | null> {
  await f.reach?.(p);
  const box = p.locator(f.box).first();
  await box.waitFor();
  if (f.sends?.path === "/v1/ship/rollback" || f.press?.includes("Take this change back")) {
    const words = await box.evaluate((field: HTMLElement) => field.closest("form")?.innerText ?? "");
    for (const phrase of ["build", "migrations", "later writes", "queued jobs", "actions already sent"])
      if (!words.includes(phrase)) return `the rollback confirmation omits ${phrase}`;
    if (words.includes("code and data")) return "the confirmation promises a complete recovery";
  }
  const kept = async (want: string): Promise<boolean> => (await box.inputValue()) === want;
  if (f.refuses) {
    await box.fill(LINE);
    if (!(await p.locator(f.press!).first().isDisabled())) await p.locator(f.press!).first().click();
    await p.locator(`text=${f.refuses}`).first().waitFor();
    if (!(await kept(LINE))) return "what was typed was taken away with the refusal";
  }
  hub.sent.length = 0;
  if (f.keys) { await box.fill(""); await box.pressSequentially(f.typed); }
  else await box.fill(f.typed);
  if (!(await kept(f.typed))) return `the box holds other words: ${(await box.inputValue()).slice(0, 80)}`;
  if (!f.press) {
    await p.waitForTimeout(400);
    return (await kept(f.typed)) && (await p.locator(".err, .msg.bad").count()) === 0 ? null : "the words did not stay, or an error is shown";
  }
  await p.locator(f.press).first().click();
  if (f.review) {
    const words = (await p.locator("dialog[open]").allInnerTexts()).join(" ");
    if (hub.sent.some((entry) => entry.path === (f.sends?.path ?? f.blocks))) return "review sent an operation before consent";
    for (const part of f.review) if (!words.includes(part)) return `the review omits ${part}`;
  }
  if (f.then) await p.locator(f.then).first().click();
  if (f.shows) return p.getByText(f.shows).first().waitFor().then(() =>
    f.blocks && hub.sent.some((entry) => entry.path === f.blocks) ? "a stale review dispatched an operation" : null,
  async () => `the page does not show ${f.shows}; it says: ${(await p.locator("dialog").allInnerTexts()).join(" | ").slice(0, 300)}`);
  if (f.goes) return p.waitForFunction((h: string) => location.hash === h, f.goes).then(() => null, async () => `it opened ${await p.evaluate(() => location.hash)}`);
  const until = Date.now() + 5000;
  let got = hub.sent.filter((x) => x.path === f.sends!.path).at(-1);
  while (!got && Date.now() < until) {
    await p.waitForTimeout(50);
    got = hub.sent.filter((x) => x.path === f.sends!.path).at(-1);
  }
  if (!got) return `nothing was sent to ${f.sends!.path}; the page says: ${(await p.locator("dialog[open], .lk-note").allInnerTexts()).join(" | ").replace(/\s+/g, " ").slice(0, 700)}`;
  const [is, want] = [JSON.stringify(f.sends!.pick(got.body)), JSON.stringify(f.sends!.want)];
  return is === want ? null : `it sent ${is?.slice(0, 200)}, not ${want.slice(0, 200)}`;
}

/** The door of a Hub, for the browser legs of the sign-in page: the page itself, the public routes (door, ask, invite) and a small /v1 that answers only with the token "good" or "lkb_new" (otherwise 401;
 *  with `down` set, 503). The first read of an ask says waiting, the next allowed with the token "good", given once. asks: what GET /v1/open/asks holds. sent: every POST, as the stand-in above keeps it. */
export const DOOR_OF = (o: Record<string, unknown> = {}) => ({ here: true, ways: ["screen", "tab"], setup: false, shared: false, company: [], discover: false, hub: null, ...o });
export interface DoorStandIn extends HubStandIn { down: boolean; asks: unknown[]; reads: number }
export function serveDoor(dist: string, door: Record<string, unknown> = DOOR_OF(), invite: Record<string, unknown> | null = null): DoorStandIn {
  const sent: HubStandIn["sent"] = [];
  const json = (x: unknown, status = 200): Response => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  const me = { name: "Local owner", kind: "owner", role: "owner", org: null, density: "comfortable", theme: "system" };
  const state = { down: false, asks: [] as unknown[], reads: 0 };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(q) {
    const path = decodeURIComponent(new URL(q.url).pathname);
    if (path === "/auth/door") return state.down ? json({}, 503) : json(door);
    if (path === "/health") return state.down ? json({}, 503) : json({ service: "loki-control" });
    if (path === "/open/ask" && q.method === "POST") { sent.push({ path, body: await q.json().catch(() => null) }); return json({ id: "a1", code: "K7Q-2MX", secret: "s1", expires_at: ago(-0.1), ways: door.ways }); }
    if (path === "/open/ask/a1") { state.reads++; return json(state.reads < 2 ? { state: "waiting" } : state.reads === 2 ? { state: "allowed", token: "good" } : { state: "allowed" }); }
    if (path.startsWith("/auth/invite/")) return invite ? json(invite) : json({}, 404);
    if (path.startsWith("/v1/")) {
      if (state.down) return json({ error: "restarting" }, 503);
      const bearer = q.headers.get("authorization");
      if (path === "/v1/sessions" && q.method === "POST") { sent.push({ path, body: { bearer } }); return bearer === "Bearer old" ? json({ token: "lkb_new" }) : json({ error: "no" }, 401); }
      if (bearer !== "Bearer good" && bearer !== "Bearer lkb_new") return json({ error: "no" }, 401);
      if (q.method !== "GET") { sent.push({ path, body: await q.json().catch(() => null) }); state.asks = state.asks.filter((a) => path !== `/v1/open/asks/${(a as { id: string }).id}`); return json({ ok: true }); } // an answered ask is gone, as on the real server
      if (path === "/v1/stream") return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(": open\n\n")) }), { headers: { "content-type": "text/event-stream" } });
      if (path === "/v1/runs") return json({ runs: [], total: 0, next_cursor: null });
      if (path === "/v1/workspace") return json({ repos: [] });
      if (path === "/v1/me") return json(me);
      if (path === "/v1/open/asks") return json({ asks: state.asks });
      return json({ error: "not found" }, 404);
    }
    return hubAsset(dist, path);
  } });
  return Object.assign(state, { url: `http://127.0.0.1:${server.port}/`, sent, stop: () => void server.stop(true) });
}
