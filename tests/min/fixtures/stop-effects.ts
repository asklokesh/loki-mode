import "./home-guard.ts";
// Driver for what a stop of a goal would leave (packages/control-plane/ui: components/StopEffects.tsx, client/goals.ts getIfStopped, and StepIn in components/Goals.tsx).
// New file: no fixture draws the answer of GET /v1/programs/:id/if-stopped on screen. Fixed answers and a stubbed fetch; no server, no network.
// There is no DOM here: StopEffects is run with React's own hook slot filled by two hooks of this file, and the dialog of StepIn is read as source text only.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Usage: HOME=<throwaway> bun stop-effects.ts <repo root>
import { readFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const React = await import(join(ui, "node_modules/react/index.js"));
const { createElement } = React;
const se = await import(join(ui, "src/components/StopEffects.tsx"));
const { getIfStopped } = await import(join(ui, "src/client/goals.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const plain = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, " ").replace(/ ([.,:])/g, "$1").trim();
const html = (a: unknown): string => renderToStaticMarkup(createElement(se.StopEffectsView as never, { a } as never));
const draw = (a: unknown): string => plain(html(a));

const money = (o: Record<string, unknown> = {}) => ({ cap_usd: 5, spent_usd: 1.5, not_spent_usd: 3.5, held_on_hub_usd: 2, released_by_stop_usd: null, say: "MONEY-SAY.", ...o });
const answer = (o: Record<string, unknown> = {}) => ({
  program_id: "g1", complete: false, finished: false, stopped: false, say: "GOAL-SAY.", what_stop_does: ["DOES-ONE."],
  effects: [{ part: "a", title: "Part A", repo: "acme/api", state: "started", run_id: "r1", branch: "loki/a", say: "PART-SAY" }],
  effects_outside: { state: "unknown", say: "outside" },
  pull_requests: [{ repo: "acme/api", url: "https://github.com/acme/api/pull/7", draft: true }],
  queued: [{ item: "q-1", repo: "acme/api", state: "leased" }],
  dependants: { parts: [{ part: "b", title: "Part B", waits_on: ["a"] }], lines_open: [],
    repositories: [{ of: "acme/api", state: "known", list: [{ repo: "acme/web", via: "VIA", possible: false }], say: "USERS-SAY." }], other_goals: { state: "unknown", say: "x" } },
  money: money(), reversal: "not given", owner: "not given", ...o,
});
const empty = (o: Record<string, unknown> = {}) => answer({ effects: [], pull_requests: [], queued: [], dependants: { parts: [], lines_open: [], repositories: [], other_goals: { state: "unknown", say: "x" } }, ...o });

const reply = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** Run f with fetch answering the if-stopped read by `read`; whoami says owner, so the request is made. */
async function stubbed(read: () => Response | Promise<Response>, f: (asked: string[]) => Promise<void>): Promise<void> {
  const was = globalThis.fetch, asked: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/if-stopped")) { asked.push(url); return read(); }
    return reply(200, {});
  }) as typeof fetch;
  try { await f(asked); } finally { globalThis.fetch = was; }
}

/** StopEffects without a DOM: one state cell and one effect, as it uses them. render returns what it hands the view. */
function mount() {
  const R = React as unknown as Record<string, { H: unknown }>;
  const internals = R["__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"]!;
  let held: { v: unknown } | undefined, deps: unknown[] | undefined, end: (() => void) | undefined;
  return (props: Record<string, unknown>): unknown => {
    let run: (() => void | (() => void)) | undefined;
    const was = internals.H;
    internals.H = {
      useState: (init: unknown) => { const cell = (held ??= { v: init }); return [cell.v, (x: unknown) => { cell.v = x; }]; },
      useEffect: (f: () => void | (() => void), d: unknown[]) => { if (!deps || d.some((x, i) => x !== deps![i])) { deps = d; run = f; } },
    };
    let el: { props: { a: unknown } };
    try { el = (se.StopEffects as (p: unknown) => typeof el)(props); } finally { internals.H = was; }
    if (run) { end?.(); end = run() || undefined; }
    return el.props.a;
  };
}
const settle = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); };

