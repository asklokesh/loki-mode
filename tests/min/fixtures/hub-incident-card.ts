import "./home-guard.ts";
// The Hub's incident card draws the steps the server sends as one list (ui/src/components/Proposals.tsx). Rendered to static markup: no server, no network.
// New file: no fixture owns this card's steps. argv[2] is the repository root; exit 0 when every check holds.
import { join } from "node:path";

const ui = join(process.argv[2]!, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { IncidentCard } = await import(join(ui, "src/components/Proposals.tsx"));

const ok = (v: unknown, what: string): void => { if (!v) { console.error(`FAIL ${what}`); process.exit(1); } };
const ids = ["reported", "cause", "fix", "case", "review", "live", "recovered"];
const step = (id: string, o: Record<string, unknown> = {}) => ({ id, state: "done", say: `say-${id}`, at: null, by: null, link: null, ...o });
const card = (steps: unknown, can = true): string => {
  const incident = { kind: "error", first_at: "2026-12-23T00:00:00Z", story: "S", cause: { build: null, live_at: null, target: null, named_by: "deployment", changes: [], evidence: [], say: "C" },
    choices: [{ id: "repair", label: "Repair it", does: "D", path: "/v1/x", body: {}, confirm: null, instead: null }], well: { state: "not measured", say: "W" }, again: false, steps };
  const p = { id: "p-1", title: "t", why: "w", repo: "a/b", signals: 1, customers: 1, sources: [], state: "proposed", end: null, work: null, at: "2026-12-23T00:00:00Z", incident };
  return renderToStaticMarkup(createElement(IncidentCard, { p, can, onChoice: () => {}, onReject: () => {} }));
};

// seven steps, in the fixed order (sent reversed here, so a page that keeps the order received would fail), and one current step: the first not done
const seven = card([...ids].reverse().map((id) => step(id, id === "fix" || id === "cause" ? { state: "waiting" } : {})));
const at = ids.map((id) => seven.indexOf(`say-${id}`));
ok((seven.match(/<li[ >]/g) ?? []).length === 8 && at.every((v, n) => v > 0 && (n === 0 || v > at[n - 1]!)), `seven rows in order: ${seven}`);
ok((seven.match(/aria-current="step"/g) ?? []).length === 1 && /aria-current="step"><strong>Cause</.test(seven), `the current step: ${seven}`);
const full = card([step("review", { link: "https://example.com/pr/1", by: "ana", at: "2026-12-23T00:00:00Z" })]);
ok(/<a [^>]*href="https:\/\/example.com\/pr\/1"[^>]*>say-review<\/a>/.test(full) && full.includes("<time") && full.includes("by ana"), `link, time and name: ${full}`);
const bad = card([step("fix", { link: "javascript:alert(1)" })]);
ok(bad.includes("say-fix") && !bad.includes("<a ") && !bad.includes("javascript:"), `a javascript link: ${bad}`);
const unknown = card([step("live", { state: "unknown" })]);
ok(unknown.includes(">Unknown<") && !unknown.includes(">Waiting<") && unknown.includes("say-live"), `unknown: ${unknown}`);
// a step the server left out is drawn as unknown and is the current one, not skipped
const partial = card(["reported", "cause", "fix", "live", "recovered"].map((id) => step(id)));
ok((partial.match(/<li[ >]/g) ?? []).length === 8 && (partial.match(/>Unknown</g) ?? []).length === 2 && /aria-current="step"><strong>Test that catches it</.test(partial), `a partial list: ${partial}`);
for (const none of [undefined, []]) {
  const html = card(none);
  ok(html.includes("This Hub does not send the steps of an incident. Update it.") && !html.includes("<ol") && html.includes(">Repair it</button>"), `no steps: ${html}`);
}
const viewer = card(ids.map((id) => step(id)), false);
// reading the timeline is the one press a viewer has; every press that decides something is gone
ok(ids.every((id) => viewer.includes(`say-${id}`)) && (viewer.match(/<button[^>]*>.*?<\/button>/g) ?? []).map((x) => x.replace(/<[^>]+>/g, "")).join("|") === "Show the timeline", `a viewer: ${viewer}`);
