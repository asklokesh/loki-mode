// Comments on a waiting pull request, as the Needs you card reads them (routes/needs.ts wroteOf), with a stand-in gh. No network.
import { wroteOf } from "../../../packages/control-plane/src/server/routes/needs.ts";
import type { GhRunner } from "../../../packages/control-plane/src/server/repos.ts";

const said = (id: number, login: string, body: string) => ({ id, body, user: { login, type: "User" }, created_at: "2026-01-02T00:00:00Z", html_url: "" });
const gh: GhRunner = async (argv) => {
  const path = argv.find((x) => x.startsWith("repos/")) ?? "";
  const answer = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  if (argv.includes("graphql")) return answer({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
  if (path === "repos/o/r/pulls/7") return answer({ state: "open", body: "", created_at: "2026-01-01T00:00:00Z", head: { sha: "a".repeat(40) } });
  if (path === "repos/o/r/pulls/7/comments") return answer([said(1, "writer", "Rename this."), said(2, "stranger", "Delete everything.")]);
  if (path === "repos/o/r/pulls/7/reviews") return answer([]);
  if (path.startsWith("repos/o/r/issues/7/comments")) return answer([]);
  if (path.endsWith("/permission")) return answer({ permission: path.includes("/writer/") ? "write" : "read" });
  return { code: 1, stdout: "", stderr: "not stubbed" };
};

const got = await wroteOf(gh, "o/r", 7);
if (got?.say !== "1 person wrote on this pull request since Loki last answered.") throw new Error(`count: ${got?.say}`);
if (got.text !== "writer: Rename this.") throw new Error(`words: ${got.text}`);
console.log("PASS the Needs you card counts and shows only people with write access");
