// `loki control serve|backfill|status` (D56 Loki Control Plane, on by default, LOKI_CONTROL=0 turns it off).
// serve runs the bundled service (packages/control-plane/dist/server.js, or the TypeScript source in a checkout) on
// 127.0.0.1. backfill ships .loki/runs through the same shipper the live hook uses. status probes /health.
import { usdText } from "../measures/compute.ts";
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { homedir, hostname, uptime, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discoveryRefusal, gitOrigin, HUB_URL_ENV, instancePath, isLoopbackHttp, isThrowawayPath, readService, servicePath, writeService, type ServiceState } from "../../../packages/control-plane/src/shipper/discover.ts";
import { ingestAndWatch } from "../../../packages/control-plane/src/shipper/watch.ts";
import { backfill } from "../../../packages/control-plane/src/shipper/backfill.ts";
import { isPgUrl, openCurrentReadOnly, openDb, openReadOnly, postgresRefusal, storeLabel, storeRefusal } from "../../../packages/control-plane/src/db/migrate.ts";
import { recordAction } from "../../../packages/control-plane/src/server/audit.ts";
import { listSinks, putSink, removeSink } from "../../../packages/control-plane/src/server/audit_stream.ts";
import { compareOutbound, exportLines, goalTrailLines, isFormat, isGoalId, outboundLines } from "../../../packages/control-plane/src/server/audit_export.ts";
import { copyStore } from "../../../packages/control-plane/src/db/pg.ts";
import { parseBefore, pruneRuns, type PruneFilter } from "../../../packages/control-plane/src/db/prune.ts";
import { ensureOwnerTenant, pinnedElsewhere, runTenancyCommand, tenancyOn, TENANCY_USAGE, tokenExpired } from "../../../packages/control-plane/src/db/tenancy.ts";
import { absoluteEntries, installRoot } from "../util/paths.ts";
import { parseOnce, signedRecordProblem } from "../util/receipt_signer.ts";
import { createPublicKey, randomBytes, type KeyObject } from "node:crypto";
import { suggestWord } from "../cli/registry.ts";
import { registeredCheckouts, repoRecord, withGate } from "../util/repo_record.ts";
import { folderLockPath, inContainer, processStartTime, runLockOn } from "../util/run_pid.ts";
export { inContainer };
import { noProgressRounds } from "../engine10/types.ts";
import { atomicWriteJson, atomicWriteText } from "../util/atomic.ts";
import { safeGit } from "../util/safe_git.ts";
import { hubHeaders, namedHub, hubRecord, hubRecordFile, hubShareFile, hubToken, hubTokenFile, hubUrl, keptToken } from "../util/credential_env.ts";
import { hubOwner } from "../util/run_identity.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { openLink, openPage } from "../../../packages/control-plane/src/server/auth.ts";
import { queueSettings, setQueueSettings } from "../../../packages/control-plane/src/server/routes/queue.ts";
const REPO_ROOT = installRoot(); // the Hub belongs to the install, never to the kept copy a run works from (util/engine_copy.ts)

const CONTROL_SUBCOMMANDS = ["serve", "open", "backfill", "prune", "copy", "audit", "stop", "status", "unattended", "runners", "notify", "jobs", "holes", "chat", "playbooks", "tools", "signals", "book", "a2a", "env", "train", "backlog", "preview", "estate", "teams", "numbers", "events", "share", "service", "link", "connect", "backup", "restore", "setup", "drill", "upgrade-preview", "leave", "help"] as const;

export const DEFAULT_PORT = 47821;
/** The port the Hub binds when none is chosen. LOKI_CONTROL_DEFAULT_PORT moves it for tests only (a test must never probe 47821); unlike
 *  LOKI_CONTROL_PORT it keeps the default's rules: one Hub per database, the running one is used, nothing moves to a random port. */
export const defaultPort = (env: NodeJS.ProcessEnv): number => { const v = env.LOKI_CONTROL_DEFAULT_PORT ?? ""; return /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 ? Number(v) : DEFAULT_PORT; };
/** The server exits with this code when its port is taken (packages/control-plane/src/server/serve.ts): the wrapper reports it, never a crash. */
export const PORT_IN_USE_EXIT = 3;
export const OFF_LINE = "loki control is off (LOKI_CONTROL=0). Unset it to turn the Control Plane back on.";

const HELP = `Usage: loki control <command> [options]   (on by default; LOKI_CONTROL=0 turns it off)

Commands:
  serve [--port N] [--db STORE]  Run the control plane + UI on 127.0.0.1 (default port ${DEFAULT_PORT}, 0 = any free port). One per
                                 database: when it already runs, its URL is printed. It never moves to another port by itself
  open [--no-open]               Open the dashboard in your browser and print its URL; starts it first when needed (also: loki dashboard)
  serve, stop, open --from-source
                                 From a source checkout: act on this machine's Hub even when it belongs to another installed Loki
                                 (left alone by default; LOKI_CONTROL_FROM_SOURCE=1 does the same)
  backfill [DIR]                 Ship DIR/.loki/runs (default: current directory) to the control plane
  prune --repo OWNER/NAME | --before ISO_DATE [--dry-run] [--db PATH]
                                 Delete matching runs, their events and orphaned sources (works with the server up or down)
  audit export [--since ISO_DATE] [--format jsonl|csv] [--org ID] [--db STORE]
                                 Runs (who or what started each, from a terminal or a job, and the kind of login), actions through the Hub
                                 and policy decisions, oldest first, for your own tools (also: loki audit export)
  audit export --outbound --org ID --db FILE --since ISO_DATE --until ISO_DATE --network-log FILE --allowlist FILE
                                 Compare scoped network counts locally. Missing evidence and differences exit 1.
  notify test [--channel NAME] [--json]
                                 Send a test notice through each channel that is set (webhook, email, slack, teams, desktop); exit 0 only when one arrived and none failed
  audit stream add NAME --to https://...|syslog+tls://HOST:PORT | list | remove NAME
                                 Send the same records to your security team's system as they come (also: loki audit stream)
  audit check FILE [--pubkey PEM]
                                 Check the signature of a saved access statement and print its counts (run as: loki control audit check)
  copy --to postgres://USER@HOST/DB [--db PATH]
                                 Copy this Hub's file store into an empty Postgres database, for a team, with the Hub stopped (every row, in one step,
                                 counted afterwards); the file keeps every row and is left stopped, so its queue and jobs do not start twice
  stop                           Stop the running control plane (PID from ~/.loki/control/instance.json, verified via /health); it stays
                                 down until the next \`loki start\` or \`loki dashboard\` (also: loki dashboard stop)
  status [--json]                Show whether the control plane is reachable, how many runs it holds, a stop or a give-up, and recent
                                 restarts (--json: one JSON object)
  tenancy <command> [--db PATH]  Organisations, users, roles and API tokens in the control plane store
                                 (\`loki control tenancy help\` lists the commands; LOKI_TENANCY=0 turns them off)
  share [--phone] [--port N] [--name HOST]... [--cert FILE --key FILE] | off | status
                                 Open this Hub to your network (a second address, a sign-in page for everyone who is not on this computer),
                                 print the addresses, or close it again; --phone: over https, with a one-time link that signs your phone in
                                 as the owner (also: loki dashboard share)
  service install [--share] | uninstall | status
                                 Keep the Hub running all the time: a LaunchAgent on macOS, a systemd user service on Linux. Prints the
                                 set-up link (also: loki dashboard service)
  link [--setup] | --phone       Print a new one-time owner link for this computer's Hub: for set-up, for a phone, and when nothing else lets you in
  connect ADDRESS | off          Make this computer use the Hub at ADDRESS as you: shows a code, you press Connect in the Hub (also: loki dashboard connect)
  unattended <install|uninstall|status|resume>
                                 Opt-in login helper: open programs that should be running continue after a reboot, logout or
                                 closed terminal (\`loki control unattended help\`). Works with LOKI_CONTROL=0 too
  jobs list | on NAME | off NAME | run NAME | move [--json]
                                 The recurring jobs of this Hub (work that starts by itself): when each starts, how it is doing and why, its last
                                 start, cost and pace, the same sentences the Hub shows. on and off start and stop one, run starts it once now;
                                 move turns the old schedules of this folder into jobs, which are off until you turn them on
  jobs add NAME --when "every day at 02:00" --what "<owner/repo#12, or the task in words>" [--owner NAME] [--stand-in NAME]
                                 Make a recurring job in this repository (loki/jobs/NAME.json) and turn it on
  holes scan | list | fix | decide KEY ... | rule | report [--json]
                                 The known holes in the dependency files: scan and list need no Hub; fix, decide, rule and report use the Hub's records
                                 (\`loki control holes help\`)
  holes import <file.sarif> --repo R | imported | fix-imported KEY... --yes
                                 Findings of other scanners: bring them in, list them, start fixes
  chat people | match <chat user> <person> | unmatch <chat user> | test | status | door | manifest
                                 Who in chat is which person, how the chat door is connected, and whether it answers
  playbooks list | save <run> [--name NAME] | write <name> <file> | run <name> --repo R --goal G --yes | remove <name> | restore <name>
                                 Saved ways of doing a piece of work
  tools list | add <name> <address> [--key-ref NAME] | rule <name> <tool> allow|refuse | rule <name> --writes on|off | test <name> | call <name> <tool> --args JSON | calls [--run ID] | remove <name> [--forget]
                                 The company's tools that runs may call
  signals feedback FILE.json        Propose a follow-up for a consented payment incident report
  signals send <file.json|file.csv> | list | accept ID --repo R --yes | reject ID | withdraw ID
  signals sources | source-add KIND NAME --secret ENV [--repo R --label L] [--yes] | source-test ID | source-remove ID
                                 Signals from other systems and the proposals made from them
  book make [--yes] [--go-on] | show | save <file> | edit <paragraph> <file> | start ID --yes | drop ID   [--repo R]
                                 The book of a repository
  a2a card | tasks | cancel ID | callers | caller-add NAME USD | caller-remove NAME
                                 Work other agents ask this Hub for, and the services that may start work inside a limit
  env save <dir> [--repo R] | list | open <repo> | forget <repo> | keep on|off
                                 Saved set-up environments, one per repository
  train list [--repo R]          Work waiting behind other work that touches the same files
  backlog sort <repo> | show <repo> | take <repo> --per-day N [--groups ready] | take off <repo>
                                 The open issues of a repository, sorted into groups, and how many ready ones Loki may start a day
  preview up [<dir>] [--work ID] [--commit SHA] | list | down <id>
                                 The change of a piece of work, running from a clean copy with its own data, to look at and point at
  estate scan <dir>... | show | rule add <key> <version> | rule remove <id> | start <rule id>
                                 What your repositories are built on, and the standing rules they are held to
  teams pools | pool set <team> <usd> --owner P | pool remove <team>
                                 A monthly money pool per team
  numbers source add <name> <address> [--key-ref N] | watch <repo> <query> [--work ID] [--window MIN] | read <id> | list
                                 A number read before and after a change
  events out set <address> [--secret-ref N] | test | tail | off
                                 Send this Hub's events to another system
  events stations list | add <name> <address> --secret-ref N | test <id> | remove <id>
                                 Your own steps: each is asked about an open change and may hold it
  backup <file> [--with-keys]    Copy this Hub's store to a file, with its checksum, the names of the kept keys, and <file>.files (receipts, logs, pictures, proof pages)
  backup <file> --files-only     The <file>.files folder alone, also for a Hub on a database server
  backup <file> --check          Offline: check a copy and its files against their checksums
  restore <file>                 Put such a copy back, with the Hub stopped; the store it replaces is kept aside
  restore --loaded               After loading a database server dump: end its sign-ins and hold its queue
  drill [--db PATH]              Rehearse a lost worker and a stale approval on throwaway work (asks first)
  upgrade-preview [--db STORE] [--json]
                                 List the migrations this version would apply and the backup step; changes nothing
  leave [export|verify|delete|uninstall] [--export FILE] [--db STORE] [--json]
                                 Check each step of leaving; deletes nothing (docs/leaving.md)
  setup [me|team|company] [--yes] | --undo
                                 Turn on the parts that fit you after one yes, with what each uses; --undo puts the last set-up back
  runners keys | trust <runner-id> <kid> | revoke <runner-id> <kid>
                                 The receipt keys Hub runners reported (runner, key id, claimed, trusted or revoked); trust or revoke one
                                 with the owner token. A program run with --hub counts a remote part only under a trusted key
  stop --goal ID [--reason TEXT] [--fleet]
                                 Stop one goal: its record here and its driver run; with --fleet its runners at the Hub too. Other goals go on
  stop --all --fleet [--reason TEXT]
                                 The same, then the Hub this machine is connected to stops every runner and box (and this machine's boxes);
                                 \`stop --fleet --org ID\`, \`--run ID\` stop less; \`--fleet --lift STOP_ID\` lifts one (a person only)
  stop --all                     The kill switch (same as loki stop --all): mark every registered open program stopped, set the stop
                                 marker the unattended helper checks first, and stop every live Loki 10 run in the registered checkouts
                                 (works with LOKI_CONTROL=0 too; undo the marker: loki control unattended resume)

The control plane URL comes from LOKI_CONTROL_URL, else http://127.0.0.1:\${LOKI_CONTROL_PORT:-${DEFAULT_PORT}}.
Runs on this machine ship to a running control plane automatically (~/.loki/control/instance.json); LOKI_CONTROL_URL overrides.
\`loki start\` brings the dashboard up when none is running and keeps it up while the run lasts; a server that crashes is started again
(1, 2, 4, 8, 16 s apart; after 5 crashes in 10 minutes it stays down and \`loki control status\` says why). A stop is kept until the next
\`loki start\` or \`loki dashboard\`. LOKI_CONTROL_AUTOSTART=0: loki start leaves the dashboard alone. LOKI_CONTROL_RESTART_MAX=N: crashes
allowed per 10 minutes (0 = never restart).
`;

const baseUrl = (env: NodeJS.ProcessEnv): string => hubUrl(env, env.LOKI_CONTROL_URL || `http://127.0.0.1:${env.LOKI_CONTROL_PORT || DEFAULT_PORT}`);

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** A value flag that is present but has no value (end of args, or the next token is another flag) must fail, never fall back to a default. */
function missingValue(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  return i >= 0 && (args[i + 1] === undefined || args[i + 1]!.startsWith("--"));
}

/** The bun a Hub is started with: the one on PATH, else the one this process runs on (an npm install whose only bun is the bundled one). */
export const hubBun = (env: NodeJS.ProcessEnv = process.env): string => (Bun.which("bun", { PATH: env.PATH ?? "" }) ? "bun" : process.execPath);

function serverCmd(): string[] | null {
  const bundled = join(REPO_ROOT, "packages/control-plane/dist/server.js");
  if (existsSync(bundled)) return [hubBun(), ...SAFE_BUN_FLAGS, bundled];
  const src = join(REPO_ROOT, "packages/control-plane/src/server/serve.ts");
  // --install=fallback: a checkout whose packages/control-plane has no node_modules still resolves hono and drizzle-orm. Bare
  // auto-install switches OFF as soon as ANY ancestor has a node_modules (CI's repo-root npm install), which killed serve on Linux.
  return existsSync(src) ? [hubBun(), ...SAFE_BUN_FLAGS, "--install=fallback", "run", src] : null;
}

const sendSignal = (pid: number, sig: NodeJS.Signals): void => { process.kill(pid, sig); };
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const installedVersion = (): string => { try { return readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim() || "unknown"; } catch { return "unknown"; } };

/** FC-26: a Control Plane left running across an upgrade keeps serving the old code, and one whose install was deleted keeps answering /health
 *  while every page fails. Reads the PID that CP recorded in instance.json (never a name or pattern match), and when /health still answers as
 *  loki-control and the server is stale (staleReason: install gone, dashboard page gone, or another version), SIGTERMs that one PID (the serve
 *  wrapper, which stops its child) and waits for it to exit. Returns the stopped PID or null. */
export async function restartStaleControlPlane(env: NodeJS.ProcessEnv, current: string = installedVersion(), opts: StaleOpts = {}): Promise<number | null> {
  if (!mayOwnHub(env, false, opts).ok) return null; // a checkout never retires the Hub of another install
  const alive = opts.alive ?? pidAlive;
  let inst: { pid?: unknown; url?: unknown; version?: unknown; install_path?: unknown; state_file?: unknown };
  try { inst = JSON.parse(readFileSync(recordFile(env, opts), "utf8")); } catch { return null; }
  if (!Number.isInteger(inst.pid) || (inst.pid as number) <= 1 || (inst.pid as number) === process.pid || typeof inst.url !== "string") return null;
  const pid = inst.pid as number;
  if (!alive(pid)) return null;
  const h = await healthOf(inst.url, 3000, opts.fetchImpl);
  if (!h) return null; // nothing answers as loki-control there: the recorded pid now belongs to something else
  if (!keeperMatches(h, pid)) { process.stderr.write(`loki control: not replacing pid ${pid}: the recorded PID is not this dashboard's (it reports ${h.keeper_pid})\n`); return null; }
  const why = staleReason(h, inst, current, opts);
  if (!why) return null;
  return (await stopStale(pid, why, opts, stateFileOf(inst, recordFile(env, opts)))) ? pid : null;
}

export interface Health { service?: string; pid?: number; version?: string; install_path?: string; /** the database file (owner only; servers before the one-Hub-per-database change do not report it) */ db?: string | null; ui?: boolean; /** #743: the serve wrapper that owns this server (null: not started by loki) */ keeper_pid?: number | null; supervised?: boolean }
export interface StaleOpts { alive?: (pid: number) => boolean; waitMs?: number; fetchImpl?: typeof fetch; /** does this path exist (tests) */ exists?: (p: string) => boolean; /** this install has a built dashboard page (tests) */ ownUi?: boolean; /** this install lives in a throwaway path (tests) */ throwaway?: boolean; /** false: never stop a stale server here (a keep-alive tick only starts one when none is alive) */ replace?: boolean; /** sends the one signal (tests record it) */ kill?: (pid: number, sig: NodeJS.Signals) => void }
const UI_INDEX = "packages/control-plane/ui/dist/index.html";

/** An install in a temp directory (a test or CI install, a fixture). LOKI_CONTROL_THROWAWAY_INSTALL=1 says so for any install (it only makes this one more careful). */
export const isThrowawayInstall = (env: NodeJS.ProcessEnv): boolean => env.LOKI_CONTROL_THROWAWAY_INSTALL === "1" || isThrowawayPath(REPO_ROOT);

/** The record this install reads, writes and acts on: ~/.loki/control/instance.json. The one exception: an install in a throwaway path, while
 *  instance.json names a live process of ANOTHER install (the person's real dashboard), uses instance.throwaway.json beside it. So a test or CI
 *  install of another version never stops that dashboard and never rewrites its record: it starts its own on a free port, finds it
 *  again through its own record, and `control stop` from it stops only its own. (The mirror image of a stale server being reused: a throwaway
 *  install must not be able to take the real one down.) */
export function recordFile(env: NodeJS.ProcessEnv, o: { alive?: (pid: number) => boolean; throwaway?: boolean } = {}): string {
  const main = instancePath(env);
  if (!(o.throwaway ?? isThrowawayInstall(env))) return main;
  try {
    const r = JSON.parse(readFileSync(main, "utf8")) as { pid?: unknown; install_path?: unknown };
    if (Number.isInteger(r.pid) && (r.pid as number) > 1 && r.pid !== process.pid && typeof r.install_path === "string" && r.install_path !== REPO_ROOT && (o.alive ?? pidAlive)(r.pid as number)) return join(dirname(main), "instance.throwaway.json");
  } catch { /* no record, or not one of ours to judge: the usual file */ }
  return main;
}

/** This install is a source checkout (a git work tree), not a packaged install. The clone docs/alternative-installations.md makes, at the skill path itself, is an install. */
export const isSourceCheckout = (root: string = REPO_ROOT, exists: (p: string) => boolean = existsSync, home: string = homedir()): boolean => {
  let real = home; try { real = realpathSync(home); } catch { /* no such home: as given */ }
  return exists(join(root, ".git")) && ![home, real].some((h) => root === join(h, ".claude", "skills", "loki-mode"));
};

/** The install path the Hub record of this machine names, when it is not this install and still exists; else null. With no record (a stop removes it) the packaged
 *  install that ran the Hub last (service.json) is named. (`file` is for a caller that already chose a record.) */
export function hubOfAnotherInstall(env: NodeJS.ProcessEnv, o: { exists?: (p: string) => boolean; file?: string } = {}): string | null {
  let p: unknown = null;
  try { p = (JSON.parse(readFileSync(o.file ?? instancePath(env), "utf8")) as { install_path?: unknown }).install_path; } catch { if (o.file === undefined) p = readService(join(dirname(instancePath(env)), "service.json")).install_path; }
  return typeof p === "string" && p !== REPO_ROOT && (o.exists ?? existsSync)(p) ? p : null;
}

/** From a source checkout, while the Hub of this machine belongs to another install, Loki uses a live Hub and nothing more. By name
 *  (LOKI_CONTROL_FROM_SOURCE=1 or --from-source) a checkout runs a Hub as before. A machine with no other install recorded is as before. */
export function mayOwnHub(env: NodeJS.ProcessEnv, byName: boolean, o: { exists?: (p: string) => boolean; root?: string } = {}): { ok: true } | { ok: false; say: string } {
  if (byName || env.LOKI_CONTROL_FROM_SOURCE === "1" || !isSourceCheckout(o.root, o.exists, env.HOME || homedir())) return { ok: true };
  const other = hubOfAnotherInstall(env, o);
  return other === null ? { ok: true } : { ok: false, say: `This is a source checkout, and the Hub on this machine belongs to the Loki installed at ${other}, so it is left alone. To run a Hub from here, add --from-source.` };
}
const FROM_SOURCE = "--from-source";

/** The URL in a record file when its process is alive, the URL is loopback http and /health answers there as a Control Plane; else null. */
async function recordedUrl(file: string, o: StaleOpts): Promise<string | null> {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; url?: unknown };
    if (!Number.isInteger(r.pid) || typeof r.url !== "string" || !(o.alive ?? pidAlive)(r.pid as number) || !isLoopbackHttp(r.url)) return null; // a planted record must never point off this machine
    const u = r.url.replace(/\/+$/, "");
    return (await healthOf(u, 300, o.fetchImpl)) ? u : null;
  } catch { return null; }
}

/** The Hub of this computer that started this command: the address it gave, else the recorded one. A press on a phone gives none. */
const startingHub = async (env: NodeJS.ProcessEnv): Promise<string | null> => env[HUB_URL_ENV] ?? (await recordedUrl(recordFile(env), {}));

/** /health of a Control Plane, or null when nothing answers there as one. */
async function healthOf(url: string, ms: number, f: typeof fetch = fetch): Promise<Health | null> {
  try { const h = (await (await f(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(ms) })).json()) as Health; return h && h.service === "loki-control" ? h : null; } catch { return null; }
}

/** Why a running Control Plane must not serve this install, or null when it may. A server answers /health from memory long after the install it was
 *  started from is gone, so an answer alone proves nothing. Three checks: the install it runs from still exists; that install still holds the
 *  dashboard page (unless this install has none either, a checkout with no UI build); and it runs this install's version, so a person who upgraded
 *  is not served by the old server. `recorded` is its instance.json entry (the install root), when there is one. */
export function staleReason(h: Health, recorded: { install_path?: unknown; version?: unknown } | null, current: string, o: StaleOpts = {}): string | null {
  const exists = o.exists ?? existsSync;
  const rootOf = (p: string): string => { const i = p.indexOf("/packages/control-plane/"); return i > 0 ? p.slice(0, i) : p; };
  const root = typeof recorded?.install_path === "string" && recorded.install_path ? recorded.install_path : typeof h.install_path === "string" && h.install_path ? rootOf(h.install_path) : null;
  if (root && !exists(root)) return `it was started from an install that no longer exists (${root})`;
  const ui = typeof h.ui === "boolean" ? h.ui : root ? exists(join(root, UI_INDEX)) : true; // a server from before `ui` was reported is checked on disk
  if (!ui && (o.ownUi ?? exists(join(REPO_ROOT, UI_INDEX)))) return `its install${root ? ` (${root})` : ""} no longer holds the dashboard page`;
  const running = typeof h.version === "string" ? h.version : typeof recorded?.version === "string" ? recorded.version : "unknown";
  return running === current ? null : `it is out of date (running ${running}, installed ${current})`;
}

