// Which system a code host address is, when its name does not say. New file: no module kept the names a team gives its own servers. A host is named for a
// system in LOKI_CODE_HOSTS ("git.example.com=gitlab,code.example.org=forgejo") or in code-hosts.json under the Loki home (an object of host to system); the
// environment wins. Nothing here talks to the network, and it imports nothing from the engine or the host registry.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanHost } from "../util/code_host.ts";

const SYSTEM = /^[a-z][a-z0-9-]{0,39}$/;
const fileOf = (env: NodeJS.ProcessEnv): string => join(resolve(env["HOME"] || homedir(), ".loki"), "code-hosts.json");

/** The host (with a port when there is one) of an https, http, ssh or scp-style remote, lowercased; null for a path on this machine or anything else. */
export function hostOf(remote: string): string | null {
  const u = remote.trim();
  const web = /^https?:\/\/(?:[^@/]+@)?([^/]+)\//i.exec(u);
  if (web) return cleanHost(web[1]!);
  const ssh = /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//i.exec(u); // the port of an ssh address is not the web port
  if (ssh) return cleanHost(ssh[1]!);
  const scp = /^[A-Za-z0-9._-]+@([^/:]+):[^/]/.exec(u);
  return scp ? cleanHost(scp[1]!) : null;
}

/** Every host a team has named, host to system. */
export function hostNames(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (host: unknown, system: unknown): void => {
    const h = typeof host === "string" ? cleanHost(host) : null, s = typeof system === "string" ? system.trim().toLowerCase() : "";
    if (h && SYSTEM.test(s)) out[h] = s;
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
