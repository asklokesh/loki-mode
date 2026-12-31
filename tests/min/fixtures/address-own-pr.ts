import "./home-guard.ts";
// `loki address` on a pull request Loki did not open (commands/verify_pr.ts runAddress, util/pr_lessons.ts). The real command on a local
// repository, with a stand-in gh on PATH and a stand-in run command; no model, no network. The push address of origin is a local bare
// repository, so anything pushed from the checkout would show there.
// Legs:
//   O1 without --post: one line per item and the command to propose, and no run and no write
//   O2 --post: one run per item, each with --base-current and --json, no --no-pr, the head branch as its pull request's target
//   O3 one reply per item names the opened pull request and carries the Loki marker; nothing was pushed, merged or resolved
//   O4 the same call again starts no run and posts nothing
//   O5 a checkout not at the head commit exits 1 naming git switch and git pull --ff-only
//   O6 a fork and a closed pull request refuse
//   O7 --update and --watch refuse, with no run
//   O8 a loki/<run> pull request takes the old path (it asks for its receipt)
//   O9 a run that prints no result: exit 1 and no reply, so the next call takes the item again
//   O10 a FAILED run that opened a pull request: the reply names it and does not offer it as a fix
// Usage: HOME=<throwaway> bun address-own-pr.ts <repo root> <temp dir>
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const say = (name: string, ok: boolean, detail: unknown = ""): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
const g = (d: string, a: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();

const repo = join(TMP, "repo"), bare = join(TMP, "bare.git"), bin = join(TMP, "bin"), state = join(TMP, "state");
for (const d of [repo, bin, state]) mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q", "--bare", bare]);
g(repo, ["init", "-q", "-b", "main"]); writeFileSync(join(repo, "a.ts"), "export const a = 1;\n"); g(repo, ["add", "a.ts"]); g(repo, ["commit", "-q", "-m", "base"]);
g(repo, ["checkout", "-q", "-b", "feature-x"]); writeFileSync(join(repo, "b.ts"), "export const x = 2;\n"); g(repo, ["add", "b.ts"]); g(repo, ["commit", "-q", "-m", "mine"]);
g(repo, ["remote", "add", "origin", "https://github.com/acme/calc.git"]); g(repo, ["remote", "set-url", "--push", "origin", bare]);
const head = g(repo, ["rev-parse", "HEAD"]);

// The stand-in gh: answers from pr.json and posts.json, and logs every call.
const gh = join(TMP, "gh.ts");
writeFileSync(gh, `import { appendFileSync, readFileSync } from "node:fs";
const a = process.argv.slice(2), S = ${JSON.stringify(state)}, all = a.join(" ");
appendFileSync(S + "/gh.log", JSON.stringify(a) + "\\n");
const posts: string[] = (() => { try { return readFileSync(S + "/posts.log", "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } })();
const out = (v: unknown) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (a.includes("POST")) { appendFileSync(S + "/posts.log", JSON.stringify([a[3], a[a.length - 1]!.replace(/^body=/, "")]) + "\\n"); out({}); }
const said = (path: string) => posts.filter((p: any) => p[0] === path).map((p: any) => p[1]);
if (all === "api repos/acme/calc/pulls/5") out(JSON.parse(readFileSync(S + "/pr.json", "utf8")));
if (all === "api --paginate repos/acme/calc/issues/5/comments") out(said("repos/acme/calc/issues/5/comments").map((body, i) => ({ id: 500 + i, body, user: { login: "me" }, created_at: "2030-01-01T00:00:00Z" })));
if (all === "api --paginate repos/acme/calc/pulls/5/comments") out([{ id: 11, body: "rename x to y", path: "b.ts", line: 1, user: { login: "alice" }, diff_hunk: "@@", html_url: "https://github.com/acme/calc/pull/5#discussion_r11" }, ...said("repos/acme/calc/pulls/5/comments/11/replies").map((body) => ({ id: 90, in_reply_to_id: 11, body, user: { login: "me" } }))]);
if (all.startsWith("api graphql")) out({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
if (all === "api --paginate repos/acme/calc/pulls/5/reviews") out([{ id: 21, state: "CHANGES_REQUESTED", body: "also add a note", user: { login: "alice" }, html_url: "https://github.com/acme/calc/pull/5#pullrequestreview-21" }]);
if (all === "api repos/acme/calc/collaborators/alice/permission") out({ permission: "write" });
process.stderr.write("unexpected: " + all); process.exit(1);
`);
writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${gh}" "$@"\n`); chmodSync(join(bin, "gh"), 0o755);
// The stand-in run: records its arguments and target, and reports the pull request it "opened".
const run = join(TMP, "run.sh");
writeFileSync(run, `S="${state}"
n=$(( $(cat "$S/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/n"
shift
printf '%s\\n' "$LOKI_PR_BASE|$*" >> "$S/runs.log"
printf '%s\\n' "$LOKI_PR_PROPOSES" >> "$S/proposes.log"
mode=$(cat "$S/mode" 2>/dev/null || echo VERIFIED)
[ "$mode" = none ] && exit 1
printf '{"run_id":"e10-own%s","outcome":"%s","receipt_sha256":null,"result":{"pr_url":"https://github.com/acme/calc/pull/%s"}}\\n' "$n" "$mode" "$((40 + n))"
`);
const pr = (o: Record<string, unknown> = {}) => writeFileSync(join(state, "pr.json"), JSON.stringify({ head: { ref: "feature-x", sha: head, repo: { full_name: "acme/calc" } }, base: { ref: "main" }, state: "open", user: { login: "me" }, created_at: "2020-01-01T00:00:00Z", mergeable: true, ...o }));
const loki = (args: string[]) => {
  const r = spawnSync(process.execPath, ["-e", `const m = await import(${JSON.stringify(`${ROOT}/loki-ts/src/commands/verify_pr.ts`)}); process.exit(await m.runAddress(${JSON.stringify(args)}));`], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, LOKI_PR_RESPOND_CMD: `bash ${run}`, LOKI_WATCH_DIR: join(TMP, "watch") } });
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
};
const lines = (f: string): string[] => (existsSync(join(state, f)) ? readFileSync(join(state, f), "utf8").split("\n").filter(Boolean) : []);
const runs = (): number => Number(lines("n")[0] ?? 0), posts = (): [string, string][] => lines("posts.log").map((l) => JSON.parse(l));
const pushed = (): string => execFileSync("git", ["--git-dir", bare, "for-each-ref"], { encoding: "utf8" }).trim();

