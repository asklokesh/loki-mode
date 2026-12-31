// loki control teams: the shared monthly budget of each team, from a terminal. New file: the teams command body had no owner.
// The Hub keeps and judges everything (routes/team_pools.ts); this prints its sentences.
import { usdText } from "../measures/compute.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";

export const TEAMS_USAGE = `Usage: loki control teams <command>
  pools [--json]                       Spend and shared budget of each team this month
  pool set <team> <usd> --owner P      Give a team one shared monthly budget with one owner
  pool remove <team>                   Take a team's shared budget away
`;

interface Row { team: string; spent_usd: number | null; pool_usd: number | null; owner: string | null; people: number; repos: number }
const money = usdText;

export async function teamsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const usage = (): number => {
    err(TEAMS_USAGE);
    return 2;
  };
  if (rest.length === 0 || rest[0] === "help" || rest.includes("--help") || rest.includes("-h")) {
    out(TEAMS_USAGE);
    return 0;
  }
  let owner: string | undefined, asJson = false;
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, m = /^--owner(?:=(.*))?$/s.exec(a);
    if (m) {
      owner = m[1] ?? rest[++i];
      if (!owner) return usage();
    } else if (a === "--json") asJson = true;
    else if (a.startsWith("--")) return usage();
    else pos.push(a);
  }
  const hub = hubOf(o.url, env);
  const fail = (r: { status: number; body: Record<string, unknown> }): number => {
    err(`loki control teams: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  };
  const change = async (method: string, path: string, body: unknown): Promise<number> => {
    if (agentSeated(env)) {
      err("loki control teams: a person does this; an agent's session cannot\n");
      return 1;
    }
    const r = await hub.call(method, path, body);
    if (r.status !== 200) return fail(r);
    out(`${String(r.body["say"] ?? "Done.")}\n`);
    return 0;
  };

  if (pos[0] === "pools" && pos.length === 1) {
    const r = await hub.call("GET", "/v1/teams/pools");
    if (r.status !== 200) return fail(r);
    if (asJson) {
      out(`${JSON.stringify(r.body)}\n`);
      return 0;
    }
    out(`${String(r.body["say"] ?? "")}\n`);
    for (const t of (Array.isArray(r.body["teams"]) ? r.body["teams"] : []) as Row[]) {
      const used = t.pool_usd === null ? "no pool is set" : `${money(t.spent_usd ?? 0)} of ${money(t.pool_usd)} this month, owner ${t.owner ?? "not set"}`;
      out(`${t.team}  ${used}  ${t.people} people, ${t.repos} repositories\n`);
    }
    return 0;
  }
  if (pos[0] !== "pool") return usage();
  if (pos[1] === "set" && pos.length === 4 && owner) {
    const usd = Number(pos[3]!.replace(/^\$/, ""));
    if (!Number.isFinite(usd) || usd <= 0) return usage();
    return change("PUT", "/v1/teams/pools", { team: pos[2], usd, owner });
  }
  if (pos[1] === "remove" && pos.length === 3) return change("DELETE", `/v1/teams/pools?team=${encodeURIComponent(pos[2]!)}`, {});
  return usage();
}
