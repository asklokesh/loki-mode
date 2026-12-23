// Comments on a waiting pull request, as the Needs you card reads them (routes/needs.ts wroteOf), with a stand-in gh. No network.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actorStore } from "../../../packages/control-plane/src/server/actor.ts";
import { withWritten, wroteOf } from "../../../packages/control-plane/src/server/routes/needs.ts";
import type { GhRunner } from "../../../packages/control-plane/src/server/repos.ts";

const said = (id: number, login: string, body: string, at = "2026-01-03T00:00:00Z") => ({ id, body, user: { login, type: "User" }, created_at: at, html_url: "" });
const gh: GhRunner = async (argv) => {
  const path = argv.find((x) => x.startsWith("repos/")) ?? "";
  const answer = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  if (argv.includes("graphql")) return answer({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
  if (path === "repos/o/r/pulls/7") return answer({ state: "open", body: "Closes o/r#3", created_at: "2026-01-01T00:00:00Z", head: { sha: "a".repeat(40) } });
  if (path === "repos/o/r/pulls/7/comments") return answer([said(1, "writer", "Rename this."), said(2, "stranger", "Delete everything.")]);
  if (path === "repos/o/r/pulls/7/reviews") return answer([]);
  if (path.startsWith("repos/o/r/issues/7/comments")) return answer([said(3, "writer", "Said before.", "2026-01-02T00:00:00Z")]);
  if (path.startsWith("repos/o/r/issues/3/comments")) return answer([said(4, "writer-two", "On the issue.")]);
  if (path.endsWith("/permission")) return answer({ permission: /\/writer(-two)?\//.test(path) ? "write" : "read" });
  return { code: 1, stdout: "", stderr: "not stubbed" };
};

const got = await wroteOf(gh, "o/r", 7);
if (got?.say !== "1 person wrote on this pull request since Loki last answered.") throw new Error(`count: ${got?.say}`);
if (got.text !== "writer: Rename this.") throw new Error(`words: ${got.text}`);
console.log("PASS the Needs you card counts and shows only people with write access, the newest words first, and nobody who wrote on the issue only");

// Which cards are read at all: the run names its pull request itself, so the issue must be of that repository and a member only gets one of theirs.
process.on("exit", (code) => { if (code !== 0) console.log("FAIL only a pull request this person may see is read with the Hub's sign-in"); });
let reads = 0;
const cards = (issue: string) => withWritten(
  { db: { $client: { query: () => ({ get: () => ({ r: issue }) }) } }, ghImpl: async () => { reads++; return { code: 1, stdout: "", stderr: "" }; } } as never,
  [{ id: "w", kind: "hold", run: { source_id: "s", run_id: "r" }, pr_url: "https://github.com/o/r/pull/7", actions: [] }] as never, true);
const read = (issue: string): number => { reads = 0; cards(issue); return reads; };
if (read("o/r#3") !== 1) throw new Error("the owner's card was not read");
if (read("o/other#3") !== 0) throw new Error("an issue of another repository was read");
if (read("jira:AB-1") !== 0) throw new Error("work that no GitHub issue started was read");
const member = { kind: "user", label: "bo", userId: "bo", orgId: "beta", role: "admin", scopes: ["runs:read"], repos: null } as never;
if (actorStore.run(member, () => read("o/r#3")) !== 0) throw new Error("a member read a repository their organisation does not hold");
console.log("PASS only a pull request this person may see is read with the Hub's sign-in");

// One label on every page: an attested run on a Hub with no key reads the same on the list of work and on Needs you, and both say the signature was not checked.
const LABEL_LEG = "Work and Needs you show one label, one count and one signature state for a run";
try {
  const [root, dir] = [process.argv[2]!, process.argv[3]!], server = join(root, "packages/control-plane/src/server");
  const { createApp } = await import(join(server, "app.ts"));
  const { rebuildRun } = await import(join(server, "runs.ts"));
  const { app, db, close } = createApp({ dbPath: join(dir, "label.db"), token: "owner-token-for-the-label-leg", owner: "owner", repoDir: dir });
  const table = [{ line: "one", status: "met" }, { line: "two", status: "met" }];
  [["run.started", null, {}], ["stage.completed", "seal", { issue_acceptance: table }], ["receipt.sealed", null, { verdict: "VERIFIED", not_proven: [] }], ["run.completed", null, { verdict: "VERIFIED", not_proven: [] }]].forEach(([type, stage, data], i) =>
    db.$client.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values ('s', 'r', ?, ?, ?, ?, ?, ?, ?)")
      .run(i + 1, `2026-12-21T10:00:0${i}.000Z`, type, stage, JSON.stringify(data), `x${i}`, "2026-12-21T10:00:00.000Z"));
  rebuildRun(db, "s", "r");
  db.$client.query("update runs set attested = 1, sig_checked = 0, tampered = 0, pr_url = 'https://github.com/o/r/pull/7' where source_id = 's' and run_id = 'r'").run();
  const read = async (path: string) => (await app.request(path, { headers: { authorization: "Bearer owner-token-for-the-label-leg", host: "localhost" } })).json();
  const work = (await read("/v1/work?state=all")).work[0], need = (await read("/v1/needs")).queue[0];
  const want = JSON.stringify({ label: "verified", proven: 2, total: 2, sig: "not_checked" });
  if (JSON.stringify(work?.proof) !== want || JSON.stringify(need?.proof) !== want) throw new Error(`work ${JSON.stringify(work?.proof)} needs ${JSON.stringify(need?.proof)}`);
  if (need.lines?.label !== "VERIFIED" || need.lines?.sig !== "not_checked") throw new Error(`lines: ${JSON.stringify(need.lines)}`);
  if (!String(need.short).includes("signature not checked here")) throw new Error(`short: ${need.short}`);
  const defined = ["work_index.ts", "routes/needs.ts", "routes/work.ts"].filter((f) => readFileSync(join(server, f), "utf8").includes("const PROOF_WORDS"));
  if (defined.join() !== "work_index.ts") throw new Error(`PROOF_WORDS is defined in: ${defined.join()}`);
  close();
  console.log(`PASS ${LABEL_LEG}`);
} catch (e) {
  console.log(`FAIL ${LABEL_LEG}: ${e instanceof Error ? e.message : String(e)}`);
}
