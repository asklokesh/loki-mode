import "./home-guard.ts";
// Guard cases for engine10/kind_checks.ts: which check runs for which kind of changed file, and what is said to be unchecked.
// The terraform, tofu, helm and kubectl here are stand-ins that record their arguments; python3, bash and git are the real ones.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runKindChecks } from "../../../loki-ts/src/engine10/kind_checks.ts";
import type { VerifyCheck } from "../../../loki-ts/src/engine10/stages/verify.ts";
import type { RunContext } from "../../../loki-ts/src/engine10/types.ts";

const T = mkdtempSync(join(tmpdir(), "loki-kind-checks-"));
let failed = 0, n = 0;
const is = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${what}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const write = (root: string, files: Record<string, string>): void => {
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), text); }
};
const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, encoding: "utf8" }).trim();

/** `base` is committed; `change` is written on top and is the changed list. `tools` are the stand-ins on PATH. */
async function verify(base: Record<string, string>, change: Record<string, string>, tools: string[] = [], all?: string[]) {
  const dir = join(T, `case${++n}`), repo = join(dir, "repo"), bin = join(dir, "bin"), log = join(dir, "log");
  mkdirSync(repo, { recursive: true }); mkdirSync(bin);
  for (const t of ["bash", "python3", "git"]) symlinkSync(Bun.which(t)!, join(bin, t));
  for (const t of tools) { writeFileSync(join(bin, t), `#!/bin/sh\necho "${t} $*" >> "${log}"\necho "${t} $CHECKPOINT_DISABLE" >> "${log}.env"\n`); chmodSync(join(bin, t), 0o755); }
  writeFileSync(log, ""); writeFileSync(`${log}.env`, "");
  git(repo, "init", "-q"); write(repo, { "README.md": "x\n", ...base }); git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  write(repo, change);
  const ctx = { repoDir: repo, runDir: "", baseSha, emit: () => {}, outputs: () => ({}) } as unknown as RunContext;
  const checks: VerifyCheck[] = [];
  const { na } = await runKindChecks(ctx, Object.keys(change), new AbortController().signal, checks, { path: bin, ...(all ? { all } : {}) });
  const ran = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const env = readFileSync(`${log}.env`, "utf8").split("\n").filter(Boolean);
  return { na, checks, ran, env, names: checks.map((c) => `${c.name} ${c.result}`) };
}

