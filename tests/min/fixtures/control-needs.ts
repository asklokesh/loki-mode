// Comments on a waiting pull request, as the Needs you card reads them (routes/needs.ts wroteOf), with a stand-in gh. No network.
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
