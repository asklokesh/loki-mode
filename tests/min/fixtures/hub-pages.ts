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
const ledgerLine = (id: string, text: string, state: string, o: Record<string, unknown> = {}) => ({ id, text, state, carried_by: [], ...o });
const goal = {
  program_id: GOAL, goal: "Let teams share one account, with invites by email and a page that lists every member.", state: "waiting", bucket: "needs", origin: "acme/shop", repo: "acme/shop", waiting_for: { reason: "an answer", resets_at: null }, change_id: `program-${GOAL}`, record: ".loki/milestones/x.json", wave: 2,
  questions: [{ part: "p2", run_id: "e10-g2", question: "Who may invite somebody: every member, or only the person who opened the account?", answer_with: "x" }],
  parts: [{ id: "p1", wave: 1, title: "Invites by email", state: "done", run_id: "e10-g1", receipt: null, note: null }, { id: "p2", wave: 2, title: "The page that lists every member", state: "held", run_id: "e10-g2", receipt: null, note: null }],
  acceptance: { proven: 1, total: 4, open: 2, dropped: [], lines: [] }, answers: 1, usd_so_far: 4.2, cost_measured: 2, cost_runs: 2, elapsed_s: 5400, opened_by: { host: "studio", pid: 1, this_host: true, alive: true }, next: "x", pull_request: null,
  ledger: { lines: [ledgerLine("L1", "A member can invite somebody by email", "shown", { shown_by: { order: "p1", statement: ".loki/runs/e10-g1/receipt.json" }, carried_by: ["p1"] }), ledgerLine("L2", "The page lists every member with their role", "open", { carried_by: ["p2"] }), ledgerLine("L3", "An invite can be taken back", "open", { proposed_drop: "the mail service cannot unsend" }), ledgerLine("L4", "The account can be handed over", "dropped", { dropped: { reason: "one owner is enough for now", agreed_by: "ana", at: ago(20) } })], shown: 1, open: 2, dropped: 1, asks: { total: 1, open: [{ id: "Q1", kind: "drop", text: "drop L3" }] }, days: 1.5 },
};
const need = (id: string, kind: string, title: string, why: string, o: Record<string, unknown> = {}) => ({ id, kind, title, repo: "acme/shop", why, at: ago(2), link: "#run/s/ask", run: { source_id: "s", run_id: "ask" }, question: null, items: [], pr_url: null, goal: null, ...o });
const question = { summary: "Should the total be rounded for each line, or once at the end?", choices: ["For each line", "Once at the end"], decidable: true, details: "Both ways are used in this project: src/cart.ts rounds each line, src/invoice.ts rounds once." };

const checksOf = (o: Record<string, unknown> = {}) => ({ health: { status: "healthy", url: "https://shop.example.com", note: "answered 200" }, scripts: [{ script: "checks/pay-by-card.sh", ok: true, note: "passed" }], errors: { state: "watched", note: "0 new errors in 300 seconds (2 allowed)", new_errors: 0, allowed: 2 }, ...o });
const shipLine = (id: string, kind: string, environment: string | null, at: number, data: Record<string, unknown>, o: Record<string, unknown> = {}) => ({ id, kind, at: ago(at), target: environment ? "web" : null, environment, commit: "4f1c2ab9d0e8", by: null, trusted: true, data, ...o });
const place = (environment: string, o: Record<string, unknown> = {}) => ({ target: "web", environment, commit: "4f1c2ab9d0e8", state: "live", healthy: true, url: "https://shop.example.com", at: ago(20), verified: true, rehearsal: false, database: null, ...o });
const scoreLine = (category: string, o: Record<string, unknown> = {}) => ({
  category, closed: 24, labels: { VERIFIED: { closed: 18, as_delivered: 15, edited: 2, closed_unmerged: 1, reverted: 1, failed_after_merge: 0, after_deploy: 0, stayed: 14, too_early: 2 }, NOT_PROVEN: { closed: 6, as_delivered: 2, edited: 3, closed_unmerged: 1, reverted: 0, failed_after_merge: 1, after_deploy: 0, stayed: 4, too_early: 0 } },
  stayed: { n: 18, of: 22 }, wrong_holds: { n: 2, of: 6 }, cost_per_stayed_usd: 1.84, unpriced: 0, asks_per_change: 0.3, minutes_to_answer: 41, revert: { loki: { reverted: 1, merged: 21, rate: 0.0476, upper: 0.238 }, human: { reverted: 3, merged: 40, rate: 0.075 }, not_shown_worse: false, say: "nothing is shown yet: only 40 changes by people in this time, 100 are needed" }, merge_without_review: false, ...o,
});
const slice = (name: string, step: string, o: Record<string, unknown> = {}) => ({ slice: name, step, tests: step === "planned" ? null : 48, held_out: step === "planned" ? null : 12, branch_pct: step === "planned" ? null : 81.4, runtime: step === "planned" ? null : "Python 2.7.18", built: null, proven: null, held: null, targets: [], ...o });
const fact = (id: string, state: string, title: string, o: Record<string, unknown> = {}) => ({ id, source: "acme/shop", kind: "rule", title, text: title, date: "2026-12-10T00:00:00Z", commit: "4f1c2ab9d0e8", url: null, path: "src/money/round.ts", state, ...o });
const record = (o: Record<string, unknown>) => ({ type: "action", id: "1", ts: ago(3), actor: "user:mia@acme", action: "run.answer", target: "s/ask", result: "200", detail: null, repo: "acme/shop", issue: null, started_by: null, session: null, trigger: null, login_kind: null, runner: null, provider: null, model: null, loki_version: null, pr_url: null, cost_usd: null, ...o });

