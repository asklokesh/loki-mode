// loki control signals: send a file of business signals to the Hub, list the proposals, decide one as a person, and manage the senders. New file: no command owned signals.
import { readFileSync } from "node:fs";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf } from "./holes.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { repeatedName } from "../util/receipt_signer.ts";

export const SIGNALS_USAGE = `Usage: loki control signals <command>
  send FILE.json|FILE.csv           Send signals to the Hub (a token of the intake role). Needed in each row: id, source, text. Optional: customer, count, at, kind (error, alert, slow or complaint), key, release, state (firing or resolved), measure_name, measure_value, measure_unit
  feedback FILE.json                Submit one consented customer report with kind customer_feedback, consent true,
                                    report_id, repo, incident, release, text and example (wrong_amount, missing_payment or duplicate_payment).
  list [--json]                     The proposals, most signals first
  accept ID --repo OWNER/NAME --yes Start the work (a person only). Without --yes the text and the expected cost are shown and nothing starts
                                    For feedback, preview first and include --seen DIGEST with --yes
  reject ID                         Nothing is started
  withdraw ID                       Take back an accept that has not started, or reopen a rejected proposal
  sources [--json]                  The senders, the address to paste into each, and whether a real delivery came
  source-add KIND NAME --secret ENV_NAME [--repo OWNER/NAME --label LABEL] [--rule "WORDS"]
                                    KIND otlp reads OpenTelemetry logs as JSON; KIND rule reads plain log lines and needs --rule, the words a line must hold. Both take the secret as a bearer token.
                                    Add or change a sender (or paste its secret in the Hub: Settings, Connections, Signals); --repo is the repository its signals are about (an error becomes an incident only with one); --label is for github
  source-test ID                    The Hub posts its own sample (a stand-in pass, no real delivery)
  source-remove ID                  Its address refuses every post
`;

interface Row { feedback?: { incident: string; release: string; team: string; first_decision?: { state: string } }; work?: string; work_run?: string; id: string; title: string; why: string; state: string; repo: string | null }
const said = (b: Record<string, unknown>, status: number): string => (typeof b["say"] === "string" ? b["say"] : typeof b["error"] === "string" ? b["error"] : status === 0 ? "no Hub answered" : `the Hub answered ${status}`);

export async function signalsCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => { process.stdout.write(`${s}\n`); }, fail = (s: string, code = 1): number => { process.stderr.write(`${s}\n`); return code; };
  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) { out(SIGNALS_USAGE); return 0; }
  const [act, arg] = rest;
  const hub = hubOf(o.url, env);
  if (act === "send" || act === "feedback") {
    if (!arg) return fail(SIGNALS_USAGE, 2);
    let body: string;
    try { body = readFileSync(arg, "utf8"); } catch { return fail(`could not read ${arg}`); }
    if (act === "feedback") {
      try {
        const value = JSON.parse(body);
        if (rest.length !== 2 || repeatedName(body) !== null || value?.kind !== "customer_feedback" || value.consent !== true)
          return fail("A consented customer feedback report is required.", 2);
        const { kind, consent, report_id, repo, incident, release, example, text } = value;
        body = JSON.stringify({ kind, consent, report_id, repo, incident, release, example,
          text: typeof text === "string" && text.trim() ? "[redacted]" : "" });
      } catch { return fail("A JSON feedback report is required.", 2); }
    }
    try {
      const r = await fetch(`${o.url}/v1/signals`, { method: "POST", headers: { ...hubHeaders(env, o.url), "content-type": act === "send" && arg.toLowerCase().endsWith(".csv") ? "text/csv" : "application/json" }, body });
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
    for (const p of (r.body["proposals"] ?? []) as Row[]) {
      out(`${p.id}  ${p.state}  ${p.title}\n    ${p.why}${p.repo ? ` (${p.repo})` : ""}`);
      if (p.feedback) {
        out(`    Team ${p.feedback.team}  Incident ${p.feedback.incident}  Release ${p.feedback.release}`);
        if (p.feedback.first_decision) out(`    First decision ${p.feedback.first_decision.state}`);
        if (p.work) out(`    Task ${p.work}  Run ${p.work_run ?? "not recorded"}`);
      }
    }
    return 0;
  }
  if (act === "sources" || act === "source-add" || act === "source-test" || act === "source-remove") {
    if (act !== "sources" && agentSeated(env)) return fail("Only a person can change a signal source. This is an agent's session.");
    const flag = (name: string): string | undefined => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
    if (act === "source-add" && (!arg || !rest[2] || !flag("--secret"))) return fail("source-add needs KIND NAME --secret ENV_NAME", 2);
    if ((act === "source-test" || act === "source-remove") && !arg) return fail(SIGNALS_USAGE, 2);
    const id = encodeURIComponent(arg ?? "");
    const r = act === "sources" ? await hub.call("GET", "/v1/signals/sources")
      : act === "source-add" ? await hub.call("PUT", "/v1/signals/sources", { kind: arg, name: rest[2], secret_ref: flag("--secret"), repo: flag("--repo"), label: flag("--label"), rule: flag("--rule") })
        : act === "source-test" ? await hub.call("POST", `/v1/signals/sources/${id}/test`, {})
          : await hub.call("DELETE", `/v1/signals/sources/${id}`);
    if (r.status !== 200) return fail(said(r.body, r.status));
    if (act === "sources" && rest.includes("--json")) { out(JSON.stringify(r.body)); return 0; }
    const rows = (r.body["sources"] ?? []) as { id: string; kind: string; name: string; address: string; mark: string; removed: boolean; rule?: string | null }[];
    const rule = flag("--rule");
    if (act === "source-add" && rule !== undefined && !rows.some((s) => !s.removed && s.name === rest[2] && s.rule?.trim() === rule.trim())) return fail("This Hub did not keep the rule, so this source reads no line. Nothing else was changed.");
    out(said(r.body, r.status));
    if (act === "sources" || act === "source-add") {
      for (const s of rows) if (!s.removed) out(`${s.id}  ${s.kind}  ${s.name}  ${s.mark}\n    ${s.address}${s.rule ? `\n    words a line must hold: ${s.rule}` : ""}`);
    }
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
    const pos = rest.indexOf("--seen");
    if (arg.startsWith("feedback-") && (!yes || !/^[0-9a-f]{64}$/.test(seen) || pos < 0 || rest[pos + 1] !== seen)) {
      out(String(shown.body["expected"] ?? ""));
      return fail(`Nothing started. Review this example, then repeat with --yes --seen ${seen}`);
    }
    if (!yes) {
      out(String(shown.body["expected"] ?? ""));
      return fail("Nothing was started. Add --yes to start it.");
    }
  }
  const r = await hub.call("POST", `/v1/proposals/${encodeURIComponent(arg)}/decide`, { act, ...(act === "accept" ? { repo, yes, seen } : {}) });
  if (r.status !== 200) return fail(said(r.body, r.status));
  out(said(r.body, r.status));
  return 0;
}
