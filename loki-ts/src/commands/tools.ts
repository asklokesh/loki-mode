// loki control tools: a company's tool servers behind the Hub's door. Every command asks the Hub; the key stays there. `call` is how a session
// reaches a tool, with the run token it already holds. New file: no command owns a customer's tool server.
import { hubHeaders } from "../util/credential_env.ts";

export const TOOLS_USAGE = `Usage: loki control tools <command>
  list                                          The tool servers, their tools and each rule
  add <name> <address> [--key-ref NAME] [--yes] Add a server (an admin). --key-ref names the secret on the Hub, never the value. --yes agrees to another host
  rule <name> <tool> allow|refuse               Set the rule for one tool (a tool with no rule is refused)
  test <name>                                   List the server's tools and keep the result
  call <name> <tool> --args JSON                Call a tool from a run; the rule decides
  calls [--run ID]                              The calls that were made
  remove <name>                                 Take a server away (it can be restored in the Hub)
`;

type Body = Record<string, unknown>;
type Server = { id: string; name: string; address: string; removed: boolean; last_test: string | null; mark: string; tools: { name: string; rule: string }[] };

export async function toolsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(`${s}\n`), err = (s: string): void => void process.stderr.write(`${s}\n`);
  const flags: Record<string, string> = {}, pos: string[] = [];
  let bad: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, m = /^--(key-ref|args|run)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? rest[++i]; if (v === undefined) bad = a; else flags[m[1]!] = v; }
    else if (a === "--yes") flags["yes"] = "1";
    else if (a === "--help" || a === "-h" || a === "help") { out(TOOLS_USAGE); return 0; }
    else if (a.startsWith("--")) bad = a;
    else pos.push(a);
  }
  const [act, name, tool, rule] = pos;
  const usage = (): number => { err(`${bad ? `loki control tools: unexpected ${bad}\n` : ""}${TOOLS_USAGE}`); return 2; };
  if (!act) { out(TOOLS_USAGE); return 0; }
  const want: Record<string, number> = { list: 1, add: 3, rule: 4, test: 2, call: 3, calls: 1, remove: 2 };
  if (bad || want[act] !== pos.length || (act === "rule" && rule !== "allow" && rule !== "refuse")) return usage();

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
      out(`${s.name}  ${s.address}  [${s.mark}]${s.last_test ? `  (${s.last_test})` : ""}`);
      for (const t of s.tools) out(`  ${t.rule.padEnd(7)} ${t.name}`);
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
  if (act === "rule") return said(await ask("PUT", `/v1/tools/${id}/rules`, { tool, rule }));
  if (act === "test") return said(await ask("POST", `/v1/tools/${id}/test`, {}));
  return said(await ask("DELETE", `/v1/tools/${id}`, {}));
}