const event = (seq: number, type: string, stage: string | null, data: Record<string, unknown>) => ({ v: 1, seq, ts: new Date(Date.parse("2026-12-20T10:00:00Z") + seq * 60_000).toISOString(), run: "x", type, stage, data });
const rounds = [event(0, "run.started", null, { provider: "claude", model: "small-model", adapter: "claude-code" }), event(1, "stage.started", "implement", {}), event(2, "session.started", "implement", { model: "small-model" }), event(3, "cost", "implement", { usd: 1.25, model: "small-model" }),
  event(4, "stage.completed", "implement", {}), event(5, "next.decided", "fix", { round: 0, next: "change_model", reason: "The same test failed twice", by: "model", fallback: false }), event(6, "route.escalated", "fix", { from: "small-model", to: "strong-model", reason: "The same test failed twice", by: "model" }),
  event(7, "stage.started", "fix", {}), event(8, "session.started", "fix", { model: "strong-model" }), event(9, "cost", "fix", { usd: 0.8 }), event(10, "fix.round", "fix", { round: 1, model: "strong-model", escalated: true, withheld: 1, groups: [{ signature: "vitest:tests/total.test.ts", count: 2, sample: "x" }] }),
  event(11, "stage.completed", "fix", {}), event(12, "run.completed", null, { verdict: "VERIFIED", not_proven: [] })];

/** The Connections section, fixed: one group of each kind that has rows, a default row, a stand-in row that passed, a row that was removed, a row that was never asked. */
export const CONNECTIONS = (() => {
  const base = { is_default: false, stand_in: false, can: ["Reads the issue and opens a pull request for it."], cannot: [], key_where: null, mark: "not run", mark_words: "not run", against: null, checked_at: null, last_answered_at: null, last_answer: null, last_note: null, off: false, actions: ["test", "remove"], remove_instead: null };
  const row = (kind: string, name: string, title: string, o: Record<string, unknown> = {}) => ({ ...base, id: `${kind}/${name}`, kind, name, title, ...o });
  return {
    read_at: "2026-12-22T09:00:00.000Z",
    groups: [["code-host", "Where the code lives"], ["deploy", "Where apps go"], ["database", "Databases"], ["secrets", "Where keys are kept"], ["notices", "Where you are told"], ["model", "Model endpoints"]].map(([kind, title]) => ({ kind, title })),
    rows: [
      row("code-host", "git", "Plain git", { is_default: true, actions: ["test"], remove_instead: "Plain git is what Loki falls back to, so it cannot be removed.", can: ["Pushes a branch to the remote."], cannot: [{ call: "openOrUpdatePr", why: "plain git has no pull requests." }], mark: "stand-in", mark_words: "passed on a stand-in", against: "a local folder standing in for the remote", checked_at: "2026-12-22T08:00:00.000Z", stand_in: true, last_answered_at: "2026-12-22T08:30:00.000Z", last_answer: "answered", last_note: "It answered." }),
      row("code-host", "github", "GitHub", { key_where: "the gh login on this machine" }),
      row("deploy", "kubernetes", "Kubernetes", { key_where: "a kubeconfig file", off: true, actions: ["test", "put_back"] }),
      row("database", "postgres", "Postgres", { key_where: "the secret store, under DATABASE_URL" }),
      row("secrets", "file", "A file of keys", { is_default: true, actions: ["test"] }),
      row("notices", "webhook", "A webhook", { key_where: "LOKI_WEBHOOK_URL in this Hub's settings" }),
      row("model", "endpoint", "A model endpoint", { last_answered_at: "2026-12-22T08:45:00.000Z", last_answer: "did not answer", last_note: "It did not answer." }),
    ],
  };
})();

