// loki control chat: who is matched, the connection test and whether the door is on. New file: no command owned team chat. Every line printed is the Hub's.
import { hubHeaders } from "../util/credential_env.ts";

const USAGE = `Usage: loki control chat <command>
  people [--json]   The chat users matched to people of this Hub
  match <chat user> <person> [--json]   Match a chat user to a person, named by id, email or name
  unmatch <chat user> [--json]          Remove a match, so that chat user can ask and start nothing
  test [--json]     Ask the configured chat system who the bot is; it says stand-in or real
  door [--json]     What to do next, the mode, whether each key is here, and the seven steps (paste the keys in the Hub: Settings, Connections, Chat)
  manifest          The app description to paste into the chat system
  status [--json]   Whether the chat door is on and which adapter it uses
`;

export async function chatCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const json = rest.includes("--json"), args = rest.filter((a) => a !== "--json"), act = args[0];
  const takes = act === "match" ? 3 : act === "unmatch" ? 2 : 1;
  if (args.length !== takes || !["people", "match", "unmatch", "test", "status", "door", "manifest"].includes(act!)) { process.stderr.write(USAGE); return 2; }
  const path = act === "test" ? "/v1/chat/test" : act === "door" || act === "manifest" ? "/v1/chat/door" : "/v1/chat/people";
  const method = act === "test" ? "POST" : act === "match" ? "PUT" : act === "unmatch" ? "DELETE" : "GET";
  const sent = act === "test" ? {} : takes > 1 ? { chat_user: args[1], ...(act === "match" ? { person: args[2] } : {}) } : null;
  let status = 0, body: Record<string, unknown> = {};
  try {
    const r = await fetch(`${o.url}${path}`, { method, headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, ...(sent ? { body: JSON.stringify(sent) } : {}) });
    status = r.status;
    body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  } catch { process.stderr.write(`loki control chat ${act}: nothing answered at ${o.url}\n`); return 1; }
  if (status !== 200) { process.stderr.write(`loki control chat ${act}: ${String(body["error"] ?? `HTTP ${status}`)}\n`); return 1; }
  if (json) { process.stdout.write(`${JSON.stringify(body)}\n`); return 0; }
  if (act === "manifest") { process.stdout.write(String(body["manifest"] ?? "")); return 0; }
  process.stdout.write(`${String(body["say"] ?? "")}\n`);
  if (act === "door") {
    for (const k of ["mode", "bot_name", "address", "last_test", "mark"]) process.stdout.write(`${k}  ${String(body[k] ?? "-")}\n`);
    for (const k of (body["keys"] ?? []) as { label: string; from: string }[]) process.stdout.write(`${k.label}  ${k.from}\n`);
    ((body["steps"] ?? []) as string[]).forEach((x, i) => process.stdout.write(`${i + 1}. ${x}\n`));
  }
  if (act === "people" || act === "match" || act === "unmatch") for (const p of (body["people"] ?? []) as { chat_user: string; person: string; by: string }[]) process.stdout.write(`${p.chat_user}  ${p.person}  (matched by ${p.by})\n`);
  if (act === "test") for (const c of (body["checks"] ?? []) as { name: string; result: string; why: string }[]) process.stdout.write(`${c.result}  ${c.name}${c.why ? `: ${c.why}` : ""}\n`);
  return act === "test" && (body["checks"] as { result: string }[] | undefined)?.some((c) => c.result === "fail") ? 1 : 0;
}
