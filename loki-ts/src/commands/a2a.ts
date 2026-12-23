// loki control a2a card|tasks|cancel ID: what other platforms' agents see and sent. New file: no command speaks for the A2A door.
import { hubHeaders } from "../util/credential_env.ts";

export const A2A_USAGE = `Usage: loki control a2a <command>
  card         The agent card another platform reads
  tasks        The tasks other agents sent, who called and where each stands
  cancel ID    Cancel a task and stop its work
`;

export async function a2aCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const [verb, id] = rest;
  if (verb !== "card" && verb !== "tasks" && !(verb === "cancel" && id)) { process.stderr.write(A2A_USAGE); return 2; }
  const cancel = verb === "cancel";
  let status = 0, body: Record<string, unknown> = {};
  try {
    const r = await fetch(`${o.url}${cancel ? "/v1/a2a" : `/v1/a2a/${verb}`}`, {
      method: cancel ? "POST" : "GET",
      headers: { ...hubHeaders(env, o.url), "content-type": "application/json" },
      ...(cancel ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "CancelTask", params: { id } }) } : {}),
    });
    status = r.status;
    body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (e) { body = { error: e instanceof Error ? e.message : String(e) }; }
  const err = body["error"] as string | { message?: string } | undefined;
  if (status !== 200 || err) { process.stderr.write(`loki control a2a: ${typeof err === "string" ? err : err?.message ?? (status ? `HTTP ${status}` : `nothing answered at ${o.url}`)}\n`); return 1; }
  if (cancel) process.stdout.write(`Cancelled ${id}.\n`);
  else if (verb === "card") process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  else {
    process.stdout.write(`${String(body["say"] ?? "")}\n`);
    for (const t of (body["tasks"] as { id: string; caller: string; state: string; text: string }[] | undefined) ?? []) process.stdout.write(`${t.id}  ${t.state}  ${t.caller}  ${t.text.replace(/\s+/g, " ").slice(0, 80)}\n`);
  }
  return 0;
}
