// loki control estate: what version each repository is on, and the rules that stand. New file: the estate command body has no other owner.
// The files are read here, from each checkout; the Hub keeps and judges (routes/estate.ts).
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { agentSeated } from "../util/agent_identity.ts";
import { estateOf } from "../wide/estate.ts";
import { hubOf, repoNameOf } from "./holes.ts";

export const ESTATE_USAGE = `Usage: loki control estate <command>
  scan <dir>...              Read the versions each checkout declares and give them to the Hub
                             For a checkout that no runner scans for known holes
  show [--json]              The rules, who complies, and each repository's facts
  rule add <key> <version>   This at least that version, for example: rule add runtime:node 20
  rule remove <id>           Remove a rule
  start <rule id>            Open the change in every repository below the rule
`;

interface Answer {
  say: string;
  rules: { repos?: string[]; shown?: string; can?: { start: boolean }; id: string; key: string; version: string; yes: number; no: number; not_read: number; ask: string }[];
  rows: { repo: string; facts: { key: string; value: string; evidence: string }[] }[];
}

export async function estateCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s);
  const err = (s: string): void => void process.stderr.write(s);
  const usage = (): number => { err(ESTATE_USAGE); return 2; };
  const [act, ...more] = rest;
  if (!act || act === "help" || rest.includes("--help") || rest.includes("-h")) { out(ESTATE_USAGE); return 0; }
  const hub = hubOf(o.url, env);
  const fail = (r: { status: number; body: Record<string, unknown> }): number => {
    err(`loki control estate ${act}: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  };
  const change = async (method: string, path: string, body: unknown): Promise<number> => {
    const r = await hub.call(method, path, body);
    if (r.status !== 200) return fail(r);
    out(`${String(r.body["say"] ?? "Done.")}\n`);
    return 0;
  };

  if (act === "scan") {
    if (more.length === 0 || more.some((a) => a.startsWith("--"))) return usage();
    let code = 0;
    for (const dir of more.map((d) => resolve(d))) {
      let isDir = false;
      try { isDir = statSync(dir).isDirectory(); } catch { /* said below */ }
      if (!isDir) { err(`loki control estate scan: ${dir} is not a folder\n`); code = 1; continue; }
      code = (await change("PUT", "/v1/estate", { repo: repoNameOf(dir, env), facts: estateOf(dir) })) || code;
    }
    return code;
  }
  if (act === "rule") {
    const [what, a, b] = more;
    if (!((what === "add" && more.length === 3) || (what === "remove" && more.length === 2))) return usage();
    if (agentSeated(env)) { err("loki control estate rule: a person does this; an agent's session cannot\n"); return 1; }
    return what === "add" ? change("PUT", "/v1/estate/rules", { key: a, version: b }) : change("DELETE", `/v1/estate/rules/${encodeURIComponent(a!)}`, {});
  }
  if (act === "start") {
    const [id] = more;
    if (!id || more.length !== 1) return usage();
    if (agentSeated(env)) { err("loki control estate start: a person does this; an agent's session cannot\n"); return 1; }
    const got = await hub.call("GET", "/v1/estate");
    if (got.status !== 200) return fail(got);
    const rule = (got.body as unknown as Answer).rules.find((x) => x.id === id);
    if (!rule) { err("loki control estate start: there is no such rule\n"); return 1; }
    if (!rule.repos?.length) { err("loki control estate start: every repository read so far meets this rule\n"); return 1; }
    if (rule.can?.start === false) { err("loki control estate start: your sign-in cannot start work for this rule\n"); return 1; }
    out(`${rule.ask}\n`);
    return change("POST", `/v1/estate/rules/${encodeURIComponent(id)}/start`, { yes: true, shown: rule.shown });
  }
  if (act !== "show" || more.some((a) => a !== "--json")) return usage();
  const r = await hub.call("GET", "/v1/estate");
  if (r.status !== 200) return fail(r);
  if (more.includes("--json")) { out(`${JSON.stringify(r.body)}\n`); return 0; }
  const v = r.body as unknown as Answer;
  out(`${v.say}\n`);
  for (const x of v.rules) out(`${x.id}  ${x.key} at least ${x.version}: ${x.yes} yes, ${x.no} no, ${x.not_read} not read\n  ${x.ask}\n`);
  for (const x of v.rows) {
    out(`${x.repo}\n`);
    for (const f of x.facts) out(`  ${f.key}  ${f.value}  (${f.evidence})\n`);
    if (!x.facts.length) out("  no version read\n");
  }
  return 0;
}
