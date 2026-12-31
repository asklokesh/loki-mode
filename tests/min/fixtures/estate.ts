import "./home-guard.ts";
// The one entry to the system readers (estate/index.ts) and what the inventory shows of them. Run by tests/min/estate.sh: <repo root> <work dir>.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, work] = process.argv.slice(2) as [string, string];
const { dependentsOf, readEstate, unitsIn, unreadIn } = await import(join(root, "loki-ts/src/estate/index.ts"));
const { reader: sql } = await import(join(root, "loki-ts/src/estate/sql.ts"));
const { inventoryText, takeInventory } = await import(join(root, "loki-ts/src/transform/inventory.ts"));

const leg = (name: string, pass: boolean, got?: unknown): void => console.log(pass ? `OK ${name}` : `NO ${name}: ${JSON.stringify(got)}`);
const tree = (name: string, content: Record<string, string>): { dir: string; files: string[] } => {
  const dir = join(work, name);
  for (const [path, text] of Object.entries(content)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return { dir, files: Object.keys(content) };
};

const none = tree("none", { "app.py": "print(1)\n" });
const bare = takeInventory(none.dir, "0".repeat(40));
leg("none detected: no system, and the inventory has no systems", readEstate(none.dir, none.files).systems.length === 0 && !("systems" in bare) && !inventoryText(bare).includes("System "), bare);

const two = tree("two", {
  "db/schema.sql": "CREATE TABLE orders (id INT);\nGO\nCREATE VIEW recent AS SELECT id FROM orders;\nGO\n",
  "sfdx-project.json": '{"packageDirectories":[{"path":"force-app","default":true}]}\n',
  "force-app/main/default/classes/Billing.cls": "public class Billing {\n  public void run() {}\n}\n",
});
const estate = readEstate(two.dir, two.files);
const kinds = estate.systems.map((s: { kind: string }) => s.kind).join();
leg("two systems: both readers answer", kinds === "salesforce,sql", kinds);
const inSql = unitsIn(estate, ["db/schema.sql"]);
leg("two systems: units of a file", inSql.length > 0 && inSql.every((u: { file: string }) => u.file === "db/schema.sql"), inSql);
const shown = takeInventory(two.dir, "0".repeat(40));
leg("two systems: the inventory has a line for each", shown.systems?.length === 2 && /^System sql: [1-9]/m.test(inventoryText(shown)) && /^System salesforce: [1-9]/m.test(inventoryText(shown)), inventoryText(shown));

const field = {
  systems: [{ kind: "salesforce", facts: {
    units: [{ id: "object:Account", kind: "object", name: "Account", file: "a.object-meta.xml", line: 1 }, { id: "apex:B", kind: "class", name: "B", file: "B.cls", line: 1 }],
    links: [
      { from: "apex:B", to: "object:Account.Name", kind: "reads", file: "B.cls", line: 9, certain: true },
      { from: "apex:C", to: "object:Account", kind: "writes", file: "B.cls", line: 3, certain: false },
      { from: "apex:D", to: "object:AccountTeam", kind: "reads", file: "A.cls", line: 1, certain: true },
    ],
    fields: [], unread: [{ file: "B.cls", line: 2, why: "x" }, { file: ".", line: null, why: "y" }, { file: "other", line: null, why: "z" }],
  } }],
};
const deps = dependentsOf(field, ["object:Account"]);
leg("a field link is a dependent, by file and line, and a longer name is not", deps.map((d: { id: string; line: number }) => `${d.id}@${d.line}`).join() === "apex:C@3,apex:B@9" && deps[0].unit === null && deps[1].unit?.id === "apex:B" && deps[1].of === "object:Account.Name", deps);
const unread = unreadIn(field, ["B.cls"]);
leg("unread rows of the files and of the whole tree, each with its kind", unread.map((u: { kind: string; why: string }) => `${u.kind}:${u.why}`).join() === "salesforce:x,salesforce:y", unread);

sql.read = () => { throw new Error("boom\nsecond line"); };
const stopped = readEstate(two.dir, two.files).systems.find((s: { kind: string }) => s.kind === "sql");
leg("a reader throws: its kind, no facts, one row with the first line", JSON.stringify(stopped?.facts) === JSON.stringify({ units: [], links: [], fields: [], unread: [{ file: ".", line: null, why: "the sql reader stopped: boom" }] }), stopped);
const after = takeInventory(two.dir, "0".repeat(40));
const text = inventoryText(after);
leg("a reader that stopped is not read, never 0, and the other still is", /^System sql: not read$/m.test(text) && /^System salesforce: [1-9]/m.test(text) && after.systems?.find((s: { kind: string }) => s.kind === "sql")?.units === null && after.not_read.includes("sql: .: the sql reader stopped: boom"), text);
