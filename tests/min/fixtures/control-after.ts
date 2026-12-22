// Driver for the Hub parts of the look-after train: LookAfter, UpdateOnMain, PriceQuote and RunCost, StandIns (packages/control-plane/ui/src/components). Each leg draws a
// view from a fixed answer and plants one fault in its own input, so a leg that cannot see it fails. Prints "PASS <leg>" or "FAIL <leg>: <why>". No server, no network.
// Usage: HOME=<throwaway> bun control-after.ts <repo root>
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const la = await import(join(ui, "src/components/LookAfter.tsx")), up = await import(join(ui, "src/components/UpdateOnMain.tsx"));
const rc = await import(join(ui, "src/components/RunCost.tsx")), si = await import(join(ui, "src/components/StandIns.tsx"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const noop = (): void => undefined;
const plain = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const draw = (c: unknown, p: Record<string, unknown>): string => plain(renderToStaticMarkup(createElement(c as never, p)));

const problem = (o: Record<string, unknown> = {}) => ({ id: "p1", title: "checkout fails", times: 3, first_at: "2026-12-20T10:00:00Z", last_at: "2026-12-21T10:00:00Z", state: "stopped", say: "Stopped: not seen again in 24 hours (4 errors before, 0 after).", work: { source_id: "s", run_id: "r1", pr_url: "https://github.com/acme/api/pull/9", label: "VERIFIED" }, live_at: "2026-12-21T12:00:00Z", before: 4, after: 0, checked_at: "2026-12-22T12:00:00Z", ...o });
const look = (o: Record<string, unknown> = {}) => ({ target: "web", on: true, waits: false, job: "loki/jobs/look-after-web.json", address: null, sender: "jobs/look-after-web-0a1b2c3d.key", say: "Alerts about web start a fix as a draft pull request.", mark: "stand-in", can: { switch: true }, problems: [problem()], ...o });
const props = (a: unknown, o: Record<string, unknown> = {}) => ({ a, error: null, onRetry: noop, onSwitch: noop, ...o });

// Plants (each turns its own leg red): a problem row loses its pull request link (L1); the mark of an unrun alert part reads as real (L2); the button is drawn though update.can is false (U1);
// a null cost per line is drawn as $0.00 (C1); the yes button is drawn when can_say_yes is false (S1).
await leg("L1: a problem shows its title in quotes, how often, the server's sentence, the work and its pull request, and Details; off is the same switch", () => {
  const t = draw(la.LookAfterView, props(look()));
  ok(t.includes('"checkout fails", came 3 times.') && t.includes("Stopped: not seen again in 24 hours") && t.includes("Open the work") && t.includes("Open the pull request") && t.includes("Errors before the fix 4"), t);
  ok(t.includes("Look after this app") && t.includes("not a real one"), "the switch and the mark in words: " + t);
  ok(!draw(la.LookAfterView, props(look({ problems: [problem({ work: { source_id: "s", run_id: "r1", pr_url: null, label: null } })] }))).includes("Open the pull request"), "no link without a pull request");
});
await leg("L2: waiting for a yes says so and links to Needs you; not run is never read as real; four states", () => {
  const w = draw(la.LookAfterView, props(look({ waits: true, problems: [] })));
  ok(w.includes("waits for a yes") && w.includes("Open Needs you") && w.includes("No problem has come in"), w);
  const n = draw(la.LookAfterView, props(look({ mark: "not run" })));
  ok(n.includes("not run against any alert sender") && !n.includes("real alert sender"), n);
  ok(draw(la.LookAfterView, props(null)).includes("Reading what is watched"), "loading");
  ok(draw(la.LookAfterView, props(null, { error: { status: 500, message: "It broke." } })).includes("Try again"), "error");
  ok(draw(la.LookAfterView, props(null, { error: { status: 403, message: "x" } })).includes(la.LOOK_AFTER_NOT_ALLOWED), "not allowed");
  const bad = draw(la.LookAfterView, props(look({ problems: [problem({ title: "a\u0000b\u001b[31m" + "x".repeat(400) })] })));
  ok(!/[\u0000-\u001f]/.test(bad) && !bad.includes("x".repeat(250)), "outside text is cleaned and cut");
});
await leg("U1: the update button is drawn only when update.can; else the server's sentence; the last state is shown", () => {
  const can = draw(up.UpdateView, { u: { can: true, why: null, last: null }, error: null, onRetry: noop, onPress: noop });
  ok(can.includes("Bring it up to date and check again"), can);
  const no = draw(up.UpdateView, { u: { can: false, why: "It is already merged.", last: { at: "2026-12-22T10:00:00Z", state: "up_to_date", say: "Already up to date with main. Nothing to do." } }, error: null, onRetry: noop, onPress: noop });
  ok(!no.includes("Bring it up to date") && no.includes("It is already merged.") && no.includes("Already up to date with main."), no);
  ok(draw(up.UpdateView, { u: undefined, error: null, onRetry: noop, onPress: noop }).includes("Reading whether"), "loading");
  ok(draw(up.UpdateView, { u: undefined, error: { status: 404, message: "x" }, onRetry: noop, onPress: noop }).includes(up.UPDATE_NOT_ALLOWED), "not allowed");
});
await leg("C1: the quote says its source and runs; the server's sentence stands when there is no number; a null part is never a zero", () => {
  const q = (estimate: unknown, raw: Record<string, unknown> = {}) => draw(rc.PriceQuote, { c: { estimate, raw } });
  ok(q({ usd_low: 1, usd_high: 2.5, minutes: 12, source: "history", runs: 6 }).includes("About $1.00 to $2.50, about 12 minutes, from 6 runs here."), q({ usd_low: 1, usd_high: 2.5, minutes: 12, source: "history", runs: 6 }));
  ok(q({ usd_low: 1, usd_high: 2, minutes: null, source: "other-projects", runs: 9 }).includes("from 9 runs of this size in other projects"), "other projects");
  const none = q(null, { estimate_line: "No number: the last 5 quotes here held for 2." });
  ok(none.includes("No number: the last 5 quotes here held for 2.") && !none.includes("Not measured: no earlier run"), none);
  const done = draw(rc.RunCostView, { a: { ok: true, running: false, spent_usd: 3.2, minutes: 9, quoted: null, pace: null, bought: { lines_done: null, per_line_usd: null, merged: true, tries: 2, per_merged_usd: 5.1, own_retries_usd: null, say: "" } }, error: null, onRetry: noop });
  ok(done.includes("$3.20") && done.includes("$5.10 over 2 tries") && !done.includes("Per finished line") && !done.includes("$0.00"), done);
  ok(draw(rc.RunCostView, { a: { ok: true, running: true, spent_usd: 1, minutes: 3, quoted: null, pace: { usd: 1, say: "Has cost $1.00 in 3 minutes." }, bought: null }, error: null, onRetry: noop }).includes("Has cost $1.00 in 3 minutes."), "pace while it goes");
});
await leg("S1: stand-ins show the order and who takes over; the yes button only when can_say_yes, its undo when said", () => {
  const a = (can: boolean, yes: string) => ({ from: "From the policy file of acme/api.", when_stops: "When a model stops, the next one takes over.", can_say_yes: can, error: null, roles: [{ role: "dev", name: "Development", order: [{ model: "m-one", endpoint: null, yes: "not needed" }, { model: "m-two", endpoint: "https://models.example.com/v1", yes }] }] });
  const draws = (x: unknown) => draw(si.StandInsView, { a: x, error: null, onRetry: noop, onYes: noop, onBack: noop });
  const t = draws(a(true, "needed"));
  ok(t.includes("m-one, used first") && t.includes("m-two, takes over when the first stops, at models.example.com") && t.includes("Yes, code may go there"), t);
  ok(!draws(a(false, "needed")).includes("Yes, code may go there"), "no dead button");
  const s = draws(a(true, "said")); ok(s.includes("Take the yes back") && !s.includes("Yes, code may go there"), s);
  ok(draw(si.StandInsView, { a: null, error: { status: 403, message: "x" }, onRetry: noop, onYes: noop, onBack: noop }).includes(si.STAND_INS_NOT_ALLOWED), "not allowed");
});
console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
