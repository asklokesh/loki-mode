// loki control backlog: sort the open issues of a repository, or show the last sort. New file: the backlog command body.
// The Hub sorts and keeps (routes/backlog.ts); this prints its sentences.
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";

export const BACKLOG_USAGE = `Usage: loki control backlog <command>
  sort <repo>   Sort every open issue of the repository; starts and posts nothing
  show <repo>   Show the last sort
`;

interface Row { issue: string; title: string; reason: string; question: string | null; same_as: string | null; expected: { text: string } | null }

export async function backlogCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const [act, repo, ...more] = rest;
  if (!act || act === "help" || rest.includes("--help") || rest.includes("-h")) { out(BACKLOG_USAGE); return 0; }
  if ((act !== "sort" && act !== "show") || !repo || more.length > 0) { err(BACKLOG_USAGE); return 2; }
  if (act === "sort" && agentSeated(env)) { err("loki control backlog sort: a person does this; an agent's session cannot\n"); return 1; }
  const hub = hubOf(o.url, env);
  const r = act === "sort" ? await hub.call("POST", "/v1/backlog/sort", { repo }) : await hub.call("GET", `/v1/backlog?repo=${encodeURIComponent(repo)}`);
  if (r.status !== 200) {
    err(`loki control backlog ${act}: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  }
  out(`${String(r.body["say"] ?? "")}\n`);
  for (const g of (Array.isArray(r.body["groups"]) ? r.body["groups"] : []) as { name: string; rows: Row[] }[]) {
    out(`\n${g.name}\n`);
    for (const i of g.rows) out(`  #${i.issue}  ${i.title}  (${i.question ?? i.reason}${i.expected ? `; ${i.expected.text}` : ""})\n`);
  }
  return 0;
}