/** One fixed answer for each route, by its path. row: a run row of control-ui.ts. */
export function pageAnswers(row: (o: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  const run = (id: string, o: Record<string, unknown> = {}) => row({ source_id: "s", run_id: id, origin_repo: "acme/shop", issue_ref: "acme/shop#4", title: "Round the invoice totals to two decimals", provider: "claude", model: "small-model", started_at: ago(5), ended_at: ago(4), verdict: "VERIFIED", status: "completed", cost_usd: 2.05, elapsed_s: 1260,
    stages: ["intake", "plan", "implement", "prove", "seal"].map((stage) => ({ stage, status: "completed", duration_s: 60, started_at: ago(5), completed_at: ago(4) })), stages_completed: ["intake", "plan", "implement", "prove", "seal"], receipt: null, not_proven: [], acceptance: [], ...o });
  const open = Array.from({ length: 40 }, (_, i) => `outside stated scope: src/part-${i + 1}/index.ts (the "db" folder)`);
  const tenants = [{ id: "main", name: "Ana's work", owner: true, people: 1, repos: [] }, { id: "acme", name: "Acme", owner: false, people: 3, repos: ["acme/shop", "acme/api"] }];
  const counts = { needs: 1, running: 1, delivered: 1, history: 0, all: 3 };
  const facet = (...v: string[]) => ({ values: v.map((value) => ({ value, n: 1 })), more: false });
  return {
    "/health": { version: "13.0.0", installed_version: "13.0.0", pid: 1 },
    "/v1/runs": { runs: [], total: 0, next_cursor: null },
    "/v1/changes": { changes: [], total: 0, next_cursor: null },
    "/v1/pr-state": { states: {}, checking: false },
    "/v1/work": { work: [], total: 0, runs: 0, next_cursor: null, goals: [goal], counts, results: { pieces: 0, ended: 0, verified: 0, unchecked: 0, spend_usd: 0, unpriced: 0, cost_per_verified_usd: null, cost_per_verified_n: 0 }, facets: { actors: facet(), models: facet(), runners: facet(), repos: facet("acme/shop", "acme/api") } },
    "/v1/whoami": { kind: "owner", actor: "ana" },
    "/v1/repos": { repos: ["shop", "api"], default_repo: "shop" },
    "/v1/workspace": { repos: [], folders: {}, recorded: Array.from({ length: 14 }, (_, i) => `acme/service-${String(i + 1).padStart(2, "0")}`) },
    "/v1/programs": { read_at: ago(0), skipped: [], programs: [goal] },
    [`/v1/programs/${GOAL}`]: { ...goal, read_at: ago(0) },
    "/v1/needs": { total: 4, next_cursor: null, can: { answer: true }, others: 0, items: [
      need("a", "question", "Round the invoice totals to two decimals", "It needs a decision from you.", { question }),
      need("b", "approval", "Add a search filter to the orders page", "Loki finished it and holds it for you.", { items: [{ id: "i1", plain: "The filter was not tried on a phone.", file: "src/orders/Filter.tsx" }], pr_url: "https://github.com/acme/shop/pull/12", link: "#run/s/many" }),
      need("c", "hold", "Move the settings page to the new layout", "Sign in to your AI provider again, then it goes on.", { run: null, link: `#goal/${GOAL}` }),
      need("d", "hold", "A deploy to production", "The error count rose after it. Take it back or accept it, in a terminal.", { run: null, link: "#deploys?repo=github.com%2Facme%2Fshop" })] },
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
    "/v1/ship/history": { can_decide: true, repos: [{ repo: "github.com/acme/shop", environments: [place("production"), place("staging", { state: "held", verified: false }), place("preview", { state: "unknown", healthy: false, url: null })], history: [
      shipLine("ship-20261218T100000Z-a1", "deploy", "production", 72, { end: "accepted", statement: "deploys/ship-1.json", checks: checksOf(), decision: { action: "accept", reason: "the app answers and every check that ran passed", by: "rule" } }, { commit: "9b8c7d6e5f4a" }),
      shipLine("ship-20261220T100000Z-b2", "deploy", "production", 24, { end: "rolled back", statement: "deploys/ship-2.json", checks: checksOf({ health: { status: "FAILED_HEALTH", url: null, note: "answered 500" }, scripts: [{ script: "checks/pay-by-card.sh", ok: false, note: "the pay button did nothing" }] }), decision: { action: "roll_back", reason: "the app answered 500 after the deploy", by: "model" }, rolled_back: { ok: true, to: "9b8c7d6e5f4a", data: { note: "the deploy changed no data" } } }),
      shipLine("ship-20261220T120000Z-c3", "yes", "production", 21, {}, { by: "ana" }), shipLine("ship-20261221T090000Z-e5", "deploy", "staging", 6, { end: "held", checks: checksOf({ errors: { state: "watched", note: "7 new errors in 300 seconds (2 allowed)", new_errors: 7, allowed: 2 } }), decision: { action: "hold", reason: "the error count rose after it", by: "model" } }),
      shipLine("ship-20261221T100000Z-f6", "approval", null, 4, { class: "production-data", note: "one new column, nothing is removed" }, { by: "sam" })] }] },
    "/v1/ship/scorecard": { cards: [{ repo: "github.com/acme/shop", since: "2026-10-02T00:00:00Z", closed: 24, outcomes_read: { n: 24, of: 26 }, open: 3, stay_days: 14, lines: [scoreLine("all"), scoreLine("dependency-update", { closed: 9, merge_without_review: true }), scoreLine("bug-fix", { closed: 15, cost_per_stayed_usd: null, minutes_to_answer: null })] }] },
    "/v1/transforms": { unread: [{ repo: "crm", id: "mod-20261201T100000Z-abc124" }], moves: [{ id: "mod-20261220T100000Z-abc123", repo: "old-billing", to: "python3", branch: "loki/transform-mod-20261220T100000Z-abc123", old_commit: "4f1c2ab9d0e8", started_at: "2026-12-20T10:00:00Z", pr_url: "https://github.com/acme/billing/pull/4", slices: [
      slice("invoice_totals", "proven", { proven: { compared: 48, commit: "b" }, targets: [{ target: "staging", side: "new", at: "2026-12-20T10:00:00Z", by: "ana" }, { target: "production", side: "new", at: "2026-12-21T10:00:00Z", by: "ana" }] }), slice("tax_rates", "proven", { proven: { compared: 48, commit: "b" }, targets: [{ target: "staging", side: "old", at: "2026-12-21T10:00:00Z", by: "ana" }] }),
      slice("refunds", "held", { held: { at_step: "prove", reasons: ["2 recorded tests differ", "test 4: 10.00 became 10.0"] } }), slice("monthly_export", "captured"), slice("yearly_report", "planned")] }] },
    "/v1/repos/issues": { repo: "acme/shop", key: "github.com/acme/shop", prs_checked: true, truncated: false, can_start: true, cannot_start_why: null, checkouts: [], issues: [{ number: 4, title: "Round the invoice totals", url: "https://github.com/acme/shop/issues/4", labels: ["bug"], updated_at: ago(9), covered_by_pr: null, last_run: null }] },
    "/v1/connections": CONNECTIONS,
    "/v1/providers": { providers: [{ id: "claude", installed: true, version: "2.1.0", auth_present: false, tiers: {} }, { id: "opencode", installed: true, version: "1.0.0", auth_present: false, tiers: {} }], catalog_updated: null },
    "/v1/orgs": { orgs: tenants },
    "/v1/org/members": { org: "main", members: [{ user_id: "mia", role: "operator", email: "mia@example.com", name: "Mia Lindqvist" }, { user_id: "sam@example.com", role: "viewer", email: null, name: null }, { user_id: "ana", role: "owner", email: "ana@example.com", name: "Ana" }] },
    "/v1/org/tokens": { org: "main", tokens: [{ id: "t1", name: "nightly-report", org_id: "main", user_id: null, role: "viewer", scopes: ["runs:read"], created_at: ago(900), expires_at: null, revoked_at: null, last_used_at: ago(3) }] },
    "/v1/org/endpoints": { org: "main", endpoints: [{ host: "*.models.example.net", set_by: "ana", set_at: ago(200) }, { host: "api.example.com", set_by: "ana", set_at: ago(200) }] },
    "/v1/org/retention": { org: "main", retention: { runs: null, events: 90, audit: 400, facts: null } },
    "/v1/audit/records": { next_cursor: "x", facets: { people: ["ana", "mia", "user:mia@acme"], actions: ["endpoint.add", "run.answer", "run.end", "run.start"] }, records: [record({}),
      record({ type: "run", action: "run.start", id: "s/rounds", target: "s/rounds", result: null, actor: "mia", started_by: "cli", session: "attended", provider: "claude", model: "small-model", loki_version: "13.0.0" }), record({ action: "endpoint.add", target: "main", result: "ok", detail: "*.models.example.net, api.example.com", actor: "ana", repo: null })] },
  };
}

/** What control-ui.ts looks at in a browser: a name, the address, and what shows that it is drawn. */
export const PAGES: readonly [name: string, hash: string, ready: string][] = [
  ["needs-you", "#needs/answer", ".qchoices"], ["goal-ledger", `#goal/${GOAL}`, "text=Who is needed now"], ["rounds", "#run/s/rounds/rounds", "text=strong-model"], ["app-proof", "#run/s/rounds/proof", "text=A guest can pay"], ["knowledge", "#knowledge", "text=What is known"],
  ["deploys", "#deploys", "text=Production of web"], ["scorecard", "#deploys?tab=scorecard", "text=By kind of change"], ["moves", "#moves", "text=old-billing to python3"], ["org-people", "#org/members", "text=Add a person"],
  ["org-endpoints", "#org/endpoints", "text=Allow it"], ["org-retention", "#org/retention", "text=Logs of finished runs"], ["org-tenants", "#org/tenants", "text=Add an organisation"], ["org-tokens", "#org/tokens", "text=nightly-report"], ["org-audit", "#org/audit", "text=Save them to a file"],
  ["connections", "#settings/connections", "text=Where apps go"],
];

type Page = { click: (s: string) => Promise<void>; fill: (s: string, v: string) => Promise<void>; selectOption: (s: string, v: string) => Promise<unknown> };
/** One text field: its file and the page it is on, how to reach it, what is typed, and then one of three: `sends`, what the server must be sent; `goes`, the
 *  address the page must open; or neither, for a search box, which must keep the words and show no error. refuses: typed into a field that holds a name or an
 *  amount, words are answered with this sentence and stay in the box; sending is then tried with `typed`. */
export interface Field {
  name: string; file: string; at: string; box: string; typed: string; reach?: (p: Page) => Promise<void>; press?: string; sends?: { path: string; pick: (body: any) => unknown; want: unknown }; goes?: string; refuses?: string;
}
const search = (name: string, file: string, at: string, box: string, reach?: Field["reach"]): Field => ({ name, file, at, box, typed: LINE, ...(reach ? { reach } : {}) });
const newWork = async (p: Page): Promise<void> => p.click('button:has-text("New work")');
const opencode = async (p: Page): Promise<void> => {
  await newWork(p);
  await p.click('dialog summary:has-text("More options")');
  await p.selectOption('dialog label:has-text("Provider") select >> nth=0', "opencode");
};
const sent = WORDS.replace(/^-/, "*");
export const FIELDS: readonly Field[] = [
  { name: "New work, started", file: "NewWork.tsx", at: "#all", reach: newWork, box: "#nw-target", typed: WORDS, press: 'button:has-text("Start now")', sends: { path: "/v1/start", pick: (b) => b.target, want: sent } },
  { name: "New work, its contract first", file: "NewWork.tsx", at: "#all", reach: newWork, box: "#nw-target", typed: WORDS, press: 'button:has-text("Show me the contract first")', sends: { path: "/v1/contract", pick: (b) => b.input, want: sent } },
  { name: "New work, the cost it stops at", file: "NewWork.tsx", at: "#all", reach: async (p) => { await newWork(p); await p.fill("#nw-target", LINE); }, box: 'dialog label:has-text("Stop at this cost") input', typed: "$1,250.50", press: 'button:has-text("Start now")', sends: { path: "/v1/start", pick: (b) => b.budget, want: "1250.50" } },
  { name: "A model by its id", file: "RunChoices.tsx", at: "#all", reach: async (p) => { await opencode(p); await p.fill("#nw-target", LINE); }, box: 'dialog input[aria-label="Model for the build"]', typed: "openrouter/some-lab/model-4.5:beta", press: 'button:has-text("Start now")', sends: { path: "/v1/start", pick: (b) => b.roles.dev, want: "openrouter/some-lab/model-4.5:beta" } },
  { name: "The answer to a run's question", file: "QuestionCard.tsx", at: "#needs/answer", reach: (p) => p.click('button:has-text("Write your own answer")'), box: ".qcard textarea", typed: WORDS, press: 'button:has-text("Send the answer")', sends: { path: "/v1/runs/s/ask/answer", pick: (b) => b.answer, want: WORDS } },
  { name: "The answer to a goal's question", file: "Goals.tsx", at: `#goal/${GOAL}`, box: 'label:has-text("Your answer") textarea', typed: WORDS, press: 'button:has-text("Send the answer")', sends: { path: `/v1/programs/${GOAL}/answer`, pick: (b) => b.text, want: WORDS } },
  { name: "Tell a goal something", file: "Goals.tsx", at: `#goal/${GOAL}`, box: 'label:has-text("Tell it something") textarea', typed: WORDS, press: 'form:has-text("Tell it something") button[type=submit]', sends: { path: `/v1/programs/${GOAL}/steer`, pick: (b) => b.text, want: WORDS } },
  { name: "Tell a run something", file: "Steer.tsx", at: "#run/s/live", box: ".steer textarea", typed: WORDS, press: '.steer button:text-is("Send")', sends: { path: "/v1/runs/s/live/steer", pick: (b) => b.text, want: WORDS } },
  { name: "A repository to set the check up in", file: "VerifySetup.tsx", at: "#repo/shop", box: 'form:has(#gs-repo-msg) input', typed: "https://github.com/Acme/Web-App.git", refuses: "Give it as owner/name, or paste its GitHub address.", press: 'form:has(#gs-repo-msg) button', goes: "#repo/Acme%2FWeb-App" },
  { name: "A repository to read checks of", file: "Checks.tsx", at: "#checks?show=all", reach: (p) => p.click('summary:has-text("Add a repository")'), box: 'label:has-text("Repository on GitHub") input', typed: "https://github.com/Acme/Web-App.git", refuses: "Write it as owner/name, the way it reads in its GitHub address.", press: 'button:has-text("Add it to this page")', sends: { path: "/v1/verify-pr/checks", pick: (b) => b.repo, want: "Acme/Web-App" } },
  { name: "A cost cap for picked issues", file: "RepoIssues.tsx", at: "#repo/acme%2Fshop", reach: (p) => p.click('label[for="iss-4"]'), box: 'label:has-text("Cost cap per run") input', typed: "$5", press: 'button:has-text("Start 1")', sends: { path: "/v1/repos/start-issues", pick: (b) => b.per_run_usd, want: 5 } },
  { name: "A person to add", file: "Admin.tsx", at: "#org/members", box: 'label:has-text("Email or user name") input', typed: "sam.o-neil+hub@example.com", press: 'form:has-text("Add a person") button[type=submit]', sends: { path: "/v1/org/members/sam.o-neil+hub@example.com", pick: (b) => b, want: { role: "member", add: true } } },
  { name: "An endpoint to allow", file: "Admin.tsx", at: "#org/endpoints", box: 'label:has-text("Endpoint") input', typed: "https://EU.example.org/v1/messages", press: 'button:has-text("Allow it")', sends: { path: "/v1/org/endpoints", pick: (b) => b, want: { host: "EU.example.org", allowed: true } } },
  { name: "Days to keep a record", file: "Admin.tsx", at: "#org/retention", box: 'input[aria-label="Days to keep: Audit records"]', typed: " 730 ", refuses: "Write a whole number of days, such as 90, or leave it empty.", press: 'button:text-is("Save")', sends: { path: "/v1/org/retention", pick: (b) => b, want: { audit: 730 } } },
  { name: "The name of an organisation", file: "Admin.tsx", at: "#org/tenants", box: 'label:has-text("Name") input', typed: `Acme "EU" & Sons: it's the north (Oslo)...`, press: 'button:has-text("Add it")', sends: { path: "/v1/orgs", pick: (b) => b, want: { id: "acme-eu-sons-it-s-the-north-oslo", name: `Acme "EU" & Sons: it's the north (Oslo)...` } } },
  { name: "A repository of an organisation", file: "Admin.tsx", at: "#org/tenants", box: 'input[aria-label="Add a repository to Acme"]', typed: "https://github.com/Acme/Web-App", press: 'td form button', sends: { path: "/v1/orgs/acme/repos", pick: (b) => b.repo, want: "Acme/Web-App" } },
  search("Search people", "Admin.tsx", "#org/members", 'input[aria-label="Search people"]'),
  search("Search tokens", "Org.tsx", "#org/tokens", 'input[aria-label="Search tokens"]'),
  search("Search work", "WorkList.tsx", "#all", 'input[aria-label="Search work"]'),
  search("Search everything", "Palette.tsx", "#all", 'input[placeholder^="Type what you want to do"]', (p) => p.click('button:has-text("Search or do anything")')),
  search("Find a repository", "Shell.tsx", "#all", 'input[aria-label="Find a repository"]'),
  search("The text of a filter bar", "FilterBar.tsx", "#knowledge", 'input[aria-label="Search facts"]'),
  search("Filter the lines of a run", "WorkDetail.tsx", "#run/s/many/open", ".gfind", async (p) => { await p.click('summary:has-text("for your information")'); await p.click("details.grp > summary"); }),
];
/** Fields that are the same words in another state of the page, so the fields above stand for them: a goal's new limit is read as New work's cost is. */
export const SAME: Readonly<Record<string, number>> = { "Goals.tsx": 1 };

export interface HubStandIn { url: string; sent: { path: string; body: any }[]; stop: () => void }
/** A Hub that answers with these pages' data, keeps what it was sent, and gives 404 for the rest, as an older server would. */
export function serveHub(dist: string, row: (o: Record<string, unknown>) => Record<string, unknown>): HubStandIn {
  const answers = pageAnswers(row);
  const sent: HubStandIn["sent"] = [];
  const json = (x: unknown, status = 200): Response => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(q) {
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
    if (path in answers) return json(answers[path]);
    return path.startsWith("/v1/") ? json({ error: "not found" }, 404) : new Response(Bun.file(`${dist}${path === "/" ? "/index.html" : path}`));
  } });
  return { url: `http://127.0.0.1:${server.port}/`, sent, stop: () => void server.stop(true) };
}

