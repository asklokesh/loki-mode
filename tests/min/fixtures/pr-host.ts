import "./home-guard.ts";
// The pull request stage and the code host contract (engine10/stages/pr.ts D5): the GitHub road is unchanged, an origin on another host goes through its adapter.
// Real stage functions, a stub push script that records its arguments, a stand-in adapter added to OTHER_HOSTS. Run under a throwaway HOME with ROOT and PH_T set
// (PH_T is a folder this run owns; HOME must be inside it). Prints PASS/FAIL lines in the lib.sh format.
// New file: no fixture owned the stage's choice of road. Planted defects to see red: a changed argument for a GitHub origin (P1, P2); the adapter called twice or with
// another input (P3); a token name outside secretNames in the adapter env (P4); the synchronous push opening an other host's pull request (P5).
import { execFileSync } from "node:child_process";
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

// The argument lists the push script got for these inputs before other hosts existed (recorded from that stage, same stub).
const WAS_GITHUB = ["push-pr " + D + " loki/ph T " + body + " --draft"];
const WAS_GITHUB_STACKED = ["push-pr " + D + " loki/ph T " + body + " --draft --base main"];
const got = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: "https://github.com/acme/calc.git" }));
check(JSON.stringify(got) === JSON.stringify(WAS_GITHUB), "P1 a GitHub origin gives the push script the arguments it always had", got.join(" | "));
const gotStack = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: "https://github.com/acme/calc.git", base: "main" }));
check(JSON.stringify(gotStack) === JSON.stringify(WAS_GITHUB_STACKED), "P1b a stacked base rides as --base, as before", gotStack.join(" | "));
const bare = "/srv/local-bare/calc.git";
const gotLocal = argvOf(() => pr.runPushPr({ ...base, pinnedOrigin: bare }));
check(JSON.stringify(gotLocal) === JSON.stringify(WAS_GITHUB), "P2 a local bare origin gives the same arguments as before", gotLocal.join(" | "));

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
check(pr.otherHost(origin) && !pr.otherHost("https://github.com/acme/calc.git"), "P0 otherHost knows the stand-in host, not GitHub");
const sync = pr.runPushPr({ ...base, pinnedOrigin: origin });
check(!sync.ok && /runPushPrLedgered/.test(sync.reason ?? ""), "P5 the synchronous push refuses an other host and names runPushPrLedgered", JSON.stringify(sync));
process.env["LOKI_STANDIN_TOKEN"] = "tok-123"; process.env["OTHER_SECRET_PH"] = "nope";
const r = await pr.runPushPrLedgered({ ...base, pinnedOrigin: origin, base: "stack-base" }, { run: "ph-run", runDir: join(D, "run") });
const opens = calls.filter((c) => c.what === "open");
check(opens.length === 1 && r.ok && r.url.endsWith("/merge_requests/3") && r.localOk === false && r.existing === false, "P3 the adapter is called once and its answer maps to the stage's result", JSON.stringify(r));
const i = (opens[0]?.input ?? {}) as Record<string, unknown>;
check(i["repoDir"] === D && i["branch"] === "loki/ph" && i["title"] === "T" && i["bodyFile"] === body && i["draft"] === true && i["pinnedOrigin"] === origin && i["base"] === "stack-base", "P3b the adapter gets the stage's own input, a stacked base included");
const e = (i["env"] ?? {}) as Record<string, string>, allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "GIT_TERMINAL_PROMPT", "LOKI_STANDIN_TOKEN", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "GIT_SSL_CAINFO", "SSL_CERT_FILE"]);
check(Object.keys(e).every((k) => allowed.has(k)) && e["LOKI_STANDIN_TOKEN"] === "tok-123" && e["OTHER_SECRET_PH"] === undefined, "P4 the adapter env holds what git needs and the one token name only", Object.keys(e).join(","));
await pr.runReceiptStatusLedgered({ repoDir: D, sha: "a".repeat(40), state: "success", description: "d", pinnedOrigin: origin }, { run: "ph-run", runDir: join(D, "run") });
check(calls.filter((c) => c.what === "status").length === 1, "P6 the receipt status goes through the adapter's setStatus");

