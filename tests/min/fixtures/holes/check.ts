import "../home-guard.ts";
// Driver for the lock_read legs of tests/min/scope-and-fix.sh: bun check.ts read | files <dir> | versions | names <dir> | bad | cut | settings <dir>
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import * as L from "../../../../loki-ts/src/supply/lock_read.ts";

const here = import.meta.dir, mode = process.argv[2], arg = process.argv[3] ?? "";
const flag = (p: L.Pkg): string => `${p.direct === true ? "D" : p.direct === false ? "i" : "?"}${p.dev === true ? "t" : p.dev === false ? "-" : "?"}${p.origin === "public" ? "P" : p.origin === "private" ? "R" : "U"}`;
const line = (p: L.Pkg): string => `  ${p.name}@${p.version} ${flag(p)}${p.via.length ? ` via ${p.via.join("+")}` : ""}`;
const priv = await L.privateNames(here, { HOME: process.env["HOME"] ?? "" }, null, { goEnv: { GOPRIVATE: "corp.example" } });
const textOf = (p: string): string | null => { const b = readFileSync(p); return b.includes(0) ? null : b.toString("utf8"); };

if (mode === "read") {
  for (const c of readdirSync(here).filter((x) => !x.includes(".")).sort()) {
    const files = readdirSync(join(here, c)).sort().map((f) => ({ path: f, text: textOf(join(here, c, f)) }));
    const r = L.readDeps(files, priv);
    for (const f of r.reads) {
      console.log(`${c}/${f.path} ${f.state} ${f.ecosystem ?? "-"} ${f.packages} ${f.withheld} | ${f.why}`);
      for (const p of r.packages.filter((x) => x.file === f.path)) console.log(line(p));
    }
  }
} else if (mode === "files") {
  const git = (...a: string[]): string => { const r = spawnSync("git", ["-C", arg, ...a], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
  rmSync(arg, { recursive: true, force: true }); mkdirSync(arg, { recursive: true });
  git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  const put = (p: string, t: string): void => { mkdirSync(join(arg, p, ".."), { recursive: true }); writeFileSync(join(arg, p), t); };
  put("package-lock.json", '{"lockfileVersion":3,"packages":{"":{}}}'); put("go.mod", "module m\n\ngo 1.21\n"); put("node_modules/x/package.json", "{}"); put("src/a.ts", "x"); put("build/yarn.lock", "# yarn lockfile v1\n"); put("bun.lockb", "bun\0bin");
  git("add", "."); git("commit", "-q", "-m", "one");
  rmSync(join(arg, "go.mod")); put("uv.lock", "version = 1\n"); git("add", "-A"); git("commit", "-q", "-m", "two");
  put("Cargo.lock", "version = 3\n"); rmSync(join(arg, "package-lock.json"));
  const show = (r: L.LockText[] | null): string => (r === null ? "null" : r.map((f) => `${f.path}:${f.text === null ? "null" : f.text.length}`).join(" "));
  console.log(`tree ${show(L.depFilesAt(arg, null))}`);
  console.log(`head ${show(L.depFilesAt(arg, "HEAD"))}`);
  console.log(`first ${show(L.depFilesAt(arg, git("rev-parse", "HEAD~1")))}`);
  console.log(`bad ${show(L.depFilesAt(arg, "nosuchcommit"))} ${show(L.depFilesAt(arg, "--help"))} ${show(L.depFilesAt(join(arg, "gone"), null))}`);
} else if (mode === "versions") {
  const E: L.Ecosystem[] = ["npm", "PyPI", "Go", "crates.io"];
  const c = (e: L.Ecosystem, a: string, b: string): string => `${L.cmpVersion(e, a, b)}`, k = (e: L.Ecosystem, a: string, b: string): string => `${L.breaking(e, a, b)}`;
  console.log(["1.2.3|1.2.4", "1.2.3|1.10.0", "1.0.0-rc.1|1.0.0", "1.0.0-alpha|1.0.0-alpha.1", "1.0.0-alpha.2|1.0.0-alpha.10", "1.0.0-1|1.0.0-a", "2.0.0+b1|2.0.0+b2", "v1.2.3|1.2.3", "1.2|1.2.0", "x|1.0.0", "1.0.0-20230101000000000001|1.0.0-20230101000000000002"].map((p) => c("npm", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.0|1.0.0", "1.0.dev1|1.0a1", "1.0a1|1.0b1", "1.0b1|1.0rc1", "1.0rc1|1.0", "1.0|1.0.post1", "1.0.post1|1.1.dev0", "1!0.1|2.0", "1.0+local|1.0", "1.0+5|1.0+abc", "2023.1.5|2024.1.1", "1.0-1|1.0.post1", "1.0.0|1.0.0.0", "1.10|1.9", "garbage|1.0", "1.0a1.dev1|1.0a1", "1.0.post1.dev1|1.0.post1", "1.0|1.0.post1.dev1", "1.0.0-beta.2|1.0rc1", "1.0RC1|1.0c1"].map((p) => c("PyPI", ...(p.split("|") as [string, string]))).join(","));
  console.log(["v1.2.3|v1.2.4", "v0.0.0-20210101000000-aaaaaaaaaaaa|v0.0.0-20220101000000-bbbbbbbbbbbb", "v2.0.0+incompatible|v1.9.9", "v1.2.3|v1.2.3-rc1"].map((p) => c("Go", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.2.3|1.2.4", "1.2.3|1.3.0", "1.9.9|2.0.0", "0.4.1|0.4.9", "0.4.1|0.5.0", "0.0.3|0.0.4", "0.0.3|0.0.3", "0.9.0|1.0.0", "1.0.0-rc1|1.0.0", "2.0.0|1.5.0", "x|1.0.0", "1.2.3|1.3.0-beta.1"].map((p) => k("npm", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.2.3|1.2.4", "1.2|2.0", "0.4|0.5", "1!1.0|2.0", "2023.1|2023.2", "q|1", "1.0|1.1rc1", "1.1a1|1.1rc1"].map((p) => k("PyPI", ...(p.split("|") as [string, string]))).join(","));
  console.log(["v0.0.0-20210101000000-aaaaaaaaaaaa|v0.0.0-20220101000000-bbbbbbbbbbbb", "v1.2.3|v1.9.0", "v1.9.0|v2.0.0+incompatible"].map((p) => k("Go", ...(p.split("|") as [string, string]))).join(","));
  console.log(k("crates.io", "0.3.1", "0.3.2"), k("crates.io", "0.3.1", "0.4.0"), E.length);
} else if (mode === "names") {
  rmSync(arg, { recursive: true, force: true }); mkdirSync(join(arg, "home"), { recursive: true }); mkdirSync(join(arg, "repo"), { recursive: true });
  writeFileSync(join(arg, "repo", ".npmrc"), "@corp:registry=https://npm.corp.example/\n");
  writeFileSync(join(arg, "repo", ".yarnrc.yml"), "npmScopes:\n  team:\n    npmRegistryServer: \"https://yarn.corp.example\"\n");
  const env = { HOME: join(arg, "home") };
  const p = await L.privateNames(join(arg, "repo"), env, { private_prefixes: ["acme-", "github.com/acme/"], send_unknown: false }, { goEnv: { GOPRIVATE: "corp.example,*.internal.example/x" } });
  const q = await L.privateNames(join(arg, "repo"), env, { private_prefixes: [], send_unknown: true }, { goEnv: {} });
  const n = await L.privateNames(join(arg, "repo"), env, null, { goEnv: { GOPROXY: "https://goproxy.corp.example,direct" } });
  const on = await L.privateNames(join(arg, "other"), env, null, { goEnv: {} });
  const t = (x: boolean): string => (x ? "1" : "0");
  console.log([p.isPrivate("npm", "@corp/ui"), p.isPrivate("npm", "lodash"), p.isPrivate("npm", "@other/x"), p.isPrivate("npm", "@team/x"), p.isPrivate("PyPI", "Acme_Tools"), p.isPrivate("PyPI", "requests"), p.isPrivate("npm", "ACME-widget"), p.isPrivate("Go", "corp.example/lib"), p.isPrivate("Go", "corp.example/lib/v2"), p.isPrivate("Go", "x.internal.example/x/y"), p.isPrivate("Go", "github.com/acme/tool"), p.isPrivate("Go", "github.com/a/b"), p.isPrivate("crates.io", "serde"), n.isPrivate("Go", "github.com/a/b"), on.isPrivate("npm", "@corp/ui")].map(t).join(""));
  const pkg = (o: L.Origin, name = "lodash", ecosystem: L.Ecosystem = "npm"): Pick<L.Pkg, "ecosystem" | "name" | "origin"> => ({ ecosystem, name, origin: o });
  console.log([L.sendable(pkg("public"), p), L.sendable(pkg("unknown"), p), L.sendable(pkg("unknown"), q), L.sendable(pkg("private"), q), L.sendable(pkg("public", "@corp/ui"), p), L.sendable(pkg("public", "acme-x", "PyPI"), q), p.send_unknown, q.send_unknown].map(t).join(""));
} else if (mode === "cut") {
  // files that still parse and do not hold everything they name, and files that hold it in an unusual way
  const show = (name: string, files: [string, string][]): void => { const r = L.readDeps(files.map(([path, text]) => ({ path, text })), priv); console.log(`${name} ${r.reads.map((x) => `${x.path}:${x.state}:${x.packages}`).join(" ")}`); };
  const pnpm = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      q:\n        specifier: ^1.5.1\n        version: 1.5.1\n      zod:\n        specifier: ^3.0.0\n        version: 3.0.0\n\npackages:\n\n  q@1.5.1:\n    resolution: {integrity: sha512-x}\n    deprecated: |-\n      Two lines of advice.\n\n      (the second: here)\n\n  zod@3.0.0:\n    resolution: {integrity: sha512-y}\n\nsnapshots:\n\n  q@1.5.1: {}\n\n  zod@3.0.0: {}\n";
  const yarn = "# yarn lockfile v1\n\n\nmime@1.0.0:\n  version \"1.0.0\"\n  resolved \"https://registry.yarnpkg.com/mime/-/mime-1.0.0.tgz#a\"\n\nsend@^0.1.0:\n  version \"0.1.0\"\n  resolved \"https://registry.yarnpkg.com/send/-/send-0.1.0.tgz#a\"\n  dependencies:\n    mime \"1.0.0\"\n";
  const npm = (root: string, more = ""): string => `{"lockfileVersion":3,"packages":{"":{"dependencies":{${root}}},"node_modules/a":{"version":"1.0.0"}${more}}}`;
  show("text-block", [["pnpm-lock.yaml", pnpm]]);
  show("windows-lines", [["pnpm-lock.yaml", pnpm.replace(/\n/g, "\r\n")], ["yarn.lock", `\uFEFF${yarn.replace(/\n/g, "\r\n")}`]]);
  show("long-key", [["pnpm-lock.yaml", pnpm.replace("  zod@3.0.0:\n    resolution", "  ? zod@3.0.0\n  : resolution")]]);
  show("pnpm-cut", [["pnpm-lock.yaml", pnpm.slice(0, pnpm.indexOf("  zod@3.0.0:"))]]);
  show("pnpm-odd-line", [["pnpm-lock.yaml", pnpm.replace("  zod@3.0.0:\n    res", "  ???\n  zod@3.0.0:\n    res")]]);
  show("pnpm-indent", [["pnpm-lock.yaml", `  ${pnpm}`]]);
  show("yarn-cut", [["yarn.lock", yarn.replace(/mime@1\.0\.0:\n(?: .*\n)+\n/, "")]]);
  show("npm-cut", [["package-lock.json", npm('"a":"1","b":"1"')]]);
  show("merge-marks", [["yarn.lock", yarn.replace("send@", "<<<<<<< HEAD\nsend@")]]);
  show("toml-cut", [["uv.lock", 'version = 1\n\n[[package]]\nname = "a"\nversion = "1.0']]);
  show("uv-edge", [["uv.lock", 'version = 1\n\n[[package]]\nname = "a"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\ndependencies = [{ name = "b" }]\n']]);
  show("stale", [["package.json", '{"dependencies":{"a":"1","lodash":"4"}}'], ["package-lock.json", npm('"a":"1"')]]);
  show("first-line-only", [["package.json", '{"dependencies":{"a":"1"}}'], ["pnpm-lock.yaml", "lockfileVersion: '9.0'\n"]]);
  show("no-list-of-folders", [["docker/package.json", '{"dependencies":{"b":"1"}}'], ["yarn.lock", yarn]]);
  show("no-member", [["examples/x/package.json", '{"dependencies":{"a":"1"}}'], ["package-lock.json", npm('"a":"1"')]]);
  show("member", [["packages/x/package.json", '{"name":"x","dependencies":{"a":"1","y":"workspace:*"}}'], ["package-lock.json", npm('"a":"1"', ',"packages/x":{"name":"x","dependencies":{"a":"1"}}')]]);
  show("proto", [["Cargo.lock", 'version = 3\n[__proto__]\nleaked = "yes"\n']]);
  console.log(`proto-clean ${({} as Record<string, unknown>)["leaked"] === undefined}`);
  const addr = L.readDeps([{ path: "yarn.lock", text: '__metadata:\n  version: 8\n\n"@acme/x@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "@acme/x@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.acme.example%2Fx.tgz"\n' }, { path: "old/pnpm-lock.yaml", text: "lockfileVersion: '6.0'\n\npackages:\n\n  npm.acme.example/@acme/y@1.0.0:\n    resolution: {integrity: sha512-x}\n    dev: false\n" }], priv);
  console.log(`addresses ${addr.packages.map((p) => `${p.name}@${p.version}:${p.origin}`).join(" ")} | ${addr.reads.map((x) => x.state).join(" ")}`);
  const idx = L.readDeps([{ path: "requirements/dev.txt", text: "-r base.txt\nacme-tools==1.0\n" }, { path: "requirements/base.txt", text: "--index-url https://pypi.acme.example/simple\nrequests==2.0\n" }], priv);
  console.log(`index ${idx.packages.map((p) => `${p.name}:${p.origin}`).join(" ")}`);
} else if (mode === "settings") {
  // one private address in one place at a time; every line must say the name it serves is private, and the last one that nothing is
  const at = async (files: Record<string, string>, env: Record<string, string>, e: L.Ecosystem, name: string, goEnv?: Record<string, string>): Promise<boolean> => {
    rmSync(arg, { recursive: true, force: true });
    for (const [p, t] of Object.entries({ "repo/web/pnpm-lock.yaml": "", ...files })) { mkdirSync(join(arg, p, ".."), { recursive: true }); writeFileSync(join(arg, p), t); }
    return (await L.privateNames(join(arg, "repo"), { HOME: join(arg, "home"), ...env }, null, goEnv ? { goEnv } : { goEnv: {} })).isPrivate(e, name);
  };
  const u = "https://npm.acme.example", r = [
    await at({ "repo/web/.npmrc": `@acme:registry=${u}/\n` }, {}, "npm", "@acme/x"), await at({ "repo/web/.yarnrc": `"@acme:registry" "${u}"\n` }, {}, "npm", "@acme/x"),
    await at({ "repo/pnpm-workspace.yaml": `packages:\n  - 'web'\nregistries:\n  '@acme': ${u}\n` }, {}, "npm", "@acme/x"), await at({ "repo/bunfig.toml": `[install.scopes]\nacme = { url = "${u}" }\n` }, {}, "npm", "@acme/x"),
    await at({ "home/.yarnrc.yml": `npmRegistryServer: "${u}"\n` }, {}, "npm", "x"), await at({ "home/.config/pnpm/rc": `registry=${u}\n` }, {}, "npm", "x"), await at({ "repo/bunfig.toml": `[install]\nregistry = "$REG"\n` }, {}, "npm", "x"),
    await at({ "repo/bunfig.toml": "[install\nregistry = \n" }, {}, "npm", "x"), await at({}, { YARN_NPM_REGISTRY_SERVER: u }, "npm", "x"), await at({}, { "npm_config_@acme:registry": u }, "npm", "@acme/x"),
    await at({ "repo/uv.toml": `extra-index-url = [\n  "${u}",\n]\n` }, {}, "PyPI", "x"), await at({ "repo/pyproject.toml": `[[tool.poetry.source]]\nname = "a"\nurl = "${u}"\n` }, {}, "PyPI", "x"), await at({}, { UV_INDEX: `acme=${u}` }, "PyPI", "x"),
    await at({}, {}, "Go", "corp.example/lib", { GOPRIVATE: "corp.example/" }),
  ];
  const none = [await at({ "repo/web/.npmrc": `@acme:registry=${u}/\n` }, {}, "npm", "@other/x"), await at({ "repo/bunfig.toml": '[install]\nregistry = "https://registry.npmjs.org/"\n' }, { npm_config_registry: "https://registry.npmjs.org/" }, "npm", "x"), await at({ "repo/pyproject.toml": '[project.urls]\nhome = "https://acme.example"\n' }, {}, "PyPI", "x")];
  console.log(`${r.map(Number).join("")} ${none.map(Number).join("")}`);
} else if (mode === "bad") {
  const f = (path: string, text: string | null): string => { const r = L.readDeps([{ path, text }], priv).reads[0]!; return `${r.state}:${r.packages}`; };
  console.log([f("package-lock.json", '{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"version":"1.0.0"'), f("package-lock.json", null), f("pnpm-lock.yaml", ""), f("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"), f("uv.lock", "version = 1\n[[package]\nname"), f("Cargo.lock", "version = 3\n"), f("poetry.lock", "[[package]]\nname = \"a\"\nversion = \"1.0\"\n"), f("bun.lock", "not json"), f("yarn.lock", ""), f("go.mod", ""), f("notes.txt", "x"), f("go.sum", "a b c")].join(" "));
}