/** Types into one field as a person would and says what is wrong, or nothing. p: an open page of the stand-in at the field's address. */
export async function tryField(p: any, f: Field, hub: HubStandIn): Promise<string | null> {
  await f.reach?.(p);
  const box = p.locator(f.box).first();
  await box.waitFor();
  const kept = async (want: string): Promise<boolean> => (await box.inputValue()) === want;
  if (f.refuses) {
    await box.fill(LINE);
    if (!(await p.locator(f.press!).first().isDisabled())) await p.locator(f.press!).first().click();
    await p.locator(`text=${f.refuses}`).first().waitFor();
    if (!(await kept(LINE))) return "what was typed was taken away with the refusal";
  }
  hub.sent.length = 0;
  await box.fill(f.typed);
  if (!(await kept(f.typed))) return `the box holds other words: ${(await box.inputValue()).slice(0, 80)}`;
  if (!f.press) {
    await p.waitForTimeout(400);
    return (await kept(f.typed)) && (await p.locator(".err, .msg.bad").count()) === 0 ? null : "the words did not stay, or an error is shown";
  }
  await p.locator(f.press).first().click();
  if (f.goes) return p.waitForFunction((h: string) => location.hash === h, f.goes).then(() => null, async () => `it opened ${await p.evaluate(() => location.hash)}`);
  const until = Date.now() + 5000;
  let got = hub.sent.filter((x) => x.path === f.sends!.path).at(-1);
  while (!got && Date.now() < until) {
    await p.waitForTimeout(50);
    got = hub.sent.filter((x) => x.path === f.sends!.path).at(-1);
  }
  if (!got) return `nothing was sent to ${f.sends!.path}; the page says: ${(await p.locator(".msg, .err").allInnerTexts()).join(" | ").slice(0, 200)}`;
  const [is, want] = [JSON.stringify(f.sends!.pick(got.body)), JSON.stringify(f.sends!.want)];
  return is === want ? null : `it sent ${is?.slice(0, 200)}, not ${want.slice(0, 200)}`;
}
