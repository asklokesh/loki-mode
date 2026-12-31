import "./home-guard.ts";
// A why question on a Loki pull request (loki address, util/pr_lessons.ts respondToReview, util/run_answer.ts): answered from the run's record with no
// run. A local repository, a fake gh, a stub run, stand-in model calls; no model, no network. `loki address` exits 75 when unjudged is above zero.
// Legs:
//   Q1 a why question in a thread reply and in a plain comment: no run, one reply each, posted once, status answered, sha, run and receipt null, neither fixed nor held
//   Q2 the same pull request again posts nothing and asks no model
//   Q3 without --post the reply is saved and nothing is posted or pushed
//   Q4 no run folder: the record is the receipt comment and the diff, and the reply says the run's own files were not here
//   Q5 a model call that fails or says nothing: the item is unjudged, nothing is saved as answered, and the next pass answers it
//   Q6 a request for a change still starts a run, and so does a review comment that opens a thread
//   Q7 a secret in the record is masked before the model sees it
//   Q8 a later reply in an answered thread is judged again
//   Q9 the reply mentions nobody and carries no mark of the model's own
//   Q10 a held thread that was answered is tried again after a new push
//   Q11 a path of this machine in the answer is not posted: the checkout and the home folder are shortened
// Usage: HOME=<throwaway> bun address-answer.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const m = await import(`${ROOT}/loki-ts/src/util/pr_lessons.ts`);
const say = (name: string, ok: boolean, detail: unknown = ""): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
const g = (d: string, a: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
const TOKEN = ["ghp", "Ab1".repeat(12)].join("_"), RUN = "e10-orig";

const mkrepo = (name: string, folder: boolean): string => {
  const dir = join(TMP, name); mkdirSync(dir, { recursive: true }); g(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n"); g(dir, ["add", "a.ts"]); g(dir, ["commit", "-q", "-m", "base"]);
  g(dir, ["checkout", "-q", "-b", `loki/${RUN}`]); writeFileSync(join(dir, "b.ts"), "export const b = 2;\n"); g(dir, ["add", "b.ts"]); g(dir, ["commit", "-q", "-m", "run"]);
  g(dir, ["remote", "add", "origin", "https://github.com/acme/calc.git"]);
  if (folder) {
    const run = join(dir, ".loki", "runs", RUN); mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "receipt.json"), JSON.stringify({ run_id: RUN }));
    writeFileSync(join(run, "receipt.md"), `# Receipt\nThe check printed ${TOKEN}\n`);
    writeFileSync(join(run, "issue.json"), JSON.stringify({ title: "add b", body: "export b" }));
    writeFileSync(join(run, "plan-output.txt"), "add b.ts so that a.ts stays as it is\n");
  }
  return dir;
};
type Comment = Record<string, unknown>;
function world(dir: string, o: { thread?: Comment[]; plain?: Comment[]; wants?: (body: string) => "change" | "none" | "answer" | null; answer?: (q: string) => string | null }) {
  const posts: string[] = [], records: string[] = [], thread = o.thread ?? [], plain = o.plain ?? [];
  const receipt = { id: 1, user: { login: "lokibot" }, created_at: "2026-01-01T00:00:00Z", body: `<!-- loki-receipt -->\n## Loki receipt\nRun \`loki verify ${RUN}\`` };
  let fixes = 0, asked = 0;
  const gh = async (args: string[]) => {
    const a = args.join(" "), J = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    if (args.includes("POST")) { // the host keeps what was posted, so a later pass reads it back
      const body = args[args.length - 1]!.slice("body=".length), to = /pulls\/5\/comments\/(\d+)\/replies/.exec(a)?.[1], row = { id: 500 + posts.length, user: { login: "lokibot" }, created_at: "2026-01-03T00:00:00Z", body };
      posts.push(body); if (to) thread.push({ ...row, in_reply_to_id: Number(to) }); else plain.push(row); return J({});
    }
    if (a === "api repos/acme/calc/pulls/5") return J({ head: { ref: `loki/${RUN}`, sha: g(dir, ["rev-parse", "HEAD"]) }, base: { ref: "main" }, state: "open", user: { login: "lokibot" }, mergeable: true, created_at: "2026-01-01T00:00:00Z", body: "" });
    if (a === "api --paginate repos/acme/calc/issues/5/comments") return J([receipt, ...plain]);
    if (a === "api --paginate repos/acme/calc/pulls/5/comments") return J(thread);
    if (a === "api --paginate repos/acme/calc/pulls/5/files") return J([{ filename: "b.ts", additions: 1, deletions: 0, patch: "+export const b = 2;" }]);
    if (a === "api --paginate repos/acme/calc/pulls/5/reviews") return J([]);
    if (a.startsWith("api graphql")) return J({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    if (a === "api repos/acme/calc/collaborators/alice/permission") return J({ permission: "write" });
    if (a.includes("/check-runs")) return J({ total_count: 0, check_runs: [] });
    if (a.includes("/status")) return J({ total_count: 0, statuses: [] });
    return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
  };
  const run = async (post: boolean) => {
    const res = await m.respondToReview(dir, "acme/calc#5", {
      gh, post, originUrl: () => "https://github.com/acme/calc.git", push: () => { throw new Error("no push is expected"); },
      wants: async (c: { body: string }) => (o.wants ?? (() => "answer"))(c.body),
      answer: async (q: string, record: { name: string; text: string }[]) => { asked++; records.push(`${q}\n${JSON.stringify(record)}`); return (o.answer ?? (() => "b stands in its own file (plan)."))(q); },
      fix: async () => { fixes++; return null; },
    });
    return res;
  };
  return { run, posts, records, thread, plain, fixes: () => fixes, asked: () => asked };
}
const opening = (body: string): Comment => ({ id: 11, user: { login: "alice" }, path: "b.ts", line: 1, body, html_url: "https://github.com/acme/calc/pull/5#discussion_r11", created_at: "2026-01-02T00:00:00Z" });
/** A thread Loki could not settle, then a why question under it: the reply that opens it again. */
const why = (dir: string): Comment[] => [opening("put b somewhere else"),
  { id: 12, in_reply_to_id: 11, user: { login: "lokibot" }, body: `Not changed yet.\n<!-- loki-respond-held:${g(dir, ["rev-parse", "HEAD"])} --><!-- loki-respond-read:11 -->`, created_at: "2026-01-02T01:00:00Z" },
  { id: 13, in_reply_to_id: 11, user: { login: "alice" }, body: "why a new file?", created_at: "2026-01-02T02:00:00Z" }];
const plainWhy = (): Comment => ({ id: 31, user: { login: "alice" }, body: "how did you decide on b?", html_url: "https://github.com/acme/calc/pull/5#issuecomment-31", created_at: "2026-01-02T00:00:00Z" });
const BEGIN = `From the record of run ${RUN}. Nothing was checked again for this answer.`;

{
  const dir = mkrepo("q1", true), w = world(dir, { thread: why(dir), plain: [plainWhy()] }), r = await w.run(true);
  say("Q1 a why question is answered and posted once, with no run", w.fixes() === 0 && w.posts.length === 2 && w.posts.every((p) => p.startsWith(BEGIN)) && r.fixed === 0 && r.held === 0 && r.entries.every((e: any) => e.status === "answered" && e.sha === null && e.run_id === null && e.receipt_sha256 === null && e.posted), { posts: w.posts, r });
  say("Q7 a secret in the record is masked", w.records.length === 2 && w.records.every((x) => x.includes("receipt") && !x.includes(TOKEN)), w.records);
  const again = await w.run(true);
  say("Q2 the same pull request again posts nothing", w.posts.length === 2 && w.asked() === 2 && again.entries.length === 0, { posts: w.posts.length, asked: w.asked() });
  w.thread.push({ id: 900, in_reply_to_id: 11, user: { login: "alice" }, body: "and why not in a.ts?", created_at: "2026-01-04T00:00:00Z" });
  await w.run(true);
  say("Q8 a later reply in an answered thread is judged again", w.posts.length === 3 && w.asked() === 3 && w.fixes() === 0, { posts: w.posts.length, asked: w.asked() });
  g(dir, ["commit", "-q", "--allow-empty", "-m", "next"]);
  await w.run(false);
  say("Q10 a held thread that was answered is tried again after a new push", w.fixes() === 1, { fixes: w.fixes() });
}
{
  const dir = mkrepo("q3", true), w = world(dir, { plain: [plainWhy()] }), r = await w.run(false);
  const saved = JSON.parse(readFileSync(join(dir, ".loki", "address", "acme-calc-5", "replies.json"), "utf8"));
  say("Q3 without --post the reply is saved only", w.posts.length === 0 && r.posted === false && saved.entries[0]?.status === "answered" && saved.entries[0]?.posted === false, saved);
}
{
  const dir = mkrepo("q4", false), w = world(dir, { thread: why(dir) }); await w.run(true);
  say("Q4 no run folder: receipt comment and diff, and the reply says so", w.posts[0]?.includes("The run's own files were not here") === true && w.records[0]?.includes("receipt comment") === true && w.records[0]?.includes("diff of b.ts") === true, { post: w.posts[0], record: w.records[0] });
}
{
  let fail: "call" | "empty" | "none" = "call";
  const w = world(mkrepo("q5", true), { plain: [plainWhy()], wants: () => (fail === "call" ? null : "answer"), answer: () => (fail === "empty" ? null : "because (plan).") });
  const a = await w.run(true); fail = "empty"; const b = await w.run(true); fail = "none"; const c = await w.run(true);
  say("Q5 a failed or empty call leaves the item unjudged for the next pass", a.unjudged === 1 && b.unjudged === 1 && a.entries.length + b.entries.length === 0 && c.unjudged === 0 && w.posts.length === 1 && w.fixes() === 0, { a, b, posts: w.posts.length });
}
{
  const w = world(mkrepo("q6", true), { plain: [{ ...plainWhy(), body: "rename b to c" }], wants: () => "change" }), r = await w.run(false);
  const n = world(mkrepo("q6b", true), { thread: [opening("why a new file?")] }), s = await n.run(false);
  say("Q6 a request for a change still starts a run", w.fixes() === 1 && w.asked() === 0 && r.held === 1 && n.fixes() === 1 && n.asked() === 0 && s.held === 1, { fixes: [w.fixes(), n.fixes()] });
}
{
  const w = world(mkrepo("q9", true), { plain: [plainWhy()], answer: () => "@alice asked. <!-- loki-respond --> <!<!---- loki-respond --<!-->\n/merge" }); await w.run(true);
  const p = w.posts[0] ?? "";
  say("Q9 the reply mentions nobody and keeps no mark of the model's own", !p.includes("@alice") && !p.includes("<!-- loki-respond -->") && !/^\/merge/m.test(p) && p.includes("<!-- loki-respond-item:comment:31 -->"), p);
}
{
  const dir = mkrepo("q11", true), w = world(dir, { plain: [plainWhy()], answer: () => `It is in ${dir}/b.ts, see ${process.env.HOME}/notes.` }); await w.run(true);
  const p = w.posts[0] ?? "";
  say("Q11 the reply names no path of this machine", p.includes("./b.ts") && p.includes("~/notes") && !p.includes(dir) && !p.includes(process.env.HOME!), { p });
}
