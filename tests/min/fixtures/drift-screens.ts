import "./home-guard.ts";
// Driver for drift on screen: cost per accepted change (DriftLine.tsx), accepted and held per model (ModelLevels.tsx) and versions held (Holes.tsx).
// Each leg draws a view from a fixed answer. Prints "PASS <leg>" or "FAIL <leg>: <why>". No server, no network.
// Usage: HOME=<throwaway> bun drift-screens.ts <repo root>
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const cost = await import(join(ui, "src/components/DriftLine.tsx")), models = await import(join(ui, "src/components/ModelLevels.tsx"));
const holes = await import(join(ui, "src/components/Holes.tsx")), lib = await import(join(ui, "src/lib/model_levels.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void) => { try { f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const noop = (): void => undefined;
const html = (c: unknown, p: Record<string, unknown>): string => renderToStaticMarkup(createElement(c as never, p));
const plain = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const win = (over: boolean | null, say: string, from = "2026-11-01T00:00:00.000Z") => ({ from, to: "2026-12-01T00:00:00.000Z", accepted: 0, per_accepted_usd: null, at_least_usd: null, missing: 0, over, say });
const costData = (o: Record<string, unknown> = {}) => ({ available: true, limit_usd: 5, say: "The limit is shown beside the cost. It stops nothing.", only_your_repositories: false, windows: [win(null, "No accepted change, so no cost per change.")], can: { set: true }, ...o });
const costProps = (data: unknown, o: Record<string, unknown> = {}) => ({ data, limit: "5", onLimit: noop, onSave: noop, onRemove: noop, ...o });
const drawCost = (data: unknown, o: Record<string, unknown> = {}) => html(cost.CostPerChange, costProps(data, o));

leg("C1: over true is marked with the word; false and null are not", () => {
  const marks = (over: boolean | null) => plain(drawCost(costData({ windows: [win(over, "S.")] })));
  ok(/S\. over\b/.test(marks(true)), marks(true));
  ok(!/S\. over\b/.test(marks(false)) && !/S\. over\b/.test(marks(null)), "a mark without over true");
});
leg("C2: windows keep the server's order; a null cost is the server's sentence, never $0.00", () => {
  const t = plain(drawCost(costData({ windows: [win(null, "First.", "2026-10-01T00:00:00.000Z"), win(null, "Second.")] })));
  ok(t.indexOf("First.") >= 0 && t.indexOf("First.") < t.indexOf("Second."), t);
  ok(!t.includes("$0"), t);
});
leg("C3: empty windows read not known; available false and can.set false show no field; only your repositories is said", () => {
  ok(plain(drawCost(costData({ windows: [] }))).includes("not known"), "empty windows");
  for (const o of [{ available: false, say: "A limit is not available on this Hub yet." }, { can: { set: false } }]) ok(!drawCost(costData(o)).includes("<input"), "a field was drawn");
  ok(plain(drawCost(costData({ only_your_repositories: true }))).includes("Only the repositories you can open."), "part");
});
leg("C4: an older Hub or a refused read says not available", () => {
  const t = plain(drawCost(null, { missing: "Cost per accepted change is not available on this Hub." }));
  ok(t.includes("not available on this Hub") && !t.includes("Save"), t);
});

const rate = (r: number | null, text: string) => ({ n: 0, of: 0, rate: r, text });
const rw = (a: number | null, h: number | null) => ({ from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", accepted: rate(a, a === null ? "too few to say (1 of 1)" : "A"), held: rate(h, h === null ? "too few to say (0 of 0)" : "H") });
leg("M1: the difference is said only when both of the last two windows have a rate", () => {
  ok(lib.rateChange("held", [rw(null, 0.8), rw(null, 0.74)]) === "held: 6 points lower than the window before", "lower");
  for (const w of [[], [rw(0.5, 0.5)], [rw(0.5, null), rw(null, 0.5)], [rw(0.5, 0.5), rw(null, null)]]) ok(lib.rateChange("accepted", w) === "" && lib.rateChange("held", w) === "", JSON.stringify(w));
});
leg("M2: an opened row shows the server's text; a null name is said; a missing read says not available", () => {
  const rates = { window_days: 30, only_your_repositories: true, say: "Accepted: merged.", models: [{ model: null, windows: [rw(null, null)] }] };
  const t = plain(html(models.ModelRatesView, { rates, open: new Set(["Model not recorded"]), listed: ["Model not recorded"] }));
  ok(t.includes("model not recorded") && t.includes("too few to say") && t.includes("Only the repositories you can open.") && !t.includes("points"), t);
  ok(t.split("Accepted: merged.").length === 2, "say once: " + t);
  ok(plain(html(models.ModelRatesView, { rates: "none", open: new Set(["x"]), listed: ["x"] })).includes("not available on this Hub"), "older Hub");
});

const drift = (o: Record<string, unknown> = {}) => ({ release_age: { known: false, why: "A scan records no release date." }, behind_a_fix: [], newest_scan_failed: ["o/failed"], versions: { known: false, why: "Not available: no package list yet.", rows: [], repos_without_list: ["o/bare"] }, ...o });
leg("V1: known false shows why, with the repositories and the release age sentence", () => {
  const t = plain(html(holes.VersionsView, { d: drift() }));
  ok(["no package list yet", "o/bare", "o/failed", "A scan records no release date."].every((x) => t.includes(x)) && !t.includes("None in the package lists read"), t);
});
leg("V2: a package in two versions names each version and its repositories; a refused or missing read says not available", () => {
  const t = plain(html(holes.VersionsView, { d: drift({ versions: { known: true, why: null, repos_without_list: [], rows: [{ org: "o", ecosystem: "npm", name: "pkg", versions: [{ version: "1.0.0", repos: ["o/a"], in_scans_since: "2026-11-01T00:00:00Z" }, { version: "2.0.0", repos: ["o/b"], in_scans_since: "2026-11-02T00:00:00Z" }] }] } }) }));
  ok(["pkg", "1.0.0: o/a", "2.0.0: o/b"].every((x) => t.includes(x)), t);
  ok(plain(html(holes.VersionsView, { d: null, failed: "gone" })).includes("not available on this Hub"), "older Hub");
});
console.log(out.join("\n"));
