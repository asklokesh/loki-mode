import "./home-guard.ts";
// The goal page's record of challenged readings and runbook proposals (ui/src/components/GoalChallenges.tsx). Rendered to static markup:
// no server, no network. New file: no fixture owns this record. argv[2] is the repository root; exit 0 when every check holds.
import { join } from "node:path";

const ui = join(process.argv[2]!, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { ChallengeRecord } = await import(join(ui, "src/components/GoalChallenges.tsx"));
const { refusalOf } = await import(join(ui, "src/lib/challenges.ts"));
const { HttpError } = await import(join(ui, "src/api.ts"));

const ok = (v: unknown, what: string): void => { if (!v) { console.error(`FAIL ${what}`); process.exit(1); } };
const act = { challenge: () => {}, resolve: () => {}, decide: () => {} };
const reading = { record: "r-1", sha256: "a".repeat(64), which: "miss" };
const challenge = (o: Record<string, unknown> = {}) => ({ id: 1, record: "r-1", sha256: "a".repeat(64), reason: "holiday sample", by: "ana", at: "2026-12-30T00:00:00Z", resolver: "bo",
  state: "open", resolved_by: null, resolved_at: null, resolution_reason: null, reading_shown: true, ...o });
const proposal = (o: Record<string, unknown> = {}) => ({ miss: "m-1", metric: "error_rate", direction: "decrease", target: 1, value: null, change: "Runbook entry: x", proposed_at: "2026-12-30T00:00:00Z",
  state: "proposed", decided_by: null, decided_at: null, note: null, ...o });
const body = (o: Record<string, unknown> = {}) => ({ outcome_read: "read", readings: [reading], disputed: false, challenges: [], proposals: [], ...o });
const draw = (data: unknown, o: Record<string, unknown> = {}): string => renderToStaticMarkup(createElement(ChallengeRecord, { data, say: null, denied: false, busy: false, act, ...o }));

ok(draw(body({ readings: [] })) === "", "no readings and no record: nothing is drawn");
const fresh = draw(body());
ok(fresh.includes("The window that missed") && fresh.includes("Challenge this result") && fresh.includes("Who resolves it"), `a reading has its form: ${fresh}`);
const open = draw(body({ disputed: true, challenges: [challenge()] }));
ok(open.includes("Disputed by ana: holiday sample. bo resolves it.") && !open.includes("Challenge this result") &&
  [">Upheld<", ">Rejected<", ">Withdrawn<"].every((w) => open.includes(w)), `an open challenge: ${open}`);
for (const [state, word] of [["upheld", "Upheld"], ["rejected", "Rejected"], ["withdrawn", "Withdrawn"]]) {
  const html = draw(body({ challenges: [challenge({ state, resolved_by: "bo", resolved_at: "2026-12-31T00:00:00Z", resolution_reason: "checked", reading_shown: false })] }));
  ok(html.includes(`${word} by bo`) && html.includes("checked.") && html.includes("<time") && html.includes("no longer the one shown") && html.includes("Challenge this result") && !html.includes(">Upheld</button>"), `${state}: ${html}`);
}
const unknown = draw(body({ readings: [], challenges: [challenge({ reading_shown: null })] }));
ok(unknown.includes("is not known") && !unknown.includes("no longer the one shown"), `reading_shown null: ${unknown}`);
const asked = draw(body({ proposals: [proposal()] }));
ok(asked.includes("value unknown") && asked.includes(">Accept<") && asked.includes(">Decline<") && !asked.includes("No file or system was changed"), `a proposal: ${asked}`);
// accepted, then a second decision is refused 409: the server's sentence, read again, and the read shows the first decision with no button
const no = refusalOf(new HttpError(409, "shown", "already_decided", undefined, { error: "That proposal is already decided." }));
ok(no.say === "That proposal is already decided." && no.reread && !no.denied, `409: ${JSON.stringify(no)}`);
const taken = draw(body({ proposals: [proposal({ state: "accepted", decided_by: "ana", decided_at: "2026-12-31T00:00:00Z", value: 2 })] }), { say: no.say });
ok(taken.includes(no.say) && taken.includes("Accepted by ana") && taken.includes("Recorded. No file or system was changed.") && !taken.includes(">Accept<") && !taken.includes(">Decline<"), `accepted then 409: ${taken}`);
const away = draw(body({ outcome_read: "not available", readings: [], challenges: [challenge({ reading_shown: null })], proposals: [proposal()] }));
ok(away.includes("The outcome reading is not available.") && away.includes("Disputed by ana") && !away.includes("<form") && !away.includes("<button"), `not available: ${away}`);
const bare = body({ outcome_read: "not available", readings: [] });
ok(draw(bare, { noOutcome: true }) === "" && draw(bare).includes("The outcome reading is not available."), "no agreement draws nothing; an unreadable one still says so");
const refused = refusalOf(new HttpError(403, "Only the owner of this machine may open a goal here.", "owner_only"));
ok(refused.denied && !refused.reread, `403: ${JSON.stringify(refused)}`);
for (const data of [null, body({ challenges: [challenge()], proposals: [proposal()] })]) {
  const html = draw(data, { say: refused.say, denied: true });
  ok(html.includes(refused.say) && !html.includes("<form") && !html.includes("<button"), `403 has no form: ${html}`);
}
