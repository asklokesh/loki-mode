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

const factsOf = (name: string, script: string) => {
  const made = tree(name, { "a.pgsql": script });
  return readEstate(made.dir, made.files).systems.find((s: { kind: string }) => s.kind === "sql").facts;
};
const altered = factsOf("altered", "CREATE TABLE a (y int); ALTER TABLE b ADD CONSTRAINT c CHECK (1=1); SELECT * FROM a WHERE EXISTS (SELECT 1 FROM b WHERE y=1);\n");
leg("a table seen only in ALTER is not fully listed: an outer column is not claimed", !altered.links.some((l: { to: string; certain: boolean }) => l.to === "A.Y" && l.certain), altered.links);
const added = factsOf("added", "ALTER TABLE b ADD x int, y int;\nALTER TABLE d ADD COLUMN x int, ADD COLUMN y int, ENGINE=InnoDB;\nALTER TABLE e ADD id int, owner varchar(50), created datetime;\n");
const addedNames = added.fields.map((f: { unit: string; name: string }) => `${f.unit}.${f.name}`.toUpperCase()).join();
leg("ALTER TABLE ADD reads every added column", addedNames === "B.X,B.Y,D.X,D.Y,E.ID,E.OWNER,E.CREATED", addedNames);
const indexed = factsOf("indexed", "ALTER TABLE t ADD x int, ADD FULLTEXT KEY ft (x), ADD SPATIAL (x), ADD FULLTEXT ft2 (x), ADD SPATIAL sp (g), COMMENT 'a';\n").fields.map((f: { name: string }) => f.name.toUpperCase()).join();
leg("ALTER TABLE ADD does not read an index or table comment clause as a column", indexed === "X", indexed);
const dump = factsOf("dump", "CREATE TABLE b (y text);\nCOPY public.b (y) FROM stdin;\no'brien; DELETE FROM b;\n\\.\nCOPY public.b (y) FROM stdin;\n1\n\\.\nCREATE VIEW v AS SELECT y FROM b;\n");
leg("COPY data rows are not read as SQL, and lines after them keep their number", dump.unread.every((u: { why: string }) => u.why.includes("COPY")) && !dump.links.some((l: { kind: string }) => l.kind === "writes") && dump.units.some((u: { id: string; line: number }) => u.id === "V" && u.line === 8), dump);

sql.read = () => { throw new Error("boom\nsecond line"); };
const stopped = readEstate(two.dir, two.files).systems.find((s: { kind: string }) => s.kind === "sql");
leg("a reader throws: its kind, no facts, one row with the first line", JSON.stringify(stopped?.facts) === JSON.stringify({ units: [], links: [], fields: [], unread: [{ file: ".", line: null, why: "the sql reader stopped: boom" }] }), stopped);
const after = takeInventory(two.dir, "0".repeat(40));
const text = inventoryText(after);
leg("a reader that stopped is not read, never 0, and the other still is", /^System sql: not read$/m.test(text) && /^System salesforce: [1-9]/m.test(text) && after.systems?.find((s: { kind: string }) => s.kind === "sql")?.units === null && after.not_read.includes("sql: .: the sql reader stopped: boom"), text);

type Row = { from: string; to: string; line: number; certain: boolean; id: string; file: string; why: string };
const readOf = (name: string, content: Record<string, string>): { units: Row[]; links: Row[]; unread: Row[] } => {
  const t = tree(name, content);
  return readEstate(t.dir, t.files).systems[0]?.facts ?? { units: [], links: [], unread: [] };
};
const sfdx = { "sfdx-project.json": '{"packageDirectories":[{"path":"app","default":true}]}\n' };

const sf = readOf("sf", {
  ...sfdx,
  "app/classes/Q.cls": "public class Q {\n  void run() {\n    List<CaseComment> a = [SELECT Parent.Name FROM CaseComment];\n    List<Account> b = [SELECT Parent.Site FROM Account];\n  }\n}\n",
  "app/aura/Panel/Panel.cmp": '<aura:component controller="acme.AccountController">\n</aura:component>\n',
  "app/aura/Local/Local.cmp": '<aura:component controller="c.Q">\n</aura:component>\n',
  "app/lwc/pane/pane.js": 'const slashes = /^\\/*/;\nimport run from "@salesforce/apex/Q.run";\n',
  "app/pages/Big.page": " ".repeat(2_000_001),
});
const linked = (to: string): boolean => sf.links.some((l) => l.to === to);
leg("salesforce: Parent is the own object only where the standard says so", !linked("object:CaseComment.Name") && linked("object:Account.Site") && sf.unread.some((u) => u.why.includes("CaseComment.Parent")), sf);
leg("salesforce: a namespaced controller of another package is unread, not a class", !linked("apex:acme") && sf.unread.some((u) => u.why.startsWith("managed package acme")) && sf.links.some((l) => l.from === "aura:Local" && l.to === "apex:Q"), sf);
leg("salesforce: a regex literal does not start a comment", sf.links.some((l) => l.from === "lwc:pane" && l.to === "apex:Q"), sf);
leg("salesforce: a page too large to read is named", sf.unread.some((u) => u.file === "app/pages/Big.page"), sf.unread);

const sap = readOf("sap", {
  ".abapgit.xml": "<x/>\n",
  "src/zcl_a.clas.abap": "CLASS zcl_a IMPLEMENTATION.\n  METHOD one.\n    DATA lo TYPE REF TO zcl_old.\n    lcl_helper=>go( ).\n  ENDMETHOD.\n  METHOD two.\n    DATA(lo) = NEW zcl_b( ).\n    lo->go( ).\n  ENDMETHOD.\nENDCLASS.\n",
});
leg("abap: a local class of another include is unread, not an invented unit", !sap.units.some((u) => u.id === "class:LCL_HELPER") && !sap.links.some((l) => l.to === "class:LCL_HELPER") && sap.unread.some((u) => u.why.includes("LCL_HELPER")), sap);
leg("abap: an inline DATA( keeps its own type beside an earlier one of the name", sap.links.some((l) => l.to === "class:ZCL_B" && l.line === 8), sap.links);