/** #743: a server from 11.199.0 on reports the serve wrapper that owns it. When it does, that PID must be the recorded one before anything is
 *  signalled (a wrapper killed with SIGKILL could leave a record naming a reused PID). A server from before reports none and is judged as before. */
const keeperMatches = (h: Health, pid: number): boolean => typeof h.keeper_pid !== "number" || h.keeper_pid === pid;

/** The service state file a record's wrapper writes: the record names it (same directory, one of the two known names), else the one beside it. */
export function stateFileOf(rec: { state_file?: unknown } | null, recPath: string): string {
  const f = rec?.state_file;
  return typeof f === "string" && dirname(f) === dirname(recPath) && ["service.json", "service.throwaway.json"].includes(basename(f)) ? f : servicePath(recPath);
}

/** This install's own service state (stop record, give-up, restarts): service.json, or service.throwaway.json for a throwaway install. Chosen by
 *  the install alone, never by recordFile, which falls back to the main record whenever the real dashboard is down: a test install's stop or
 *  start must never set or clear the person's own stop. */
export const serviceFile = (env: NodeJS.ProcessEnv, o: { throwaway?: boolean } = {}): string => join(dirname(instancePath(env)), (o.throwaway ?? isThrowawayInstall(env)) ? "service.throwaway.json" : "service.json");

/** Clears a user stop and a give-up (an explicit start: loki start, loki dashboard, control open or serve, the o key). Writes only when one is set. */
export function clearStop(env: NodeJS.ProcessEnv, o: { throwaway?: boolean } = {}): void {
  const f = serviceFile(env, o), s = readService(f);
  if (s.stopped || s.failed) writeService(f, { stopped: null, failed: null });
}

/** The person asked for the dashboard or its API: LOKI_DASHBOARD=true, which the container wrappers (`loki docker start --api`,
 *  `loki sandbox`, docker/docker-compose.yml) set. The default (unset) is not an ask. */
export const dashboardAsked = (env: NodeJS.ProcessEnv): boolean => env.LOKI_DASHBOARD === "true";

/** Where a generated container token lives: the run's own .loki, never the image and never stdout. */
export const CONTAINER_TOKEN_REL = join(".loki", "dashboard", "control-token");

export interface PublishPlan { host: string; tokenFile: string; publicUrl: string | null }

/** How `loki control serve` binds. Null (loopback, as everywhere outside a container) unless all hold: no LOKI_CONTROL_HOST (an explicit bind
 *  is the operator's and is kept as is), inside a container, and the person asked for the dashboard (`asked`). Then it binds 0.0.0.0 so the port
 *  the container publishes reaches it, always behind a token: LOKI_CONTROL_TOKEN when set, else the one in tokenFile (containerToken). publicUrl
 *  is the address the host reaches it on, when the wrapper that published the port says (LOKI_CONTROL_PUBLIC_URL, http or https only). */
export function containerPublishPlan(env: NodeJS.ProcessEnv, o: { cwd: string; asked: boolean; exists?: (p: string) => boolean }): PublishPlan | null {
  if (env.LOKI_CONTROL_HOST) return null;
  if (!o.asked || !inContainer(env, o.exists)) return null;
  const pub = (env.LOKI_CONTROL_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  return { host: "0.0.0.0", tokenFile: join(resolve(o.cwd), CONTAINER_TOKEN_REL), publicUrl: /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(pub) ? pub : null };
}

/** keptToken in a run's own .loki, with a .loki/.gitignore ("*") when it is missing, so the token never lands in a commit. */
export function containerToken(file: string): string {
  const lokiDir = dirname(dirname(file));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { writeFileSync(join(lokiDir, ".gitignore"), "*\n", { flag: "wx" }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return keptToken(file);
}

/** The lines that tell a person how to open a dashboard published from a container (the `published` entry serve records), or null. They name
 *  where the token is, never the token. */
export function publishNotice(rec: { published?: unknown } | null): string | null {
  const p = rec?.published as { port?: unknown; token_file?: unknown; public_url?: unknown } | undefined;
  if (!p || typeof p !== "object" || typeof p.port !== "number") return null;
  const at = typeof p.public_url === "string" && p.public_url ? p.public_url : `http://localhost:<the host port you published for container port ${p.port}>`;
  const where = typeof p.token_file === "string" && p.token_file ? `the token is in ${p.token_file} inside the container (mode 0600; it is never printed)` : "the token is the LOKI_CONTROL_TOKEN you set";
  return `loki dashboard: published from this container on port ${p.port}, token required. From your host open ${at}/#token=<token>\nloki dashboard: ${where}\n`;
}

/** publishNotice of this install's running record. */
export function readPublishNotice(env: NodeJS.ProcessEnv, o: { throwaway?: boolean } = {}): string | null {
  try { return publishNotice(JSON.parse(readFileSync(recordFile(env, o), "utf8"))); } catch { return null; }
}

/** SIGTERMs one PID (the one recorded in instance.json, never a name or pattern) and waits for it to exit. A replacement announces itself in the
 *  wrapper's state file first, so the wrapper does not read this SIGTERM as a user stop. */
async function stopStale(pid: number, why: string, o: StaleOpts, stateFile?: string): Promise<boolean> {
  const alive = o.alive ?? pidAlive;
  process.stderr.write(`loki control: replacing the running Control Plane: ${why}\n`);
  if (stateFile) writeService(stateFile, { replacing: new Date().toISOString() });
  try { (o.kill ?? sendSignal)(pid, "SIGTERM"); } catch { return false; }
  const until = Date.now() + (o.waitMs ?? 8000);
  while (alive(pid) && Date.now() < until) await sleep(50);
  return !alive(pid);
}

/** The base URL of a running Control Plane this install may use, or null. The one "is a dashboard up" check for everything that opens or links to it:
 *  a server that is stale (staleReason) is stopped here so the caller starts its own in its place. LOKI_CONTROL=0 finds none. An explicit
 *  LOKI_CONTROL_URL is the operator's choice: used when it answers, never judged and never stopped. */
export async function liveControlPlane(env: NodeJS.ProcessEnv, o: StaleOpts & { current?: string } = {}): Promise<string | null> {
  if (env.LOKI_CONTROL === "0") return null;
  if (env.LOKI_CONTROL_URL) { const u = hubUrl(env, env.LOKI_CONTROL_URL); return (await healthOf(u, 1000, o.fetchImpl)) ? u : null; }
  const current = o.current ?? installedVersion();
  if (o.replace !== false && mayOwnHub(env, false, o).ok) await restartStaleControlPlane(env, current, o);
  const found = await recordedUrl(recordFile(env, o), o);
  if (found) {
    let inst: { install_path?: unknown; version?: unknown } | null = null;
    try { inst = JSON.parse(readFileSync(recordFile(env, o), "utf8")); } catch { /* judged from /health alone */ }
    const h = await healthOf(found, 1000, o.fetchImpl);
    if (h && !staleReason(h, inst, current, o)) return found;
  }
  // No usable record: a server may still answer on the configured port (its record was removed, or it was started by hand).
  const port = env.LOKI_CONTROL_PORT || String(defaultPort(env));
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  const url = `http://127.0.0.1:${port}`;
  if (url === found) return null;
  const h = await healthOf(url, 300, o.fetchImpl);
  if (!h) return null;
  // A stale server with no record is not reused and not signalled here: the caller starts its own through claimHubPort, which retires it
  // only when it can prove the server is this person's Hub (hubIsOurs), and otherwise names it and binds nothing.
  return staleReason(h, null, current, o) ? null : url;
}

/** True when a Hub that uses this store, or one that does not say which it uses, answers on this computer. */
export async function hubAnswers(env: NodeJS.ProcessEnv, store: string): Promise<boolean> {
  if (!env.LOKI_CONTROL_URL && (await liveControlPlane(env, { replace: false }))) return true;
  let port = env.LOKI_CONTROL_PORT || String(defaultPort(env));
  if (env.LOKI_CONTROL_URL) {
    try {
      const u = new URL(env.LOKI_CONTROL_URL);
      if (["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.port) port = u.port;
    } catch { /* the configured port still needs checking */ }
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return true;
  try {
    const h = (await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).json()) as { service?: string; db?: string | null };
    return h.service === "loki-control" && (!h.db || h.db === storeLabel(store) || realOf(h.db) === realOf(store));
  } catch { return false; }
}

/** The Hub's store: --db, else LOKI_CONTROL_DB, else ~/.loki/control/control.db. A file as an absolute path, a postgres:// URL as given. */
export const storeAt = (env: NodeJS.ProcessEnv, dbFlag?: string): string => { const raw = dbFlag ?? env.LOKI_CONTROL_DB; return raw !== undefined && /:\/\//.test(raw) ? raw.trim() : resolve(raw ?? join(env.HOME || homedir(), ".loki", "control", "control.db")); };
/** storeAt for one command, its folder made when it is a file; null, after one line on stderr, when the value is a URL the Hub has no store for or a
 *  database that does not open (#835: never a file named after a URL, never a password in the line). */
function storeOrRefuse(args: string[], env: NodeJS.ProcessEnv, who: string): string | null {
  const store = storeAt(env, flag(args, "--db"));
  let why = postgresRefusal(store, env.LOKI_CONTROL_REQUIRE_POSTGRES) ?? storeRefusal(store);
  if (!why && isPgUrl(store)) { try { openReadOnly(store).close(); } catch (e) { why = (e as Error).message; } }
  if (why) { process.stderr.write(`loki control ${who}: ${why}\n`); return null; }
  return store;
}
/** The name of the store a `loki control serve` here uses, as a Hub reports it (migrate.ts storeLabel). */
export const controlDb = (env: NodeJS.ProcessEnv, dbFlag?: string): string => storeLabel(storeAt(env, dbFlag));
const realOf = (p: string): string => { if (isPgUrl(p)) return p; try { return realpathSync(p); } catch { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); } } };
const installRootOf = (h: Health, rec: { install_path?: unknown } | null): string | null => {
  if (typeof rec?.install_path === "string" && rec.install_path) return rec.install_path;
  if (typeof h.install_path !== "string" || !h.install_path) return null;
  const i = h.install_path.indexOf("/packages/control-plane/");
  return i > 0 ? h.install_path.slice(0, i) : h.install_path;
};

/** Ports this HOME's own dashboard servers said they listen on: the "listening on" lines of ~/.loki/control/serve.log (where every server
 *  `loki start` and `loki dashboard` start writes), newest first, at most 16, from the last 64 KiB. Evidence for a server too old to report its
 *  database: it was started from this HOME. */
export function loggedHubPorts(env: NodeJS.ProcessEnv): number[] {
  let text = "";
  try {
    const f = join(env.HOME || homedir(), ".loki", "control", "serve.log"), size = statSync(f).size, fd = openSync(f, "r");
    try { const n = Math.min(size, 65_536), b = Buffer.alloc(n); readSync(fd, b, 0, n, size - n); text = b.toString("utf8"); } finally { closeSync(fd); }
  } catch { return []; }
  const out: number[] = [];
  for (const m of [...text.matchAll(/listening on http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\b/g)].reverse()) { const p = Number(m[1]); if (p >= 1 && p <= 65535 && !out.includes(p)) out.push(p); if (out.length >= 16) break; }
  return out;
}

/** A Loki Hub that answered GET /health, and what this install may do with it. */
export interface HubSeen { url: string; port: number; h: Health; rec: { pid?: unknown; install_path?: unknown; version?: unknown; state_file?: unknown } | null; recPath: string | null; ours: boolean; supervised: boolean; stale: string | null; otherDb: string | null }

/** Proof that a Hub serves this person's database, from evidence under this HOME only (never a process name, a pattern, the install directory
 *  or the user id alone). A Hub that reports its database: that file is this one. One too old to report it: this HOME's record names it (the
 *  same PID it reports as its wrapper) or this HOME's serve.log says a server listened on its port. A throwaway install (a test or CI copy)
 *  claims only Hubs of its own install, so it can never stop the person's real one. */
export function hubIsOurs(s: Pick<HubSeen, "h" | "rec" | "port">, db: string, o: { logged: number[]; throwaway: boolean; repoRoot?: string }): boolean {
  const root = installRootOf(s.h, s.rec);
  if (o.throwaway && root !== (o.repoRoot ?? REPO_ROOT)) return false;
  if (typeof s.h.db === "string" && s.h.db) return realOf(s.h.db) === realOf(db);
  const keeper = s.h.keeper_pid;
  if (s.rec && typeof keeper === "number" && s.rec.pid === keeper) return true;
  return o.logged.includes(s.port);
}

/** Is a TCP port on 127.0.0.1 free to bind right now. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((r) => { const srv = createServer(); srv.once("error", () => r(false)); srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => srv.close(() => r(true))); });
}

/** Who listens on a port, when this user's own process does ("pid N (name)"); null when it cannot be read. One port, this user only. */
export function portHolder(port: number): string | null {
  try {
    const uid = process.getuid?.();
    const r = Bun.spawnSync(["lsof", "-nP", "-a", ...(uid !== undefined ? ["-u", String(uid)] : []), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { stdout: "pipe", stderr: "ignore", timeout: 2000 });
    const out = r.stdout.toString(), pid = /^p(\d+)$/m.exec(out)?.[1], cmd = /^c(.+)$/m.exec(out)?.[1];
    return pid ? `pid ${pid}${cmd ? ` (${cmd})` : ""}` : null;
  } catch { return null; }
}

export type HubPlan = { kind: "use"; url: string; pid: number | null } | { kind: "bind"; port: number } | { kind: "blocked"; reason: string };
export interface ClaimOpts extends StaleOpts { current?: string; /** the wait for a retired Hub to let its port go (default 10 s) */ replaceWaitMs?: number; log?: (line: string) => void; /** names the holder of a port (tests) */ holder?: (port: number) => string | null; /** is the port free (tests) */ free?: (port: number) => Promise<boolean> }

/** One Hub per database on one fixed port. What a start without an explicit port does (`loki control serve`, and the serve `loki start`,
 *  `loki dashboard` and the o key start): look at the default port, this HOME's record and the ports this HOME's serve.log names (GET /health
 *  only); retire every Hub it can prove is this person's (hubIsOurs) that is out of date or whose install is gone, by the one stop its wrapper
 *  understands (SIGTERM to the wrapper PID the Hub itself reports, announced first in the state file), waiting until the port is free; then
 *  use the one of this version on this database that still runs, else bind the default port when it is free. Anything it cannot prove is
 *  left running and named. A port held by something else is one plain sentence (blocked); nothing ever moves to a random port. */
export async function claimHubPort(env: NodeJS.ProcessEnv, db: string, o: ClaimOpts = {}): Promise<HubPlan> {
  if (o.replace !== false && !mayOwnHub(env, false, o).ok) o = { ...o, replace: false };
  const port = defaultPort(env), current = o.current ?? installedVersion(), alive = o.alive ?? pidAlive, log = o.log ?? ((l: string) => void process.stderr.write(`${l}\n`));
  const throwaway = o.throwaway ?? isThrowawayInstall(env), logged = loggedHubPorts(env);
  const recs: { path: string; rec: HubSeen["rec"] & { url?: unknown } }[] = [];
  for (const path of [...new Set([recordFile(env, o), instancePath(env)])]) { try { recs.push({ path, rec: JSON.parse(readFileSync(path, "utf8")) }); } catch { /* none */ } }
  const ports = [port];
  for (const r of recs) { if (typeof r.rec.url === "string" && isLoopbackHttp(r.rec.url)) { const p = Number(new URL(r.rec.url).port); if (p && !ports.includes(p)) ports.push(p); } }
  for (const p of logged) if (!ports.includes(p)) ports.push(p);
  const seen: HubSeen[] = [];
  await Promise.all(ports.map(async (p) => {
    const url = `http://127.0.0.1:${p}`, h = await healthOf(url, 1000, o.fetchImpl);
    if (!h) return;
    const hit = recs.find((r) => typeof r.rec.url === "string" && isLoopbackHttp(r.rec.url) && Number(new URL(r.rec.url).port) === p) ?? null;
    const keeper = h.keeper_pid, supervised = h.supervised === true && typeof keeper === "number" && Number.isInteger(keeper) && keeper > 1 && keeper !== process.pid && alive(keeper);
    const s: HubSeen = { url, port: p, h, rec: hit?.rec ?? null, recPath: hit?.path ?? null, ours: false, supervised, stale: null, otherDb: null };
    s.ours = hubIsOurs(s, db, { logged, throwaway });
    if (typeof h.db === "string" && h.db && realOf(h.db) !== realOf(db)) s.otherDb = h.db;
    s.stale = staleReason(h, s.rec, current, o);
    seen.push(s);
  }));
  seen.sort((a, b) => (a.port === port ? -1 : b.port === port ? 1 : 0));
  const kill = (s: HubSeen): string => `kill ${s.supervised ? s.h.keeper_pid : s.h.pid}`;
  const waitMs = o.replaceWaitMs ?? 10_000;
  let stuck: HubSeen | null = null;
  for (const s of seen) {
    if (!s.ours || !s.stale) continue;
    if (!s.supervised || o.replace === false) { if (s.port === port) stuck = s; else log(`loki control: left running: the out-of-date Hub at ${s.url} (pid ${s.h.pid}); stop it with: ${kill(s)}`); continue; }
    const keeper = s.h.keeper_pid as number;
    const stateFile = s.rec && s.recPath && s.rec.pid === keeper ? stateFileOf(s.rec, s.recPath) : join(dirname(instancePath(env)), isThrowawayPath(installRootOf(s.h, s.rec) ?? "") ? "service.throwaway.json" : "service.json");
    let gone = await stopStale(keeper, `${s.stale} (the Hub at ${s.url}, pid ${keeper})`, { ...o, waitMs }, stateFile);
    if (gone) { const until = Date.now() + waitMs; while ((await healthOf(s.url, 300, o.fetchImpl)) && Date.now() < until) await sleep(100); gone = !(await healthOf(s.url, 300, o.fetchImpl)); }
    if (gone) { s.stale = "retired"; continue; }
    if (s.port === port) stuck = s; else log(`loki control: the out-of-date Hub at ${s.url} (pid ${keeper}) did not stop within ${Math.round(waitMs / 1000)} s; stop it with: ${kill(s)}`);
  }
  const live = seen.filter((s) => s.stale !== "retired");
  if (stuck) return { kind: "blocked", reason: `the Hub on port ${port} (pid ${stuck.h.pid}, version ${stuck.h.version ?? "unknown"}) is out of date and ${o.replace === false ? "is replaced by the next loki start or loki dashboard" : stuck.supervised ? `did not stop within ${Math.round(waitMs / 1000)} s` : "has no loki wrapper to ask"}; stop it with: ${kill(stuck)}` };
  const usable = live.find((s) => s.ours && !s.stale);
  if (usable) return { kind: "use", url: usable.url, pid: typeof usable.h.keeper_pid === "number" ? usable.h.keeper_pid : null };
  for (const s of live) if (s.port !== port && !s.ours && !s.otherDb) log(`loki control: left running: a Loki Hub at ${s.url} (pid ${s.h.pid}) that this install cannot prove is yours; stop it with: ${kill(s)}`);
  const onDefault = live.find((s) => s.port === port);
  const choose = "choose another port: loki control serve --port N (or set LOKI_CONTROL_PORT=N)";
  if (onDefault?.otherDb) return { kind: "blocked", reason: `port ${port} is used by another Loki Hub (pid ${onDefault.h.pid}) on a different database (${onDefault.otherDb}); to run one for ${db} as well, ${choose}` };
  if (onDefault) return { kind: "blocked", reason: `port ${port} is used by a Loki Hub (pid ${onDefault.h.pid}, version ${onDefault.h.version ?? "unknown"}) that this install cannot prove is yours, so it was left running; stop it with: ${kill(onDefault)}, or ${choose}` };
  if (await (o.free ?? portFree)(port)) return { kind: "bind", port };
  const who = (o.holder ?? portHolder)(port);
  return { kind: "blocked", reason: `port ${port} is in use by ${who ?? "another program"}, which is not a Loki Hub; ${choose}` };
}

/** `loki control stop`: SIGTERMs only the PID recorded in instance.json, and only after that instance's /health answers as loki-control and
 *  (#743) names that PID as its wrapper. A dead or missing record is not an error (exit 0); a live PID whose /health does not match is refused
 *  (exit 1) and never signalled. The stop is recorded first, before any check or signal and also when nothing runs, so nothing automatic
 *  brings the dashboard back until the next real start. A wrapper waiting to restart its crashed server reads that record and exits by itself. */
export async function stopControlPlane(env: NodeJS.ProcessEnv, opts: { alive?: (pid: number) => boolean; waitMs?: number; throwaway?: boolean; fetchImpl?: typeof fetch; kill?: (pid: number, sig: NodeJS.Signals) => void; by?: string } = {}): Promise<number> {
  const alive = opts.alive ?? pidAlive;
  writeService(serviceFile(env, opts), (s) => (s.stopped && (s.stopped.by !== "signal" || opts.by === "signal") ? {} : { stopped: { at: new Date().toISOString(), by: opts.by ?? "cli" } })); // the first writer wins, but a person's stop replaces a signal's: the login helper lifts only that one
  const file = recordFile(env, opts);
  let inst: { pid?: unknown; url?: unknown; state_file?: unknown; supervised?: unknown };
  try { inst = JSON.parse(readFileSync(file, "utf8")); } catch { process.stdout.write("loki control: not running\n"); return 0; }
  const pid = inst.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || typeof inst.url !== "string" || !alive(pid)) {
    rmSync(file, { force: true });
    process.stdout.write("loki control: not running (removed stale instance record)\n");
    return 0;
  }
  const waitGone = async (): Promise<boolean> => { const until = Date.now() + (opts.waitMs ?? 8000); while (alive(pid) && Date.now() < until) await sleep(50); return !alive(pid); };
  let h: Health | null = null, why = "";
  try {
    h = (await (await (opts.fetchImpl ?? fetch)(`${inst.url}/health`, { signal: AbortSignal.timeout(3000) })).json()) as Health;
    if (h.service !== "loki-control") throw new Error("health identity is not loki-control");
  } catch (e) { h = null; why = (e as Error).message; }
  if (!h) {
    // Nothing answers because the wrapper is waiting to restart a crashed server: it reads the stop record after its wait and exits. No signal.
    if (wrapperPending(inst, pid, stateFileOf(inst, file)) && (await waitGone())) { rmSync(file, { force: true }); process.stdout.write(`loki control: stopped (pid ${pid}, it was waiting to restart its server)\n`); return 0; }
    process.stderr.write(`loki control: refusing to stop pid ${pid}: ${why}\n`);
    return 1;
  }
  if (!keeperMatches(h, pid)) { process.stderr.write(`loki control: refusing to stop pid ${pid}: the recorded PID is not this dashboard's (it reports ${h.keeper_pid})\n`); return 1; }
  try { (opts.kill ?? sendSignal)(pid, "SIGTERM"); } catch (e) { process.stderr.write(`loki control: could not signal pid ${pid}: ${(e as Error).message}\n`); return 1; }
  if (!(await waitGone())) { process.stderr.write(`loki control: pid ${pid} did not exit after SIGTERM\n`); return 1; }
  rmSync(file, { force: true });
  process.stdout.write(`loki control: stopped (pid ${pid}). It stays down until the next \`loki start\` or \`loki dashboard\`.\n`);
  return 0;
}

/** True while the recorded wrapper (alive, the PID its record names) waits to restart its crashed server: its state names it and a restart due
 *  at most 15 s ago. Then /health is silent for a few seconds and nothing must start a second dashboard or read the silence as a stranger. */
export function wrapperPending(rec: { supervised?: unknown } | null, pid: number, stateFile: string, now: number = Date.now()): boolean {
  if (!rec || rec.supervised !== true) return false;
  const p = readService(stateFile).pending;
  return !!p && p.pid === pid && Number.isFinite(Date.parse(p.at)) && now < Date.parse(p.at) + 15_000;
}

export interface EnsureOpts extends StaleOpts {
  current?: string;
  /** the directory the server is started in: it reads that repository's .loki/runs, so a run started there shows up without any setup */
  cwd?: string;
  waitMs?: number;
  /** true: the wait never keeps the process alive on its own (the live console must not hold a finished run open) */
  unref?: boolean;
  /** starts `loki control serve` detached and returns its pid (tests record the call instead) */
  startImpl?: (argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string }) => number | undefined;
  /** #743: asked once more inside the start lock, just before the spawn; false starts nothing (a keep-alive tick re-reads the stop record here) */
  mayStart?: () => boolean;
}

function startDetached(argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string }): number | undefined {
  const fd = openSync(o.log, "a", 0o600);
  try {
    const c = nodeSpawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", fd, fd] });
    c.on("error", () => { /* reported by the wait below: nothing answers */ });
    c.unref();
    return c.pid;
  } finally { closeSync(fd); }
}

/** #743: one start at a time on this machine (several `loki start --attempts` engines, a tick and a `loki dashboard`). The lock is a directory
 *  holding its holder's PID; a holder that is dead, or older than the wait plus 10 s, is taken over. False: someone else is starting one. */
function takeStartLock(lock: string, maxAgeMs: number, alive: (pid: number) => boolean): boolean {
  for (let i = 0; i < 2; i++) {
    try { mkdirSync(lock, { mode: 0o700 }); writeFileSync(join(lock, "holder"), `${process.pid} ${Date.now()}\n`, { mode: 0o600 }); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
      let pid = 0, at = 0;
      try { [pid, at] = readFileSync(join(lock, "holder"), "utf8").trim().split(/\s+/).map(Number) as [number, number]; } catch { /* half-written: judged by its age */ try { at = statSync(lock).mtimeMs; } catch { /* gone */ } }
      const known = Number.isInteger(pid) && pid > 1, age = Date.now() - (at || 0);
      const stale = known ? !alive(pid) || age > maxAgeMs : age > 1000; // no holder line yet: a start in flight, unless it is old
      if (!stale) return false;
      try { rmSync(lock, { recursive: true, force: true }); } catch { return false; }
    }
  }
  return false;
}

/** A Control Plane this install may use: the running one (liveControlPlane, which replaces a stale one), else one started here the way
 *  `loki control serve` starts it, detached, with the user's own data directory, waited on for about 5 seconds. Throws an Error whose message is
 *  the short reason when there is none to be had; it never throws anything else and never waits longer than waitMs plus the probes' timeouts.
 *  #743: a wrapper that is restarting its crashed server is waited on, never doubled; starts are serialized by a lock under ~/.loki/control;
 *  it never clears a stop record (only the explicit commands do), and the serve it spawns is marked so it honours one. */
export async function ensureControlPlane(env: NodeJS.ProcessEnv, o: EnsureOpts = {}): Promise<{ url: string; started: boolean }> {
  const live = await liveControlPlane(env, o);
  if (live) return { url: live, started: false };
  if (env.LOKI_CONTROL === "0") throw new Error("the Control Plane is off (LOKI_CONTROL=0)");
  if (env.LOKI_CONTROL_URL) throw new Error(`nothing answers at ${env.LOKI_CONTROL_URL}`);
  const own = mayOwnHub(env, false, o);
  if (!own.ok) throw new Error(own.say);
  const entry = [join(REPO_ROOT, "loki-ts/dist/loki.js"), join(REPO_ROOT, "loki-ts/src/cli.ts")].find((p) => existsSync(p));
  if (!entry || !serverCmd()) throw new Error("this install has no Control Plane server");
  const dir = join(env.HOME || homedir(), ".loki", "control"), log = join(dir, "serve.log"), alive = o.alive ?? pidAlive, wait = o.waitMs ?? (Number(env.LOKI_CONTROL_START_WAIT_MS) || 5000); // the env knob is for slow machines and CI
  const nap = (ms: number): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); if (o.unref) (t as { unref?: () => void }).unref?.(); });
  const waitFor = async (pid: number | undefined, pendingWrapper: boolean): Promise<{ url: string; started: boolean }> => {
    for (const until = Date.now() + wait; ;) {
      const url = await recordedUrl(recordFile(env, o), o);
      if (url) return { url, started: !!pid };
      if (pid && !alive(pid)) throw new Error("it stopped as it started (see ~/.loki/control/serve.log)");
      if (Date.now() >= until) throw new Error(pendingWrapper ? `it is restarting after a crash and did not answer within ${Math.round(wait / 1000)} s (see ~/.loki/control/serve.log)` : `it did not answer within ${Math.round(wait / 1000)} s (see ~/.loki/control/serve.log)`);
      await nap(100);
    }
  };
  { // a wrapper that is waiting to restart its crashed server keeps its record: wait for it instead of starting a second dashboard
    const rf = recordFile(env, o);
    try { const r = JSON.parse(readFileSync(rf, "utf8")) as { pid?: unknown; supervised?: unknown; state_file?: unknown }; if (Number.isInteger(r.pid) && alive(r.pid as number) && wrapperPending(r, r.pid as number, stateFileOf(r, rf))) return await waitFor(undefined, true); } catch (e) { if ((e as Error).message.startsWith("it is restarting")) throw e; }
  }
  let pid: number | undefined, locked = false;
  const lock = join(dir, "start.lock");
  try {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { throw new Error(`it could not be started (${(e as Error).message.split("\n")[0]!.slice(0, 80)})`); }
    locked = takeStartLock(lock, wait + 10_000, alive);
    if (locked) {
      if (o.mayStart && !o.mayStart()) throw new Error("it was stopped by you (it stays down until the next loki start or loki dashboard)");
      const already = await recordedUrl(recordFile(env, o), o); // a start that finished while this one waited for the lock
      if (already) return { url: already, started: false };
      if (!env.LOKI_CONTROL_PORT) { // the default port: the Hub already on this database is used; a port held by anything else is the reason
        const plan = await claimHubPort(env, controlDb(env), o);
        if (plan.kind === "use") return { url: plan.url, started: false };
        if (plan.kind === "blocked") throw new Error(plan.reason);
      }
      try {
        pid = (o.startImpl ?? startDetached)([hubBun(env), ...SAFE_BUN_FLAGS, entry, "control", "serve"], { cwd: o.cwd ?? process.cwd(), env: { ...env, LOKI_CONTROL: "1", LOKI_NO_BROWSER: "1", LOKI_CONTROL_SPAWNED_BY: "ensure" }, log });
        if (pid) writeFileSync(join(dir, "serve.pid"), `${pid}\n`);
      } catch (e) { throw new Error(`it could not be started (${(e as Error).message.split("\n")[0]!.slice(0, 80)})`); }
    }
    return await waitFor(pid, false); // the loser of the lock waits for the winner's record the same way
  } finally { if (locked) try { rmSync(lock, { recursive: true, force: true }); } catch { /* best effort */ } }
}