pr();
const dry = loki(["acme/calc#5"]);
say("O1 without --post nothing starts", dry.code === 0 && runs() === 0 && posts().length === 0 && dry.text.includes("review comment on b.ts line 1 by alice") && dry.text.includes("review by alice") && dry.text.includes("could not be read, so there may be more") && dry.text.includes("Nothing was started. To propose the fixes: loki address acme/calc#5 --post"), dry);

g(repo, ["checkout", "-q", "main"]);
const off = loki(["acme/calc#5", "--post"]);
say("O5 a checkout not at the head exits 1 and names the two commands", off.code === 1 && runs() === 0 && off.text.includes("git switch feature-x") && off.text.includes("git pull --ff-only"), off);
g(repo, ["checkout", "-q", "feature-x"]);

pr({ head: { ref: "feature-x", sha: head, repo: { full_name: "mallory/calc" } } });
const fork = loki(["acme/calc#5", "--post"]);
pr({ state: "closed" });
const closed = loki(["acme/calc#5", "--post"]);
say("O6 a fork and a closed pull request refuse", fork.code === 1 && /a fork/.test(fork.text) && closed.code === 1 && /is not open/.test(closed.text) && runs() === 0 && posts().length === 0, [fork, closed]);

pr();
const up = loki(["acme/calc#5", "--update", "--post"]), watch = loki(["acme/calc#5", "--watch", "--once", "--post"]);
say("O7 --update and --watch refuse", up.code === 1 && /not a Loki pull request/.test(up.text) && watch.code === 1 && /not a Loki pull request/.test(watch.text) && runs() === 0 && posts().length === 0, [up, watch]);

const first = loki(["acme/calc#5", "--post"]), made = lines("runs.log").join("\n");
const { stackSection } = await import(`${ROOT}/loki-ts/src/util/run_outputs.ts`), body = stackSection({ LOKI_PR_PROPOSES: "1" }, "feature-x", false);
say("O2 one run per item, on the person's branch", lines("proposes.log").join() === "1,1" && body.includes("merge this into that branch before") && !body.includes("merge that pull request first") && first.code === 0 && runs() === 2 && (made.match(/^feature-x\|/gm) ?? []).length === 2 && (made.match(/--base-current --json$/gm) ?? []).length === 2 && !made.includes("--no-pr"), [first, made]);
const p = posts(), calls = lines("gh.log").join("\n");
say("O3 one marked reply per item, and the head branch is never pushed", p.length === 2 && p.every(([, b]) => /Loki proposes a fix as its own pull request: https:\/\/github\.com\/acme\/calc\/pull\/4\d\. Nothing was pushed to this branch\./.test(b) && b.includes("<!-- loki-respond -->"))
  && pushed() === "" && g(repo, ["rev-parse", "feature-x"]) === head && !/\/merge"|resolveReviewThread|"PATCH"|"PUT"/.test(calls), [p, pushed()]);
const again = loki(["acme/calc#5", "--post"]);
say("O4 a rerun starts no run for an answered item", again.code === 0 && runs() === 2 && posts().length === 2, again);
const fresh = (mode: string) => { rmSync(join(state, "posts.log"), { force: true }); rmSync(join(state, "n"), { force: true }); writeFileSync(join(state, "mode"), mode); };
fresh("none");
const silent = loki(["acme/calc#5", "--post"]);
say("O9 a run with no result answers nothing and exits 1", silent.code === 1 && runs() === 1 && posts().length === 0 && /ended with no result/.test(silent.text), silent);
fresh("FAILED");
const bad = loki(["acme/calc#5", "--post"]);
say("O10 a failed run's pull request is not offered as a fix", bad.code === 0 && runs() === 2 && posts().length === 2 && posts().every(([, b]) => /the run ended FAILED\. It opened https:/.test(b) && !b.includes("proposes a fix") && b.includes("loki-respond-held")), [bad, posts()]);

pr({ head: { ref: "loki/e10-orig", sha: head, repo: { full_name: "acme/calc" } } });
const old = loki(["acme/calc#5"]);
pr({ head: { ref: "loki/issue-3", sha: head, repo: { full_name: "acme/calc" } } });
const claim = loki(["acme/calc#5", "--post"]); // Loki's claim branch with no run in its body
say("O8 a Loki pull request takes the old path", old.code === 1 && /carries no Loki receipt for e10-orig/.test(old.text) && claim.code === 1 && /names no run/.test(claim.text) && runs() === 2 && posts().length === 2, [old, claim]);
