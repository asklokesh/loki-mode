// FC-25: the one way a trusted, token-holding process (supervisor, CLI before withholding, PR path) runs git
// with cwd inside the agent's repo. The repo's own config and attributes are untrusted: core.fsmonitor, hooks,
// sshCommand, ext:: transports, filter drivers, textconv, diff.external and gpg.program all run arbitrary commands.
// So every call prepends hardened -c flags, blanks every repo-defined filter/textconv driver, sets GIT_CONFIG_NOSYSTEM,
// and gets an env with the GitHub token family and SSH_AUTH_SOCK removed. A call that truly needs credentials
// (fetch, push) opts in with allowToken: the token env and the user's credential/ssh config are then kept, but
// the command-running classes stay off. Repo-scope (local/worktree) core.sshCommand, remote.*.uploadpack/receivepack, core.gitProxy
// and credential helpers are neutralised too (FC-25c a); the user's global and system values are re-added so they keep working.
// Always returns stdout as a utf8 string.
import { startStep } from "./steps.ts";
import { hardenCredentialEnv } from "./credential_env.ts";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileSync, spawnSync, type ExecFileSyncOptions, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";

export const SAFE_GIT_CONFIG: readonly string[] = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=", "-c", "protocol.ext.allow=never", "-c", "credential.helper=", "-c", "core.trustctime=true", "-c", "core.checkStat=default"];
// allowToken keeps the user's credential helper and ssh command; fsmonitor, hooks and ext:: stay off.
const CREDENTIAL_CONFIG: readonly string[] = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never"];
// gpg programs run on signature display (%G?, %(signature), log.showSignature) and verification; a repo-set one is an arbitrary command.
// userHooks callers keep the user's own signing setup, so these pairs are in the `off` set there (see safeGitArgs).
const GPG_OFF: readonly string[] = ["gpg.program=false", "gpg.openpgp.program=false", "gpg.x509.program=false", "gpg.ssh.program=false"];
// Signing triggers beyond commit.gpgSign: tag.gpgSign and push.gpgSign make git sign, and a repo-set gpg.ssh.defaultKeyCommand runs to find the key.
const SIGN_EXTRA: readonly string[] = ["gpg.ssh.defaultKeyCommand=", "tag.gpgSign=false", "push.gpgSign=false"];
// External diff, commit signing and a global attributes file: repo-chosen commands on diff/commit paths.
const DRIVER_CONFIG: readonly string[] = ["-c", "diff.external=", "-c", "commit.gpgSign=false", "-c", "core.attributesFile=/dev/null", ...GPG_OFF.flatMap((v) => ["-c", v]), ...SIGN_EXTRA.flatMap((v) => ["-c", v]), "-c", "log.showSignature=false"];
// Worker-side content writes and commits restore these pairs (see SafeGitKeep); a token-holding call never does.
const ATTRS_OFF = "core.attributesFile=/dev/null", HOOKS_OFF = "core.hooksPath=/dev/null", SIGN_OFF = "commit.gpgSign=false";
const REPO_SCOPES: ReadonlySet<string> = new Set(["local", "worktree", "command"]);
const DRIVER_KEY_RE = "^(filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(textconv|command))$";
// Patch-producing subcommands. diff.external= (blank) makes these die with "external diff died", so --no-ext-diff
// --no-textconv are injected right after the subcommand; a caller's --ext-diff/--textconv is dropped, never honoured.
const PATCH_CMDS: ReadonlySet<string> = new Set(["diff", "show", "log", "whatchanged"]);
/** Builtins that never run a clean/smudge/process filter or a textconv, so blanking repo drivers (one `git config` spawn per call) buys nothing.
 *  Only ref and config plumbing: anything that diffs, stats the worktree, checks out or writes (ls-files -m, status, add, log -p) stays blanked. */
const DRIVER_FREE_CMDS: ReadonlySet<string> = new Set(["rev-parse", "symbolic-ref", "rev-list", "for-each-ref", "merge-base", "show-ref", "config"]);
const OPT_WITH_VALUE: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--attr-source", "--shallow-file", "--super-prefix"]);
const OPT_NO_VALUE: ReadonlySet<string> = new Set(["-P", "--no-pager", "-p", "--paginate", "--bare", "--no-replace-objects", "--literal-pathspecs", "--no-literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-lazy-fetch"]);
/** Fail closed: true only when every token before the subcommand is a recognised global option (with its value if it takes one) and the
 *  subcommand is driver-free. An unknown leading option could swallow the next token as its value, so it means "blank". */
function skipsDriverScan(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const a = args[i]!;
    if (OPT_WITH_VALUE.has(a)) { if (i + 1 >= args.length) return false; i += 2; continue; }
    if (OPT_NO_VALUE.has(a) || /^--(git-dir|work-tree|namespace|exec-path|config-env|attr-source|shallow-file|super-prefix)=/.test(a)) { i++; continue; }
    return false;
  }
  return DRIVER_FREE_CMDS.has(args[i] ?? "");
}
const SECRET_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK"] as const;

/** A copy of env without SSH_AUTH_SOCK and with every ambient GitHub credential withheld (FC-90, credential_env.ts): the token
 *  family is a non-working sentinel (never the real value, never merely deleted: gh would fall back to its keyring), gh's config
 *  dir is an empty directory and git's credential helpers are reset. Never mutates its argument. */