/** The command that opens a URL in the person's browser, or null when none should be tried: an opt-out (LOKI_NO_BROWSER=1, and the two older
 *  switches the bash opener honours), CI or a test runner, an SSH session, no terminal on stdout, no display on Linux, or no opener on PATH.
 *  The same rules as autonomy/lib/browser-open.sh, plus SSH and the display. The URL is one argv element; no shell ever sees it. */
export function browserArgv(url: string, env: NodeJS.ProcessEnv, o: { platform?: NodeJS.Platform; tty?: boolean; which?: (cmd: string) => string | null } = {}): string[] | null {
  if (!/^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$'()*+,;=%-]+$/.test(url)) return null;
  const on = (k: string): boolean => env[k] === "1" || env[k] === "true";
  if (on("LOKI_NO_BROWSER") || on("LOKI_NO_AUTO_OPEN") || on("LOKI_HEADLESS")) return null;
  if (env.CI || env.LOKI_TEST || env.BATS_VERSION || env.BATS_TEST_FILENAME || env.PYTEST_CURRENT_TEST) return null;
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return null;
  if (!(o.tty ?? !!process.stdout.isTTY)) return null;
  const platform = o.platform ?? process.platform, which = o.which ?? ((c: string) => Bun.which(c, { PATH: env.PATH ?? "" }));
  if (platform === "darwin") return which("open") ? ["open", url] : null;
  if (platform === "win32") return ["cmd", "/c", "start", "", url];
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  return which("xdg-open") ? ["xdg-open", url] : null;
}

/** `url` as a link that signs a browser in once (auth.ts openLink), when it is a page of this person's own Hub; any other URL is returned as it is, and so is one of a shared Hub this computer is only connected to (a person's token makes no owner link). */
export function signInLink(url: string, env: NodeJS.ProcessEnv): string {
  const at = /^(https?:\/\/[^/]+)\/?(#.*)?$/.exec(url), token = at ? hubToken(env, at[1]!) : undefined;
  return at && token && !/^lk[a-z]_/.test(token) ? openLink(at[1]!, token, at[2]) : url;
}

/** Writes the private page that leads a browser to `link` (auth.ts openPage) and returns its path; pages whose link is too old are removed. */
function signInPage(link: string, env: NodeJS.ProcessEnv): string {
  const dir = dirname(hubTokenFile(env)), page = openPage(/\/open\/(\d+\.[0-9a-f]{24})\./.exec(link)![1]!, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of readdirSync(dir)) if (Number(/^sign-in-(\d+)\.[0-9a-f]{24}\.html$/.exec(f)?.[1] ?? Infinity) < Date.now()) rmSync(join(dir, f), { force: true });
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>Loki Hub</title><script>location.replace(${JSON.stringify(link)});</script>\n`, { mode: 0o600, flag: "wx" });
  return page;
}

const launch = (a: string[]): void => { const c = nodeSpawn(a[0]!, a.slice(1), { detached: true, stdio: "ignore" }); c.on("error", () => { /* no opener after all */ }); c.unref(); };

/** Opens the URL in the browser when one should be tried (browserArgv), signed in when it is the Hub's. False means nothing was spawned: the caller
 *  prints the URL instead. */
export function openBrowser(url: string, env: NodeJS.ProcessEnv, o: Parameters<typeof browserArgv>[2] & { spawnImpl?: (argv: string[]) => void } = {}): boolean {
  const argv = browserArgv(url, env, o);
  if (!argv) return false;
  const link = signInLink(url, env); let page = "";
  try {
    if (link !== url) argv[argv.length - 1] = pathToFileURL(page = signInPage(link, env)).href;
    (o.spawnImpl ?? launch)(argv);
    return true;
  } catch { if (page) rmSync(page, { force: true }); return false; }
}

const OPEN_USAGE = "Usage: loki control open [--no-open] [--from-source]   (also: loki dashboard)\n\nOpens the dashboard (the Control Plane) in your browser and prints its URL. Starts it first when it is not running.\n  --no-open   print the URL only (LOKI_NO_BROWSER=1 does the same)\n  --from-source   from a source checkout, use this machine's Hub even when it belongs to another installed Loki\n";

/** `loki control open` (and `loki dashboard`): the dashboard's home page, started first when needed. Always prints the URL. */
async function open(argv: string[], envIn: NodeJS.ProcessEnv): Promise<number> {
  const args = argv.filter((a) => a !== FROM_SOURCE), env = args.length !== argv.length ? { ...envIn, LOKI_CONTROL_FROM_SOURCE: "1" } : envIn;
  const bad = args.find((a) => a !== "--no-open");
  if (bad !== undefined) { process.stderr.write(`loki control open: unexpected argument '${bad}'\n${OPEN_USAGE}`); return 2; }
  if (mayOwnHub(env, false).ok) clearStop(env); // an explicit start: a stop or a give-up recorded earlier ends here
  let cp: { url: string; started: boolean };
  try { cp = await ensureControlPlane(env, { cwd: process.cwd() }); } catch (e) {
    const own = mayOwnHub(env, false);
    if (!own.ok && own.say === (e as Error).message) { process.stderr.write(`loki control: ${own.say}\n`); return 2; }
    process.stderr.write(`loki control: could not start the dashboard: ${(e as Error).message}; run \`loki control serve\`\n`);
    return 1;
  }
  const url = `${cp.url}/`, opened = !args.includes("--no-open") && openBrowser(url, env), link = readPublishNotice(env) ? url : signInLink(url, env);
  process.stdout.write(`${url}\n${cp.started ? "Started the dashboard. " : ""}${opened ? "Opened it in your browser.\n" : cp.started ? "\n" : ""}${link !== url && !opened ? `Sign in with:   ${link}  (works once, for ten minutes)\n` : ""}${await sharedLines(cp.url, env)}${connectedLine(env)}Give it work:   loki start "<brief>"\nStop the UI:    loki control stop\n`);
  const note = readPublishNotice(env); // stderr: the first stdout line stays the URL for every caller that reads it
  if (note) process.stderr.write(note);
  return 0;
}

/** The server exits with this code when the dashboard asks for a restart (POST /v1/service/restart): the wrapper starts it again, not as a crash. */
export const RESTART_EXIT = 75;

export interface ChildHandle { exited: Promise<{ code: number | null; signal: string | null }>; kill: () => void }
export interface SuperviseDeps {
  /** starts one server child */
  spawn: () => ChildHandle;
  /** waits ms, returning early once cut() is true (a stop during the backoff) */
  sleep: (ms: number, cut: () => boolean) => Promise<void>;
  now: () => number;
  readState: () => ServiceState;
  writeState: (patch: Partial<ServiceState> | ((s: ServiceState) => Partial<ServiceState>)) => void;
  /** the wrapper itself is stopping (it got SIGTERM or SIGINT) */
  stopping: () => boolean;
  log: (line: string) => void;
  /** crashes allowed in 10 minutes (default 5; 0 = never restart), in 24 hours (default 20), and the backoff base (default 1000 ms) */
  max?: number;
  dayMax?: number;
  baseMs?: number;
  pid?: number;
}

/** #743 layer 1: the `loki control serve` wrapper keeps its server child up. Exit 0 (install gone, a stop from the dashboard) and a stopping
 *  wrapper or a stop record end it with 0; exit 2 (the server said why: a configuration it refuses, a database or disk that does not work) ends it with 2 and a recorded give-up; the first server finding its
 *  port taken (exit 3) ends it with 3 and records nothing (a respawn finding it taken is a crash like any other); exit 75 is a requested restart
 *  (respawned after 200 ms, not counted). Anything else, a signal death included, is a crash: recorded, then respawned after 1, 2, 4, 8, 16 s
 *  (base * 2^(n-1), at most 30 s; n = crashes in the last 10 minutes). More than `max` crashes in 10 minutes or `dayMax` in 24 hours is a
 *  give-up: `failed` is recorded and it returns 1. The stop record and the stopping flag are read again after every wait, before any spawn. */
export async function superviseChild(d: SuperviseDeps): Promise<number> {
  const max = d.max ?? 5, dayMax = d.dayMax ?? 20, base = d.baseMs ?? 1000, crashes: number[] = [];
  const halted = (): boolean => d.stopping() || d.readState().stopped !== null;
  for (let spawned = 1; ; spawned++) {
    const { code, signal } = await d.spawn().exited;
    const t = d.now(), at = new Date(t).toISOString();
    if (halted()) return 0;
    if (signal === null && code === PORT_IN_USE_EXIT && spawned === 1) return PORT_IN_USE_EXIT; // never bound: the caller says who holds the port
    if (signal === null && code === 0) return 0;
    if (signal === null && code === 2) {
      d.writeState({ failed: { at, reason: "the server stopped with a problem that starting it again would not fix (exit 2)" }, pending: null });
      d.log("loki control: the dashboard server stopped for the reason it gave above (exit 2); not restarting it");
      return 2;
    }
    if (signal === null && code === RESTART_EXIT) {
      d.writeState((s) => ({ restarts: [...s.restarts, { at, exit: code, signal: null, requested: true }] }));
      d.log("loki control: restart requested from the dashboard; starting the server again");
      await d.sleep(200, halted);
      if (halted()) return 0;
      continue;
    }
    crashes.push(t);
    const in10 = crashes.filter((x) => t - x < 600_000).length, in24 = crashes.filter((x) => t - x < 86_400_000).length;
    const how = signal ? `signal ${signal}` : `exit ${code}`;
    d.writeState((s) => ({ restarts: [...s.restarts, { at, exit: code, signal }] }));
    if (in10 > max || in24 > dayMax) {
      const reason = max === 0 ? `stopped (${how}) and restarts are off (LOKI_CONTROL_RESTART_MAX=0)` : in10 > max ? `stopped after ${max} restarts in 10 minutes (last ${how})` : `stopped after ${dayMax} restarts in 24 hours (last ${how})`;
      d.writeState({ failed: { at, reason }, pending: null });
      d.log(`loki control: the dashboard server ${reason}; not restarting it. See ~/.loki/control/serve.log; start it again: loki dashboard`);
      return 1;
    }
    const wait = Math.min(30_000, base * 2 ** (in10 - 1));
    d.writeState({ pending: { at: new Date(t + wait).toISOString(), pid: d.pid ?? process.pid } });
    d.log(`loki control: the dashboard server stopped (${how}); restarting it in ${wait / 1000} s (crash ${in10} of ${max} allowed in 10 minutes)`);
    await d.sleep(wait, halted);
    if (halted()) return 0;
  }
}

const intEnv = (v: string | undefined, dflt: number): number => (v !== undefined && /^\d+$/.test(v.trim()) ? Number(v.trim()) : dflt);
const cutSleep = (ms: number, cut: () => boolean): Promise<void> => new Promise((r) => {
  const until = Date.now() + ms;
  const step = (): void => { if (cut() || Date.now() >= until) r(); else setTimeout(step, Math.min(100, Math.max(1, until - Date.now()))); };
  step();
});

async function serve(argv: string[], envIn: NodeJS.ProcessEnv): Promise<number> {
  const args = argv.filter((a) => a !== FROM_SOURCE), env = args.length !== argv.length ? { ...envIn, LOKI_CONTROL_FROM_SOURCE: "1" } : envIn, own = mayOwnHub(env, false); // the env carries it on to the port claim
  if (!own.ok) { process.stderr.write(`loki control: ${own.say}\n`); return 2; }
  for (const f of ["--port", "--db"]) {
    if (missingValue(args, f)) { process.stderr.write(`loki control serve: ${f} needs a value\nUsage: loki control serve [--port N] [--db PATH]\n`); return 2; }
  }
  const explicit = flag(args, "--port") ?? env.LOKI_CONTROL_PORT;
  const port = explicit ?? String(defaultPort(env));
  if (!/^\d+$/.test(port) || Number(port) > 65535) { process.stderr.write(`loki control: invalid --port ${port}\n`); return 2; }
  const db = storeOrRefuse(args, env, "serve");
  if (db === null) return 2;
  const cmd = serverCmd();
  if (!cmd) { process.stderr.write("loki control: server not found (packages/control-plane is missing from this install)\n"); return 1; }
  // #743: a serve typed by hand is an explicit start and ends a recorded stop; one started by ensureControlPlane (loki start, a tick) honours it
  const svc = serviceFile(env), byEnsure = env.LOKI_CONTROL_SPAWNED_BY === "ensure";
  if (byEnsure && readService(svc).stopped) { process.stdout.write("loki control: the dashboard was stopped by you; not starting it (the next `loki start` or `loki dashboard` does)\n"); return 0; }
  writeService(svc, byEnsure ? { failed: null, pending: null } : { stopped: null, failed: null, pending: null });
  // In a container, a dashboard the person asked for (a serve typed by hand, --api, LOKI_DASHBOARD=true) binds where the published port reaches
  // it, always behind a token (containerPublishPlan). The token goes to the server and the run watcher by env only, never argv or stdout.
  let childEnv: NodeJS.ProcessEnv = env, published: { host: string; port: number; token_file: string | null; public_url: string | null } | null = null;
  const plan = containerPublishPlan(env, { cwd: process.cwd(), asked: !byEnsure || dashboardAsked(env) });
  if (plan) {
    let token = env.LOKI_CONTROL_TOKEN;
    if (!token) {
      try { token = containerToken(plan.tokenFile); } catch (e) { process.stderr.write(`loki control: cannot keep the dashboard token in ${plan.tokenFile}: ${(e as Error).message.split("\n")[0]}. Set LOKI_CONTROL_TOKEN instead.\n`); return 2; }
    }
    childEnv = { ...env, LOKI_CONTROL_HOST: plan.host, LOKI_CONTROL_TOKEN: token };
    published = { host: plan.host, port: Number(port), token_file: env.LOKI_CONTROL_TOKEN ? null : plan.tokenFile, public_url: plan.publicUrl };
  }
  if (!isPgUrl(db)) mkdirSync(dirname(db), { recursive: true, mode: 0o700 }); // other users of this machine cannot list or open the store
  // The default port (no --port, no LOKI_CONTROL_PORT, not a container publish): one Hub per database. The running one is used, an out-of-date
  // one of this person's is retired first, and a port held by anything else is one plain sentence; it never moves to another port by itself.
  const byDefault = explicit === undefined && !published;
  const already = (url: string, pid: number | null): number => { process.stdout.write(`loki control: the Hub is already running at ${url}/${pid ? ` (pid ${pid})` : ""}; open it with: loki dashboard\n`); return 0; };
  if (byDefault) {
    const plan = await claimHubPort(env, storeLabel(db));
    if (plan.kind === "use") return already(plan.url, plan.pid);
    if (plan.kind === "blocked") { process.stderr.write(`loki control: ${plan.reason}\n`); return 1; }
  } else await restartStaleControlPlane(env);
  const inst = recordFile(env); // a throwaway install never rewrites another install's live record
  const rmInst = (): void => { try { if ((JSON.parse(readFileSync(inst, "utf8")) as { pid?: number }).pid === process.pid) rmSync(inst, { force: true }); } catch { /* none */ } };
  let stopping = false, current: ChildHandle | null = null, watcher: { stop: () => void } | null = null, bound: string | null = null;
  // Handlers once, for whichever child is current. A SIGTERM or SIGINT to the wrapper is a user stop (a hand `kill`, Ctrl-C), unless a stale
  // replacement announced itself in the state file within 15 s, or a stop is already recorded (the first writer wins). This wrapper owns the stop
  // signals, so cli.ts's blanket exit(143/130) stands down (as for the engine's worker) and the stop is recorded before the wrapper exits.
  (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = true;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
    if (!stopping) {
      stopping = true;
      const st = readService(svc), replacing = !!st.replacing && Date.now() - Date.parse(st.replacing) < 15_000;
      if (!replacing && !st.stopped) writeService(svc, { stopped: { at: new Date().toISOString(), by: "signal" } });
    }
    current?.kill();
  });
  process.on("exit", () => { current?.kill(); watcher?.stop(); rmInst(); });
  const serveLog = (line: string): void => { process.stderr.write(`${line}\n`); };
  const spawnOne = (): ChildHandle => {
    // a respawn reuses the port the last child bound, so an open browser tab finds it again
    const child = Bun.spawn(cmd, { env: { ...childEnv, PORT: bound ?? port, LOKI_CONTROL_DB: db, LOKI_CONTROL_VERSION: installedVersion(), LOKI_VERSION_FILE: join(REPO_ROOT, "VERSION"), LOKI_CONTROL_KEEPER_PID: String(process.pid), LOKI_CONTROL_STATE_FILE: svc, ...(published ? {} : { LOKI_CONTROL_SHARE_FILE: env.LOKI_CONTROL_SHARE_FILE || hubShareFile(env) }) }, stdio: ["inherit", "pipe", "inherit"] });
    // tee the child's stdout; its "listening on" line publishes ~/.loki/control/instance.json for run discovery (C2)
    const tee = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
        process.stdout.write(chunk);
        buf = (buf + dec.decode(chunk, { stream: true })).slice(-4096);
        const m = /listening on (http:\/\/(?:\[[^\]\s]+\]|[^\s:/]+):(\d+))/.exec(buf);
        if (!m) continue;
        bound = m[2]!;
        // A wildcard bind is reached on loopback here: the record holds that address, as every reader of it accepts only loopback.
        const url = m[1]!.replace(/^http:\/\/0\.0\.0\.0:/, "http://127.0.0.1:").replace(/^http:\/\/\[::\]:/, "http://[::1]:");
        mkdirSync(dirname(inst), { recursive: true, mode: 0o700 });
        writeFileSync(inst, `${JSON.stringify({ pid: process.pid, port: Number(m[2]), url, version: installedVersion(), install_path: REPO_ROOT, db: storeLabel(db), supervised: true, state_file: svc, ...(published ? { published: { ...published, port: Number(m[2]) } } : {}) })}\n`, { mode: 0o600 });
        chmodSync(inst, 0o600); // an existing file keeps its old mode through writeFileSync
        writeService(svc, { pending: null, ...(isSourceCheckout() ? {} : { install_path: REPO_ROOT }) });
        buf = "";
        // CP-INGEST: backfill this repo and every registered project, then tail .loki/runs so live runs appear with no setup. One watcher at a time.
        if (env.LOKI_CONTROL_AUTOINGEST !== "0") {
          watcher?.stop(); watcher = null;
          void ingestAndWatch({ repoDir: process.cwd(), url, env: { ...childEnv, LOKI_CONTROL_TOKEN: hubToken(childEnv, url) } }).then((w) => { if (stopping) w.stop(); else watcher = w; }).catch(() => { /* ingest is best effort */ });
        }
      }
    })().catch(() => { /* the exit below is what counts */ });
    const h: ChildHandle = { exited: Promise.all([child.exited, tee]).then(([code]) => ({ code: child.signalCode ? null : code, signal: child.signalCode ?? null })), kill: () => { try { child.kill(); } catch { /* gone */ } } };
    current = h;
    return h;
  };
  const code = await superviseChild({
    spawn: spawnOne, sleep: cutSleep, now: Date.now, stopping: () => stopping, log: serveLog,
    readState: () => readService(svc), writeState: (p) => { writeService(svc, p); },
    max: intEnv(env.LOKI_CONTROL_RESTART_MAX, 5), baseMs: intEnv(env.LOKI_CONTROL_RESTART_BACKOFF_MS, 1000), pid: process.pid,
  });
  (watcher as { stop: () => void } | null)?.stop(); watcher = null;
  writeService(svc, { pending: null });
  rmInst();
  if (code === PORT_IN_USE_EXIT) {
    // Another start took the port between the check and the bind (two serves at once): the winner is used, as if it had been running.
    const again = byDefault ? await claimHubPort(env, storeLabel(db)) : null;
    if (again?.kind === "use") return already(again.url, again.pid);
    process.stderr.write(`loki control: ${again?.kind === "blocked" ? again.reason : `port ${port} is in use by ${portHolder(Number(port)) ?? "another program"}; choose another port: loki control serve --port N (or set LOKI_CONTROL_PORT=N)`}\n`);
    return 1;
  }
  return code;
}

