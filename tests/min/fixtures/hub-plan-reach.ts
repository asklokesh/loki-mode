import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: who a plan reaches (GoalReach.tsx) and the answers plan review offers (PlanStep.tsx). In-process: static markup and
// direct presses, nothing bound, nothing spawned. Prints "PASS <leg>" or "FAIL <leg>: <why>" and exits 1 on a failure. The plan text comes from the
// writers themselves (edgeText, alternativesText), so a changed line shape fails here.
// New file: no driver holds the plan review's reach and answers.
// Usage: HOME=<scratch> bun hub-plan-reach.ts <repo root>
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui"), lk = join(ROOT, "loki-ts/src/plan");
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
(globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined };
const { GoalReachView, reachFailure } = await import(join(ui, "src/components/GoalReach.tsx"));
const { PlanView, PlanAnswers, planChoices } = await import(join(ui, "src/components/PlanStep.tsx"));
const { HttpError } = await import(join(ui, "src/api.ts"));
const { edgeText, edgeAnswer } = await import(join(lk, "edge_rules.ts"));
const { alternativesText } = await import(join(lk, "alternatives.ts"));

let failed = 0;
const leg = (name: string, f: () => void): void => {
  try { f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${String((e as Error).message).replace(/\s+/g, " ").slice(0, 600)}`); }
};
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const draw = (component: unknown, props: Record<string, unknown>): string => renderToStaticMarkup(createElement(component, props));
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const reach = (state: unknown): string => text(draw(GoalReachView, { state, onRetry: () => undefined }));

const unknown = { state: "unknown", teams: [], declared: [] };
const repo = (o: Record<string, unknown> = {}) => ({ repo: "acme/api", name: ".", owners: unknown, consumers: { state: "unknown", list: [], say: "The connected repositories could not be read, so other consumers are unknown." }, ...o });

leg("no readable plan shows the say line only", () => {
  const t = reach({ read: { program_id: "p", complete: false, repositories: null, say: "This goal's record has no plan that can be read." } });
  eq(t, "Who this reaches This goal's record has no plan that can be read.", "only the heading and the line");
});
leg("unknown owners and consumers stay unknown", () => {
  const t = reach({ read: { program_id: "p", complete: false, repositories: [repo()], say: "There may be others." } });
  ok(t.includes("Owner unknown") && t.includes("other consumers are unknown") && t.includes("There may be others."), t);
  ok(!/nobody|\b0\b/i.test(t), `an unknown list reads as none: ${t}`);
});
leg("owners and consumers are named", () => {
  const owners = { state: "known", teams: [{ id: "t1", name: "Payments" }], declared: [{ owner: "@lee", source: "CODEOWNERS" }] };
  const t = reach({ read: { program_id: "p", complete: false, say: "s", repositories: [repo({ owners, consumers: { state: "known", say: "Consumers outside them are unknown.", list: [{ repo: "acme/web", via: "GET /x", possible: true, owners: unknown }] } })] } });
  ok(t.includes("Owned by Payments, @lee") && t.includes("acme/web (possible): Owner unknown") && t.includes("Consumers outside them are unknown."), t);
});
leg("a 403 is one line, the server's sentence", () => {
  const state = reachFailure(new HttpError(403, "a goal is read by the Hub's owner"));
  eq(reach(state), "a goal is read by the Hub's owner", "quiet line");
});

const offered = [{ id: "A1", approach: "queue", cost_usd: null, risk: "low", preview: "none" }, { id: "A2", approach: "call", cost_usd: null, risk: "low", preview: "none" }];
const planned = [...edgeText({ edge_rulings: [{ class: "late_case", rule: "mark it: open" }] } as never), "", ...alternativesText({ alternatives: offered } as never)].join("\n");
const plan = (o: Record<string, unknown> = {}) => ({ program_id: "p", goal_sha256: "a".repeat(64), outcome_state: "absent", revision: "b".repeat(64), text: planned, lines: [{ id: "L1", text: "A line", state: "open" }], shown: { at: "2026-12-21T11:58:00Z", on: "terminal", waits: true, until: null }, waiting: true, how: ["go"], ...o });
const page = (o: Record<string, unknown>): string => draw(PlanView, { plan: plan(), err: null, loading: false, now: 0, busy: false, said: null, sent: [], onSend: () => undefined, onRetry: () => undefined, ...o });

leg("a failed read offers retry and Go still works", () => {
  const failure = reachFailure(new HttpError(500, "The record could not be read."));
  const html = page({ reach: createElement(GoalReachView, { state: failure, onRetry: () => undefined }) });
  ok(text(html).includes("Who this reaches could not be read. Try again"), text(html));
  const go = /<button[^>]*>(?:<[^>]+>)*Go</.exec(html)?.[0] ?? "";
  ok(go && !/ disabled|aria-disabled="true"/.test(go), `Go is held: ${go}`);
});
leg("no approaches, no choose button", () => {
  eq(planChoices("## Edge cases\n- late_case (x): open").approaches, [], "approaches");
  ok(!text(page({ plan: plan({ text: "## Product plan\nFor: people" }) })).includes("Choose A"), "a button with no approach");
});
leg("a ruled class has no input, an open one does", () => {
  eq(planChoices(planned), { approaches: ["A1", "A2"], open: ["duplicate_event", "partial_effect", "split_effect", "missing_confirmation"] }, "choices");
});

type Node = { type?: unknown; props?: Record<string, any> } | Node[] | string | null | false | undefined;
const all = (n: Node, out: Record<string, any>[] = []): Record<string, any>[] => {
  if (Array.isArray(n)) n.forEach((x) => all(x, out));
  else if (n && typeof n === "object" && n.props) { out.push(n.props); all(n.props.children as Node, out); }
  return out;
};
leg("the buttons send the exact words", () => {
  const sent: unknown[] = [];
  const found = all(PlanAnswers({ text: "## Edge cases\n- late_case (x): open\n## Approaches\n- A2: call", words: { late_case: "  close   it " }, onWords: () => undefined, disabled: false, onSend: (w: unknown) => { sent.push(w); } }));
  const press = (label: string): void => found.find((p) => p.onClick && [p.children].flat().join("") === label)!.onClick();
  press("Choose A2");
  found.find((p) => p.onSubmit)!.onSubmit({ preventDefault: () => undefined });
  press("Not applicable");
  eq(sent, [{ change: "pick A2" }, { change: "rule late_case: close it" }, { change: "not applicable late_case: close it" }], "sent words");
  eq((sent as { change: string }[]).slice(1).map((s) => edgeAnswer(s.change)), [true, true], "the server reads the edge case words");
});
process.exit(failed ? 1 : 0);