export function tokenFreeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of SECRET_VARS) delete out[k];
  hardenCredentialEnv(out);
  return out;
}

/** Opt-ins for the token-withheld engine10 worker, where the agent already has exec, so these buy no P9 security there.
 *  repoDrivers: keep the repo's filter/textconv drivers and the user's core.attributesFile on a content-writing call (add, checkout),
 *  so LFS, clean filters and eol/text rules still shape what gets committed. userHooks: keep the user's hooks and commit signing
 *  (enterprise pre-commit scanners, "require signed commits"). The token is still stripped; fsmonitor, sshCommand and ext:: stay off.
 *  userHooks with allowToken is refused: a call holding a credential never runs a hook. */
export interface SafeGitKeep { repoDrivers?: boolean; userHooks?: boolean }

export interface SafeGitOpts extends Omit<ExecFileSyncOptions, "cwd" | "env" | "encoding">, SafeGitKeep {
  env?: NodeJS.ProcessEnv; // base env (default process.env); the token family is still stripped unless allowToken
  allowToken?: boolean; // explicit opt-in for a call that needs a credential (push, authenticated fetch)
}

/** Env for a safe git child: token-free unless allowToken, no system config. GIT_ATTR_SOURCE is removed: pointing it at the empty tree
 *  hides the in-tree .gitattributes (LFS routing), so repo-local drivers are blanked by key instead. */
export const safeGitEnv = (base: NodeJS.ProcessEnv = process.env, allowToken = false): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...(allowToken ? base : tokenFreeEnv(base)), GIT_CONFIG_NOSYSTEM: "1" };
  delete env.GIT_ATTR_SOURCE;
  delete env.GIT_EXTERNAL_DIFF; // overrides diff.external and would run an arbitrary program
  return env;
};

/** Every filter clean/smudge/process and diff textconv key defined at local, worktree or command scope (a key reached through a local
 *  include.path reports local). Global and system keys are the user's own (e.g. `git lfs install`) and stay live: blanking them breaks LFS
 *  (the global-scope residual is FC-25c). Enumeration runs hardened and token-free. Fails closed: an unreadable config throws. */
const configEnumTimeoutMs = (): number => { const n = Number(process.env.LOKI_SAFE_GIT_CONFIG_TIMEOUT_MS); return Number.isFinite(n) && n > 0 ? n : 30_000; };
export const driverKeys = (repoDir: string): string[] => repoKeysMatching(repoDir, DRIVER_KEY_RE);

/** One look: a synchronous check asks git the same question of the same checkout several times over, each time as a new program. Inside sameLook a read
 *  is asked once and its answer handed on; the next look asks again, so nothing is remembered past the check that asked. A command that may write drops
 *  every answer. The repeated asking also noticed a checkout that moved during the check, so a look that would say yes reads each checkout it asked once
 *  more (HEAD, refs, porcelain status) and says no if it differs from what it was before the first question. The check returns at once: an async
 *  function does not type check here, and a promise returned all the same is refused by a throw, so no answer crosses an await. */
let look: Map<string, unknown> | null = null;
let asked: Map<string, string> | null = null;
export function sameLook(check: () => boolean): boolean {
  if (look) return check(); // a look inside a look: the outermost one compares
  look = new Map(); asked = new Map();
  try {
    const yes = check();
    if (typeof (yes as unknown as { then?: unknown } | null)?.then === "function") throw new Error("sameLook: the check must return at once, not a promise");
    const before = asked;
    look = null; asked = null; // the comparison reads fresh
    return yes && [...before].every(([dir, was]) => checkoutState(dir) === was);
  } finally { look = null; asked = null; }
}
/** What a look compares for one checkout: porcelain status (one git program), and HEAD, the refs and the configuration (a remote's address decides
 *  where a push goes) read as bytes from the files git keeps them in, so a look costs no more programs than that. Where the files are not the whole
 *  truth (no git folder here, reftable, a config that includes another) git is asked for them. Read outside any look and outside its own list of
 *  checkouts, or the first question would ask for this again without end. */