// Plants: drop the reject handler of the read (R1); drop the effects === null branch (N1); drop the finished branch (F1); drop the stopped line (S1); draw null money with usd (M1);
// drop one empty-list line, or read a null queue as empty (E1); link p.url without safeHttpsHref (L1); call onSay or keep the old answer for another goal (W1); disable Stop on the read (D1).
for (const [status, code] of [[403, "loopback_only"], [404, "goal_not_found"]] as const) {
  await leg(`R1: a ${status} on the read is said as unread, and no sentence is handed to the dialog`, () => stubbed(() => reply(status, { error: "refused", code }), async (asked) => {
    const failed = await getIfStopped(`g-${status}`, "acme/api").then(() => null, (e: { status?: number }) => e);
    ok(failed?.status === status, `the read did not fail with ${status}: ${JSON.stringify(failed)}`);
    ok(asked[0]?.endsWith(`/v1/programs/g-${status}/if-stopped?repo=acme%2Fapi`), "asked: " + asked[0]);
    const render = mount(), said: string[] = [], props = { programId: `g-${status}-part`, onSay: (s: string) => said.push(s) };
    ok(render(props) === undefined, "it is not reading at first");
    let a: unknown;
    await settle(() => (a = render(props)) !== undefined);
    ok(a === null && said.length === 0, `after the refusal: ${JSON.stringify(a)}, said ${said.join()}`);
    ok(draw(a).includes("What a stop would leave could not be read here."), draw(a));
  }));
}
await leg("N1: a goal with no readable plan shows the sentence and says the rest is unknown, not empty", () => {
  const t = draw({ program_id: "g", complete: false, effects: null, say: "NO-PLAN." });
  ok(t.includes("NO-PLAN.") && t.includes("unknown") && !/No pull request|Nothing is queued|No part has work|Money/.test(t), t);
});
await leg("F1: a finished goal shows only the sentence", () => {
  const t = draw(answer({ finished: true, say: "FINISHED-SAY." }));
  ok(t === "FINISHED-SAY.", t);
});
await leg("S1: a goal already stopped says so, and one at work does not", () => {
  ok(draw(answer({ stopped: true })).includes("This goal is already stopped."), draw(answer({ stopped: true })));
  ok(!draw(answer()).includes("already stopped"), draw(answer()));
});
await leg("A1: the answer is drawn whole and in order", () => {
  const t = draw(answer());
  const order = ["GOAL-SAY.", "DOES-ONE.", "Part A", "acme/api", "PART-SAY", "loki/a", "Part B", "waits on Part A", "Pull requests", "q-1", "leased", "USERS-SAY.", "acme/web", "VIA", "Spent: $1.50", "Still reserved: $2.00", "MONEY-SAY."];
  let at = 0;
  for (const w of order) { const i = t.indexOf(w, at); ok(i >= 0, `"${w}" is missing or out of order: ${t}`); at = i + w.length; }
});
await leg("M1: money that is null reads not known, never a figure", () => {
  const t = draw(answer({ money: money({ spent_usd: null, held_on_hub_usd: null }) }));
  ok(t.includes("Spent: not known. Still reserved: not known.") && !t.includes("$"), t);
  const zero = draw(answer({ money: money({ spent_usd: 0, held_on_hub_usd: 0 }) }));
  ok(zero.includes("Spent: $0.00. Still reserved: $0.00."), zero);
});
await leg("E1: each empty list says so in one line, and a queue that could not be read is unknown", () => {
  const t = draw(empty());
  for (const w of ["No part has work under way.", "No planned part is left to start.", "No pull request is recorded.", "Nothing is queued or leased.", "No repository with work under way is listed, so no consumers are shown."]) ok(t.includes(w), `"${w}" is missing: ${t}`);
  const n = draw(empty({ queued: null }));
  ok(n.includes("Queued and leased work: unknown.") && !n.includes("Nothing is queued or leased."), n);
});
await leg("L1: only an https address without a sign-in in it is a link, and drafts are named", () => {
  const pr = (url: string, draft: boolean | null) => answer({ pull_requests: [{ repo: "acme/api", url, draft }] });
  for (const url of ["http://github.com/acme/api/pull/1", "javascript:alert(1)", "https://user:pw@github.com/acme/api/pull/1", "acme/api#1"]) {
    const h = html(pr(url, false));
    ok(!h.includes("<a ") && plain(h).includes(url), `${url} was made a link or lost: ${h}`);
  }
  ok(/<a href="https:\/\/github\.com\/acme\/api\/pull\/7"/.test(html(pr("https://github.com/acme/api/pull/7", false))), "no link for an https address");
  ok(draw(pr("https://github.com/acme/api/pull/7", true)).includes("(draft)") && !draw(pr("https://github.com/acme/api/pull/7", false)).includes("draft"), "drafts named");
  ok(draw(pr("https://github.com/acme/api/pull/7", null)).includes("(draft or not is unknown)"), "an unknown draft state");
});
await leg("W1: a read slower than the click shows reading until it answers, and never another goal's answer", async () => {
  let release: (r: Response) => void = () => undefined;
  await stubbed(() => new Promise<Response>((r) => { release = r; }), async (asked) => {
    const render = mount(), said: string[] = [], onSay = (s: string) => said.push(s), first = { programId: "g-slow", onSay };
    ok(render(first) === undefined && draw(undefined).includes("Reading what a stop would leave"), "reading at first");
    await settle(() => asked.length > 0);
    ok(render(first) === undefined && said.length === 0, "something was said before the answer");
    release(reply(200, answer({ say: "LATE-SAY." })));
    let a: { say?: string } | undefined;
    await settle(() => (a = render(first) as typeof a) !== undefined);
    ok(a?.say === "LATE-SAY." && said.join() === "LATE-SAY.", `answer ${a?.say}, said ${said.join()}`);
    ok(render({ programId: "g-other", onSay }) === undefined, "the answer of one goal is shown for another");
    await settle(() => asked.length > 1); // its own read is asked while fetch is still the stub
  });
});
await leg("D1 (source text): the read starts with the dialog, its sentence replaces the old one once read, and Stop never waits for it", () => {
  const src = readFileSync(join(ui, "src/components/Goals.tsx"), "utf8");
  const from = src.indexOf("function StepIn("), step = src.slice(from, src.indexOf("\n}\n", from));
  ok(from >= 0 && /\{asking \? <StopEffects [^\n]*onSay=/.test(step), "the part is not drawn with the dialog");
  const dialog = step.split("\n").find((l) => l.includes('<ConfirmDialog title="Stop this goal?"')) ?? "";
  ok(dialog.includes('leaves.say : "No new part starts. A part that is running finishes its own work first."'), "the old sentence is not kept until the read: " + dialog);
  ok(dialog.includes("busy={busy}") && !/disabled=|busy=\{[^}]*leaves/.test(dialog), "Stop waits for the read: " + dialog);
});

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
