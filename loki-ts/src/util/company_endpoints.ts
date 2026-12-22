// Company mode (#997): an organisation's admin lists the model endpoints its code may be sent to, and a run to any other one does not start. New file: the
// Hub keeps the list (packages/control-plane src/db/endpoints.ts) and runner/providers.ts knows where a session's requests go; nothing owned the refusal.
//
// The list is asked for once, when a run starts (e10ext/budget_cap.ts companyStart), and handed down to every process of the run in one variable, so the
// sessions, the judges and the checkers of that run are held to the same list. The last answer is kept on this machine: a Hub that is away does not open
// what an admin closed. This holds people and agents who use Loki as it is; it is not a firewall. Close the network too where that is needed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import { cleanHost } from "./code_host.ts";

/** Set by the start of a run for its own processes, never by a person: the start always writes or removes it. */
export const COMPANY_ENV = "_LOKI_COMPANY_ENDPOINTS";
/** A checker model counts as calibrated from this many wrong changes with none of them read as VERIFIED, under the label definitions in use. */
export const CALIBRATION_WRONG_CASES = 60;

type Env = Record<string, string | undefined>;

export interface CheckerCount {
  model: string;
  label_version: number;
  wrong_cases: number;
  wrong_verified: number;
  source: string;
}
export interface CompanyPolicy {
  org: string;
  /** The hosts code may be sent to; null: no list, every endpoint. */
  hosts: string[] | null;
  checkers: CheckerCount[];
  /** The hosts a person of this organisation said a stand-in model may take over on. Absent: none. */
  stand_in_yes?: string[];
}

export const passes = (c: CheckerCount): boolean => c.wrong_cases >= CALIBRATION_WRONG_CASES && c.wrong_verified === 0 && c.label_version === LABEL_DEFINITION_VERSION;

/** A host an admin may list: a host name, or "*." and the end of one ("*.models.example.com") for every host under it. Null for anything else. */
export function cleanRule(v: string): string | null {
  const t = v.trim();
  const end = t.startsWith("*.") ? cleanHost(t.slice(2)) : null;
  return t.startsWith("*.") ? (end?.includes(".") ? `*.${end}` : null) : cleanHost(t); // "*.com" would list the world
}

/** What a Hub answered, or null when it is not a policy this version can read. */
export function readPolicy(v: unknown): CompanyPolicy | null {
  const p = (v ?? {}) as Partial<CompanyPolicy>;
  if (typeof p.org !== "string") return null;
  const hosts = Array.isArray(p.hosts) ? p.hosts.filter((h): h is string => typeof h === "string" && cleanRule(h) !== null) : null;
  const checkers = Array.isArray(p.checkers) ? p.checkers.filter((c) => typeof c?.model === "string" && Number.isInteger(c.wrong_cases) && Number.isInteger(c.wrong_verified) && Number.isInteger(c.label_version)) : [];
  const yes = Array.isArray(p.stand_in_yes) ? p.stand_in_yes.filter((h): h is string => typeof h === "string" && cleanRule(h) !== null) : [];
  return { org: p.org, hosts, checkers, ...(yes.length ? { stand_in_yes: yes } : {}) };
}

export function policyOf(env: Env = process.env): CompanyPolicy | null {
  try {
    return readPolicy(JSON.parse(env[COMPANY_ENV] ?? "null"));
  } catch {
    return null;
  }
}
export function setPolicy(env: Env, p: CompanyPolicy | null): void {
  if (p === null || (p.hosts === null && p.checkers.length === 0 && !p.stand_in_yes?.length)) delete env[COMPANY_ENV];
  else env[COMPANY_ENV] = JSON.stringify(p);
}

