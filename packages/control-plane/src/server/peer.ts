// What is on the other end of a loopback connection, and a window of the operating system that asks the person. New file: these are operating system
// process calls, which no server file makes today. The lookup is a filter and the name shown in the question; the person's Allow is the guard.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import type { Context } from "hono";

export type PeerResult = { ok: true; pid: number; program: string } | { ok: false; code: "not_this_machine" | "other_user" | "from_a_run" | "driven" };

/** Programs that carry a connection for someone else: a question from one of them was not asked at this screen. */
const FORWARDERS = new Set(["sshd", "ssh", "socat", "nc", "ncat", "kubectl", "docker-proxy", "nginx", "caddy", "haproxy", "envoy", "cloudflared", "ngrok", "tailscaled"]);
/** The names a run of Loki puts in the environment of what it starts (agent seat, run token). A process that carries one, or has an ancestor that does, was started by a run. */
export const RUN_ENV_NAMES = ["LOKI_AGENT_ID", "LOKI_AGENT_ROLE", "LOKI_AGENT_FOR", "LOKI_AGENT_TOKEN", "LOKI_RUN_TOKEN", "LOKI_RUN_KIND", "LOKI_RUN_OWNER", "LOKI_SESSION_ID"];
const RUN_ENV = new RegExp(`(^|[\\s\\0])(${RUN_ENV_NAMES.join("|")})=`);

/** The programs a session of an agent is. macOS shows no environment for its own programs and for signed apps (a shell, curl, Chrome, Claude Code), so a
 *  request is also refused when one of these, or Loki's own launcher of them (loki internal), is above it. */
const AGENTS = new Set(["claude", "opencode"]);
const SESSION_COMMAND = /(^|[\s/])(loki(\.js|-mode\.js)?|cli\.ts)["']?\s+internal\s/;
/** True when a command line is an agent's: its program, the script an interpreter runs, or Loki's launcher. */
export function isAgentCommand(command: string, program: string): boolean {
  if (AGENTS.has(program.toLowerCase()) || SESSION_COMMAND.test(command)) return true;
  const [first = "", second = ""] = command.trim().split(/\s+/);
  return /^(node|bun|deno|python[\d.]*)$/.test(basename(first)) && AGENTS.has(basename(second).replace(/\.[cm]?js$/, "").toLowerCase());
}

/** The socket peer of a request: address and port (the real connection, never a header). */
const peerAddr = (c: Context): { address: string; port: number } | null => {
  const r = (c.env as { requestIP?: (q: Request) => { address?: string; port?: number } | null } | undefined)?.requestIP?.(c.req.raw);
  return r && typeof r.address === "string" && typeof r.port === "number" ? { address: r.address, port: r.port } : null;
};

const run = async (cmd: string[]): Promise<string> => {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out;
  } catch { return ""; }
};

/** Which program a path or command names: the app of a bundle ("Google Chrome"), else the file name; a helper's suffix is dropped. Safari reaches the
 *  network through a service of the system, so that service is said as Safari. */
export function programName(path: string): string {
  if (/com\.apple\.WebKit\.Networking/.test(path)) return "Safari";
  const app = /\/([^/]+)\.app\//.exec(path)?.[1];
  return (app ?? basename(path.trim())).replace(/ Helper.*$/, "").trim() || "A program";
}

interface Found { pid: number; uid: number }

/** macOS: lsof lists the sockets whose local end is the peer's port; the one with the peer's address is the client's own. */
async function findMac(addr: string, port: number): Promise<Found | null> {
  const out = await run(["lsof", "-nP", `-iTCP:${port}`, "-Fpun"]);
  const here = new Set([`${addr}:${port}`, `[${addr}]:${port}`]);
  let pid = 0, uid = -1;
  for (const line of out.split("\n")) {
    const k = line[0], v = line.slice(1);
    if (k === "p") { pid = Number(v); uid = -1; } else if (k === "u") uid = Number(v);
    else if (k === "n" && pid > 0 && uid >= 0) { const left = v.split("->")[0] ?? ""; if (v.includes("->") && here.has(left)) return { pid, uid }; }
  }
  return null;
}

