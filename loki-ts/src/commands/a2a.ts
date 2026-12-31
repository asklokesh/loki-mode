// loki control a2a card|tasks|cancel ID: what other platforms' agents see and sent. New file: no command speaks for the A2A door.
import { usdText } from "../measures/compute.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";

export const A2A_USAGE = `Usage: loki control a2a <command>
  card         The agent card another platform reads
  tasks        The tasks other agents sent, who called and where each stands
  cancel ID    Cancel a task and stop its work
  callers                  The services that may start work, with limit and spent
  caller-add NAME USD      Let a service start work, up to this many dollars in all
  caller-remove NAME       The service may no longer start work
`;

export async function a2aCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const [verb, id, limit] = rest;
  const add = verb === "caller-add" && !!id && !!limit, remove = verb === "caller-remove" && !!id, cancel = verb === "cancel" && !!id;
  if (verb !== "card" && verb !== "tasks" && verb !== "callers" && !cancel && !add && !remove) { process.stderr.write(A2A_USAGE); return 2; }
  if ((add || remove) && agentSeated(env)) {
    process.stderr.write("Only a person names the services that may start work. This is an agent's session.\n");
    return 1;
  }
  const path = cancel ? "/v1/a2a" : remove ? `/v1/a2a/callers/${encodeURIComponent(id!)}` : add || verb === "callers" ? "/v1/a2a/callers" : `/v1/a2a/${verb}`;
  const send = cancel ? { jsonrpc: "2.0", id: 1, method: "CancelTask", params: { id } } : add ? { caller: id, limit_usd: limit } : null;
  let status = 0, body: Record<string, unknown> = {};
  try {
    const r = await fetch(`${o.url}${path}`, {
      method: cancel ? "POST" : add ? "PUT" : remove ? "DELETE" : "GET",
      headers: { ...hubHeaders(env, o.url), "content-type": "application/json" },
      ...(send ? { body: JSON.stringify(send) } : {}),
    });
    status = r.status;
    const got = (await r.json().catch(() => null)) as unknown;
    body = got && typeof got === "object" ? (got as Record<string, unknown>) : { error: `what answered at ${o.url} is not a Loki Hub (HTTP ${status})` };
  } catch (e) { body = { error: `nothing answered at ${o.url} (${e instanceof Error ? e.message : String(e)})` }; }
  const err = body["error"] as string | { message?: string } | undefined;
  if (status !== 200 || err) { process.stderr.write(`loki control a2a: ${typeof err === "string" ? err : err?.message ?? `HTTP ${status}`}\n`); return 1; }
  if (cancel) process.stdout.write(`Cancelled ${id}.\n`);
  else if (verb === "card") process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  else if (add || remove || verb === "callers") {
    process.stdout.write(`${String(body["say"] ?? "")}\n`);
    if (verb === "callers") for (const x of (body["callers"] as { caller: string; limit_usd: string; spent_usd: string; removed: boolean }[] | undefined) ?? []) if (!x.removed) process.stdout.write(`${x.caller}  limit ${usdText(Number(x.limit_usd))}  spent ${usdText(Number(x.spent_usd))}\n`);
  }
  else {
    process.stdout.write(`${String(body["say"] ?? "")}\n`);
    for (const t of (body["tasks"] as { id: string; caller: string; state: string; text: string }[] | undefined) ?? []) process.stdout.write(`${t.id}  ${t.state}  ${t.caller}  ${t.text.replace(/\s+/g, " ").slice(0, 80)}\n`);
  }
  return 0;
}
