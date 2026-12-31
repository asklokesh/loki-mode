// Company mode (#997): an organisation's admin lists the model endpoints its code may be sent to, and a run to any other one does not start. New file: the
// Hub keeps the list (packages/control-plane src/db/endpoints.ts) and runner/providers.ts knows where a session's requests go; nothing owned the refusal.
//
// The list is asked for once, when a run starts (e10ext/budget_cap.ts companyStart), and handed down to every process of the run in one variable, so the
// sessions, the judges and the checkers of that run are held to the same list. The last answer is kept on this machine: a Hub that is away does not open
// what an admin closed. This holds people and agents who use Loki as it is; it is not a firewall. Close the network too where that is needed.
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import { tmpPathFor, withFileLockSync, writeExclusiveTmp } from "./atomic.ts";
import { cleanHost, linkLocal } from "./code_host.ts";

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
  if (p === null) delete env[COMPANY_ENV]; // an empty answer is still the organisation's: with it gone, a yes said on this machine would count again
  else env[COMPANY_ENV] = JSON.stringify(p);
}

/** Read, change and replace one of the files under the Loki home, locked and renamed into place: runs that start together must not drop each other's
 *  change, and a torn file reads as no list at all. `next` returns null when there is nothing to write. */
function rewrite(env: Env, f: string, next: () => object | null): void {
  mkdirSync(join(env["HOME"] || homedir(), ".loki"), { recursive: true, mode: 0o700 });
  withFileLockSync(f, () => {
    const v = next(), tmp = tmpPathFor(f);
    if (v === null) return;
    writeExclusiveTmp(tmp, `${JSON.stringify(v, null, 2)}\n`);
    renameSync(tmp, f);
  });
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
/** Keeps what the Hub said for this repository, an empty answer too: with the Hub away it is still what that organisation said last. */
export function keepPolicy(repo: string, p: CompanyPolicy, env: Env = process.env): void {
  rewrite(env, keptFile(env), () => ({ ...keptAll(env), [repo.toLowerCase()]: p }));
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
export const yesKept = (env: Env = process.env): string[] => {
  try {
    const v = (JSON.parse(readFileSync(yesFile(env), "utf8")) as { hosts?: unknown }).hosts;
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string") : [];
  } catch {
    return [];
  }
};
/** True when a person said yes to a stand-in model on this host, or an admin listed the host as an endpoint of this organisation. Under an organisation's
 *  policy only that organisation's list counts; for a person alone (no Hub, or a Hub with no organisation) the file stand-in-yes.json under the Loki home counts too. */
export function saidYesIn(p: CompanyPolicy | null, host: string, fileHosts: readonly string[] = []): boolean {
  const h = host.trim().toLowerCase();
  if (h === "") return false;
  return (!p?.org && listed(h, fileHosts)) || (p !== null && (listed(h, p.stand_in_yes ?? []) || (p.hosts !== null && listed(h, p.hosts))));
}
export const saidYesFor = (host: string, env: Env = process.env): boolean => saidYesIn(policyOf(env), host, yesKept(env));
/** Why a yes to this host is refused, or null. */
export const noYesTo = (host: string): string | null => (cleanRule(host) === null ? "host must be a host name such as llm.example.com, with a port when only that port is meant: no scheme, user or path" : linkLocal(host) ? `${host} is an address of the machine itself, where a cloud keeps its keys: no model is there, so no yes is kept for it` : null);
/** Records a person's yes on this machine, for a machine with no Hub, or takes it back. */
export function sayYes(host: string, env: Env = process.env, said = true): void {
  const why = said ? noYesTo(host) : null, h = cleanRule(host);
  if (why !== null || h === null) throw new Error(why ?? `${host.slice(0, 100)} is not a host name`);
  rewrite(env, yesFile(env), () => {
    const all = yesKept(env);
    return all.includes(h) === said ? null : { hosts: said ? [...all, h] : all.filter((x) => x !== h) };
  });
}