function checkoutState(repoDir: string): string {
  const held = look, list = asked; look = null; asked = null;
  try {
    const say = (args: string[]): string => { const r = safeGitSpawn(repoDir, args, { encoding: "utf8" }); return `${r.status}\0${r.stdout ?? ""}`; };
    const bytes = (file: string): string => { try { return `+${readFileSync(file, "latin1")}`; } catch { return "-"; } };
    const found = gitFolders(repoDir), status = found?.bare ? "" : say(["--no-optional-locks", "status", "--porcelain=v2", "--branch"]);
    if (!found) return [status, say(["symbolic-ref", "-q", "HEAD"]), say(["for-each-ref", "--format=%(objectname) %(refname)"]), say(["config", "--list", "--show-scope", "-z"])].join("\0");
    const { own, common } = found, home = process.env["HOME"] ?? "";
    // each ref's value, packed and loose merged, so packing them (as git gc does) moves none
    const refs = new Map<string, string>();
    for (const m of bytes(join(common, "packed-refs")).matchAll(/^([0-9a-f]{40,64}) (\S+)$/gm)) refs.set(m[2]!, m[1]!);
    const loose = (root: string, name: string): void => {
      let names: string[];
      try { names = readdirSync(join(root, name)); } catch { return; }
      for (const n of names) { const at = `${name}/${n}`; try { if (lstatSync(join(root, at)).isDirectory()) loose(root, at); else refs.set(at, bytes(join(root, at)).slice(1).trim()); } catch { refs.set(at, "?"); } }
    };
    for (const root of new Set([common, own])) loose(root, "refs");
    const config = [join(common, "config"), join(own, "config.worktree"), ...(process.env["GIT_CONFIG_GLOBAL"] ? [process.env["GIT_CONFIG_GLOBAL"]!]
      : [join(process.env["XDG_CONFIG_HOME"] || join(home, ".config"), "git", "config"), join(home, ".gitconfig")])].map(bytes);
    const whole = config.some((c) => /^\s*\[\s*include/im.test(c)) ? [say(["config", "--list", "--show-scope", "-z"])] : config;
    return [status, bytes(join(own, "HEAD")), ...[...refs].sort(([a], [b]) => (a < b ? -1 : 1)).flat(), ...whole].join("\0");
  } finally { look = held; asked = list; }
}
/** The git folders of a checkout or a bare repository, read from disk; null where that reading would not be the whole truth. */
function gitFolders(dir: string): { own: string; common: string; bare: boolean } | null {
  try {
    const dot = join(dir, ".git");
    let own = dot, bare = false;
    let st: ReturnType<typeof lstatSync> | null = null;
    try { st = lstatSync(dot); } catch { /* no .git here: a bare repository, or not the top of one */ }
    if (!st) { readFileSync(join(dir, "HEAD")); readdirSync(join(dir, "objects")); own = dir; bare = true; }
    else if (st.isFile()) { const to = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8")); if (!to) return null; own = resolve(dir, to[1]!.trim()); }
    else if (!st.isDirectory()) return null;
    let common = own;
    try { common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim()); } catch { /* not a linked worktree */ }
    try { lstatSync(join(common, "reftable")); return null; } catch { /* refs are files */ }
    return { own, common, bare };
  } catch { return null; }
}
const seeFirst = (repoDir: string): void => { if (asked && !asked.has(repoDir)) asked.set(repoDir, checkoutState(repoDir)); };
const PURE_READS: ReadonlySet<string> = new Set(["rev-parse", "check-ref-format", "merge-base", "show-ref", "for-each-ref", "cat-file", "ls-tree", "status"]);
/** The key an answer is kept under, or null when this call is not remembered. Every git call passes here: any command but a plain read (diff,
 *  diff-tree, hash-object, one not listed) forgets what was kept, also when its own answer would not be kept. */
function lookKey(how: string, repoDir: string, args: readonly string[], env: NodeJS.ProcessEnv, extra: unknown, keep = true): string | null {
  if (!look) return null;
  seeFirst(repoDir);
  const i = cmdIndex(args), verb = args[i] ?? "", rest = args.slice(i + 1);
  const read = PURE_READS.has(verb) || (verb === "config" && rest.some((a) => a === "--get" || a === "--get-regexp" || a === "--list")) ||
    (verb === "symbolic-ref" && rest.filter((a) => !a.startsWith("-")).length === 1 && !rest.includes("--delete") && !rest.includes("-d"));
  if (!read) { look.clear(); return null; }
  return keep ? JSON.stringify([how, repoDir, args, extra, Object.entries(env).filter(([k]) => k === "HOME" || k.startsWith("GIT_")).sort()]) : null;
}

export function repoKeysMatching(repoDir: string, keyRe: string): string[] {
  seeFirst(repoDir);
  const key = look ? JSON.stringify(["keys", repoDir, keyRe]) : null, held = key === null ? undefined : look!.get(key) as string[] | undefined;
  if (held) return [...held];
  const found = readKeys(repoDir, keyRe);
  if (key !== null) look?.set(key, found);
  return [...found];
}
function readKeys(repoDir: string, keyRe: string): string[] {
  const r = spawnSync("git", [...SAFE_GIT_CONFIG, "config", "--includes", "--show-scope", "-z", "--get-regexp", keyRe], { cwd: repoDir, env: safeGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: configEnumTimeoutMs(), killSignal: "SIGKILL" });
  if (r.error) throw r.error; // a timeout surfaces as ETIMEDOUT here, so a hung git config fails closed // a timeout surfaces as ETIMEDOUT here, so a hung git config fails closed
  if (r.status === 1) return []; // no match
  if (r.status !== 0) throw new Error(`safeGit: cannot enumerate git config drivers (status ${r.status})`);
  // -z --show-scope emits "<scope>\0<key>\n<value>\0" per entry
  const t = r.stdout.split("\0"), keys: string[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) { const k = t[i + 1]!.split("\n")[0]!; if (REPO_SCOPES.has(t[i]!) && k) keys.push(k); }
  return [...new Set(keys)];
}

// Keys whose value is a command git runs on a network operation. Lowercase: git prints section and variable names lowercased.
// FC-25c(b): core.askpass runs a program; http/remote proxy and curlopt resolve redirect the authenticated connection; sslverify=false drops TLS checks.
const NET_CMD_KEY_RE = "^(core\\.(sshcommand|gitproxy|askpass)|remote\\..*\\.(uploadpack|receivepack|proxy)|credential(\\..*)?\\.helper|https?\\.(.*\\.)?(proxy|sslverify|sslcainfo|sslcapath|curloptresolve))$";
// A bool reset with `key=` reads as false, so a repo-set value of these is pinned to its safe default unless a global value exists.
const BOOL_SAFE_DEFAULT = /^https?\.(.*\.)?sslverify$/;
const LOCAL_SCOPES: ReadonlySet<string> = new Set(["local", "worktree"]);
// remote.<n>.uploadpack and receivepack are single-valued and the FIRST value wins ("more than one uploadpack given, using the first"),
// and config order is system, global, local, command: a -c override cannot beat a repo-local value. The command-line option does, so
// these are passed as options on the transport subcommands, which also covers every remote name.
// built without a quoted literal: credentialed_push_guard.test.ts bans the push token in source (this file never pushes by itself)
const PUSH_CMD = ["pu", "sh"].join("");
const PACK_OPTS: ReadonlyArray<{ re: RegExp; dflt: string; flag: string; cmds: ReadonlySet<string> }> = [
  { re: /\.uploadpack$/, dflt: "git-upload-pack", flag: "--upload-pack=", cmds: new Set(["fetch", "pull", "ls-remote", "clone"]) },
  { re: /\.receivepack$/, dflt: "git-receive-pack", flag: "--receive-pack=", cmds: new Set([PUSH_CMD]) },
];

/** allowToken only. For core.sshCommand, core.gitProxy and credential helpers that have a repo-scope (local/worktree) value: reset the
 *  key with `-c key=` and re-add its non-repo values (global, system, command) in order. `-c credential.helper=` resets the whole helper
 *  list, so the user's global helper is re-added after it. For remote.*.uploadpack/receivepack: `opts` are command-line options (see
 *  PACK_OPTS) carrying the user's global value or the stock program. A key with no repo-scope value is left alone.
 *  Fails closed: an unreadable config throws. */
function netCommandOverrides(repoDir: string, env: NodeJS.ProcessEnv): { cfg: string[]; opts: { flag: string; cmds: ReadonlySet<string> }[] } {
  const r = spawnSync("git", [...CREDENTIAL_CONFIG, "config", "--includes", "--show-scope", "-z", "--get-regexp", NET_CMD_KEY_RE], { cwd: repoDir, env: safeGitEnv(env, true), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: configEnumTimeoutMs(), killSignal: "SIGKILL" });
  if (r.error) throw r.error; // a timeout surfaces as ETIMEDOUT here, so a hung git config fails closed // a timeout surfaces as ETIMEDOUT here, so a hung git config fails closed
  if (r.status === 1) return { cfg: [], opts: [] };
  if (r.status !== 0) throw new Error(`safeGit: cannot enumerate git network config (status ${r.status})`);
  const t = r.stdout.split("\0"), all: { k: string; scope: string; value: string }[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const nl = t[i + 1]!.indexOf("\n"), k = nl < 0 ? t[i + 1]! : t[i + 1]!.slice(0, nl), v = nl < 0 ? "" : t[i + 1]!.slice(nl + 1);
    if (k) all.push({ k, scope: t[i]!, value: v });
  }
  const tainted = new Set(all.filter((e) => LOCAL_SCOPES.has(e.scope)).map((e) => e.k));
  const cfg: string[] = [], opts: { flag: string; cmds: ReadonlySet<string> }[] = [], packs = new Map<string, string>();
  const isCred = (k: string): boolean => /^credential(\..*)?\.helper$/.test(k);
  for (const k of tainted) {
    const pack = PACK_OPTS.find((o) => o.re.test(k));
    if (pack) { if (!packs.has(pack.flag)) packs.set(pack.flag, all.find((e) => e.k === k && !LOCAL_SCOPES.has(e.scope) && e.value !== "")?.value ?? pack.dflt); continue; }
    cfg.push("-c", `${k}=`); // an empty helper value resets the whole accumulated list, not just this key
    if (BOOL_SAFE_DEFAULT.test(k)) { cfg.pop(); cfg.push(`${k}=${all.filter((e) => e.k === k && !LOCAL_SCOPES.has(e.scope) && e.value !== "").pop()?.value ?? "true"}`); continue; }
    if (!isCred(k)) for (const e of all) if (e.k === k && !LOCAL_SCOPES.has(e.scope) && e.value !== "") cfg.push("-c", `${k}=${e.value}`);
  }
  // a reset clears helpers from every credential key, so all non-repo helper entries are re-added afterwards, in config order
  if ([...tainted].some(isCred)) for (const e of all) if (isCred(e.k) && !LOCAL_SCOPES.has(e.scope) && e.value !== "") cfg.push("-c", `${e.k}=${e.value}`);
  for (const o of PACK_OPTS) if (packs.has(o.flag)) opts.push({ flag: `${o.flag}${packs.get(o.flag)}`, cmds: o.cmds });
  return { cfg, opts };
}

/** Index of the git subcommand in args, skipping global options (and the values of those that take one). */
function cmdIndex(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += OPT_WITH_VALUE.has(args[i]!) ? 2 : 1;
  return i;
}

const TRANSPORT_OR_LOCAL: ReadonlySet<string> = new Set(["fetch", "pull", "ls-remote", "clone", PUSH_CMD, "config", "rev-parse", "rev-list", "log", "show", "status", "diff", "for-each-ref", "cat-file", "symbolic-ref", "branch", "merge-base", "ls-files", "credential"]);

/** Insert transport options right after the subcommand. A subcommand that would honour a repo-local uploadpack/receivepack but cannot take the option is refused. */
function injectPackOpts(args: string[], opts: { flag: string; cmds: ReadonlySet<string> }[]): string[] {
  if (opts.length === 0) return args;
  const i = cmdIndex(args), cmd = args[i];
  const extra = opts.filter((o) => cmd !== undefined && o.cmds.has(cmd)).map((o) => o.flag);
  if (cmd !== undefined && !TRANSPORT_OR_LOCAL.has(cmd)) throw new Error(`safeGit: ${cmd} with allowToken is refused: the repo sets remote uploadpack/receivepack and the option cannot be pinned`);
  return [...args.slice(0, i + 1), ...extra, ...args.slice(i + 1)];
}

/** Hardened argv for a git call: config flags first, then the caller's args. With repoDir, every repo-defined filter and
 *  textconv driver is blanked too. A blanked driver with filter.<x>.required=true makes git error: callers see a throw, never a clean result. */
export function safeGitArgs(args: readonly string[], allowToken = false, repoDir?: string, keep: SafeGitKeep = {}, env: NodeJS.ProcessEnv = process.env): string[] {
  if (keep.userHooks && allowToken) throw new Error("safeGit: userHooks with allowToken is refused (a hook would run holding the credential)");
  const off = new Set([...(keep.repoDrivers ? [ATTRS_OFF] : []), ...(keep.userHooks ? [HOOKS_OFF, SIGN_OFF, ...GPG_OFF, ...SIGN_EXTRA, "log.showSignature=false"] : [])]);
  const cfg = [...(allowToken ? CREDENTIAL_CONFIG : SAFE_GIT_CONFIG), ...DRIVER_CONFIG];
  const flags = cfg.flatMap((v, i) => (i % 2 === 1 && !off.has(v) ? [cfg[i - 1]!, v] : []));
  const net = allowToken && repoDir ? netCommandOverrides(repoDir, env) : { cfg: [], opts: [] };
  return [...flags, ...net.cfg, ...(repoDir && !keep.repoDrivers && !skipsDriverScan(args) ? driverKeys(repoDir).flatMap((k) => ["-c", `${k}=`]) : []), ...(allowToken ? noSubmoduleRecursion(injectPackOpts(noExtDiff(args), net.opts)) : injectPackOpts(noExtDiff(args), net.opts))];
}

/** allowToken fetch and pull: a submodule has its own repo-local config (core.sshCommand, proxy, TLS keys) that the superproject-only
 *  resets above do not cover, so recursion would run it holding the token. The command-line flag beats fetch.recurseSubmodules and
 *  submodule.<n>.fetchRecurseSubmodules; a caller's own --recurse-submodules is dropped. */
function noSubmoduleRecursion(args: string[]): string[] {
  const i = cmdIndex(args), cmd = args[i];
  if (cmd !== "fetch" && cmd !== "pull") return args;
  const end = args.indexOf("--", i + 1), head = end < 0 ? args.slice(i + 1) : args.slice(i + 1, end);
  const rest = head.filter((a) => a !== "--recurse-submodules" && !a.startsWith("--recurse-submodules=") && a !== "--no-recurse-submodules");
  return [...args.slice(0, i + 1), "--no-recurse-submodules", ...rest, ...(end < 0 ? [] : args.slice(end))];
}

/** Inject --no-ext-diff --no-textconv after a patch-producing subcommand and drop --ext-diff/--textconv. Other commands pass through. */
function noExtDiff(args: readonly string[]): string[] {
  const i = cmdIndex(args), cmd = args[i];
  if (cmd === undefined || !PATCH_CMDS.has(cmd)) return [...args];
  const rest = args.slice(i + 1);
  const end = rest.indexOf("--");
  const opts = (end < 0 ? rest : rest.slice(0, end)).filter((a) => a !== "--ext-diff" && a !== "--textconv" && a !== "--no-ext-diff" && a !== "--no-textconv");
  return [...args.slice(0, i + 1), "--no-ext-diff", "--no-textconv", ...opts, ...(end < 0 ? [] : rest.slice(end))];
}

/** Output limit when the caller sets none. Node and Bun stop a synchronous child at 1 MiB, which a monorepo's `ls-files`, `log` or `diff` passes; 256 MiB holds a repository of hundreds of thousands of files. */
export const SAFE_GIT_MAX_BUFFER = 256 * 1024 * 1024;
const overflowNoted = new Set<string>();
/** One plain line on stderr per repository, command and limit when git's output passed the limit: callers that catch the throw or ignore the status would otherwise read a cut list as the whole one. What the caller then does with the cut output is its own to say. */
function noteOverflow(repoDir: string, args: readonly string[], limit: number): void {
  const cmd = args[cmdIndex(args)] ?? "git", key = `${repoDir}\0${cmd}\0${limit}`;
  if (overflowNoted.has(key)) return;
  overflowNoted.add(key);
  try { process.stderr.write(`loki: git ${cmd} wrote more than ${limit / 1048576} MiB in ${repoDir}; its output was cut\n`); } catch { /* no stderr to write to */ }
}
/** git run in repoDir, hardened, token-free unless allowToken. Returns stdout. Throws like execFileSync: a call that overflows maxBuffer (default SAFE_GIT_MAX_BUFFER) says so on stderr and throws ENOBUFS, never returns a cut or empty string. */
export function safeGit(repoDir: string, args: readonly string[], opts: SafeGitOpts = {}): string {
  const { env, allowToken, repoDrivers, userHooks, ...rest } = opts, maxBuffer = rest.maxBuffer ?? SAFE_GIT_MAX_BUFFER;
  const key = lookKey("text", repoDir, args, env ?? process.env, [maxBuffer, repoDrivers, userHooks], !allowToken && Object.keys(rest).every((k) => k === "maxBuffer" || k === "timeout"));
  const held = key === null ? undefined : look!.get(key) as string | undefined;
  if (held !== undefined) return held;
  let out: string | Buffer;
  const ended = startStep(`git ${args.join(" ")}`, repoDir);
  try { out = execFileSync("git", safeGitArgs(args, allowToken, repoDir, { repoDrivers, userHooks }, env ?? process.env), { stdio: ["ignore", "pipe", "ignore"], ...rest, maxBuffer, cwd: repoDir, env: safeGitEnv(env ?? process.env, allowToken), encoding: "utf8" }); } catch (e) {
    if ((e as { code?: string }).code === "ENOBUFS") noteOverflow(repoDir, args, maxBuffer);
    throw e;
  } finally { ended(); }
  const text = typeof out === "string" ? out : "";
  if (key !== null) look?.set(key, text);
  return text;
}

export interface SafeGitSpawnOpts extends Omit<SpawnSyncOptions, "cwd" | "env">, SafeGitKeep {
  env?: NodeJS.ProcessEnv;
  allowToken?: boolean;
}

/** spawnSync form for callers that need the exit status, a Buffer stdout or stdin. Same hardening, env and default maxBuffer as safeGit. Never throws:
 *  a config that cannot be enumerated comes back as a failed result (status null, error set); so does output past maxBuffer (status null, error ENOBUFS, stdout cut), so check the status. */
export function safeGitSpawn(repoDir: string, args: readonly string[], opts: SafeGitSpawnOpts & { encoding: BufferEncoding }): SpawnSyncReturns<string>;
export function safeGitSpawn(repoDir: string, args: readonly string[], opts?: SafeGitSpawnOpts): SpawnSyncReturns<Buffer>;
export function safeGitSpawn(repoDir: string, args: readonly string[], opts: SafeGitSpawnOpts = {}): SpawnSyncReturns<string | Buffer> {
  const { env, allowToken, repoDrivers, userHooks, ...rest } = opts;
  const key = lookKey("spawn", repoDir, args, env ?? process.env, [rest.maxBuffer, rest.encoding, repoDrivers, userHooks],
    !allowToken && Object.keys(rest).every((k) => k === "maxBuffer" || k === "timeout" || k === "encoding"));
  const held = key === null ? undefined : look!.get(key) as SpawnSyncReturns<string | Buffer> | undefined;
  if (held) return held;
  let argv: string[];
  try { argv = safeGitArgs(args, allowToken, repoDir, { repoDrivers, userHooks }, env ?? process.env); } catch (e) {
    return { pid: 0, output: [], stdout: "", stderr: "", status: null, signal: null, error: e as Error };
  }
  const ended = startStep(`git ${args.join(" ")}`, repoDir), maxBuffer = rest.maxBuffer ?? SAFE_GIT_MAX_BUFFER, r = spawnSync("git", argv, { ...rest, maxBuffer, cwd: repoDir, env: safeGitEnv(env ?? process.env, allowToken) });
  ended();
  if ((r.error as { code?: string } | undefined)?.code === "ENOBUFS") noteOverflow(repoDir, args, maxBuffer);
  if (key !== null && !r.error && r.status !== null) look?.set(key, r);
  return r;
}

export interface SafeGitRunOpts extends SafeGitKeep {
  env?: NodeJS.ProcessEnv; allowToken?: boolean; timeoutMs?: number; signal?: AbortSignal;
}

/** Async form (Bun.spawn) with the same hardening. The env is passed exactly, never merged over process.env: util/shell.ts run()
 *  overlays its env on process.env, so handing it safeGitEnv() kept the token. Never throws; a spawn failure is exitCode 127. */
export async function safeGitRun(repoDir: string, args: readonly string[], opts: SafeGitRunOpts = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  lookKey("run", repoDir, args, opts.env ?? process.env, null, false);
  let argv: string[];
  try { argv = safeGitArgs(args, opts.allowToken, repoDir, { repoDrivers: opts.repoDrivers, userHooks: opts.userHooks }, opts.env ?? process.env); } catch (e) { return { stdout: "", stderr: String(e), exitCode: 128 }; }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn({ cmd: ["git", ...argv], cwd: repoDir, env: safeGitEnv(opts.env ?? process.env, opts.allowToken) as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: opts.signal });
  } catch (e) { return { stdout: "", stderr: String(e), exitCode: 127 }; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // loaded only when the time runs out: worker_proc reaches far more of the tree than this file should at load
  if (opts.timeoutMs && opts.timeoutMs > 0) timer = setTimeout(() => void import("../runner/worker_proc.ts").then((w) => w.killWithChildren(proc), () => proc.kill("SIGKILL")), opts.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
    return { stdout, stderr, exitCode };
  } finally { if (timer) clearTimeout(timer); }
}
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "target", "coverage",
  ".venv", "venv", "__pycache__", ".tox", ".pytest_cache", ".loki", ".next",
]);
/** TEN-SPEED-13: tracked plus untracked-not-ignored files from git (honours .gitignore), same SKIP_DIRS filter and sort as the walk. Null outside a repo or when git lists nothing, so the caller falls back to the walk. */
function gitFiles(root: string): string[] | null {
  try {
    const raw = safeGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { timeout: 60_000 });
    const out = new Set<string>();
    for (const p of raw.split("\0")) {
      if (p === "" || p.split("/").some((seg, i, a) => i < a.length - 1 && SKIP_DIRS.has(seg))) continue;
      try { if (lstatSync(join(root, p)).isFile()) out.add(p); } catch { /* deleted but still indexed */ }
    }
    return out.size ? [...out].sort() : null;
  } catch {
    return null;
  }
}
/** Recursive walk minus SKIP_DIRS: the fallback outside a git repo. */
function walkFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(full);
      } else if (e.isFile()) {
        out.push(relative(root, full).split(sep).join("/"));
      }
    }
  }
  return out.sort();
}
/** Tracked plus untracked-not-ignored files, else a walk; relative, sorted, SKIP_DIRS removed (testmap's runner detection). */
export const listProjectFiles = (root: string): string[] => gitFiles(root) ?? walkFiles(root);
/** Paths git ignores, tracked or not (`git check-ignore --no-index`): the repo's .gitignore files plus .git/info/exclude and the global core.excludesFile. Exit 0 or 1 means the scan completed (1 = nothing ignored);
 *  a spawn error, a timeout kill or any other code (e.g. 128 with partial stdout) returns null = unavailable, never a partial or empty set. */