// The whole stage on a branch whose pull request is open already: the new head gets the new body and title, and a host that refuses them is said.
{
  const R = join(D, "stage"), runDir = join(R, ".loki/runs/e10-ph"), g = (...a: string[]): string => execFileSync("git", ["-C", R, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
  mkdirSync(runDir, { recursive: true }); execFileSync("git", ["init", "-q", "-b", "main", R]);
  writeFileSync(join(R, ".git/info/exclude"), ".loki/\n"); writeFileSync(join(R, "a.txt"), "a\n"); g("add", "a.txt"); g("commit", "-qm", "one"); g("remote", "add", "origin", origin);
  const baseSha = g("rev-parse", "HEAD"); g("checkout", "-q", "-b", "loki/e10-ph"); writeFileSync(join(R, "a.txt"), "b\n"); g("commit", "-qam", "two");
  const head = g("rev-parse", "HEAD"); let refuse = false;
  Object.assign(standIn, { openOrUpdatePr: async () => ({ ok: true, value: { url: "https://git.standin.test/acme/calc/-/merge_requests/3", existing: true, local: false } }),
    updatePr: async (a: Record<string, unknown>) => { calls.push({ what: "update", input: { ...a, text: readFileSync(String(a["bodyFile"]), "utf8") } }); return refuse ? { ok: false, reason: "the host said no", retryable: false } : { ok: true, value: undefined }; } });
  const stage = () => pr.runPr({ runId: "e10-ph", repoDir: R, runDir, branch: "loki/e10-ph", baseSha, headSha: head, pinnedOrigin: origin, provider: "claude", model: "m", noDeep: true, emit: () => undefined,
    outputs: () => ({ intake: { base_sha: baseSha, task: "Make a say b" }, verify: { checks: [], changed_files: ["a.txt"] }, seal: { verdict: "NOT_PROVEN", not_proven: ["not run: tests"] } }) }, new AbortController().signal, { pushScriptPath: stub });
  const ok1 = await stage(), up = calls.filter((c) => c.what === "update"), u = up[0]?.input ?? {};
  check(ok1.status === "completed" && up.length === 1 && u["url"] === ok1.data["pr_url"] && u["keepDraft"] === true && /Make a say b/.test(String(u["title"])) && String(u["text"]).includes(`built from ${baseSha.slice(0, 7)}`) && !JSON.stringify(ok1.data).includes("kept its old body"), "P7 an open pull request on another host gets the body and title of the new head", JSON.stringify([up.length, u["title"], u["keepDraft"], String(u["text"]).slice(0, 700), ok1.data["not_proven"]]));
  refuse = true; const no1 = await stage();
  check(no1.status === "completed" && JSON.stringify(no1.data["not_proven"] ?? []).includes("the open pull request kept its old body: the host said no"), "P7b a host that refuses the new text is said in the result", JSON.stringify(no1.data).slice(0, 500));
}

// A reply that went out while the resolve failed is finished by the next call, on the real GitHub adapter with a stub gh.
{
  const G = join(D, "threads"), { githubAdapter } = await import(`${src}/integrations/github.ts`);
  execFileSync("git", ["init", "-q", G]); execFileSync("git", ["-C", G, "remote", "add", "origin", "https://github.com/acme/calc.git"]);
  const mine = (body: string) => ({ body, viewerDidAuthor: true }), thread = (id: string, ...more: unknown[]) => ({ id: `T-${id}`, isResolved: false, comments: { nodes: [mine(`<!-- loki-finding:${id} -->`), mine(`<!-- loki-closed:${id} -->`), ...more], pageInfo: { hasNextPage: false } } });
  const sent: string[] = []; let readable = true;
  const gh = async (argv: string[]) => {
    const q = argv.join(" ");
    if (q.includes("mutation(")) { sent.push(q); return { code: 0, stdout: "{}", stderr: "" }; }
    return readable ? { code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [thread("a1"), thread("b2", { body: "why?", viewerDidAuthor: false })] } } } } }) } : { code: 1, stdout: "", stderr: "boom" };
  };
  const ask = { repoDir: G, pinnedOrigin: "https://github.com/acme/calc.git", change: "7", head: "a".repeat(40), rows: [] };
  const one = await githubAdapter({ gh }).placeFindings!({ ...ask, closed: [] });
  check(one.ok && one.value.settled.join() === "a1" && sent.length === 1 && sent[0]!.includes("resolveReviewThread") && sent[0]!.includes("T-a1"), "P8 a replied thread is resolved with no second reply, and one a person wrote in stays open", JSON.stringify([one, sent]));
  const theirs = await githubAdapter({ gh }).placeFindings!({ ...ask, closed: [], leave: ["a1"] });
  check(theirs.ok && theirs.value.settled.length === 0 && sent.length === 1, "P8b a thread Loki resolved before and a person opened again stays open", JSON.stringify([theirs, sent]));
  readable = false; const two = await githubAdapter({ gh }).placeFindings!({ ...ask, closed: [{ id: "a1", text: "Closed." }] });
  check(two.ok && two.value.skipped.length === 1 && /could not be read/.test(two.value.skipped[0]!.why), "P9 an unreadable thread list is returned with its reason", JSON.stringify(two));
}
