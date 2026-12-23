// loki control chat: who is matched, the connection test and whether the door is on. New file: no command owned team chat. Every line printed is the Hub's.
import { hubHeaders } from "../util/credential_env.ts";

const USAGE = `Usage: loki control chat <command>
  people [--json]   The chat users matched to people of this Hub (match them in the Hub, under Settings)
  test [--json]     Ask the configured chat system who the bot is; it says stand-in or real
  door [--json]     The mode, the secret names, the signed address and whether a real system was tested (set them in the Hub, under Settings)
  manifest          The app description to paste into the chat system
  status [--json]   Whether the chat door is on and which adapter it uses
`;

export async function chatCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const json = rest.includes("--json"), args = rest.filter((a) => a !== "--json"), act = args[0];
  if (args.length !== 1 || !["people", "test", "status", "door", "manifest"].includes(act!)) { process.stderr.write(USAGE); return 2; }
  const path = act === "test" ? "/v1/chat/test" : act === "door" || act === "manifest" ? "/v1/chat/door" : "/v1/chat/people";
  let status = 0, body: Record<string, unknown> = {};
  try {
    const r = await fetch(`${o.url}${path}`, { method: act === "test" ? "POST" : "GET", headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, ...(act === "test" ? { body: "{}" } : {}) });
    status = r.status;
    body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  } catch { process.stderr.write(`loki control chat ${act}: nothing answered at ${o.url}\n`); return 1; }
  if (status !== 200) { process.stderr.write(`loki control chat ${act}: ${String(body["error"] ?? `HTTP ${status}`)}\n`); return 1; }
  if (json) { process.stdout.write(`${JSON.stringify(body)}\n`); return 0; }
  if (act === "manifest") { process.stdout.write(String(body["manifest"] ?? "")); return 0; }
  process.stdout.write(`${String(body["say"] ?? "")}\n`);
  if (act === "door") for (const k of ["mode", "signing_ref", "token_ref", "app_token_ref", "bot_name", "address", "last_test", "mark"]) process.stdout.write(`${k}  ${String(body[k] ?? "-")}\n`);
  if (act === "people") for (const p of (body["people"] ?? []) as { chat_user: string; person: string; by: string }[]) process.stdout.write(`${p.chat_user}  ${p.person}  (matched by ${p.by})\n`);
  if (act === "test") for (const c of (body["checks"] ?? []) as { name: string; result: string; why: string }[]) process.stdout.write(`${c.result}  ${c.name}${c.why ? `: ${c.why}` : ""}\n`);
  return act === "test" && (body["checks"] as { result: string }[] | undefined)?.some((c) => c.result === "fail") ? 1 : 0;
}