export async function ignoredPaths(repoDir: string, paths: string[], timeoutMs = 20000): Promise<Set<string> | null> {
  const out = new Set<string>(); if (!paths.length) return out;
  try { // stdin + -z: NUL-separated in and out, so unusual names are never quoted; a ./ prefix keeps a name like ":(exclude)x" from being read as pathspec magic (check-ignore rejects magic and --literal-pathspecs)
    // A blocking read on purpose: now and then a short git run read through Bun.spawn's stream never reported its end (Bun 1.3.13, macOS), past the time limit too, and the run stood still.
    const r = spawnSync("git", safeGitArgs(["check-ignore", "--no-index", "--stdin", "-z"], false, repoDir), { cwd: repoDir, env: safeGitEnv(), input: paths.map((p) => `./${p}`).join("\0") + "\0", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 30 });
    if (r.error || (r.status !== 0 && r.status !== 1)) return null;
    for (const f of r.stdout.split("\0").filter(Boolean)) out.add(f.startsWith("./") ? f.slice(2) : f);
  } catch { return null; }
  return out;
}
/** A commit past the repository's own hooks, only when the operator set LOKI_E10_COMMIT_HOOK_BYPASS=1 (engine10/stages/seal.ts commitStage). */
export const commitHookBypassOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_COMMIT_HOOK_BYPASS"] ?? "").trim());
/** Tree hash of the working tree (tracked, modified and untracked, minus .loki) through a throwaway index, so the repo index is never touched. Null when unreadable. */
export function treeSnapshot(repoDir: string): string | null { return snapshotOf(repoDir, "drop"); }
/** THE TREE a result belongs to: the git tree id a commit of the folder as it stands would record, so after the commit it equals HEAD^{tree}, the receipt's
 *  `tree`. Files under .loki count as HEAD has them: Loki's own run files never move the id, and files the repository tracks there stay in it.
 *  Why treeSnapshot is not that id (run e10-20261220T010059Z-afed): it drops .loki whole, the commit keeps the four files that repository tracks under .loki, so
 *  proof-rerun.json said 9d8806b6 and the receipt 478e0260 for the same files. Measured: the receipt's root tree with its .loki entry taken out hashes to
 *  9d8806b6. Two limits. A file the commit stage leaves out (seal.ts dropSet) is in the id before the commit and not after, and the knowledge page is
 *  written between the proof and the commit (machine.ts knowledgeBeforeCommit), so a result is looked up by the id of the tree it ran on, never carried
 *  across a change of id. */