/** Linux: /proc/net/tcp (and tcp6) hold the socket by its local port and an inode; /proc/<pid>/fd says which process holds the inode. */
function findLinux(port: number): Found | null {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  let inode = "", uid = -1;
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10 || c[3] !== "01") continue; // established only
      const [la, lp] = (c[1] ?? "").split(":"), [, rp] = (c[2] ?? "").split(":");
      if (lp !== hex || rp === hex) continue; // the client's own end has the peer port locally
      if (!/7F$/i.test(la ?? "") && la !== "00000000000000000000000001000000") continue; // a loopback address: 127.x.x.x (little-endian words) or ::1
      inode = c[9] ?? ""; uid = Number(c[7]);
      break;
    }
    if (inode) break;
  }
  if (!inode || inode === "0") return null;
  const want = `socket:[${inode}]`;
  let pids: string[] = [];
  try { pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return null; }
  for (const p of pids) {
    try { for (const fd of readdirSync(`/proc/${p}/fd`)) { try { if (readlinkSync(`/proc/${p}/fd/${fd}`) === want) return { pid: Number(p), uid }; } catch { /* closed */ } } } catch { /* not ours to read */ }
  }
  return null;
}

const parentOf = async (pid: number): Promise<number> => {
  if (process.platform === "linux") { try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); return Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]) || 0; } catch { return 0; } }
  return Number((await run(["ps", "-o", "ppid=", "-p", String(pid)])).trim()) || 0;
};
const envOf = async (pid: number): Promise<string> => {
  if (process.platform === "linux") { try { return readFileSync(`/proc/${pid}/environ`, "utf8"); } catch { return ""; } }
  return run(["ps", "eww", "-o", "command=", "-p", String(pid)]);
};
const programOf = async (pid: number): Promise<string> => {
  if (process.platform === "linux") { try { return programName(readlinkSync(`/proc/${pid}/exe`)); } catch { try { return programName(readFileSync(`/proc/${pid}/comm`, "utf8")); } catch { return "A program"; } } }
  const comm = (await run(["ps", "-o", "comm=", "-p", String(pid)])).trim();
  return comm ? programName(comm) : "A program";
};

/** A browser a program drives instead of a person: started with no window or with its remote control open, or by a driver. */
const DRIVEN = /\s--?(headless|remote-debugging-(port|pipe)|enable-automation|marionette)\b/;
const DRIVERS = new Set(["chromedriver", "geckodriver", "safaridriver", "msedgedriver", "chrome-headless-shell", "headless_shell"]);
/** Command line programs that open a connection and are no browser. */
const NO_BROWSER = /^(curl|wget|https?|xh|node|bun|deno|python[\d.]*|ruby|perl|php|java|go|telnet|openssl)$/i;
export const isDriven = (command: string, program: string): boolean => DRIVERS.has(program.toLowerCase()) || DRIVEN.test(command);

const commandOf = async (pid: number): Promise<string> => {
  if (process.platform === "linux") { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { return ""; } }
  return run(["ps", "ww", "-o", "command=", "-p", String(pid)]);
};

/** What this process and its ancestors are, read one by one; the real ones ask the operating system. */
export interface Above { env: (pid: number) => Promise<string>; parent: (pid: number) => Promise<number>; command: (pid: number) => Promise<string>; program: (pid: number) => Promise<string> }
/** Why nobody at this screen can have asked: this process or an ancestor carries the environment of a run or is a session of an agent (from_a_run), or it is a
 *  browser a program drives or no browser at all (driven). Null: a question may be asked. */
export async function notAPerson(pid: number, os: Above = { env: envOf, parent: parentOf, command: commandOf, program: programOf }): Promise<"from_a_run" | "driven" | null> {
  const seen = new Set<number>();
  let driven = NO_BROWSER.test(await os.program(pid));
  for (let p = pid; p > 1 && !seen.has(p); p = await os.parent(p)) {
    seen.add(p);
    const command = await os.command(p), program = await os.program(p);
    if (RUN_ENV.test(await os.env(p)) || isAgentCommand(command, program)) return "from_a_run";
    driven ||= isDriven(command, program);
  }
  return driven ? "driven" : null;
}

