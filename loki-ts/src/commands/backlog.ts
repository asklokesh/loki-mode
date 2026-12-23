// loki control backlog: sort the open issues of a repository, or show the last sort. New file: the backlog command body.
// The Hub sorts and keeps (routes/backlog.ts); this prints its sentences.
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";

export const BACKLOG_USAGE = `Usage: loki control backlog <command>
  sort <repo>   Sort every open issue of the repository; starts and posts nothing
  show <repo>   Show the last sort
  take <repo> --per-day N [--groups ready]   Start up to N of these issues a day
  take off <repo>                            Stop taking
`;

interface Row { issue: string; title: string; reason: string; question: string | null; same_as: string | null; expected: { text: string } | null }

export async function backlogCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const [act, repo, ...more] = rest;
  if (!act || act === "help" || rest.includes("--help") || rest.includes("-h")) { out(BACKLOG_USAGE); return 0; }
  if (act === "take") return takeCmd(rest.slice(1), env, o);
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

async function takeCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const off = rest[0] === "off";
  const repo = rest[off ? 1 : 0];
  let perDay = 0, groups = ["ready"];
  if (!off) {
    for (let i = 1; i < rest.length; i += 2) {
      if (rest[i] === "--per-day") perDay = Number(rest[i + 1]);
      else if (rest[i] === "--groups" && rest[i + 1]) groups = rest[i + 1]!.split(",");
      else { err(BACKLOG_USAGE); return 2; }
    }
  }
  if (!repo || (off ? rest.length !== 2 : !Number.isInteger(perDay) || perDay < 1)) { err(BACKLOG_USAGE); return 2; }
  if (agentSeated(env)) { err("loki control backlog take: a person does this; an agent's session cannot\n"); return 1; }
  const hub = hubOf(o.url, env);
  const fail = (r: { status: number; body: Record<string, unknown> }): number => {
    err(`loki control backlog take: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  };
  let r;
  if (off) r = await hub.call("DELETE", `/v1/backlog/take?repo=${encodeURIComponent(repo)}`);
  else {
    const got = await hub.call("GET", `/v1/backlog?repo=${encodeURIComponent(repo)}&per_day=${perDay}&groups=${encodeURIComponent(groups.join(","))}`);
    if (got.status !== 200) return fail(got);
    const offer = got.body["take_offer"] as { sentence: string; shown: string } | undefined;
    if (!offer) { err(`loki control backlog take: ${got.body["on"] === false ? "Turn on Backlog in Settings, Connections first." : "you may not set a standing take here"}\n`); return 1; }
    out(`${offer.sentence}\n`);
    r = await hub.call("PUT", "/v1/backlog/take", { repo, per_day: perDay, groups, yes: true, shown: offer.shown });
  }
  if (r.status !== 200) return fail(r);
  out(`${String(r.body["say"] ?? "Done.")}\n`);
  return 0;
}