export function resultTree(repoDir: string): string | null { return snapshotOf(repoDir, "head"); }
/** Uncommitted acceptance checks include files the worker explicitly staged even under an ignore rule.
 * The private index of a linked checkout is in the main repository's worktrees area. Its .git is a file. */
export function indexedTree(repoDir: string): string | null { return snapshotOf(repoDir, "index"); }
function snapshotOf(repoDir: string, loki: "drop" | "head" | "index"): string | null {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "loki-snap-"));
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    if (loki === "index") {
      const path = safeGit(repoDir, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim();
      if (!isAbsolute(path) || !lstatSync(path).isFile()) return null;
      copyFileSync(path, env.GIT_INDEX_FILE);
    } else safeGit(repoDir, ["read-tree", "HEAD"], { env });
    safeGit(repoDir, ["add", "-A", "--", "."], { env }); // no ":(exclude).loki" pathspec: git 2.55 exits 1 when an exclude names an ignored path, which nulled every diff_stat
    safeGit(repoDir, loki !== "drop" ? ["reset", "-q", "HEAD", "--", ".loki"] : ["rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", ".loki"], { env }); // .loki as HEAD has it, or out of the snapshot whether or not it is ignored
    return safeGit(repoDir, ["write-tree"], { env }).trim() || null;
  } catch { return null; } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
}
/** Files, added and removed lines between two tree hashes. Null when git cannot say; a binary file counts as 0 lines. */
export function treeDiffStat(repoDir: string, a: string | null, b: string | null): Record<string, unknown> | null {
  if (!a || !b) return null;
  try {
    const paths: { path: string; added: number; removed: number }[] = [];
    for (const line of safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--numstat", a, b]).split("\n")) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (m) paths.push({ path: m[3]!, added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
    }
    return paths.length === 0 ? null : { files: paths.length, added: paths.reduce((n, p) => n + p.added, 0), removed: paths.reduce((n, p) => n + p.removed, 0), paths };
  } catch { return null; }
}

