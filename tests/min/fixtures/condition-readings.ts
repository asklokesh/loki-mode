import "./home-guard.ts";
// Each agreement condition gets its own reading for a change window. Prints ok/bad lines, exits 1 on any bad. Real record and ledger in a temp folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goalConditions } from "../../../loki-ts/src/ship/cli_outcome.ts";
import { conditionLines, conditionWindow } from "../../../loki-ts/src/ship/condition_readings.ts";
import { readShip } from "../../../loki-ts/src/ship/ledger.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "condition-readings-")));
process.env["HOME"] = join(work, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean, got?: unknown): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : `: ${JSON.stringify(got)}`}`); if (!ok) bad++; };

const boundary = { boundary_sha256: "b".repeat(64), move: "ship-1", target: "web", environment: "production", scope: "deployment" } as never;
const window = { record: "w1", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-01T01:00:00Z" };
const guard = (name: string, state: "within" | "breached" | "unknown", value: number | null, note = "") => ({ name, owner: "o", direction: "max" as const, limit: 1, source: "h", value, state, read_at: window.ended_at, note });
const guards = (state: "within" | "breached" | "unknown" = "unknown") => ({ record: "w1", started_at: window.started_at, ended_at: window.ended_at, earlier_breaches: [],
  guards: [guard("errors", "within", 0), guard("latency", "breached", 9), guard("refunds", state, state === "unknown" ? null : 1, state === "unknown" ? "the source could not be read" : "")] });
const c = (id: string, source?: string, observe_s?: number) => ({ id, text: `text ${id}`, ...(source ? { source } : {}), ...(observe_s ? { observe_s } : {}) });

try {
  const repo = join(work, "repo"), root = join(work, "record");
  mkdirSync(join(repo, ".loki", "milestones"), { recursive: true });
  mkdirSync(root, { recursive: true });
  const put = (program: string, body: string): void => writeFileSync(join(repo, ".loki", "milestones", `${program}.json`), body);
  const record = (conditions?: unknown[]): string => JSON.stringify({ goal: "g", waves: [], acceptance: [], ...(conditions ? { agreement: { conditions } } : {}) });

  put("none", record());
  const none = goalConditions(repo, "none", root, boundary, window, guards());
  check("no conditions: no text, no field, nothing kept", none.text === "" && Object.keys(none.view).length === 0 && none.clear && readShip(root).length === 0, none);
  put("torn", "{");
  const torn = goalConditions(repo, "torn", root, boundary, window, guards());
  check("an unreadable record says why", torn.text.startsWith("\nconditions not read: ") && torn.clear, torn);
  put("shape", JSON.stringify({ goal: "g", waves: [], acceptance: [], agreement: { conditions: {} } }));
  const shape = goalConditions(repo, "shape", root, boundary, window, guards());
  check("agreed conditions that are not a list are not clear", shape.text.startsWith("\nconditions not read: ") && !shape.clear, shape);

  const all = [c("C1"), c("C2", "errors"), c("C3", "latency"), c("C4", "refunds"), c("C5", "nothing"), c("C6", "errors", 7200)];
  const first = conditionWindow(root, boundary, window, all, guards());
  check("states and reasons", first.map((r) => r.state).join() === "unknown,met,missed,unknown,unknown,unknown"
    && first.map((r) => r.note).join("|") === "no data source named|||the source could not be read|no declared number is named nothing|window shorter than the observation period", first);
  check("one line each", conditionLines(first)[1] === "C2 met: text C2 (errors, 0)" && conditionLines(first)[0] === "C1 unknown: text C1 (no source, unknown)", conditionLines(first));
  const gone = conditionWindow(root, boundary, window, all, null);
  check("a kept met or missed reading stays, an unknown one is read again", gone[1]!.state === "met" && gone[2]!.state === "missed" && gone[3]!.state === "unknown" && gone[3]!.note === "no declared number is named refunds", gone);
  check("an unknown one becomes met when its number is readable", conditionWindow(root, boundary, window, all, guards("within"))[3]!.state === "met");
  const breached = { ...guards("within"), guards: [guard("errors", "breached", 3)] };
  check("a kept met is replaced by a later breach of the same window", conditionWindow(root, boundary, window, [all[1]!], breached)[0]!.state === "missed"
    && conditionWindow(root, boundary, window, [all[1]!], guards("within"))[0]!.state === "missed");
  const rows = readShip(root).length;
  conditionWindow(root, boundary, window, all, guards("within"));
  check("an unknown that says the same again adds no line", readShip(root).length === rows, readShip(root).length - rows);
  check("another wording under the same id is read again", conditionWindow(root, boundary, window, [{ ...all[2]!, text: "reworded" }], null)[0]!.state === "unknown");
  put("goal", record(all));
  const said = goalConditions(repo, "goal", root, boundary, window, guards("within"));
  check("a missed condition is not clear", !said.clear && said.view.conditions?.length === 6, said);
  const pending = goalConditions(repo, "goal", root, boundary, null, null);
  check("with no window every condition is unknown", pending.clear && pending.view.conditions?.every((r) => r.state === "unknown") === true, pending);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