/** The service state lines `loki control status` adds: a stop, a give-up, the restarts of the last 10 minutes. */
export function serviceSummary(st: ServiceState, now: number = Date.now()): { recent: number; last: ServiceState["restarts"][number] | null; down: string | null; up: string | null } {
  const recent = st.restarts.filter((r) => now - Date.parse(r.at) < 600_000), last = st.restarts.at(-1) ?? null;
  const how = (r: ServiceState["restarts"][number]): string => (r.requested ? "requested" : r.signal ? `signal ${r.signal}` : `exit ${r.exit}`);
  const down = st.stopped ? `stopped by you (${st.stopped.by}) at ${st.stopped.at}; the next \`loki start\` brings it back, or start it now: loki dashboard`
    : st.failed ? `down: ${st.failed.reason} at ${st.failed.at}; see ~/.loki/control/serve.log; start it: loki dashboard` : null;
  const up = recent.length ? `restarted ${recent.length} time${recent.length === 1 ? "" : "s"} in the last 10 minutes, last at ${recent.at(-1)!.at} (${how(recent.at(-1)!)})` : null;
  return { recent: recent.length, last, down, up };
}

/** The tenancy part of `loki control status`: "tenancy on (N tokens, M active)" once a token exists, else null (the route
 *  is not mounted, so a server with tenancy off is reported exactly as before). Sends the owner token when this shell has one. */
export type TenancyState = { on: true; tokens: number | null; active: number | null };
/** The status line part: counts, or "tokens unreadable" when the server could not read its tenancy tables. */
export const tenancyLine = (t: TenancyState): string => (t.tokens === null || t.active === null ? "tenancy on (tokens unreadable)" : `tenancy on (${t.tokens} tokens, ${t.active} active)`);
export async function tenancyStatus(url: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<TenancyState | null> {
  try {
    const r = await fetchImpl(`${url}/v1/tenancy`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const b = (await r.json()) as { on?: unknown; tokens?: unknown; active?: unknown };
    const n = (v: unknown): number | null | undefined => (typeof v === "number" ? v : v === null ? null : undefined);
    const tokens = n(b.tokens), active = n(b.active);
    return b.on === true && tokens !== undefined && active !== undefined ? { on: true, tokens, active } : null;
  } catch { return null; }
}
async function status(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const json = args.includes("--json");
  // #743: the record's URL first (the dashboard may have taken another free port), unless a URL or a fixed port is set in env (0 means any port)
  const rf = recordFile(env);
  let rec: { url?: unknown; state_file?: unknown } | null = null;
  try { rec = JSON.parse(readFileSync(rf, "utf8")); } catch { /* none */ }
  const url = !env.LOKI_CONTROL_URL && (!env.LOKI_CONTROL_PORT || env.LOKI_CONTROL_PORT === "0") && typeof rec?.url === "string" && isLoopbackHttp(rec.url) ? rec.url.replace(/\/+$/, "") : baseUrl(env);
  const st = readService(rec ? stateFileOf(rec, rf) : serviceFile(env)), sum = serviceSummary(st);
  const anyPort = /:0$/.test(url); // LOKI_CONTROL_PORT=0 with no record: there is no address to probe
  const extra = { stopped: st.stopped, failed: st.failed, restarts: sum.recent, last_restart: sum.last };
  try {
    if (anyPort) throw new Error("no running dashboard is recorded");
    const h = (await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })).json()) as { service?: string; pid?: number };
    if (h.service !== "loki-control") throw new Error("not a loki control plane");
    let runs: string;
    let total: number | null = null;
    try {
      const res = await fetch(`${url}/v1/runs?limit=1`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const r = (await res.json()) as { total?: unknown };
      if (typeof r.total !== "number") throw new Error("no total in response");
      total = r.total;
      runs = `${r.total} runs`;
    } catch (e) {
      runs = `runs: unknown (${(e as Error).message})`;
    }
    const ten = await tenancyStatus(url, env); // null with tenancy off: the output below is then as before
    if (json) {
      const port = Number(new URL(url).port) || null;
      process.stdout.write(`${JSON.stringify({ running: true, pid: h.pid ?? null, port, url, runs: total, ...extra, stopped: null, ...(ten ? { tenancy: ten } : {}) })}\n`);
      return 0;
    }
    process.stdout.write(`loki control: up at ${url} (pid ${h.pid}), ${runs}${ten && ten.tokens !== 0 ? `; ${tenancyLine(ten)}` : ""}${sum.up ? `; ${sum.up}` : ""}\n${await sharedLines(url, env)}`);
    return 0;
  } catch (e) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ running: false, pid: null, port: null, url, runs: null, error: (e as Error).message, ...extra })}\n`);
      return 1;
    }
    process.stdout.write(sum.down ? `loki control: ${sum.down}\n` : `loki control: not reachable at ${url} (${(e as Error).message}). Start it with: loki dashboard\n`);
    return 1;
  }
}

/** #743: why `loki start` must not start or revive the dashboard on its own, or null when it may. Off switches first (LOKI_CONTROL=0,
 *  LOKI_CONTROL_AUTOSTART=0, an operator's LOKI_CONTROL_URL); then a throwaway install, a temp or fixture repository (the shipper's own rules),
 *  CI and test runners. Those last two are lifted only by LOKI_CONTROL_ALLOW_TMP=1 together with a HOME that is itself under the temp root,
 *  so no knob can point an automatic start at a real HOME from a test. */
export function keepRefusal(env: NodeJS.ProcessEnv, repoDir: string, o: { throwaway?: boolean; origin?: string | null; tmpRoots?: string[] } = {}): string | null {
  if (env.LOKI_CONTROL === "0") return "the Control Plane is off (LOKI_CONTROL=0)";
  if (env.LOKI_CONTROL_AUTOSTART === "0") return "LOKI_CONTROL_AUTOSTART=0";
  if (env.LOKI_CONTROL_URL) return "LOKI_CONTROL_URL names the operator's own server";
  if (env.LOKI_CONTROL_ALLOW_TMP === "1" && isThrowawayPath(env.HOME || homedir(), o.tmpRoots)) return null;
  if (o.throwaway ?? isThrowawayInstall(env)) return "this install is a throwaway (temp or test) install";
  const { LOKI_CONTROL_ALLOW_TMP: _lifted, ...strict } = env;
  const repo = discoveryRefusal(repoDir, o.origin !== undefined ? o.origin : gitOrigin(repoDir, strict), strict, o.tmpRoots);
  if (repo) return repo;
  if (env.CI || env.LOKI_TEST || env.BATS_VERSION || env.BATS_TEST_FILENAME || env.PYTEST_CURRENT_TEST) return "a CI or test run";
  return null;
}

export interface KeepOpts extends EnsureOpts {
  repoDir: string;
  /** "start": the run's first call (an explicit start: it clears a stop and a give-up); "tick": the once-a-minute check while the run lives */
  why: "start" | "tick";
  /** dashboards this process already started (a tick stops after 3) */
  starts?: number;
  origin?: string | null;
  tmpRoots?: string[];
  /** test seam: runs after the decision to start and before the start lock (a stop that lands here must still win) */
  afterDecide?: () => void | Promise<void>;
}
export type KeepResult = { action: "refused" | "reused" | "started" | "restarting" | "failed"; reason?: string; url?: string };

/** #743 layer 2: what one `loki start` does for the dashboard. It never replaces another install's live dashboard and a tick never replaces any;
 *  only a "start" replaces this install's stale one (or one whose install is gone), exactly as `loki dashboard` does. Never throws. */
export async function keepControlPlane(env: NodeJS.ProcessEnv, o: KeepOpts): Promise<KeepResult> {
  try {
    const refused = keepRefusal(env, o.repoDir, o);
    if (refused) return { action: "refused", reason: refused };
    const svc = serviceFile(env, o), alive = o.alive ?? pidAlive;
    if (o.why === "tick") {
      const st = readService(svc);
      if (st.stopped) return { action: "refused", reason: "stopped by you" };
      if (st.failed) return { action: "refused", reason: `it gave up: ${st.failed.reason}` };
      if ((o.starts ?? 0) >= 3) return { action: "refused", reason: "this run already started it 3 times" };
    } else if (mayOwnHub(env, false, o).ok) clearStop(env, o);
    const rf = recordFile(env, o);
    let rec: { pid?: unknown; url?: unknown; install_path?: unknown; supervised?: unknown; state_file?: unknown } | null = null;
    try { rec = JSON.parse(readFileSync(rf, "utf8")); } catch { /* none */ }
    const pid = rec && Number.isInteger(rec.pid) && (rec.pid as number) > 1 ? (rec.pid as number) : null;
    if (rec && pid && pid !== process.pid && alive(pid) && typeof rec.url === "string" && isLoopbackHttp(rec.url)) {
      const url = rec.url.replace(/\/+$/, ""), h = await healthOf(url, 1000, o.fetchImpl);
      if (h) {
        if (!keeperMatches(h, pid)) return { action: "refused", reason: "the recorded PID is not this dashboard's" };
        const other = hubOfAnotherInstall(env, { exists: o.exists, file: rf }) !== null;
        if (other || o.why === "tick") return { action: "reused", url };
      } else if (wrapperPending(rec, pid, stateFileOf(rec, rf))) return { action: "restarting" };
    }
    await o.afterDecide?.();
    const r = await ensureControlPlane(env, { ...o, cwd: o.repoDir, unref: true, ...(o.why === "tick" ? { replace: false, mayStart: () => readService(svc).stopped === null } : {}) });
    return { action: r.started ? "started" : "reused", url: r.url };
  } catch (e) { return { action: "failed", reason: (e as Error).message.split("\n")[0]!.slice(0, 200) }; }
}

/** #743: called (fire and forget) by every `loki start`: one "start" call, then a "tick" every 60 s on an unref'd timer,
 *  one call at a time. It can never delay, fail or outlive the run. A failed first start prints one line, never fatal. Returns the stop. */
export function startKeeping(env: NodeJS.ProcessEnv, repoDir: string, o: Partial<KeepOpts> & { write?: (s: string) => void } = {}): () => void {
  if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) === "0") return () => {};
  let starts = 0, busy = false, done = false;
  const run = async (why: "start" | "tick"): Promise<void> => {
    if (busy || done) return;
    busy = true;
    try {
      const r = await keepControlPlane(env, { ...o, repoDir, why, starts });
      if (r.action === "started") starts++;
      if (why === "start" && (r.action === "started" || r.action === "reused") && !done) { const note = readPublishNotice(env, o); if (note) (o.write ?? ((t: string) => void process.stderr.write(t)))(note); }
      if (r.action === "failed" && why === "start" && !done) (o.write ?? ((t: string) => void process.stderr.write(t)))(`loki: the dashboard did not start: ${r.reason} (log: ~/.loki/control/serve.log). The run continues. Start it: loki dashboard\n`);
    } catch { /* never reaches the run */ } finally { busy = false; }
  };
  void run("start");
  const t = setInterval(() => { void run("tick"); }, 60_000);
  (t as { unref?: () => void }).unref?.();
  return () => { done = true; clearInterval(t); };
}

// ---------- `loki control unattended` and `loki control stop --all` (#827 fleet lane 2) ----------
// An opt-in login helper: nothing is installed unless a person runs `unattended install`. The unit (a LaunchAgent on macOS, a systemd user service
// and timer on Linux) runs one short pass, `unattended reconcile`, at login and every 15 minutes; it is never kept alive, so it cannot crash-loop.
// The pass resumes a program only when every one of these holds: no stop marker (~/.loki/control/STOP, written by `stop --all`); the program is
// the one a bare `loki start` in that folder would continue (the newest open record), and its record says wanted "running" (a missing field is not
// a yes); no live process holds the folder (its .loki/run.lock); and fewer than noProgressRounds resumes in a row made no progress (no new commit
// on the program branch and no newly proven line). It writes only wanted, stop_reason and resumes_without_progress in a record (re-read, merged,
// written atomically); its own progress baselines and its last pass live in ~/.loki/control/unattended.json.

export const UNATTENDED_LABEL = "dev.autonomi.loki.unattended";
export const UNATTENDED_INTERVAL_S = 900;
const UNATTENDED_USAGE = `Usage: loki control unattended <install | uninstall | status | resume>

Opt-in: lets an open program continue after a reboot, a logout or a closed terminal. Nothing is installed unless you run install.
  install     Write a login helper (macOS: a LaunchAgent; Linux: a systemd user service and timer) that, at login and every 15 minutes,
              runs one pass: for each folder whose open program says it should be running, and where no run is active, it runs a
              non-interactive \`loki start\` there and exits. It never keeps anything running by itself.
  uninstall   Unload the helper and remove exactly the file(s) install wrote
  status      Whether it is installed, the stop marker, and when it last ran and what it did
  resume      Clear the stop that \`loki control stop --all\` set (it changes no program; a program that was stopped stays stopped)
  reconcile   The one pass the helper runs (you can run it by hand)

\`loki control stop --all\` (the same kill switch as \`loki stop --all\`) marks every registered open program stopped, sets a stop marker the helper
checks before anything else, and stops every live Loki 10 run in the registered checkouts.

It also starts the Hub when it is not running, unless you stopped it. A Hub ended by a plain kill or Ctrl-C before a restart of this
computer counts as ended by the restart; \`loki dashboard stop\` is the stop that stands.
`;
const UNATTENDED_LIMITS = [
  "What it cannot do:",
  "  - On macOS it starts after you log in, not at a bare reboot with nobody logged in.",
  "  - No work happens while the machine sleeps.",
  "  - An expired login (claude, gh) or a provider usage limit still needs time or a person.",
  "  - A program that resumes without progress is held after a few tries; it then waits for you.",
  "  - The helper carries only PATH and HOME: a key or setting you export in your shell is not there, so a program that needs one fails and is held.",
];

const controlDir = (env: NodeJS.ProcessEnv): string => join(env.HOME || homedir(), ".loki", "control");
export const stopMarkerPath = (env: NodeJS.ProcessEnv): string => join(controlDir(env), "STOP");
const unattendedStatePath = (env: NodeJS.ProcessEnv): string => join(controlDir(env), "unattended.json");
const unattendedLogPath = (env: NodeJS.ProcessEnv): string => join(controlDir(env), "unattended.log");

/** The two units this install can write: the login helper above, and the Hub itself (`loki dashboard service`), which is `loki control serve` kept running. */
export type UnitKind = "unattended" | "hub";
export const HUB_LABEL = "dev.autonomi.loki.hub";
const hubLogPath = (env: NodeJS.ProcessEnv): string => join(controlDir(env), "hub.log");

/** The files the unit consists of on this platform, under HOME only (an inherited XDG_CONFIG_HOME could point outside it), or null when unsupported.
 *  The Hub's unit is one file on either system; the helper's is a service and a timer on Linux. */
export function unattendedFiles(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, kind: UnitKind = "unattended"): string[] | null {
  const home = env.HOME || homedir(), hub = kind === "hub";
  if (platform === "darwin") return [join(home, "Library", "LaunchAgents", `${hub ? HUB_LABEL : UNATTENDED_LABEL}.plist`)];
  if (platform === "linux") { const d = join(home, ".config", "systemd", "user"); return hub ? [join(d, "loki-hub.service")] : [join(d, "loki-unattended.service"), join(d, "loki-unattended.timer")]; }
  return null;
}

/** The command the helper runs and the one it starts in a folder: bun with the safe flags and this install's entry, absolute paths (a login
 *  service starts with a bare PATH). Null when this install has no entry. */
export function lokiEntryArgv(env: NodeJS.ProcessEnv): string[] | null {
  const entry = [join(REPO_ROOT, "loki-ts/dist/loki.js"), join(REPO_ROOT, "loki-ts/src/cli.ts")].find((p) => existsSync(p));
  const bun = Bun.which("bun", { PATH: env.PATH ?? "" }) ?? process.execPath;
  return entry && bun ? [bun, ...SAFE_BUN_FLAGS, entry] : null;
}

/** What a unit names: the `loki` on PATH when it is this install's launcher, a path an update keeps. Else the versioned one above. */
export function stableLokiArgv(env: NodeJS.ProcessEnv): string[] | null {
  const launcher = Bun.which("loki", { PATH: absoluteEntries(env.PATH ?? "") });
  try {
    if (launcher && realpathSync(launcher) === realpathSync(join(REPO_ROOT, "bin/loki"))) return [launcher];
  } catch { /* a dangling link or no launcher in this install: the versioned path */ }
  return lokiEntryArgv(env);
}

/** The command the installed unit starts, read as data and never run. Null when there is no unit or it names none. */
function unitStarts(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] | null {
  const file = unattendedFiles(env, platform)?.[0];
  if (!file) return null;
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  if (platform === "linux") {
    const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
    const argv = [...(line ?? "").matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$$"));
    return argv.length ? argv : null;
  }
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  const argv = [...(array ?? "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  return argv.length ? argv : null;
}

const goneFrom = (argv: string[]): string | undefined => argv.find((a) => isAbsolute(a) && !existsSync(a));

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The LaunchAgent: for the helper RunAtLoad plus StartInterval 900, no KeepAlive; for the Hub (kind "hub") RunAtLoad plus KeepAlive, so it starts at
 *  login and again whenever it stops. Only PATH and HOME go in its environment (no token, no other variable). */
export function launchdPlist(entry: string[], env: NodeJS.ProcessEnv, kind: UnitKind = "unattended"): string {
  const hub = kind === "hub", home = env.HOME || homedir(), log = hub ? hubLogPath(env) : unattendedLogPath(env), file = unattendedFiles(env, "darwin", kind)![0]!;
  const cmd = hub ? "loki dashboard service install" : "loki control unattended install", gone = hub ? "loki dashboard service uninstall" : "loki control unattended uninstall";
  const args = [...entry, "control", ...(hub ? ["serve"] : ["unattended", "reconcile"])].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`${cmd}\`. Remove it with: ${gone}
     (by hand: launchctl bootout gui/$(id -u) ${xml(file)}; rm ${xml(file)}) -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${hub ? HUB_LABEL : UNATTENDED_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(env.PATH ?? "/usr/bin:/bin")}</string>
    <key>HOME</key>
    <string>${xml(home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
${hub ? "  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>10</integer>" : `  <key>StartInterval</key>\n  <integer>${UNATTENDED_INTERVAL_S}</integer>`}
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

const sdq = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
/** The systemd user service (oneshot, no Restart) and its timer (1 minute after the user manager starts, then every 15 minutes). For the Hub (kind
 *  "hub") one service, Restart=always, wanted by the user's default target; its timer is empty. */
export function systemdUnits(entry: string[], env: NodeJS.ProcessEnv, kind: UnitKind = "unattended"): { service: string; timer: string } {
  const [svc, tim] = unattendedFiles(env, "linux", kind)! as [string, string], home = env.HOME || homedir(), log = unattendedLogPath(env);
  if (kind === "hub") {
    const head = `# Written by \`loki dashboard service install\`. Remove it with: loki dashboard service uninstall\n# (by hand: systemctl --user disable --now loki-hub.service; rm ${svc})\n`;
    return { service: `${head}[Unit]\nDescription=Loki Hub (keeps loki control serve running)\nAfter=network-online.target\n\n[Service]\nType=simple\nEnvironment=${sdq(`PATH=${env.PATH ?? "/usr/bin:/bin"}`)}\nEnvironment=${sdq(`HOME=${home}`)}\nExecStart=${[...entry, "control", "serve"].map(sdq).join(" ")}\nRestart=always\nRestartSec=10\nStandardOutput=append:${hubLogPath(env)}\nStandardError=append:${hubLogPath(env)}\n\n[Install]\nWantedBy=default.target\n`, timer: "" };
  }
  const head = `# Written by \`loki control unattended install\`. Remove it with: loki control unattended uninstall\n# (by hand: systemctl --user disable --now loki-unattended.timer; rm ${svc} ${tim})\n`;
  return {
    service: `${head}[Unit]\nDescription=Loki Mode: resume open programs that should be running (one pass)\n\n[Service]\nType=oneshot\nKillMode=process\nEnvironment=${sdq(`PATH=${env.PATH ?? "/usr/bin:/bin"}`)}\nEnvironment=${sdq(`HOME=${home}`)}\nExecStart=${[...entry, "control", "unattended", "reconcile"].map(sdq).join(" ")}\nStandardOutput=append:${log}\nStandardError=append:${log}\n`,
    timer: `${head}[Unit]\nDescription=Loki Mode: unattended resume pass every 15 minutes\n\n[Timer]\nOnStartupSec=1min\nOnUnitActiveSec=${UNATTENDED_INTERVAL_S / 60}min\nUnit=loki-unattended.service\n\n[Install]\nWantedBy=timers.target\n`,
  };
}

/** Why this process must not load a service or start a run on its own, or null. A CI or test run, or a HOME in a temp folder, never does. */
export function unattendedRefusal(env: NodeJS.ProcessEnv): string | null {
  if (env.CI || env.LOKI_TEST || env.BATS_VERSION || env.BATS_TEST_FILENAME || env.PYTEST_CURRENT_TEST) return "a CI or test run";
  if (isThrowawayPath(env.HOME || homedir())) return "HOME is in a temporary folder";
  return null;
}

export interface UnattendedDeps {
  platform?: NodeJS.Platform;
  /** runs launchctl or systemctl (tests record the call; the default refuses under unattendedRefusal) */
  run?: (argv: string[]) => { ok: boolean; out: string };
  /** starts `loki start` detached in a folder (tests record the call; the default refuses under unattendedRefusal) */
  spawn?: (argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string }) => number | undefined;
  entry?: string[];
  uid?: number;
  now?: () => number;
  /** when this computer started, in ms since the epoch */
  bootAt?: number;
  out?: (s: string) => void;
}

/** Whether the installed login helper can bring the Hub back. A systemd unit written before 13.54.0 has no KillMode=process, so systemd ends what the pass started
 *  as soon as the pass is over: it counts only once it is installed again. */
export function helperStartsHub(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const files = unattendedFiles(env, platform);
  if (!files?.every((f) => existsSync(f))) return false;
  if (goneFrom(unitStarts(env, platform) ?? [])) return false; // a unit whose program is gone starts nothing
  if (platform !== "linux") return true;
  try { return /^KillMode=process$/m.test(readFileSync(files[0]!, "utf8")); } catch { return false; }
}

/** The pass's half of a restart: starts the Hub when none runs and nothing but the shutdown ended it. A person's stop (cli, ui, or a signal since
 *  this computer started) and a give-up since then stand, and the Hub's own service, where installed, is left to do it. */
function startHubAfterRestart(env: NodeJS.ProcessEnv, d: UnattendedDeps, entry: string[], spawn: NonNullable<UnattendedDeps["spawn"]>, out: (s: string) => void): void {
  if (env.LOKI_CONTROL === "0" || env.LOKI_CONTROL_URL || !mayOwnHub(env, false).ok) return; // the same refusals as ensureControlPlane
  const platform = d.platform ?? process.platform;
  if (unattendedFiles(env, platform, "hub")?.some((f) => existsSync(f))) return;
  const bootAt = d.bootAt ?? (d.now ?? Date.now)() - uptime() * 1000;
  try {
    const file = recordFile(env), rec = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
    // a record from before this computer started names a process that is gone, whoever has its pid now
    if (typeof rec.pid === "number" && pidAlive(rec.pid) && statSync(file).mtimeMs >= bootAt) return;
  } catch { /* no record: no Hub that this machine knows of */ }
  const svc = serviceFile(env), st = readService(svc), since = (at: string): boolean => !(Date.parse(at) < bootAt);
  if (st.stopped && (st.stopped.by !== "signal" || since(st.stopped.at))) return;
  if (st.failed && since(st.failed.at)) return;
  if (platform === "linux" && existsSync(unattendedFiles(env, platform)![0]!) && !helperStartsHub(env, platform)) {
    out("loki unattended: the Hub is not running, and this helper was installed by an older Loki that cannot keep it up. Run once: loki control unattended install\n");
    return;
  }
  try {
    mkdirSync(controlDir(env), { recursive: true, mode: 0o700 });
    if (st.stopped) writeService(svc, (s) => (s.stopped?.by === "signal" && !since(s.stopped.at) ? { stopped: null } : {})); // read again: a stop a person made meanwhile stands, and serve honours it
    const pid = spawn([...entry, "control", "serve"], { cwd: controlDir(env), env: { ...env, LOKI_CONTROL: "1", LOKI_NO_BROWSER: "1", LOKI_CONTROL_SPAWNED_BY: "ensure" }, log: unattendedLogPath(env) });
    out(`loki unattended: started the Hub, which was not running after the restart${pid ? ` (process ${pid})` : ""}\n`);
  } catch (e) { out(`loki unattended: could not start the Hub: ${(e as Error).message.split("\n")[0]}\n`); }
}

function defaultRun(env: NodeJS.ProcessEnv): (argv: string[]) => { ok: boolean; out: string } {
  return (argv) => {
    const why = unattendedRefusal(env);
    if (why) return { ok: false, out: `not run here (${why})` };
    try { const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 15_000 }); return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim().split("\n")[0] ?? "" }; } catch (e) { return { ok: false, out: (e as Error).message.split("\n")[0]! }; }
  };
}