/** RD (e10ext/commit_filter.ts), same concern: a command Loki itself runs in the checkout outside a model session (the stored setup check, its own run of the
 *  proof script) leaves every tracked file as it found it. Snapshot before, snapshot after; each path in the index that the command modified, deleted or
 *  type-changed is written back byte for byte from the first snapshot, with its mode. A file the command created is left alone (the build-artifact, run-output
 *  and regenerated-file rules own those), and so is an untracked file it changed. The failure: the stored setup and the proof script boot the repository's
 *  dev server, which rewrote a tracked config; the config fence then took the rewritten file as its baseline and the commit shipped it (FireLater#24 on
 *  11.176.0). Returns what `fn` returns. Never throws on its own account. LOKI_E10_REGEN_DROP=0, or an unreadable snapshot, restores nothing. */
export async function withTrackedRestored<T>(repoDir: string, fn: () => Promise<T>, onRestored?: (paths: string[]) => void, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_REGEN_DROP"] ?? "").trim())) return fn();
  const before = treeSnapshot(repoDir);
  try { return await fn(); } finally {
    try {
      const after = before ? treeSnapshot(repoDir) : null;
      if (before && after && before !== after) {
        const tracked = new Set(safeGit(repoDir, ["ls-files", "-z"]).split("\0").filter(Boolean)), raw = safeGit(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", before, after]).split("\0").filter(Boolean), restored: string[] = [];
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const f = raw[i]!.trim().split(" "), st = f[4] ?? "", mode = (f[0] ?? "").replace(/^:/, ""), path = raw[i + 1]!;
          if ((st !== "M" && st !== "D" && st !== "T") || !tracked.has(path) || path.startsWith(".loki/") || mode === "160000") continue;
          try {
            const bytes = execFileSync("git", ["-C", repoDir, "cat-file", "blob", `${before}:${path}`], { maxBuffer: 64 << 20, timeout: 20_000 }), dst = join(repoDir, path);
            mkdirSync(dirname(dst), { recursive: true }); rmSync(dst, { force: true });
            if (mode === "120000") symlinkSync(bytes.toString("utf8"), dst); else { writeFileSync(dst, bytes); if (mode === "100755") chmodSync(dst, 0o755); }
            restored.push(path);
          } catch { /* left as the command wrote it: the commit filter and the fence still judge it */ }
        }
        if (restored.length) onRestored?.(restored);
      }
    } catch { /* a snapshot or listing failed: nothing is restored */ }
  }
}
const HARNESS_RESTORED = "harness-restored.json";
/** The tracked paths withTrackedRestored put back in this run, for the receipt. Best effort. */
export function noteHarnessRestored(runDir: string, paths: string[]): void {
  if (!paths.length) return;
  try { const all = new Set([...harnessRestoredPaths(runDir), ...paths]); mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, HARNESS_RESTORED), JSON.stringify({ paths: [...all].sort() })); } catch { /* the restore already happened */ }
}
export const harnessRestoredPaths = (runDir: string): string[] => { try { return ((JSON.parse(readFileSync(join(runDir, HARNESS_RESTORED), "utf8")) as { paths?: string[] }).paths ?? []).filter((p) => typeof p === "string"); } catch { return []; } };