/** The program on the other end of this loopback request, or why a question must not be asked. Not found (another user, a container, another namespace,
 *  a system with no lookup): not_this_machine. Its user is not the Hub's: other_user. It or an ancestor was started by a run: from_a_run. A forwarder: not_this_machine.
 *  A browser a program drives, or a program that is no browser: driven. */
export async function peerOf(c: Context): Promise<PeerResult> {
  const a = peerAddr(c);
  if (!a || !/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(a.address)) return { ok: false, code: "not_this_machine" };
  let found: Found | null = null;
  if (process.platform === "darwin") found = await findMac(a.address.replace(/^::ffff:/, ""), a.port);
  else if (process.platform === "linux") found = findLinux(a.port);
  if (!found) return { ok: false, code: "not_this_machine" };
  if (typeof process.getuid === "function" && found.uid !== process.getuid()) return { ok: false, code: "other_user" };
  const program = await programOf(found.pid);
  if (FORWARDERS.has(program.toLowerCase())) return { ok: false, code: "not_this_machine" };
  const no = await notAPerson(found.pid);
  if (no) return { ok: false, code: no };
  return { ok: true, pid: found.pid, program };
}

// ---- a window of the operating system the Hub process itself opens: no agent session holds this surface ----
const has = async (cmd: string): Promise<boolean> => (await run(["/bin/sh", "-c", `command -v ${cmd}`])).trim() !== "";
let linuxTool: "zenity" | "kdialog" | null | undefined;
const linuxScreen = async (): Promise<"zenity" | "kdialog" | null> => {
  if (linuxTool !== undefined) return linuxTool;
  linuxTool = !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? null : (await has("zenity")) ? "zenity" : (await has("kdialog")) ? "kdialog" : null;
  return linuxTool;
};

/** True when a window can be opened for the person: a display, and osascript (macOS), zenity or kdialog (Linux). */
export async function screenPossible(): Promise<boolean> {
  if (process.platform === "darwin") return !process.env.SSH_CONNECTION && !process.env.SSH_TTY;
  if (process.platform === "linux") return (await linuxScreen()) !== null;
  return false;
}

/** Asks in a window of the operating system with two buttons, "Do not allow" (the default) and "Allow". Resolves true only for Allow. Null when there is
 *  no screen. `stop` closes the window when the question was answered somewhere else. */
export function askOnScreen(text: string, stop?: AbortSignal): Promise<boolean> | null {
  const mac = process.platform === "darwin" && !process.env.SSH_CONNECTION && !process.env.SSH_TTY;
  if (!mac && process.platform !== "linux") return null;
  return (async () => {
    let cmd: string[] | null = null;
    if (mac) cmd = ["osascript", "-e", "on run argv", "-e", 'display dialog (item 1 of argv) with title "Loki Hub" buttons {"Do not allow", "Allow"} default button "Do not allow" cancel button "Do not allow" with icon caution', "-e", "end run", "--", text];
    else {
      const t = await linuxScreen();
      if (t === "zenity") cmd = ["zenity", "--question", "--no-markup", "--title=Loki Hub", `--text=${text}`, "--ok-label=Allow", "--cancel-label=Do not allow", ...((await run(["zenity", "--help-question"])).includes("--default-cancel") ? ["--default-cancel"] : [])];
      else if (t === "kdialog") cmd = ["kdialog", "--title", "Loki Hub", "--yes-label", "Allow", "--no-label", "Do not allow", "--yesno", text];
    }
    if (!cmd) return false;
    try {
      const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      stop?.addEventListener("abort", () => { try { p.kill(); } catch { /* gone */ } }, { once: true });
      const out = await new Response(p.stdout).text(), code = await p.exited;
      return mac ? code === 0 && /button returned:Allow/.test(out) : code === 0;
    } catch { return false; }
  })();
}
