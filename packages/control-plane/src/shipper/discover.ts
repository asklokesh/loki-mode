// C2 CP-DEFAULT: find a running local Control Plane (docs/v10/CONTROL-PLANE.md section 6). Reads
// ~/.loki/control/instance.json; returns its url only when the pid is alive and /health answers service=loki-control
// within 300 ms. Never starts a server, never throws. LOKI_CONTROL=0 disables discovery.
import { hubUrl } from "../../../../loki-ts/src/util/credential_env.ts";
import { safeGit } from "../../../../loki-ts/src/util/safe_git.ts";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { sourceId } from "./ship.ts";
import { registryRepos } from "./watch.ts";

export const instancePath = (env: NodeJS.ProcessEnv): string => join(env.HOME || homedir(), ".loki", "control", "instance.json");

/** #743: the dashboard service's own state beside a record: instance.json -> service.json, instance.throwaway.json -> service.throwaway.json. */
export const servicePath = (recordPath: string): string => join(dirname(recordPath), basename(recordPath).replace(/^instance(\.throwaway)?\.json$/, "service$1.json"));

/** A user stop (kept until the next real start), a give-up after too many crashes, the recent restarts, a respawn the wrapper is waiting on, and a
 *  replacement that announced itself (so its SIGTERM is not read as a user stop). Every field is optional on disk; readService fills the gaps. */
export interface ServiceState {
  stopped: { at: string; by: string } | null;
  failed: { at: string; reason: string } | null;
  restarts: { at: string; exit: number | null; signal: string | null; requested?: boolean }[];
  pending?: { at: string; pid: number } | null;
  replacing?: string | null;
  /** the packaged install that last ran the Hub; it outlives instance.json, which a stop removes */
  install_path?: string | null;
}

export function readService(file: string): ServiceState {
  let r: Partial<ServiceState> = {};
  try { const j = JSON.parse(readFileSync(file, "utf8")) as unknown; if (j && typeof j === "object" && !Array.isArray(j)) r = j as Partial<ServiceState>; } catch { /* none yet, or unreadable: the empty state */ }
  const obj = (v: unknown): boolean => !!v && typeof v === "object" && !Array.isArray(v);
  return {
    stopped: obj(r.stopped) ? r.stopped! : null,
    failed: obj(r.failed) ? r.failed! : null,
    restarts: Array.isArray(r.restarts) ? r.restarts.filter(obj).slice(-20) : [],
    pending: obj(r.pending) ? r.pending! : null,
    replacing: typeof r.replacing === "string" ? r.replacing : null,
    ...(typeof r.install_path === "string" ? { install_path: r.install_path } : {}),
  };
}

/** Merges `patch` into the file's state and writes it atomically (temp file, rename), mode 0600. Never throws; false when it could not write. */
export function writeService(file: string, patch: Partial<ServiceState> | ((s: ServiceState) => Partial<ServiceState>)): boolean {
  try {
    const cur = readService(file), next = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
    next.restarts = (next.restarts ?? []).slice(-20);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return true;
  } catch { return false; }
}

export interface DiscoverOpts { fetchImpl?: typeof fetch | undefined; alive?: ((pid: number) => boolean) | undefined }

const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function isLoopbackHttp(u: string): boolean {
  try { const p = new URL(u); return p.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(p.hostname); } catch { return false; }
}

export interface LocalRepo { sourceId: string; realpath: string; name: string }

/** Local repo discovery for the server: its own repo plus every registered project (existing directories only). Purely local; nothing here comes from /v1/ingest. */
export function discoverLocalRepos(repoDir: string, env: NodeJS.ProcessEnv = process.env): LocalRepo[] {
  const out = new Map<string, LocalRepo>();
  for (const dir of [repoDir, ...registryRepos(env)]) {
    try {
      const real = realpathSync(dir);
      if (!statSync(real).isDirectory()) continue;
      const id = sourceId(real);
      if (!out.has(id)) out.set(id, { sourceId: id, realpath: real, name: basename(real) });
    } catch { /* a vanished or unreadable path is simply not a repo */ }
  }
  return [...out.values()];
}

/** HUB-ACTIONS: the Hub that spawned this run puts its own loopback URL here (spawn.ts hubEnv), so the run ships to the Hub the click came from,
 *  not to whichever Hub instance.json names. It is a discovered URL, not an operator-named one: no runner identity is reported to it. */
