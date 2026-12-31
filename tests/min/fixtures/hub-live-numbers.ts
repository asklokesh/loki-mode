import "./home-guard.ts";
// Deploys shows what was watched after a deploy: declared numbers, availability and the kept accessibility reading. Static markup, a kept file read from
// disk, and one history read of a real Hub app over a scratch repository: nothing bound, nothing spawned but git. New file: no driver owned these.
// Usage: bun hub-live-numbers.ts <repo root> <scratch>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const ui = join(ROOT, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { Checks, Accessibility } = await import(join(ui, "src/components/Deploys.tsx"));
const A = await import(join(ROOT, "loki-ts/src/ship/accessibility.ts"));
const say = (name: string, ok: boolean, got?: unknown): void => console.log(ok ? `PASS ${name}` : `FAIL ${name}: ${JSON.stringify(got)?.slice(0, 400)}`);
const text = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

const base = { health: { status: "healthy", url: null, note: "it answered" }, scripts: [], errors: { state: "unchecked", note: "none watched" } };
const checks = (more: object): string => text(renderToStaticMarkup(createElement(Checks, { c: { ...base, ...more } })));
const rows = (h: object): number => (renderToStaticMarkup(createElement(Checks, { c: h })).match(/role="listitem"/g) ?? []).length;
say("a record without the fields draws the four rows it drew", rows(base) === 4, rows(base));
const num = { name: "p95 latency", kind: null, unit: "ms", direction: "max", limit: 200, value: 250, state: "over", samples: [], drift: null, note: "" };
const over = checks({ numbers: [num] });
say("a number over its limit reads Failed", over.includes("Failed p95 latency: 250 ms, limit at most 200"), over);
const lost = checks({ numbers: [{ ...num, direction: "min", value: null, state: "unknown", note: "the address did not answer" }] });
say("an unknown number reads Not checked, unknown and why, never 0", lost.includes("Not checked p95 latency: unknown ms, limit at least 200. The address did not answer."), lost);
const spike = checks({ numbers: [{ ...num, value: 100, note: "p95 latency: 900 ms then 100 ms, past the limit" }] });
say("a number over only in an earlier sample says so", spike.includes("Failed p95 latency: 100 ms, limit at most 200. 900 ms then 100 ms, past the limit."), spike);
const none = checks({ availability: { target: 0.99, ratio: null, samples: 1, answered: 1, window_s: 0, at: "", state: "unknown", drift: null, note: "" } });
say("unknown availability reads Not checked", none.includes("Not checked unknown of 1 health sample answered over 0 seconds, target 99%"), none);
const near = checks({ availability: { target: 1, ratio: 0.999999, samples: 9, answered: 8, window_s: 60, at: "", state: "not met", drift: null, note: "" } });
say("a ratio under its target is never printed as the target", near.includes("Failed 99.99% of 9 health samples"), near);

const finding = (element: string) => ({ page: "/", rule: "alt", element, detail: "no text" });
const reading = (build: string, state: string, findings: object[]) => ({ build, at: "2026-12-30T00:00:00Z", pages: [{ page: "/", state, note: state === "read" ? "" : "the address did not answer", unjudged: 0, unstyled: false }], findings });
const keep = (name: string, body: string): void => { const f = A.accessibilityFile(join(T, "record"), JSON.stringify([name, "production"])); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, body); };
say("no kept file reads null", A.keptAccessibility(join(T, "record"), "none", "production") === null);
keep("broken", "not json");
say("a kept file that is not JSON reads null", A.keptAccessibility(join(T, "record"), "broken", "production") === null);
keep("web", JSON.stringify({ v: 1, last: reading("bbbbbbbbbb", "read", [finding("img.new"), finding("img.old")]), before: reading("aaaaaaaaaa", "read", [finding("img.old")]) }));
const kept = A.keptAccessibility(join(T, "record"), "web", "production")!;
const draw = (k: unknown, build: string | null = "bbbbbbbbbb"): string => text(renderToStaticMarkup(createElement(Accessibility, { kept: k, build })));
const some = draw(kept);
say("new findings come first, the others are folded with their count, and what no program judges is listed",
  some.includes("New since the build before") && some.includes("img.new") && !some.includes("img.old") && /Other findings\s*1/.test(some) && some.includes("An automatic check cannot judge:"), some);