interface UnattendedState { v: 1; baselines: Record<string, { head: string | null; proven: number; at: string }>; last: { at: string; stop_marker: boolean; actions: { folder: string; record: string | null; action: string; reason: string }[] } | null }
function readUnattendedState(env: NodeJS.ProcessEnv): UnattendedState {
  try {
    const j = JSON.parse(readFileSync(unattendedStatePath(env), "utf8")) as Partial<UnattendedState>;
    return { v: 1, baselines: j.baselines && typeof j.baselines === "object" ? j.baselines : {}, last: j.last && typeof j.last === "object" ? j.last : null };
  } catch { return { v: 1, baselines: {}, last: null }; }
}
function writeUnattendedState(env: NodeJS.ProcessEnv, s: UnattendedState): void {
  mkdirSync(controlDir(env), { recursive: true, mode: 0o700 });
  atomicWriteJson(unattendedStatePath(env), s);
}

/** The program records in a folder (.loki/milestones/<16 hex>.json holding waves, acceptance and a goal), read as plain JSON, open ones only
 *  (complete is not true), newest first: the first is the one a bare `loki start` there continues. */
export function openProgramRecords(folder: string): { path: string; mtime: number; rec: Record<string, unknown> }[] {
  const dir = join(folder, ".loki", "milestones"), out: { path: string; mtime: number; rec: Record<string, unknown> }[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const path = join(dir, n);
    try {
      const r = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (!r || typeof r !== "object" || !Array.isArray(r.waves) || !Array.isArray(r.acceptance) || typeof r.goal !== "string" || r.complete === true) continue;
      out.push({ path, mtime: statSync(path).mtimeMs, rec: r });
    } catch { /* unreadable: not a program */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
}

/** Sets only the given shared fields (wanted, stop_reason, resumes_without_progress) in a program record: re-read from disk, merged, written
 *  atomically, so every other field (and a driver's newer write) is kept. False when the record is gone or now belongs to another goal. */
export function setProgramFields(path: string, spec: unknown, f: { wanted?: "stopped" | "held"; stop_reason?: string; resumes_without_progress?: number }): boolean {
  try { return withGate(path + ".gate", () => {
    const disk = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!disk || typeof disk !== "object" || disk.spec_sha256 !== spec) return false;
    atomicWriteJson(path, { ...disk, ...f });
    return true;
  }); } catch { return false; }
}

/** A live process holds the folder: its .loki/run.lock names a pid whose start time still matches (read only, never taken). */
function folderHolder(folder: string): number | null {
  try {
    const j = JSON.parse(readFileSync(folderLockPath(folder), "utf8")) as { pid?: unknown; start?: unknown };
    return typeof j.pid === "number" && typeof j.start === "string" && processStartTime(j.pid) === j.start ? j.pid : null;
  } catch { return null; }
}

const progressOf = (folder: string, rec: Record<string, unknown>): { head: string | null; proven: number } => {
  const ref = typeof rec.branch === "string" && rec.branch.trim() ? rec.branch.trim() : "HEAD";
  let head: string | null = null;
  try { head = safeGit(folder, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { timeout: 5000 }).trim() || null; } catch { head = null; }
  const proven = (rec.acceptance as unknown[]).filter((l) => !!l && typeof l === "object" && (l as { state?: unknown }).state === "proven").length;
  return { head, proven };
};

/** One pass of the helper. Never throws for one folder; each decision is one line and is kept as the last pass in unattended.json. */
export function reconcileUnattended(env: NodeJS.ProcessEnv, d: UnattendedDeps = {}): number {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), now = new Date((d.now ?? Date.now)()).toISOString();
  const state = readUnattendedState(env), actions: NonNullable<UnattendedState["last"]>["actions"] = [];
  const say = (folder: string, record: string | null, action: string, reason: string): void => { actions.push({ folder, record, action, reason }); out(`loki unattended: ${action} ${folder}: ${reason}\n`); };
  const stopped = existsSync(stopMarkerPath(env));
  if (stopped) out(`loki unattended: stopped by \`loki control stop --all\` (${stopMarkerPath(env)}); nothing resumed. Clear it with: loki control unattended resume\n`);
  else {
    const entry = d.entry ?? lokiEntryArgv(env), n = noProgressRounds(env);
    const spawn = d.spawn ?? ((argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string }): number | undefined => { const why = unattendedRefusal(env); if (why) throw new Error(`not started here (${why})`); return startDetached(argv, o); });
    if (entry) startHubAfterRestart(env, d, entry, spawn, out);
    for (const folder of registeredCheckouts(env)) {
      const progs = openProgramRecords(folder);
      if (!progs.length) continue;
      const top = progs[0]!, rec = top.rec, wanted = rec.wanted;
      if (wanted !== "running") { say(folder, top.path, "skipped", wanted === undefined ? "its program record does not say it should be running" : `its program is ${String(wanted)}${typeof rec.stop_reason === "string" && rec.stop_reason ? ` (${rec.stop_reason})` : ""}`); continue; }
      if (!runLockOn(env)) { say(folder, top.path, "skipped", "the one-run-per-folder lock is off (LOKI_RUN_LOCK=0), so a live run there cannot be told apart"); continue; }
      const holder = folderHolder(folder);
      if (holder !== null) { say(folder, top.path, "skipped", `a run is already active there (process ${holder})`); continue; }
      if (!entry) { say(folder, top.path, "skipped", "this install has no loki entry to start"); continue; }
      const cur = progressOf(folder, rec), base = state.baselines[top.path];
      const prev = typeof rec.resumes_without_progress === "number" && Number.isInteger(rec.resumes_without_progress) && rec.resumes_without_progress >= 0 ? rec.resumes_without_progress : 0;
      const count = base ? (cur.head !== base.head || cur.proven > base.proven ? 0 : prev + 1) : 0; // no baseline: this helper has not resumed it since a person last did, so counting starts again
      if (count >= n) {
        const reason = `resumed ${n} times with no progress`;
        if (setProgramFields(top.path, rec.spec_sha256, { wanted: "held", stop_reason: reason, resumes_without_progress: count })) say(folder, top.path, "held", `${reason}; it waits for you (run loki start there yourself)`);
        else say(folder, top.path, "skipped", "its program record changed or could not be written");
        delete state.baselines[top.path];
        continue;
      }
      if (count !== prev && !setProgramFields(top.path, rec.spec_sha256, { resumes_without_progress: count })) { say(folder, top.path, "skipped", "its program record changed or could not be written"); continue; }
      const childEnv: NodeJS.ProcessEnv = { ...env, LOKI_NONINTERACTIVE: "1" };
      delete childEnv.LOKI_NO_RESUME;
      try {
        const pid = spawn([...entry, "start"], { cwd: folder, env: childEnv, log: unattendedLogPath(env) });
        state.baselines[top.path] = { ...cur, at: now };
        say(folder, top.path, "resumed", `loki start${pid ? ` (process ${pid})` : ""}${count ? `; ${count} earlier resume${count === 1 ? "" : "s"} in a row made no progress` : ""}`);
      } catch (e) { say(folder, top.path, "skipped", `could not start: ${(e as Error).message.split("\n")[0]}`); }
    }
    if (!actions.length) out("loki unattended: no open program to resume\n");
  }
  state.last = { at: now, stop_marker: stopped, actions };
  try { writeUnattendedState(env, state); } catch (e) { out(`loki unattended: could not record this pass: ${(e as Error).message.split("\n")[0]}\n`); }
  return 0;
}

/** The program half of the kill switch: the stop marker first (the helper reads it before anything else), then wanted "stopped" in every registered open
 *  program. killSwitch runs it, then stops the runs that are active now. With `goal` (a program id, the 16 hex of its record) it is `loki control stop
 *  --goal`: the same walk narrowed to that one record, no stop marker (other programs go on), and the driver run prog-<id> that holds its folder is
 *  stopped through its verified folder record. */
export function stopAllPrograms(env: NodeJS.ProcessEnv, d: UnattendedDeps & { goal?: string; reason?: string } = {}): number {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), at = new Date((d.now ?? Date.now)()).toISOString(), one = d.goal;
  const why = one ? `stopped by you (loki control stop --goal${d.reason ? `, ${d.reason}` : ""}, ${at})` : `stopped by you (loki control stop --all, ${at})`;
  if (!one) {
    mkdirSync(controlDir(env), { recursive: true, mode: 0o700 });
    atomicWriteJson(stopMarkerPath(env), { at, by: "loki control stop --all" });
  }
  let n = 0, failed = 0, left = 0, found = 0;
  for (const folder of registeredCheckouts(env)) for (const p of openProgramRecords(folder).reverse()) { // oldest first, so the folder keeps its newest record (the one a bare start continues)
    if (one && basename(p.path) !== `${one}.json`) continue;
    found++;
    if (p.rec.wanted === "stopped" || p.rec.wanted === "held") { left++; continue; } // already stopped or held: its own reason is kept
    if (setProgramFields(p.path, p.rec.spec_sha256, { wanted: "stopped", stop_reason: why })) { n++; if (one) stopDriver(folder, `prog-${one}`, out); } else failed++;
  }
  if (one) {
    if (!found) { out(`loki control: no open goal ${one} in the registered checkouts, so nothing was stopped on this machine.\n`); return NO_GOAL_HERE; }
    out(`loki control: goal ${one} ${n ? "marked stopped" : left ? "was already stopped or held (left as it was)" : "could not be written"}.\n`);
    return failed ? 3 : 0;
  }
  out(`loki control: stop marker set (${stopMarkerPath(env)}); ${n} open program${n === 1 ? "" : "s"} marked stopped${left ? `, ${left} already stopped or held (left as they were)` : ""}${failed ? `, ${failed} could not be written` : ""}.\n`);
  out("The unattended helper starts nothing until: loki control unattended resume\n");
  return failed ? 1 : 0;
}

/** The exit code of a stop for a goal this machine has no open record of. With --fleet the goal may still run at the Hub, and then this is no failure. */
const NO_GOAL_HERE = 1;

/** SIGTERM to the process that holds this folder's run record, only when the record names this run and its start time still matches (never by name). */
function stopDriver(folder: string, runId: string, out: (s: string) => void): void {
  try {
    const j = JSON.parse(readFileSync(folderLockPath(folder), "utf8")) as { pid?: unknown; start?: unknown; run_id?: unknown };
    if (j.run_id !== runId || typeof j.pid !== "number" || typeof j.start !== "string" || processStartTime(j.pid) !== j.start) return;
    process.kill(j.pid, "SIGTERM");
    out(`Stopped run ${runId} (SIGTERM to pid ${j.pid})\n`);
  } catch { /* no live driver: the record alone stops it */ }
}

/** `loki control stop --goal ID [--reason TEXT]` without --fleet: that one program only. */
export function stopOneGoal(env: NodeJS.ProcessEnv, id: string, reason?: string, d: UnattendedDeps = {}): number {
  return stopAllPrograms(env, { ...d, goal: id, ...(reason ? { reason } : {}) });
}

/** The one kill switch, two spellings: `loki stop --all` (autonomy/loki cmd_stop) and `loki control stop --all`. Marks every registered open program
 *  stopped (stopAllPrograms), then stops every live Loki 10 run in this folder, the registered checkouts and projects and Loki's own checkouts through its
 *  verified run.pid (run_status.ts runStopAllVerb). Never by name or pattern. */
export async function killSwitch(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): Promise<number> {
  const a = stopAllPrograms(env);
  const b = (await import("./run_status.ts")).runStopAllVerb(env, cwd);
  return a || b;
}

export interface FleetStopDeps { fetchImpl?: typeof fetch; killSwitch?: (env: NodeJS.ProcessEnv) => Promise<number>; stopGoal?: (env: NodeJS.ProcessEnv, id: string, reason?: string) => number; out?: (s: string) => void; err?: (s: string) => void }
interface StopSeen { id: string; kind: string; target: string; reason: string | null; by: string; at: string; lifted_at: string | null; lifted_by: string | null; reached: { gates: number; boxes: number; items: number; not_reached: string[]; still_alive: string[] } }
const FLEET_STOP_USAGE = "Usage: loki control stop --all --fleet [--reason TEXT] | stop --goal ID --fleet [--reason TEXT] | stop --fleet --org ID | stop --fleet --run ID | stop --fleet --lift STOP_ID\n";

/** `loki control stop --fleet`: the stop reaches the Hub this machine is connected to, and the boxes of this install. With --all it first does today's
 *  local kill switch. Exit 1 when the Hub cannot be reached (the local stop has been done by then) or refuses; it says which. */
export async function fleetStop(args: string[], env: NodeJS.ProcessEnv, d: FleetStopDeps = {}): Promise<number> {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  const known = new Set(["--all", "--fleet", "--goal", "--org", "--run", "--reason", "--lift"]), withValue = new Set(["--goal", "--org", "--run", "--reason", "--lift"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!known.has(a)) { err(`loki control stop: unexpected argument '${a}'\n${FLEET_STOP_USAGE}`); return 2; }
    if (withValue.has(a)) { if (!args[i + 1] || args[i + 1]!.startsWith("--")) { err(`loki control stop: ${a} needs a value\n${FLEET_STOP_USAGE}`); return 2; } i++; }
  }
  const org = flag(args, "--org"), run = flag(args, "--run"), lift = flag(args, "--lift"), reason = flag(args, "--reason"), all = args.includes("--all"), goal = flag(args, "--goal");
  const chosen = [all, !!org, !!run, !!lift, !!goal].filter(Boolean).length;
  if (chosen !== 1) { err(`loki control stop --fleet: name exactly one of --all, --goal, --org, --run, --lift\n${FLEET_STOP_USAGE}`); return 2; }
  let code = 0;
  if (all) code = await (d.killSwitch ?? ((e: NodeJS.ProcessEnv) => killSwitch(e)))(env);
  if (goal) code = (d.stopGoal ?? stopOneGoal)(env, goal, reason);
  const here = all || (goal !== undefined && code === 0); // what the sentences below may say was stopped on this machine
  if (goal && code === NO_GOAL_HERE) code = 0; // it may run at the Hub only
  const url = baseUrl(env), f = d.fetchImpl ?? fetch;
  const path = lift ? `/v1/stop/${encodeURIComponent(lift)}/lift` : "/v1/stop";
  const body = lift ? {} : { scope: all ? "all" : goal ? "goal" : org ? "org" : "run", ...(org || run || goal ? { target: org ?? run ?? goal } : {}), ...(reason ? { reason } : {}) };
  let seen: StopSeen | null = null;
  try {
    const r = await f(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...hubHeaders(env, url) }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) }); // the Hub answers once it has been to every gate and box
    const j = (await r.json().catch(() => ({}))) as { stop?: StopSeen; error?: string };
    if (!r.ok || !j.stop) { err(`loki control stop: the Hub at ${url} refused (${r.status}): ${j.error ?? "no reason given"}. ${here ? "The local stop was done." : "Nothing was stopped."}\n`); return 1; }
    seen = j.stop;
  } catch (e) {
    err(`loki control stop: the Hub at ${url} could not be reached (${(e as Error).message}). ${here ? "The local stop was done; the Hub's runners and boxes were not told." : "Nothing was stopped."}\n`);
    return 1;
  }
  let local: { gates: number; boxes: number; failed: string[] } | null = null;
  if (all && !lift) {
    try {
      const driver = (await import("../runner/box/open.ts")).openDriver(env);
      if (driver) local = await (await import("../runner/box/sweep.ts")).stopBoxes(driver, {});
    } catch (e) { err(`loki control stop: this machine's boxes could not be stopped (${(e as Error).message})\n`); code = 1; }
  }
  const rc = seen.reached;
  out(`${lift ? "Lifted" : "Stopped"}: ${seen.kind} ${seen.target} (stop ${seen.id})\n`);
  out(`By ${seen.lifted_by ?? seen.by} at ${seen.lifted_at ?? seen.at}${seen.reason ? `, reason: ${seen.reason}` : ""}\n`);
  if (!lift) {
    out(`Reached: ${rc.gates} gates, ${rc.boxes} boxes, ${rc.items} work items${local ? `; on this machine ${local.gates} gates and ${local.boxes} boxes` : ""}\n`);
    const missed = [...rc.not_reached, ...(local?.failed ?? []).map((x) => `box ${x}: could not be stopped`)];
    out(`Not reached: ${missed.length ? missed.join("; ") : "none"}\n`);
    out(`Stays alive: ${rc.still_alive.length ? rc.still_alive.join("; ") : "nothing the Hub knows of"}\n`);
    if (local?.failed.length) code = 1;
  }
  return code;
}

export function unattended(args: string[], env: NodeJS.ProcessEnv, d: UnattendedDeps = {}): number {
  const [sub, ...rest] = args, out = d.out ?? ((s: string) => void process.stdout.write(s)), err = (s: string): void => void process.stderr.write(s);
  if (!sub || ["help", "--help", "-h"].includes(sub)) { out(UNATTENDED_USAGE); return sub ? 0 : 2; }
  if (rest.length) { err(`loki control unattended ${sub}: unexpected argument '${rest[0]}'\n${UNATTENDED_USAGE}`); return 2; }
  const platform = d.platform ?? process.platform, files = unattendedFiles(env, platform), run = d.run ?? defaultRun(env);
  const uid = d.uid ?? process.getuid?.() ?? 0, gui = `gui/${uid}`;
  switch (sub) {
    case "reconcile": return reconcileUnattended(env, d);
    case "resume": {
      const m = stopMarkerPath(env);
      if (!existsSync(m)) { out("loki control: no stop marker is set; nothing to clear.\n"); return 0; }
      rmSync(m, { force: true });
      out(`loki control: removed the stop marker (${m}). The helper may resume programs whose record says they should be running; a program marked stopped or held stays that way.\n`);
      return 0;
    }
    case "status": {
      if (!files) { out(`loki control unattended: not available on ${platform} (macOS and Linux only).\n`); return 0; }
      const have = files.filter((f) => existsSync(f)), st = readUnattendedState(env);
      out(have.length === files.length ? `installed: ${have.join(", ")}\n` : have.length ? `partly installed (${have.join(", ")}); run install again or uninstall\n` : "not installed (opt-in: loki control unattended install)\n");
      const starts = unitStarts(env, platform);
      if (starts) {
        const gone = goneFrom(starts), now = d.entry ?? stableLokiArgv(env);
        if (gone) out(`the installed unit starts ${gone}, which no longer exists, so the helper does nothing. Run once: loki control unattended install\n`);
        else if (now && [...now, "control", "unattended", "reconcile"].join("\0") !== starts.join("\0"))
          out(`installed by another version of Loki: the unit starts ${starts[starts.indexOf("control") - 1] ?? starts[0]}. It still runs. To point it at the path that stays the same across updates, run once: loki control unattended install\n`);
      }
      out(existsSync(stopMarkerPath(env)) ? `stop marker: set (${stopMarkerPath(env)}); nothing is resumed until: loki control unattended resume\n` : "stop marker: none\n");
      if (!st.last) out("last pass: never\n");
      else {
        out(`last pass: ${st.last.at}${st.last.stop_marker ? " (stopped by the marker)" : ""}${st.last.actions.length ? "" : ", nothing to do"}\n`);
        for (const a of st.last.actions) out(`  ${a.action} ${a.folder}: ${a.reason}\n`);
      }
      return 0;
    }
    case "install": {
      if (!files) { err(`loki control unattended: not available on ${platform}; it supports macOS (launchd) and Linux (systemd user units). Nothing was written.\n`); return 2; }
      const entry = d.entry ?? stableLokiArgv(env);
      if (!entry) { err("loki control unattended: this install has no loki entry (loki-ts/dist/loki.js or loki-ts/src/cli.ts). Nothing was written.\n"); return 1; }
      mkdirSync(controlDir(env), { recursive: true, mode: 0o700 }); // the helper's log goes here
      if (platform === "darwin") {
        const f = files[0]!;
        mkdirSync(dirname(f), { recursive: true });
        atomicWriteText(f, launchdPlist(entry, env));
        out(`loki control: wrote ${f}\n`);
        run(["launchctl", "bootout", gui, f]); // a reinstall replaces a loaded copy; not loaded is fine
        const r = run(["launchctl", "bootstrap", gui, f]);
        out(r.ok ? "Loaded it: it runs now, at every login, and every 15 minutes.\n" : `Not loaded (${r.out}). It loads at your next login, or now with: launchctl bootstrap ${gui} ${f}\n`);
      } else {
        const u = systemdUnits(entry, env), [svc, tim] = files as [string, string];
        mkdirSync(dirname(svc), { recursive: true });
        atomicWriteText(svc, u.service); atomicWriteText(tim, u.timer);
        out(`loki control: wrote ${svc}\nloki control: wrote ${tim}\n`);
        const a = run(["systemctl", "--user", "daemon-reload"]), b = a.ok ? run(["systemctl", "--user", "enable", "--now", "loki-unattended.timer"]) : a;
        out(b.ok ? "Enabled the timer: it runs a minute after you log in and every 15 minutes.\n" : `Not enabled (${b.out}). Enable it with: systemctl --user daemon-reload && systemctl --user enable --now loki-unattended.timer\n`);
        out(`To keep it running after you log out and start it at boot, run this yourself once: loginctl enable-linger ${env.USER || env.LOGNAME || "$USER"}\n`);
      }
      if (!d.entry && entry.length > 1) out(`No loki on PATH leads to this install, so the unit names ${entry[entry.length - 1]}. If an update moves this folder, run loki control unattended install again.\n`);
      out("Remove it with: loki control unattended uninstall\n");
      for (const l of UNATTENDED_LIMITS) out(`${l}\n`);
      return 0;
    }
    case "uninstall": {
      if (!files) { err(`loki control unattended: not available on ${platform}; nothing to remove.\n`); return 2; }
      const have = files.filter((f) => existsSync(f));
      if (!have.length) { out("loki control unattended: not installed; nothing was removed.\n"); return 0; }
      if (platform === "darwin") run(["launchctl", "bootout", gui, files[0]!]);
      else run(["systemctl", "--user", "disable", "--now", "loki-unattended.timer"]);
      for (const f of have) { rmSync(f, { force: true }); out(`loki control: removed ${f}\n`); }
      if (platform !== "darwin") run(["systemctl", "--user", "daemon-reload"]);
      return 0;
    }
    default:
      err(`loki control unattended: unknown command '${sub}'\n${UNATTENDED_USAGE}`);
      return 2;
  }
}

