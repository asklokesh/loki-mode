import "./home-guard.ts";
// Reach (supply/reach.ts): an npm alias, a source folder named like build output, a gopkg.in call, and a production package only tests import a parent of.
// New file for now: holes-findings.ts, which owns the other reach cases, is being changed elsewhere. Prints ok/bad lines, exits 1 on any bad.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "holes-reach-")));
let bad = 0;
const check = (name: string, ok: boolean, got?: unknown): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : ` ${JSON.stringify(got)}`}`); if (!ok) bad++; };
const put = (path: string, text: string): void => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
try {
  const { reachOf } = await import("../../../loki-ts/src/supply/reach.ts");
  put("package.json", '{"dependencies":{"paint":"npm:chalk@4","left-pad":"1"}}\n');
  put("src/a.js", 'import paint from "paint";\n');
  put("internal/build/b.js", 'const x = require("in-build");\n');
  put("dist/c.js", 'const x = require("only-in-output");\n');
  put("test/a.test.js", 'require("parent");\n');
  put("go/go.mod", "module example.invalid/app\n");
  put("go/main.go", 'package main\n\nimport "gopkg.in/yaml.v2"\n\nfunc main() { yaml.Unmarshal(nil, nil) }\n');
  const pkg = (ecosystem: string, name: string, file: string, direct = true, dev = false, via: string[] = []) => ({ ecosystem, name, version: "1", file, direct, dev, via });
  const hole = (symbols: unknown[] = []) => ({ group: "g", ids: ["g"], ecosystem: "npm", name: "x", version: "1", file: "f", severity: "high", score: null, fixed: [], symbols, link: "", modified: "" });
  const reach = (p: unknown, h: unknown = hole()) => reachOf(root, h as Parameters<typeof reachOf>[1], p as Parameters<typeof reachOf>[2]);
  const at = (name: string, direct = true, via: string[] = []) => reach(pkg("npm", name, "package-lock.json", direct, false, via));
  check("an aliased package is imported under its other name", at("chalk").reach === "imported", at("chalk"));
  check("a source folder named build is read", at("in-build").reach === "imported", at("in-build"));
  check("build output at the top is not", at("only-in-output").reach === "not imported", at("only-in-output"));
  check("a shipped indirect package with one parent only in tests: cannot tell", at("deep", false, ["parent", "other"]).reach === "cannot tell", at("deep", false, ["parent", "other"]));
  const go = reach(pkg("Go", "gopkg.in/yaml.v2", "go/go.mod"), hole([{ path: "gopkg.in/yaml.v2", names: ["Unmarshal"] }]));
  check("a gopkg.in function is seen as called", go.reach === "called", go);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