const unread = draw({ ...kept, last: reading("bbbbbbbbbb", "not_read", []), before: null, compared: null });
say("no page read is not checked, never no findings", unread.includes("Accessibility was not checked: no page was read.") && !unread.includes("No findings") && unread.includes("Not read: / (the address did not answer)"), unread);
const stale = draw(kept, "cccccccccc");
say("a reading of another build says this build was not checked, and passes nothing", stale.includes("This build was not checked. The last reading was of build bbbbbbb.") && !stale.includes("Nothing new") && !stale.includes("No findings") && !stale.includes("img."), stale);

const limit = "a style sheet was not loaded, so contrast is unknown";
const part = draw({ ...kept, last: { ...kept.last, findings: [], pages: [{ ...kept.last.pages[0], note: limit }] }, compared: { ...kept.compared, new: [], not_compared: ["/checkout"] } });
say("pages not compared and a page read in part are said", part.includes("Nothing new on the pages both builds read.") && part.includes("not compared: /checkout") && part.includes(`Read in part: / (${limit})`), part);
const apart = draw({ ...kept, compared: { ...kept.compared, new: [], not_compared: ["/"] } });
say("no page in common never reads as nothing new", apart.includes("nothing was compared") && !apart.includes("Nothing new"), apart);
const older = text(renderToStaticMarkup(createElement(Accessibility, { kept, build: "bbbbbbbbbb", at: "2026-12-31T00:00:00Z" })));
say("a reading older than the latest change says so", older.includes("This reading is older than the latest change recorded here."), older);
say("a live build that is not known has no reading of its own", draw(kept, null).includes("This build was not checked."));
say("a held or taken back place keeps its accessibility section (source text)", readFileSync(join(ROOT, "packages/control-plane/ui/src/components/Deploys.tsx"), "utf8").includes('{(c.mark === "Live" || c.mark === "Held" || c.mark === "Taken back") && c.now?.accessibility ?'));

// The Hub: each current place carries the reading, null where there is none, and a secret in a note does not leave it.
const repo = join(T, "repo");
mkdirSync(join(repo, ".loki"), { recursive: true });
execFileSync("git", ["init", "-q", repo]);
execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/live.git"]);
const { shipRecordDir, appendShip, newShipId } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
process.env.LOKI_RECORD_LOOKUP = "0"; // no host is asked about the scratch repository
const record = shipRecordDir(repo), secret = `ghp_${"a1".repeat(18)}`;
for (const target of ["web", "api"]) appendShip(record, { id: newShipId(new Date()), kind: "deploy", at: new Date().toISOString(), environment: "production", target,
  commit: "b".repeat(40), by: "owner", data: { end: "accepted", now: { commit: "b".repeat(40), state: "live", healthy: true, url: null }, checks: { ...base, numbers: [{ ...num, note: `the monitor refused ${secret}` }] } } });
const file = A.accessibilityFile(record, JSON.stringify(["web", "production"]));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ v: 1, last: { ...reading("b".repeat(40), "read", []), pages: [{ page: "/", state: "read", note: `token=${secret}`, unjudged: 0, unstyled: false }] }, before: null }));
const hub = createApp({ dbPath: join(T, "control.db"), repoDir: repo, loopbackOnly: true, token: "own" });
try {
  const res = await hub.app.fetch(new Request("http://127.0.0.1/v1/ship/history", { headers: { host: "127.0.0.1", authorization: "Bearer own" } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const body = await res.text(), places = (JSON.parse(body).repos?.[0]?.environments ?? []) as { target: string; accessibility: { last: { build: string } } | null }[];
  say("each place carries its accessibility reading or null", places.find((p) => p.target === "web")?.accessibility?.last.build === "b".repeat(40) && places.find((p) => p.target === "api")?.accessibility === null, places);
  const kepts = JSON.stringify(places.find((p) => p.target === "web")?.accessibility ?? null);
  say("a secret in the kept reading is redacted", kepts.includes("[REDACTED") && !kepts.includes(secret), kepts.slice(0, 200));
  say("a secret in a note is redacted", body.includes("[REDACTED") && !body.includes(secret), body.slice(0, 200));
} finally {
  hub.close?.();
}
process.exit(0);