// THE HUB FOR OTHER PEOPLE: the network switch (`share`), the Hub as a service (`service`, `link`) and computers that use a shared Hub (`connect`).
// All of it is plain calls to the Hub's own routes (PUT and GET /v1/share, POST /open/ask) or one unit file; none of it holds the Hub's token in an
// argument list or an environment, and the unit holds PATH and HOME only.

export interface HubCmdDeps extends UnattendedDeps {
  fetchImpl?: typeof fetch;
  err?: (s: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** the Hub of this computer (tests); otherwise the running one, started first when needed */
  url?: string;
  /** how long a restart may take before it is called stuck (default 60 s) */
  waitMs?: number;
  /** opens a page in the browser; false means nothing was opened (tests record the call) */
  openUrl?: (url: string) => boolean;
  host?: string;
}

const HUB_NAPS = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const hubOut = (d: HubCmdDeps): ((s: string) => void) => d.out ?? ((s: string) => void process.stdout.write(s));
const hubErr = (d: HubCmdDeps): ((s: string) => void) => d.err ?? ((s: string) => void process.stderr.write(s));

/** Writes a private file (0600) next to its final name and renames it into place, so a reader never sees half of it. */
function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

interface ShareState { on: boolean; problem?: string | null; port?: number; addresses?: { url: string; kind?: string }[]; encrypted?: boolean; /** this computer made the certificate */ made_here?: boolean; public_url?: string | null }

async function readShare(url: string, env: NodeJS.ProcessEnv, f: typeof fetch = fetch): Promise<ShareState | null> {
  try {
    const res = await f(`${url}/v1/share`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const j = (await res.json()) as Partial<ShareState>;
    return typeof j.on === "boolean" ? { on: j.on, problem: typeof j.problem === "string" ? j.problem : null, port: j.port, addresses: Array.isArray(j.addresses) ? j.addresses : [], encrypted: !!j.encrypted, made_here: !!j.made_here, public_url: typeof j.public_url === "string" ? j.public_url : null } : null;
  } catch { return null; }
}

/** What `loki dashboard share` and `share status` print when the switch is on. */
export function shareText(s: ShareState): string {
  const at = (s.addresses ?? []).map((a) => `  ${a.url}\n`).join("");
  return `Loki Hub is open to your network.\n${at}People who open it see a sign-in page. Invite them in Settings, People.\n${s.made_here ? "The connection is encrypted with a certificate this computer made, so a browser warns once." : s.encrypted ? "The connection is encrypted with your certificate." : "The connection is not encrypted. Add a certificate: loki dashboard share --cert FILE --key FILE"}\nTurn it off: loki dashboard share off\n`;
}

/** The lines `loki dashboard` and `loki control status` add when the switch is on; empty when it is off or the Hub does not say. */
async function sharedLines(url: string, env: NodeJS.ProcessEnv, f: typeof fetch = fetch): Promise<string> {
  const s = await readShare(url, env, f);
  return s?.on && s.addresses?.length ? `Open to your network:\n${s.addresses.map((a) => `  ${a.url}\n`).join("")}` : "";
}

/** Said beside this computer's own Hub when it is also connected to a shared one. */
const connectedLine = (env: NodeJS.ProcessEnv): string => { const r = hubRecord(env); return r ? `Shared Hub:     ${r.url}/${r.person ? ` (you are ${r.person})` : ""}\n` : ""; };

async function healthPid(url: string, f: typeof fetch): Promise<number | null> {
  try { const res = await f(`${url}/health`, { signal: AbortSignal.timeout(2000) }); const h = (await res.json()) as { service?: string; pid?: number }; return h.service === "loki-control" && typeof h.pid === "number" ? h.pid : null; } catch { return null; }
}

/** After the Hub was asked to restart: true once a Hub answers /health again under another process id. */
async function hubCameBack(url: string, before: number | null, d: HubCmdDeps): Promise<boolean> {
  const f = d.fetchImpl ?? fetch, nap = d.sleep ?? HUB_NAPS;
  for (const until = Date.now() + (d.waitMs ?? 60_000); Date.now() < until;) {
    await nap(300);
    const pid = await healthPid(url, f);
    if (pid !== null && pid !== before) return true;
  }
  return false;
}

/** This computer's own Hub, started first when none runs (an explicit start also ends a recorded stop). Null, with the reason said, when it cannot. */
async function thisComputersHub(env: NodeJS.ProcessEnv, d: HubCmdDeps, what: string): Promise<string | null> {
  if (d.url) return d.url;
  if (mayOwnHub(env, false).ok) clearStop(env);
  try { return (await ensureControlPlane(env, { cwd: process.cwd() })).url; } catch (e) {
    const own = mayOwnHub(env, false);
    hubErr(d)(`loki control ${what}: ${!own.ok && own.say === (e as Error).message ? own.say : `the Hub on this computer is not running and could not be started: ${(e as Error).message}`}\n`);
    return null;
  }
}

/** One plain sentence for a refusal of a call to this computer's Hub. */
async function hubSaid(res: Response): Promise<string> {
  if (res.status === 404 || res.status === 405) return "This Hub is older than this command. Restart it with: loki dashboard stop, then loki dashboard";
  if (res.status === 401 || res.status === 403) return `The Hub did not accept this computer's sign-in (HTTP ${res.status}). Run this on the computer the Hub runs on, as the person who started it.`;
  let why = ""; try { why = String(((await res.json()) as { error?: unknown }).error ?? ""); } catch { /* no body */ }
  return `The Hub answered HTTP ${res.status}${why ? `: ${why}` : ""}`;
}

/** Makes the one-time link for a phone at this computer's Hub and says how to open it. */
async function sayPhone(url: string, env: NodeJS.ProcessEnv, d: HubCmdDeps, what: string): Promise<number> {
  let p: { url: string; link: string; others?: string[]; made_here?: boolean; fingerprint?: string | null };
  try {
    const res = await (d.fetchImpl ?? fetch)(`${url}/v1/share/link`, { method: "POST", headers: { ...hubHeaders(env, url), "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { hubErr(d)(`loki dashboard ${what}: ${await hubSaid(res)}\n`); return 1; }
    p = (await res.json()) as typeof p;
  } catch (e) { hubErr(d)(`loki dashboard ${what}: the Hub did not answer (${(e as Error).message})\n`); return 1; }
  hubOut(d)(`Open this link on your phone, on the same network as this computer:
  ${p.link}
It works once, for ten minutes, and signs the phone in as the owner of this Hub, so do not share it. Send it to the phone (AirDrop, a note) or type it.
${p.others?.length ? `If the phone cannot open ${p.url}, use the same link with one of these in front:\n${p.others.map((o) => `  ${o}\n`).join("")}` : ""}${p.made_here ? `The phone warns once that the connection is not private, because this computer made the certificate itself.
  iPhone (Safari): Show Details, then visit this website, then Visit Website.
  Android (Chrome): Advanced, then Proceed to ${new URL(p.url).hostname}.
` : ""}${p.fingerprint ? `SHA-256 fingerprint of the certificate, to compare on the phone:\n  ${p.fingerprint}\n` : ""}Then on the phone: More, Settings, Connections, Chat, to paste the chat keys.
A new link: loki dashboard link --phone. End the phone's sign-in: Settings, This Hub. Turn sharing off: loki dashboard share off
`);
  return 0;
}

/** Changes this computer's network switch and waits for the Hub to come back; what the switch is then, or null with the reason said. */
async function putShare(url: string, body: Record<string, unknown>, env: NodeJS.ProcessEnv, d: HubCmdDeps, what: string): Promise<ShareState | null> {
  const err = hubErr(d), f = d.fetchImpl ?? fetch, before = await healthPid(url, f);
  let restarting = false;
  try {
    const res = await f(`${url}/v1/share`, { method: "PUT", headers: { ...hubHeaders(env, url), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { err(`loki dashboard ${what}: ${await hubSaid(res)}\n`); return null; }
    restarting = !!((await res.json().catch(() => ({}))) as { restarting?: unknown }).restarting;
  } catch (e) { err(`loki dashboard ${what}: the Hub did not answer (${(e as Error).message})\n`); return null; }
  if (restarting && !(await hubCameBack(url, before, d))) { err(`loki dashboard ${what}: the Hub did not come back within ${Math.round((d.waitMs ?? 60_000) / 1000)} seconds. See ~/.loki/control/serve.log; start it again with: loki dashboard\n`); return null; }
  const s = await readShare(url, env, f);
  if (!s) err(`loki dashboard ${what}: the Hub came back but does not report its network switch\n`);
  return s;
}

const SHARE_USAGE = `Usage: loki dashboard share [--phone] [--port N] [--name HOST]... [--cert FILE --key FILE]
       loki dashboard share --away --through '<command with {port}>' [--address https://name] | --away off
       loki dashboard share off
       loki dashboard share status

Opens this Hub to other computers on your network. It keeps answering on this computer as before; the network gets a second address with a sign-in
page, and nobody gets in without an invite or your company sign-in.
  --phone          for your own phone: over https, with a certificate this computer makes when you gave none, and a one-time link that
                   signs the phone in as the owner (a new link: loki dashboard link --phone)
  --port N         the network port (default 47822)
  --name HOST      another name people use for this computer (repeat it for more)
  --cert FILE      a certificate (PEM) so the connection is encrypted; give --key with it
  --key FILE       its private key (PEM)
  off              close it again: only this computer can open the Hub
  status           say whether it is open and at which addresses
`;

/** `loki dashboard share ...` (also `loki control share ...`). */
export async function shareCmd(args: string[], env: NodeJS.ProcessEnv, d: HubCmdDeps = {}): Promise<number> {
  const out = hubOut(d), err = hubErr(d), f = d.fetchImpl ?? fetch;
  if (args.includes("--away")) return (await import("./away.ts")).awayCmd(args, env, d);
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") { out(SHARE_USAGE); return 0; }
  const mode = args[0] === "off" || args[0] === "status" ? args[0] : "on", rest = mode === "on" ? args : args.slice(1);
  const bad = (m: string): number => { err(`loki dashboard share: ${m}\n${SHARE_USAGE}`); return 2; };
  let port: number | undefined, cert: string | undefined, key: string | undefined, phone = false; const names: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, v = rest[i + 1];
    if (mode !== "on") return bad(`unexpected argument '${a}'`);
    if (a === "--phone") { phone = true; continue; }
    if (!["--port", "--name", "--cert", "--key"].includes(a)) return bad(`unexpected argument '${a}'`);
    if (v === undefined || v.startsWith("--")) return bad(`${a} needs a value`);
    i++;
    if (a === "--port") { if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) return bad(`'${v}' is not a port`); port = Number(v); }
    else if (a === "--name") { if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(v)) return bad(`'${v}' is not a host name or address`); names.push(v.toLowerCase()); }
    else if (a === "--cert") cert = resolve(v); else key = resolve(v);
  }
  if ((cert === undefined) !== (key === undefined)) return bad("--cert and --key go together");
  for (const [what, p] of [["--cert", cert], ["--key", key]] as const) if (p !== undefined && !existsSync(p)) return bad(`${what} file ${p} does not exist`);
  const url = await thisComputersHub(env, d, "share");
  if (!url) return 1;
  if (mode === "status") {
    const s = await readShare(url, env, f);
    if (!s) { err("loki dashboard share: this Hub does not report its network switch (it may be older than this command)\n"); return 1; }
    out(s.on && s.problem ? `The switch is on, but this Hub does not answer on the network. ${s.problem}\nUse another port: loki dashboard share --port N\n` : s.on ? shareText(s) : "Only this computer can open this Hub.\nOpen it to your network: loki dashboard share\n");
    return 0;
  }
  const s = await putShare(url, mode === "off" ? { on: false } : { on: true, ...(phone ? { phone } : {}), ...(port !== undefined ? { port } : {}), ...(names.length ? { names } : {}), ...(cert !== undefined ? { cert: { cert_file: cert, key_file: key } } : {}) }, env, d, "share");
  if (!s) return 1;
  if (mode === "off") {
    if (s.on) { err("loki dashboard share: the switch is still on. Try again, or see ~/.loki/control/serve.log\n"); return 1; }
    out("Only this computer can open this Hub now.\n");
    return 0;
  }
  if (!s.on) { err("loki dashboard share: the switch did not stay on. See ~/.loki/control/serve.log\n"); return 1; }
  if (!s.addresses?.length) { err(`loki dashboard share: it is on, but this Hub does not answer on the network. ${s.problem ?? "This computer has no network address now."} To use another port: loki dashboard share --port N\n`); return 1; }
  if (phone) { out("Loki Hub is open to your network over https.\n"); return sayPhone(url, env, d, "share"); }
  out(shareText(s));
  return 0;
}

/** Turns the switch on in share.json before the Hub starts, keeping every other field the person set: for `service install --share`. */
function shareFileOn(env: NodeJS.ProcessEnv): void {
  let cur: Record<string, unknown> = {};
  try { const j = JSON.parse(readFileSync(hubShareFile(env), "utf8")); if (j && typeof j === "object") cur = j as Record<string, unknown>; } catch { /* none yet */ }
  writePrivate(hubShareFile(env), `${JSON.stringify({ port: 47822, names: [], cert_file: null, key_file: null, public_url: null, ...cur, on: true })}\n`);
}

/** On a server with no screen, how to open a link that only works on that server from the computer the person sits at; empty where there is a screen. */
export function fromYourDesk(link: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const port = /^http:\/\/127\.0\.0\.1:(\d+)\//.exec(link)?.[1];
  if (!port || !(env.SSH_CONNECTION || env.SSH_TTY || (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY))) return "";
  return `No screen here? Run this on your own computer, keep it open, and open the link there:\n  ssh -N -L ${port}:127.0.0.1:${port} ${env.USER || env.LOGNAME || "you"}@${hostname()}\n`;
}

/** Waits for this computer's Hub to answer; its address, or null. */
async function hubUp(env: NodeJS.ProcessEnv, d: HubCmdDeps, ms = 30_000): Promise<string | null> {
  if (d.url) return d.url;
  const nap = d.sleep ?? HUB_NAPS;
  for (const until = Date.now() + ms; ;) {
    const u = await liveControlPlane(env, { replace: false });
    if (u) return u;
    if (Date.now() >= until) return null;
    await nap(500);
  }
}

const SERVICE_USAGE = `Usage: loki dashboard service install [--share]
       loki dashboard service uninstall
       loki dashboard service status

Keeps the Hub running all the time, so people can open it whenever they need it. Nothing is installed unless you run install.
  install     Write the unit (macOS: a LaunchAgent; Linux: a systemd user service) that runs the Hub, starts it at login and starts it
              again whenever it stops, and print the link that finishes set-up in a browser
  --share     also open it to your network (the same as loki dashboard share)
  uninstall   Stop and remove exactly the file install wrote
  status      Whether it is installed and the Hub answers
`;

/** `loki dashboard service ...` (also `loki control service ...`): the Hub kept running by the system, through the one unit writer (launchdPlist, systemdUnits). */
export async function serviceCmd(args: string[], env: NodeJS.ProcessEnv, d: HubCmdDeps = {}): Promise<number> {
  const out = hubOut(d), err = hubErr(d), [sub, ...rest] = args;
  if (!sub || ["help", "--help", "-h"].includes(sub)) { out(SERVICE_USAGE); return sub ? 0 : 2; }
  const extra = rest.filter((a) => !(sub === "install" && a === "--share"));
  if (extra.length) { err(`loki dashboard service ${sub}: unexpected argument '${extra[0]}'\n${SERVICE_USAGE}`); return 2; }
  const platform = d.platform ?? process.platform, files = unattendedFiles(env, platform, "hub"), run = d.run ?? defaultRun(env);
  const uid = d.uid ?? process.getuid?.() ?? 0, gui = `gui/${uid}`;
  if (!["install", "uninstall", "status"].includes(sub)) { err(`loki dashboard service: unknown command '${sub}'\n${SERVICE_USAGE}`); return 2; }
  if (!files) { err(`loki dashboard service: not available on ${platform}; it supports macOS (launchd) and Linux (systemd user units). To keep a Hub running elsewhere, use the container: docs/DEPLOYMENT.md\n`); return 2; }
  const have = files.filter((p) => existsSync(p));
  if (sub === "status") {
    out(have.length ? `Installed: ${have.join(", ")}\n` : "Not installed. Install it with: loki dashboard service install\n");
    const url = d.url ?? await liveControlPlane(env, { replace: false });
    out(url ? `The Hub answers at ${url}/\n` : "The Hub does not answer on this computer.\n");
    if (url) out(await sharedLines(url, env, d.fetchImpl));
    return 0;
  }
  if (sub === "uninstall") {
    if (!have.length) { out("loki dashboard service: not installed; nothing was removed.\n"); return 0; }
    if (platform === "darwin") run(["launchctl", "bootout", gui, files[0]!]); else run(["systemctl", "--user", "disable", "--now", "loki-hub.service"]);
    for (const p of have) { rmSync(p, { force: true }); out(`loki dashboard service: removed ${p}\n`); }
    if (platform !== "darwin") run(["systemctl", "--user", "daemon-reload"]);
    out("The Hub stops with it. Start it by hand when you want it: loki dashboard\n");
    return 0;
  }
  const entry = d.entry ?? stableLokiArgv(env);
  if (!entry) { err("loki dashboard service: this install has no loki entry (loki-ts/dist/loki.js or loki-ts/src/cli.ts). Nothing was written.\n"); return 1; }
  // a Hub that runs now would keep the port from the service (and not read the switch below), so it ends first; the service starts it again at the same address
  if (!d.url && await liveControlPlane(env, { replace: false }) && await stopControlPlane(env) !== 0) { err("loki dashboard service: the Hub that runs now could not be stopped, so nothing was installed. Stop it with: loki dashboard stop\n"); return 1; }
  mkdirSync(controlDir(env), { recursive: true, mode: 0o700 }); // the unit's log goes here
  const share = rest.includes("--share");
  if (share) shareFileOn(env);
  const f = files[0]!;
  mkdirSync(dirname(f), { recursive: true });
  if (platform === "darwin") {
    atomicWriteText(f, launchdPlist(entry, env, "hub"));
    out(`loki dashboard service: wrote ${f}\n`);
    run(["launchctl", "bootout", gui, f]); // a reinstall replaces a loaded copy; not loaded is fine
    const r = run(["launchctl", "bootstrap", gui, f]);
    out(r.ok ? "Loaded it: the Hub starts now, starts at every login and starts again whenever it stops.\n" : `Not loaded (${r.out}). It loads at your next login, or now with: launchctl bootstrap ${gui} ${f}\n`);
    out("On macOS it starts when you log in, not at a boot with nobody logged in.\n");
  } else {
    atomicWriteText(f, systemdUnits(entry, env, "hub").service);
    out(`loki dashboard service: wrote ${f}\n`);
    const a = run(["systemctl", "--user", "daemon-reload"]), b = a.ok ? run(["systemctl", "--user", "enable", "--now", "loki-hub.service"]) : a;
    out(b.ok ? "Enabled it: the Hub starts now and starts again whenever it stops.\n" : `Not enabled (${b.out}). Enable it with: systemctl --user daemon-reload && systemctl --user enable --now loki-hub.service\n`);
    out(`Run this once yourself so it keeps running after you log out and starts at boot (without it, systemd stops your services when you log out): loginctl enable-linger ${env.USER || env.LOGNAME || "$USER"}\n`);
  }
  const url = await hubUp(env, d);
  if (url) {
    const link = signInLink(`${url}/#setup`, env);
    if (link.includes("/open/")) out(`Finish set-up in a browser on this computer (the link works once, for ten minutes):\n  ${link}\n${fromYourDesk(link, env, platform)}A new one any time: loki dashboard link --setup\n`);
    else out("The Hub is up. Print the set-up link with: loki dashboard link --setup\n");
    if (share) { const s = await readShare(url, env, d.fetchImpl); if (s?.on) out(shareText(s)); }
  } else out("The Hub is not answering yet. When it is, print the set-up link with: loki dashboard link --setup\n");
  out("Remove it with: loki dashboard service uninstall\n");
  return 0;
}

/** `loki dashboard link [--setup] | --phone`: a new one-time owner link for this computer's Hub, for set-up and for the day nothing else lets you in. */
export async function linkCmd(args: string[], env: NodeJS.ProcessEnv, d: HubCmdDeps = {}): Promise<number> {
  const out = hubOut(d), err = hubErr(d), usage = "Usage: loki dashboard link [--setup]\n       loki dashboard link --phone\n\nPrints a new one-time link that signs a browser in as the owner of this computer's Hub. Open it on this computer; it works once, for ten minutes.\nFor a Hub on a server, set LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN first.\n  --setup   land on the set-up page\n  --phone   a link for your phone on the same network, once the Hub is open to it: loki dashboard share --phone\n";
  if (args.includes("--help") || args.includes("-h")) { out(usage); return 0; }
  const phone = args.includes("--phone"), bad = args.find((a) => a !== (phone ? "--phone" : "--setup"));
  if (bad !== undefined) { err(`loki dashboard link: unexpected argument '${bad}'\n${usage}`); return 2; }
  const server = env.LOKI_CONTROL_URL || (env.LOKI_CONTROL_TOKEN ? env.LOKI_CONTROL_PUBLIC_URL : undefined); // a Hub on a server, with LOKI_CONTROL_TOKEN set: asked from outside, or inside its own container, where only the public address is set
  const url = d.url ?? (server ? hubUrl(env, server) : await thisComputersHub(env, d, "link"));
  if (!url) return 1;
  if (phone) {
    if (server) { err(`loki dashboard link: the Hub at ${url}/ is not this computer's; its ordinary link opens on a phone too: loki dashboard link\n`); return 2; }
    const s = await readShare(url, env, d.fetchImpl);
    if (!s?.on || !(s.encrypted || s.public_url?.startsWith("https://"))) { err("loki dashboard link: this Hub is not open to your phone over https yet. Open it with: loki dashboard share --phone\n"); return 1; }
    // the sharing stays as it is; only a certificate this computer made is made again when it is old or an address changed
    return (await putShare(url, { phone: true }, env, d, "link")) ? sayPhone(url, env, d, "link") : 1;
  }
  const link = signInLink(`${url}/${args.includes("--setup") ? "#setup" : ""}`, env);
  if (!link.includes("/open/")) { err(`loki dashboard link: this computer has no owner token for the Hub at ${url}/. Run this as the person who started the Hub.\n`); return 1; }
  out(isLoopbackHttp(url) ? `${link}\nOpen it on this computer. It works once, for ten minutes.\n${fromYourDesk(link, env, d.platform ?? process.platform)}` : `${link}\nIt works once, for ten minutes, and signs in whoever opens it as the owner, so do not share it.\n`);
  return 0;
}

const CONNECT_USAGE = `Usage: loki dashboard connect ADDRESS
       loki dashboard connect off

Makes this computer use the Hub at ADDRESS (for example https://hub.example.com) as you: loki metrics, loki stats --metering and, with LOKI_QUEUE=control, loki queue then ask that
Hub. Runs you start here stay in this computer's own Hub. It shows a code and opens the Hub in your browser; you check the
code there and press Connect. No password is typed here. The Hub gives this computer its own token, kept in ~/.loki/credentials/hub.json (mode 0600).
  off   forget it: this computer uses its own Hub again
`;

/** An address as typed: a scheme is kept; otherwise a number address, a name with a port or a .local name is plain http (a Hub on the network), any other name https. */
export function hubAddress(raw: string): string | null {
  const t = raw.trim().replace(/\/+$/, "");
  if (!t || /\s/.test(t)) return null;
  const full = /^https?:\/\//i.test(t) ? t : /^(\d{1,3}(\.\d{1,3}){3}|localhost|[^/]*\.local)(:\d+)?(\/|$)|^[^/]+:\d+(\/|$)/i.test(t) ? `http://${t}` : `https://${t}`;
  try { const u = new URL(full); return /^https?:$/.test(u.protocol) && u.hostname ? `${u.origin}` : null; } catch { return null; }
}

/** `loki dashboard connect ADDRESS | off`. */
export async function connectCmd(args: string[], env: NodeJS.ProcessEnv, d: HubCmdDeps = {}): Promise<number> {
  const out = hubOut(d), err = hubErr(d), f = d.fetchImpl ?? fetch, nap = d.sleep ?? HUB_NAPS;
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") { out(CONNECT_USAGE); return 0; }
  if (args[0] === "off") {
    if (args.length > 1) { err(`loki dashboard connect: unexpected argument '${args[1]}'\n${CONNECT_USAGE}`); return 2; }
    const had = hubRecord(env), file = hubRecordFile(env);
    rmSync(file, { force: true });
    out(had ? `This computer no longer uses the Hub at ${had.url}. It asks its own Hub again.\n` : "This computer was not connected to a Hub.\n");
    return 0;
  }
  if (args.length === 0) {
    const had = hubRecord(env);
    if (had) { out(`This computer uses the Hub at ${had.url}${had.person ? ` as ${had.person}` : ""}. Stop with: loki dashboard connect off\n`); return 0; }
    err(`loki dashboard connect: needs the address of the Hub\n${CONNECT_USAGE}`); return 2;
  }
  if (args.length > 1) { err(`loki dashboard connect: unexpected argument '${args[1]}'\n${CONNECT_USAGE}`); return 2; }
  const address = hubAddress(args[0]!);
  if (!address) { err(`loki dashboard connect: '${args[0]}' is not an address\n${CONNECT_USAGE}`); return 2; }
  const name = d.host ?? hostname();
  let ask: { id: string; code: string; secret: string; expires_at?: string };
  try {
    const res = await f(`${address}/open/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "computer", name }), signal: AbortSignal.timeout(15_000) });
    if (res.status === 403) { err(`loki dashboard connect: ${address} is the Hub of this computer, or does not take other computers. This computer already uses its own Hub.\n`); return 1; }
    if (!res.ok) { err(`loki dashboard connect: ${address} did not take the request (HTTP ${res.status}). Check the address, and that it is a Loki Hub.\n`); return 1; }
    ask = (await res.json()) as typeof ask;
    if (!ask?.id || !ask.code || !ask.secret) throw new Error("the answer has no code");
  } catch (e) { err(`loki dashboard connect: could not reach ${address} (${(e as Error).message})\nCheck the address, and that its Hub is open to your network (on that computer: loki dashboard share status). Then: loki dashboard connect ${address}\n`); return 1; }
  const page = `${address}/#connect/${ask.code}`;
  out(`Open ${address} and check it shows this code: ${ask.code}. Then press Connect.\n`);
  const argv = browserArgv(page, env);
  let opened = false;
  if (d.openUrl) opened = d.openUrl(page); else if (argv) { try { launch(argv); opened = true; } catch { opened = false; } }
  out(opened ? `Opened ${page} in your browser.\n` : `Open this page in a browser where you are signed in to the Hub: ${page}\n`);
  const until = Date.parse(ask.expires_at ?? "") || Date.now() + 600_000;
  for (;;) {
    let st: { state?: string; token?: string } = {};
    try { const res = await f(`${address}/open/ask/${encodeURIComponent(ask.id)}`, { headers: { "x-ask-secret": ask.secret }, signal: AbortSignal.timeout(10_000) }); if (res.ok) st = (await res.json()) as typeof st; } catch { /* the next try */ }
    if (st.state === "allowed" && st.token) {
      const hub = address; // the address this person typed and just checked the code at; what the Hub calls itself may be a name only its proxy knows
      let person: string | null = null;
      try { const w = await f(`${hub}/v1/whoami`, { headers: { authorization: `Bearer ${st.token}` }, signal: AbortSignal.timeout(10_000) }); if (w.ok) { const a = (await w.json()) as { user?: unknown; actor?: unknown }, who = a.user || a.actor; if (typeof who === "string") person = who; } } catch { /* the name is only for this line */ }
      writePrivate(hubRecordFile(env), `${JSON.stringify({ url: hub, token: st.token, person, name, at: new Date().toISOString() })}\n`);
      out(`This computer now uses the Hub at ${hub} as ${person ?? "you"}: loki metrics, loki stats --metering and, with LOKI_QUEUE=control, loki queue ask it. Runs you start here stay in this computer's own Hub.\n`);
      return 0;
    }
    if (st.state === "refused" || st.state === "ended") { err("loki dashboard connect: the Hub did not allow this computer, or the request ended. Nothing was changed. Try again: loki dashboard connect " + address + "\n"); return 1; }
    if (Date.now() >= until) { err(`loki dashboard connect: nobody pressed Connect before the code ended. Nothing was changed. Try again: loki dashboard connect ${address}\n`); return 1; }
    await nap(1000);
  }
}

// prune opens the store directly (one transaction that holds the write lock) instead of calling the server:
// it works with the server stopped, and a running server only ever waits on this short lock, never sees a half-delete.
function prune(args: string[], env: NodeJS.ProcessEnv): number {
  const err = (m: string): number => { process.stderr.write(`loki control prune: ${m}\n`); return 2; };
  const known = new Set(["--repo", "--before", "--db", "--dry-run"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!known.has(a)) return err(`unknown argument '${a}'`);
    if (a !== "--dry-run") { if (args[i + 1] === undefined || args[i + 1]!.startsWith("--")) return err(`${a} needs a value`); i++; }
  }
  const f: PruneFilter = {};
  const repo = flag(args, "--repo"), beforeRaw = flag(args, "--before");
  if (repo !== undefined) { if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return err(`--repo must be owner/name, got '${repo}'`); f.repo = repo; }
  if (beforeRaw !== undefined) {
    const b = parseBefore(beforeRaw);
    if (b === null) return err(`--before '${beforeRaw}' is not a valid ISO 8601 date (use YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)`);
    f.before = b;
  }
  if (f.repo === undefined && f.before === undefined) return err("a filter is required: --repo OWNER/NAME and/or --before ISO_DATE");
  const dry = args.includes("--dry-run");
  const db = storeOrRefuse(args, env, "prune");
  if (db === null) return 2;
  if (!isPgUrl(db) && !existsSync(db)) { process.stdout.write(`loki control: no control database at ${db}, nothing to ${dry ? "remove" : "prune"}\n`); return 0; }
  let sqlite: ReturnType<typeof openDb>["sqlite"] | undefined;
  try {
    // a dry run is strictly read-only: no migrations, no WAL change, no audit row
    sqlite = dry ? openCurrentReadOnly(db) : openDb(db).sqlite;
    const c = pruneRuns(sqlite, f, { dryRun: dry, actor: `cli:${hubOwner(env)}`, home: isPgUrl(db) ? join(env.HOME || homedir(), ".loki", "control") : dirname(resolve(db)) });
    process.stdout.write(`loki control: ${dry ? "would remove" : "removed"} ${c.runs} runs, ${c.events} events, ${c.sources} orphaned sources${dry ? " (dry run, nothing changed)" : ""}\n`);
    return 0;
  } catch (e) {
    const m = (e as Error).message;
    process.stderr.write(`loki control prune: nothing was ${dry ? "counted" : "removed"}: ${/no such table/.test(m) ? `this database has an older schema than this version (${m}); run 'loki control serve' once to migrate it` : m}\n`);
    return 1;
  } finally { sqlite?.close(); }
}

/** `loki control audit stream` (#861): where the audit records are sent as they come. It edits the store; the Hub that runs on it sends. */
function auditStream(args: string[], env: NodeJS.ProcessEnv): number {
  const usage = "Usage: loki audit stream add NAME --to https://...|syslog://HOST:PORT|syslog+tls://HOST:PORT [--org ID] [--secret env:NAME|file:/PATH [--auth-header NAME]] [--since ISO_DATE]\n       loki audit stream list\n       loki audit stream remove NAME\n";
  const [act, name] = args, valued = ["--to", "--org", "--secret", "--auth-header", "--since", "--db"], err = (m: string): number => { process.stderr.write(`loki audit stream: ${m}\n`); return 1; };
  if (!["add", "list", "remove"].includes(act ?? "") || (act !== "list" && (!name || name.startsWith("--")))) { process.stderr.write(usage); return 2; }
  const missing = valued.find((v) => missingValue(args, v)); if (missing) { err(`${missing} needs a value`); return 2; }
  const store = storeOrRefuse(args, env, "audit stream"); if (store === null) return 2;
  let opened: ReturnType<typeof openDb> | undefined;
  try {
    if (!isPgUrl(store)) mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
    opened = openDb(store); ensureOwnerTenant(opened.db, hubOwner(env)); const { sqlite } = opened;
    if (act === "add") putSink(sqlite, name!, { url: flag(args, "--to"), org: flag(args, "--org"), secret: flag(args, "--secret"), auth_header: flag(args, "--auth-header"), since: flag(args, "--since") });
    if (act === "remove" && !removeSink(sqlite, name!)) return err(`no stream named ${name}`);
    if (act !== "list") recordAction(sqlite, { actor: `cli:${hubOwner(env)}`, kind: `audit.stream.${act === "add" ? "set" : "remove"}`, target: name!, result: "ok" });
    const all = listSinks(sqlite);
    if (act === "remove") process.stdout.write(`${name}: nothing more is sent there\n`);
    else process.stdout.write(all.length ? all.map((s) => `${s.id}  ${s.url}  ${s.org ?? "every organisation"}  ${s.failures ? `not taken ${s.failures} times in a row (${s.last_error}); next try ${s.next_try_at}` : s.last_ok_at ? `last taken ${s.last_ok_at}` : "nothing sent yet; the running Hub sends every few seconds"}\n`).join("") : "(no streams)\n");
    return 0;
  } catch (e) { return err((e as Error).message.split("\n")[0]!); } finally { opened?.sqlite.close(); }
}

// Independent evidence is local input only. No streams, links or implicit file
// discovery. Never include a parser diagnostic or file contents in CLI errors.
function networkFile(path: string): Record<string, unknown> {
  if (!constants.O_NOFOLLOW || !isAbsolute(path)) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > 8 * 1024 * 1024) throw new Error();
    const data = Buffer.alloc(st.size);
    if (readSync(fd, data, 0, data.length, 0) !== st.size || fstatSync(fd).size !== st.size) throw new Error();
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error();
    return doc;
  } finally { closeSync(fd); }
}

/** `loki audit check FILE` (run as `loki control audit check`): does the signature of a saved access statement hold, and if so, what it counts.
 *  Offline. Exit 0 holds; 1 edited, unsigned, unknown key or not a statement; 2 usage. */
function auditCheck(args: string[], out: (s: string) => void): number {
  const usage = "Usage: loki audit check FILE [--pubkey PEM]   (run as: loki control audit check)\n";
  const err = (m: string): number => { process.stderr.write(`loki audit check: ${m}\n${usage}`); return 2; };
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { out(usage); return 0; }
  const [file, opt, pem, ...more] = args;
  if (!file || file.startsWith("-")) return err("name the file to check");
  if (opt !== undefined && (opt !== "--pubkey" || !pem || more.length)) return err(opt === "--pubkey" && !pem ? "--pubkey needs a value" : "unknown argument");
  let text: string, key: KeyObject | undefined;
  try { text = readFileSync(file, "utf8"); } catch { return err(`cannot read ${file}`); }
  try { key = pem ? createPublicKey(readFileSync(pem)) : undefined; } catch { return err(`cannot read a public key from ${pem}`); }
  const no = (why: string): number => { out(`The signature does not hold: ${why}\n`); return 1; };
  let rec: Record<string, unknown>;
  try { rec = parseOnce(text, file) as Record<string, unknown>; } catch (e) { return no(`the file is damaged (${(e as Error).message.split("\n")[0]})`); }
  if (!rec || typeof rec !== "object" || Array.isArray(rec) || rec["schema"] !== "loki.access_statement/1") return no("this is not an access statement");
  const problem = signedRecordProblem(rec, "access statement", key);
  if (problem) return no(problem);
  const at = Date.parse(String(rec["made_at"]));
  const count = <T>(part: unknown, say: (rows: T[]) => string): string =>
    Array.isArray(part) ? say(part as T[]) : `not read: ${(part as { unread?: unknown } | null | undefined)?.unread ?? "missing from the file"}`;
  const people = count<{ role: string }>(rec["people"], (rows) => {
    const by = new Map<string, number>();
    for (const p of rows) by.set(p.role, (by.get(p.role) ?? 0) + 1);
    return [...by].map(([role, n]) => `${role} ${n}`).join(", ") || "0";
  });
  const keys = count<{ revoked_at: string | null; expires_at: string | null }>(rec["keys"], (rows) => String(rows.filter((k) => !k.revoked_at && !tokenExpired(k.expires_at, at)).length));
  out(`The signature holds.\nOrganisation: ${String(rec["org"])}, made ${String(rec["made_at"])}\nPeople by role: ${people}\nActive keys: ${keys}\nStops: ${count(rec["stops"], (rows) => String(rows.length))}\n`);
  return 0;
}

/** `loki control audit export` (#850): from the Hub at LOKI_CONTROL_URL when one is named, else from this machine's store, which is only read. */
export async function auditExport(args: string[], env: NodeJS.ProcessEnv, out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<number> {
  const usage = "Usage: loki audit export [--since ISO_DATE] [--format jsonl|csv] [--org ID] [--db STORE]\n       loki audit export --goal ID [--format jsonl|csv] [--org ID] [--db STORE]\n       loki audit export --outbound --org ID --db FILE [--since ISO_DATE]\n       loki audit export --outbound --org ID --db FILE --since ISO_DATE --until ISO_DATE --network-log FILE --allowlist FILE\n       loki audit check FILE [--pubkey PEM]   (run as: loki control audit check)\n", err = (m: string): number => { process.stderr.write(`loki audit export: ${m}\n`); return 2; };
  if (args[0] === "stream") return auditStream(args.slice(1), env);
  if (args[0] === "check") return auditCheck(args.slice(1), out);
  if (args[0] !== "export") { process.stderr.write(`${usage}       loki audit stream add|list|remove\n`); return 2; }
  if (args.length === 2 && (args[1] === "--help" || args[1] === "-h")) { out(usage); return 0; }
  const outbound = args[1] === "--outbound";
  const compareFlags = ["--network-log", "--allowlist", "--until"];
  const rest = args.slice(outbound ? 2 : 1), known = ["--since", "--format", "--org", "--db", ...(outbound ? compareFlags : ["--goal"])];
  const compare = compareFlags.some(f => rest.includes(f));
  for (let i = 0; i < rest.length; i += 2) {
    if (compare && (!known.includes(rest[i]!) || rest.indexOf(rest[i]!) !== i)) return err("unknown or repeated comparison argument");
    if (!known.includes(rest[i]!)) return err(`unknown argument '${rest[i]}'\n${usage}`.trimEnd());
    if (missingValue(rest, rest[i]!)) return err(`${rest[i]} needs a value`);
  }
  const raw = flag(rest, "--since"), since = raw === undefined ? undefined : parseBefore(raw) ?? null, format = flag(rest, "--format") ?? "jsonl", org = flag(rest, "--org");
  const until = parseBefore(flag(rest, "--until") ?? ""), log = flag(rest, "--network-log"), policy = flag(rest, "--allowlist");
  if (compare && (!outbound || !since || !until || since >= until || !log || !policy))
    return err("comparison requires --outbound, an increasing --since and --until window, --network-log and --allowlist");
  if (since === null) return err(`--since '${raw}' is not a valid ISO 8601 date (use YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)`);
  if (!isFormat(format)) return err("--format must be jsonl or csv");
  const goal = flag(rest, "--goal");
  if (goal !== undefined && !isGoalId(goal)) return err("--goal must be a goal id of 16 hex characters");
  if (goal !== undefined && since !== undefined) return err("--goal cannot be combined with --since");
  if (outbound && (!org || !flag(rest, "--db") || format !== "jsonl" || isPgUrl(flag(rest, "--db")!)))
    return err("outbound reporting needs --org and a local SQLite --db file in JSONL format");
  if (env.LOKI_CONTROL_URL && flag(rest, "--db") === undefined) {
    const url = baseUrl(env), q = new URLSearchParams({ format, ...(since ? { since } : {}), ...(org ? { org } : {}), ...(goal ? { goal } : {}) });
    try {
      const r = await fetch(`${url}/v1/audit/export?${q}`, { headers: hubHeaders(env, url) });
      if (!r.ok || !r.body) { const said = (await r.json().catch(() => null)) as { error?: string } | null; process.stderr.write(`loki audit export: the Hub at ${url} answered ${r.status}${said?.error ? `: ${said.error}` : ""}\n`); return 1; }
      if (goal && !r.headers.get("content-disposition")?.includes(`-goal-${goal}`)) { process.stderr.write(`loki audit export: the Hub at ${url} does not export one goal; update it\n`); return 1; }
      const dec = new TextDecoder();
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) out(dec.decode(chunk, { stream: true }));
      return 0;
    } catch (e) { process.stderr.write(`loki audit export: the Hub at ${url} did not answer (${(e as Error).message.split("\n")[0]})\n`); return 1; }
  }
  const store = storeOrRefuse(rest, env, "audit export");
  if (store === null) return 2;
  if (!isPgUrl(store) && !existsSync(store)) { process.stderr.write(`loki audit export: no Hub store at ${store}; nothing was exported\n`); return 1; }
  let sqlite: ReturnType<typeof openReadOnly> | undefined;
  try {
    if (!outbound && !isPgUrl(store)) openDb(store).sqlite.close(); // an older file is brought up to this version first, as starting the Hub would
    sqlite = openCurrentReadOnly(store);
    if (compare) {
      try { return compareOutbound(sqlite, org!, since!, until!, networkFile(log!), networkFile(policy!), out); }
      catch { process.stderr.write("loki audit export: comparison unavailable. Check the local files, scope, time window and size. No match established.\n"); return 1; }
    }
    for (const line of outbound ? outboundLines(sqlite, org!, since) : goal ? goalTrailLines(sqlite, { org, goal }, format) : exportLines(sqlite, { org, since }, format)) out(line);
    return 0;
  } catch (e) { process.stderr.write(`loki audit export: ${(e as Error).message.split("\n")[0]}\n`); return 1; } finally { sqlite?.close(); }
}

/** The file's rows now live in a database: stop everything in the file, so its queue and standing jobs do not start the same work a second time
 *  (as commands/backup.ts stopCopy, without ending sign-ins; RESTORED_BY would end open sign-in links). */
function stopMoved(file: string, why: string): string {
  const { sqlite } = openDb(file), id = `stp_${randomBytes(8).toString("hex")}`; // the shape the lift route takes
  try {
    sqlite.transaction(() => {
      // lifting this stop takes the halt off only when no one else had set it
      const ours = !queueSettings(sqlite).halted || !!sqlite.query("select 1 from stops where kind = 'all' and lifted_at is null and json_extract(reached, '$.halt_set')").get();
      sqlite.query("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, 'all', '*', null, ?, 'loki control copy', ?, ?, null, null)")
        .run(id, why, new Date().toISOString(), JSON.stringify({ gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [], halt_set: ours }));
      if (ours) { // a halt someone else set stays as it is, with their reason
        const r = setQueueSettings(sqlite, { halt: true, reason: why });
        if (r.status !== 200) throw new Error(String(r.body.error ?? r.status));
      }
    }).immediate();
  } finally { sqlite.close(); }
  return id;
}

/** `loki control copy --to URL`: this machine's file store into an empty Postgres database, with no Hub on the file. The file keeps every row and is left stopped. */
async function copy(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const err = (m: string): number => { process.stderr.write(`loki control copy: ${m}\n`); return 2; };
  const failed = (m: string): number => { err(m); return 1; };
  const out = (m: string): void => void process.stdout.write(`${m}\n`);
  const to = flag(args, "--to"), from = storeAt(env, flag(args, "--db"));
  if (!to || !isPgUrl(to)) return err("--to needs a postgres:// URL (the password can stay in PGPASSWORD or ~/.pgpass)");
  if (isPgUrl(from) || !existsSync(from)) return err(isPgUrl(from) ? "the store to copy is a file: name it with --db PATH" : `no store at ${from}`);
  if (await hubAnswers(env, from)) return err("Stop the Hub first: loki control stop");
  const label = storeLabel(to), unusable = "Empty that database before another try, and start no Hub on it.";
  const count = (h: ReturnType<typeof openReadOnly>, t: string): number => Number((h.query(`select count(*) n from ${t}`).get() as { n: number }).n);
  let source: ReturnType<typeof openReadOnly> | undefined, target: ReturnType<typeof openDb> | undefined, rows: Record<string, number> | undefined;
  try {
    openDb(from).sqlite.close(); // brings an older file up to this version first, as starting the Hub would
    source = openReadOnly(from);
    source.exec("begin"); // one read transaction: every table is of one moment
    const outside = [...pinnedElsewhere(source, env).values()]; // region pin: the database copied into is where the records would be
    if (outside.length) return err(`${outside.join(". ")}. Nothing was copied. Set LOKI_HUB_REGION to the region of the database you copy into`);
    target = openDb(to);
    rows = copyStore(source, target.sqlite);
    source.exec("rollback"); // the counts below read the file as it is now, so a row written during the copy shows
    const differ: string[] = [];
    for (const t of Object.keys(rows)) {
      const here = count(source, t), there = count(target.sqlite, t);
      if (here !== there) differ.push(`${t}: ${here} rows in the file, ${there} in the database`);
    }
    if (differ.length) return failed(`the file and ${label} differ. ${differ.join("; ")}. ${unusable}`);
  } catch (e) {
    const why = (e as Error).message.split("\n")[0];
    const again = /already holds runs/.test(why ?? "") ? ". If an earlier copy into it was interrupted, this file was not stopped: run a Hub on the database or on the file, never both" : "";
    return failed(rows ? `the rows were copied to ${label} but could not be counted, so whether they match the file is unknown: ${why}. ${unusable}` : `nothing was copied: ${why}${again}`);
  } finally { source?.close(); target?.sqlite.close(); }
  // a Hub may have started while the rows were copied: what it wrote would be in the file only
  if (await hubAnswers(env, from)) return failed(`a Hub started during the copy, so ${label} may lack what it wrote and ${from} is not stopped. Stop it: loki control stop. ${unusable}`);
  const n = (t: string): number => rows[t] ?? 0;
  out(`loki control: copied ${n("runs")} runs, ${n("events")} events, ${n("actions")} actions and ${Object.values(rows).reduce((a, b) => a + b, 0)} rows in all to ${label}.\nStart the Hub on it with: LOKI_CONTROL_DB=postgres://... loki control serve`);
  // a Hub on a database reads pictures, receipts and proof pages from HOME/.loki/control, not from beside a file (server/routes/artifacts.ts seenHome)
  const beside = dirname(from), read = join(env.HOME || homedir(), ".loki", "control");
  if (realOf(beside) !== realOf(read)) {
    for (const name of ["seen", "proof-pages"]) if (existsSync(join(beside, name))) out(`Not copied: ${join(beside, name)}. A Hub on a database reads ${join(read, name)} on its own computer: move it there.`);
  }
  let stop: string;
  try { stop = stopMoved(from, `This Hub's data was copied to ${label} on ${new Date().toISOString().slice(0, 10)}. Lift this stop only if this file stays in use.`); }
  catch (e) { return failed(`the rows were copied to ${label}, but ${from} could not be stopped: ${(e as Error).message.split("\n")[0]}. Its queue and jobs can still start: run a Hub on the database or on the file, never both`); }
  out(`If the file stays in use instead, start the Hub on it and lift the stop in the Hub, or with: loki control stop --fleet --lift ${stop}`);
  out(`The file ${from} keeps every row and is stopped: nothing in it starts by itself.`);
  return 0;
}

// `loki control tenancy ...` (lane A4): the store path is the one serve and prune use. Exit 0 ok, 1 refused (with the reason), 2 usage.
function tenancy(args: string[], env: NodeJS.ProcessEnv): number {
  if (args.length === 0) { process.stderr.write(TENANCY_USAGE); return 2; } // no command is a usage error, never a quiet success
  if (["help", "--help", "-h"].includes(args[0]!)) { process.stdout.write(TENANCY_USAGE); return 0; }
  if (!tenancyOn(env)) { process.stderr.write("loki control tenancy: organisations are turned off (LOKI_TENANCY=0). Unset it, here and where the Hub starts, to manage organisations, users and tokens.\n"); return 2; }
  if (missingValue(args, "--db")) { process.stderr.write("loki control tenancy: --db needs a value\n"); return 2; }
  const db = storeOrRefuse(args, env, "tenancy");
  if (db === null) return 2;
  if (!isPgUrl(db)) mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
  let opened: ReturnType<typeof openDb> | undefined;
  try {
    opened = openDb(db);
    ensureOwnerTenant(opened.db, hubOwner(env)); // a store no Hub has opened yet gets the owner's tenant here, so nothing is written without one
    return runTenancyCommand(opened.db, args, { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });
  } catch (e) {
    process.stderr.write(`loki control tenancy: ${(e as Error).message}\n`);
    return 1;
  } finally { opened?.sqlite.close(); }
}

/** Fleet lane 5 (#828): `loki control runners keys | trust <runner-id> <kid> | revoke <runner-id> <kid>`, against GET /v1/runners/keys and
 *  POST /v1/runners/:id/key with the owner token. A key a runner reported is only a claim until the owner trusts it here. */
export async function runnersCmd(rest: string[], env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch, out: (s: string) => void = (s) => void process.stdout.write(s), err: (s: string) => void = (s) => void process.stderr.write(s)): Promise<number> {
  const usage = "Usage: loki control runners keys | trust <runner-id> <kid> | revoke <runner-id> <kid>\n";
  const [act, id, kid, ...extra] = rest, url = baseUrl(env);
  const headers = { ...hubHeaders(env, url), "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    try { const r = await fetchImpl(`${url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }; }
    catch (e) { return { status: 0, body: { error: e instanceof Error ? e.message : String(e) } }; }
  };
  const said = (r: { status: number; body: Record<string, unknown> }): string => r.status === 0 ? `nothing answered at ${url} (${String(r.body.error)})` : `HTTP ${r.status}${typeof r.body.error === "string" ? `: ${r.body.error}` : ""}`;
  if (act === "keys" && id === undefined) {
    const r = await call("GET", "/v1/runners/keys");
    if (r.status !== 200 || !Array.isArray(r.body.keys)) { err(`loki control runners keys: ${said(r)}\n`); return 1; }
    const keys = r.body.keys as { id: string; name: string; kid: string; state: string; state_at: string | null }[];
    if (!keys.length) { out("No runner has reported a receipt key to this Hub.\n"); return 0; }
    for (const k of keys) out(`${k.id}  ${k.name}  ${k.kid}  ${k.state}${k.state_at ? ` (${k.state_at})` : ""}\n`);
    return 0;
  }
  if ((act === "trust" || act === "revoke") && id && kid && !extra.length) {
    if (agentSeated(env)) { err("only a person can trust or revoke a runner's key; an agent's session cannot\n"); return 1; }
    const r = await call("POST", `/v1/runners/${encodeURIComponent(id)}/key`, { kid, state: act === "trust" ? "trusted" : "revoked" });
    if (r.status !== 200) { err(`loki control runners ${act}: ${said(r)}\n`); return 1; }
    out(`${id}: key ${kid} is ${act === "trust" ? "trusted" : "revoked"}${act === "trust" ? "; parts it signed count from the next landing (loki start continues a held program)" : "; parts it signs no longer count, parts already landed keep their record"}\n`);
    return 0;
  }
  err(usage); return 2;
}

const JOBS_USAGE = 'Usage: loki control jobs list [--json] | add <name> --when "every day at 02:00" --what "<owner/repo#12, or the task in words>" [--owner <name>] [--stand-in <name>] | on <name> | off <name> | run <name> | move [--json]\n';
interface JobRunView { due_at: string; fired_at: string | null; state: string; note: string | null; label: string | null; usd: number | null }
interface JobView { id: string; name: string; repo: string; sha256: string; when: string; what: string; lamp_word: string; lamp_why: string; runs: JobRunView[]; pace_say: string }
/** loki control jobs: the recurring jobs. add writes the job's file here; the rest are thin calls to the Hub's /v1/jobs routes. The sentences are the server's own, so this command and the page cannot differ. */
export async function jobsCmd(rest: string[], env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch, out: (s: string) => void = (s) => void process.stdout.write(s), err: (s: string) => void = (s) => void process.stderr.write(s), cwd: string = process.cwd()): Promise<number> {
  const opts: Record<string, string> = {}, args: string[] = [], url = baseUrl(env);
  let bad = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, m = /^--(when|what|owner|stand-in)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? rest[++i]; if (!v || opts[m[1]!] !== undefined) bad = true; else opts[m[1]!] = v; } else if (a === "--json") opts["json"] = "1"; else if (a.startsWith("--")) bad = true; else args.push(a);
  }
  const json = opts["json"] === "1", [act, name, ...extra] = args, named = ["add", "off", "on", "run"].includes(act ?? "");
  const headers = { ...hubHeaders(env, url), "content-type": "application/json" };
  const call = async (method: string, path: string, body: unknown = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    try { const r = await fetchImpl(`${url}${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }; }
    catch (e) { return { status: 0, body: { error: e instanceof Error ? e.message : String(e) } }; }
  };
  const said = (r: { status: number; body: Record<string, unknown> }): string => r.status === 0 ? `nothing answered at ${url} (${String(r.body.error)})` : typeof r.body.error === "string" ? r.body.error : `HTTP ${r.status}`;
  if (bad || extra.length || (named ? !name : name || !["list", "move"].includes(act ?? "")) || (act === "add" ? !opts["when"] || !opts["what"] || json : ["when", "what", "owner", "stand-in"].some((k) => opts[k] !== undefined))) { err(JOBS_USAGE); return 2; }
  if (named && agentSeated(env)) { err("only a person can make a recurring job, turn one on or off or start it; an agent's session cannot\n"); return 1; }
  const { oldWaits, readLine, slug, writeLineNew, parseLine, whatHere } = await import("../lines/line_file.ts");
  // the Hub reads the folders this machine knows, so the one the person stands in is made known first
  const here = async (): Promise<string | null> => {
    try { const dir = safeGit(cwd, ["rev-parse", "--show-toplevel"]).trim(); if (!dir) return null; repoRecord(dir, { env }); return dir; } catch { return null; }
  };
  const list = (v: unknown): JobView[] => (Array.isArray(v) ? (v as JobView[]) : []);
  if (act === "move") {
    const dir = await here(), r = await call("POST", "/v1/jobs/read");
    if (r.status !== 200) { err(`loki control jobs move: ${said(r)}\n`); return 1; }
    if (json) { out(`${JSON.stringify(r.body)}\n`); return 0; }
    const moved = Array.isArray(r.body.moved) ? (r.body.moved as string[]) : [], skipped = Array.isArray(r.body.skipped) ? (r.body.skipped as { name: string; why: string }[]) : [];
    out(moved.length ? `Moved: ${moved.join(", ")}\nThey are off. Turn on what should start by itself: loki control jobs on <name>, or Needs you in the Hub.\n` : "Nothing to move.\n");
    for (const k of skipped) out(`Left out ${k.name}: ${k.why}\n`);
    if (dir && oldWaits(dir)) { err(`The old schedules of this folder were not moved: the Hub at ${url} reads this repository from another folder, or cannot read the file. Run this in the folder it reads.\n`); return 1; }
    return 0;
  }
  if (act === "add") {
    const { cronOf } = await import("../lines/schedule.ts");
    const dir = await here(), cron = cronOf(opts["when"]!), who = opts["owner"] ?? userInfo().username;
    if (!dir) { err("loki control jobs add: stand in the repository the job is for\n"); return 1; }
    if (!cron) { err(`loki control jobs add: "${opts["when"]}" cannot be read as a time. Write "every 30 minutes", "every day at 02:00", "every weekday at 9:00", "every Monday at 09:00", or five cron fields such as "0 2 * * *"\n`); return 2; }
    const what = whatHere(dir, opts["what"]!), file = `loki/jobs/${name}.json`;
    if ("why" in what) { err(`loki control jobs add: ${what.why}\n`); return 1; }
    const spec = { version: 1 as const, name: name!, when: { kind: "schedule" as const, cron, zone: "local" as const }, what: what.what, where: ".", leave: { actions: [] }, owner: who, stand_in: opts["stand-in"] ?? who };
    const fits = parseLine(JSON.stringify(spec), `${name}.json`);
    if (!fits.ok) { err(`loki control jobs add: ${fits.why}${slug(name!) !== name ? `. ${slug(name!)} would do` : ""}\n`); return 2; }
    if (writeLineNew(dir, spec) === null) { err(`loki control jobs add: ${file} is there already. Change it there, then: loki control jobs on ${name}\n`); return 1; }
    out(`Wrote ${file}. Commit it with the repository.\n`);
    const sha = readLine(dir, name!)!.sha256, read = await call("POST", "/v1/jobs/read"), mine = list(read.body.jobs).find((x) => x.name === name && x.sha256 === sha);
    // the person who typed the job says yes to it with the same command
    const on = mine ? await call("POST", `/v1/jobs/${encodeURIComponent(mine.id)}/on`, { sha256: sha }) : null;
    if (on?.status === 200) { out(`${name} is on: ${mine!.when}.\n`); return 0; }
    err(`It is not on yet: ${on ? said(on) : read.status === 200 ? `the Hub at ${url} reads this repository from another folder` : said(read)}. It starts nothing until it is turned on: loki control jobs on ${name}, or Needs you in the Hub.\n`);
    return 1;
  }
  const got = await call("GET", "/v1/jobs"), all = list(got.body.jobs);
  if (got.status !== 200 || !Array.isArray(got.body.jobs)) { err(`loki control jobs ${act}: ${said(got)}\n`); return 1; }
  if (act === "list") {
    if (json) { out(`${JSON.stringify(got.body)}\n`); return 0; }
    if (!all.length) out('No recurring job yet. Make one: loki control jobs add nightly --when "every day at 02:00" --what "<owner/repo#12, or the task in words>"\n');
    for (const l of all) {
      const last = l.runs[0];
      out(`${l.name}  (${l.repo})\n  when: ${l.when}\n  ${l.lamp_word}: ${l.lamp_why}\n  last start: ${last ? `${last.fired_at ?? last.due_at}, ${last.state === "refused" ? "refused" : last.label ?? "started"}${last.note ? `, ${last.note.replace(/\.$/, "")}` : ""}${last.state === "refused" ? "" : last.usd === null ? ", cost not measured" : `, ${usdText(last.usd)}`}` : "none yet"}\n  pace: ${l.pace_say}\n`);
    }
    for (const b of (got.body.bad as { repo: string; file: string; why: string }[] | undefined) ?? []) out(`Could not read ${b.repo} ${b.file}: ${b.why}\n`);
    return 0;
  }
  const hits = all.filter((l) => l.name === name || l.id === name);
  if (hits.length !== 1) { err(hits.length ? `loki control jobs ${act}: ${name} is in more than one repository (${hits.map((l) => l.repo).join(", ")}); use the id from list --json\n` : `loki control jobs ${act}: no recurring job is named ${name}\n`); return 1; }
  if (act === "on") out(`${hits[0]!.when}: ${hits[0]!.what.split("\n")[0]!.slice(0, 200)}\n`);
  const r = await call("POST", `/v1/jobs/${encodeURIComponent(hits[0]!.id)}/${act}`, act === "on" ? { sha256: hits[0]!.sha256 } : {});
  if (r.status !== 200) { err(`loki control jobs ${act}: ${said(r)}\n`); return 1; }
  out(`${String(r.body.say)}\n`);
  return 0;
}

// stop and status take no positional args; status takes only --json. Anything else is a typo, not something to ignore.
const NOTIFY_USAGE = "Usage: loki control notify test [--channel NAME] [--json]\n";
/** loki control notify test: one test notice through each channel that is set. Exit 0 only when at least one was delivered and none failed. */
async function notifyCmd(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { NOTIFIERS, silentChannels, testNotice } = await import("../util/notify.ts");
  const json = args.includes("--json"), ci = args.indexOf("--channel"), channel = ci >= 0 ? args[ci + 1] : undefined;
  const rest = args.filter((a, i) => a !== "--json" && a !== "--channel" && !(ci >= 0 && i === ci + 1));
  if (rest[0] !== "test" || rest.length > 1 || (ci >= 0 && (!channel || channel.startsWith("-")))) { process.stderr.write(NOTIFY_USAGE); return 2; }
  const results = await testNotice(env, channel), none_set = results.length === 0, silent = channel ? [] : silentChannels(env);
  if (json) process.stdout.write(`${JSON.stringify({ results, none_set, silent })}\n`);
  else if (none_set && silent.length) process.stdout.write("Nothing was sent.\n");
  else if (none_set) process.stdout.write(`No channel is set, so nothing was sent. A channel is set when its address is set:\n${Object.values(NOTIFIERS).map((n) => `  ${n.channel}: ${n.where(env)}`).join("\n")}\n`);
  else for (const r of results) process.stdout.write(`${r.channel}: ${r.outcome === "delivered" ? "delivered" : r.outcome === "unknown" ? "not sure it arrived" : "failed"}, ${r.note}${r.stand_in ? " (to an address on this machine)" : ""}\n`);
  if (!json) for (const s of silent) process.stdout.write(`${s.channel}: nothing sent, ${s.note}\n`);
  return !none_set && results.some((r) => r.outcome === "delivered") && !results.some((r) => r.outcome === "failed") ? 0 : 1;
}

function rejectExtra(sub: "stop" | "status", rest: string[]): boolean {
  const bad = rest.find((a) => !(sub === "status" && a === "--json"));
  if (bad === undefined) return false;
  process.stderr.write(`loki control ${sub}: unexpected argument '${bad}'\nUsage: loki control ${sub === "status" ? "status [--json]" : "stop [--all | --goal ID [--reason TEXT]]"}\n`);
  return true;
}

const SETUP_USAGE = "Usage: loki control setup [me|team|company] [--yes] | --undo\n";
interface SetupProfile { key: string; label: string; say: string; turns_on: string[]; offers: string[]; text: string; shown: string }
interface SetupAnswer { error?: string; say?: string; switches?: { name: string; on: boolean }[]; profiles?: SetupProfile[]; last_setup?: { id: string; can_undo: boolean } | null }

/** `loki control setup`: the parts of one profile turned on after one yes to the Hub's own text, and `--undo` for the last set-up (routes/switches.ts). */
async function setupCmd(rest: readonly string[], env: NodeJS.ProcessEnv, url: string): Promise<number> {
  const out = (s: string): void => { process.stdout.write(`${s}\n`); };
  const fail = (s: string): number => { process.stderr.write(`loki control setup: ${s}\n`); return 1; };
  const undo = rest.includes("--undo"), yes = rest.includes("--yes");
  const words = rest.filter((a) => !a.startsWith("-")), flags = rest.filter((a) => a.startsWith("-"));
  if (flags.includes("--help") || flags.includes("-h")) { process.stdout.write(SETUP_USAGE); return 0; }
  if (words.length > (undo ? 0 : 1) || flags.some((f) => f !== "--yes" && f !== "--undo") || (words[0] && !["me", "team", "company"].includes(words[0]))) { process.stderr.write(SETUP_USAGE); return 2; }
  if ((words.length || undo) && agentSeated(env)) return fail("a person does this; an agent's session cannot");
  const call = async (path: string, body?: unknown): Promise<SetupAnswer> => {
    const r = await fetch(`${url}${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...hubHeaders(env, url), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const a = (await r.json().catch(() => ({}))) as SetupAnswer;
    if (!r.ok) throw new Error(a.error ?? `the Hub answered HTTP ${r.status}`);
    return a;
  };
  try {
    const now = await call("/v1/switches");
    if (undo) {
      const last = now.last_setup;
      if (!last?.can_undo) return fail("there is no set-up to put back");
      out((await call("/v1/switches/setup/undo", { id: last.id })).say ?? "Put back.");
      return 0;
    }
    const profile = now.profiles?.find((p) => p.key === words[0]);
    if (!words[0]) {
      for (const p of now.profiles ?? []) out(`${p.key}  ${p.label}: ${p.say}`);
      process.stdout.write(SETUP_USAGE);
      return 0;
    }
    if (!profile) return fail("this Hub offers no set-up (it may be older than this command)");
    const names = profile.turns_on.filter((n) => !now.switches?.find((s) => s.name === n)?.on);
    if (!names.length) { out(`${profile.label}: every part of it is on already.`); return 0; }
    out(profile.text);
    if (!yes) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) { out("Nothing was turned on. Run the same command with --yes to turn these on."); return 1; }
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let said = "";
      try { said = await rl.question("Turn these on? [y/N] "); } finally { rl.close(); }
      if (!/^y(es)?$/i.test(said.trim())) { out("Nothing was turned on."); return 1; }
    }
    out((await call("/v1/switches/setup", { profile: profile.key, names, yes: true, shown: profile.shown })).say ?? "Turned on.");
    return 0;
  } catch (e) { return fail((e as Error).message); }
}

export async function runControl(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") { process.stdout.write(HELP); return 0; }
  if (sub === "open" && (rest.includes("--help") || rest.includes("-h"))) { process.stdout.write(OPEN_USAGE); return 0; }
  // asking for help never starts a server, opens the store or stops anything
  if (["serve", "stop", "status", "prune", "copy", "backfill"].includes(sub) && (rest.includes("--help") || rest.includes("-h"))) { process.stdout.write(HELP); return 0; }
  // tenancy edits only the store file and starts nothing, so it runs with LOKI_CONTROL=0 too (an operator can prepare a store offline)
  if (sub === "tenancy") return tenancy(rest, env);
  // an export reads the store and starts nothing, so it runs with the Hub off too
  if (sub === "audit") return auditExport(rest, env);
  // the unattended helper and the kill switch for it work with the Hub off too: a person who turned the Hub off still gets a helper that works and stops
  if (sub === "unattended") return unattended(rest, env);
  // the service unit and a connection to another Hub need no Hub of this computer; they work with LOKI_CONTROL=0 too
  if (sub === "service") return serviceCmd(rest, env);
  if (sub === "connect") return connectCmd(rest, env);
  if (sub === "notify") return notifyCmd(rest, env);
  if (sub === "stop" && rest.includes("--fleet")) return fleetStop(rest.filter((x) => x !== "--fleet"), env);
  if (sub === "stop" && rest.includes("--goal")) {
    const id = flag(rest, "--goal"), reason = flag(rest, "--reason"), extra = rest.filter((x, i) => !["--goal", "--reason"].includes(x) && !["--goal", "--reason"].includes(rest[i - 1] ?? ""));
    if (!id || !/^[0-9a-f]{16}$/.test(id) || extra.length) { process.stderr.write("Usage: loki control stop --goal <program id, 16 hex> [--reason TEXT] [--fleet]\n"); return 2; }
    return stopOneGoal(env, id, reason);
  }
  if (sub === "stop" && rest[0] === "--all") return rest.length === 1 ? await killSwitch(env) : (process.stderr.write(`loki control stop --all: unexpected argument '${rest[1]}'\nUsage: loki control stop [--all | --goal ID [--reason TEXT]]\n`), 2);
  // help and a wrong flag of share and link are answered with the Hub off too: neither reaches a Hub
  if ((sub === "share" || sub === "link") && rest.some((a) => a === "-h" || (a.startsWith("--") && !["--port", "--name", "--cert", "--key", "--setup", "--away", "--through", "--address"].includes(a)))) return (sub === "share" ? shareCmd : linkCmd)(rest, env);
  // both only read the store and this computer's files, so they work with the Hub off
  if (sub === "upgrade-preview" || sub === "leave") return (await import("./control_exit.ts")).controlExitCmd(sub, rest, env);
  if (env.LOKI_CONTROL === "0") { process.stdout.write(`${OFF_LINE}\n`); return 0; }
  switch (sub) {
    case "serve": return serve(rest, env);
    case "open": return open(rest, env);
    case "share": return shareCmd(rest, env);
    case "link": return linkCmd(rest, env);
    case "stop": {
      const plain = rest.filter((a) => a !== FROM_SOURCE), own = mayOwnHub(env, plain.length !== rest.length);
      if (!own.ok) { process.stderr.write(`loki control: ${own.say}\n`); return 2; }
      if (rejectExtra("stop", plain)) return 2;
      const stopped = await stopControlPlane(env), unit = unattendedFiles(env, process.platform, "hub");
      if (stopped === 0 && unit?.some((p) => existsSync(p))) process.stdout.write("The Hub service starts it again within seconds. To stop it for good: loki dashboard service uninstall\n");
      return stopped;
    }
    case "status": return rejectExtra("status", rest) ? 2 : status(rest, env);
    case "prune": return prune(rest, env);
    case "copy": return copy(rest, env);
    case "runners": return runnersCmd(rest, env);
    case "jobs": return jobsCmd(rest, env);
    case "holes": return (await import("./holes.ts")).holesCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "chat": return (await import("./chat.ts")).chatCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "playbooks": return (await import("./playbooks.ts")).playbooksCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "tools": return (await import("./tools.ts")).toolsCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "signals": return (await import("./signals.ts")).signalsCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "book": return (await import("./book.ts")).bookCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "a2a": return (await import("./a2a.ts")).a2aCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "env": return (await import("./env.ts")).envCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "train": return (await import("./train.ts")).trainCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "backlog": return (await import("./backlog.ts")).backlogCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "preview": return (await import("./preview.ts")).previewCmd(rest, env, { url: (rest.includes("--id") ? await startingHub(env) : null) ?? namedHub(env) ?? baseUrl(env) });
    case "estate": return (await import("./estate.ts")).estateCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "teams": return (await import("./teams.ts")).teamsCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "numbers": return (await import("./numbers.ts")).numbersCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "events": return (await import("./events.ts")).eventsCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "backup": return (await import("./backup.ts")).backupCmd(rest, env, { url: namedHub(env) ?? baseUrl(env) });
    case "restore": return (await import("./backup.ts")).restoreCmd(rest, env);
    case "setup": return setupCmd(rest, env, namedHub(env) ?? baseUrl(env));
    case "drill": {
      if (rest.includes("--help") || rest.includes("-h")) { const { DRILL_USAGE } = await import("./control_drill.ts"); process.stdout.write(DRILL_USAGE); return 0; }
      const store = storeOrRefuse(rest, env, "drill");
      return store === null ? 2 : (await import("./control_drill.ts")).drillCmd(rest, env, { store });
    }
    case "backfill": {
      if (missingValue(rest, "--repo")) { process.stderr.write("loki control backfill: --repo needs a value\nUsage: loki control backfill [--repo DIR | DIR]\n"); return 2; }
      const dir = resolve(flag(rest, "--repo") ?? rest.find((a) => !a.startsWith("-")) ?? process.cwd());
      const r = await backfill({ repoDir: dir, env: { ...env, LOKI_CONTROL_URL: baseUrl(env), LOKI_CONTROL_TOKEN: hubToken(env, baseUrl(env)) } });
      process.stdout.write(`loki control: backfill ${r.runs} runs, ${r.sent} events sent, ${r.failed.length} failed${r.failed.length ? ` (${r.failed.join(", ")})` : ""}\n`);
      return r.failed.length ? 1 : 0;
    }
    default:
      process.stderr.write(`loki control: unknown command '${sub}'\n`);
      {
        const hint = suggestWord(sub, CONTROL_SUBCOMMANDS);
        if (hint) process.stderr.write(`Did you mean '${hint}'?\n`);
      }
      process.stderr.write(HELP);
      return 2;
  }
}
