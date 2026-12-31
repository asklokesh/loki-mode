// LOKI_HOST_GUARD for Agent SDK sessions: the in-process PreToolUse Bash callback.
//
// autonomy/hooks/validate-bash.sh holds the deny rules (host Docker/process/service/port control, nested
// shells, recursive deletes of a temp root, the dangerous-pattern list, the simple-web contract) and stays the
// CLI route's command hook. Spawning it costs about 0.33 s per Bash call (bash plus four python3 and one node
// start), measured against 0.006 s for bare bash, and nearly every engine command triggers none of its rules.
// So this callback answers in-process when no rule can apply, and runs the script only when one might:
// scriptRuleMayApply is a superset of every deny path in the script (each check is broader than the rule it
// stands for), so a command the script would deny always reaches the script, and its verdict is returned as is.
// The checks that need no script (input shape, workspace cwd, the audit line, the allow or no-decision verdict)
// are ported exactly. tests/min/host-guard.sh compares both on a corpus and plants a defect per rule.

import { appendFileSync, chmodSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { absoluteEntries, REPO_ROOT } from "../util/paths.ts";
import { envWithPwd, killWithChildren } from "./worker_proc.ts";
import { permissionPolicyMode } from "../providers/claude_flags.ts";
import { allowFor, appendDenial, fenceDenied, fenceEnabled, harnessOutputs } from "../util/config_fence.ts";
import { credentialStorePaths, ownedTempDir } from "../util/credential_env.ts";

// Host-guard hook timeout, seconds. Ported from _loki_hook_timeout in the former autonomy/run.sh (same env var, same default, same validation).
export const HOOK_TIMEOUT_DEFAULT_S = 30;
export function hookTimeoutSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["LOKI_HOOK_TIMEOUT"] ?? "";
  return /^[1-9][0-9]{0,4}$/.test(raw) ? Number(raw) : HOOK_TIMEOUT_DEFAULT_S;
}

export const HOST_GUARD_SCRIPT = resolve(REPO_ROOT, "autonomy", "hooks", "validate-bash.sh");

/** GUARD-CONFIG (#827, fleet lane 3): the file the command guard takes its settings from (validate-bash.sh --config), written once per session
 *  process before the session starts. path: the file (mode 600) in a private folder (credential_env.ts ownedTempDir: mode 700, under the run's
 *  LOKI_RUN_TMP or the OS temp folder, never in the repository, removed on exit or SIGTERM); dir: that folder, which the session is also denied;
 *  sha256: the file's digest, fixed in the hook's command line, so a rewritten file is refused; argv: the hook command (absolute bash with -p, which
 *  reads no BASH_ENV and imports no exported function, the script, --config, --sha256); denyRead: the credential stores the guard refuses. */
export interface HostGuardConfig { path: string; dir: string; sha256: string; argv: string[]; denyRead: string[] }
const guardConfigs = new Map<string, HostGuardConfig>();
/** The fixed PATH the guard runs with, and the folders an interpreter is looked up in first (system folders, then Homebrew), so a repository's
 *  virtualenv or node_modules/.bin on the session PATH never supplies the guard's python3, node, git or bash. */
export const GUARD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const LOOKUP_PATH = `${GUARD_PATH}:/usr/local/bin:/opt/homebrew/bin`;
/** The real path of a file that keeps the name it was asked by. macOS ships python3, git and 76 more tools as one file with many names, and realpath gives back
 *  the name used last by any process, so the guard was now and then told to run git as its python3 and refused every command of the session. */
const realFile = (p: string): string | null => {
  try { if (!lstatSync(p).isSymbolicLink()) { const d = realpathOrNull(dirname(p)); return d && join(d, basename(p)); } } catch { return null; }
  return realpathOrNull(p);
};
/** An interpreter by real path, from LOOKUP_PATH then the session PATH; "" when it is missing or its real path is inside the workspace or the
 *  scratch (a file the session can rewrite). */
