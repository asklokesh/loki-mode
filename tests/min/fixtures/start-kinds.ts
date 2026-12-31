import "./home-guard.ts";
// Driver for tests/min/stacks.sh: the start line for a repository with no test runner names the checks Loki will run (engine10/testmap.ts untestableReason
// with engine10/kind_checks.ts kindsIn). New file: stacks.sh owns untestableReason and has no TypeScript driver for it. No tool is run: PATH holds empty stand-ins.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kindsIn } from "../../../loki-ts/src/engine10/kind_checks.ts";
import { untestableReason } from "../../../loki-ts/src/engine10/testmap.ts";
import type { RunnerName } from "../../../loki-ts/src/engine10/types.ts";

const T = mkdtempSync(join(tmpdir(), "loki-start-kinds-"));
let failed = 0, n = 0;
const is = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${what}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
/** An environment whose PATH holds only these stand-ins: no bun, so Loki's own runner is not there either. */
const path = (...tools: string[]): NodeJS.ProcessEnv => {
  const bin = join(T, `bin${++n}`); mkdirSync(bin);
  for (const t of tools) { writeFileSync(join(bin, t), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, t), 0o755); }
  return { PATH: bin };
};
const BARE = untestableReason([], ["notes.txt"], path())!;
const said = (files: string[], env: NodeJS.ProcessEnv, runners: RunnerName[] = []): string | null => untestableReason(runners, files, env, undefined, kindsIn(files, env));
const after = (files: string[], env: NodeJS.ProcessEnv): string => { const s = said(files, env) ?? "(nothing)"; return s.startsWith(BARE) ? s.slice(BARE.length) : s; };

is("today's sentence with no parameter and no kind", [BARE.endsWith("tests)"), said(["notes.txt"], path())], [true, BARE]);
is("Terraform only, terraform on PATH", after(["main.tf", "vars.tfvars"], path("terraform")), ". On changed files Loki runs its checks for Terraform");
is("Terraform only, tofu only", after(["main.tf"], path("tofu")), ". On changed files Loki runs its checks for Terraform");
is("Terraform only, neither tool", after(["main.tf"], path()), ". On changed files Loki runs no check for Terraform: terraform is not installed");
is("a chart and a notebook", after(["chart/Chart.yaml", "nb/a.ipynb"], path("helm", "python3")), ". On changed files Loki runs its checks for Helm charts, notebooks");
is("a chart and a notebook without helm", after(["chart/Chart.yaml", "nb/a.ipynb"], path("python3")), ". On changed files Loki runs its checks for notebooks; not for Helm charts: helm is not installed");
is("a Dockerfile only", after(["Dockerfile"], path()), ". Loki has no check for a Dockerfile");
is("files the migration rules never judge are not named as checked", after(["db/schema.sql", "migrations/__init__.py", "migrations/env.py", "db/migrate/R__views.sql"], path()), "");
is("a numbered migration is named", after(["migrations/0001_a.sql"], path()), ". On changed files Loki runs its checks for database migrations");
is("JSON Terraform alone is not promised a check", after(["main.tf.json"], path("terraform")), "");
const R = join(T, "repo"); mkdirSync(join(R, "nb"), { recursive: true }); mkdirSync(join(R, "k")); mkdirSync(join(R, "l"));
writeFileSync(join(R, "nb/r.ipynb"), JSON.stringify({ metadata: { kernelspec: { language: "R" } }, cells: [{ cell_type: "code", source: "x <- 1" }] }));
writeFileSync(join(R, "nb/py.ipynb"), JSON.stringify({ metadata: {}, cells: [{ cell_type: "code", source: "x = 1" }] }));
writeFileSync(join(R, "k/kustomization.yaml"), "resources:\n  - https://example.invalid/base\n");
writeFileSync(join(R, "l/kustomization.yaml"), "resources: []\n");
const tools = path("python3", "kubectl");
is("a notebook that is not Python and a remote kustomization are not promised", kindsIn(["nb/r.ipynb", "k/kustomization.yaml"], tools, R).checked, []);
is("a Python notebook and a local kustomization are", kindsIn(["nb/r.ipynb", "nb/py.ipynb", "l/kustomization.yaml"], tools, R).checked, ["Kustomize", "notebooks"]);
mkdirSync(join(R, "m")); mkdirSync(join(R, "g")); mkdirSync(join(R, "o"));
writeFileSync(join(R, "m/kustomization.yaml"), "resources: []\n---\nresources:\n  - https://example.invalid/base\n");
writeFileSync(join(R, "g/kustomization.yaml"), "generators:\n  - ../../../../../../../../dev/zero\n");
writeFileSync(join(R, "o/kustomization.yaml"), "resources:\n  - a\n  - b\n"); symlinkSync(".", join(R, "o/a")); symlinkSync(".", join(R, "o/b"));
is("a remote resource in a later document and a path out of the repository are not promised", kindsIn(["m/kustomization.yaml", "g/kustomization.yaml"], tools, R).checked, []);
is("links that loop back are read once", kindsIn(["o/kustomization.yaml"], tools, R).checked, ["Kustomize"]);
mkdirSync(join(R, "u")); mkdirSync(join(R, "d/github.com/o/r"), { recursive: true });
writeFileSync(join(R, "u/kustomization.yaml"), "Resources:\n  - https://example.invalid/base\n");
writeFileSync(join(R, "d/kustomization.yaml"), "resources:\n  - github.com/o/r\n");
is("a key in another case and an address that is also a folder are not promised", kindsIn(["u/kustomization.yaml", "d/kustomization.yaml"], tools, R).checked, []);
is("a Python repository with pytest prints nothing", said(["app.py", "tests/test_app.py"], path("python3"), ["pytest"]), null);
const java = ["pom.xml", "src/A.java", "main.tf"], env = path("terraform");
is("a missing stack tool keeps its sentence", [said(java, env), said(java, env)!.startsWith("mvn is not installed (")], [untestableReason([], java, env), true]);

rmSync(T, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
