import "./home-guard.ts";
// "What this change reaches" on the work page (server runs.ts reachView, ui TaskReading.tsx).
// New file: the driver of the estate reach reading; no fixture owns it. Prints ok/bad lines, exits 1 on any bad. Writes nothing.
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const ui = join(root, "packages/control-plane/ui");
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };

const { reachView } = await import(join(root, "packages/control-plane/src/server/runs.ts"));
const { TaskReadingView } = await import(join(ui, "src/components/TaskReading.tsx"));
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));

const reachEvent = (data: Record<string, unknown>) => ({ type: "estate.reach", stage: null, data });
const full = (over: Record<string, unknown> = {}) => ({ systems: ["sql"], counts: { units: 1, dependents: 0, unread: 0 }, needs_yes: [], unread: [], removed: [], units: [], ...over });
const draw = (reach: unknown): string => renderToStaticMarkup(createElement(TaskReadingView, { lines: [], reach, busy: null, said: {} }));
const seen = (data: Record<string, unknown>): string => draw(reachView([reachEvent(data)]));

check("no event and no plan counts: null", reachView([]) === null && reachView([{ type: "stage.completed", stage: "plan", data: {} }]) === null);
check("no reach, no lines: nothing drawn", draw(undefined) === "");
check("systems [] draws nothing", seen(full({ systems: [] })) === "");

const stopped = seen(full({ systems: null, counts: { units: null, dependents: null, unread: null } }));
check("systems null says the readers stopped", stopped.includes("The readers stopped, so what this change reaches is unknown."));
check("a null count reads unknown, never 0", stopped.includes("Units: unknown. Dependents: unknown. Not read: unknown.") && !stopped.includes("Units: 0"));
check("no list of systems is unknown, not nothing", reachView([reachEvent(full({ systems: "sql" }))])?.systems === null);

const before = reachView([{ type: "stage.completed", stage: "plan", data: { estate: { systems: 2, touched: null, dependents: 3, unread: null } } }]);
const beforeHtml = draw(before);
check("plan counts only: before_build, a null count is unknown", JSON.stringify(before) === JSON.stringify({ before_build: { systems: 2, touched: null, dependents: 3, unread: null } })
  && beforeHtml.includes("Touched: unknown.") && beforeHtml.includes("read before the build"));

const unit = { system: "sql", id: "dbo.orders", kind: "table", file: "db/orders.sql", line: 3, change: "modified", dependents: [{ id: "dbo.report", via: "select", file: "db/report.sql", line: 9, certain: false }], more: 2 };
const malformed = reachView([reachEvent(full({ units: [unit, { id: 7 }, { ...unit, change: "moved" }], needs_yes: ["x"], removed: [4] }))]);
check("a row of another shape is counted, not shown", malformed?.units.length === 1 && malformed.left_out === 4 && draw(malformed).includes("4 rows not shown"));

const gone = { ...unit, id: "dbo.old", change: "deleted", dependents: [] };
const mapped = reachView([reachEvent(full({ units: [unit, gone, { ...unit, change: "added" }] }))]);
const mappedHtml = draw(mapped);
check("the producer's modified and deleted units are shown as changed and removed", mapped?.units.map((u: { change: string }) => u.change).join() === "changed,removed,added" && mapped.left_out === 0
  && mappedHtml.includes(", changed") && mappedHtml.includes(", removed") && mappedHtml.includes("dbo.old"));

const secret = `ghp_${"a1B2".repeat(9)}`;
const redacted = JSON.stringify(reachView([reachEvent(full({ units: [{ ...unit, id: secret }], needs_yes: [{ why: "access", what: secret, detail: secret }], unread: [{ kind: "file", file: "a", line: 1, why: secret }], removed: [secret] }))]));
check("a secret is redacted", !redacted.includes(secret));

const html = seen(full({ units: [unit], needs_yes: [{ why: "job", what: "nightly", detail: "" }], unread: [{ kind: "file", file: "x.cbl", line: 4, why: "too large" }] }));
check("the job row says no job is started", html.includes("A job definition changed. Loki starts, reorders or reruns no job"));
check("Needs a person's yes comes first and Not read is open", html.indexOf("Needs a person") < html.indexOf("dbo.orders") && html.includes("x.cbl:4"));

const away = seen(full({ counts: { units: 1, dependents: 0, unread: 0, elsewhere: 41 }, units: [unit], elsewhere: [{ kind: "sql", file: "db/big.sql", line: null, why: "too large" }] }));
check("files not read elsewhere are shown, with how many are left out", away.includes("Not read in unchanged files") && away.includes("db/big.sql") && away.includes("and 40 more"));
const removedOnly = seen(full({ systems: null, needs_yes: [{ why: "removed", what: "db/orders.sql", detail: "the tree before the change was not read" }], removed: ["db/orders.sql"] }));
check("unknown with a stated reason does not say the readers stopped", removedOnly.includes("What this change reaches is unknown.") && !removedOnly.includes("readers stopped"));

process.exit(bad ? 1 : 0);