// ---- the last answer, kept per repository ----
const keptFile = (env: Env): string => join(env["HOME"] || homedir(), ".loki", "company-endpoints.json");
function keptAll(env: Env): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(keptFile(env), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}
export const keptPolicy = (repo: string, env: Env = process.env): CompanyPolicy | null => readPolicy(keptAll(env)[repo.toLowerCase()]);
/** Keeps what the Hub said for this repository; "no list" forgets it. */
export function keepPolicy(repo: string, p: CompanyPolicy, env: Env = process.env): void {
  const all = keptAll(env);
  const key = repo.toLowerCase();
  if (p.hosts === null && !(key in all)) return;
  if (p.hosts === null) delete all[key];
  else all[key] = p;
  mkdirSync(join(env["HOME"] || homedir(), ".loki"), { recursive: true, mode: 0o700 });
  writeFileSync(keptFile(env), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}

// ---- the refusal ----
/** This machine by one name, whatever a container or a setting calls it. */
const here = (h: string): string => h.replace(/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?=:|$)/, "localhost");
/** `endpoint` is host:port, or a host alone when its port is not known. A listed host with no port means every port of it, and "*." every host under it. */
export function listed(endpoint: string, hosts: readonly string[]): boolean {
  const at = here(endpoint.toLowerCase());
  const host = at.replace(/:\d+$/, "");
  return hosts.map((h) => here(h.toLowerCase())).some((h) => (h.startsWith("*.") ? at.endsWith(h.slice(1)) || host.endsWith(h.slice(1)) : h === at || h === host || (h === `${host}:443` && at === host)));
}
/** One line saying why code may not go to this endpoint, or null when it may. "" is an endpoint Loki could not name: with a list, that is a refusal. */
export function endpointRefusal(endpoint: string, env: Env = process.env): string | null {
  const p = policyOf(env);
  if (!p?.hosts) return null;
  if (endpoint !== "" && listed(endpoint, p.hosts)) return null;
  const allowed = p.hosts.length > 0 ? p.hosts.join(", ") : "none";
  return endpoint === "" ? `${p.org} sends code to listed endpoints only (${allowed}), and Loki cannot tell which endpoint this model uses` : `${endpoint.replace(/:443$/, "")} is not an endpoint ${p.org} sends code to; an admin listed: ${allowed}`;
}

// ---- the checker's own model ----
/** Why the models that checked this change are not known to be good checkers, or null: Loki's own checker models, or a count that passed. */
export function uncalibrated(models: readonly string[], isOwn: (model: string) => boolean, env: Env = process.env): string | null {
  const counts = policyOf(env)?.checkers ?? [];
  const open = [...new Set(models)].filter((m) => m !== "" && !isOwn(m) && !counts.some((c) => c.model === m && passes(c)));
  if (open.length === 0) return null;
  return `checker model not calibrated: ${open.join(", ")} has no held-out count of ${CALIBRATION_WRONG_CASES} wrong changes with none read as VERIFIED`;
}

// ---- who may step in ----
const yesFile = (env: Env): string => join(env["HOME"] || homedir(), ".loki", "stand-in-yes.json");
const yesKept = (env: Env): string[] => {
  try {
    const v = (JSON.parse(readFileSync(yesFile(env), "utf8")) as { hosts?: unknown }).hosts;
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string") : [];
  } catch {
    return [];
  }
};
/** True when a person said yes to a stand-in model on this host, or an admin listed the host as an endpoint of this organisation. Under an organisation's
 *  policy only that organisation's list counts; with no policy (a machine with no Hub) the file stand-in-yes.json under the Loki home does. */
export function saidYesIn(p: CompanyPolicy | null, host: string, fileHosts: readonly string[] = []): boolean {
  const h = host.trim().toLowerCase();
  if (h === "") return false;
  return p ? listed(h, p.stand_in_yes ?? []) || (p.hosts !== null && listed(h, p.hosts)) : listed(h, fileHosts);
}
export const saidYesFor = (host: string, env: Env = process.env): boolean => { const p = policyOf(env); return saidYesIn(p, host, p ? [] : yesKept(env)); };
/** Records a person's yes on this machine, for a machine with no Hub. */
export function sayYes(host: string, env: Env = process.env): void {
  const h = cleanRule(host);
  if (h === null) throw new Error(`${host.slice(0, 100)} is not a host name`);
  const all = yesKept(env);
  if (all.some((x) => x === h)) return;
  mkdirSync(join(env["HOME"] || homedir(), ".loki"), { recursive: true, mode: 0o700 });
  writeFileSync(yesFile(env), `${JSON.stringify({ hosts: [...all, h] }, null, 2)}\n`, { mode: 0o600 });
}
