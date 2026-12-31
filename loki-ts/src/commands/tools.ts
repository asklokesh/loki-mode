// loki control tools: a company's tool servers behind the Hub's door. Every command asks the Hub; the key stays there. `call` is how a session
// reaches a tool, with the run token it already holds. New file: no command owns a customer's tool server.
import { hubHeaders } from "../util/credential_env.ts";

export const TOOLS_USAGE = `Usage: loki control tools <command>
  list                                          The tool servers, their tools and each rule
  add <name> <address> [--key-ref NAME] [--yes] Add a server (an admin). --key-ref names the secret on the Hub, never the value. --yes agrees to another host
  rule <name> <tool> allow|refuse               Set the rule for one tool (a tool with no rule is refused)
  rule <name> --writes on|off                   Turn the server's writes on or off (off until turned on)
  test <name>                                   List the server's tools and keep the result
  call <name> <tool> --args JSON                Call a tool from a run; the rule decides
  calls [--run ID]                              The calls that were made
  remove <name> [--forget]                      Take a server away (it can be restored in the Hub). --forget keeps it and deletes its sign-in
`;

type Body = Record<string, unknown>;
type Tool = { name: string; rule: string; read_only: boolean | null; held: string | null; gone: boolean };
type Server = { id: string; name: string; address: string; removed: boolean; last_test: string | null; mark: string; state: string; writes: boolean; tools: Tool[] };
/** What a call would meet now, not only the stored rule. */
const effect = (s: Server, t: Tool): string => (t.rule !== "allow" ? t.rule
  : t.gone ? "refuse (the server no longer lists it)"
  : t.held !== null ? "refuse (its description changed: look at it in the Hub)"
  : !s.writes && t.read_only !== true ? "refuse (allowed, but writes are off)" : "allow");

export async function toolsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(`${s}\n`), err = (s: string): void => void process.stderr.write(`${s}\n`);
  const flags: Record<string, string> = {}, pos: string[] = [];
  let bad: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, m = /^--(key-ref|args|run|writes)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? rest[++i]; if (v === undefined) bad = a; else flags[m[1]!] = v; }
    else if (a === "--yes" || a === "--forget") flags[a.slice(2)] = "1";
    else if (a === "--help" || a === "-h" || a === "help") { out(TOOLS_USAGE); return 0; }
    else if (a.startsWith("--")) bad = a;
    else pos.push(a);
  }
  const [act, name, tool, rule] = pos;
  const usage = (): number => { err(`${bad ? `loki control tools: unexpected ${bad}\n` : ""}${TOOLS_USAGE}`); return 2; };
  if (!act) { out(TOOLS_USAGE); return 0; }
  const want: Record<string, number> = { list: 1, add: 3, rule: 4, test: 2, call: 3, calls: 1, remove: 2 };
  const writes = flags["writes"];
  if (writes !== undefined) want["rule"] = 2;
  if (bad || want[act] !== pos.length || (writes !== undefined ? act !== "rule" || (writes !== "on" && writes !== "off") : act === "rule" && rule !== "allow" && rule !== "refuse") || (flags["forget"] && act !== "remove")) return usage();

  const headers = { ...hubHeaders(env, o.url), "content-type": "application/json" };
  const ask = async (method: string, path: string, body?: unknown): Promise<Body | null> => {
    try {
      const res = await fetch(`${o.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const b = (await res.json().catch(() => ({}))) as Body;
      if (res.ok) return b;
      err(`loki control tools: ${String(b["say"] ?? b["error"] ?? `the Hub answered ${res.status}`)}`);
    } catch { err(`loki control tools: no Hub answered at ${o.url}`); }
    return null;
  };
  const idOf = async (n: string): Promise<string | null> => {
    const b = await ask("GET", "/v1/tools");
    if (!b) return null;
    const s = (b["servers"] as Server[]).find((x) => x.name === n && !x.removed);
    if (!s) err(`loki control tools: no tool server is named ${n}`);
    return s?.id ?? null;
  };
  const said = (b: Body | null): number => { if (!b) return 1; out(String(b["say"] ?? "")); return 0; };

  if (act === "list") {
    const b = await ask("GET", "/v1/tools");
    if (!b) return 1;
    for (const s of (b["servers"] as Server[]).filter((x) => !x.removed)) {
      out(`${s.name}  ${s.address}  [${s.mark}]  ${s.state.replaceAll("_", " ")}, writes ${s.writes ? "on" : "off"}${s.last_test ? `  (${s.last_test})` : ""}`);
      for (const t of s.tools) out(`  ${t.name}  ${effect(s, t)}`);
    }
    return said(b);
  }
  if (act === "add") return said(await ask("PUT", "/v1/tools", { name, address: tool, key_ref: flags["key-ref"] ?? null, ...(flags["yes"] ? { yes: true } : {}) }));
  if (act === "calls") {
    const b = await ask("GET", `/v1/tools/calls${flags["run"] ? `?run=${encodeURIComponent(flags["run"])}` : ""}`);
    if (!b) return 1;
    for (const c of b["calls"] as { at: string; server: string; tool: string; outcome: string; run_id: string | null }[]) out(`${c.at}  ${c.server}  ${c.tool}  ${c.outcome}${c.run_id ? `  run ${c.run_id}` : ""}`);
    return said(b);
  }
  if (act === "call") {
    let args: unknown;
    try { args = JSON.parse(flags["args"] ?? "{}"); } catch { err("loki control tools call: --args is not JSON"); return 2; }
    const b = await ask("POST", `/v1/tools/${encodeURIComponent(name!)}/call`, { tool, args });
    if (!b) return 1;
    if (b["outcome"] !== "allowed") { err(String(b["say"] ?? "")); return 1; }
    out(String(b["text"] ?? ""));
    return 0;
  }
  const id = await idOf(name!);
  if (!id) return 1;
  if (act === "rule") return said(await ask("PUT", `/v1/tools/${id}/rules`, writes !== undefined ? { writes: writes === "on" } : { tool, rule }));
  if (act === "test") {
    const b = await ask("POST", `/v1/tools/${id}/test`, {});
    // the Hub answers a test that failed as done: the server's state says whether it passed
    return said(b) || ((b!["servers"] as Server[]).find((x) => x.id === id)?.state === "working" ? 0 : 1);
  }
  return said(await ask("DELETE", `/v1/tools/${id}${flags["forget"] ? "?forget=1" : ""}`, {}));
}
