// `loki control grants list|give|take-back`: what a person has allowed a goal's runs to do alone. Talks to the Hub's /v1/grants routes.
import { usdText } from "../measures/compute.ts";
import { HOST_REACH, hubBase, type Grant } from "../util/grants.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";

const USAGE = `usage: loki control grants list [--goal <key>] [--json]
       loki control grants give --goal <key> --actions pr.open,... --repos owner/repo,... --until <ISO time | 7d | 12h> --limit <n> [--targets a,b] [--limit-usd <usd>] [--widen this_act|this_repository|this_goal]
       loki control grants take-back <grant id>`;

function flags(args: string[]): { pos: string[]; f: Record<string, string>; json: boolean } {
  const pos: string[] = [], f: Record<string, string> = {}; let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a.startsWith("--")) { const eq = a.indexOf("="); if (eq > 0) f[a.slice(2, eq)] = a.slice(eq + 1); else { f[a.slice(2)] = args[i + 1] ?? ""; i++; } }
    else pos.push(a);
  }
  return { pos, f, json };
}
const csv = (s: string | undefined): string[] => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const untilOf = (s: string, now = Date.now()): string => { const m = /^(\d+)([dh])$/.exec(s); return m ? new Date(now + Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000)).toISOString() : s; };

/** One grant as a line: what it allows, what is left, when it ends. */
export function grantLine(g: Grant, now = new Date()): string {
  if (g.actions.includes(HOST_REACH)) {
    const end = g.taken_back_at ? `  (taken back ${g.taken_back_at} by ${g.taken_back_by})` : Date.parse(g.until) <= now.getTime() ? "  (ended)" : "";
    return `${g.id}  may reach ${g.targets.join(",")} in ${g.repos.join(",")} until ${g.until}, allowed by ${g.given_by}: ${g.why ?? "no reason kept"}${end}`;
  }
  const left = `${Math.max(g.limit - g.used, 0)} of ${g.limit} uses left${g.limit_usd !== null ? `, ${usdText(Math.max(g.limit_usd - g.used_usd, 0))} of ${usdText(g.limit_usd)} left` : ""}`;
  const state = g.taken_back_at ? `taken back ${g.taken_back_at} by ${g.taken_back_by}` : Date.parse(g.until) <= now.getTime() ? `ended ${g.until}` : `ends ${g.until}`;
  return `${g.id}  goal ${g.goal}  ${g.actions.join(",")} on ${g.repos.join(",")}${g.targets.length ? ` (${g.targets.join(",")})` : ""}  ${left}  ${state}  given by ${g.given_by}`;
}

export async function runGrants(args: string[], env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => { process.stdout.write(s); }, err: (s: string) => void = (s) => { process.stderr.write(s); }): Promise<number> {
  const { pos, f, json } = flags(args), action = pos[0];
  if (action !== "list" && action !== "give" && action !== "take-back") { err(`${USAGE}\n`); return 2; }
  if (action !== "list" && agentSeated(env)) { err("only a person can give or take back a grant; an agent's session cannot\n"); return 1; }
  const base = await hubBase(env);
  if (!base) { err("no Control Plane is running (set LOKI_CONTROL_URL or run `loki control serve`)\n"); return 1; }
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; j: Record<string, unknown> }> => {
    try {
      const r = await fetch(`${base}${path}`, { method, headers: { ...hubHeaders(env, base), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
      return { status: r.status, j: ((await r.json().catch(() => ({}))) as Record<string, unknown>) };
    } catch (e) { return { status: 0, j: { error: `nothing answered at ${base} (${e instanceof Error ? e.message : String(e)})` } }; }
  };
  const fail = (r: { status: number; j: Record<string, unknown> }): number => { err(`${String(r.j["error"] ?? `the Hub answered HTTP ${r.status}`)}\n`); return 1; };
  if (action === "list") {
    const r = await call("GET", `/v1/grants${f["goal"] ? `?goal=${encodeURIComponent(f["goal"])}` : ""}`);
    if (r.status !== 200) return fail(r);
    const gs = (r.j["grants"] ?? []) as Grant[];
    if (json) out(`${JSON.stringify(gs)}\n`); else out(gs.length ? `${gs.map((g) => grantLine(g)).join("\n")}\n` : "no grants\n");
    return 0;
  }
  if (action === "give") {
    if (csv(f["actions"]).includes(HOST_REACH)) { err("Allow a host on the run's page in the Hub, where you see what asked for it.\n"); return 1; }
    if (!f["goal"] || !f["actions"] || !f["repos"] || !f["until"] || !f["limit"]) { err(`${USAGE}\n`); return 2; }
    const r = await call("POST", "/v1/grants", { goal: f["goal"], actions: csv(f["actions"]), repos: csv(f["repos"]), targets: csv(f["targets"]), until: untilOf(f["until"]), limit: Number(f["limit"]), ...(f["widen"] ? { widen: f["widen"] } : {}), ...(f["limit-usd"] ? { limit_usd: Number(f["limit-usd"]) } : {}) });
    if (r.status !== 200) return fail(r);
    const g = r.j["grant"] as Grant;
    out(json ? `${JSON.stringify(g)}\n` : `given: ${grantLine(g)}\n`);
    return 0;
  }
  const id = pos[1];
  if (!id) { err(`${USAGE}\n`); return 2; }
  const r = await call("POST", `/v1/grants/${encodeURIComponent(id)}/take-back`);
  if (r.status !== 200) return fail(r);
  const g = r.j["grant"] as Grant;
  out(json ? `${JSON.stringify(g)}\n` : `taken back: ${grantLine(g)}\n`);
  return 0;
}
