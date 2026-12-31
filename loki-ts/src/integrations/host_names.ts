// Which system a code host address is, when its name does not say. New file: no module kept the names a team gives its own servers. A host is named for a
// system in LOKI_CODE_HOSTS ("git.example.com=gitlab,code.example.org=forgejo") or in code-hosts.json under the Loki home (an object of host to system); the
// environment wins. Nothing here talks to the network, and it imports nothing from the engine or the host registry.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanHost, GITHUB } from "../util/code_host.ts";

const SYSTEM = /^[a-z][a-z0-9-]{0,39}$/;
const fileOf = (env: NodeJS.ProcessEnv): string => join(resolve(env["HOME"] || homedir(), ".loki"), "code-hosts.json");

const USER = "(?:[^@/?#\\\\\\s]+@)?", NAME = "[A-Za-z0-9.-]+|\\[[0-9A-Fa-f:.]+\\]", PATH_END = "(.+?)(?:\\.git)?\\/?$";
const WEB = new RegExp(`^(https?)://${USER}((?:${NAME})(?::\\d+)?)/${PATH_END}`, "i"), SSH = new RegExp(`^(?:ssh|git)://${USER}(${NAME})(?::\\d+)?/${PATH_END}`, "i"), SCP = new RegExp(`^[^@/?#\\\\:\\s]+@(${NAME}):(?!/)${PATH_END}`);
/** A remote taken apart the way git takes it apart: the web scheme (https for ssh, whose port is not the web port), the host and the path. Null for a path on this
 *  machine and for an address git and Loki could read differently: a ?, # or \ before the path, or a second @, ends the host for one of them and not for the other. */
export function remoteAddress(remote: string): { scheme: "https" | "http"; host: string; path: string; web: boolean } | null {
  const u = remote.trim(), web = WEB.exec(u), ssh = web ? null : SSH.exec(u) ?? SCP.exec(u);
  if (web) return { scheme: web[1]!.toLowerCase() as "https" | "http", host: web[2]!.toLowerCase(), path: web[3]!, web: true };
  return ssh ? { scheme: "https", host: ssh[1]!.toLowerCase(), path: ssh[2]!, web: false } : null;
}
/** The number of the change this web address names, when it is an https address on the host of this origin and under its path; else null. No network. */
export function changeAt(origin: string, url: string): string | null {
  const at = remoteAddress(origin), v3 = at && (at.host === "ssh.dev.azure.com" || at.host === "vs-ssh.visualstudio.com") ? /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(at.path) : null;
  const a = v3 ? { ...at!, host: "dev.azure.com", path: `${v3[1]}/${v3[2]}/_git/${v3[3]}` } : at;
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  if (!a || u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.host.toLowerCase() !== a.host) return null;
  const path = u.pathname.replace(/\/+$/, ""), under = `/${a.path.replace(/^\/+|\/+$/g, "")}/`;
  if (!path.toLowerCase().startsWith(under.toLowerCase())) return null;
  return /\/(?:-\/merge_requests|pull-requests|pulls|pull|pullrequest)\/(\d{1,9})$/.exec(path)?.[1] ?? null;
}
/** The host (with a port when there is one) of an https, http, ssh or scp-style remote, lowercased; null for a path on this machine or anything else. */
export function hostOf(remote: string): string | null {
  const a = remoteAddress(remote);
  return a ? cleanHost(a.host) : null;
}

/** Every host a team has named, host to system. */
export function hostNames(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (host: unknown, system: unknown): void => {
    const h = typeof host === "string" ? cleanHost(host) : null, s = typeof system === "string" ? system.trim().toLowerCase() : "";
    if (h && h !== GITHUB && SYSTEM.test(s)) out[h] = s; // github.com is known and is never another system, whatever a setting says
  };
  try {
    const j = JSON.parse(readFileSync(fileOf(env), "utf8")) as unknown;
    if (j && typeof j === "object" && !Array.isArray(j)) for (const [h, s] of Object.entries(j)) add(h, s);
  } catch { /* no file, or one that is not readable: nothing is named */ }
  for (const part of (env["LOKI_CODE_HOSTS"] ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i > 0) add(part.slice(0, i), part.slice(i + 1));
  }
  return out;
}

/** The system a team named for this remote's host, else null. */
export function hostSystem(remote: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const h = hostOf(remote);
  return h ? (hostNames(env)[h] ?? null) : null;
}

/** Name a host for a system in code-hosts.json, replacing an earlier name for the same host. Throws a plain sentence when the host or the system is not one. */
export function nameHost(host: string, system: string, env: NodeJS.ProcessEnv = process.env): void {
  const h = cleanHost(host), s = system.trim().toLowerCase();
  if (!h) throw new Error("The host must be a name such as git.example.com, with an optional port: no scheme, user or path.");
  if (h === GITHUB) throw new Error("github.com is known already and cannot be named for another system.");
  if (!SYSTEM.test(s)) throw new Error("The system must be a short lowercase name such as gitlab or forgejo.");
  const file = fileOf(env);
  let have: Record<string, string> = {};
  try { const j = JSON.parse(readFileSync(file, "utf8")) as unknown; if (j && typeof j === "object" && !Array.isArray(j)) have = j as Record<string, string>; } catch { /* a new file */ }
  have[h] = s;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(have, null, 2) + "\n");
  renameSync(tmp, file);
}