export const HUB_URL_ENV = "LOKI_CONTROL_HUB_URL";
export async function discoverControlUrl(env: NodeJS.ProcessEnv, o: DiscoverOpts = {}): Promise<string | null> {
  if (env.LOKI_CONTROL === "0") return null;
  if (env.LOKI_CONTROL_URL) return hubUrl(env, env.LOKI_CONTROL_URL);
  const parent = (env[HUB_URL_ENV] ?? "").trim().replace(/\/+$/, "");
  if (parent && isLoopbackHttp(parent)) {
    try {
      const h = (await (await (o.fetchImpl ?? fetch)(`${parent}/health`, { signal: AbortSignal.timeout(300) })).json()) as { service?: string };
      if (h.service === "loki-control") return parent;
    } catch { /* that Hub is gone: fall back to the one instance.json names */ }
  }
  try {
    const inst = JSON.parse(readFileSync(instancePath(env), "utf8")) as { pid?: unknown; url?: unknown };
    if (!Number.isInteger(inst.pid) || typeof inst.url !== "string" || !(o.alive ?? isAlive)(inst.pid as number)) return null;
    if (!isLoopbackHttp(inst.url)) return null; // a planted instance.json must never redirect events off this machine
    const url = inst.url.replace(/\/+$/, "");
    const h = (await (await (o.fetchImpl ?? fetch)(`${url}/health`, { signal: AbortSignal.timeout(300) })).json()) as { service?: string };
    return h.service === "loki-control" ? url : null;
  } catch { return null; }
}

/** The page where everything waiting on a person is answered (ui/src/lib/router.ts), as a message outside the Hub links to it. */
export const NEEDS_PAGE = "#needs/answer";
/** That page's address for a message to chat or a tracker: at the address people open the Hub on when one is set, else at the Hub this process reports to.
 *  Null when there is no Hub: a message then carries no link rather than one that opens nothing. */
export async function needsYouLink(env: NodeJS.ProcessEnv, o: DiscoverOpts = {}): Promise<string | null> {
  if (env.LOKI_CONTROL === "0") return null;
  const open = (env.LOKI_CONTROL_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  const at = /^https?:\/\//.test(open) ? open : await discoverControlUrl(env, o);
  return at ? `${at}/${NEEDS_PAGE}` : null;
}

// P0 guard: auto-discovery must never ship a throwaway or fixture repo to a developer's live Control Plane. An explicit
// LOKI_CONTROL_URL is an operator decision and is never filtered. LOKI_CONTROL_ALLOW_TMP=1 lets a sandboxed harness
// (its own HOME and its own server, repos under the temp dir) exercise discovery on purpose.
const FIXTURE_REPO = /(^|[/:])acme\/widget(\.git)?\/?$/i;
const FIXED_TMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

export function isThrowawayPath(repoDir: string, tmpRoots: string[] = [real(tmpdir()), ...FIXED_TMP_ROOTS]): boolean {
  const p = real(repoDir), raw = resolve(repoDir);
  return tmpRoots.some((r) => under(p, r) || under(raw, r) || under(p, real(r)));
}

/** A reason when a discovered (non-explicit) Control Plane must not receive this repo's events, else null. */
export function discoveryRefusal(repoDir: string, originUrl: string | null, env: NodeJS.ProcessEnv = process.env, tmpRoots?: string[]): string | null {
  if (env.LOKI_CONTROL_ALLOW_TMP === "1") return null;
  if (isThrowawayPath(repoDir, tmpRoots)) return "repo is under the OS temp dir";
  if (originUrl && FIXTURE_REPO.test(originUrl.trim())) return "origin is the fixture repo acme/widget";
  if (FIXTURE_REPO.test(`${basename(dirname(repoDir))}/${basename(repoDir)}`)) return "repo name is the fixture acme/widget";
  return null;
}

/** The repo's origin url (env is threaded so the spawn never inherits ambient state), or null. */
export function gitOrigin(repoDir: string, env: NodeJS.ProcessEnv): string | null {
  try { return safeGit(repoDir, ["config", "--get", "remote.origin.url"], { env }).trim() || null; } catch { return null; }
}
