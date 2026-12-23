// The body of `loki dashboard share --away`: new file, so the carrier's words stay out of commands/control.ts, which passes to it.
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { ensureControlPlane, type HubCmdDeps } from "./control.ts";

const USAGE = `Usage: loki dashboard share --away --through '<command with {port}>' [--address https://name]
       loki dashboard share --away off

Makes this Hub reachable from outside your network through a program you choose. Loki puts this computer's network port in {port},
runs the command without a shell and takes the first https address it prints, or the one you give with --address.
When sharing uses a certificate the port speaks https, so your program must connect with https.
`;

interface Shared { away?: { url: string | null; state: "unset" | "on" | "waiting" | "stopped" } }

export async function awayCmd(args: string[], env: NodeJS.ProcessEnv, d: HubCmdDeps = {}): Promise<number> {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  const nap = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const bad = (m: string): number => { err(`loki dashboard share: ${m}\n${USAGE}`); return 2; };
  if (args.includes("--help") || args.includes("-h")) { out(USAGE); return 0; }
  let through: string | undefined, address: string | undefined, off = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, v = args[i + 1];
    if (a === "--away") { if (v === "off") { off = true; i++; } continue; }
    if (a !== "--through" && a !== "--address") return bad(`unexpected argument '${a}'`);
    if (v === undefined || v.startsWith("--")) return bad(`${a} needs a value`);
    i++;
    if (a === "--through") through = v; else address = v;
  }
  if (!off && !through) return bad("--away needs --through, or off");
  if (off && (through || address)) return bad("off takes nothing else");
  if (agentSeated(env)) { err("loki dashboard share: a person does this; an agent's session cannot\n"); return 1; }
  const f = d.fetchImpl ?? fetch;
  try {
    const url = d.url ?? (await ensureControlPlane(env, { cwd: process.cwd() })).url;
    const call = (method: string, path: string, body?: unknown) => f(`${url}${path}`, { method, headers: { ...hubHeaders(env, url), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
    const refused = async (res: Response): Promise<number> => {
      const why = ((await res.json().catch(() => ({}))) as { error?: unknown }).error;
      err(`loki dashboard share: the Hub answered HTTP ${res.status}${why ? `: ${String(why)}` : ""}\n`);
      return 1;
    };
    const put = await call("PUT", "/v1/share", off ? { away: "off" } : { on: true, away: { through, ...(address ? { address } : {}) } });
    if (!put.ok) return await refused(put);
    if (off) { out("The away address is off.\n"); return 0; }
    if (((await put.json()) as { restarting?: boolean }).restarting) out("Loki Hub restarts to open the port the carrier uses.\n");
    let said = false, stopped = 0;
    for (;;) {
      let s: Shared | null = null;
      try { const res = await call("GET", "/v1/share"); if (res.ok) s = (await res.json()) as Shared; } catch { /* restarting */ }
      if (s?.away?.state === "on") break;
      // a few reads in a row: a Hub that has just restarted starts the carrier a moment after it answers
      stopped = s?.away?.state === "stopped" ? stopped + 1 : 0;
      if (stopped >= 5) { err("loki dashboard share: the carrier is not running. See Settings, This Hub, Audit log. If sharing was just turned on, restart the Hub: loki dashboard stop, then loki dashboard\n"); return 1; }
      if (!said) { said = true; out("Waiting for the carrier to print its address. Ctrl-C stops waiting here; the carrier goes on.\n"); }
      await nap(1000);
    }
    const res = await call("POST", "/v1/share/link", {});
    if (!res.ok) return await refused(res);
    const { away } = (await res.json()) as { away?: { url: string; link: string } };
    if (!away) { err("loki dashboard share: the carrier stopped before a link was made\n"); return 1; }
    out(`This Hub is reachable away from home at ${away.url}\nOpen this link on your phone once. It works once, for ten minutes, and signs the phone in as the owner, so do not share it:\n  ${away.link}\nSettings only the owner changes at this computer stay at home.\nTurn it off: loki dashboard share --away off\n`);
    return 0;
  } catch (e) { err(`loki dashboard share: ${(e as Error).message}\n`); return 1; }
}
