// The pull request stage and the code host contract (engine10/stages/pr.ts D5): the GitHub road is unchanged, an origin on another host goes through its adapter.
// Real stage functions, a stub push script that records its arguments, a stand-in adapter added to OTHER_HOSTS. Run under a throwaway HOME with ROOT and PH_T set
// (PH_T is a folder this run owns; HOME must be inside it). Prints PASS/FAIL lines in the lib.sh format.
// New file: no fixture owned the stage's choice of road. Planted defects to see red: a changed argument for a GitHub origin (P1, P2); the adapter called twice or with
// another input (P3); a token name outside secretNames in the adapter env (P4); the synchronous push opening an other host's pull request (P5).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.env.ROOT!, D = process.env.PH_T!, HOME = process.env.HOME ?? "";
if (!D || !HOME.startsWith(D)) { process.stdout.write("  FAIL: pr-host fixture: HOME must be inside PH_T\n"); process.exit(1); }
const src = `${ROOT}/loki-ts/src`;
const pr = await import(`${src}/engine10/stages/pr.ts`), oh = await import(`${src}/integrations/other_hosts.ts`);
const check = (c: boolean, d: string, why = ""): void => { process.stdout.write(c ? `  PASS: ${d}\n` : `  FAIL: ${d}${why ? ` (${why})` : ""}\n`); };

mkdirSync(D, { recursive: true });
const log = join(D, "argv.log"), stub = join(D, "push-stub.sh"), body = join(D, "body.md");
writeFileSync(body, "body\n");
writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n[ "$1" = push-pr ] || exit 0\ncase "$_LOKI_PINNED_ORIGIN" in\n  /*) printf 'local://%s#%s\\n' "$_LOKI_PINNED_ORIGIN" "$3";;\n  *) printf 'created\\nhttps://github.com/acme/calc/pull/7\\n';;\nesac\n`);
chmodSync(stub, 0o755);
const argvOf = (run: () => unknown): string[] => { writeFileSync(log, ""); run(); return readFileSync(log, "utf8").split("\n").filter(Boolean); };
const base = { repoDir: D, branch: "loki/ph", title: "T", bodyFile: body, draft: true, scriptPath: stub };

// The argument lists 13.12.0 gave the push script for these inputs (recorded from that release's own stage, same stub).
const WAS_GITHUB = ["push-pr " + D + " loki/ph T " + body + " --draft"];
const WAS_GITHUB_STACKED = ["push-pr " + D + " loki/ph T " + body + " --draft --base main"];
const got = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: "https://github.com/acme/calc.git" }));
check(JSON.stringify(got) === JSON.stringify(WAS_GITHUB), "P1 a GitHub origin gives the push script the arguments 13.12.0 gave", got.join(" | "));
const gotStack = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: "https://github.com/acme/calc.git", base: "main" }));
check(JSON.stringify(gotStack) === JSON.stringify(WAS_GITHUB_STACKED), "P1b a stacked base rides as --base, as in 13.12.0", gotStack.join(" | "));
const bare = "/srv/local-bare/calc.git";
const gotLocal = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: bare }));
check(JSON.stringify(gotLocal) === JSON.stringify(WAS_GITHUB), "P2 a local bare origin gives the same arguments as in 13.12.0", gotLocal.join(" | "));

// A stand-in adapter on a host of its own, added to the one list the stage reads.
const calls: { what: string; input: Record<string, unknown> }[] = [];
const standIn = {
  system: "stand-in-host", standIn: true, secretNames: ["LOKI_STANDIN_TOKEN"],
  owns: (r: string) => r.startsWith("https://git.standin.test/"),
  can: async () => ({ readIssue: "no", openOrUpdatePr: true, updatePr: "no", comment: "no", setStatus: true, checks: "no", reviews: "no", mergeState: "no", listChanges: "no", event: true }),
  openOrUpdatePr: async (a: Record<string, unknown>) => { calls.push({ what: "open", input: a }); return { ok: true, value: { url: "https://git.standin.test/acme/calc/-/merge_requests/3", existing: false, local: false } }; },
  setStatus: async (a: Record<string, unknown>) => { calls.push({ what: "status", input: a }); return { ok: true, value: undefined }; },
};
(oh.OTHER_HOSTS as unknown as unknown[]).push(standIn);
const origin = "https://git.standin.test/acme/calc.git";
check(pr.otherHost(origin) && !pr.otherHost("https://github.com/acme/calc.git") && pr.isGitlabOrigin(origin), "P0 otherHost knows the stand-in host, not GitHub, and the old name is an alias");
const sync = pr.runPushPr({ ...base, pinnedOrigin: origin });
check(!sync.ok && /runPushPrLedgered/.test(sync.reason ?? ""), "P5 the synchronous push refuses an other host and names runPushPrLedgered", JSON.stringify(sync));
process.env["LOKI_STANDIN_TOKEN"] = "tok-123"; process.env["OTHER_SECRET_PH"] = "nope";
const r = await pr.runPushPrLedgered({ ...base, pinnedOrigin: origin, base: "stack-base" }, { run: "ph-run", runDir: join(D, "run") });
const opens = calls.filter((c) => c.what === "open");
check(opens.length === 1 && r.ok && r.url.endsWith("/merge_requests/3") && r.localOk === false && r.existing === false, "P3 the adapter is called once and its answer maps to the stage's result", JSON.stringify(r));
const i = (opens[0]?.input ?? {}) as Record<string, unknown>;
check(i["repoDir"] === D && i["branch"] === "loki/ph" && i["title"] === "T" && i["bodyFile"] === body && i["draft"] === true && i["pinnedOrigin"] === origin && i["base"] === "stack-base", "P3b the adapter gets the stage's own input, a stacked base included");
const e = (i["env"] ?? {}) as Record<string, string>, allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "GIT_TERMINAL_PROMPT", "LOKI_STANDIN_TOKEN"]);
check(Object.keys(e).every((k) => allowed.has(k)) && e["LOKI_STANDIN_TOKEN"] === "tok-123" && e["OTHER_SECRET_PH"] === undefined, "P4 the adapter env holds what git needs and the one token name only", Object.keys(e).join(","));
await pr.runReceiptStatusLedgered({ repoDir: D, sha: "a".repeat(40), state: "success", description: "d", pinnedOrigin: origin }, { run: "ph-run", runDir: join(D, "run") });
check(calls.filter((c) => c.what === "status").length === 1, "P6 the receipt status goes through the adapter's setStatus");
