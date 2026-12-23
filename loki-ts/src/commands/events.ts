// loki control events: where the Hub sends what happens in it. New file: the events command body; no command owns it.
// The Hub keeps and judges everything (routes/events.ts); this prints its sentences.
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";

export const EVENTS_USAGE = `Usage: loki control events out <command>
  set <address> [--secret-ref N]   Send events to this address, signed with the named secret
  test                             Send one test event
  tail [--json]                    The newest events sent
  off                              Remove the address
`;

interface Sent { type: string; subject: string; state: string; note: string | null; at: string }

export async function eventsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const usage = (): number => { err(EVENTS_USAGE); return 2; };
  const args = rest[0] === "out" ? rest.slice(1) : rest;
  const [act, ...more] = args;
  if (!act || act === "help" || args.includes("--help") || args.includes("-h")) { out(EVENTS_USAGE); return 0; }
  let ref: string | null = null, json = false;
  const pos: string[] = [];
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!, m = /^--secret-ref(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[1] ?? more[++i]; if (v === undefined) return usage(); ref = v; }
    else if (a === "--json") json = true; else if (a.startsWith("--")) return usage(); else pos.push(a);
  }
  if (!["set", "test", "tail", "off"].includes(act) || pos.length !== (act === "set" ? 1 : 0)) return usage();
  if (act !== "tail" && agentSeated(env)) { err(`loki control events out ${act}: a person does this; an agent's session cannot\n`); return 1; }
  const hub = hubOf(o.url, env);
  const r = act === "set" ? await hub.call("PUT", "/v1/events/out", { address: pos[0], secret_ref: ref })
    : act === "test" ? await hub.call("POST", "/v1/events/out/test", {})
    : act === "off" ? await hub.call("DELETE", "/v1/events/out", {})
    : await hub.call("GET", "/v1/events/out");
  if (r.status !== 200) {
    err(`loki control events out ${act}: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  }
  if (act === "tail" && json) { out(`${JSON.stringify(r.body)}\n`); return 0; }
  out(`${String(r.body["say"] ?? "Done.")}\n`);
  if (act === "tail") for (const e of (Array.isArray(r.body["sent"]) ? r.body["sent"] : []) as Sent[]) out(`${e.at}  ${e.state}  ${e.type}  ${e.subject}${e.state === "failed" && e.note ? `  (${e.note})` : ""}\n`);
  return 0;
}
