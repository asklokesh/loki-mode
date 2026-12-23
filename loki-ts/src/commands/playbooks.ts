// loki control playbooks: the shared playbooks of the organisation, from a terminal. New file: no command owns a named, shared way of doing work.
// The Hub keeps and judges everything (routes/playbooks.ts); this prints its sentences.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";

export const PLAYBOOKS_USAGE = `Usage: loki control playbooks <command>
  list [--json]                        The playbooks of your organisation
  save <run> [--name NAME]             Make a playbook from a run that ended delivered
  write <name> <file>                  Write a playbook from a file
  run <name> --repo R --goal G --yes   Start work with a playbook; without --yes only the expected cost is shown
  remove <name>                        Remove a playbook
  restore <name>                       Bring a removed playbook back
`;

interface Row { id: string; name: string; by: string; runs: number; removed: boolean }

export async function playbooksCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const usage = (): number => { err(PLAYBOOKS_USAGE); return 2; };
  const [act, ...more] = rest;
  if (!act || act === "help" || rest.includes("--help") || rest.includes("-h")) { out(PLAYBOOKS_USAGE); return 0; }
  const flags: Record<string, string> = {}, pos: string[] = [];
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!, m = /^--(repo|goal|name)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? more[++i]; if (v === undefined) return usage(); flags[m[1]!] = v; }
    else if (a === "--json" || a === "--yes") flags[a.slice(2)] = "1"; else if (a.startsWith("--")) return usage(); else pos.push(a);
  }
  const hub = hubOf(o.url, env);
  const fail = (r: { status: number; body: Record<string, unknown> }): number => {
    err(`loki control playbooks ${act}: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  };
  const change = async (method: string, path: string, body: unknown): Promise<number> => {
    if (agentSeated(env)) { err(`loki control playbooks ${act}: a person does this; an agent's session cannot\n`); return 1; }
    const r = await hub.call(method, path, body);
    if (r.status !== 200) return fail(r);
    out(`${String(r.body["say"] ?? "Done.")}\n`);
    return 0;
  };

  if (act === "save") return pos.length === 1 ? change("PUT", "/v1/playbooks", { name: flags["name"] ?? pos[0], from: { run_id: pos[0] } }) : usage();
  if (act === "write") {
    if (pos.length !== 2) return usage();
    let body: string;
    try { body = readFileSync(resolve(pos[1]!), "utf8"); } catch { err(`loki control playbooks write: ${pos[1]} could not be read\n`); return 2; }
    return change("PUT", "/v1/playbooks", { name: pos[0], body });
  }
  if (act !== "list" && act !== "run" && act !== "remove" && act !== "restore") return usage();
  if (pos.length !== (act === "list" ? 0 : 1) || (act === "run" && (!flags["repo"] || !flags["goal"]))) return usage();
  const list = await hub.call("GET", "/v1/playbooks");
  if (list.status !== 200) return fail(list);
  const rows = (Array.isArray(list.body["playbooks"]) ? list.body["playbooks"] : []) as Row[];
  if (act === "list") {
    if (flags["json"]) { out(`${JSON.stringify(list.body)}\n`); return 0; }
    out(`${String(list.body["say"] ?? "")}\n`);
    for (const p of rows) out(`${p.name}  written by ${p.by}  run ${p.runs} times${p.removed ? "  (removed)" : ""}\n`);
    return 0;
  }
  const found = rows.find((p) => p.name === pos[0] && p.removed === (act === "restore"));
  if (!found) { err(`loki control playbooks ${act}: There is no such playbook.\n`); return 1; }
  const at = `/v1/playbooks/${encodeURIComponent(found.id)}`;
  if (act === "remove") return change("DELETE", at, {});
  if (act === "restore") return change("POST", `${at}/restore`, {});
  const cost = await hub.call("POST", "/v1/start/check", { target: flags["goal"], repo: flags["repo"] });
  out(cost.status === 200 ? `${String(cost.body["output"] ?? "")}\n` : `The expected cost could not be read: ${String(cost.body["error"] ?? `HTTP ${cost.status}`)}\n`);
  if (!flags["yes"]) { err("loki control playbooks run: Look at the expected cost first, then add --yes.\n"); return 2; }
  return change("POST", `${at}/run`, { repo: flags["repo"], goal: flags["goal"], yes: true });
}