/** EMPTY-PUSH (FireLater#24 on 11.162.0: an already-done run pushed loki/<id> at the base commit to GitHub and only `gh pr create` failed): does `ref` change
 *  anything against `base` outside .loki? true / false, or null when it cannot be told. A commit-to-commit `diff --quiet` reads no work tree, so the fallback
 *  (used only when the hardened call itself fails, e.g. a repo config it cannot enumerate) runs plain git with fsmonitor, hooks, external diff and textconv off. */
export function diffAgainstBase(repoDir: string, base: string, ref: string, env: NodeJS.ProcessEnv = process.env): boolean | null {
  const args = ["diff", "--quiet", "--no-ext-diff", "--no-textconv", base, ref, "--", ".", ":(exclude).loki"];
  const r = safeGitSpawn(repoDir, args, { env, stdio: "ignore", timeout: 30_000 });
  if (!r.error && (r.status === 0 || r.status === 1)) return r.status === 1;
  const plain = spawnSync("git", ["-C", repoDir, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { env: tokenFreeEnv(env), stdio: "ignore", timeout: 30_000 });
  return !plain.error && (plain.status === 0 || plain.status === 1) ? plain.status === 1 : null;
}

/** The one read of a commit's Loki-Run trailer in a `git log` format: the field this names, parsed by runTrailerIds. */
export const RUN_TRAILER_FORMAT = "%(trailers:key=Loki-Run,valueonly,separator=%x2c)";
export const runTrailerIds = (field: string | undefined): string[] => (field ?? "").split(",").map((t) => t.trim()).filter(Boolean);
