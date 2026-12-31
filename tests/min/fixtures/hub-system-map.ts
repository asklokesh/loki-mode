import "./home-guard.ts";
// The Hub's system map screens (ui/src/components/SystemMap.tsx, PartFacts.tsx) drawn to static markup, and the map one reader gets from a real
// throwaway store: no server, no network. New file: no fixture owns these screens. argv[2] is the repository root; exit 0 when every check holds.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2]!, ui = join(root, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { IncidentRows, SystemMapRows, localRefusal, LOCAL_ONLY } = await import(join(ui, "src/components/SystemMap.tsx"));
const { PartFacts } = await import(join(ui, "src/components/PartFacts.tsx"));
const { HttpError } = await import(join(ui, "src/api.ts"));

const ok = (v: unknown, what: string): void => { if (!v) { console.error(`FAIL ${what}`); process.exit(1); } };
const draw = (c: unknown, props: Record<string, unknown>): string => renderToStaticMarkup(createElement(c as never, props));

// Each status: zero rows mean none only when the read was complete, and every why line is shown.
for (const status of ["complete", "partial", "refused", "failed", "off", "not_available"]) {
  for (const incidents of status === "complete" || status === "partial" ? [[]] : [null]) {
    const html = draw(IncidentRows, { read: { status, incidents, why: status === "complete" ? [] : ["why-one", "why-two"] } });
    ok(html.includes(status === "complete" ? "none open or recent" : ">unknown<"), `${status}: what zero rows read as`);
    ok(status === "complete" || !html.includes("none open or recent"), `${status}: does not claim there are none`);
    ok(html.includes(`Read: ${status.replace("_", " ")}`), `${status}: the status is shown`);
    ok(status === "complete" || (html.includes("why-one") && html.includes("why-two")), `${status}: every why line`);
  }
}
const row = { id: "INC1", service: null, opened_at: null, resolved_at: null, open: null, url: "javascript:alert(1)" };
const one = draw(IncidentRows, { read: { status: "partial", incidents: [row], why: ["w"] } });
ok(one.includes("INC1") && one.includes("service unknown") && one.includes("opened unknown · unknown"), "a row with unknown parts says unknown");
ok(!one.includes("href=") && one.includes("no link"), "a link that is not http is not made a link");

const local = localRefusal(new HttpError(403, "server words", "local_only"));
ok(local.what === LOCAL_ONLY && local.retry === false, "403 local_only says where it is shown, with no retry");
ok(localRefusal(new HttpError(500, "broke")).retry === true, "another failure can be tried again");

ok(draw(PartFacts, { part: {} }).split("not stated").length === 5, "a part with no statements shows four times not stated");

// Repository text is text.
const bad = "<img src=x onerror=alert(1)>";
const source = { repo: bad, path: bad, line: 1, date: null };
const marked = draw(SystemMapRows, { map: { nodes: [{ id: "a", kind: "team", name: bad, repo: bad, source, detail: { [bad]: bad } }], links: [], unread: [{ repo: bad, path: bad, why: bad }] } });
ok(!marked.includes("<img") && marked.includes("&lt;img"), "repository text in the map is drawn as text");
const why = draw(IncidentRows, { read: { status: "partial", incidents: [{ ...row, id: bad, service: bad }], why: [bad] } });
ok(!why.includes("<img"), "incident text is drawn as text");

// One repository's page shows what its code host source found too. Planted: SystemMapRows compares the two source names as written.
const at = { repo: "github:o/r", path: "teams", line: 0, date: null };
const scoped = draw(SystemMapRows, { scope: "o/r", map: { nodes: [{ id: "t", kind: "team", name: "team-x", repo: at.repo, source: at }], links: [], unread: [{ repo: at.repo, path: null, why: "gh refused" }] } });
ok(scoped.includes("team-x") && scoped.includes("gh refused"), "a repository page keeps the rows and refusals of its code host source");

// A reader who may not open a repository sees none of its nodes.
const scratch = mkdtempSync(join(tmpdir(), "loki-system-map-"));
const repo = join(scratch, "hidden-repo");
mkdirSync(join(repo, ".github/workflows"), { recursive: true });
writeFileSync(join(repo, ".github/workflows/ci.yml"), "name: ci\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n");
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { stdio: "pipe" });
git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "c");
const { openDb } = await import(join(root, "packages/control-plane/src/db/migrate.ts"));
const { KnowledgeStore } = await import(join(root, "loki-ts/src/knowledge/store.ts"));
const { CodeIndex } = await import(join(root, "loki-ts/src/knowledge/code_index.ts"));
const { Knowledge } = await import(join(root, "loki-ts/src/knowledge/knowledge.ts"));
const { ME } = await import(join(root, "loki-ts/src/knowledge/access.ts"));
const { systemMap } = await import(join(root, "packages/control-plane/src/server/system_map.ts"));
const { sqlite } = openDb(join(scratch, "hub.db"));
const k = new Knowledge(new KnowledgeStore(sqlite, join(scratch, "index"), ""), new CodeIndex(join(scratch, "index")));
await k.sync(k.connect(repo));
ok(systemMap(k, ME).nodes.length > 0, "the person on the machine sees the repository's nodes (else the next check proves nothing)");
const other = systemMap(k, { asker: "someone-else" });
ok(other.nodes.length === 0 && other.repos.length === 0 && !JSON.stringify(other).includes("hidden-repo"), "a reader who may not open the repository sees nothing of it");
sqlite.close();
console.log("PASS system map screens");