const which = (name: string, env: NodeJS.ProcessEnv, inside: readonly string[]): string => {
  for (const PATH of [LOOKUP_PATH, env["PATH"] ?? ""]) {
    const p = Bun.which(name, { PATH: absoluteEntries(PATH) }), r = p ? realFile(p) : null;
    if (r && !inside.some((d) => within(r, d))) return r;
  }
  return "";
};
/** The guard config for a session in cwd (one per cwd and scratch in this process), or null when it cannot be written (the caller then refuses
 *  to start a guarded session, as it does for a missing hook script). Values with a line break are left out, never written. */
export function hostGuardConfig(cwd: string, scratch: string | undefined, env: NodeJS.ProcessEnv = process.env): HostGuardConfig | null {
  const key = `${cwd}\0${scratch ?? ""}`, have = guardConfigs.get(key);
  if (have) return have;
  const dir = ownedTempDir("loki-guard-", env);
  if (dir === null) return null;
  try {
    chmodSync(dir, 0o700);
    const inside = [realpathOrNull(cwd) ?? resolve(cwd), ...(scratch ? [realpathOrNull(scratch) ?? resolve(scratch)] : [])];
    const bash = which("bash", env, inside) || "/bin/bash", denyRead = [...new Set([...credentialStorePaths(env, cwd), dir, realpathOrNull(dir) ?? dir])];
    const kv: Array<[string, string]> = [["version", "1"], ["host_guard", "1"], ["target_dir", cwd], ["scratch", scratch ?? ""], ["run_tmp", env["LOKI_RUN_TMP"] ?? ""],
      ["permission_policy", permissionPolicyMode(env, () => {})], ["stage", env["LOKI_E10_STAGE"] ?? ""], ["home", env["HOME"] || homedir()], ["tmpdir", env["TMPDIR"] ?? ""],
      ["supervised_build", env["LOKI_SUPERVISED_BUILD"] ?? ""], ["build_profile", env["LOKI_BUILD_PROFILE"] ?? ""], ["path", GUARD_PATH],
      ["python3", which("python3", env, inside)], ["node", which("node", env, inside)], ["git", which("git", env, inside)], ...denyRead.map((p): [string, string] => ["deny_read", p])];
    const path = join(dir, "guard.conf"), body = kv.filter(([, v]) => !/[\r\n]/.test(v)).map(([k, v]) => `${k}=${v}\n`).join("");
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    const sha256 = createHash("sha256").update(body.replace(/\n+$/, "")).digest("hex"); // the script hashes the bytes bash read, which drops trailing newlines
    const c = { path, dir, sha256, argv: [bash, "-p", HOST_GUARD_SCRIPT, "--config", path, "--sha256", sha256], denyRead };
    guardConfigs.set(key, c);
    return c;
  } catch { return null; }
}
/** A superset of validate-bash.sh's credential rule: the command (as typed, or with quotes and backslashes dropped) contains a denied path, or the part
 *  of it below the home folder (the script also reads ~/, $HOME/ and ${HOME}/ spellings), so the script is asked whenever it could refuse. */
export function mentionsCredential(command: string, denyRead: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const home = env["HOME"] || homedir(), texts = [command, command.replace(/["'\\]/g, "")];
  return denyRead.some((p) => { const rel = relative(home, p), tail = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : p; return texts.some((t) => t.includes(p) || t.includes(tail)); });
}

type Decision = { hookSpecificOutput?: { hookEventName: "PreToolUse"; permissionDecision: "allow" | "deny"; permissionDecisionReason?: string } };

export function hostGuardDecision(reason: string): Decision {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}
const ALLOW: Decision = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };

// Python's str.isspace() set: the script rejects a command that is blank by `command.strip()`.
const PY_SPACE = "[ \\t\\n\\r\\x0b\\x0c\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PY_BLANK = new RegExp(`^${PY_SPACE}*$`);
// Bash joins backslash-newline continuations (an odd run of backslashes before the newline); the script does too.
const CONTINUATION = /(?<!\\)((?:\\\\)*)\\\r?\n/g;

/** False when Python's posix shlex would raise on this text (unclosed quote, or an escape at the end). */
export function shlexBalanced(text: string): boolean {
  let state = 0; // 0 outside quotes, 1 single, 2 double
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === 1) { if (c === "'") state = 0; continue; }
    if (c === "\\") { if (i + 1 >= text.length) return false; i++; continue; }
    if (state === 2) { if (c === '"') state = 0; continue; }
    if (c === "'") state = 1; else if (c === '"') state = 2;
  }
  return state === 0;
}

