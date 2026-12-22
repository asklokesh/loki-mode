// Driver for the lock_read legs of tests/min/scope-and-fix.sh: bun check.ts read | files <dir> | versions | names <dir> | bad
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
  console.log(["1.2.3|1.2.4", "1.2.3|1.10.0", "1.0.0-rc.1|1.0.0", "1.0.0-alpha|1.0.0-alpha.1", "1.0.0-alpha.2|1.0.0-alpha.10", "1.0.0-1|1.0.0-a", "2.0.0+b1|2.0.0+b2", "v1.2.3|1.2.3", "1.2|1.2.0", "x|1.0.0"].map((p) => c("npm", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.0|1.0.0", "1.0.dev1|1.0a1", "1.0a1|1.0b1", "1.0b1|1.0rc1", "1.0rc1|1.0", "1.0|1.0.post1", "1.0.post1|1.1.dev0", "1!0.1|2.0", "1.0+local|1.0", "1.0+5|1.0+abc", "2023.1.5|2024.1.1", "1.0-1|1.0.post1", "1.0.0|1.0.0.0", "1.10|1.9", "garbage|1.0"].map((p) => c("PyPI", ...(p.split("|") as [string, string]))).join(","));
  console.log(["v1.2.3|v1.2.4", "v0.0.0-20210101000000-aaaaaaaaaaaa|v0.0.0-20220101000000-bbbbbbbbbbbb", "v2.0.0+incompatible|v1.9.9", "v1.2.3|v1.2.3-rc1"].map((p) => c("Go", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.2.3|1.2.4", "1.2.3|1.3.0", "1.9.9|2.0.0", "0.4.1|0.4.9", "0.4.1|0.5.0", "0.0.3|0.0.4", "0.0.3|0.0.3", "0.9.0|1.0.0", "1.0.0-rc1|1.0.0", "2.0.0|1.5.0", "x|1.0.0"].map((p) => k("npm", ...(p.split("|") as [string, string]))).join(","));
  console.log(["1.2.3|1.2.4", "1.2|2.0", "0.4|0.5", "1!1.0|2.0", "2023.1|2023.2", "q|1"].map((p) => k("PyPI", ...(p.split("|") as [string, string]))).join(","));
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
} else if (mode === "bad") {
  const f = (path: string, text: string | null): string => { const r = L.readDeps([{ path, text }], priv).reads[0]!; return `${r.state}:${r.packages}`; };
  console.log([f("package-lock.json", '{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"version":"1.0.0"'), f("package-lock.json", null), f("pnpm-lock.yaml", ""), f("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"), f("uv.lock", "version = 1\n[[package]\nname"), f("Cargo.lock", "version = 3\n"), f("poetry.lock", "[[package]]\nname = \"a\"\nversion = \"1.0\"\n"), f("bun.lock", "not json"), f("yarn.lock", ""), f("go.mod", ""), f("notes.txt", "x"), f("go.sum", "a b c")].join(" "));
}
