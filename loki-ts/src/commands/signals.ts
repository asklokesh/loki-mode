// loki control signals: send a file of business signals to the Hub, list the proposals, and decide one as a person. New file: no command owned signals.
import { readFileSync } from "node:fs";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";
import { hubHeaders } from "../util/credential_env.ts";

export const SIGNALS_USAGE = `Usage: loki control signals <command>
  send FILE.json|FILE.csv           Send signals to the Hub (a token of the intake role)
  list [--json]                     The proposals, most signals first
  accept ID --repo OWNER/NAME --yes Start the work (a person only). Without --yes the text and the expected cost are shown and nothing starts
  reject ID                         Nothing is started
  withdraw ID                       Take back an accept that has not started, or reopen a rejected proposal
`;

interface Row { id: string; title: string; why: string; state: string; repo: string | null }
const said = (b: Record<string, unknown>, status: number): string => (typeof b["say"] === "string" ? b["say"] : typeof b["error"] === "string" ? b["error"] : status === 0 ? "no Hub answered" : `the Hub answered ${status}`);

export async function signalsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => { process.stdout.write(`${s}\n`); }, fail = (s: string, code = 1): number => { process.stderr.write(`${s}\n`); return code; };
  const [act, arg] = rest;
  const hub = hubOf(o.url, env);
  if (act === "send") {
    if (!arg) return fail(SIGNALS_USAGE, 2);
    let body: string;
    try { body = readFileSync(arg, "utf8"); } catch { return fail(`could not read ${arg}`); }
    try {
      const r = await fetch(`${o.url}/v1/signals`, { method: "POST", headers: { ...hubHeaders(env, o.url), "content-type": arg.toLowerCase().endsWith(".csv") ? "text/csv" : "application/json" }, body });
      const b = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return fail(said(b, r.status));
      out(said(b, r.status));
      return 0;
    } catch { return fail(said({}, 0)); }
  }
  if (act === "list") {
    const r = await hub.call("GET", "/v1/proposals");
    if (r.status !== 200) return fail(said(r.body, r.status));
    if (rest.includes("--json")) { out(JSON.stringify(r.body)); return 0; }
    out(said(r.body, r.status));
    for (const p of (r.body["proposals"] ?? []) as Row[]) out(`${p.id}  ${p.state}  ${p.title}\n    ${p.why}${p.repo ? ` (${p.repo})` : ""}`);
    return 0;
  }
  if (act !== "accept" && act !== "reject" && act !== "withdraw") return fail(SIGNALS_USAGE, 2);
  if (!arg) return fail(SIGNALS_USAGE, 2);
  if (agentSeated(env)) return fail("Only a person can decide a proposal. This is an agent's session.");
  const at = rest.indexOf("--repo"), repo = at >= 0 ? rest[at + 1] : undefined, yes = rest.includes("--yes");
  let seen = "";
  if (act === "accept") {
    if (!repo) return fail("accept needs --repo OWNER/NAME", 2);
    // the text a start hands to a model is printed first; the Hub refuses a yes to any other text
    const shown = await hub.call("POST", `/v1/proposals/${encodeURIComponent(arg)}/decide`, { act, repo });
    if (shown.status !== 200) return fail(said(shown.body, shown.status));
    seen = String(shown.body["seen"] ?? "");
    out(String(shown.body["brief"] ?? ""));
    if (!yes) {
      const c = await hub.call("POST", "/v1/contract", { input: shown.body["brief"], repo });
      const e = c.body["estimate"] as { usd_low: number; usd_high: number } | null | undefined;
      out(e ? `Expected cost: ${e.usd_low.toFixed(2)} to ${e.usd_high.toFixed(2)} USD.` : "No expected cost is known for this repository yet.");
      return fail("Nothing was started. Add --yes to start it.");
    }
  }
  const r = await hub.call("POST", `/v1/proposals/${encodeURIComponent(arg)}/decide`, { act, ...(act === "accept" ? { repo, yes, seen } : {}) });
  if (r.status !== 200) return fail(said(r.body, r.status));
  out(said(r.body, r.status));
  return 0;
}