const PLAN = "no plan was run: the effect on real infrastructure is unknown";
const uninit = (d: string): string => `terraform validate not run in ${d}: not initialised, and Loki downloads no providers`;
try {
  let r = await verify({}, { "infra/main.tf": "locals {}\n" }, ["terraform"]);
  is("tf without .terraform: fmt only", r.names, ["lint:terraform-fmt pass"]);
  is("tf without .terraform: says validate and plan did not run", r.na, [uninit("infra"), PLAN]);
  is("tf without .terraform: the fmt command", r.ran, ["terraform fmt -check -diff infra/main.tf"]);

  r = await verify({ "infra/.terraform/keep": "" }, { "infra/main.tf": "locals {}\n" }, ["terraform"]);
  is("a committed .terraform: validate is not run", r.names, ["lint:terraform-fmt pass"]);
  r = await verify({ "infra/.terraform/keep": "", "infra/HEAD": "ref: refs/heads/main\n", "infra/objects/keep": "", "infra/refs/keep": "" }, { "infra/main.tf": "locals {}\n" }, ["terraform"]);
  is("a folder shaped like a repository does not hide its committed .terraform", r.names, ["lint:terraform-fmt pass"]);
  r = await verify({ ".gitignore": ".terraform/\n", "infra/.terraform/keep": "" }, { "infra/main.tf": "locals {}\n" }, ["terraform"]);
  is("tf with .terraform: fmt and validate", r.names, ["lint:terraform-fmt pass", "lint:terraform-validate:infra pass"]);
  is("tf with .terraform: nothing but fmt and validate ran", r.ran, ["terraform fmt -check -diff infra/main.tf", "terraform validate -no-color"]);
  is("tf with .terraform: still no plan", r.na, [PLAN]);
  is("terraform runs with the release check off", r.env, ["terraform 1", "terraform 1"]);

  r = await verify({}, { "infra/prod.tfvars": "password = 1\n" }, ["terraform"]);
  is("a tfvars file is checked without printing its lines", r.ran, ["terraform fmt -check infra/prod.tfvars"]);

  r = await verify({}, { "main.tf": "locals {}\n" }, ["tofu"]);
  is("tofu only: tofu runs", r.ran, ["tofu fmt -check -diff main.tf"]);

  r = await verify({}, { "main.tf": "locals {}\n" });
  is("neither tool: not_run", r.names, ["lint:terraform-fmt not_run"]);
  is("neither tool: the reason names the tool", /terraform not found on PATH/.test(r.checks[0]?.reason ?? ""), true);

  r = await verify({ "chart/Chart.yaml": "apiVersion: v2\nname: c\nversion: 0.1.0\n" }, { "chart/templates/d.yaml": "kind: Deployment\n" }, ["helm"]);
  is("chart template: one helm check", r.names, ["lint:helm:chart pass"]);
  is("chart template: lint then template", r.ran, ["helm lint chart", "helm template chart"]);
  is("chart template: not installed", r.na, ["not installed to a cluster"]);

  r = await verify({ "k/kustomization.yaml": "resources:\n- d.yaml\n" }, { "k/d.yaml": "kind: Deployment\n" }, ["kubectl"]);
  is("kustomize: the build command", r.ran, ["kubectl kustomize k"]);
  r = await verify({ "k/kustomization.yaml": "resources:\n- https://example.invalid/d.yaml\n" }, { "k/x.yaml": "a: 1\n" }, ["kubectl"]);
  is("kustomize with a remote resource: nothing runs", [r.ran, r.names], [[], []]);
  is("kustomize with a remote resource: says so", r.na, ["kustomize not run in k: it names a remote resource or one outside the repository, or holds more than one document, and Loki reaches no network"]);

  const nb = (...cells: string[]): string => JSON.stringify({ metadata: { language_info: { name: "python" } }, nbformat: 4, cells: cells.map((source) => ({ cell_type: "code", source })) });
  r = await verify({}, { "a.ipynb": nb("%matplotlib inline\nif True:\n    !ls\nfiles = !ls", "def broken(:\n    pass") });
  is("notebook with a bad cell 2: fails", r.names, ["lint:notebook fail"]);
  is("notebook with a bad cell 2: names the cell, not the magic cell", [/a\.ipynb cell 2 /.test(r.checks[0]?.first_error ?? ""), /cell 1 /.test(r.checks[0]?.first_error ?? "")], [true, false]);
  is("notebook: cells were not run", r.na, ["cells were not run"]);
  r = await verify({}, { "a.ipynb": nb("%matplotlib inline\nimport os\nraise SystemExit(3)", "%%bash\necho (") });
  is("notebook with magic lines: compiles and runs nothing", r.names, ["lint:notebook pass"]);

  r = await verify({}, { "kustomization.yaml": "resources: []\n---\nk: 1\n" }, ["kubectl"]);
  is("kustomization of two documents: not run", r.names, []);
  r = await verify({}, { "kustomization.yaml": "resources: []\n---\n" }, ["kubectl"]);
  is("a closing document marker is still one document", r.names, ["lint:kustomize:. pass"]);

  r = await verify({}, { "kustomization.yaml": "Resources:\n- https://example.invalid/a\n" }, ["kubectl"]);
  is("kustomization with a capital field name and a remote resource: not run", r.names, []);
  r = await verify({}, { "kustomization.yaml": "resources:\n- https://example.invalid/a\n", "https:/example.invalid/a": "x\n" }, ["kubectl"]);
  is("a local file spelled like the address does not make it local", r.names, []);
  r = await verify({}, { "w.ipynb": "{\"worksheets\": 5}" });
  is("a notebook of the wrong shape fails and does not stop verify", r.names, ["lint:notebook fail"]);

  r = await verify({ "gen/p.yaml": "kind: ConfigMapGenerator\nfiles: [\"k=https://example.invalid/x\"]\n", "gen/kustomization.yaml": "resources:\n- p.yaml\n" }, { "kustomization.yaml": "generators:\n- gen\n" }, ["kubectl"]);
  is("a generator folder whose configuration names an address: not run", r.names, []);
  r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/values.schema.json": "{\"$ref\": \"https://example.invalid/s\"}" }, ["helm"]);
  is("a values schema that refers elsewhere: helm is not run", [r.names, r.ran.filter((l) => !l.startsWith("helm version"))], [[], []]);
  r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/values.schema.json": "\uFEFF{\"$dynamicRef\": \"https://example.invalid/s\"}" }, ["helm"]);
  is("a schema behind a byte order mark is read: helm is not run", r.names, []);
  r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/values.schema.json": "\uFEFF{\"properties\": {\"a\": {\"$ref\": \"#/definitions/a\"}}}" }, ["helm"]);
  is("a schema behind a byte order mark that refers only inside itself: helm runs", r.names, ["lint:helm:c pass"]);
  for (const [what, schema] of [["an unknown meta-schema", "{\"$schema\": \"https://json-schema.org/nope\"}"], ["a schema that cannot be read", "{ not json"]] as const) {
    r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/values.schema.json": schema }, ["helm"]);
    is(`${what}: helm is not run`, r.names, []);
  }
  r = await verify({ "gen/kustomization.yaml": "patches:\n- patch: |-\n    files: [\"k=https://example.invalid/x\"]\n" }, { "kustomization.yaml": "generators:\n- gen\n" }, ["kubectl"]);
  is("an inline patch in generator configuration that names an address: not run", r.names, []);
  r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/charts/d-1.0.0.tgz": "x" }, ["helm"]);
  is("a packaged subchart: helm is not run", r.names, []);
  r = await verify({}, { "c/Chart.yaml": "apiVersion: v2\nname: c\nversion: 1.0.0\n", "c/values.schema.json": "{\"properties\": {\"a\": {\"$ref\": \"#/definitions/a\"}}}" }, ["helm"]);
  is("a schema that refers only inside itself: helm runs", r.names, ["lint:helm:c pass"]);

  r = await verify({}, { "app.py": "x = 1\n" }, [], ["Dockerfile", "app.py"]);
  is("a round that lints only what changed since still names the unchecked file", r.na, ["not checked: Loki runs no check for a Dockerfile: Dockerfile"]);

  r = await verify({ "migrations/0001_init.sql": "create table a (id int);\n" }, { "migrations/0001_init.sql": "create table a (id bigint);\n" });
  is("edited base migration: fails", r.names, ["lint:migrations fail"]);

  r = await verify({}, { "db/schema.sql": "create table a (id int);\n" });
  is("schema dump only: no migration check", r.names, []);
  is("schema dump only: says no file was judged", r.na.includes("not checked: the migration rules judged no file: db/schema.sql"), true);
  r = await verify({}, { "migrations/__init__.py": "" });
  is("package marker only: no migration check", r.names, []);

  const md = JSON.stringify({ nbformat: 4, cells: [{ cell_type: "markdown", source: "x" }, { cell_type: "code", source: "%%bash\nls" }, { cell_type: "code", source: "!pip list" }] });
  r = await verify({}, { "a.ipynb": md });
  is("notebook with no Python to compile: no check", r.names, []);
  is("notebook with no Python to compile: says so", r.na, ["not checked: no code cell holds Python to compile: a.ipynb"]);

  r = await verify({}, { Dockerfile: "FROM scratch\n" });
  is("Dockerfile only: no check", r.names, []);
  is("Dockerfile only: one line", r.na, ["not checked: Loki runs no check for a Dockerfile: Dockerfile"]);

  r = await verify({}, { "app.py": "x = 1\n" }, ["terraform", "helm", "kubectl"]);
  is("Python only: adds nothing", [r.names, r.na, r.ran], [[], [], []]);
} finally {
  rmSync(T, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