// A command word, after quotes and backslashes are dropped: preceded by a separator or a path slash (the script
// compares basenames), followed by optional trailing slashes and a separator. Backtick counts as a separator.
const B = "(?:^|[\\s;&|()`/{,])";
const E = "/*(?=$|[\\s;&|()`<>,}])";
const word = (names: string) => new RegExp(`${B}(?:${names})${E}`);
const RM_WORD = word("rm");
const HOST_NAMES = ["docker", "docker-compose", "kill", "killall", "pkill", "sudo", "doas", "launchctl", "service", "systemctl", "security", "secret-tool", "brew", "nc", "ncat", "netcat", "socat"];
const HOST_WORD = word(HOST_NAMES.join("|"));
const SHELL_WORD = word("ash|bash|dash|fish|ksh|mksh|sh|zsh");
const SOURCE_FED = /(?:^|[\s;&|()])(?:source|\.)\s{1,20}<\(/;
const DASH_C_ARG = /(?:^|[\s;&|()`])-[^\s;&|()`]*c/;
const ENV_WORD = word("env");
const GIT_WORD = /(?:^|[\s;&|()`/])git(?=$|[\s;&|()`])/; // no trailing-slash run: "git" is never a directory here, and word()'s `/*` would let "git/x" through unchanged anyway
const EVAL_WORD = word("eval|alias");
// A command the script reads through its wrappers (validate-bash.sh first_command): a name built at run time ($D, `...`, d*cker) before or
// among the words of a wrapper, a script piped or fed by a here-string into a shell. Linear: split on separators, then on blanks.
const WRAPPER_WORDS = new Set(["arch", "builtin", "busybox", "caffeinate", "chroot", "chrt", "command", "coproc", "dbus-run-session", "env", "exec", "fakeroot", "find", "flock", "function", "gnice", "gnohup", "gosu", "gstdbuf", "gtimeout", "ionice", "ltrace",
  "nice", "nohup", "nsenter", "numactl", "parallel", "pkexec", "prlimit", "runuser", "script", "setarch", "setsid", "stdbuf", "strace", "su", "su-exec", "systemd-run", "taskset", "time", "timeout", "toybox", "unbuffer", "unshare", "watch", "xargs", "xcrun"]);
const KEYWORD_WORDS = new Set(["{", "!", "then", "do", "else", "elif", "if", "while", "until"]);
const ASSIGN_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const REDIRECT_WORD = /^(?:[0-9]*|\{\w+\})(?:<>|>>?|<<?<?|&>>?|>&|<&|>\|)(.*)$/;
/** True when a glob word could name a host program: its letters occur in that order in one of the names. */
function globsHost(base: string): boolean {
  if (base.length > 200) return /[*?[]/.test(base); // the pattern below is quadratic on a long run of "["
  const fixed = base.replace(/\[[^\]]*\]|[*?]/g, "");
  if (fixed === base || fixed.length < 2) return false;
  return HOST_NAMES.some((n) => { let at = 0; for (const c of fixed) { at = n.indexOf(c, at) + 1; if (at === 0) return false; } return true; });
}
export function dynamicCommand(text: string): boolean {
  for (const seg of text.split(/[;&|()\n]/)) {
    let wrapped = false;
    const ws = seg.split(/\s+/);
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i]!;
      if (w === "" || KEYWORD_WORDS.has(w) || ASSIGN_WORD.test(w)) continue;
      const redirect = REDIRECT_WORD.exec(w);
      if (redirect) { if (!redirect[1]) i++; continue; }
      const base = w.slice(w.lastIndexOf("/") + 1); // $S/bin/tool names tool, whatever $S is; "}" is the end of ${D/x/y}
      if (/[$`]/.test(base) || (w.includes("${") && base.includes("}")) || globsHost(base)) return true;
      if (WRAPPER_WORDS.has(base)) wrapped = true;
      else if (!wrapped) break;
    }
  }
  return false;
}
/** True when a shell word follows a pipe (it may read its script from the pipe) or a here-string feeds one. */
export function shellFed(text: string): boolean {
  if (SHELL_WORD.test(text) && text.includes("<<<")) return true;
  for (const seg of text.split(/[;&()\n]/)) {
    const pieces = seg.split("|");
    for (let i = 1; i < pieces.length; i++) if (SHELL_WORD.test(pieces[i]!)) return true;
  }
  return false;
}
const ENV_SPLIT_ARG = /(?:^|[\s;&|()`])(?:-[A-Za-z0]{0,20}S|--split-string)/;
// Raw-text rules: the explicit port claims and the BLOCKED_PATTERNS list, each widened (`.` spans lines, a
// value check dropped, `$\(base64` read literally) so it matches whenever the script's pattern does. Every shape
// "A .* B .* C" is an indexOf chain, never a regex: `[\s\S]*` twice is cubic on a long heredoc of repeated A,
// and this callback runs synchronously in the engine (a 12 KB `curl|` heredoc held it for 9.7 s).

/** True when the steps occur in order, each starting at or after the end of the previous one (any alternative per step).
 *  The earliest-ending alternative at each step leaves the most text for the rest, so one pass decides it. */
export function inOrder(text: string, ...steps: string[][]): boolean {
  let pos = 0;
  for (const alts of steps) {
    let end = -1;
    for (const a of alts) {
      const i = text.indexOf(a, pos);
      if (i >= 0 && (end < 0 || i + a.length < end)) end = i + a.length;
    }
    if (end < 0) return false;
    pos = end;
  }
  return true;
}
const LOKI_STATE = [".loki/council/", ".loki/config.yaml", ".loki/logs/bash-audit", ".loki/session.lock"];
const FORK_HEAD = /:\(\) *\{/;
const RAW_RULES: Array<[string, (c: string) => boolean]> = [
  ["port", (c) => /PORT[\s\x1c-\x1f\x85]*=|--port|--publish|http\.server/.test(c)],
  ["pattern", (c) => /rm -rf (?:\/|~|\$HOME|\.loki|\.\/\.loki)/.test(c)],
  ["pattern", (c) => /> \/dev\/sd|mkfs[. ]|dd if=\/dev\/zero|chmod -R 777 \//.test(c)],
  ["pattern", (c) => inOrder(c, ["eval"], ["base64"]) || inOrder(c, ["base64"], ["|"], ["sh"]) || c.includes("$(base64") || inOrder(c, ["eval"], ["$("])],
  ["pattern", (c) => inOrder(c, ["curl", "wget"], ["|"], ["sh"])],
  ["pattern", (c) => inOrder(c, ["rm "], LOKI_STATE) || c.includes("> .loki/council/") || c.includes("> .loki/config.yaml")],
  ["pattern", (c) => c.includes(".loki/polic") || inOrder(c, ["loki"], ["policy"], ["approve"]) || inOrder(c, ["check.js"], ["--approve"])], // policy self-protection (validate-bash.sh _policy_guard): a superset of its path and approve patterns; an ordinary "approve" stays in-process
  ["pattern", (c) => inOrder(c, ["loki", "internal"], ["deploy", "ship", "policy"], ["to", "yes", "approve", "accept", "secrets", "database", "rollback", "reconcile-data", "recovery", "incident", "down", "allow", "none"])], // the same guard's _PERSON_ONLY pattern, widened
  ["pattern", (c) => c.includes("parts-off.json") || (inOrder(c, ["doctor"], ["--off", "--on"]) && inOrder(c, ["loki", "internal"]))], // its doctor alternative and its parts-off.json path
  ["pattern", (c) => inOrder(c, ["app-proof"], ["accept"]) && inOrder(c, ["loki", "internal"])], // _PERSON_ONLY's app-proof accept alternative (the script only looks at a segment that also names loki or internal)
  ["pattern", (c) => { const m = FORK_HEAD.exec(c); return m !== null && inOrder(c.slice(m.index + m[0].length), ["|"], ["&"]); }],
];
/** The first raw-text rule the command matches ("port" or "pattern"), or null. */
export function rawRule(command: string): string | null {
  for (const [name, hit] of RAW_RULES) if (hit(command)) return name;
  return null;
}

/**
 * The name of the first script rule this command could trigger, or null when none can (the script would allow it).
 * Every check over-approximates its rule, so null is safe to act on and a name only means "ask the script".
 */
export function scriptRuleMayApply(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env["LOKI_SUPERVISED_BUILD"] === "1" && env["LOKI_BUILD_PROFILE"] === "simple-web") return "simple-web";
  if (command.includes("\0")) return "nul"; // bash drops NUL bytes from the script's copy, which can join two words into one
  if (!shlexBalanced(command.replace(/\n/g, " ; "))) return "unparsed";
  const raw = rawRule(command);
  if (raw) return raw;
  // The script reads words with quotes removed (shlex) and with fd duplications (2>&1) cut (the rm check); test both forms.
  for (const text of [command, command.replace(/(?<![0-9])[0-9]*>&[0-9]+/g, "")]) { // the lookbehind enters a digit run once: same matches, linear
    const s = text.replace(/["'\\]/g, "");
    if (RM_WORD.test(s)) return "rm";
    if (HOST_WORD.test(s)) return "host";
    if (SHELL_WORD.test(s) && DASH_C_ARG.test(s)) return "nested-shell";
    if (EVAL_WORD.test(s)) return "eval";
    if (shellFed(s) || SOURCE_FED.test(s)) return "shell-fed";
    if (dynamicCommand(s)) return "dynamic-name";
    if (ENV_WORD.test(s) && ENV_SPLIT_ARG.test(s)) return "env-split";
    if (env["LOKI_E10_STAGE"] && s.includes("stash") && GIT_WORD.test(s)) return "git-stash"; // STASH-GUARD: an engine session never runs `git stash` (the script's git_stash rule decides; a command that only names it is allowed)
  }
  return null;
}

function realpathOrNull(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

const within = (p: string, base: string): boolean => p === base || p.startsWith(base + sep);

/** The session's own scratch directory ($LOKI_SCRATCH), by realpath, or null when it must be ignored: it must be absolute,
 *  an existing directory, not `/`, not the home directory and not the workspace or an ancestor of it (a scratch that held the
 *  workspace would open every directory above it). The script applies the same rules (cwd block of validate-bash.sh). */
export function validScratch(scratch: string | undefined, root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!scratch || !isAbsolute(scratch)) return null;
  const real = realpathOrNull(scratch);
  if (real === null) return null;
  try { if (!statSync(real).isDirectory()) return null; } catch { return null; }
  const home = realpathOrNull(env["HOME"] || homedir());
  if (real === sep || real === home || within(root, real)) return null;
  return real;
}

// RECOVERY: a call whose cwd is outside the workspace and the scratch may still begin with `cd <absolute path>` into one of them
// (one unquoted or quoted word with no expansion, then `&&`, `;`, a newline or the end). The rest of the command goes through every other rule.
const RECOVERY_CD = /^[ \t\n]*cd[ \t]+(?:--[ \t]+)?(?:"([^"$`\\\n]+)"|'([^'\n]+)'|([^\s;&|()<>$`\\'"*?[\]~{}]+))[ \t]*(?:&&|;|\n|$)/;
export function recoveryCd(command: string, roots: string[]): boolean {
  const m = RECOVERY_CD.exec(command);
  const target = m ? (m[1] ?? m[2] ?? m[3]) : undefined;
  if (!target || !isAbsolute(target)) return false;
  const real = realpathOrNull(target);
  if (real === null) return false;
  try { if (!statSync(real).isDirectory()) return false; } catch { return false; }
  return roots.some((r) => within(real, r));
}

export const cwdRefusal = (root: string): Decision =>
  hostGuardDecision(`LOKI_HOST_GUARD: Bash command cwd is outside the assigned workspace. Run \`cd ${root}\` first.`);

// Python json.dumps (ensure_ascii) of the command as `echo` prints it, the script's audit-line encoding.
function pyJson(s: string): string {
  return JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
function appendAudit(cwd: string, command: string): void {
  try {
    const dir = join(cwd, ".loki", "logs");
    mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    appendFileSync(join(dir, "bash-audit.jsonl"), `{"timestamp":"${ts}","command":${pyJson(`${command.replace(/\n+$/, "")}\n`)}}\n`);
  } catch { /* the script ignores a failed audit write too */ }
}

/** Runs validate-bash.sh on one hook input; fails closed on a timeout, a crash or a verdict it cannot read. */
export async function runHostGuardScript(input: unknown, cwd: string, compiled: boolean, scratch?: string, config?: HostGuardConfig): Promise<Decision | Record<string, never>> {
  try {
    const senv: NodeJS.ProcessEnv = { ...process.env, LOKI_HOST_GUARD: "1", LOKI_TARGET_DIR: cwd };
    if (scratch) senv["LOKI_SCRATCH"] = scratch; else delete senv["LOKI_SCRATCH"]; // the script sees the scratch this session was given, never a stray value
    const proc = Bun.spawn({
      cmd: config ? config.argv : ["bash", HOST_GUARD_SCRIPT], // GUARD-CONFIG: with a config, the script reads only it
      cwd,
      env: envWithPwd(senv, cwd),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killWithChildren(proc); }, hookTimeoutSeconds() * 1000);
    proc.stdin.write(JSON.stringify(input));
    proc.stdin.end();
    let stdout: string;
    let exitCode: number;
    try {
      [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) return hostGuardDecision("LOKI_HOST_GUARD: hook timed out, so the Bash command was denied.");
    // Compiled permission policy: an allowed command gets no decision (the script exits 0 silently), so the compiled allow/deny list decides.
    if (compiled && exitCode === 0 && stdout.trim() === "") return {};
    const parsed = JSON.parse(stdout) as Decision;
    const decision = parsed.hookSpecificOutput?.permissionDecision;
    if (exitCode === 0 && decision === "allow") return parsed;
    if (exitCode !== 0 && decision === "deny") return parsed;
    return hostGuardDecision("LOKI_HOST_GUARD: invalid hook verdict was denied.");
  } catch {
    return hostGuardDecision("LOKI_HOST_GUARD: hook execution failed, so the Bash command was denied.");
  }
}

/** #265: how many child sessions one session may start, as the person set it (LOKI_MAX_CHILD_SESSIONS); null when unset: no cap. A value that is not a whole
 *  number is an error, never read as no cap. */
export function childSessionCap(env: Readonly<Record<string, string | undefined>> = process.env): number | null {
  const v = (env["LOKI_MAX_CHILD_SESSIONS"] ?? "").trim();
  if (v === "") return null;
  if (!/^\d{1,6}$/.test(v)) throw new Error(`LOKI_MAX_CHILD_SESSIONS must be a whole number of child sessions, got ${JSON.stringify(v)}`);
  return Number(v);
}
/** The tools a Claude Code session starts a child session with. */
export const CHILD_TOOLS = "Task|Agent";
/** The refusal names the cap, so the session does the rest itself. Byte-identical in autonomy/hooks/child-cap.sh and autonomy/lib/bounded/opencode-child-cap.js. */
export const childCapRefusal = (cap: number): string => `LOKI_MAX_CHILD_SESSIONS: this session may start ${cap} child session(s), and it has. Do the rest here.`;
export function createChildCapHook(cap: number): (input: unknown) => Promise<Decision | Record<string, never>> {
  let started = 0;
  return async () => {
    started++;
    return started > cap ? hostGuardDecision(childCapRefusal(cap)) : {};
  };
}

/**
 * The PreToolUse callback for one session in `cwd` (the assigned workspace). Same verdicts as the script, which
 * runs only for a command scriptRuleMayApply names; `onScript` (tests, telemetry) learns each time it does.
 */
export function createHostGuardHook(cwd: string, env: NodeJS.ProcessEnv = process.env, onScript?: (rule: string) => void, scratch?: string, config?: HostGuardConfig): (input: unknown) => Promise<Decision | Record<string, never>> {
  const compiled = permissionPolicyMode(env, () => {}) === "compiled";
  const root = realpathOrNull(cwd);
  return async (input: unknown) => {
    const data = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : null;
    const toolInput = data?.["tool_input"];
    const raw = toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput) ? (toolInput as Record<string, unknown>)["command"] : undefined;
    if (typeof raw !== "string" || PY_BLANK.test(raw)) return hostGuardDecision("LOKI_HOST_GUARD: malformed or missing Bash command input was denied.");
    const command = raw.replace(CONTINUATION, "$1");
    const inputCwd = typeof data?.["cwd"] === "string" ? (data["cwd"] as string) : "";
    if (!inputCwd) return cwdRefusal(root ?? cwd);
    const real = isAbsolute(inputCwd) ? realpathOrNull(inputCwd) : null;
    const scratchReal = root === null ? null : validScratch(scratch, root, env);
    const rule = root === null || real === null ? "cwd" : scriptRuleMayApply(command, env) ?? (config && mentionsCredential(command, config.denyRead, env) ? "credential" : null);
    if (rule !== null) { onScript?.(rule); return runHostGuardScript(input, cwd, compiled, scratchReal ?? undefined, config); }
    const roots = scratchReal === null ? [root!] : [root!, scratchReal];
    if (!roots.some((r) => within(real!, r)) && !recoveryCd(command, roots)) return cwdRefusal(root!);
    appendAudit(cwd, command); // RELEASE D4: the audit log lives in the workspace root's .loki, never under the cwd of one call (a <crates>/.loki/logs broke cargo's member glob)
    return compiled ? {} : ALLOW;
  };
}

/**
 * E1: the PreToolUse callback for Edit, Write and MultiEdit in an engine10 session. Always denies .loki/ (run state); in an implement or fix session also denies a write to test, build, lint or type config
 * or a lockfile the task does not name (LOKI_E10_FENCE_TASK) or a spec conflict allowlisted (LOKI_E10_FENCE_ALLOW). New test files and product
 * files are never fenced. Bash and any other writer are covered by the restore after the session (engine10/session.ts), not by reading commands.
 */
export function createConfigFenceHook(cwd: string, env: NodeJS.ProcessEnv = process.env): (input: unknown) => Promise<Decision | Record<string, never>> {
  let allowed: string[] = [];
  try { const a = JSON.parse(env["LOKI_E10_FENCE_ALLOW"] ?? "[]") as unknown; if (Array.isArray(a)) allowed = a.filter((x): x is string => typeof x === "string"); } catch { /* none */ }
  const wrote = new Set<string>(); // new test-dir config files this session wrote: editable again in the same session
  const allow = allowFor(env["LOKI_E10_FENCE_TASK"] ?? "", allowed), outputs = harnessOutputs(cwd, env); // HARNESS-OUTPUTS: the exact .loki/ files this stage's brief names
  return async (input: unknown) => {
    const d = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const ti = d["tool_input"] !== null && typeof d["tool_input"] === "object" ? (d["tool_input"] as Record<string, unknown>) : {};
    if (!env["LOKI_E10_STAGE"]) return {};
    const hit = fenceDenied(String(d["tool_name"] ?? ""), ti["file_path"], cwd, fenceEnabled(env["LOKI_E10_STAGE"], env) ? (rel) => allow(rel) || wrote.has(rel) : () => true, true, (rel) => wrote.add(rel), outputs); // .loki/ (the harness's run state) is denied in every engine10 stage except the files its brief names; the config fence only when it is on
    if (!hit) return {};
    if (env["LOKI_E10_FENCE_DENYLOG"] && !/^\.loki(\/|$)/.test(hit.rel)) appendDenial(env["LOKI_E10_FENCE_DENYLOG"], hit.rel, env["LOKI_ITERATION"] ?? ""); // the receipt must show a skipped config edit; the runner merges this private log
    return hostGuardDecision(hit.reason);
  };
}
