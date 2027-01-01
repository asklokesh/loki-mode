// The harness's own re-run of the implement session's proof script. The session's reply is written by the author of the code, so a command and result
// in it are a claim. This module turns the claim into a fact Loki holds: the session leaves one script that builds everything from empty and exercises
// each requested item; after the session and every fix round, Loki runs that script itself in a new run-owned scratch directory and records the real
// exit code and output. The acceptance line check reads that output, not the reply. (New file: no module owned a harness-run proof; stages/prove.ts is
// the separate prover session, off by default.)
import { HOSTILE_HELPER_SH, HOSTILE_ROWS } from "../features/hostile_input.ts";
import { defaultBudgetsOn, hangWatchS } from "./types.ts";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os"; import { loadProfile, MANIFESTS } from "../runner/repo_profile.ts"; import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, lstatSync, readSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { blindRoot, inStore, withheldAt, withheldDir, withheldFile, withheldPath } from "../util/withheld.ts";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { cleanupSessionScratch, createSessionScratch, hangReason, scratchSessionEnv, TASK_MEMORY_SUBDIR, withScratchMarker } from "../runner/worker_proc.ts";
import { run } from "../util/shell.ts";
import { indexedTree, noteHarnessRestored, resultTree, safeGit, withTrackedRestored } from "../util/safe_git.ts";
import { CONNECTION_ENV, maskKeptScript } from "./session.ts";
import { acceptanceLines, FRESH_INSTALL_ASK, issueAcceptanceCapOn, issueAcceptanceOf, type NamesRead, optionalAsk, type ProductRead, readPromise } from "../util/intent_card.ts";
import { cardPathEnv, neededOrUnread } from "../util/stack_tools.ts";
import { maskCaptured, maskForModel, maskOutbound, redactSecrets } from "../util/redact.ts";
import { issueRunBrief } from "./types.ts";
import { GAUGE_MIN_RUNS, type Gauge, gaugeLine, gaugeRuns, type GaugeSide, judged, type NumberAsk, numberAsks, sideOf, VALUE_STEP } from "../util/gauge.ts";
import { extractClauses, specSnapshot } from "../util/spec_file.ts";
import { declaredPackages, isDependencyManifest, LOCKFILE_NAMES, LOCKFILE_RE, repositoryPackages } from "../util/lock_ecosystems.ts";
import { changedFiles, endedAs, endedText, saysFailure, changedSymbols, codeText, sameCode, declaredNames, checkKey as checkRecordKey, type CheckRecord, invocation, classifyCheck, ran as executedCount, CHECK_RECORDS_FILE, CODE_FILE_EXT, DOC_FILE, holdsCode, firstError, NO_TESTS_REASON, plainTestEnv, readChecks, saveCheck, skipped, stripAnsi } from "../util/check_result.ts";
import { errorsById, failedCount } from "./failures.ts"; import { failedOnAssertion } from "../util/proof_facts.ts";
import { holdItemId, NO_INDEPENDENT_PROOF_NOTE, NO_OWN_PROOF_NOTE } from "./hold_labels.ts"; import { type Candidate, type ProofObligation, whyNot } from "../util/label_gate.ts"; import { symbolSpans } from "../util/context_pack.ts"; import { answersStated, unaccountedInputs, type Branch, type ChangedSource, lookAlikes, markBranches, neighboursOf, type Near, type NearKind, type Neighbour, type StatedCall } from "../util/base_stubs.ts";  import type { ServedRun } from "../util/mutation_proof.ts";
import type { ItemSettledData, RunContext, StageName } from "./types.ts";
import { isTestFile, isTestSidePath, TEST_SIDE_DIR_RE } from "../util/test_file_text.ts";
import { escapeRegex } from "../util/regex_escape.ts";

/** RW-02 TITLE STAND-IN (LOKI_E10_TITLE_ACCEPTANCE, default on; 0/off/false/no opts out): the lines of a run on the proof road whose task has no acceptance
 *  list of its own. The plan's intent-card "Acceptance:" lines when a plan session ran for its own reasons (a large or hard task, consent); otherwise the
 *  task's title line (the first line of the task text on intake's record, whole, up to 500 characters) is the one item. No plan session is added to get lines: a plan makes the implement stage leave the coverage
 *  fold and the patch path (they run only with no plan), and costs a session. Without a stand-in a prose issue had no line,
 *  and passing checks of Loki's own run counted for nothing (playwright 44124 given as an issue file: 2 passing checks, proof.rerun statuses []). The title
 *  is on intake's record before the implement session starts, so the session cannot change it. */
export const titleAcceptanceOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_TITLE_ACCEPTANCE"] ?? "").trim());
/** RELEASE B2: the run's promise list (written before implement by the plan stage, util/intent_card.ts readPromise) is the first stand-in for a run
 *  with no list of its own, so the proof loop, the line check, the reviewer and seal all read the one list the Hub shows. A line written as not
 *  checkable keeps that mark, so it reads not checked and holds the run as an unproved line does. */
export const NOT_CHECKABLE_MARK = " (not checkable as written)";
export function promiseLines(env: NodeJS.ProcessEnv = process.env): string[] {
  const d = (env["LOKI_E10_RUN_DIR"] ?? "").trim(); if (!d) return [];
  return (readPromise(d)?.lines ?? []).map((l) => (l.check === "none" ? `${l.line}${NOT_CHECKABLE_MARK}` : l.line));
}
export function fallbackLines(plan: unknown, intake: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env): { lines: string[]; source: "promise" | "plan" | "title" } {
  const promised = promiseLines(env); if (promised.length) return { lines: promised, source: "promise" };
  const fromPlan = acceptanceLines(plan as never); if (fromPlan.length || !titleAcceptanceOn(env)) return { lines: fromPlan, source: "plan" };
  const first = String(intake?.["task"] ?? "").split("\n").find((l) => l.trim() !== ""), raw = first ?? (typeof intake?.["title"] === "string" ? intake["title"] : ""); // the task's own first line, whole: intake's `title` is that line cut at 72 characters for display
  const t = raw.replace(/^\s*#+\s*/, "").replace(/[\x00-\x1f\x7f`]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
  return t ? { lines: [t], source: "title" } : { lines: [], source: "plan" };
}
/** The lines the label is checked against: the issue's own checklist, else (an issue in prose) the plan's acceptance lines; plus the fresh-install line when
 *  the repository needs a database or another service. Empty when the check is off or nothing gives a line. */
export function labelAsks(provider: string, intake: Record<string, unknown> | undefined, plan: unknown, repoDir: string, env: NodeJS.ProcessEnv = process.env): { asks: string[]; source: "issue" | "promise" | "plan" | "title"; needs: string[] } {
  if (!issueAcceptanceCapOn(env)) return { asks: [], source: "issue", needs: [] };
  const listed = issueAcceptanceOf(intake), own = listed.length ? listed : issueRunBrief(provider, intake?.["source"], env) ? fallbackLines(plan, intake, env).lines : [];
  let needs: string[] = []; if (own.length) needs = neededOrUnread(repoDir);
  return { asks: own.length && needs.length ? [...own, FRESH_INSTALL_ASK] : own, source: listed.length ? "issue" : own.length ? fallbackLines(plan, intake, env).source : "plan", needs };
}
/** The numbered items a session that did not write the change is given: the lines the label is checked against. A request that states none is given whole as item 1,
 *  so nothing it asks for is lost behind its first line; the numbers stay those of labelAsks. A run whose label has no list gets the plan's or the promise's lines. */
export function proverAsks(provider: string, intake: Record<string, unknown> | undefined, plan: unknown, repoDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const la = labelAsks(provider, intake, plan, repoDir, env); if (la.asks.length && la.source !== "title") return la.asks;
  const f = fallbackLines(plan, intake, env); if (!la.asks.length && f.source !== "title" && f.lines.length) return f.lines;
  const whole = String(intake?.["task"] ?? "").replace(/^\s*#+\s*/, "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return [...(whole ? [whole] : f.lines), ...(la.asks.includes(FRESH_INSTALL_ASK) ? [FRESH_INSTALL_ASK] : [])];
}
/** A tree object of the working tree as it stands (tracked changes and new files, ignores respected), built in a throwaway index so the real index is
 *  never touched. Lets the acceptance check read the uncommitted change with `git diff <base> <tree>`. Null when git cannot build it. */
export async function worktreeTree(repoDir: string): Promise<string | null> {
  return indexedTree(repoDir);
}
/** NEW FILE NOTHING USES: source files the change added that no other file in the tree names. A component no page mounts, or a module nothing imports, passes
 *  its own tests and its API passes its checks, yet no user can reach it (two Haiku runs sealed "Build faceted search UI" green with a SearchBar.tsx that
 *  no page imports). Deterministic and cheap: one `git grep` per added file, on the given tree (a commit, or worktreeTree's tree of the uncommitted change).
 *  Skipped, to stay quiet: tests, framework entry files (page, layout, route, index, main, app ...), migrations, scripts, config and type declaration files,
 *  and names too short to search for. A name that appears anywhere else outside tests (an import, a registry, package.json) counts as used. Never throws.
 *  Used as advice: handed back to the session during the run (it mounts the file or removes it), and disclosed on the receipt. It never caps the label. */
const UNUSED_EXT = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|py)$/, UNUSED_TEST = /(^|\/)(__tests__|tests?|spec|e2e|__mocks__|fixtures?|stories)\/|\.(test|spec|stories)\.[a-z]+$|(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
const UNUSED_ENTRY = /(^|\/)(page|layout|route|index|main|app|server|middleware|loading|error|not-found|template|default|global-error|instrumentation|conftest|setup|manage|__init__|__main__|cli|worker)\.[a-z]+$/, UNUSED_DIR = /(^|\/)(migrations?|scripts?|bin|tools|seeds?|config|\.github|docs?|pages|api|routes|commands|plugins|hooks\.server)\//;
export async function unusedNewFiles(repoDir: string, baseSha: string | undefined, tree: string | null): Promise<string[]> {
  if (!baseSha || !tree) return [];
  try {
    const a = await run(["git", "-C", repoDir, "diff", "--name-only", "--diff-filter=A", baseSha, tree, "--", ".", ":(exclude).loki"], { timeoutMs: 30000 }); if (a.exitCode !== 0) return [];
    const added = a.stdout.split("\n").filter((f) => UNUSED_EXT.test(f) && !UNUSED_TEST.test(f) && !UNUSED_ENTRY.test(f) && !UNUSED_DIR.test(f) && !/\.d\.ts$|\.config\.[a-z]+$/.test(f)).slice(0, 60), out: string[] = [];
    for (const f of added) {
      const stem = f.slice(f.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""); if (stem.length < 4) continue;
      const g = await run(["git", "-C", repoDir, "grep", "-l", "-F", "-w", "-e", stem, tree, "--", "."], { timeoutMs: 30000 }); if (g.exitCode > 1) continue; // grep itself failed: say nothing
      const users = g.stdout.split("\n").map((l) => l.slice(l.indexOf(":") + 1)).filter((u) => u && u !== f && !UNUSED_TEST.test(u));
      if (users.length === 0) out.push(f);
    }
    return out;
  } catch { return []; }
}
export const unusedNewFileNote = (f: string): string => `new file nothing uses: ${f} is not imported or named by any other file (disclosed, does not cap: on merged history this check also flags files loaded by convention, 7 in about a thousand commits of two repositories)`;
/** The brief that hands unmet lines back to the session: each line with the check's reason, and what closing it takes. */
export function unmetBrief(unmet: { line: string; reason: string }[], note = ""): string {
  return [...(note ? [note, ""] : []), `Loki checked your change against the acceptance lines, using its own run of your proof script. ${unmet.length} line${unmet.length === 1 ? " is" : "s are"} not met yet:`, "",
    ...unmet.map((u, i) => `${i + 1}. ${u.line}\n   Why not: ${u.reason || "no evidence that it was exercised"}`), "",
    "Close each one. If the product does not do it, make it do it. If it does but nothing proves it, add the proof to $LOKI_SCRATCH/loki-proof.sh: send the exact request the real caller sends (for a page, every path its client code calls, with the same method and parameters) and print a PROVED or FAILED line with the real response. Run the script yourself with a new empty directory until it exits 0, leave it in place, and end with the same finish line. Do not weaken a check to make it pass.",
  ].join("\n");
}
export { optionalAsk };

export const PROOF_SCRIPT = "loki-proof.sh", SETUP_FILE = "loki-setup.sh", SETUP_FIX_FILE = "loki-setup-fix.patch"; // the last two are the names e10ext/repomemory.ts writes into the session's scratch
const HANDED = [SETUP_FILE, SETUP_FIX_FILE, HOSTILE_ROWS];
export const PROOF_HELPER = "loki-check.sh", ACCEPTANCE_FILE = "acceptance.txt";
/** Plain output of a test run: a proof step (loki_cmd) and Loki's own check (runServed) read the same words. */
const PLAIN_OUT = { FORCE_COLOR: "0", NO_COLOR: "1" } as const;
/** The check functions the proof script must use. Loki writes this file (the session never edits it) and writes it again, with a random token, into the
 *  directory of its own run: only lines these functions print with that token are counted, so the label is a tally of checks Loki executed, never a reading
 *  of free text. Each check names the acceptance line number it proves. */
export const PROOF_HELPER_SH = `# Loki proof helpers. Source this file; never edit it. Only lines printed by these functions count toward the label.
# Each result is printed, and also appended to the file Loki names in LOKI_PROOF_LOG, so a script that pipes or redirects its output loses nothing.
_lp() { printf 'LOKI-PROOF %s %s %s: %s\\n' "\${LOKI_PROOF_TOKEN:-session}" "$1" "$2" "$3"; if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf 'LOKI-PROOF %s %s %s: %s\\n' "\${LOKI_PROOF_TOKEN:-session}" "$1" "$2" "$3" >> "$LOKI_PROOF_LOG" 2>/dev/null; fi; }
# _lstep <text>: appends one line to the step log (LOKI_STEP_LOG, default $TMPDIR/loki-steps.log). A file only; never printed, never fails.
_lstep() { { printf '%s\\n' "$*" >> "\${LOKI_STEP_LOG:-\${TMPDIR:-/tmp}/loki-steps.log}"; } 2>/dev/null; return 0; }
# The step log holds "start <item> <epoch> <what>" before each loki_http and loki_cmd and "end <item> <rc> <seconds>" after it: a start with no end is the step still running.
# loki_wait_http <url> [seconds]: polls once a second (default 60) until the address answers with any HTTP status; returns 0.
#   On timeout prints "LOKI-WAIT gave up after <s> s: <url>" to stderr, then the last 20 lines of the file named in LOKI_WAIT_LOG when set, and returns 1.
loki_wait_http() {
  local url="$1" s="\${2:-60}" deadline
  case "$s" in ''|*[!0-9]*) s=60 ;; esac
  deadline=$((SECONDS + s))
  while :; do
    curl -s -o /dev/null --connect-timeout 1 --max-time 10 "$url" 2>/dev/null && return 0
    [ "$SECONDS" -ge "$deadline" ] && break
    sleep 1
  done
  echo "LOKI-WAIT gave up after $s s: $url" >&2
  if [ -n "\${LOKI_WAIT_LOG:-}" ] && [ -f "$LOKI_WAIT_LOG" ]; then tail -n 20 "$LOKI_WAIT_LOG" >&2; fi
  return 1
}
# loki_http <item number> "<what is proved>" <expected status> <curl arguments...>
#   <item number> is the number of the acceptance item in acceptance.txt (1, 2, 3 ...), never a line of this script.
#   Sends the request with curl. Passes when the status equals the expected one (and, when LOKI_BODY_MATCH is set, the body matches that grep -E pattern).
loki_http() {
  local n="$1" what="$2" want="$3"; shift 3
  what="\${what//|//}"  # ADS-REAL: no "|" in the description, so no description text can read as a status or a command
  local body code snip ok=1 t0
  body="$(mktemp "\${TMPDIR:-/tmp}/lpb.XXXXXX")" || return 1
  t0="$(date +%s)"; _lstep "start $n $t0 $(printf '%s' "$what" | tr '\\n' ' ')"
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 60 "$@" 2>/dev/null)" || code="000"
  snip="$(head -c 300 "$body" | tr '\\n' ' ')"
  [ "$code" = "$want" ] || ok=0
  if [ "$ok" = 1 ] && [ -n "\${LOKI_BODY_MATCH:-}" ]; then grep -Eq -- "$LOKI_BODY_MATCH" "$body" || ok=0; fi
  rm -f "$body"
  _lstep "end $n $((1 - ok)) $(( $(date +%s) - t0 ))"
  if [ "$ok" = 1 ]; then _lp PROVED "$n" "$what | status $code | $snip"; else _lp FAILED "$n" "$what | wanted $want\${LOKI_BODY_MATCH:+ and a body matching $LOKI_BODY_MATCH}, got $code | $snip"; return 1; fi
}
# The hang watch (ps and lsof only, macOS and Linux). A step is hung only when, over a whole stretch (LOKI_E10_HANG_WATCH_S, default 120 s; how long Loki looks, never a limit), it
# printed no byte, its tree used under 1 s of processor time, no process of the tree started, ended or ran, and nothing it waits on can be named as alive. Anything Loki cannot read is left alone.
# _ltree <pgid>: prints "<processor seconds of the tree> <1 when a process of it is running, else 0> <its pids>"; fails when the process table cannot be read or the group is gone.
_ltree() {
  ps -A -o pid=,ppid=,pgid=,state=,time= 2>/dev/null | awk -v g="$1" '
    function secs(t,   d, a, p, n, i, v) { d = 0; if (index(t, "-")) { split(t, a, "-"); d = a[1]; t = a[2] } n = split(t, p, ":"); v = 0; for (i = 1; i <= n; i++) v = v * 60 + p[i]; return v + d * 86400 }
    NF >= 5 { n++; pid[n] = $1; ppid[n] = $2; st[n] = $4; cpu[n] = secs($5); if ($3 == g) { mine[$1] = 1; c++ } }
    END {
      if (n == 0 || c == 0) exit 1
      do { grew = 0; for (i = 1; i <= n; i++) if (!(pid[i] in mine) && (ppid[i] in mine)) { mine[pid[i]] = 1; grew = 1 } } while (grew)
      t = 0; r = 0; l = ""
      for (i = 1; i <= n; i++) if (pid[i] in mine) { t += cpu[i]; if (substr(st[i], 1, 1) ~ /[RDU]/) r = 1; l = l (l == "" ? "" : ",") pid[i] }
      printf "%.2f %d %s\\n", t, r, l
    }'
}
# _llock <pids, comma separated>: "unsure ..." when a process outside the tree has a file open that the tree has open for writing: it may hold the lock the tree waits on (macOS does not show who holds one).
_llock() {
  local f files=()
  while IFS= read -r f; do files+=("$f"); done < <(lsof -nP -a -p "$1" -d 3-65535 -F atn 2>/dev/null | awk '/^f/ { acc = ""; ty = ""; next } /^a/ { acc = substr($0, 2); next } /^t/ { ty = substr($0, 2); next } /^n\\// && ty == "REG" && acc ~ /[wu]/ { print substr($0, 2) }' | sort -u | head -100)
  [ "\${#files[@]}" -gt 0 ] || return 0
  lsof -nP -F pn -- "\${files[@]}" 2>/dev/null | awk -v mine=",$1," '/^p/ { pid = substr($0, 2); next } /^n/ && index(mine, "," pid ",") == 0 { print "unsure a file that pid " pid " may hold a lock on: " substr($0, 2); exit }'
}
# _lwaits <pids, comma separated>: what the tree waits on. Prints nothing (nothing Loki could see: hung), or one line: "cover <text>" (a sleep or timeout with time left: working), "unsure <text>"
# (the network, a service or socket outside the tree, or a reading that failed: left alone) or "hung <text>" (a watcher, or a service of the tree that is idle).
_lwaits() {
  local p="$1" w
  w="$(ps -o pid=,etime=,command= -p "$p" 2>/dev/null | awk '
    function secs(t,   d, a, q, n, i, v) { d = 0; if (index(t, "-")) { split(t, a, "-"); d = a[1]; t = a[2] } n = split(t, q, ":"); v = 0; for (i = 1; i <= n; i++) v = v * 60 + q[i]; return v + d * 86400 }
    function dur(x,   m) { if (x !~ /^[0-9]+(\\.[0-9]+)?[smhd]?$/) return -1; m = 1; if (x ~ /m$/) m = 60; else if (x ~ /h$/) m = 3600; else if (x ~ /d$/) m = 86400; sub(/[smhd]$/, "", x); return x * m }
    { age = secs($2); cmd = $0; sub(/^ *[0-9]+ +[^ ]+ +/, "", cmd); n = split(cmd, w, " "); prog = w[1]; sub(/.*\\//, "", prog); want = -1
      if (cmd ~ /(^| )--watch(All)?(=[^f0 ][^ ]*)?( |$)|nodemon|fswatch|inotifywait|watchman|(tsc|tsup|esbuild|vite|vitest|jest|webpack|sass)[^|;&]* -w( |$)/) watcher = 1
      if (prog == "sleep") { want = 0; for (i = 2; i <= n; i++) { d = dur(w[i]); if (d < 0) { want = -1; break } want += d } }
      else if (prog == "timeout" || prog == "gtimeout") { i = 2; while (i <= n && substr(w[i], 1, 1) == "-") i += (w[i] ~ /^(-s|-k|--signal|--kill-after)$/) ? 2 : 1; want = (i <= n) ? dur(w[i]) : -1 }
      if (want >= 0 && age < want) { print "cover " prog " has " int(want - age) " s left"; fin = 1; exit } }
    END { if (watcher && !fin) print "hung it is a watcher and waits for file changes" }')"
  case "$w" in cover*) printf '%s\\n' "$w"; return 0 ;; esac
  if ! command -v lsof >/dev/null 2>&1; then printf 'unsure lsof is not on this machine, so what it waits on cannot be read\\n'; return 0; fi
  local net un lk
  net="$(lsof -nP -a -p "$p" -i -F nT 2>/dev/null | awk '
    /^n/ { name = substr($0, 2); next }
    /^TST=/ { st = substr($0, 5); if (name != "") { split(name, ab, "->"); lp = ab[1]; sub(/.*:/, "", lp); local[lp] = 1; if (st == "LISTEN") listen[lp] = 1; else if ((st == "ESTABLISHED" || st == "SYN_SENT") && ab[2] != "") rem[++m] = ab[2] } name = "" }
    END {
      for (i = 1; i <= m; i++) { h = rem[i]; q = rem[i]; sub(/:[^:]*$/, "", h); sub(/.*:/, "", q); if (h !~ /^(127\\.|\\[::1\\]|\\[::ffff:127\\.)/) { print "unsure the network: " h ":" q; exit } }
      for (i = 1; i <= m; i++) { q = rem[i]; sub(/.*:/, "", q); if (!(q in listen) && !(q in local)) { print "unsure a local service on port " q " that this run did not start"; exit } }
      for (i = 1; i <= m; i++) { q = rem[i]; sub(/.*:/, "", q); if (q in listen) { print "hung port " q ", which is idle"; exit } }
    }')"
  [ -n "$net" ] && { printf '%s\\n' "$net"; return 0; }
  un="$(lsof -nP -a -p "$p" -U -d 3-65535 -F n 2>/dev/null | head -1)"
  [ -n "$un" ] && { printf 'unsure a local socket whose other end may be outside it\\n'; return 0; }
  lk="$(_llock "$p")"
  [ -n "$lk" ] && { printf '%s\\n' "$lk"; return 0; }
  [ -n "$w" ] && printf '%s\\n' "$w"
  return 0
}
# _lrun <output file> <command...>: runs the command in its own process group (the group Loki started), output to the file, stdin the caller's (a here-document or a pipe still reaches it; a terminal does not). Sets _LR_RC (its exit code),
# _LR_LATE (1: LOKI_STEP_MAX_S, a limit somebody set, stopped it, code 124) and, when the watch stopped it, _LR_HUNG (seconds with no work, code 125) and _LR_WAIT (what it waited on, or empty).
# A command that works is never stopped; only the group started here is ever signalled.
_lrun() {
  local of="$1" lim="\${LOKI_STEP_MAX_S:-}" pid pg was ticks=0 max=0 stretch per ref_cpu="" ref_pids="" ref_bytes="" idle0=0 cur c_cpu c_run c_pids bytes w now tk=0 watch="\${LOKI_E10_HANG_WATCH_S:-120}" samp="\${LOKI_E10_HANG_SAMPLE_S:-10}"
  shift
  _LR_RC=0; _LR_LATE=""; _LR_HUNG=""; _LR_WAIT=""
  if [ -n "$lim" ] && awk -v l="$lim" 'BEGIN{exit !(l ~ /^[0-9]+(\\.[0-9]+)?$/ && l + 0 > 0)}'; then max="$(awk -v l="$lim" 'BEGIN{printf "%d", l * 5 + 0.999}')"; fi
  # Defaults in 200 ms ticks. Only custom settings need decimal conversion.
  stretch=600; per=50
  [ "$watch" = 120 ] || stretch="$(awk -v s="$watch" 'BEGIN{ if (s !~ /^[0-9]+(\\.[0-9]+)?$/ || s + 0 <= 0) s = 120; printf "%d", s * 5 + 0.5 }')"
  [ "$samp" = 10 ] || per="$(awk -v s="$samp" 'BEGIN{ if (s !~ /^[0-9]+(\\.[0-9]+)?$/ || s + 0 <= 0) s = 10; p = int(s * 5 + 0.5); if (p < 1) p = 1; print p }')"
  case $- in *m*) was=1 ;; *) was=0 ;; esac
  set -m  # job control gives the background command its own process group (its pid is the group id)
  if [ -t 0 ]; then "$@" </dev/null >"$of" 2>&1 & else "$@" <&0 >"$of" 2>&1 & fi
  pid=$!
  [ "$was" = 1 ] || set +m
  # Without a confirmed group leader only an explicit deadline may stop the direct child.
  pg="$(set -o pipefail; ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" || pg=""
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$max" -gt 0 ] && [ "$ticks" -ge "$max" ]; then _LR_LATE=1; break; fi
    # A short command usually exits in the first tick. Keep the same 200 ms accounting for slow steps and the same deadlines.
    if [ "$ticks" = 0 ]; then
      sleep 0.025 2>/dev/null || sleep 1
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.050 2>/dev/null || sleep 1
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.125 2>/dev/null || sleep 1
    else
      sleep 0.2 2>/dev/null || sleep 1
    fi
    ticks=$((ticks + 1))
    if [ "$pg" = "$pid" ] && [ $((ticks % per)) -eq 0 ]; then
      # A partial table can look idle. Discard it and require a fresh baseline
      # before counting another quiet stretch. Pipefail stays local to this read.
      cur="$(set -o pipefail; _ltree "$pid")" || {
        ref_pids=""; idle0=$ticks
        continue
      }
      read -r c_cpu c_run c_pids <<EOF2
$cur
EOF2
      bytes="$(cat "$of" "$of.err" 2>/dev/null | wc -c | tr -d ' ')"
      if [ "$c_run" = 1 ] || [ "$c_pids" != "$ref_pids" ] || [ "$bytes" != "$ref_bytes" ] || awk -v a="$c_cpu" -v b="\${ref_cpu:-0}" 'BEGIN{exit !(a - b >= 1)}'; then
        ref_cpu="$c_cpu"; ref_pids="$c_pids"; ref_bytes="$bytes"; idle0=$ticks  # something moved: a new quiet stretch starts here
      elif [ $((ticks - idle0)) -ge "$stretch" ]; then
        w="$(_lwaits "$c_pids")"
        case "$w" in
          cover*|unsure*) idle0=$ticks ;;  # it sleeps on purpose, or waits on something that may be alive: a new quiet stretch starts when that is over
          *) # The reading takes time, and a lock let go meanwhile leaves nothing to name: only a step still as it was sampled is stopped.
            now="$(set -o pipefail; _ltree "$pid")" && [ "\${now#* }" = "\${cur#* }" ] && [ "$(cat "$of" "$of.err" 2>/dev/null | wc -c | tr -d ' ')" = "$bytes" ] || { ref_pids=""; idle0=$ticks; continue; }
            _LR_HUNG=$(( (ticks - idle0) / 5 )); _LR_WAIT="\${w#hung }"; break ;;
        esac
      fi
    fi
  done
  if [ -n "$_LR_LATE" ] || [ -n "$_LR_HUNG" ]; then
    { # bash prints its own "Terminated" line when it notices the end of a stopped job, whichever command that is: none of it is the step's output
    if [ "$pg" = "$pid" ]; then kill -TERM -- "-$pid"; else kill -TERM "$pid"; fi
    ticks=0; while kill -0 "$pid" 2>/dev/null && [ "$ticks" -lt 10 ]; do sleep 0.2 2>/dev/null || sleep 1; ticks=$((ticks + 1)); done
    if kill -0 "$pid" 2>/dev/null; then if [ "$pg" = "$pid" ]; then kill -KILL -- "-$pid" 2>/dev/null; else kill -KILL "$pid" 2>/dev/null; fi; fi
    wait "$pid"
    } 2>/dev/null
    if [ -n "$_LR_HUNG" ]; then _LR_RC=125; else _LR_RC=124; fi
  else
    { wait "$pid"; } 2>/dev/null; _LR_RC=$?
  fi
  return 0
}
# loki_watch <command...>: for a command of your own that may wait on something that never comes. It runs the command under the same watch: its output is printed when it ends, its exit
# code is the command's, and when the command stopped working (no output, no processor time, no child at work) the watch stops it, prints one line with what it waited on, and exits 125.
loki_watch() {
  local of out
  of="$(mktemp "\${TMPDIR:-/tmp}/lpw.XXXXXX")" || { "$@"; return $?; }
  _lrun "$of" "$@"
  cat "$of" 2>/dev/null; rm -f "$of"
  # Inside a loki_cmd step the stop is told to that step, which then could not run; its 125 would otherwise read as a failed check.
  # The mark stands only while this stop is what the step ends with: a later watched command that was not stopped takes it away, and the step takes it on exit 125 only.
  if [ -z "$_LR_HUNG" ] && [ -n "\${_LR_MARK:-}" ]; then rm -f "$_LR_MARK"; fi
  if [ -n "$_LR_HUNG" ] && [ -n "\${_LR_MARK:-}" ]; then printf '%s\\n%s\\n' "$_LR_HUNG" "$_LR_WAIT" > "$_LR_MARK" 2>/dev/null; fi
  if [ -n "$_LR_HUNG" ]; then echo "loki_watch: could not run: it stopped working (no output, no processor time and no child process at work for $_LR_HUNG s); it was waiting on \${_LR_WAIT:-nothing Loki could see}" >&2; return 125; fi
  return "$_LR_RC"
}
# _lenv: a sum of the environment a program started here gets, without what Loki and bash set by themselves.
_lenv() { env | grep -v -E '^(LOKI_[A-Za-z0-9_]*|FORCE_COLOR|NO_COLOR|PWD|OLDPWD|SHLVL|_)=' | LC_ALL=C sort | cksum | tr ' ' '-'; }
# _lnames <command...>: for each word that names a file or a folder (an option also by any end of it, as in -Ilib or --file=x): its place in the command, its path, and the git hash of its bytes ("-": a link, a folder, or not read).
_lnames() {
  local a c j i=0 p h
  for a in "$@"; do
    c="$a"; j=1
    while [ -n "$c" ]; do
      if [ -e "$c" ] || [ -L "$c" ]; then
        h=""; if [ -f "$c" ] && [ ! -L "$c" ]; then h="$(git hash-object --no-filters -- "$c" 2>/dev/null)" || h=""; fi
        p="$(cd "$(dirname -- "$c")" 2>/dev/null && pwd -P)/$(basename -- "$c")"
        printf '%s\\0' "$i" "$p" "\${h:--}"
      fi
      if [ "\${a:0:1}" != - ] || [ "$j" -ge "\${#a}" ] || [ "\${#a}" -gt 200 ]; then break; fi
      c="\${a:$j}"; j=$((j + 1))
    done
    i=$((i + 1))
  done
  return 0
}
# _lstart <item number> <command...>: before a step, to LOKI_PROOF_LOG only: what its first word is to bash and where bash finds it, whether the step is handed input, the sum of its environment, and the files its words name.
_lstart() {
  [ -n "\${LOKI_PROOF_LOG:-}" ] || return 0
  local n="$1" given=none; shift
  if [ -p /dev/fd/0 ] || [ -f /dev/fd/0 ]; then given=input; fi
  printf 'LOKI-PROOF %s START %s: %s\\n' "\${LOKI_PROOF_TOKEN:-session}" "$n" "$({ printf '%s\\0' "$(type -t -- "\${1:-}")" "$(type -P -- "\${1:-}")" "$given" "$(_lenv </dev/null)"; _lnames "$@" </dev/null; } 2>/dev/null | base64 | tr -d '\\n')" >> "$LOKI_PROOF_LOG" 2>/dev/null
  return 0
}
# loki_cmd <item number> "<what is proved>" <command...>
#   Runs the command. Passes when it exits 0. Use it for a test run, a query plan, a file that must exist, anything that is not one HTTP request.
#   A command whose inputs were fixed before it ran (test 201 = 201, true, echo ok) is not counted: send the request with loki_http, or run the real command here.
#   The command runs with NO_COLOR=1 and FORCE_COLOR=0, as Loki's own checks do; a step about colour itself sets them in its own command.
#   The command runs in its own process group under the hang watch above: one that stopped working is stopped (its group only) and printed as "NOTRUN": it could not run, which is neither a pass nor a failure.
loki_cmd() {
  local n="$1" what="$2"; shift 2
  local -x ${Object.entries(PLAIN_OUT).map(([k, v]) => `${k}=${v}`).join(" ")}
  # The watch merges stdout and stderr. Keep an observation printed before a Python assertion ahead of the traceback.
  case "\${1:-}" in
    python|python3|*/python|*/python3)
      if [ -z "\${PYTHONUNBUFFERED+x}" ] && [ "$(type -t -- "$1")" = file ]; then local -x PYTHONUNBUFFERED=1; fi ;;
  esac
  what="\${what//|//}"
  local out rc snip t0 lim="\${LOKI_STEP_MAX_S:-}" of
  local cmdline; cmdline="$(printf '%s ' "$@" | tr '\\n' ' ' | cut -c1-200)"; cmdline="\${cmdline//|/%7C}"  # a pipe in the command is printed as %7C
  _lstart "$n" "$@"
  t0="$(date +%s)"; _lstep "start $n $t0 $(printf '%s' "$what" | tr '\\n' ' ')"
  # LOKI_STEP_MAX_S (a positive number of seconds) limits this one command: its own process group is stopped when the time is up. Unset: no limit.
  if of="$(mktemp "\${TMPDIR:-/tmp}/lpo.XXXXXX")"; then
    # Not exported: a function of this script sees it, a program the step starts does not, so no command of a step can write its own "could not run".
    local _LR_MARK="$of.hung"; export -n _LR_MARK; _lrun "$of" "$@"; rc="$_LR_RC"; out="$(cat "$of" 2>/dev/null)"; rm -f "$of"
    # A loki_watch inside the command stopped a part that had stopped working, and the command ended with that stop: the step could not run, as when this watch stops it.
    if [ -z "$_LR_HUNG" ] && [ "$rc" = 125 ] && [ -f "$_LR_MARK" ]; then { read -r _LR_HUNG; read -r _LR_WAIT; } < "$_LR_MARK"; fi
    rm -f "$_LR_MARK"; _LR_MARK=""
  else
    _LR_LATE=""; _LR_HUNG=""; out="$("$@" 2>&1)"; rc=$?
  fi
  if [ -n "$_LR_HUNG" ]; then
    _lstep "end $n $rc $(( $(date +%s) - t0 ))"
    _lp NOTRUN "$n" "$what | stopped: no output, no processor time, no child at work for $_LR_HUNG s | waiting on: \${_LR_WAIT:-nothing Loki could see} | cmd: $cmdline"
    return 1
  fi
  snip="$(printf '%s' "$out" | tail -n 3 | tr '\\n' ' ' | cut -c1-300)"
  # The whole command, where it ran and the end of its output, to LOKI_PROOF_LOG only: what lets Loki read a test file's own result from this step.
  if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf 'LOKI-PROOF %s RAN %s: %s %s %s %s\\n' "\${LOKI_PROOF_TOKEN:-session}" "$n" "$rc" "$(pwd | base64 | tr -d '\\n')" "$(printf '%s\\0' "$@" | base64 | tr -d '\\n')" "$(printf '%s' "$out" | tail -c 65536 | base64 | tr -d '\\n')" >> "$LOKI_PROOF_LOG" 2>/dev/null; fi
  _lstep "end $n $rc $(( $(date +%s) - t0 ))"
  if [ -n "$_LR_LATE" ]; then _lp FAILED "$n" "$what | no result after $lim s | cmd: $cmdline| $snip"; _lmore "$n" "$out"; return 1; fi
  if [ "$rc" = 0 ]; then _lp PROVED "$n" "$what | exit 0 | cmd: $cmdline| $snip"; else _lp FAILED "$n" "$what | exit $rc | cmd: $cmdline| $snip"; _lmore "$n" "$out"; return 1; fi
}
# loki_measure <item number> "<name>" <unit> [time] -- <command...>: Loki runs the command several times and reads the last number on the last line of its standard output, or with "time" and unit ms the time it took. A line that names a number is met only with this step.
loki_measure() {
  local n="\${1:-}" what="\${2:-}" unit="\${3:-}" timed="" bad="" runs="\${LOKI_GAUGE_RUNS:-}" tk="\${LOKI_PROOF_TOKEN:-session}" i=0 t val line cmdline
  if [ "$#" -ge 3 ]; then shift 3; else bad=1; fi
  if [ "\${1:-}" = time ]; then timed=1; shift; [ "$unit" = ms ] || bad=1; fi
  if [ "\${1:-}" = -- ]; then shift; else bad=1; fi
  case "$n" in ''|*[!0-9]*) bad=1 ;; esac
  if [ -n "$bad" ] || [ "$#" = 0 ]; then echo 'loki_measure: use loki_measure N "name" UNIT [time] -- command' >&2; return 0; fi
  case "$runs" in ''|*[!0-9]*) runs=5 ;; esac
  [ "$runs" -gt 0 ] || runs=5
  local -x ${Object.entries(PLAIN_OUT).map(([k, v]) => `${k}=${v}`).join(" ")}
  local TIMEFORMAT=%3R
  what="\${what//|//}"; what="$(printf '%s' "$what" | tr '\\n' ' ')"; unit="\${unit//|//}"
  cmdline="\${timed:+time -- }$(printf '%s ' "$@" | tr '\\n' ' ' | cut -c1-200)"; cmdline="\${cmdline//|/%7C}"
  if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf 'LOKI-PROOF %s MEASURE-CMD %s | %s | %s | %s\\n' "$tk" "$n" "$what" "$unit" "$cmdline" >> "$LOKI_PROOF_LOG" 2>/dev/null; fi
  while [ "$i" -lt "$runs" ]; do
    i=$((i + 1)); val=""
    # The command runs directly, not under the hang watch: its poll would be part of the time taken.
    if [ -n "$timed" ]; then
      if t="$( { time "$@" >/dev/null 2>&1; } 2>&1 )"; then t="\${t//[.,]/}"; case "$t" in ''|*[!0-9]*) ;; *) val=$((10#$t)) ;; esac; fi
    else
      # A number stands by itself: the 95 of p95 and the 410 of page-410 are part of a name, and 1,234 or 1.2e+03 is read whole.
      if t="$("$@")"; then val="$(printf '%s\\n' "$t" | grep -v '^[[:space:]]*$' | tail -n 1 | sed 's/^/ /' | grep -oE -e '[^[:alnum:]_.,-]-?[0-9]+(,[0-9]+)*([.][0-9]+)?([eE][-+]?[0-9]+)?' | tail -n 1)" || val=""; val="\${val:1}"; fi
    fi
    [ -n "$val" ] || continue
    line="LOKI-PROOF $tk MEASURE $n | $what | $unit | $val"
    printf '%s\\n' "$line"
    if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf '%s\\n' "$line" >> "$LOKI_PROOF_LOG" 2>/dev/null; fi
  done
  return 0
}
# loki_call <item number> <command...>: in loki-probe.sh, one call of the product. Loki records what it gives and compares it between copies; nothing is judged here.
# loki_value <item number> "<what>" '<rule>' <command...>: Loki's own step. Loki reads the recorded result against the rule.
# The command stands by itself and gets no input on stdin.
loki_call() { local n="\${1:-}"; [ "$#" -ge 2 ] || { echo 'loki_call: use loki_call N command...' >&2; return 0; }; shift; _lcall c "$n" "" "" "$@"; }
loki_value() { [ "$#" -ge 4 ] || { echo "loki_value: use loki_value N \"what\" 'rule' command..." >&2; return 0; }
  _lcall v "$@"; local ok=$? i=1 runs="\${LOKI_GAUGE_RUNS:-}"; case "$runs" in ''|*[!0-9]*) runs=5 ;; esac
  # A rule with a limit measures a number: Loki reads it as often as loki_measure does.
  case "$3" in *'"op":"<'*|*'"op":">'*) while [ "$i" -lt "$runs" ]; do i=$((i + 1)); _lcall m "$@"; done ;; esac
  return "$ok"
}
_lsplit() { local e="$1"; shift; "$@" 2>"$e"; }
_lb64() { base64 | tr -d '\\n'; }
_lcall() {
  local kind="$1" n="$2" what="$3" rule="$4"; shift 4
  case "$n" in ''|*[!0-9]*) echo "loki_call: the item number is missing" >&2; return 0 ;; esac
  # A probe may export a checkout alias its Node snippet reads. The later proof
  # gets only argv and cwd. Run and record the same argv so unfold can rebase
  # the path. Never capture arbitrary names, non-root values or shell locals.
  if [ "$kind" = c ] && [ -n "\${LOKI_REPO:-}" ] && [ "\${1:-}" = node ] && [ "\${2:-}" = -e ]; then
    local alias snippet="\${3:-}" bound=no
    for alias in R ROOT REPO REPO_ROOT PROJECT_ROOT; do
      case "$snippet." in
        *"process.env.$alias"[!a-zA-Z0-9_$]*)
          if [ "\${!alias:-}" = "$LOKI_REPO" ] && [[ "$(declare -p "$alias")" = "declare -x "* ]]; then
            set -- "$alias=$LOKI_REPO" "$@"
            bound=yes
          fi ;;
      esac
    done
    if [ "$bound" = yes ]; then set -- env "$@"; fi
  fi
  local -x ${Object.entries(PLAIN_OUT).map(([k, v]) => `${k}=${v}`).join(" ")}
  what="\${what//|//}"; what="\${what//$'\\n'/ }"
  local of rc t0 lim="\${LOKI_STEP_MAX_S:-}" extra="" line cmdline encoded
  of="$(mktemp "\${TMPDIR:-/tmp}/lpc.XXXXXX")" || return 1
  t0="$(date +%s)"; _lstep "start $n $t0 \${what:-call}"
  local _LR_MARK="$of.hung"; export -n _LR_MARK; _lrun "$of" _lsplit "$of.err" "$@" </dev/null; rc="$_LR_RC"
  if [ -z "$_LR_HUNG" ] && [ "$rc" = 125 ] && [ -f "$_LR_MARK" ]; then { read -r _LR_HUNG; read -r _LR_WAIT; } < "$_LR_MARK"; fi
  [ ! -f "$_LR_MARK" ] || rm -f "$_LR_MARK"; _LR_MARK=""
  _lstep "end $n $rc $(( $(date +%s) - t0 ))"
  if [ -n "$_LR_HUNG$_LR_LATE" ]; then
    rm -f "$of" "$of.err"
    [ "$kind" = v ] || return 0
    printf -v cmdline '%s ' "$@"; cmdline="\${cmdline//$'\\n'/ }"; cmdline="\${cmdline//|/%7C}"
    if [ -n "$_LR_HUNG" ]; then _lp NOTRUN "$n" "$what | stopped: no output, no processor time, no child at work for $_LR_HUNG s | waiting on: \${_LR_WAIT:-nothing Loki could see} | cmd: $cmdline"; else _lp FAILED "$n" "$what | exit $rc | cmd: $cmdline| no result after $lim s"; fi
    return 1
  fi
  encoded="$(printf '%s\\0' "$@" | _lb64)"
  if [ "$kind" != c ]; then extra=",\\"what\\":\\"$(printf '%s' "$what" | _lb64)\\",\\"rule\\":\\"$(printf '%s' "$rule" | _lb64)\\""; [ "$kind" = v ] || extra="$extra,\\"again\\":true"; else _lstep "call $encoded"; fi
  line="LOKI-PROOF \${LOKI_PROOF_TOKEN:-session} CALL {\\"item\\":\\"$n\\",\\"exit\\":$rc,\\"cwd\\":\\"$(pwd | _lb64)\\",\\"argv\\":\\"$encoded\\",\\"out\\":\\"$(_lb64 < "$of")\\",\\"err\\":\\"$(_lb64 < "$of.err")\\"$extra}"
  rm -f "$of" "$of.err"
  if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf '%s\\n' "$line" >> "$LOKI_PROOF_LOG" 2>/dev/null; else printf '%s\\n' "$line"; fi
  return 0
}
# _lmore <item number> <output>: after a failed loki_cmd step, appends the last 40 lines it printed (at most 4000 characters) to LOKI_PROOF_LOG only. Never printed, never fails.
_lmore() { if [ -n "\${LOKI_PROOF_LOG:-}" ]; then printf 'LOKI-PROOF %s MORE %s: %s\\n' "\${LOKI_PROOF_TOKEN:-session}" "$1" "$(printf '%s' "$2" | tail -n 40 | tr '\\n' ' ' | cut -c1-4000)" >> "$LOKI_PROOF_LOG" 2>/dev/null; fi; return 0; }

# ---- Throwaway services. Use these; never use or expect a database or cache already running on this machine. ----
# loki_free_port: prints a TCP port that is free on 127.0.0.1 right now.
loki_free_port() {
  python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()' 2>/dev/null \
    || perl -MIO::Socket::INET -e '$s=IO::Socket::INET->new(Listen=>1,LocalAddr=>"127.0.0.1",LocalPort=>0) or exit 1; print $s->sockport(),"\n"'
}
# _loki_bin <name>: prints the path of a program from PATH or the usual install locations.
_loki_bin() {
  local n="$1" d p
  p="$(command -v "$n" 2>/dev/null)" && [ -n "$p" ] && { printf '%s\n' "$p"; return 0; }
  for d in /opt/homebrew/opt/postgresql@*/bin /opt/homebrew/opt/postgresql/bin /usr/local/opt/postgresql@*/bin /usr/local/opt/postgresql/bin /usr/lib/postgresql/*/bin /usr/pgsql-*/bin /opt/homebrew/bin /usr/local/bin /usr/bin; do
    [ -x "$d/$n" ] && { printf '%s\n' "$d/$n"; return 0; }
  done
  return 1
}
# loki_pg_start <empty dir>: starts a new, empty PostgreSQL under <dir>/pg on a free 127.0.0.1 port (superuser "postgres", no password).
#   Exports PGHOST PGPORT PGUSER PGDATABASE and DATABASE_URL, and LOKI_PG_BIN (the directory holding psql, createdb). Non-zero with the reason on failure.
loki_pg_start() {
  local dir="$1" initdb pgctl
  initdb="$(_loki_bin initdb)" && pgctl="$(_loki_bin pg_ctl)" || { echo "loki_pg_start: PostgreSQL programs (initdb, pg_ctl) are not installed on this machine" >&2; return 1; }
  # A UTF-8 locale this machine has: naming one it lacks makes initdb fail, and bash warns into the output of the test that runs after.
  local have lc; have="$(locale -a 2>/dev/null || true)"
  lc="$(grep -ixE 'en_US\\.utf-?8' <<<"$have")" || lc="$(grep -ixE 'C\\.utf-?8' <<<"$have")" || lc=C
  export LANG="\${lc%%$'\\n'*}" LC_ALL="\${lc%%$'\\n'*}"
  LOKI_PG_DATA="$dir/pg"; LOKI_PG_CTL="$pgctl"; LOKI_PG_BIN="$(dirname "$pgctl")"; PGPORT="$(loki_free_port)" || return 1
  "$initdb" -D "$LOKI_PG_DATA" -U postgres -A trust -E UTF8 >"$dir/pg-init.log" 2>&1 || { echo "loki_pg_start: initdb failed, see $dir/pg-init.log" >&2; return 1; }
  "$pgctl" -D "$LOKI_PG_DATA" -l "$dir/pg.log" -w -t 60 -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start >/dev/null 2>&1 || { echo "loki_pg_start: the server did not start, see $dir/pg.log" >&2; return 1; }
  export LOKI_PG_DATA LOKI_PG_CTL LOKI_PG_BIN PGPORT PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=postgres DATABASE_URL="postgres://postgres@127.0.0.1:$PGPORT/postgres"
}
# loki_redis_start <empty dir>: starts a new, empty Redis on a free 127.0.0.1 port. Exports REDIS_HOST REDIS_PORT REDIS_URL.
loki_redis_start() {
  local dir="$1" rs
  rs="$(_loki_bin redis-server)" || { echo "loki_redis_start: redis-server is not installed on this machine" >&2; return 1; }
  REDIS_PORT="$(loki_free_port)" || return 1
  mkdir -p "$dir/redis" && "$rs" --port "$REDIS_PORT" --bind 127.0.0.1 --dir "$dir/redis" --save "" --appendonly no --daemonize yes --pidfile "$dir/redis/redis.pid" --logfile "$dir/redis/redis.log" >/dev/null 2>&1 || { echo "loki_redis_start: redis-server did not start" >&2; return 1; }
  export REDIS_PORT REDIS_HOST=127.0.0.1 REDIS_URL="redis://127.0.0.1:$REDIS_PORT"; LOKI_REDIS_PID="$dir/redis/redis.pid"
}
# loki_services_stop: stops what loki_pg_start and loki_redis_start started. Call it from your EXIT trap.
loki_services_stop() {
  [ -n "\${LOKI_PG_DATA:-}" ] && [ -n "\${LOKI_PG_CTL:-}" ] && "$LOKI_PG_CTL" -D "$LOKI_PG_DATA" -m fast stop >/dev/null 2>&1
  [ -n "\${LOKI_REDIS_PID:-}" ] && [ -f "$LOKI_REDIS_PID" ] && kill "$(cat "$LOKI_REDIS_PID")" 2>/dev/null
  return 0
}
${HOSTILE_HELPER_SH}`;
/** Writes the helper (and, for the session, the numbered acceptance lines) into a scratch directory. Never throws. */
export function writeProofKit(dir: string, asks: string[] | null): void {
  try { writeFileSync(join(dir, PROOF_HELPER), PROOF_HELPER_SH, { mode: 0o600 }); if (asks?.length) writeFileSync(join(dir, ACCEPTANCE_FILE), maskForModel(asks.map((a, i) => `${i + 1}. ${a}`).join("\n") + "\n"), { mode: 0o600 }); } catch { /* the proof then has no helper; the re-run reports it */ }
}
/** One check line of a run: the acceptance item it names, what it says it proves (run-specific values removed, see checkKey) and whether it passed. */
export interface ComparisonRun {
  phase: string; executable: string; argv: string[]; cwd: string | null; manifests_sha256: string | null;
  expected: string; exit: number; test_started: boolean | null; assertion_failed: boolean; reason?: string;
}
export interface ProofCheck { example_spec?: string /* digest of the frozen spec whose example this invocation compares */; invocation?: string /* private hash of the recorded command, never the display caption */; comparison?: ComparisonRun; item: string; what: string; ok: boolean; real?: true /* OWN-PROOF: a passing step that ran a command Loki can compare with the code before the change: any but an inert one (stepKind) */; cmd?: string /* that step's command, kept in memory only */; exit?: number; out?: string /* a failed step: its exit code, and its command with the last lines it printed */; printed?: string /* a failed step: the last lines it printed, alone */; kind?: StepKind /* a passing step: what it ran (stepKind) */
  says_passed?: number /* a failed step: the test file it ran whole exited non-zero though its runner printed this many tests run, all passed; the check still failed */
  asserted?: boolean /* a failed step: the test runner behind it says that a test ran and failed on what it asserts (ranAsserted) */; unread?: true /* a failed step in a copy whose program Loki does not know, and nothing says a test ran and failed there: it was not run */; launch?: string /* a step whose starting program does not count, and why (whyNoStart) */
  more?: string /* a failed step of the run without the change: the last 40 lines it printed, from the result file; in memory only, never saved or sent */ }
/** A check's description as a key that is the same in two runs of one script: the text before the helper's own result part, lower case, with ids, hashes
 *  and every number replaced (a port, a row id or a duration differs between two runs of the same check). Two checks of one item that then read the same
 *  are paired by count, never merged. */
export const checkKey = (text: string): string => text.split(/ \| (?:status \d|exit \d|wanted )/)[0]!.toLowerCase().replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22,}\b|\b[0-9a-f]{12,}\b/g, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 200);
/** Every helper line carrying this run's token, in order: the acceptance item it counts for, pass or fail, and its text. */
function proofLines(out: string, token: string): { item: string; ok: boolean; text: string }[] {
  const found: { item: string; ok: boolean; text: string }[] = [];
  for (const l of out.split("\n")) {
    const m = /^LOKI-PROOF (\S+) (PROVED|FAILED) (\d{1,3}): (.*)$/.exec(l.trim()); if (!m || m[1] !== token) continue;
    // The number is the acceptance item's number in acceptance.txt. A session read "line number" as the script's own line (loki_cmd ${LINENO} "item 9: ...")
    // and 37 passing checks counted for no item: a description that opens with "item N:" (or line, acceptance, ask, criterion, AC, #) names the item itself.
    const tag = /^(?:item|line|acceptance(?: line| item)?|ask|criterion|ac|#)\s*#?(\d{1,2})\s*[:.)-]/i.exec(m[4]!.trim());
    found.push({ item: tag ? String(Number(tag[1])) : m[3]!, ok: m[2] === "PROVED", text: m[4]! });
  }
  return found;
}
/** One acceptance item's tally in a run. not_run counts its steps the hang watch stopped (NOTRUN lines): they are neither passed nor failed, and a line with one is never met. */
export interface ItemTally { proved: number; failed: number; real?: number; http?: number; first_proved?: string; first_failed?: string; inert?: number; first_inert?: string; first_counted?: string; not_run?: number; first_not_run?: string; /** EXAMPLE-ASKED: the commands of the counted passing checks (at most 8, 2000 characters each) */ cmds?: string[] }
/** The steps of this run the hang watch stopped (HUNG-NOT-SLOW): "LOKI-PROOF <token> NOTRUN <item>: <what> | stopped: no output, no processor time, no child at work for <s> s | waiting on: <x> | cmd: ...". */
export function notRunLines(out: string, token: string): { item: string; text: string }[] {
  const found: { item: string; text: string }[] = [];
  for (const l of out.split("\n")) {
    const m = /^LOKI-PROOF (\S+) NOTRUN (\d{1,3}): (.*)$/.exec(l.trim()); if (!m || m[1] !== token) continue;
    const tag = /^(?:item|line|acceptance(?: line| item)?|ask|criterion|ac|#)\s*#?(\d{1,2})\s*[:.)-]/i.exec(m[3]!.trim());
    found.push({ item: tag ? String(Number(tag[1])) : m[2]!, text: m[3]! });
  }
  return found;
}
/** What one loki_measure step read: one value per run that gave a number, none when its command always failed. */
export interface Measure { n: number; name: string; unit: string; command: string; values: number[] }
/** The values loki_measure printed with this run's token, grouped by item number and name. Name and command are session text: cut and masked, never run. */
export function measureLines(out: string, token: string): Measure[] {
  const found = new Map<string, Measure>();
  const step = (n: number, what: string, unit: string): Measure => {
    const name = maskOutbound(what.trim().slice(0, 80)), key = `${n}\u0001${name}`;
    const e = found.get(key) ?? { n, name, unit: maskOutbound(unit.trim().slice(0, 16)), command: "", values: [] };
    found.set(key, e);
    return e;
  };
  for (const raw of out.split("\n")) {
    const l = raw.trim(), c = /^LOKI-PROOF (\S+) MEASURE-CMD (\d{1,3}) \| ([^|]*) \| ([^|]*) \| (.*)$/.exec(l);
    if (c && c[1] === token) { step(Number(c[2]), c[3]!, c[4]!).command = maskOutbound(c[5]!.trim().replace(/%7C/g, "|")).slice(0, 200); continue; }
    const m = /^LOKI-PROOF (\S+) MEASURE (\d{1,3}) \| ([^|]*) \| ([^|]*) \| (-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.exec(l); if (!m || m[1] !== token) continue;
    step(Number(m[2]), m[3]!, m[4]!).values.push(Number(m[5]!.replace(/,/g, "")));
  }
  return [...found.values()];
}
/** The reason of a line with a stopped step: the words of hangReason, from the step's own NOTRUN text. */
export function notRunReason(text: string): string {
  const m = /no child at work for (\d+) s \| waiting on: (.*?)(?: \| cmd: .*)?$/.exec(text), w = m?.[2]?.trim();
  return hangReason({ waiting_on: !w || w === "nothing Loki could see" ? null : w, idle_s: Number(m?.[1] ?? 0) });
}
/** The tally of helper lines carrying this run's token: per acceptance line number, how many checks passed and failed, and the first text of each. */
export function tallyProof(out: string, token: string, repoDir?: string, fns?: ScriptFunctions): Record<string, ItemTally> {
  const t: Record<string, ItemTally> = {}, ran = ranCommands(out, token, repoDir);
  for (const [i, c] of proofLines(out, token).entries()) {
    const e = (t[c.item] ??= { proved: 0, failed: 0, real: 0, http: 0 }), txt = c.text.slice(0, 300);
    if (c.ok) { e.proved++; e.first_proved ??= txt; if (realStep(c.text, repoDir, fns)) e.real = (e.real ?? 0) + 1; if (httpStep(c.text)) e.http = (e.http ?? 0) + 1; const kd = repoDir ? stepKind(c.text, repoDir, fns) : "other"; if (kd === "inert") { e.inert = (e.inert ?? 0) + 1; e.first_inert ??= txt; } else { e.first_counted ??= txt; const full = ran[i], shown = checkCmd(c.text, fns), cmd = full ? [full.cmd, ...shown.split("\n").slice(1)].join("\n") : shown; if ((e.cmds?.length ?? 0) < 8) (e.cmds ??= []).push(`${`${full?.cd ?? ""}${cmd}`.slice(0, 2000)}\n${functionBodies(c.text, fns).slice(0, 8000)}`.trimEnd()); } } else { e.failed++; e.first_failed ??= txt; }
  }
  for (const c of notRunLines(out, token)) { const e = (t[c.item] ??= { proved: 0, failed: 0, real: 0, http: 0 }); e.not_run = (e.not_run ?? 0) + 1; e.first_not_run ??= c.text.slice(0, 300); }
  return t;
}
/** The whole command of each helper line, in proofLines order, from the RAN record the helper writes before a loki_cmd result (the printed command is cut at 200
 *  characters). Masked after it is decoded. `cd` names the folder of the repository the step ran in, when it is not the root. */
interface RanCommand { expected?: string; cmd: string; cd: string; line: string; argv: string[]; cwd: string; start: StepStart | null }
function recordedInvocation(run: RanCommand, root: string, scratch = "") {
  const argv = run.argv;
  const rel = relative(root, run.cwd);
  const cwd = rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : rel || ".";
  // Every copy gets a fresh scratch folder. Match an exact script argument there only
  // when the helper recorded the same file bytes. An unmeasured path stays different.
  const scratchFiles: [number, string][] = [];
  const normalized = argv.map((a, j) => {
    const f = scratch && a.startsWith(scratch + "/") && !a.startsWith(root + "/")
      ? run.start?.files.find((x) => x.i === j && x.path === a && x.hash !== "-") : null;
    if (!f) return root ? a.split(root).join(".") : a;
    scratchFiles.push([j, f.hash]);
    return "$LOKI_SCRATCH" + a.slice(scratch.length);
  });
  const invocation = cwd && argv.length ? createHash("sha256").update(JSON.stringify([cwd, normalized, scratchFiles])).digest("hex") : undefined;
  return { cwd, normalized, scratchFiles, invocation };
}
function ranCommands(out: string, token: string, repoDir?: string): (RanCommand | undefined)[] {
  const found: (RanCommand | undefined)[] = []; let last: (RanCommand & { n: string }) | null = null, began: { n: string; at: StepStart } | null = null;
  const un = (x: string): string => Buffer.from(x, "base64").toString("utf8"), real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  for (const l of out.split("\n")) {
    const b = /^LOKI-PROOF (\S+) START (\d{1,3}): (\S*)$/.exec(l.trim());
    if (b && b[1] === token) { const w = un(b[3]!).split("\0"), files: StepStart["files"] = []; for (let i = 4; i + 2 < w.length; i += 3) files.push({ i: Number(w[i]), path: w[i + 1]!, hash: w[i + 2]! }); began = { n: b[2]!, at: { type: w[0] ?? "", found: w[1] ?? "", input: w[2] !== "none", env: w[3] ?? "", files } }; continue; }
    const r = /^LOKI-PROOF (\S+) RAN (\d{1,3}): \d+ (\S+) (\S+)/.exec(l.trim());
    if (r && r[1] === token) { const at = repoDir ? relative(real(repoDir), real(un(r[3]!).replace(/\n$/, ""))) : ""; const argv = un(r[4]!).split("\0").slice(0, -1); last = { n: r[2]!, argv, cwd: un(r[3]!).replace(/\n$/, ""), start: began !== null && began.n === r[2] ? began.at : null, cmd: maskCaptured(argv.join(" ")), cd: at && !at.startsWith("..") && !isAbsolute(at) ? `cd ${at} && ` : "", line: l.trim() }; continue; }
    const m = /^LOKI-PROOF (\S+) (PROVED|FAILED|NOTRUN) (\d{1,3}): /.exec(l.trim()); if (!m || m[1] !== token) continue;
    if (m[2] !== "NOTRUN") found.push(last && last.n === m[3] ? { ...last, expected: maskCaptured(l.trim().slice(m[0].length).split(" | exit ")[0]!) } : undefined);
    last = null; began = null;
  }
  return found;
}
/** ADS-REAL (Fable, follow-up to the 11.168.x ADS fix): a passing step that ran something of the repository's, not only a shell builtin. A loki_http request the
 *  app answered ("| status NNN |"), or a loki_cmd whose command names the repository's own runner or a path that exists in the repository. `true`, `echo` or
 *  `test 1 = 1` alone are not. Without repoDir (unit callers) only the runner names count. A step from an older helper that printed no command never counts. */
const RUNNERS = /^(npm|npx|pnpm|yarn|bun|bunx|node|deno|tsx|ts-node|vitest|jest|mocha|python3?|pytest|uv|poetry|pip|go|cargo|rustc|make|gradle|gradlew|mvn|java|ruby|bundle|rake|rspec|php|composer|dotnet|mix|elixir|swift|playwright)$/;
/** What a helper line says after its description. The helper prints "<what> | status N | ..." or "<what> | exit 0 | cmd: <command> | ...", and replaces any "|" in
 *  the session's description first, so the first " | " ends the description and nothing the session wrote there can read as a status or a command. */
const afterWhat = (text: string): string => { const i = text.indexOf(" | "); return i < 0 ? "" : text.slice(i + 3); };
/** A passing loki_http step: the app answered the request with the expected status. */
export const httpStep = (text: string): boolean => /^status \d{3}( \||$)/.test(afterWhat(text));
const SKIP = /^(env|exec|command|time|nice|nohup)$/, SHELLS = /^(bash|sh|zsh)$/, READERS = /^(grep|egrep|fgrep|rg|test|\[|cat|head|tail|wc|diff|cmp|ls|jq)$/;
export type StepKind = "http" | "runner" | "path" | "reader" | "inert" | "other";
const INERT_ALWAYS = /^(true|:|echo|printf)$/, INERT_TEST = /^(test|\[|\[\[)$/, FILE_TEST = /^-(?:[bcdefghkLprsSuwxGNO]|nt|ot|ef)$/;
/** A `test` or `[` reads nothing only when it has no file operator and no path-like word: `test -s "$WORK/export.csv"` reads the filesystem and is not inert. */
const inertWords = (head: string, args: string[]): boolean => INERT_ALWAYS.test(head) || (INERT_TEST.test(head) && !args.some((a) => FILE_TEST.test(a) || a.includes("/")));
/** VAR=value, the skip list, and timeout/gtimeout with their options and duration: the words stepKind skips before the word it classifies. */
export const leadWords = (w: string[]): string[] => {
  for (;;) {
    if (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!) || SKIP.test(w[0]!))) { w = w.slice(1); continue; }
    if (w.length && /^g?timeout$/.test(w[0]!)) { w = w.slice(1); while (w.length && w[0]!.startsWith("-")) w = /^(-k|-s|--kill-after|--signal)$/.test(w[0]!) ? w.slice(2) : w.slice(1); if (w.length && /^\d+(\.\d+)?[smhd]?$/.test(w[0]!)) w = w.slice(1); continue; }
    return w;
  }
};
// ---- FN-STEPS (#714): a loki_cmd step whose command is a function of the kept proof script is judged by the commands in the function's body ----
/** LOKI_E10_FN_STEPS: on by default; 0 restores the 11.197.0 reading (a step that runs a function of the script is "other", never counted). */
export const fnStepsOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_FN_STEPS"] ?? "").trim());
/** The functions a kept proof script defines: name -> the command texts of its body, or null when Loki does not open it. */
export type ScriptFunctions = Map<string, string[] | null> & { /** name -> the body as written, quotes and words kept: what an example is looked for in */ raw?: Map<string, string> };
/** Reads shell source from `i`, respecting quotes, comments, here-documents and ${...}. Returns command texts in which quoted text cannot read as a command: a
 *  '...' string becomes the word Q (its text is read as commands only as the program of `bash|sh|zsh -c`), a "..." string with white space becomes Q and each
 *  $(...) inside it is returned as a command text of its own, a here-document body is dropped. With `untilBrace` it stops at the } that closes the block opened
 *  before `i`. Null when the text cannot be read to its end (an open quote, a here-document with no end, no closing brace): the caller then opens nothing. */
export function shellRead(src: string, i = 0, untilBrace = false): { texts: string[]; end: number } | null {
  let out = "", depth = 0; const extra: string[] = [];
  const prevWs = (): boolean => out === "" || /[\s;&|(){}]$/.test(out);
  const dq = (j: number): { text: string; end: number } | null => { // after the opening "
    let t = "";
    for (; j < src.length; j++) {
      const c = src[j]!;
      if (c === "\\") { t += c + (src[j + 1] ?? ""); j++; continue; }
      if (c === '"') return { text: t, end: j };
      if (c === "$" && src[j + 1] === "(" && src[j + 2] !== "(") {
        let d = 1, k = j + 2, inner = "";
        for (; k < src.length && d > 0; k++) { const e = src[k]!; if (e === "'") { const q = src.indexOf("'", k + 1); if (q < 0) return null; inner += src.slice(k, q + 1); k = q; continue; } if (e === "(") d++; else if (e === ")") { d--; if (d === 0) break; } inner += e; }
        if (d !== 0) return null; const r = shellRead(inner); if (!r) return null; extra.push(...r.texts); t += "$Q"; j = k; continue;
      }
      t += c;
    }
    return null;
  };
  for (; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") { out += c + (src[i + 1] ?? ""); i++; continue; }
    if (c === "#" && prevWs()) { const n = src.indexOf("\n", i); if (n < 0) { i = src.length; break; } i = n - 1; continue; }
    if (c === "'") { const q = src.indexOf("'", i + 1); if (q < 0) return null; const inner = src.slice(i + 1, q); if (/(^|[\s;&|(])(bash|sh|zsh)\s+-c\s+$/.test(out)) { const r = shellRead(inner); if (!r) return null; extra.push(...r.texts); } out += "Q"; i = q; continue; }
    if (c === '"') { const r = dq(i + 1); if (!r) return null; out += /\s/.test(r.text) || r.text === "" ? "Q" : r.text; i = r.end; continue; }
    if (c === "$" && src[i + 1] === "{") { let d = 1, k = i + 2; for (; k < src.length && d > 0; k++) { if (src[k] === "{") d++; else if (src[k] === "}") d--; } if (d !== 0) return null; out += "$Q"; i = k - 1; continue; }
    if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "<") { const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(src.slice(i)); if (m) { const nl = src.indexOf("\n", i); if (nl < 0) return null; const e = new RegExp(`\\n\\t*${m[2]}[ \\t]*(\\n|$)`).exec(src.slice(nl)); if (!e) return null; out += src.slice(i + m[0].length, nl) + "\n"; i = nl + e.index + e[0].length - 1; continue; } }
    if (c === "{" && prevWs() && /\s/.test(src[i + 1] ?? "\n")) { depth++; out += ";"; continue; }
    if (c === "}" && prevWs()) { if (depth === 0) { if (untilBrace) return { texts: [out, ...extra], end: i }; return null; } depth--; out += ";"; continue; }
    out += c;
  }
  return untilBrace || depth !== 0 ? null : { texts: [out, ...extra], end: i };
}
/** A script that can change what a name runs after Loki read it (eval, alias, unalias, unset -f, enable, shopt -s expand_aliases): nothing in it is opened. */
const opaqueScript = (text: string): boolean => /(^|[\s;&|({])(eval|alias|unset\s+-f|unalias|enable|shopt\s+-s\s+expand_aliases)(\s|$)/m.test(text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n"));
/** The functions the script defines with `name() {` or `function name {`, outside here-documents: name -> the command texts of its body (shellRead). Null for a
 *  name defined more than once or whose body cannot be read to its closing brace, and for every name of an opaque script. The helper's own functions are never
 *  listed (a script that redefines them is refused before it runs, proofScriptRefusal). */
export function scriptFunctions(text: string): ScriptFunctions {
  const out: ScriptFunctions = new Map(), raw = (out.raw = new Map<string, string>()), re = /(?:^|\n)[ \t]*(?:function[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\([ \t]*\)[ \t\n]*\{|(?:^|\n)[ \t]*function[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t\n]*\{/g;
  const here: [number, number][] = [], hr = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n/g; // a definition inside a here-document is text handed to another program
  for (let h = hr.exec(text); h; h = hr.exec(text)) { const e = new RegExp(`\\n\\t*${h[2]}[ \\t]*(\\n|$)`).exec(text.slice(h.index + h[0].length - 1)); if (!e) { here.push([h.index, text.length]); break; } const end = h.index + h[0].length - 1 + e.index + e[0].length; here.push([h.index, end]); hr.lastIndex = end; }
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const at = m.index; if (here.some(([a, b]) => at >= a && at < b)) continue;
    const name = (m[1] ?? m[2])!, r = shellRead(text, at + m[0].length, true);
    if (!/^(loki_http|loki_cmd|loki_measure|loki_hostile|loki_call|loki_value|_lp|_lmore|_lcall)$/.test(name)) { out.set(name, out.has(name) || !r ? null : r.texts); if (r) raw.set(name, text.slice(at + m[0].length, r.end)); }
    if (r) re.lastIndex = r.end;
  }
  if (opaqueScript(text)) for (const k of out.keys()) out.set(k, null);
  return out;
}
/** The function a printed step command runs: its first word after the words stepKind skips, when that is a function of the script; else null. */
const stepFunction = (cmd: string, fns: ScriptFunctions): string | null => { const head = leadWords(cmd.replace(/%7C/g, "|").trim().split(/\s+/).map((x) => x.replace(/^["'`]+|["'`]+$/g, "")).filter(Boolean))[0]; return head && fns.has(head) ? head : null; };
/** The kind of one function of the script: each command text of its body is split into segments as stepKind splits a command (and at line ends), and each segment
 *  is classified by stepKind itself; a segment whose first word is another function of the script is opened the same way (4 levels, no cycle). "runner" or "path"
 *  when a segment runs the repository's runner or a path of the repository; otherwise "other". Never "reader" (a function that only reads a file is not counted)
 *  and never "inert" (rule B never turns a met line unmet). A function Loki does not open (null) is "other". */
export function functionKind(name: string, fns: ScriptFunctions, repoDir?: string, depth = 0, seen: readonly string[] = []): StepKind {
  const body = fns.get(name); if (!body || depth >= 4 || seen.includes(name)) return "other";
  const kinds: StepKind[] = [];
  for (const t of body) for (const seg of t.split(/;|&&|\|\||\||\(|\)|\n/)) {
    const w = leadWords(seg.trim().split(/\s+/).map((x) => x.replace(/^["'`]+|["'`]+$/g, "")).filter(Boolean)), head = w[0]; if (!head || head.startsWith("#")) continue;
    kinds.push(fns.has(head) ? functionKind(head, fns, repoDir, depth + 1, [...seen, name]) : stepKind(`x | exit 0 | cmd: ${w.join(" ")} | `, repoDir));
  }
  return kinds.includes("runner") ? "runner" : kinds.includes("path") ? "path" : "other";
}
/** The names of a function and of the functions it runs (same limits as functionKind). */
const functionNames = (name: string, fns: ScriptFunctions, depth = 0, seen: readonly string[] = []): string[] => { const body = fns.get(name); if (!body || depth >= 4 || seen.includes(name)) return []; return [name, ...[...fns.keys()].filter((n) => n !== name && body.some((t) => new RegExp(`(^|[\\s;&|(])${n}(\\s|$)`).test(t))).flatMap((n) => functionNames(n, fns, depth + 1, [...seen, name]))]; };
/** What a counted function step's recorded command carries. */
const functionTexts = (name: string, fns: ScriptFunctions): string[] => functionNames(name, fns).flatMap((n) => fns.get(n) ?? []);
/** Comment lines ask nothing, in a test file or in a function of the proof script. */
const noCommentLines = (text: string): string => text.replace(/\/\*[^]*?\*\/|^\s*(?:\/\/|#|\*).*$|\s\/\/ .*$/gm, "");
/** For a step that runs a function of the script: that function's body as written, and the bodies of the functions it runs, comments removed; else "". */
function functionBodies(text: string, fns?: ScriptFunctions): string {
  const fn = fns ? stepFunction((text.split(" | cmd: ")[1] ?? "").split(" | ")[0]!, fns) : null;
  return fn ? maskCaptured(functionNames(fn, fns!).map((n) => noCommentLines(fns!.raw?.get(n) ?? "")).join("\n")) : "";
}
/** ADS-REAL (Fable): a passing loki_cmd step ran something of the repository's when, in command position of one of its segments (split at ; && || | ( )), it
 *  runs the repository's runner, or a path that exists in the repository, or a file reader (grep, test, cat, ...) on such a path. `bash|sh|zsh -c` hands the
 *  rest of its segment to the inner command; `bash <script>` runs the script path. Leading VAR=value, env, exec, command, time are skipped. A runner or path
 *  word anywhere else (`true npm`, `echo package.json`, a comment) does not count.
 *  `inert`: every command of the step is a shell builtin that reads nothing (`true`, `:`, `echo`, `printf`, or a `test` or `[` with no file operator and no path-like
 *  word): its inputs were fixed before the helper ran, so Loki did not witness what they stand for (a status code captured by an earlier curl prints as `test 201 = 201`). */
export function stepKind(text: string, repoDir?: string, fns?: ScriptFunctions): StepKind {
  if (httpStep(text)) return "http";
  const rest = afterWhat(text); if (!rest.startsWith("exit 0 | cmd: ")) return "other";
  const cmd = rest.slice("exit 0 | cmd: ".length).split(" | ")[0]!;
  const fn = fns ? stepFunction(cmd, fns) : null; if (fn) return functionKind(fn, fns!, repoDir); // FN-STEPS (#714): a step that runs a function of the kept script is judged by the function's body
  const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } }, root = repoDir ? real(repoDir) : null;
  const inRepo = (w: string): boolean => { // both sides resolved, so /tmp and /private/tmp (or a symlinked home) name the same tree
    if (!repoDir || !root || w.startsWith("-") || w === "." || w === ".." || !/[/.]/.test(w)) return false;
    const r = real(isAbsolute(w) ? w : join(repoDir, w.replace(/^\.\//, ""))); return !!r && r.startsWith(root + "/"); // the root itself always exists, so naming it shows nothing
  };
  const segs = cmd.replace(/%7C/g, "|").split(/;|&&|\|\||\||\(|\)/);
  const kinds = segs.map((seg): StepKind | null => {
    let w = seg.trim().split(/\s+/).map((x) => x.replace(/^["'`]+|["'`]+$/g, "")).filter(Boolean);
    const lead = (): void => { w = leadWords(w); };
    lead();
    if (w.length && SHELLS.test(w[0]!)) w = w[1] === "-c" ? w.slice(2) : w.slice(1);
    lead();
    const head = w[0]; if (!head || head.startsWith("#")) return null;
    if (RUNNERS.test(head.split("/").pop()!)) return "runner";
    if (inRepo(head)) return "path";
    if (READERS.test(head) && w.slice(1).some(inRepo)) return "reader";
    return inertWords(head, w.slice(1)) ? "inert" : "other";
  }).filter((k): k is StepKind => k !== null);
  for (const k of ["runner", "path", "reader"] as const) if (kinds.includes(k)) return k;
  return kinds.length > 0 && kinds.every((k) => k === "inert") ? "inert" : "other";
}
export const realStep = (text: string, repoDir?: string, fns?: ScriptFunctions): boolean => { const k = stepKind(text, repoDir, fns); return k === "http" || k === "runner" || k === "path" || k === "reader"; };
/** The same lines as a list of checks, for the comparison with the base commit (proofOnBase). */
/** The command a check records (kept in memory only): the printed command; for a step that runs a function of the script, followed by the function's command
 *  texts (FN-STEPS), so a path the body names is seen by stepNamesFile and namesAddedPath. */
const checkCmd = (text: string, fns?: ScriptFunctions): string => { const cmd = (text.split(" | cmd: ")[1] ?? "").split(" | ")[0]!.replace(/%7C/g, "|"), fn = fns ? stepFunction(cmd, fns) : null; return fn ? [cmd, ...functionTexts(fn, fns!)].join("\n") : cmd; };
/** #742: the MORE line the helper appends to the result file after a failed loki_cmd step (its last 40 lines), one entry per helper result line
 *  of this run in proofLines order: the text when the line right after that FAILED result is its MORE line for the same item number, else undefined. */
function moreLines(out: string, token: string): (string | undefined)[] {
  const found: (string | undefined)[] = []; let lastItem = "", lastFailed = false;
  for (const l of out.split("\n")) {
    const m = /^LOKI-PROOF (\S+) (PROVED|FAILED|MORE) (\d{1,3}): (.*)$/.exec(l.trim()); if (!m || m[1] !== token) continue;
    if (m[2] === "MORE") { if (lastFailed && found.length && m[3] === lastItem && found[found.length - 1] === undefined) found[found.length - 1] = m[4]!; lastFailed = false; continue; }
    found.push(undefined); lastItem = m[3]!; lastFailed = m[2] === "FAILED";
  }
  return found;
}
/** For a failed step: what the runner of its one test file printed, when the whole file ran, every test passed, and the step exited non-zero
 *  with nothing after the test but a reading of its output. A step that also ran or read the product may have failed on the product: the builder hears of it. */
function saysPassed(line: string | undefined, repoDir: string): { says_passed?: number } {
  const m = line ? RAN_RECORD.exec(line) : null, f = m && m[2] !== "0" ? ranTestFile(m, repoDir) : null;
  return f?.whole && !f.other && f.passed > 0 ? { says_passed: f.passed } : {};
}
/** Fingerprint dependency declarations and lockfiles in each prepared copy before its script runs.
 * It is a snapshot of the inputs, not a claim that every dependency is installed. */
function dependencySnapshot(root: string, edits: readonly string[]): string | null {
  const hash = createHash("sha256"), dirs = new Set(["."]);
  for (const f of edits) {
    for (let d = dirname(f); !dirs.has(d); d = dirname(d)) {
      if (d === ".." || d.startsWith("../") || isAbsolute(d) || dirs.size >= 256) return null;
      dirs.add(d);
    }
  }
  const files = [...MANIFESTS, ...LOCKFILE_NAMES];
  let bytes = 0;
  try {
    for (const dir of [...dirs].sort()) {
      const folder = join(root, dir);
      if (!existsSync(folder)) continue;
      if (realpathSync(folder) !== folder) return null;
      for (const name of files) {
        const path = join(folder, name);
        if (!existsSync(path)) continue;
        const stat = lstatSync(path);
        if (!stat.isFile() || (bytes += stat.size) > 32 * 1024 * 1024) return null;
        hash.update(join(dir, name) + "\0" + stat.size + "\0").update(readFileSync(path));
      }
    }
    return hash.digest("hex");
  } catch { return null; }
}
const passedAssertions = (text: string): Set<string> => new Set([...text.matchAll(/^(?:ok|PASS)\s+(.+)$/gm)].map((m) => m[1]!.trim()));
/** Standalone scripts may have no framework report. Require a native assertion stack, or a
 * complete failure tally with observations for the very cases seen passing on the control. */
export function standaloneAssertion(text: string, control?: ReadonlySet<string>): boolean {
  if (/^AssertionError \[ERR_ASSERTION\]/m.test(text) && /^\s+at .+:\d+:\d+\)?(?: \{)?$/m.test(text) && /^\s+code: ['"]ERR_ASSERTION['"]/m.test(text)) return true;
  if (/^Traceback \(most recent call last\):/m.test(text) && /^\s+File ".+", line \d+/m.test(text) && /^AssertionError(?::.*)?\s*$/.test(text.slice(text.lastIndexOf("\nAssertionError") + 1))) return true;
  const summary = /^([1-9]\d*) failed\s*$/m.exec(text.trim().split("\n").pop() ?? "");
  if (!summary || !control?.size) return false;
  const rows = [...text.matchAll(/^FAIL +(.+?) +\| +(?:got|actual|received) +(.+)$/gm)];
  return rows.length === Number(summary[1]) && rows.every((m) => control.has(m[1]!.trim()) && !!m[2]!.trim());
}
/** Whether what a failed step printed (its RAN record) says that a test ran and failed on what it asserts, whatever program started the runner. */
const ranAsserted = (line: string | undefined): boolean => { const m = line ? RAN_RECORD.exec(line) : null; return m !== null && failedOnAssertion(maskCaptured(Buffer.from(m[5]!, "base64").toString("utf8"))); };
/** How a step was started, as the helper saw it just before (its START line). `hash` is the git hash of the file's bytes then, "-" for a link, a folder or a file it could not read. */
interface StepStart { type: string; found: string; input: boolean; env: string; files: { i: number; path: string; hash: string }[] }
/** What a starting program is measured against: the copy the script ran in, the environment Loki gave it (its PATH and the sum _lenv makes of it), when the run began (null: not known) and the files the change edits. */
interface StartFacts { repoDir: string; baseSha: string; root: string; path: string; env: string; since: number | null; changed: readonly string[] }
/** Where in a command the test runner's own command begins behind the program that starts it, or -1. */
const packageExecutor = (word: string, next?: string): boolean => /^(?:npx|bunx)$/.test(word) || /^(?:npm|pnpm|yarn)$/.test(word) && /^(?:exec|dlx)$/.test(next ?? "");
export function runnerAt(argv: readonly string[]): number {
  const lead = argv.length - leadWords([...argv]).length;
  if (packageExecutor(basename(argv[lead] ?? ""), argv[lead + 1])) return lead;
  for (let j = lead + 1; j < argv.length; j++) {
    const word = basename(argv[j]!);
    // Validate the package executor on PATH. Its subcommand is an argument, often installed only
    // in the project's dependency folder. Never insert another command or retry the original.
    if (packageExecutor(word, argv[j + 1]) || /^(?:node|tsx|ts-node|python3?|bun|deno)$/.test(word)) return j;
    if (TEST_RUN.exec([word, ...argv.slice(j + 1)].join(" "))?.index === 0) return j;
  }
  return -1;
}
/** Why the program that starts a step does not count, or null when it does. It counts when neither the session that wrote the check nor the change can have written it: a program on the PATH Loki gave the script, outside the
 *  checkout and older than the run, or a file of the repository with the bytes of the base commit that names no file the change edits. The runner's own command follows it, and each word before that is a plain word, an option, or such a
 *  file. No name of a launcher and no language is known here: program text has a quote, a bracket, a space or a file nobody had before, and any of those is refused. */
function whyNoStart(ran: RanCommand | undefined, f: StartFacts): string | null {
  const NEW = "the program that starts the check, or a file it is given, was not there as it is before the check and the change were written", TEXT = "the program that starts the check is text the check itself holds", ENV = "the proof script changes the environment of the program that starts the check";
  if (!ran?.start) return "Loki has no record of how the check was started";
  const { argv, start } = ran, lead = argv.length - leadWords([...argv]).length, at = runnerAt(argv);
  if (start.type !== "file" && !(start.type === "builtin" && lead > 0)) return start.type === "" ? NEW : TEXT;
  if (at < 0) return "Loki does not know the program that starts the check, and no command of a test runner follows it";
  if (start.input) return "the program that starts the check is handed input, which may be its text";
  if (start.env !== f.env || argv.slice(0, lead).some((w) => w.includes("="))) return ENV;
  if (READERS.test(basename(argv[lead]!))) return "the program before the test runner's command reads files and starts nothing";
  const within = (root: string, p: string): string | null => { const rel = relative(root, p); return rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : rel; };
  const real = (() => { try { return realpathSync(f.repoDir); } catch { return f.repoDir; } })(), old = (p: string): boolean => { // outside the checkout, and there before the run
    try { const to = realpathSync(p); return f.since !== null && [p, to].every((x) => within(f.root, x) === null && within(real, x) === null) && statSync(to).isFile() && Math.max(statSync(to).ctimeMs, lstatSync(p).ctimeMs) < f.since; } catch { return false; } };
  const stood = (x: { path: string; hash: string }): boolean => {
    const rel = within(f.root, x.path); if (rel === null) return old(x.path);
    if (x.hash === "-" || gitOut(f.repoDir, ["rev-parse", "--verify", "-q", `${f.baseSha}:${rel}`])?.trim() !== x.hash) return false;
    const text = gitOut(f.repoDir, ["cat-file", "blob", `${f.baseSha}:${rel}`]); if (text === null) return false;
    const words = new Set(text.split(/[^\w-]+/)); return !f.changed.some((c) => text.includes(basename(c)) || words.has(basename(c).replace(/\.[^.]*$/, "")));
  };
  const onPath = (name: string): string | null => { for (const d of f.path.split(":")) { const p = join(isAbsolute(d) ? d : join(ran.cwd, d), name); try { if (statSync(p).isFile() && (statSync(p).mode & 0o111) !== 0) return p; } catch { /* not in this folder */ } } return null; };
  const named = (i: number): StepStart["files"] => start.files.filter((x) => x.i === i);
  for (const i of new Set([0, lead, at])) { // the programs themselves
    if (i === 0 && start.type === "builtin") continue;
    if (argv[i]!.includes("/")) { if (!named(i).some(stood)) return NEW; continue; }
    const p = i === 0 ? start.found : onPath(argv[i]!); if (!p || !old(p)) return NEW;
  }
  for (let i = lead + 1; i <= at; i++) {
    const w = argv[i]!; if (i < at && !/^(?:-{0,2}[A-Za-z0-9][\w.:,-]*(?:=[\w.:,-]+)?|--)$/.test(w) && !(/^[\w.:,=\/-]+$/.test(w) && named(i).length > 0)) return TEXT;
    if (!named(i).every(stood)) return NEW; // a runner's name that is also a file here may be read as one
  }
  return null;
}
/** When the run began, in ms: a program outside the checkout that is newer may be one a session put there. Not known for a run that goes on from an earlier attempt. */
function runBegan(runDir: string): number | null {
  if (existsSync(join(runDir, "continue.json"))) return null;
  const at = [() => statSync(runDir).birthtimeMs, () => statSync(join(runDir, "baseline.json")).mtimeMs].flatMap((g) => { try { const n = g(); return n > 0 ? [n] : []; } catch { return []; } });
  return at.length > 0 ? Math.min(...at) : null;
}
export const proofChecks = (out: string, token: string, repoDir?: string, fns?: ScriptFunctions, opts: { more?: boolean; scratch?: string } = {}): ProofCheck[] => { const more = opts.more ? moreLines(out, token) : [], ran = repoDir || opts.more ? ranCommands(out, token, repoDir) : []; return proofLines(out, token).map((c, i) => ({ ...(!c.ok && opts.more ? { asserted: ranAsserted(ran[i]?.line) } : {}), ...(!c.ok && repoDir ? saysPassed(ran[i]?.line, repoDir) : {}), item: c.item, what: checkKey(c.text), ok: c.ok, ...(repoDir && ran[i] ? { invocation: recordedInvocation(ran[i]!, repoDir, opts.scratch).invocation } : {}), ...(c.ok && repoDir ? ((kind: StepKind) => ({ ...(kind !== "inert" ? { real: true as const, cmd: checkCmd(c.text, fns) } : {}), kind }))(stepKind(c.text, repoDir, fns)) : {}), ...(!c.ok && more[i] !== undefined ? { more: more[i] } : {}), ...(c.ok ? {} : { exit: Number(/ \| exit (\d+)(?: \||$)/.exec(c.text)?.[1] ?? NaN), out: c.text.split(" | cmd: ").slice(1).join(" | cmd: "), printed: (() => { const t = c.text.split(" | cmd: ").slice(1).join(" | cmd: "), i = t.indexOf("| "); return i < 0 ? "" : t.slice(i + 2).trim(); })() }) })); };
const MAX_SCRIPT_BYTES = 200_000, TAIL_CHARS = 8000;
/** Seconds Loki gives its own re-run (LOKI_E10_PROOF_RERUN_S overrides). */
export const proofRerunS = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env["LOKI_E10_PROOF_RERUN_S"]); return n > 0 ? n : defaultBudgetsOn(env) ? 600 : Infinity; }; // NO-DEFAULT-BUDGET: no limit unless set (shell.run's silence guard ends a silent proof)
/** How many times Loki hands a failing re-run back to the session before sealing (LOKI_E10_PROOF_LOOP_MAX; 0 only reports). NO-LIMITS (#827): unset, 3 only
 *  with LOKI_E10_DEFAULT_BUDGETS=1; otherwise no count (Infinity) and the loop ends on the measured rule, noProgressRounds() hand-backs in a row with the
 *  proof failing no fewer checks (stages/implement.ts proofStill). */
export const proofLoopMax = (env: NodeJS.ProcessEnv = process.env): number => { const v = (env["LOKI_E10_PROOF_LOOP_MAX"] ?? "").trim(), n = Number(v); return v !== "" && Number.isInteger(n) && n >= 0 ? n : defaultBudgetsOn(env) ? 3 : Infinity; };
/** On by default; LOKI_E10_PROOF_RERUN=0 opts out (the label then rests on the session's own description again). */
export const proofRerunOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_RERUN"] ?? "").trim());

const MASKED_NOTE = /\n# Loki masked \d+ values? that looks? like (?:a secret|secrets); a check that needs one reads it from the environment\n$/;
/** The proof script as Loki keeps and runs it: no provider token or key block typed into it stays. When something was masked its last line says so (a
 *  trailing comment moves no statement). Every hash, run and label is worked out from this kept copy. A second pass changes nothing. */
function maskScript(text: string): string {
  const masked = maskKeptScript(text); if (masked === text) return text;
  const count = (s: string): number => s.split("[REDACTED").length - 1, n = Math.max(1, count(masked) - count(text)), body = masked.replace(MASKED_NOTE, "\n");
  return `${body}${body.endsWith("\n") ? "" : "\n"}# Loki masked ${n === 1 ? "1 value that looks like a secret" : `${n} values that look like secrets`}; a check that needs one reads it from the environment\n`;
}
/** CONTINUE-FIX (a two-finding fix run paid a fresh 16-minute proof session to write the same proof again): a fix run (continue.json `continues.fix_run`)
 *  puts the previous attempt's kept proof script, with the setup files kept beside it, in this run's folder and the prover's scratch, but only when the
 *  script's bytes still hash to the sha256 that attempt's own proof re-run recorded (proof-rerun.json `script`). Loki then runs it against the new head
 *  exactly as it runs a script a prover wrote; seal runs it again as it always does. Returns the attempt it came from, or null (the prover writes anew): also
 *  for a script or setup file an older Loki kept with a secret in it, which is never copied on. outside: that attempt recorded that a session that did not
 *  write the change wrote these bytes, and this run records it too, for the attempt after it. */
export function reusePriorProof(runDir: string, scratchDir: string): { from: string; sha256: string; outside?: true } | null {
  try {
    const c = (JSON.parse(readFileSync(join(runDir, "continue.json"), "utf8")) as { continues?: { run_id?: unknown; fix_run?: unknown; proof?: { path?: unknown; sha256?: unknown } } }).continues;
    const from = c?.run_id, path = c?.proof?.path, sha = c?.proof?.sha256;
    if (typeof from !== "string" || typeof path !== "string" || typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) return null;
    const folder = basename(dirname(path)); // the run's own folder in an older Loki, else its withheld files
    if (basename(path) !== PROOF_SCRIPT || (folder !== from && !folder.startsWith(`${from}.`))) return null; // only the kept script of the attempt it names
    const bytes = readFileSync(path); if (bytes.length === 0 || bytes.length > MAX_SCRIPT_BYTES || createHash("sha256").update(bytes).digest("hex") !== sha) return null;
    const raw = (s: string): boolean => maskKeptScript(s) !== s, setup = join(dirname(path), SETUP_FILE);
    if (raw(bytes.toString("utf8")) || (existsSync(setup) && raw(readFileSync(setup, "utf8")))) return null;
    const kept = withheldDir(runDir);
    for (const d of [kept, scratchDir]) writeFileSync(join(d, PROOF_SCRIPT), bytes, { mode: 0o700 });
    for (const f of [...HANDED, PROBE_SCRIPT]) { try { const su = join(dirname(path), f); if (existsSync(su)) for (const d of [kept, scratchDir]) copyFileSync(su, join(d, f)); } catch { /* a script that needs it says so */ } }
    const outside = inStore(path) && proverShaIn(dirname(path)) === sha; if (outside) noteProverScript(runDir);
    return { from, sha256: sha, ...(outside ? { outside: true as const } : {}) };
  } catch { return null; }
}
/** Beside the kept script: the sha256 of the one a separate prover session wrote. It lies in the store no session can open; a script with other bytes, or with no record, has no known author. */
const PROVER_RECORD = "proof-author.json";
const proverShaIn = (dir: string): string | null => { try { const r = JSON.parse(readFileSync(join(dir, PROVER_RECORD), "utf8")) as { prover?: unknown }; return typeof r.prover === "string" ? r.prover : null; } catch { return null; } };
export function noteProverScript(runDir: string): void {
  try { writeFileSync(withheldPath(runDir, PROVER_RECORD), `${JSON.stringify({ prover: createHash("sha256").update(readFileSync(withheldPath(runDir, PROOF_SCRIPT))).digest("hex") })}\n`, { mode: 0o600 }); } catch { /* no record: a later attempt has a prover write its own */ }
}
/** A reused script that could not be run at all (refused, or no check line and no exit 0): the run writes its proof anew. A failing check is a real result. */
export const reusedProofDidNotStart = (pr: ProofRerun | null): boolean => !pr || !!pr.refused || (pr.proved + pr.failed === 0 && pr.exit !== 0);

/** Copies the session's proof script out of its scratch directory, before the scratch is removed, to the run's withheld files, where no build session can
 *  open it. True when a script was kept. */
export function keepProofScript(scratchDir: string, runDir: string): boolean {
  try {
    const src = join(scratchDir, PROOF_SCRIPT);
    if (!existsSync(src)) return false;
    const st = lstatSync(src);
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > MAX_SCRIPT_BYTES) return false;
    // A session often writes its own scratch path as a literal (". /private/tmp/lk-AbC/loki-check.sh"). That directory is gone when Loki runs the script in a
    // new one, so the kept copy names the directory by its variable instead: the same script then runs anywhere.
    const real = (() => { try { return realpathSync(scratchDir); } catch { return scratchDir; } })(), names = [...new Set([real, scratchDir, real.replace(/^\/private\//, "/")])].filter((d) => d.length > 5).sort((a, b) => b.length - a.length);
    let text = readFileSync(src, "utf8"); for (const d of names) text = text.split(d).join("${LOKI_SCRATCH}");
    const kept = withheldDir(runDir);
    writeFileSync(join(kept, PROOF_SCRIPT), maskScript(text), { mode: 0o700 });
    const probe = join(scratchDir, PROBE_SCRIPT);
    if (existsSync(probe) && statSync(probe).isFile() && statSync(probe).size <= MAX_SCRIPT_BYTES) { let p = readFileSync(probe, "utf8"); for (const d of names) p = p.split(d).join("${LOKI_SCRATCH}"); writeFileSync(join(kept, PROBE_SCRIPT), maskScript(p), { mode: 0o700 }); }
    // The setup Loki handed the session from the repo card ($LOKI_SCRATCH/loki-setup.sh): a proof script may source it, so it is kept beside the script and
    // put back in Loki's own scratch for the re-run. Without it a script built on that setup was "blocked" in every round of Loki's run.
    // Never the hostile rows: only Loki writes them, and a copy from the scratch (older, or the session's own) would drop what a reviewer asked for.
    for (const f of HANDED.filter((x) => x !== HOSTILE_ROWS)) { try { const su = join(scratchDir, f); if (existsSync(su) && statSync(su).size <= MAX_SCRIPT_BYTES) { let t = readFileSync(su, "utf8"); if (f === SETUP_FILE) { for (const d of names) t = t.split(d).join("${LOKI_SCRATCH}"); t = maskKeptScript(t); } writeFileSync(join(kept, f), t, { mode: 0o700 }); } } catch { /* the re-run then reports the missing file */ } } // the fix patch is kept byte for byte: a path swap inside a diff would stop it applying
    return true;
  } catch { return false; }
}

/** Why a proof script is not run at all, or null. The result marker reaches the script (the check functions run inside it), so a script that reads the
 *  marker, prints a result line by hand or redefines a check function could have a line counted that no check produced. Loki refuses such a script
 *  before running it and says why, so the session rewrites it. This catches the plain forms only; it is a guard, not a proof that every check is meaningful. */
export function proofScriptRefusal(text: string): string | null {
  const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  // The only forgery is a PROVED result line that no check produced. A script may read its own result lines, print a summary that carries the marker, set a
  // default for LOKI_PROOF_TOKEN, or report a failure through _lp FAILED: three Haiku runs did one of those and earlier forms of this guard refused them in
  // every round. Refused: a line that writes "LOKI-PROOF ... PROVED" itself, or calls _lp PROVED directly.
  // The countable shape is exactly "LOKI-PROOF <marker> PROVED <n>": PROVED as the third word. A summary such as "LOKI-PROOF SUMMARY: all items PROVED" is
  // not that shape and is allowed (a fourth Haiku run was refused in every round for printing it). The refusal quotes the line so the session can fix it.
  const lines = text.split("\n"), at = (re: RegExp): string | null => { const n = lines.findIndex((l) => !/^\s*#/.test(l) && re.test(l)); return n < 0 ? null : ` (line ${n + 1}: ${lines[n]!.trim().slice(0, 120)})`; };
  const printed = at(/(^|[\s;&|(])(echo|printf|print|tee|cat)\b.*LOKI-PROOF\s+\S+\s+(?:PROVED|RAN|CALL|START)\s+\S/);
  const forged = at(/(^|[\s;&|(])(echo|printf|print|tee|cat)\b.*LOKI-PROOF\s+\S+\s+MEASURE(?:-CMD)?\s+\S/) ?? at(/(^|[\s;&|({])_lp\s+["']?MEASURE\b/);
  if (forged) return `the proof script prints a "LOKI-PROOF <marker> MEASURE <n>" line itself${forged}; a value counts only when loki_measure prints it`;
  if (printed) return `the proof script prints a "LOKI-PROOF <marker> PROVED <n>" result line itself${printed}; a pass counts only when loki_http or loki_cmd print it. A summary line is fine if it does not have that shape`;
  const direct = at(/(^|[\s;&|({])_lp\s+["']?PROVED\b/);
  if (direct) return `the proof script calls _lp PROVED directly${direct}; a pass counts only when loki_http or loki_cmd made the check. Use loki_cmd with the command that shows it`;
  if (/(^|[\s;&|({])(function\s+)?(loki_http|loki_cmd|loki_measure|loki_hostile|loki_call|loki_value|_lp|_lcall)\s*\(\s*\)/.test(code)) return "the proof script redefines loki_http, loki_cmd, loki_measure, loki_hostile or _lp; source loki-check.sh and use its functions unchanged";
  return null;
}
/** RUN-FILES (#739): the run folder of Loki's own re-run (the empty directory the script gets) is inside the scratch, which is removed after the run, so a
 *  log the script left there (server.log) was gone with it. Before the removal the text files in it are kept beside the kept script:
 *  regular files only (no link is followed), at most 40 files, 64 KB each (the end of a longer file, where a log's failure is) and 1 MB in all, four
 *  levels deep, never node_modules or .git, masked as run output (maskOutbound). A script that builds the product inside its folder leaves a source tree
 *  there, so the files are ranked before the caps apply: shallowest first (a log sits at the top, beside the product's folder), then the newest. Each
 *  re-run replaces the folder, so it always holds the last run's files. Returns the kept paths, relative to the folder. */
export const PROOF_RUN_FILES = "proof-run-files";
const KEEP_FILES = 40, KEEP_FILE_BYTES = 64_000, KEEP_TOTAL_BYTES = 1_000_000, KEEP_SCAN = 5000;
export function keepRunFiles(from: string, to: string): string[] {
  try { rmSync(to, { recursive: true, force: true }); } catch { /* the folder is written again below */ }
  const found: { p: string; r: string; depth: number; size: number; mtime: number }[] = []; let seen = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > KEEP_SCAN) return;
      const p = join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < 4 && e.name !== "node_modules" && e.name !== ".git") walk(p, r, depth + 1); continue; }
      if (!e.isFile()) continue;
      try { const st = statSync(p); if (st.size > 0) found.push({ p, r, depth, size: st.size, mtime: st.mtimeMs }); } catch { /* an unreadable file is left out */ }
    }
  };
  walk(from, "", 1);
  found.sort((a, b) => a.depth - b.depth || b.mtime - a.mtime || (a.r < b.r ? -1 : 1));
  const tail = (p: string, size: number): Buffer | null => { const n = Math.min(size, KEEP_FILE_BYTES), b = Buffer.alloc(n), fd = openSync(p, "r"); try { readSync(fd, b, 0, n, size - n); } finally { closeSync(fd); } return b.includes(0) ? null : b; }; // a NUL byte: not a text file
  const kept: string[] = []; let total = 0;
  for (const f of found) {
    if (kept.length >= KEEP_FILES || total >= KEEP_TOTAL_BYTES) break;
    try {
      const b = tail(f.p, f.size); if (!b) continue;
      const part = b.subarray(Math.max(0, b.length - (KEEP_TOTAL_BYTES - total)));
      mkdirSync(dirname(join(to, f.r)), { recursive: true, mode: 0o700 }); writeFileSync(join(to, f.r), maskOutbound(part.toString("utf8")), { mode: 0o600 });
      kept.push(f.r); total += part.length;
    } catch { /* an unreadable file is left out */ }
  }
  return kept;
}
export interface ProofRerun { /** The reviewer's hostile rows this run was given (#689). */ rows?: string; facts?:{ repo: string; base: string }; refused?: string; exit: number | null; seconds: number; proved: number; failed: number; tail: string; script_chars: number; stopped: number; left: number; lines: Record<string, ItemTally>; checks?: ProofCheck[]; restored?: string[]; dropped?: string[]; reused?: true; measured_at?: string; /** RUN-SPEED: checks of this run that could not run on this machine (notRunNames) or that the hang watch stopped (NOTRUN lines); counted here and never in `failed`; absent when none */ not_run?: number; not_run_names?: string[]; /** how many of not_run are steps the hang watch stopped */ not_run_hung?: number; measures?: Measure[]; gauges?: Gauge[] }
/** The masked form of what a proof run printed or logged: the only form that exists after this. Cut at the helper's own `LOKI-PROOF <token> ` prefix, so the run
 *  token never reads as a secret and a key block cut short cannot swallow the next result line. A RAN or START line is numbers and base64, left as written: each of its
 *  fields is masked where it is decoded (proofTestRuns). */
export const maskKept = (s: string, token: string): string => s.split(new RegExp(`(LOKI-PROOF ${token} (?:(?:RAN|CALL|START) [^\\n]*)?)`)).map((part, i) => { if (i % 2) return part; const end = /\n*$/.exec(part)![0]; return maskCaptured(part.slice(0, part.length - end.length)) + end; }).join("");
/** A run's output as text: colour codes taken out first, then the other control characters replaced (a broken escape code would stay readable as "[2m"). */
const plain = (s: string): string => stripAnsi(s.replace(/\r/g, " ")).replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ");
/** One run of a proof script by Loki: a new scratch directory, the helper with a token that exists only in this run, an empty directory as the argument,
 *  the user's own database settings blanked, and the ownership cleanup afterwards. `plan` gets the scratch directory and names the script and where it runs
 *  (null: nothing is run). Null when no scratch directory could be made. Never throws. */
async function runProofScript(env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, runDir: string, plan: (scratchDir: string) => Promise<{ script: string; cwd: string; extra?: Record<string, string>; limitS?: number; after?: () => void; keepFiles?: true; /** also sum the environment the script was given (whyNoStart) */ sumEnv?: true } | null>): Promise<{ given?: { path: string; env: string }; ran: boolean; exit: number | null; timedOut: boolean; seconds: number; text: string; stdout: string; stderr: string; results: string; token: string; stopped: number; left: number } | null> {
  let scratch: ReturnType<typeof createSessionScratch>;
  try { scratch = createSessionScratch(); } catch { return null; }
  const blank: Record<string, string> = {}; for (const k of Object.keys(env)) if (CONNECTION_ENV.test(k)) blank[k] = ""; // the re-run never sees the user's own database settings either
  const token = randomBytes(8).toString("hex"); writeProofKit(scratch.dir, null); // Loki's own copy of the helper and a token that exists only in this run
  let given: { path: string; env: string } | undefined, exit: number | null = null, out = "", stdout = "", stderr = "", ran = false, timedOut = false, seconds = 0, after: (() => void) | undefined, keepFiles = false, planned: Record<string, string> | undefined; const resultLog = join(scratch.dir, "loki-proof-results.log"); // the helper appends every result to the file: a script that sent its checks' output to a log or to /dev/null (one did, and 16 passing checks counted as 0) is still counted
  try {
    const p = await plan(scratch.dir); planned = p?.extra; after = p?.after; keepFiles = p?.keepFiles === true;
    if (p) {
      for (const f of HANDED) { try { const su = withheldFile(runDir, f); if (existsSync(su)) copyFileSync(su, join(scratch.dir, f)); } catch { /* a script that needs it says so */ } } // what Loki handed the session (the card's setup, and the setup fix when the setup check found one)
      const emptyDir = join(scratch.dir, "run"); mkdirSync(emptyDir, { mode: 0o700 }); // the script's argument is an EMPTY directory: the scratch itself holds Loki's helper, and a script that checks for emptiness refused it
      const t0 = Date.now(); ran = true;
      const scriptEnv = { ...blank, ...cardPathEnv(runDir, env), ...scratchSessionEnv(scratch), LOKI_GAUGE_RUNS: String(gaugeRuns(env)), ...(p.extra ?? {}), LOKI_PROOF_TOKEN: token, LOKI_PROOF_LOG: resultLog };
      try { const r = await run(withScratchMarker(scratch, ["bash", p.script, emptyDir]), { check: true, cwd: p.cwd, timeoutMs: (p.limitS ?? proofRerunS(env)) * 1000, group: true, hangWatchS: 2 * hangWatchS(env), signal, env: scriptEnv }); exit = r.exitCode; timedOut = r.timedOut === true; stdout = r.stdout; stderr = r.stderr; out = `${r.stdout}\n${r.stderr}`; }
      finally { seconds = Math.round((Date.now() - t0) / 1000); } // #713: withScratchMarker hands the script the run's marker, kept by a daemon that leaves the group and drops the nonce
      if (p.sumEnv) { writeProofKit(scratch.dir, null); const e = await run(withScratchMarker(scratch, ["bash", "-c", '. "$1"; _lenv', "loki", join(scratch.dir, PROOF_HELPER)]), { check: true, cwd: p.cwd, timeoutMs: 20_000, signal, env: scriptEnv }); if (e.exitCode === 0) given = { path: ({ ...process.env, ...scriptEnv } as NodeJS.ProcessEnv)["PATH"] ?? "", env: e.stdout.trim() }; }
    }
  } catch (e) { out = `Loki's re-run did not complete: ${(e as Error).message}`; }
  let logged = ""; try { logged = plain(readFileSync(resultLog, "utf8")); } catch { /* no result file: the output alone is counted */ }
  if (ran && keepFiles) try { keepRunFiles(join(scratch.dir, "run"), withheldPath(runDir, PROOF_RUN_FILES)); } catch { /* the logs are evidence only */ } // RUN-FILES (#739): before the scratch is removed
  try { after?.(); } catch { /* what the plan could not undo is left to the scratch cleanup */ }
  const clean = cleanupSessionScratch(scratch);
  const root = planned?.["LOKI_REPO"], judged = [plain(out), logged].map((t) => judgedCalls(t, token, root)), text = maskKept(judged[0]!.text, token); logged = maskKept(judged[1]!.text, token);
  if (exit === 0 && judged.some((j) => j.failed)) exit = 1; // the script never judges a value, so it cannot say that one of Loki's own steps failed
  return { ...(given ? { given } : {}), ran, exit, timedOut, seconds, text, stdout: maskKept(plain(stdout), token), stderr: maskKept(plain(stderr), token), results: proofLines(logged, token).length || notRunLines(logged, token).length || measureLines(logged, token).length || logged.includes(`LOKI-PROOF ${token} CALL `) ? logged : text, token, stopped: clean.stopped.length, left: clean.left.length };
}
/** Runs a copy of the kept script once, from the repository root, in a new scratch directory that the same ownership cleanup stops and removes afterwards. The copy
 *  lies there beside the helper, as it did where it was written, and a container is given that directory.
 *  Null when no script was kept or the re-run is off. Never throws. */
export async function rerunProof(repoDir: string, runDir: string, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<ProofRerun | null> {
  const script = withheldFile(runDir, PROOF_SCRIPT);
  if (!proofRerunOn(env) || !existsSync(script)) return null;
  let scriptChars = 0, refusal: string | null = null, fns: ScriptFunctions | undefined; try { const t = readFileSync(script, "utf8"); scriptChars = t.length; refusal = proofScriptRefusal(t); if (fnStepsOn(env)) fns = scriptFunctions(t); } catch { return null; }
  if (refusal) return { refused: refusal, exit: null, seconds: 0, proved: 0, failed: 0, tail: `Loki did not run this proof script: ${refusal}.`, script_chars: scriptChars, stopped: 0, left: 0, lines: {} };
  const rows = rowsText(runDir); // read before the run: a review beside it may add rows this run never sees
  let scratch = "", restored: string[] = []; const r = await withTrackedRestored(repoDir, () => runProofScript(env, signal, runDir, async (dir) => { scratch = dir; copyFileSync(script, join(dir, PROOF_SCRIPT)); return { script: join(dir, PROOF_SCRIPT), cwd: repoDir, extra: { LOKI_REPO: repoDir }, keepFiles: true }; }), (p) => { restored = p; noteHarnessRestored(runDir, p); }, env);
  if (!r) return { exit: null, seconds: 0, proved: 0, failed: 0, tail: "Loki could not create a scratch directory for its own re-run", script_chars: scriptChars, stopped: 0, left: 0, lines: {} };
  const lines = tallyProof(r.results, r.token, repoDir, fns), vals = Object.values(lines); // from the result file when it has lines, else from the output
  const out: ProofRerun = { ...(rows ? { rows } : {}), exit: r.exit, seconds: r.seconds, proved: vals.reduce((a, v) => a + v.proved, 0), failed: vals.reduce((a, v) => a + v.failed, 0), tail: r.text.replace(new RegExp(`LOKI-PROOF ${r.token} `, "g"), "").slice(-TAIL_CHARS), script_chars: scriptChars, stopped: r.stopped, left: r.left, lines, checks: proofChecks(r.results, r.token, repoDir, fns, { scratch }), ...(restored.length ? { restored } : {}), ...(() => { const f = recordedBase(repoDir, runDir); return f ? { facts: f } : {}; })(), ...(() => { const d = Object.values(lines).flatMap((v) => (v.inert && v.first_inert ? [v.first_inert.slice(0, 160)] : [])).slice(0, 20); return d.length ? { dropped: d } : {}; })() };
  const sha = env.LOKI_E10_SPEC_SHA256;
  if (sha && out.facts && out.checks) {
    const examples = specSnapshot(runDir, sha)?.criteria.map(exampleOf);
    if (examples?.some(Boolean)) {
      const runs = ranCommands(r.results, r.token, repoDir);
      let paths: string[] = [];
      try { paths = changedFiles(repoDir, out.facts.base); } catch { /* no product identity, no claim */ }
      const changed = new Set(paths);
      for (const [i, c] of out.checks.entries()) {
        const example = examples[Number(c.item) - 1], step = runs[i];
        if (example && c.ok && c.real && step && bindsExample(example, step, repoDir, changed)) c.example_spec = sha;
      }
    }
  }
  { const measures = measureLines(r.results, r.token); if (measures.length) out.measures = measures; }
  { const hung = r.timedOut || signal?.aborted ? [] : notRunLines(r.results, r.token).map((c) => (c.text.split(" | stopped: ")[0] ?? "").slice(0, 80)), nr = r.timedOut || signal?.aborted ? [] : notRunNames(out.checks ?? [], r.text); if (nr.length + hung.length) { out.not_run = nr.length + hung.length; out.not_run_names = [...new Set([...nr, ...hung])]; if (hung.length) out.not_run_hung = hung.length; } } // RUN-SPEED; HUNG-NOT-SLOW: a stopped step is counted here, never as failed
  if (!r.timedOut && !signal?.aborted) saveRerun(repoDir, runDir, out, proofTestRuns(r.results, r.token, repoDir)); // a run that was cut is no result of this tree
  return out;
}
const RERUN_CACHE = "proof-rerun.json";
/** An interrupted repair can leave the same tree with different services or generated state. Keep the script and journal, and start a fresh measurement. */
export function discardRepairMeasurements(runDir: string): void {
  const store = withheldAt(runDir);
  if (store !== null) {
    const prefix = basename(resolve(runDir)).replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+/, "").slice(0, 120) || "run";
    const name = basename(store);
    if (!name.startsWith(prefix + ".") || !/^[a-f0-9]{8}$/.test(name.slice(prefix.length + 1)) ||
        realpathSync(store) !== join(realpathSync(join(blindRoot(), "runs")), name))
      throw new Error("The withheld measurements could not be bound to this run. Resume was refused.");
  }
  for (const dir of new Set(store === null ? [runDir] : [runDir, store]))
    for (const file of [RERUN_CACHE, BASE_CACHE, "neighbours.json", CHECK_RECORDS_FILE])
      rmSync(join(dir, file), { force: true });
}
/** Rerun older proof and base records. Version 5 keeps Python observations before their tracebacks in the combined output. */
const KEPT_V = 8; // Recheck limits, fixed operands, owner inputs and the own-call rule on resume.
/** The bytes of the script alone: a later attempt reuses the script only when they still hash to this (reusePriorProof, issues_run.ts priorProof). */
const scriptSha = (runDir: string): string => createHash("sha256").update(readFileSync(withheldFile(runDir, PROOF_SCRIPT))).digest("hex");
/** The hostile rows a reviewer asked for so far (#689), "" when there are none: a result measured without them does not stand, on the change or on the base. */
const rowsText = (runDir: string): string => { try { return readFileSync(withheldFile(runDir, HOSTILE_ROWS), "utf8"); } catch { return ""; } };
/** Loki's last own run of the kept script, with the tree and the script it was measured on, and one check record per test file a step of it ran. */
export function saveRerun(repoDir: string, runDir: string, r: ProofRerun, tests: readonly ProofTestRun[] = []): void {
  try {
    const tree = resultTree(repoDir), at = new Date().toISOString(); if (!tree || r.exit === null || r.refused) return;
    writeFileSync(withheldPath(runDir, RERUN_CACHE), JSON.stringify({ v: KEPT_V, tree, script: scriptSha(runDir), rows: r.rows ?? "", at, result: r, vars: Object.fromEntries(tests.map((t) => [t.path, t.vars])) }), { mode: 0o600 });
    for (const t of tests) if (t.n > 0) saveCheck(runDir, { v: 1, ...testKey(tree, t.command, t.cwd), ...(t.argv ? { argv: t.argv } : {}), name: t.path, by: "proof", result: "pass", n: t.n, seconds: null, at });
  } catch { /* no record: the next caller runs the script */ }
}
/** THE proof result of this tree, green or red, when the script did not change either; null: nobody ran it here yet. */
export function cachedRerun(repoDir: string, runDir: string): ProofRerun | null {
  try {
    const c = JSON.parse(readFileSync(withheldFile(runDir, RERUN_CACHE), "utf8")) as { v?: number; tree?: string; script?: string; rows?: string; at?: string; result?: ProofRerun };
    return c.v === KEPT_V && c.tree && c.result && c.tree === resultTree(repoDir) && c.script === scriptSha(runDir) && (c.rows ?? "") === rowsText(runDir) ? { ...c.result, reused: true, ...(c.at ? { measured_at: c.at } : {}) } : null;
  } catch { return null; }
}
/** The variables a step of this tree's proof set for a test file. */
function proofVars(runDir: string, tree: string, path: string): Record<string, string> {
  try { const c = JSON.parse(readFileSync(withheldFile(runDir, RERUN_CACHE), "utf8")) as { tree?: string; vars?: Record<string, Record<string, string>> }; return c.tree === tree ? c.vars?.[path] ?? {} : {}; } catch { return {}; }
}

/** The variables of a record that name a database or a cache. A record verify kept whole (`check`) lists the run's whole environment, so none of its names is one Loki started. */
export const serviceVars = (r: CheckRecord): string[] => ("check" in r ? [] : r.vars.filter((v) => /DATABASE|POSTGRES|REDIS|^PG|^DB_|_DB_/.test(v)));
// ---- A TEST FILE'S OWN RESULT ----
// A test that needs a database skips itself when nobody gives it one, so verify reads "ran 0 tests" for a file the proof ran for real on the same tree. The
// proof's result for that file is read first, when the proof ran the whole file; with none, Loki starts the services the file asks for, sets the variables the
// proof gave it, and runs it once itself.
/** `n`: the tests that ran and passed when the step ran the whole file, else 0 (part of the file, or a failure): no result, only the `vars` it was given. */
export interface ProofTestRun { path: string; cwd: string; argv?: string[]; command: string; n: number; vars: Record<string, string> }
/** The flags that choose no tests: they change how a run prints, stops or loads. A step with any other flag (-t, -k, -run, --grep) is never read as the whole file. */
const WHOLE_FLAG = /^(?:-[qvsx]+|-r\w*|-race|-json|-count=\d+|--(?:quiet|verbose|silent|run|test|ci|bun|runInBand|forceExit|detectOpenHandles|coverage|no-[\w-]+|experimental-[\w-]+|(?:colou?rs?|reporters?|timeout|testTimeout|tb|cov|config|preload|import|require|loader|rootDir|rootdir|bail|maxfail)(?:=.*)?))$/;
/** The summary lines that say a runner left tests out, for the runners check_result.ts skipped does not count: bun, go -v, playwright, cargo, deno, rspec, minitest, phpunit, maven, and what jest and vitest call todo. */
export const PARTLY_RUN = /^\s*(?:[1-9]\d* (?:skip(?:ped)?|todo|filtered out)\b|--- SKIP)|^\s*(?:\[\w+\] )?(?:test result: |ok \| |Tests?:? |\d+ (?:examples?|runs), ).*(?:\b[1-9]\d* (?:skips|skipped|ignored|pending|todo|filtered out)\b|\b(?:Skipped|Incomplete): [1-9])/m;
/** The segments of a shell line, split at a newline, ;, | or & outside quotes. */
export function shellSegments(cmd: string): string[] {
  const segs: string[] = []; let cur = "", q = "";
  for (const ch of cmd) { if (q) { cur += ch; if (ch === q) q = ""; } else if (ch === "'" || ch === '"' || ch === "`") { q = ch; cur += ch; } else if (/[\n;|&]/.test(ch)) { segs.push(cur); cur = ""; } else cur += ch; }
  return [...segs, cur];
}
/** What may stand after the test in a step that only reads what its runner printed; with READERS. */
const PASSES_ON = /^(?:echo|printf|tee|sed|awk|cut|tr|sort|uniq|exit|true|false|rm)$/, SHELL_WORD = /^(?:|!|\{|\}|\(|\)|if|then|else|fi|do|done|\d+)$/;
/** The test file a RAN record ran: null unless the step's command names exactly one test file of the repository and does not only read it. `whole`: it ran
 *  the whole file. `passed`: the number of tests its runner printed as run with none failed and none left out, else 0. `other`: after the test the step ran
 *  or read something else than that output, so its exit code can be about the product. */
function ranTestFile(m: RegExpExecArray, repoDir: string): (ProofTestRun & { whole: boolean; passed: number; other: boolean }) | null {
  const un = (x: string): string => maskCaptured(Buffer.from(x, "base64").toString("utf8")), bare = (w: string): string => w.replace(/^["']+|["']+$/g, "");
  let root: string; try { root = realpathSync(repoDir); } catch { return null; }
  const raw = Buffer.from(m[4]!, "base64").toString("utf8"), clean = maskCaptured(raw);
  const words = clean.split("\0").slice(0, -1), out = un(m[5]!), hits: (ProofTestRun & { whole: boolean })[] = []; let at = un(m[3]!).replace(/\n$/, ""), exported: Record<string, string> = {}, other = false;
  // The helper already separated the arguments. Shell text and environment assignments can
  // identify a test, but a reconstructed command is never kept as executable argv.
  const direct = words.length > 0 && !SHELLS.test(basename(words[0]!)) && !/^(env|export)$/.test(basename(words[0]!)) && !SET_VAR.test(words[0]!);
  const exact = direct && raw === clean && !words.some((x) => /^(-[ce]|--eval|--command)$/.test(x)) ? invocation(root, at, words).argv : undefined;
  for (const seg of SHELLS.test(words[0] ?? "") && words[1] === "-c" ? shellSegments(words[2] ?? "") : [words.join(" ")]) {
    const set = { ...exported }; let rest = seg.trim().replace(/^(?:env|export)\s+(?:-u\s+\S+\s+)*/, "");
    for (let v = SET_VAR.exec(rest); v; v = SET_VAR.exec(rest)) { const value = bare(v[2]!); if (!/[$`]/.test(value) && redactSecrets(value) === value) set[v[1]!] = value; rest = rest.slice(v[0].length); }
    if (/^\s*export\s/.test(seg)) { exported = set; continue; }
    const w = direct ? words : rest.split(/\s+/).map(bare); if (w[0] === "cd" && w[1]) { at = resolve(at, w[1]); continue; }
    if (hits.length > 0) {
      const from = w.findIndex((x) => !SHELL_WORD.test(x)), head = w[from] ?? "", args = w.slice(from + 1).filter(Boolean);
      const inRepo = (x: string): boolean => { if (!/[./]/.test(x)) return false; try { return !relative(root, realpathSync(resolve(at, x))).startsWith(".."); } catch { return false; } };
      if (from >= 0 && ((!READERS.test(head) && !PASSES_ON.test(head)) || (/^(?:test|\[)$/.test(head) && args.some((x) => /^-[a-mo-y]$/i.test(x))) || args.some(inRepo))) other = true;
    }
    const whole = w.every((x, i) => !x.startsWith("-") || WHOLE_FLAG.test(x) || (x === "-m" && /^(?:pytest|unittest)$/.test(w[i + 1] ?? "")));
    for (const x of w) { let rel = ""; try { rel = relative(root, realpathSync(resolve(at, x))); } catch { continue; } if (rel && !rel.startsWith("..") && isTestFile(rel) && statSync(join(root, rel)).isFile()) hits.push({ path: rel, cwd: relative(root, realpathSync(at)) || ".", ...(exact ? { argv: exact } : {}), command: seg.replace(/\s*\d?>+\s*$/, "").trim(), n: 0, vars: set, whole }); }
  }
  if (hits.length !== 1 || READERS.test(hits[0]!.command.split(/\s+/)[0]!)) return null;
  const c = classifyCheck({ kind: "test", ok: true, cut: false, missing: false, out, path: hits[0]!.path });
  return { ...hits[0]!, other, passed: c.result === "pass" && !failedCount(out) && !skipped(out) && !PARTLY_RUN.test(stripAnsi(out)) ? c.n ?? 0 : 0 };
}
/** The test files Loki's own run of the proof ran: a step whose command names exactly one test file of the repository. It is the file's result only when the
 *  step ran the whole file, exited 0, and its test runner printed at least one test run, none failed and none left out. */
export function proofTestRuns(results: string, token: string, repoDir: string): ProofTestRun[] {
  return results.split("\n").flatMap((l) => {
    const m = RAN_RECORD.exec(l.trim()); if (!m || m[1] !== token) return [];
    const f = ranTestFile(m, repoDir); if (!f) return [];
    const { whole, passed, other: _other, ...one } = f;
    return [{ ...one, n: whole && m[2] === "0" ? passed : 0 }];
  });
}
const RAN_RECORD = /^LOKI-PROOF (\S+) RAN \d{1,3}: (\d+) (\S+) (\S+) ?(\S*)/;
const SET_VAR = /^([A-Za-z_]\w*)=('[^']*'|"[^"]*"|[^\s'"]*)(?:\s+|$)/;
/** The key of a test command: `env -u NAME` takes a name away and sets none. */
const testKey = (tree: string, command: string, cwd: string): ReturnType<typeof checkRecordKey> => checkRecordKey(tree, command.replace(/^env\s+((?:-u\s+\S+\s+)+)/, "env ").replace(/^env\s+(?![A-Za-z_]\w*=)/, ""), cwd);
/** The variables a test file reads that name a service, an address or a key somebody has to give it; the databases and Redis Loki can start are listed apart. */
const ENV_READ = /(?:process\.env(?:\.|\[\s*["'])|Bun\.env\.|environ(?:\.get\(\s*|\[\s*)["']|getenv\(\s*["']|ENV(?:\.fetch\(|\[)\s*["'])([A-Z][A-Z0-9_]*)/g;
const OPENS_PG = /(?:from|require\(|import)\s*["'(]?(?:pg|postgres|pg-promise|psycopg2?|asyncpg)\b/, OTHER_ADDRESS = /API|APP|BASE|WEB|SITE|HTTP|HOOK|CALLBACK|ORIGIN|ENDPOINT|PROXY|SERVER|SERVICE|MONGO|MYSQL|MARIA|AMQP|RABBIT|KAFKA|NATS|ELASTIC|SEARCH|S3|BUCKET/;
export function serviceNames(src: string): { postgres: string[]; redis: string[]; other: string[] } {
  const all = [...new Set([...src.matchAll(ENV_READ)].map((m) => m[1]!))].filter((n) => /_(?:URL|URI|DSN|HOST|PORT|KEY|TOKEN)$|^PG(?:HOST|PORT)$/.test(n)), can = all.filter((n) => /_(?:URL|URI|DSN)$|^(?:PG|REDIS_)(?:HOST|PORT)$/.test(n));
  // An address with a name of its own (ORDERS_ADMIN_URL) in a file that opens PostgreSQL itself is that PostgreSQL's, unless the name says it is another thing's.
  const redis = can.filter((n) => /REDIS/.test(n)), postgres = can.filter((n) => /DATABASE|POSTGRES|^PG|_DB_|^DB_/.test(n) || (OPENS_PG.test(src) && /_(?:URL|URI|DSN)$/.test(n) && !OTHER_ADDRESS.test(n) && !redis.includes(n)));
  return { postgres, redis, other: all.filter((n) => !postgres.includes(n) && !redis.includes(n)) };
}
/** A check that started its runner and ran no test (NO_TESTS_REASON), for a reason that is not Loki's own. */
export const ranNoTest = (c: { result?: unknown; reason?: unknown; owner?: unknown }): boolean => c.result === "not_run" && !c.owner && String(c.reason ?? "").startsWith(NO_TESTS_REASON);
/** The words that show a check lacked something this machine does not have. A reason with none of them is never called the machine's fault (seal.ts notRunCause). */
export const NOT_HERE = /not found on PATH|tool not found|could not be started|did not start on this machine|no runner of this repo|is not set here/;
/** Writes what testFileResult found onto the check and says so on the run's log. A failed assertion is the check's own failure only in a file the change
 *  added: in an older file nobody measured whether it failed before, so it stays open with the error it gave. */
export function settleCheck(ctx: Pick<RunContext, "emit"> & { repoDir?: string; baseSha?: string }, stage: StageName, c: { name?: unknown; result?: unknown; n?: unknown; reason?: unknown; first_error?: unknown }, r: { ran: CheckRecord | null; why: string }): void {
  const name = String(c.name), onBase = (): boolean => { try { safeGit(ctx.repoDir ?? "", ["cat-file", "-e", `${ctx.baseSha}:${r.ran!.name}`]); return true; } catch { return false; } };
  if (r.ran?.result === "pass") { c.result = "pass"; c.n = r.ran.n; delete c.reason; }
  else if (r.ran && /\bexpect\(|assert/i.test(r.why) && !onBase()) { c.result = "fail"; c.first_error = r.why; c.reason = r.why; delete c.n; }
  else if (r.why) c.reason = r.ran ? r.why : `${NO_TESTS_REASON}: ${r.why}`; else return;
  const d: ItemSettledData = { item: holdItemId(name), what: r.ran?.result === "pass" ? `${name} ran ${r.ran.by === "proof" ? "in Loki's own run of the proof" : `with what it asks for${r.ran.migrated ? `, on the tables \`${r.ran.migrated}\` made` : ""}`}: ${r.ran.n} passed` : `${name}: ${r.why}`, by: "check", settled: r.ran?.result === "pass", key: r.ran ? { tree: r.ran.tree, cwd: r.ran.cwd, command: r.ran.command, vars: r.ran.vars } : null }; ctx.emit("item.settled", stage, { ...d });
}
export interface UnrunTest { path: string; cmd: string; args: string[]; cwd: string }
/** THE one place that starts a database or a cache for a test: new and empty for this one command, with the variables that name it and those the proof gave the test
 *  (`given`), and stopped when the command ended, also when it was cut (runProofScript). Exit 97 and 98: PostgreSQL, Redis did not start. */
function runServed(runDir: string, need: ReturnType<typeof serviceNames>, given: Record<string, string>, t: Omit<UnrunTest, "path">, env: NodeJS.ProcessEnv, signal?: AbortSignal, o: { extra?: Record<string, string>; limitS?: number; first?: Migrate } = {}): ReturnType<typeof runProofScript> {
  const quote = (x: string): string => `'${x.replace(/'/g, "'\\''")}'`, m = o.first;
  const migrate = m ? [`_loki_migrate() { ( cd ${quote(m.dir)} && ${m.command} ) > "$1/migrate.log" 2>&1 </dev/null; }`, ...m.urls.map((n) => `export ${n}="$DATABASE_URL"`), // a value of the example file is given only when the first try names it, and only to the migrate command
    `_loki_migrate "$1" || ( ${Object.entries(m.example).map(([n, v]) => `if grep -qw ${n} "$1/migrate.log"; then export ${n}=${quote(v)}; fi; `).join("")}_loki_migrate "$1" ) || { grep -v '^[[:space:]]*$' "$1/migrate.log" | tail -n 5; exit 96; }`] : [];
  const script = [`. "$LOKI_SCRATCH/${PROOF_HELPER}"`, "trap loki_services_stop EXIT", ...Object.entries(given).map(([n, v]) => `export ${n}=${quote(v)}`), ...(need.postgres.length ? ['loki_pg_start "$1" || exit 97'] : []), ...(need.redis.length ? ['loki_redis_start "$1" || exit 98'] : []),
    ...need.postgres.filter((n) => !/^PG/.test(n)).map((n) => `export ${n}="$DATABASE_URL"`), ...need.redis.filter((n) => !/^REDIS_(HOST|PORT)$/.test(n)).map((n) => `export ${n}="$REDIS_URL"`), ...migrate, [t.cmd, ...t.args].map(quote).join(" ")].join("\n");
  return runProofScript(env, signal, runDir, async (dir) => { const f = join(dir, "test-with-services.sh"); writeFileSync(f, script, { mode: 0o700 }); return { script: f, cwd: t.cwd, extra: { ...PLAIN_OUT, CI: "1", ...o.extra }, ...(o.limitS ? { limitS: o.limitS } : {}) }; });
}
/** A database with no tables: PostgreSQL's own words for a relation or a schema that is not there. */
const NO_TABLES = /\brelation "[^"\n]+" does not exist|\bschema "[^"\n]+" does not exist|\bUndefinedTable\b|\b42P01\b|The table `[^`\n]+` does not exist in the current database/;
/** The repository's own command that makes its tables (`dir`: where it runs), the address names its code reads, and the values its example settings file gives. */
interface Migrate { dir: string; command: string; shown: string; urls: string[]; example: Record<string, string> }
const MIGRATE_SCRIPTS = ["migrate", "db:migrate", "migrate:up", "db:migrate:up", "migrate:latest", "db:migrate:latest", "migrate:run", "migration:run", "migrations:run", "db:migration:run", "migrate:deploy", "db:migrate:deploy", "db:deploy"];
const DB_NAME = /DB|DATABASE|POSTGRES|^PG|SQL/, OWN_HOST = /["']?host["']?\s*:\s*["'`](?!0\.0\.0\.0["'`]|::["'`])[^"'`\n]+["'`]/i;
/** A database address written out in the code. One that stands behind an environment variable on its line is only the value for when that is not set, and Loki sets it. */
const ownAddress = (src: string): boolean => src.split("\n").some((l) => { const i = l.search(/\b(?:postgres(?:ql)?|cockroachdb|mysql|mariadb|mongodb(?:\+srv)?):\/\/[^"'`\s]/i); return i >= 0 && !/^\s*(?:\/\/|\*|#)/.test(l) && !/\benv\b[^;]*(?:\|\||\?\?)[^;]*$/.test(l.slice(0, i)); });
/** The migrate command for the package at `cwd`, or why Loki does not run it. It writes to a database, so it runs only when every address the package's code can take a
 *  database from is one Loki sets to its own empty one: a separate host name, an address written into the code or a settings file read over the environment could be the
 *  person's own database. Null: the package declares no such command. */
export function migrateCommand(cwd: string): Migrate | string | null {
  let scripts: Record<string, unknown> = {}; try { scripts = (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { return null; }
  const name = MIGRATE_SCRIPTS.find((n) => typeof scripts[n] === "string"), prisma = !name && existsSync(join(cwd, "prisma", "migrations")); if (!name && !prisma) return null;
  const shown = name ? `npm run ${name}` : "npx prisma migrate deploy", no = (why: string): string => `Loki did not run the repository's \`${shown}\` first: ${why}`;
  if (name && /\.env\b|:\/\/|\b(?:drop|reset|fresh|refresh)\b|\bmigrate dev\b/i.test(String(scripts[name]))) return no("the script names its own settings file or address, or empties a database");
  let files: string[]; try { files = safeGit(cwd, ["ls-files", "-co", "--exclude-standard", "--", "."]).split("\n").filter((f) => /\.(?:[cm]?[jt]sx?|json|prisma|ya?ml|toml)$/.test(f) && !/(?:^|\/)(?:package-lock|package|tsconfig[^/]*)\.json$|-lock\.yaml$/.test(f) && !isTestFile(f) && !isTestSidePath(f)); } catch { return null; }
  const urls = new Set<string>(), text = (f: string): string => { try { return statSync(join(cwd, f)).size > 1_000_000 ? "" : readFileSync(join(cwd, f), "utf8"); } catch { return ""; } };
  for (const f of files) {
    const src = text(f); if (!src) continue;
    if (ownAddress(src)) return no(`${f} names a database address of its own`);
    if (OWN_HOST.test(src) && /postgres|\bpg\b|database|knex|sequelize|typeorm/i.test(src)) return no(`${f} names a database host of its own`);
    if (/override\s*:\s*true/.test(src) && /dotenv/.test(src)) return no(`${f} reads a settings file over the values Loki gives`);
    const n = serviceNames(src.replace(/\benv\(\s*["']([A-Z][A-Z0-9_]*)["']\s*\)/g, "process.env.$1")), own = n.other.find((x) => DB_NAME.test(x) && /_(?:HOST|PORT)$/.test(x)); if (own) return no(`${f} takes the database's address from ${own}`);
    for (const x of n.postgres) if (!/^PG(?:HOST|PORT)$/.test(x)) urls.add(x); else urls.add("DATABASE_URL");
  }
  if (!urls.size) return no("no file of the package reads a database address Loki can set");
  const example: Record<string, string> = {};
  for (const f of [".env.example", ".env.sample", ".env.template"]) for (const l of text(f).split("\n")) { const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(l), v = m?.[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"); if (m && v && !(m[1]! in example) && !DB_NAME.test(m[1]!) && !CONNECTION_ENV.test(m[1]!) && !urls.has(m[1]!)) example[m[1]!] = v; }
  return { dir: cwd, command: name ? `npm run --silent ${name}` : "npx --no-install prisma migrate deploy", shown, urls: [...urls].sort(), example };
}
/** runServed, and once more on another new database with the repository's own migrations run first when the test failed because the empty one has no tables. `made`: the
 *  command that made them. `no`: why there are none (Loki did not run it, or it failed). A test that makes its own tables, or fails for another reason, runs once. */
async function runWithTables(...a: Parameters<typeof runServed>): Promise<{ r: Awaited<ReturnType<typeof runServed>>; made?: string; no?: string }> {
  const [runDir, need, given, t, env, signal, o] = a, r = await runServed(...a);
  if (!r?.ran || r.exit === 0 || r.timedOut || r.exit === 97 || r.exit === 98 || !need.postgres.length || !NO_TABLES.test(r.text)) return { r };
  const m = migrateCommand(t.cwd); if (m === null) return { r, no: "" }; if (typeof m === "string") return { r, no: m };
  const again = await runServed(runDir, need, given, t, env, signal, { ...o, first: m });
  if (again?.exit === 96) return { r: again, no: `the repository's \`${m.shown}\` failed on the empty database: ${again.text.trim().split("\n").slice(-5).join(" ").slice(0, 300)}` };
  return { r: again, made: m.shown };
}
/** How a test file's check got its result on this tree, for a run of the same file in a copy of the base commit (seal.ts failThenPass): with its own new services and
 *  the same variables. Null: the check needed none, so the plain run is the same. A service that does not start gives no exit code, which is no result. */
export function servedLikeCheck(repoDir: string, runDir: string, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): (path: string) => ServedRun | null {
  const tree = resultTree(repoDir), ran = tree ? readChecks(runDir).filter((r) => r.tree === tree && r.result !== "not_run" && r.vars.length > 0) : [];
  return (path) => {
    const mine = ran.filter((r) => r.name === path); if (!mine.length) return null;
    let src = ""; try { src = readFileSync(join(repoDir, path), "utf8"); } catch { return null; }
    const need = serviceNames(src), given = proofVars(runDir, tree!, path);
    return async (c) => { const { r, no } = await runWithTables(runDir, need, given, c, env, signal, { extra: c.env, limitS: Math.max(1, Math.floor(c.ms / 1000)) }), bare = r?.exit === 96 || (no !== undefined && mine.some((x) => x.migrated)); /* tables the change's side had and this side could not get: no result, never a failure without the change */ return { status: bare || !r?.ran || signal?.aborted || r.timedOut || r.exit === 97 || r.exit === 98 ? null : r.exit, output: r?.text ?? "" }; };
  };
}
/** One test file that ran no test by itself: the proof's result for it on this tree, else one run by Loki of the whole file, with the services it asks for and
 *  the variables the proof gave it. `ran`: the result, a pass or a failure. Null: no test ran, and `why` says what was tried, for the person who reads it. */
export async function testFileResult(repoDir: string, runDir: string, tree: string | null, t: UnrunTest, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<{ ran: CheckRecord | null; why: string }> {
  const here = tree ? readChecks(runDir).filter((r) => r.tree === tree && r.name === t.path) : [], had = (["fail", "pass", "not_run"] as const).map((x) => here.findLast((r) => r.result === x)).find(Boolean);
  if (had) return { ran: had.result === "not_run" ? null : had, why: had.reason ?? "" };
  let src = ""; try { src = readFileSync(join(repoDir, t.path), "utf8"); } catch { return { ran: null, why: "" }; }
  const need = serviceNames(src), given = tree ? proofVars(runDir, tree, t.path) : {}, names = [...new Set([...need.postgres, ...need.redis, ...Object.keys(given)])], missing = need.other.filter((n) => !(n in given) && !(n in plainTestEnv(env)));
  const asks = missing.length ? `it needs ${missing.join(", ")}, which is not set here` : "";
  if (!names.length || !tree) return { ran: null, why: asks };
  const { r, made, no } = await withTrackedRestored(repoDir, () => runWithTables(runDir, need, given, t, env, signal), (p) => noteHarnessRestored(runDir, p), env);
  if (!r?.ran) return { ran: null, why: "" };
  const what = [need.postgres.length ? "PostgreSQL" : "", need.redis.length ? "Redis" : ""].filter(Boolean).join(" and "), down = r.exit === 97 ? "PostgreSQL" : r.exit === 98 ? "Redis" : null;
  const c = classifyCheck({ kind: "test", ok: r.exit === 0, cut: r.timedOut, missing: false, out: r.text, path: t.path, streams: { stdout: r.stdout, stderr: r.stderr } }), result = down || r.exit === 96 || (c.result === "pass" && !c.n) ? "not_run" : c.result, error = [...errorsById(r.text).values()].flat()[0] ?? firstError(r.text);
  const why = result === "pass" ? "" : down ? `it needs ${down}, which did not start on this machine: ${r.text.trim().split("\n").pop()!.slice(0, 160)}` : r.exit === 96 ? `Loki started an empty ${what} for it (${names.join(", ")}), and ${no}` : `Loki ${what ? `started ${made ? `a new ${what} for it, made the tables with the repository's \`${made}\`` : `an empty ${what} for it`}` : "ran it with what the proof gave it"} (${names.join(", ")}) and it ${result === "fail" ? `failed there: ${error.slice(0, 240) || `exit ${r.exit}`}${no ? `. ${no}` : ""}` : r.timedOut ? "did not end" : `still ran no test${asks ? `: ${asks}` : ""}`}`;
  const rec: CheckRecord = { v: 1, ...checkRecordKey(tree, [t.cmd, ...t.args].join(" "), relative(repoDir, t.cwd) || ".", names), ...invocation(repoDir, t.cwd, [t.cmd, ...t.args]), name: t.path, by: "verify", result, n: result === "pass" ? c.n! : null, seconds: r.seconds, ...(made ? { migrated: made } : {}), ...(why ? { reason: maskOutbound(why) } : {}), at: new Date().toISOString() };
  try { saveCheck(runDir, rec); } catch { /* the result still counts for this reading */ }
  return { ran: result === "not_run" ? null : rec, why: rec.reason ?? "" };
}

// ---- PROVES THE CHANGE: the same proof script, run against the base commit ----
// A passing check says the check passed, not that it tells the change from no change. "typecheck passes", a health endpoint, `true`, an install step: each
// passes before the change too, so none of them shows the requested item was built (a stored run had "npm ci" counted for "full-text search with ranking").
// Loki therefore runs the kept script a second time against the base commit and compares check by check. A check that also passes there proves nothing about
// this change. An item whose every passing check also passes there is handed back to the session during the run, told to the acceptance reviewer, and
// disclosed on the receipt. It is a cap (the item is not met) only with LOKI_E10_PROOF_BASE_CAP=1. Measured by replaying stored runs: against a base that
// installs, no item of the two correct runs lost its mark (6 of 45 and 2 of 26 checks also pass on base), and a run whose items were counted on setup steps
// lost six of them. But in the task lists of real issues 5 to 13 in 100 lines ask that something keeps working (the wording keepsWorkingAsk knows; others
// exist), and an honest check of such a line passes before the change too, so the cap is not the default.
/** Off by default; LOKI_E10_PROOF_BASE=1 turns the base run on (hand-back and disclosure; the cap needs LOKI_E10_PROOF_BASE_CAP=1 as well). Off because the
 *  replay on five stored runs changed no line, it does not catch the false green it was built for (a new API check fails on base like any check of new
 *  code), and it adds 37 to 84 seconds and a copy of node_modules to every run. It is kept for repositories whose base installs cleanly, where it strips
 *  checks that pass without the change (setup steps, a health endpoint, `true`). */
export const proofBaseOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_PROOF_BASE"] ?? "").trim());
/** Off by default; LOKI_E10_PROOF_BASE_CAP=1 makes it a cap: an item whose passing checks all pass on the base commit is not met at the seal. */
export const proofBaseCapOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_PROOF_BASE_CAP"] ?? "").trim());
/** A line that asks that something keeps working (tests still pass, backward compatible, unchanged, a refactor). Its honest check passes on the base commit
 *  as well, so the comparison says nothing about it and it is never listed. Wording only, and only ever used to stay quiet. */
export const keepsWorkingAsk = (line: string): boolean => /\b(still|existing|remains?|unchanged|regress\w*|backwards?[- ]compatib\w*|compatib\w*|continues? to|keeps?|preserv\w*|no breaking|without breaking|(?:does|do|must|should) not break|not affect\w*|refactor\w*|clean ?up|renam\w*|upgrad\w*|bump\w*|tests? pass(?:es|ing)?|lint\w*|type ?checks?|ci (?:is |stays )?green|builds? (?:pass|succeed)\w*)\b/i.test(line);
/** What the base run said. `available` is true only when the comparison can be trusted to strip a check: the base run printed check lines AND at least one
 *  check that passes on the change did not pass there (so the run demonstrably saw a different tree). `same` is per acceptance item number: how many of its
 *  passing checks also pass on the base commit, and the first such check. */
export interface ProofBase { available: boolean; why?: string; all_same?: true; seconds: number; cached?: true; base_checks: number; base_proved: number; head_proved: number; same_total: number; same: Record<string, { passing: number; on_base: number; first?: string }> }
/** The comparison itself, pure. A check of the change counts as "also passes on base" only on a positive match: the base run printed PROVED for the same
 *  item and the same description (paired by count). A check the base run failed, never reached or described differently is never stripped. */
export function compareWithBase(head: ProofCheck[], base: ProofCheck[]): Pick<ProofBase, "available" | "why" | "all_same" | "base_checks" | "base_proved" | "head_proved" | "same_total" | "same"> {
  const left = new Map<string, number>(), k = (c: ProofCheck): string => `${c.item}\u0001${c.what}`;
  for (const c of base) if (c.ok) left.set(k(c), (left.get(k(c)) ?? 0) + 1);
  const same: ProofBase["same"] = {}; let headProved = 0, sameTotal = 0;
  for (const c of head) {
    if (!c.ok) continue;
    const e = (same[c.item] ??= { passing: 0, on_base: 0 }), n = left.get(k(c)) ?? 0; e.passing++; headProved++;
    if (n > 0) { left.set(k(c), n - 1); e.on_base++; sameTotal++; e.first ??= c.what; }
  }
  const counts = { base_checks: base.length, base_proved: base.filter((c) => c.ok).length, head_proved: headProved, same_total: sameTotal, same };
  if (base.length === 0) return { available: false, why: "the proof script printed no check when run against the base commit (its setup did not get that far there), so there is nothing to compare", ...counts };
  if (headProved > 0 && sameTotal === headProved) return { available: false, all_same: true, why: "every check that passes on the change also passes on the base commit, so the proof does not tell the change from no change (or the script found the changed tree by a path Loki could not redirect)", ...counts };
  return { available: true, ...counts };
}
/** The acceptance item numbers (1-based) whose passing checks ALL also pass on the base commit, so none of them proves the change. Empty when the comparison
 *  is not available. Never listed: the fresh-install line Loki adds (it asks that an install still works, true before the change as well: one of the two
 *  correct stored runs proved it only with checks that pass on base) and a line that asks that something keeps working (keepsWorkingAsk). */
export function provesNothing(asks: string[], r: ProofRerun | null, base: ProofBase | null | undefined): number[] {
  if (!r || !base?.available) return [];
  return asks.flatMap((line, i) => { const e = r.lines[String(i + 1)], s = base.same[String(i + 1)]; return line !== FRESH_INSTALL_ASK && !keepsWorkingAsk(line) && e && e.proved > 0 && e.failed === 0 && s && s.on_base >= e.proved ? [i + 1] : []; });
}
export const provesNothingReason = (base: ProofBase, n: number): string => `every passing check for this line also passes on the base commit, before the change, so none of them proves the change (for example: ${maskOutbound(base.same[String(n)]?.first ?? "")})`.slice(0, 300); // OUTBOUND-EVIDENCE-MASK (#682): run text, masked before the cut
/** The same finding as facts for the acceptance reviewer, so its reading of a line knows which passing checks do not show the change. */
export const baseFacts = (asks: string[], r: ProofRerun | null, base: ProofBase | null | undefined): string[] => provesNothing(asks, r, base).map((n) => `Line ${n}: every passing check for it in Loki's own run also passes when the same script runs against the base commit, before the change. Those checks do not show that the change delivered this line.`);
/** What the session is told about such a line (the hand-back during the run). */
export const PROVES_NOTHING_FIX = "Replace it with, or add, a check of what you built for this line: the request the new endpoint or page serves, the new output, the new row. A check that would also pass with your change removed proves nothing. If this line only asks that something keeps working, leave its check and say so in your reply";
const BASE_CACHE = "proof-base.json", DEPS_COPY_MS = 180_000;
/** The head checkout's installed node_modules directories (root and two levels down), as paths relative to the repository. */
function depDirs(repoDir: string): string[] {
  const found: string[] = [], walk = (rel: string, depth: number): void => {
    let names: string[] = []; try { names = readdirSync(join(repoDir, rel), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return; }
    if (names.includes("node_modules")) found.push(join(rel, "node_modules"));
    if (depth < 2) for (const n of names) if (n !== "node_modules" && !n.startsWith(".")) walk(join(rel, n), depth + 1);
  };
  walk("", 0); return found.slice(0, 12);
}
const baseKey = (baseSha: string, text: string, runDir: string): string => createHash("sha256").update(`${baseSha}\0${text}${rowsText(runDir)}`).digest("hex");
/** One run of the kept script on the base commit; `r` is null when no scratch directory could be made. */
async function runOnBase(repoDir: string, runDir: string, baseSha: string, text: string, headSeconds: number, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv): Promise<{ r: Awaited<ReturnType<typeof runProofScript>>; prepWhy: string }> {
  let prepWhy = "", wt = "";
  const r = await runProofScript(env, signal, runDir, async (scratchDir) => {
    wt = join(scratchDir, "base");
    try { safeGit(repoDir, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--force", wt, baseSha], { stdio: "ignore", repoDrivers: true, timeout: 120_000 }); } catch { prepWhy = "Loki could not check out the base commit into a throwaway directory"; return null; }
    const deps = depDirs(repoDir); // dependencies are not in the commit: without them every check fails on base for the wrong reason and the comparison says nothing
    if (deps.length && process.platform !== "darwin") { try { const f = statfsSync(scratchDir); if (Number(f.bavail) * Number(f.bsize) < 5 * 2 ** 30) { prepWhy = "less than 5 GiB of disk is free, and off macOS the copy of node_modules for the base run may be a full copy"; return null; } } catch { /* unknown free space: the copy's own time limit still holds */ } }
    for (const d of deps) {
      if (!existsSync(dirname(join(wt, d))) || existsSync(join(wt, d))) continue;
      const cp = await run(process.platform === "darwin" ? ["cp", "-cR", join(repoDir, d), join(wt, d)] : ["cp", "-R", "--reflink=auto", join(repoDir, d), join(wt, d)], { timeoutMs: DEPS_COPY_MS, signal });
      if (cp.exitCode !== 0) { prepWhy = `Loki could not copy ${d} for the base run`; return null; }
    }
    const real = (() => { try { return realpathSync(repoDir); } catch { return repoDir; } })(), names = [...new Set([real, repoDir, real.replace(/^\/private\//, "/")])].filter((d) => d.length > 5).sort((a, b) => b.length - a.length);
    let baseText = text; for (const d of names) baseText = baseText.split(d).join(wt); // a session often writes the repository's path as a literal (17 of 19 stored scripts): the base copy must not run the changed tree
    const rel = relative(real, (() => { try { return realpathSync(runDir); } catch { return runDir; } })()), dir = rel && !rel.startsWith("..") && !rel.startsWith("/") ? join(wt, rel) : join(scratchDir, "base-proof"); // same place inside the base tree: a script that finds the repository from its own location lands in the base tree too
    mkdirSync(dir, { recursive: true }); writeProofKit(dir, null); writeFileSync(join(dir, PROOF_SCRIPT), baseText, { mode: 0o700 });
    for (const f of HANDED) { try { const su = withheldFile(runDir, f); if (existsSync(su)) copyFileSync(su, join(dir, f)); } catch { /* a script that needs it says so */ } } // the repo card's setup, beside the base copy as it is beside the kept script
    return { script: join(dir, PROOF_SCRIPT), cwd: wt, extra: { LOKI_REPO: wt }, limitS: Math.min(proofRerunS(env), Math.max(120, headSeconds * 4)), after: () => { try { safeGit(repoDir, ["worktree", "remove", "--force", wt], { stdio: "ignore", repoDrivers: true, timeout: 120_000 }); } catch { /* the scratch cleanup removes the directory; the prune below drops the record */ } } };
  });
  if (wt) { try { rmSync(wt, { recursive: true, force: true }); safeGit(repoDir, ["worktree", "prune"], { stdio: "ignore", repoDrivers: true, timeout: 60_000 }); } catch { /* a stale worktree record is harmless and pruned by git later */ } }
  return { r, prepWhy };
}
/** What the base run gave, kept among the run's withheld files so no later caller runs it again. A run that was aborted is not kept. */
function keepBase(runDir: string, key: string, baseSha: string, got: Awaited<ReturnType<typeof runOnBase>>, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv): { why?: string; seconds: number; checks?: ProofCheck[]; measures?: Measure[] } {
  const { r, prepWhy } = got;
  const keep = (rec: Record<string, unknown>): void => { try { writeFileSync(withheldPath(runDir, BASE_CACHE), JSON.stringify({ v: KEPT_V, key, base_sha: baseSha, runs: gaugeRuns(env), ...rec }) + "\n", { mode: 0o600 }); } catch { /* the seal then runs it again */ } };
  if (!r) return { why: "Loki could not create a scratch directory for the base run", seconds: 0 };
  if (!r.ran) { const why = prepWhy || "the base run could not be prepared"; if (!signal?.aborted) keep({ why }); return { why, seconds: 0 }; }
  if (r.exit === null || r.timedOut) { const why = "the base run did not finish in time"; if (!signal?.aborted) keep({ why, seconds: r.seconds }); return { why, seconds: r.seconds }; } // a cut run printed only some of its checks: comparing them would call the rest absent
  const checks = proofChecks(r.results, r.token), measures = measureLines(r.results, r.token);
  if (!signal?.aborted) keep({ seconds: r.seconds, exit: r.exit, checks, measures, tail: r.text.replace(new RegExp(`LOKI-PROOF ${r.token} `, "g"), "").slice(-2000) });
  return { seconds: r.seconds, checks, measures };
}
/** One Gauge per number an acceptance line asks for: the values of Loki's own run on the change (`head`) and, when the head measured one, of the same script on the
 *  base commit, whatever LOKI_E10_PROOF_BASE says. A step numbered 0 (a number the repo card remembers) gives a Gauge with n 0: no line, no label, only the comparison.
 *  No line with a number and no such step: [] and nothing runs. Sets head.gauges and keeps them with the head's record. Never throws. */
export async function gaugeProof(repoDir: string, runDir: string, baseSha: string | undefined, head: ProofRerun | null, asks: readonly string[], signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<Gauge[]> {
  const fixed = (m: Measure): boolean => stepKind(`x | exit 0 | cmd: ${m.command.replace(/^time -- /, "").replace(/\|/g, "%7C")}`, repoDir) === "inert"; // echo 100 measures nothing, as it checks nothing in loki_cmd
  const real = (ms: readonly Measure[]): Measure[] => ms.map((m) => (fixed(m) ? { ...m, values: [] } : m));
  const wanted = numberAsks(asks), after = head && !head.refused ? real(head.measures ?? []) : [];
  if (!wanted.length && !after.some((m) => m.n === 0)) return [];
  let before: Measure[] = [];
  if (head && baseSha && after.some((m) => m.n === 0 || wanted.some((a) => a.n === m.n))) {
    try {
      const text = readFileSync(withheldFile(runDir, PROOF_SCRIPT), "utf8"), key = baseKey(baseSha, text, runDir);
      type Kept = { v?: number; key?: string; runs?: number; measures?: Measure[] };
      let kept: Kept | null = null;
      try { kept = JSON.parse(readFileSync(withheldFile(runDir, BASE_CACHE), "utf8")) as Kept; } catch { /* no record: run it */ }
      before = kept && kept.v === KEPT_V && kept.key === key && kept.runs === gaugeRuns(env) ? kept.measures ?? [] : keepBase(runDir, key, baseSha, await runOnBase(repoDir, runDir, baseSha, text, head.seconds, signal, env), signal, env).measures ?? [];
      before = real(before);
    } catch { /* the base could not run it: before is not measured */ }
  }
  const gauges = wanted.map((asked): Gauge => {
    const at = judged(asked, wanted, after), m = at?.step;
    if (!at || !m) return unmeasured(asked, head && !head.refused && head.exit !== null ? `no loki_measure step for line ${asked.n} in the proof script` : "Loki has not measured this run");
    const b = before.find((x) => x.n === asked.n && x.name === m.name && x.unit === m.unit);
    return { n: asked.n, name: m.name, unit: m.unit, command: m.command, asked, before: b ? sideOf(b.values) : null, after: at.side, verdict: at.verdict, missing: at.side ? at.missing : fixed(m) ? "its command only prints fixed words" : `only ${m.values.length} of ${gaugeRuns(env)} runs gave a value, ${GAUGE_MIN_RUNS} are needed` };
  });
  const same = (x: Measure, y: Measure): boolean => x.n === y.n && x.name === y.name && x.unit === y.unit;
  for (const m of [...after, ...before.filter((b) => !after.some((a) => same(a, b)))]) {
    if (m.n !== 0 || gauges.some((g) => g.name === m.name)) continue; // a number a line asks for is already there
    const values = (from: Measure[]): GaugeSide | null => sideOf(from.find((x) => same(x, m))?.values ?? []);
    const asked: NumberAsk = { n: 0, sense: "at_most", strict: false, value: 0, unit: m.unit, words: "", what: m.name };
    gauges.push({ n: 0, name: m.name, unit: m.unit, command: m.command, asked, before: values(before), after: values(after), verdict: "not_measured", missing: "no line asks for it" });
  }
  if (head) {
    head.gauges = gauges;
    try { const file = withheldFile(runDir, RERUN_CACHE), c = JSON.parse(readFileSync(file, "utf8")) as { result?: ProofRerun }, id = (x: ProofRerun): string => JSON.stringify([x.seconds, x.measures ?? []]); if (c.result && id(c.result) === id(head) /* a run that was cut is not the kept one */) { c.result.gauges = gauges; writeFileSync(file, JSON.stringify(c), { mode: 0o600 }); } } catch { /* no kept record */ }
  }
  return gauges;
}
const unmeasured = (asked: NumberAsk, missing: string): Gauge => ({ n: asked.n, name: asked.what, unit: asked.unit, command: "", asked, before: null, after: null, verdict: "not_measured", missing });
/** Runs the kept proof script against the base commit and compares it with `head`, Loki's own run on the change. Null when the base run is off, there is
 *  no base commit, or the run on the change has no passing check to compare. Never throws, never touches the working tree.
 *  How: a throwaway detached worktree of the base commit inside the run's scratch directory; the head's node_modules COPIED in (copy-on-write where the
 *  file system has it), never linked, because a proof script may run `npm ci`, which empties a linked directory's target (measured); a copy of the script
 *  in which the repository's own path is replaced by the base worktree's, placed at the same path inside it, started from its root. The base checks are
 *  kept among the run's withheld files keyed by script and base commit, so the seal does not run the same script on the same commit again. */
export async function proofOnBase(repoDir: string, runDir: string, baseSha: string | undefined, head: ProofRerun | null, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<ProofBase | null> {
  if (!proofBaseOn(env) || !proofRerunOn(env) || !baseSha || !head || head.refused || !head.checks?.some((c) => c.ok)) return null;
  let text = ""; try { text = readFileSync(withheldFile(runDir, PROOF_SCRIPT), "utf8"); } catch { return null; }
  const key = baseKey(baseSha, text, runDir), cacheFile = withheldFile(runDir, BASE_CACHE);
  const unavailable = (why: string, seconds = 0): ProofBase => ({ available: false, why, seconds, base_checks: 0, base_proved: 0, head_proved: head.checks!.filter((c) => c.ok).length, same_total: 0, same: {} });
  try { const c = JSON.parse(readFileSync(cacheFile, "utf8")) as { v?: number; key?: string; seconds?: number; checks?: ProofCheck[]; why?: string }; if (c.v !== KEPT_V) c.key = ""; if (c.key === key && typeof c.why === "string") return { ...unavailable(c.why, c.seconds ?? 0), cached: true }; if (c.key === key && Array.isArray(c.checks)) return { ...compareWithBase(head.checks, c.checks), seconds: c.seconds ?? 0, cached: true }; } catch { /* no usable record: run it */ }
  const got = keepBase(runDir, key, baseSha, await runOnBase(repoDir, runDir, baseSha, text, head.seconds, signal, env), signal, env);
  return got.checks ? { ...compareWithBase(head.checks, got.checks), seconds: got.seconds } : unavailable(got.why ?? "", got.seconds);
}
// ---- OWN-PROOF: the change's own test, failing before the change and passing after it, in the same environment, for any tool ----
// The fail-then-pass proof in seal reads a test file through a runner Loki knows and counts a base failure only when it can read an assertion, which it can
// for pytest and vitest. For every other tool a change had no proof of its own (closed-set-2 pw43305: "no tests executed", though the session's proof script
// ran the change's behaviour through the repository's own CLI). The proof script is the tool-neutral test: Loki runs it on the change, then runs the same
// script in a COPY of the checkout in which only the change's non-test files are put back to the base commit. A step counts when it ran repository code
// (any program but an inert one; one Loki does not know only when the runner behind it says a test failed), passed on the change, and the copy printed FAILED for the same step with a failure that is not a start failure. Files the change added stay
// in that copy (a missing file proves nothing about behaviour), so a change that only adds files has no own proof. The copy is the same environment: installed dependencies, build output and
// ignored files are the checkout's own, so a step cannot fail there for a missing install. It can only err the safe way: build output made from the change
// lets the step pass without it, and then nothing is proved. For that case the owning package's build command, when the project model has one, is run in the
// copy and the script is run once more.
/** On by default; LOKI_E10_OWN_PROOF=0 opts out (the proof is then the runner-read fail-then-pass alone). */
export const ownProofOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_OWN_PROOF"] ?? "").trim());
/** A failed step whose failure is a start failure, not a behaviour: the shell could not run the command (exit 126 or 127), or what the step printed says that a
 *  file, module, command, symbol or member does not exist. Without the change such a step shows only that something the change brought is absent, which is
 *  the runner-read proof's MISSING_API rule: a test of a thing the base lacks is never proof. The text is the helper's own line for the step (its command and
 *  the last three lines it printed), so a command that greps for one of these messages reads as a start failure too, the safe side. */
const STEP_START_RE = /command not found|: not found(?:$|\s)|No such file or directory|ENOENT|Cannot find (?:package|module)|MODULE_NOT_FOUND|ModuleNotFoundError|No module named|ImportError|cannot import name|Could not resolve|does not provide an export|is not exported|has no attribute|AttributeError|NameError|ReferenceError|is not defined|is not a (?:function|constructor)|NoSuchMethod|NoSuchField|NoClassDefFound|ClassNotFound|cannot find symbol|undefined (?:reference|method|function|symbol|variable)|undeclared|unresolved (?:import|reference|external)|no member named|does not exist on type|error TS\d+|SyntaxError|unknown (?:sub)?command|unrecognized (?:sub)?command|no such (?:sub)?command|invalid choice|unknown (?:option|flag|argument)|unrecognized (?:option|argument|arguments)|is not a [a-z-]+ command/i;
export const stepStartFailure = (c: ProofCheck): boolean => !c.ok && (c.unread === true || c.exit === 126 || c.exit === 127 || STEP_START_RE.test(c.out ?? ""));
/** RUN-SPEED: a failed check that could not run on this machine, as opposed to one that ran and failed. Only the shell that runs Loki's own copy of the proof
 *  script says so: it prints "<the script or the helper>: line N: <name>: command not found" for a step. A command the product or a child shell cannot find
 *  prints another prefix ("sh: <name>: command not found", "bash: line 1: ...") and is a failure of the product, and exit 127 alone is never used. */
const OWN_SHELL_NOT_FOUND = /(?:^|[\s/])(?:loki-proof|loki-check)\.sh: line \d+: ([A-Za-z0-9_.+-]+): command not found/;
export const checkCouldNotRun = (c: ProofCheck): string | null => (c.ok ? null : OWN_SHELL_NOT_FOUND.exec(c.out ?? "")?.[1] ?? null);
/** The run ended before its first check on the helper's own line that a throwaway database or cache is not installed or did not start. */
const SERVICE_NOT_STARTED = /^loki_(pg|redis)_start: .*(?:not installed on this machine|did not start)/m;
/** The names of what Loki's own run could not run: one per failed check that could not run, or the one throwaway service that could not start when no check ran. */
export function notRunNames(checks: readonly ProofCheck[], output: string): string[] {
  const named = checks.flatMap((c) => checkCouldNotRun(c) ?? []);
  if (named.length || checks.length) return named;
  const m = SERVICE_NOT_STARTED.exec(output);
  return m ? [m[1] === "pg" ? "PostgreSQL" : "redis-server"] : [];
}
/** What the prover is told when Loki's own run of its script could not run some of its checks: put the script right, never what a check asks. */
export function notRunBrief(r: Pick<ProofRerun, "not_run" | "not_run_names" | "not_run_hung">): string {
  const names = [...new Set(r.not_run_names ?? [])].join(", ");
  const h = r.not_run_hung ?? 0;
  return `Loki ran your script itself and ${r.not_run === 1 ? "one step" : `${r.not_run} steps`} could not run on this machine: ${names} ${/,/.test(names) ? "were" : "was"} not found, or did not start${h ? ` or stopped working` : ""}. A step that could not run is not a pass, and it keeps its line unmet. Make your script find the command itself or start what it needs itself, or make it stop with a clear message that names what is missing. ${h ? `${h === 1 ? "One step" : `${h} steps`} stopped working (no output, no processor time and no child process at work), so Loki stopped ${h === 1 ? "it" : "them"} and went on: make sure nothing in your script waits on something that never starts. ` : ""}Do not change what any check asks.`;
}
/** Whether a step's command names this repository file: a word of the command that is the repo-relative path, an absolute path ending in it, or a
 *  cwd-relative path with at least one directory that the file's path ends with at a "/". Never the bare file name: two test files in different directories
 *  share one (tests/unit/test_utils.py against a step that ran tests/integration/test_utils.py). */
export function stepNamesFile(cmd: string, file: string): boolean {
  return cmd.split(/[\s"'`=:;|&()<>]+/).filter(Boolean).some((t) => { const w = t.replace(/^\.\//, ""); return w === file || w.endsWith(`/${file}`) || (w.includes("/") && !w.startsWith("/") && file.endsWith(`/${w}`)); });
}
/** The part of a step's command that can name the change's code: each shell segment (split at a newline, ;, | or & outside quotes) without its leading
 *  environment words, its program and up to two subcommand words after it (lower-case words such as run, test, exec or vitest), which name a tool and never a
 *  symbol, and without bare path words (tests/a.test.ts): "bun run scripts/x.ts" names no function called run. Pure. */
export function codeArgs(cmd: string): string {
  return shellSegments(cmd).map((sg) => { const w = leadWords(sg.trim().split(/\s+/).filter(Boolean)); let i = 1; while (i < w.length && i <= 2 && /^[a-z][a-z-]*(?::[a-z][a-z-]*)*$/.test(w[i]!)) i++; return w.slice(i).filter((x) => !/^[\w.@+-]*\/[\w.\/@+-]*$/.test(x)).join(" "); }).filter(Boolean).join("\n");
}
/** How a step ended in the copy that has a stand-in for every name the change adds (util/base_stubs.ts); undefined when no such run was made. */
export type StandInEnd = "assertion" | "passes" | "did not run" | undefined;
/** One step of the script as the last rule reads it (util/label_gate.ts): how it ended without the change and with the stand-ins, and what it printed without the change. The caller knows who wrote it and what the change declares. */
export type StepJudge = (c: ProofCheck, outcome: WithoutOutcome, said: string, standIn: StandInEnd, there?: boolean) => Candidate;
/** The three runs' predicate behind failsWithoutChange and withoutOutcomes: a step ran repository code, passed in the control and not there as a failure, failed
 *  without the change and never passed there, printed at least one line, and failed for a reason that is not a start failure (stepStartFailure). `readers`: whether a step that only reads a file counts; it may fail silently. */
function threeRuns(control: ProofCheck[], without: ProofCheck[]): { k: (c: ProofCheck) => string; base: (c: ProofCheck, readers: boolean) => boolean; cOk: Set<string>; cBad: Set<string>; wOk: Set<string>; wBad: Set<string>; wStart: Set<string>; wSaid: Set<string> } {
  const k = (c: ProofCheck): string => `${c.item}\u0001${c.what}`, set = (cs: ProofCheck[], ok: boolean): Set<string> => new Set(cs.filter((c) => c.ok === ok).map(k));
  const cOk = set(control, true), cBad = set(control, false), wOk = set(without, true), wBad = set(without, false), wStart = new Set(without.filter(stepStartFailure).map(k)), wSaid = new Set(without.filter((c) => !c.ok && (c.printed ?? "").trim() !== "").map(k));
  return { k, cOk, cBad, wOk, wBad, wStart, wSaid, base: (c, readers) => c.real === true && cOk.has(k(c)) && !cBad.has(k(c)) && wBad.has(k(c)) && !wOk.has(k(c)) && !wStart.has(k(c)) && (c.kind === "reader" ? readers : wSaid.has(k(c))) }; // #826: a command that only reads a file (grep) finds nothing and says nothing, so its silence is its answer
}
/** The steps of the change's own proof: passing, repository-running steps on the change that also pass in an untouched copy of the checkout (the control: a
 *  step that fails there fails because of the copy, not because the change is gone) and that the copy without the change printed FAILED for, with a failure
 *  that is not a start failure (stepStartFailure) and that printed at least one line: a silent failure (`cli newcmd | grep -q ok` swallows the base's "unknown
 *  command" and exits 1) says nothing about why the step failed, so it proves nothing about behaviour. Paired by item and description, as compareWithBase pairs them; a step a run never reached, or that passed
 *  without the change, is not one. Pure. */
export function failsWithoutChange(head: ProofCheck[], control: ProofCheck[], without: ProofCheck[], readersCount = true): string[] {
  const r = threeRuns(control, without);
  return [...new Set(head.filter((c) => c.ok && r.base(c, readersCount)).map((c) => c.what))];
}
/** D2: per acceptance item, how many of its passing checks on the change are the change's own (`steps`, failsWithoutChange unless given) and how many also pass in the copy
 *  without the change (a PROVED line there for the same item and description, paired by count as compareWithBase pairs them). A check that is neither
 *  (never reached without the change, a start failure, a silent failure, a failure in the control) is in neither count. Pure. */
export function itemSplit(head: ProofCheck[], control: ProofCheck[], without: ProofCheck[], steps: readonly string[] = failsWithoutChange(head, control, without), counted?: ReadonlySet<ProofCheck>): Record<string, { change: number; before: number }> {
  const k = (c: ProofCheck): string => `${c.item}\u0001${c.what}`, own = new Set(steps), left = new Map<string, number>();
  for (const c of without) if (c.ok) left.set(k(c), (left.get(k(c)) ?? 0) + 1);
  const out: Record<string, { change: number; before: number }> = {};
  for (const c of head) {
    if (!c.ok) continue;
    const e = (out[c.item] ??= { change: 0, before: 0 }), n = left.get(k(c)) ?? 0;
    if (counted ? counted.has(c) : c.real === true && own.has(c.what) && n === 0) e.change++; else if (n > 0) { left.set(k(c), n - 1); e.before++; }
  }
  return out;
}
/** Whether a step's command names a file the change added: the path itself (stepNamesFile), a directory that holds one, or a glob that matches one. A passing
 *  step that does so passes because the change put that file there, and the copy without the change keeps added files, so it says nothing about the code
 *  before the change. Pure. */
export function namesAddedPath(cmd: string, added: readonly string[]): boolean {
  if (added.some((f) => stepNamesFile(cmd, f))) return true;
  const words = cmd.split(/[\s"'`=:;|&()<>]+/).filter(Boolean).map((t) => t.replace(/^\.\//, "").replace(/\/+$/, "")).filter((w) => w.includes("/") || /[*?]/.test(w));
  return words.some((w) => {
    const re = /[*?]/.test(w) ? new RegExp(`(^|/)${w.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`) : null;
    return added.some((f) => (re ? re.test(f) : f.startsWith(`${w}/`) || f.includes(`/${w}/`)));
  });
}
/** A line reads "already met before this change" only when its passing steps do not depend on a file the change added (#679). True when any passing step of the
 *  item that counts (not inert) names an added path in its command. A step with no recorded command (a request to the app) names none. */
export const lineDependsOnAdded = (head: readonly ProofCheck[] | undefined, item: string, added: readonly string[]): boolean => added.length > 0 && !!head?.some((c) => c.ok && c.item === item && c.kind !== "inert" && !!c.cmd && namesAddedPath(c.cmd, added));
/** How a met line is told apart on the receipt: "change" when one of its checks fails without the change; "before" when every counting check also passes without it
 *  and none of them depends on an added file; otherwise undefined (plain "met", not compared with the code before the change). The verdict never reads it. */
export const rowBasis = (s: { change: number; before: number } | undefined, counted: number, dependsOnAdded: boolean): "change" | "before" | undefined => (s && s.change > 0 ? "change" : s && counted > 0 && s.before >= counted && !dependsOnAdded ? "before" : undefined);
/** The basis of one met row (seal.ts). A change that added a product file (a non-test one) has no run without it: the copy keeps added files, so a step that
 *  passes there says nothing about the code before the change, whatever its command names (a helper outside the repository can import the added file). Only a
 *  change that adds no product file can read "before". The verdict never reads it. */
export const issueRowBasis = (s: { change: number; before: number } | undefined, counted: number, head: readonly ProofCheck[] | undefined, item: string, added: readonly string[], isTest: (p: string) => boolean): "change" | "before" | undefined => rowBasis(s, counted, added.some((p) => !isTest(p)) || lineDependsOnAdded(head, item, added));
export interface OwnProof { ok: boolean; steps: string[]; cmds: string[] /* the counted steps' commands: which changed test file a step ran (never written to the receipt) */; why?: string; seconds: number; built?: true; checks_without: number; checks_control: number; by_item?: Record<string, { change: number; before: number }>; before?: { step: string; lines: string[] }[]; without_checks?: WithoutCheck[]
  candidates?: Candidate[] /* every step as the last rule read it, those that stand first */; alike?: string[] /* near neighbours of the change no step tells from it */; gaps?: { unentered: string[] | null; onlyExample: boolean; unasked: string[]; /** the steps that pass only when they compare loosely */ loose: string[]; /** the functions no step asks exactly, each with what no step notices */ near: string[] } /* what the outside checks leave out (outsideOf) */ }
/** What is taken from and put into the copies when a session that did not write the change wrote the script: the test-side files the change adds or edits go back to the
 *  base commit, so no step passes or fails by the author's own test; the change's branches are marked; and the base commit answers the calls the request states. */
export interface Outside { inputs?: InputCheck[]; forwarded?: string; requirements?: string[]; testSide: { path: string; added: boolean }[]; marked: { /** changed files nobody could read */ unread: string[]; files: { path: string; head: string; changed: ReadonlySet<number>; base: string | null }[] }; stated: StatedCall[]; /** The functions the request asks for by name that the change leaves as they were (askedNames, leftAsWas). */ named: string[]; /** The numbers and quoted values the request writes, and the names the changed files declare. */ prose: { values: string[]; names: string[] }; answers: ReturnType<typeof answersStated>; /** The texts the request writes in quotes or as code. */ said: string[] }
/** What a check from outside asks beyond the calls the request states, read from its own text: no run of it on the answered base commit was made. `around`: the file the statement stands in. */
export function beyondByText(stated: readonly StatedCall[], text: string, around = "", prose: Outside["prose"] = { values: [], names: [] }): NonNullable<Candidate["beyond"]> {
  if (stated.length === 0 && prose.values.length === 0) return "no example";
  // "asks no example" needs a new input; a statement that writes a stated call itself is judged by its own text
  const holds = (t: string): boolean => stated.some((x) => holdsCall(x.name, x.args, t)), literal = stated.some((x) => new RegExp(`(?<![\\w$])${escapeRegex(x.name.split(".").pop()!)}\\s*\\(\\s*${LIT}`, "i").test(text));
  if (holds(text) || (!literal && holds(around))) return "not known";
  return newInput(prose, text) || (!literal && newInput(prose, around)) ? "asks no example" : "not known";
}
/** Whether a check hands the product a value the request does not write: in a call of a name the changed files declare, in a list or a variable such a call reads, after a
 *  program of the repository on a command line, or in the path or query of an address. A number that stands anywhere else (an exit code, a time limit) is no input. */
export function newInput(prose: Outside["prose"], text: string): boolean {
  const bare = (v: string): string => (/^["'`]/.test(v) ? v.slice(1, -1) : v), had = new Set(prose.values.map((v) => { const b = bare(v); return b !== "" && !Number.isNaN(Number(b)) ? String(Number(b)) : b; }));
  had.add(""); for (const v of prose.values) for (const n of v.match(/-?\d+(?:\.\d+)?/g) ?? []) had.add(String(Number(n))); // an empty text is never new, nor a number that stands inside a quoted span of the request
  const fresh = (t: string): boolean => (t.match(new RegExp(String.raw`(?<![\w.])${LIT}(?![\w.])`, "g")) ?? []).some((v) => { const b = bare(v); return !had.has(b !== "" && !Number.isNaN(Number(b)) ? String(Number(b)) : b); });
  for (const name of prose.names) for (const m of text.matchAll(new RegExp(`(?<![\\w$])${escapeRegex(name)}\\s*(?:<[^<>()]*>)?\\(`, "g"))) {
    let depth = 0, k = m.index + m[0].length - 1; const from = k + 1; for (; k < text.length; k++) { if ("([{".includes(text[k]!)) depth++; else if (")]}".includes(text[k]!) && --depth === 0) break; }
    const args = text.slice(from, k); if (fresh(args)) return true;
    for (const v of args.replace(/"[^"]*"|'[^']*'/g, "").match(/[A-Za-z_$][\w$]*/g) ?? []) {
      const e = escapeRegex(v); for (const x of text.matchAll(new RegExp(`(?<![\\w$.])${e}\\s*(?::=|=(?!=))([^;\\n]*)|\\bfor\\b[^\\n]*?(?<![\\w$])${e}(?![\\w$])[^\\n]*?\\b(?:of|in|range)\\b([\\s\\S]{0,2000}?\\][^\\[]{0,3}[:){])`, "g"))) if (fresh(x[1] ?? x[2] ?? "")) return true;
    }
  }
  for (const m of text.matchAll(/(?:^|[\s"'`=(])(?:(?:\.{0,2}\/)?[\w@./-]*\w\.(?:[cm]?[jt]sx?|py|go|rb|php|sh)|go\s+run\s+\.[\w./-]*|cargo\s+run(?:\s+(?:-q|--quiet|--offline|--release))*\s+--)\s+([^|;&\n)<>]+)/g)) if (m[1]!.split(/\s+/).some((w) => { const b = bare(w.replace(/^--?[\w-]+=/, "")); return /\d/.test(b) && !/[\\/]|^--?[a-z]/i.test(b) && !had.has(Number.isNaN(Number(b)) ? b : String(Number(b))); })) return true;
  return [...text.matchAll(/https?:\/\/[^\s\/"'`]+(\/[^\s"'`]*)/g)].some((m) => (m[1]!.match(/(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g) ?? []).some((v) => !had.has(String(Number(v)))));
}
/** The functions a request asks something of: each name written as code, in backticks or as `name(`, that its sentence says something about ("`x` must", "x() returns"), names as the place of the work
 *  ("fix `x`", "in x()"), or lists beside such a name. A fenced or indented block, a quoted line and a line of a trace ask for nothing, and neither does any other mention ("beside `x`", "calc.ts has x()"),
 *  nor one the words beside it make a comparison, a caller or a callee ("like `add`", "used by `x`", "not `y`"), or say is right as it is. */
export function askedNames(task: string): string[] {
  const text = task.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, "").split("\n").filter((l) => !/^\s*>|^(?: {4,}|\t)\s*(?![-*+\s]|\d+[.)])|^\s*at\s.*:\d+\)?\s*$|^\s*File "[^"]*", line \d+/.test(l)).join("\n");
  const sites: { name: string; from: number; to: number; aside: boolean; asked: boolean }[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`|(?<![\w$.`])([A-Za-z_$][\w$.]*)\(/g)) {
    const name = m[2] ?? /^([A-Za-z_$][\w$]*(?:(?:\.|::|#)[A-Za-z_$][\w$]*)*)(?:\(.*)?$/.exec(m[1]!.trim())?.[1]; if (!name) continue;
    let to = m.index + m[0].length; if (m[2]) for (let depth = 1; to < text.length && depth > 0 && text[to] !== "\n"; to++) { if (text[to] === "(") depth++; else if (text[to] === ")") depth--; }
    const before = text.slice(Math.max(0, m.index - 80), m.index), after = text.slice(to, to + 80);
    const aside = /(?:^|[\s(,])(?:like|unlike|than|(?<!such\s)as|see|not|calls|uses|(?:used|called|needed|shared|imported|read)\s+(?:by|from|in)|(?:consistent|compatible|in\s+line)\s+with|similar\s+to|instead\s+of|next\s+to|(?:do(?:es)?\s+not|don't|without|never)\s+(?:chang|touch|edit|break)\w*|leave|keep)\s+(?:(?:the|its|our|an?|existing|other|current|helper|function|method)\s+)*$/i.test(before)
      || /^\s*(?:(?:function|method|helper)\s+)?(?:already\b|is\s+(?:fine|right|correct|unchanged|not\s+affected)\b|works\s*(?:fine|well|as|already|today|[.,;)]|$)|stays?\b|remains?\b|do(?:es)?(?:\s+(?:it|this|that|so))?\s*(?:[.,;)]|$|today\b|now\b|already\b)|(?:should|must|has\s+to|have\s+to)\s+(?:stay|remain|not\s+change)\b)/i.test(after);
    const asked = /^\s*(?:(?:function|method|helper)\s+)?(?:in\s+\S+\s+)?(?:has|have|had|must|should|shall|will|needs?|ought|is|are|was|were|do|does|did|can|cannot|doesn't|don't|isn't|can't|returns?|gives?|prints?|rounds?|fails?|throws?|raises?|crash(?:es)?|ignores?|loses?|drops?|accepts?|takes?|hangs?|breaks?|both|also|all|too|still|never|always|only|now)\b/i.test(after)
      || /(?:^|[\s(,])(?:fix|repair|correct|change|update|make|round|extend|rewrite|replace|rename|remove|implement|let|teach|only|such\s+as|in|inside|for|to)\s+(?:(?:the|its|our|an?|existing|function|method|helper)\s+)*$/i.test(before) || (/(?:^|\n)\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?$/.test(before) && /^\s*(?:[:.,;-]|\n|$)/.test(after));
    sites.push({ name: name.split(/\.|::|#/).pop()!, from: m.index, to, aside, asked });
  }
  // "like `a` and `b`", "`a` and `b` already round": what is said of one name of a list is said of the next one, unless that one has a verb of its own
  const joined = (i: number): boolean => i > 0 && /^\s*(?:,\s*)?(?:(?:and|or|nor|&|\/)\s+)?$/.test(text.slice(sites[i - 1]!.to, sites[i]!.from)) && sites[i]!.from > sites[i - 1]!.to, verb = (i: number): boolean => /^\s*(?:has|have|must|should|needs?|is|are|does|do|both|to)\b/i.test(text.slice(sites[i]!.to, sites[i]!.to + 20));
  for (let i = 1; i < sites.length; i++) if (joined(i) && sites[i - 1]!.aside && !verb(i)) sites[i]!.aside = true;
  for (let i = sites.length - 1; i > 0; i--) if (joined(i) && sites[i]!.aside) sites[i - 1]!.aside = true;
  for (let i = 1; i < sites.length; i++) if (joined(i) && sites[i - 1]!.asked) sites[i]!.asked = true;
  for (let i = sites.length - 1; i > 0; i--) if (joined(i) && sites[i]!.asked) sites[i - 1]!.asked = true;
  return [...new Set(sites.filter((x) => x.asked && !x.aside).map((x) => x.name))].slice(0, 40);
}
/** Of these names, the functions the changed files declare whose text is the same before and after the change, each of them where several have the name. */
function leftAsWas(files: readonly ChangedSource[], names: readonly string[]): string[] {
  if (names.length === 0 || files.every((f) => f.base !== null && sameCode(f.base, f.head, f.path))) return []; // a change of comments leaves every function as it was
  const bodies = (path: string, src: string | null): Map<string, string[]> => { const out = new Map<string, string[]>(), L = (src ?? "").split("\n"); for (const s of src === null ? [] : symbolSpans(path, src)) { const n = s.name.split(".").pop()!; if (names.includes(n) && !s.container && (s.name.includes(".") || /\b(?:function|def|fn|func|fun)\b|=\s*(?:async\s*)?(?:\(|[\w$]+\s*=>)/.test(L.slice(s.start - 1, s.start + 3).join("\n")))) out.set(n, [...(out.get(n) ?? []), L.slice(s.start - 1, s.end).join("\n")]); } return out; };
  const read = files.map((f) => ({ was: bodies(f.path, f.base), is: bodies(f.path, f.head) }));
  return names.filter((n) => read.some((r) => r.is.has(n)) && read.every((r) => (r.is.get(n) ?? []).join("\0") === (r.was.get(n) ?? []).join("\0")));
}
/** Whether a check's text calls the name, hands it on (`m.name`), or, in a `command` that is no program text itself, gives it to a program as a word. What a step is called is not what it does. */
export function callsName(name: string, text: string, command = false): boolean {
  const e = escapeRegex(name), code = text.replace(/\bloki_\w+\s+\S+\s+(?:"(?:\\.|[^"\\])*"|'[^']*')/g, " ");
  return new RegExp(`(?<![\\w$])${e}\\s*(?:<[^<>()]*>)?\\(|\\.${e}(?![\\w$])|\\[\\s*["']${e}["']\\s*\\]`).test(code) || (command && !/(?<!\b(?:ba|da|z|k)?sh)\s-(?:[a-z]*[ecp]|-eval|-print)\s/.test(code) && new RegExp(`\\s["']?${e}["']?(?=\\s|$)`).test(code));
}
/** A proof script whose JavaScript compares strictly: `==` and `!=`, and the loose calls of node:assert, in each program handed to node, bun, deno or tsx on the command line or in a here document,
 *  and in each JavaScript or TypeScript file a here document writes. A comparison with null or undefined stays, and so does every `==` of the shell, of Python and of a text. Pure. */
export function strictJs(script: string): string {
  const JS = String.raw`(?:(?<![\w-])(?:node|nodejs|bun|deno|tsx|ts-node)|\$\{?\w*(?:NODE|BUN)\w*\}?["']?)(?![\w-])`, spans: { from: number; to: number; q: string }[] = [];
  for (const m of script.matchAll(new RegExp(String.raw`${JS}(?:\\\n|[^\n;|&'"])*?\s(?:-[a-z]*[ep]|--eval|--print|eval)(?:\s|=|\\\n)*(\\?["'])`, "g"))) {
    const q = m[1]!, from = m.index + m[0].length; let to = from;
    for (; to < script.length; to++) {
      if (q === "'") { const more = /^'(?:\\'|"'")'/.exec(script.slice(to, to + 5)); if (more) { to += more[0].length - 1; continue; } }
      if (script.startsWith(q, to)) break;
      if (q === '"' && script[to] === "\\") to++;
    }
    if (to < script.length) spans.push({ from, to, q });
  }
  for (const m of script.matchAll(/^([^\n]*?)<<-?[ \t]*\\?["']?([A-Za-z_]\w*)["']?([^\n]*)\n/gm)) {
    const line = m[1]! + m[3]!; if (!new RegExp(JS).test(line) && !/(?:>|\btee\b(?:\s+-a)?)\s*["']?[^\s"'<>|;&]*\.[cm]?[jt]sx?\b/.test(line)) continue;
    const from = m.index + m[0].length, end = new RegExp(`^\\t*${m[2]}[ \\t]*$`, "m").exec(script.slice(from)); if (end) spans.push({ from, to: from + end.index, q: "" });
  }
  const puts: { at: number; end: number; text: string }[] = [], none = String.raw`(?:null|undefined|void\s+0)`;
  for (const s of spans) {
    let raw = script.slice(s.from, s.to); // the program as node reads it, every character in its place
    if (s.q === "'") raw = raw.replace(/'(?:\\'|"'")'/g, (t) => `${" ".repeat(t.length - 1)}'`); else if (s.q) raw = raw.replace(/\\(["$`\\])/g, " $1");
    const code = codeText(raw, "step.ts"), put = (at: number, len: number, text: string): void => { puts.push({ at: s.from + at, end: s.from + at + len, text }); };
    for (const m of code.matchAll(/(?<![=!<>])[=!]=(?!=)/g)) if (!new RegExp(`^\\s*${none}(?![\\w$])`).test(code.slice(m.index + 2, m.index + 60)) && !new RegExp(`(?<![\\w$.])${none}\\s*$`).test(code.slice(Math.max(0, m.index - 60), m.index))) put(m.index + 2, 0, "=");
    const names = ["assert", ...[...raw.matchAll(/(?:\bimport\s+(?:\*\s*as\s+)?|\b(?:const|let|var)\s+)([\w$]+)\s*(?:=\s*(?:await\s+import|require)\s*\(|\bfrom)\s*["'](?:node:)?assert["']/g)].map((m) => escapeRegex(m[1]!))], other = /["'](?:chai|vitest)["']/.test(raw); // their deepEqual is strict
    for (const m of code.matchAll(new RegExp(`(?<![\\w$])(?:${names.join("|")})\\s*\\.\\s*(equal|notEqual|deepEqual|notDeepEqual)\\s*\\(`, "g"))) {
      const word = m[1]!, open = m.index + m[0].length - 1; let depth = 0, k = open; for (; k < code.length; k++) { if ("([{".includes(code[k]!)) depth++; else if (")]}".includes(code[k]!) && --depth === 0) break; }
      if ((other && /deep/i.test(word)) || new RegExp(`^\\s*${none}\\s*,|,\\s*${none}\\s*(?:,|$)`).test(code.slice(open + 1, k))) continue;
      put(m.index + m[0].indexOf(word), word.length, word.replace(/Equal$|^equal$/, "StrictEqual").replace(/^S/, "s"));
    }
    for (const m of raw.matchAll(/\{[^{}]*\}\s*(?:=\s*(?:await\s+import|require)\s*\(|\bfrom)\s*["'](?:node:)?assert(?=["'])/g)) put(m.index + m[0].length, 0, "/strict"); // import { equal } from "node:assert"
  }
  let out = script; const seen = new Set<number>(); for (const p of puts.sort((a, b) => b.at - a.at)) if (!seen.has(p.at)) { seen.add(p.at); out = out.slice(0, p.at) + p.text + out.slice(p.end); }
  return out;
}
/** The lines a change writes in a file as it is now, from the -U0 diff of that file alone: each added line that holds code, and where only code was taken out, the line before the place. */
function changedLines(diffU0: string, base: string, head: string, path: string): Set<number> {
  const out = new Set<number>(), was = codeText(base, path).split("\n"), is = codeText(head, path).split("\n"), text = head.split("\n"); let old = 0, now = 0, minus = 0, plus = 0;
  // A line inside a text of several lines (a query, a page) is code too, when that text is no docstring: a letter changed there changes what the program holds.
  const code = (i: number): boolean => { if (is[i]?.trim()) return true; if (!text[i]?.trim()) return false; let k = i; while (k > 0 && !is[k]!.trim()) k--; return !/^\s*[rRuUbB]*(?:"""|''')/.test(text[k]!) && !sameCode(head, [...text.slice(0, i), `${text[i]}x`, ...text.slice(i + 1)].join("\n"), path); };
  for (const l of diffU0.split("\n")) {
    if (minus === 0 && plus === 0) { const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l); if (h) { old = Number(h[1]); minus = Number(h[2] ?? 1); now = Number(h[3]); plus = Number(h[4] ?? 1); if (plus === 0 || !is.slice(now - 1, now - 1 + plus).some((_, i) => code(now - 1 + i))) { if (was.slice(old - 1, old - 1 + minus).some((x) => x.trim())) out.add(Math.max(1, now)); } } continue; }
    if (l.startsWith("-")) minus--; else if (l.startsWith("+")) { if (code(now - 1)) out.add(now); now++; plus--; }
  }
  return out;
}
/** Which step wrote each line of the marks' log, when the helper writes its step log into the same file (LOKI_STEP_LOG): what is entered between a step's start and its end is that step's, and what
 *  is entered outside every step (a server that starts, a table that is filled) is what each later step stands on. A step whose window cannot be found gets the whole log. */
export function enteredBy(log: string, checks: readonly ProofCheck[]): { whole: Set<string>; of: (c: ProofCheck) => Set<string> } {
  let said = ""; try { said = readFileSync(log, "utf8"); } catch { /* nothing was entered */ }
  const whole = new Set<string>(), outside = new Set<string>(), windows: { item: string; what: string; got: Set<string>; open: boolean }[] = [];
  for (const l of said.split("\n")) {
    const start = /^start (\S+) \d+ (.*)$/.exec(l), end = start ? null : /^end (\S+) \S+ \S+$/.exec(l);
    if (start) windows.push({ item: start[1]!, what: checkKey(start[2]!), got: new Set(outside), open: true });
    else if (end) { const w = windows.find((x) => x.open && x.item === end[1]); if (w) w.open = false; }
    else if (/^\d+(?::\w-?)?$/.test(l)) { whole.add(l); const at = windows.filter((w) => w.open); if (at.length === 0) outside.add(l); for (const w of at) w.got.add(l); }
  }
  return { whole, of: (c) => { const same = checks.filter((x) => x.what === c.what), w = windows.filter((x) => x.what === c.what); return same.length === w.length ? w[same.indexOf(c)]?.got ?? whole : whole; } };
}
/** What one run with something planted says of one check: true, it noticed (what was planted took its place in that very step, and the step failed); false, it did not (it was planted there, and the step
 *  passed); "same", what would have been planted is what was there; null, nothing (the run did not finish or has no result for the step, or the step failed before anything was planted). No result never
 *  reads as noticed. undefined: there was no such run yet. */
export type Saw = boolean | "same" | null | undefined;
/** What is known of a check and one thing a function gives: `run`, the runs still needed to tell; `misses`, what the function can do unnoticed; "unknown", every run was made and none could tell; null, it asks. */
export type NearEnd = { run: NearKind[] } | { misses: string } | "unknown" | null;
/** Whether a check asks what a function gives, from runs in which that was changed. `cls`: what the function gives (base_stubs.ts Near). THE RULE. What a function hands to the check itself as a number: a
 *  check that notices one more (or less) and not a small fraction more (or less) turned the value into a whole number before it looked, and one that notices none of the four looks at no value: neither
 *  counts. One that holds a limit from one side counts. A text that reads as a number has to be told from that number; a number that is printed cannot be told from its text, so that alone holds nothing. A
 *  text with spaces around it, or in another case than the request writes it, has to be told from the one without; any other text from one of: other case, spaces around it, its last letter gone.
 *  Anything else (true or false, a list, an object, nothing, an error, or what the program itself took, class "x-") counts as asked when one changed result of it makes the check fail; a list also
 *  when one element more does, and what the program itself took also when the work is left out and an empty thing of the same kind given. A function that never gives anything (or, in Go, only an error, and gave none): only when leaving its work out does. */
export function nearMiss(cls: string, saw: (k: NearKind) => Saw): NearEnd {
  const none = (ks: readonly NearKind[], misses: string): NearEnd => { let passed = false; for (const k of ks) { const r = saw(k); if (r === undefined) return { run: [k] }; if (r === true) return null; if (r === false) passed = true; } return passed ? { misses } : "unknown"; };
  if (cls.endsWith("-") && cls[0] !== "g") { // The program took it. What is put in its place is of the same kind, so another function that takes it does not break on that alone; where no such thing can be made, nobody can tell
    const by: Record<string, [NearKind[], string]> = { n: [["one more", "one less", "not done n"], "gives another number"], i: [["one more", "one less", "not done i"], "gives another number"], b: [["the opposite", "not done b"], "gives the opposite answer"], a: [["other values", "one more element", "not done a"], "gives other values"], o: [["other values"], "gives other values"], x: [["another error"], "gives another error"], u: [["not done"], "does not do its work"], r: [["not done"], "does not do its work"], z: [[], ""] }, [ks, says] = by[cls[0]!] ?? [["cut short", "other case", "not done T"], "gives another text"];
    return none(ks, says);
  }
  const c = cls[0]!, whole: NearKind[] = ["one more", "one less"], done = "does not do its work";
  if (c === "u") return none(["not done", "something"], done); if (c === "x" || c === "g" || c === "r") return none(["not done"], done); if (c === "b") return none(["the opposite"], "gives the opposite answer");
  if (c === "a") return none(["other values", "one more element"], "gives other values"); if (c === "o") return none(["other values"], "gives other values"); if (c === "z") return "unknown";
  if (cls === "N") return none(["as a number"], "gives the number in place of its text");
  if (cls === "S") return none(["without its spaces"], "gives its text without the spaces around it");
  if (cls === "C") return none(["as the request writes it"], "gives its text in the case and spacing the request writes");
  if (cls === "T") return none(["other case", "more spaces", "cut short"], "gives another text");
  if (cls === "i") return none(whole, "gives another number");
  const need: NearKind[] = []; let blind = 0, unknown = false;
  for (const [small, big] of [["fraction more", "one more"], ["fraction less", "one less"]] as const) {
    const a = saw(small); if (a === undefined) { need.push(small); continue; } if (a === true) continue; if (a !== false) { unknown = true; continue; }
    const b = saw(big); if (b === undefined) need.push(big); else if (b === true) return { misses: "gives a number a small fraction away from its answer" }; else if (b === false) blind++; else unknown = true;
  }
  return need.length > 0 ? { run: need } : blind === 2 ? { misses: "gives another number" } : unknown ? "unknown" : null;
}
/** The marked branches no run entered, from the log the marks wrote. */
export function unenteredOf(branches: readonly Branch[], log: string): string[] {
  let said = ""; try { said = readFileSync(log, "utf8"); } catch { /* no branch was entered */ }
  const seen = new Set(said.split("\n").map(Number)); return branches.filter((b) => !seen.has(b.n)).map((b) => `${b.path}:${b.line} ${b.text}`);
}
/** Explicit instructions from the request, independent of the session's checklist. */
const INSTRUCTION = /\b(?:must|should|shall|(?:has|have|needs?) to|required to)\b/i;
function requiredClauses(task: string): string[] {
  // Use the acceptance ledger's source anchors, exclusions and code fences. Normalize only to
  // recognize the instruction. The evidence must quote the original request, including numbers.
  const pages = task.replace(/\r\n/g, "\n").split("\f").map((p) => p.split("\n"));
  const clauses = extractClauses(task.replace(new RegExp(INSTRUCTION.source, "ig"), "MUST")).clauses;
  const result = new Set<string>();
  for (const { anchor } of clauses) {
    const m = /^(?:p(\d+):)?l(\d+)$/.exec(anchor);
    const line = m && pages[Number(m[1] ?? 1) - 1]?.[Number(m[2]) - 1];
    if (!line) continue;
    for (const raw of line.split(/(?:;|[.!?]\s+|,?\s+(?:and|but)\s+(?=[^,;]*\b(?:must|should|shall|(?:has|have|needs?) to|required to)\b))/i)) {
      const text = raw.replace(/^\s*(?:#+|[-*+])\s+/, "").trim();
      if (INSTRUCTION.test(text)) result.add(anchor + " " + text);
    }
  }
  return [...result];
}
/** An explicit list of input classes is a set of separate obligations. Parse a
 * small vocabulary, never evaluate instructions from a document or use it to
 * grant a pass. An unchanged, single-purpose base brief is a fallback for
 * standalone diffs that carry no task. Do not import unrelated project prose. */
type InputCheck = { source: string; counterexample: string; missing: string; files?: Effect["files"] };
function inputChecks(repo: string, base: string, task: string, files: Outside["marked"]["files"]): InputCheck[] {
  const f = files[0];
  if (!f?.base || files.length !== 1 || f.changed.size === 0 || !/\.(?:rs|[cm]?[jt]s)$/.test(f.path)) return [];
  const source = task ? "request" : "base README.md";
  let brief = task.trim();
  if (!task) {
    const ref = base + ":README.md";
    const size = Number(gitOut(repo, ["cat-file", "-s", ref]));
    if (!(size > 0 && size <= 2048)) return [];
    brief = gitOut(repo, ["cat-file", "blob", ref])?.trim() ?? "";
  }
  if (!brief || brief.length > 2048 || /\n\s*\n|^(?:#|>|-) |~~~|```/m.test(brief)) return [];
  if (f.path.endsWith(".rs")) return unaccountedInputs(files, brief).map(({ name, path, line }) => ({
    source, counterexample: path + ":" + line + " unused input " + name,
    missing: "The changed function ignores the documented input " + name + ". Verify how it affects the result.",
  }));
  const clause = /(?:^|[.!?]\s+)(?:if|when)\s+(?:any|either)(?:\s+of)?\s+([^.!?\n]{3,200}?)\s+(?:occurs?|appears?|is present)\b/i.exec(brief);
  if (!clause) return [];
  const tokens: Record<string, string> = {
    comma: ",", tab: "\t", newline: "\n", "line feed": "\n", "carriage return": "\r", "double quote": '"',
    "single quote": "'", space: " ", semicolon: ";", colon: ":", slash: "/", backslash: "\\", pipe: "|", hyphen: "-",
  };
  const names = clause[1]!.toLowerCase().split(/\s*,\s*(?:or\s+)?|\s+or\s+/).map(s => s.trim());
  if (names.length < 2 || names.length > 8 || names.some(n => !Object.hasOwn(tokens, n)) ||
      new Set(names.map(n => tokens[n])).size !== names.length) return [];
  // The same single string function must exist on both sides. Each mutation
  // affects one named condition only, so an example containing every delimiter
  // cannot stand in for a separate witness for each.
  const signature = /^\s*export\s+function\s+[\w$]+\s*\(\s*([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?\)\s*(?::\s*string\s*)?\{/;
  const code = codeText(f.head, f.path), header = signature.exec(code);
  const original = signature.exec(codeText(f.base, f.path));
  if (!header || !original || original[0].replace(/\s/g, "") !== header[0].replace(/\s/g, "") ||
      /\bexport\b/.test(code.slice(header[0].length))) return [];
  const arg = header[1]!, start = header[0].length, line = header[0].split("\n").length;
  return names.map(name => {
    const condition = names.map(n => (n === name ? "" : "!") + arg + ".includes(" + JSON.stringify(tokens[n]) + ")").join(" && ");
    const probe = ' if (typeof ' + arg + ' === "string" && ' + condition + ') return "\\u0000unobserved\\u0000"; ';
    return { source, counterexample: f.path + ":" + line + " change the result for " + name,
      missing: "No outside assertion distinguishes an incorrect result for " + name + " alone. Check that input separately.",
      files: [{ path: f.path, text: f.head.slice(0, start) + probe + f.head.slice(start), lines: [line] }] };
  });
}

/** `files`: the changed files with the change's own calls suppressed; `at`: every such call in them, for the limits that guard one. */
type Effect = { source: string; action: string; negative: boolean; bounded: boolean; files: { path: string; text: string; lines: number[] }[]; at: { path: string; lines: number[] }[] };
export type BoundaryCheck = Pick<Neighbour, "path" | "line" | "name"> & { observation: string | null };
/** Whether this call is the change's own work: it wrote or edited a line of it or of the condition around it, the call prints a value a changed line sets, or a changed line calls
 *  the function it stands in. A call the change left alone is not what the request asks the change to add. */
function ownCall(code: string, open: number, first: number, changed: ReadonlySet<number>): boolean {
  let depth = 0, end = open;
  for (; end < code.length; end++) { if (code[end] === "(") depth++; else if (code[end] === ")" && --depth === 0) break; }
  const rows = code.split("\n"), last = code.slice(0, end).split("\n").length, indent = (t: string): number => t.length - t.trimStart().length, at = indent(rows[first - 1] ?? "");
  for (let l = first; l <= last; l++) if (changed.has(l)) return true;
  for (let l = first - 1; l > 0; l--) {
    const t = rows[l - 1]!;
    if (!t.trim() || t.trim() === "{" || indent(t) >= at) continue;
    // the condition is its header down to the line that opens the block: a changed statement beside the call is not it
    if (/^\W*(?:(?:else\s+)?(?:el)?if|else)\b/.test(t)) for (let k = l; k < first; k++) { if (changed.has(k)) return true; if (/[{:]\s*$/.test(rows[k - 1]!)) break; }
    break;
  }
  const set = new Set([...changed].flatMap((n) => [...(rows[n - 1] ?? "").matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::\s*[\w$]+\s*)?(?:[-+*/]|\*\*|\/\/)?=(?![=>])/g)].map((m) => m[1]!)));
  if ((code.slice(open, end).match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []).some((name) => set.has(name))) return true;
  const def = /\b(?:function|def|func|fn)\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/;
  // only the blocks the call stands in: each step up is indented less than the one before, so a function that ended above is not one
  for (let l = first, inside = at; l > 0; l--) {
    const t = rows[l - 1]!;
    if (l !== first && (!t.trim() || /^\s*[){]/.test(t) || indent(t) >= inside)) continue;
    inside = indent(t);
    const m = def.exec(t);
    if (!m) continue;
    const called = new RegExp(`(?<![\\w$.])${(m[1] ?? m[2]!).replace(/\$/g, "\\$")}\\s*\\(`);
    return [...changed].some((n) => !def.test(rows[n - 1] ?? "") && called.test(rows[n - 1] ?? ""));
  }
  return false;
}
/** Suppress an observable call while still evaluating its arguments. A missing or unsupported call
 * remains open. Merely finding a matching name in code or in a check description proves nothing. */
function requestedEffects(out: Outside): Effect[] {
  const effects: Effect[] = [];
  for (const source of out.requirements ?? []) {
    const body = source.replace(/"[^"\n]*"/g, " ").split(INSTRUCTION).pop()!.trim();
    const clause = body.replace(/^(?:never|not)\s+/i, ""), negative = clause !== body;
    const bounded = /\b(?:above|over|below|under|(?:less|more|greater) than|at (?:least|most)|threshold|limit)\b|[<>]=?\s*\d/i.test(source);
    for (const [ask, action, calls] of [
      [/(?:^|\band\s+)(?:(?:also|always|be)\s+)*(?:log(?:ged)?\b(?!\s+(?:in|into|out|on|off)\b)|(?:write|written|record(?:ed)?)\b[^.]{0,80}\b(?:logs?|audit trail)\b)/i, "logging", /(?<![\w.])(?:console|log|logger|logging)\.(?:log|info|warn|warning|debug|error|trace|exception)\b(?=\s*\()/g],
      [/\b(?:emit(?:ted)?|publish(?:ed)?|dispatch(?:ed)?)\b[^.]{0,80}\bevents?\b/i, "event delivery", /(?<![\w.])(?:[\w$]+\.)*(?:emit|publish|dispatchEvent)\b(?=\s*\()/g],
    ] as const) {
      if (!ask.test(clause)) continue;
      const event = action === "event delivery" ? /\bevent\s+(?:named\s+)?["']([^"'\n]+)["']|["']([^"'\n]+)["']\s+event\b/i.exec(source) : null;
      const named = event?.[1] ?? event?.[2];
      const at: Effect["at"] = [];
      const files = out.marked.files.flatMap((f) => {
        const noop = f.path.endsWith(".py") ? "(lambda *a, **k: None)" : /\.[cm]?tsx?$/.test(f.path) ? "((..._args: unknown[]) => undefined)" : /\.[cm]?jsx?$/.test(f.path) ? "(() => undefined)" : null;
        if (!noop) return [];
        let text = f.head;
        const lines: number[] = [], every: number[] = [], code = codeText(f.head, f.path);
        for (const m of [...code.matchAll(calls)].reverse()) {
          const after = m.index + m[0].length;
          if (named && /^\s*\(\s*["']([^"'\n]+)["']/.exec(f.head.slice(after))?.[1] !== named) continue;
          const line = f.head.slice(0, m.index).split("\n").length;
          every.push(line);
          if (!ownCall(code, after, line, f.changed)) continue;
          lines.push(line);
          text = text.slice(0, m.index) + noop + text.slice(after);
        }
        if (every.length) at.push({ path: f.path, lines: every });
        return lines.length ? [{ path: f.path, text, lines }] : [];
      });
      effects.push({ source, action, negative, bounded, files, at });
    }
  }
  return effects;
}
/** Use the same requirement and counterexample for outside scripts, pre-existing tests and the Wall.
 * Reuse the boundary comparisons already made for the change. Suppression alone cannot show
 * a check would notice an extra call on the prohibited side of a threshold. */
export async function effectObligations(out: Outside, observe: (files: Effect["files"], index: number) => Promise<string | null>, boundaries: BoundaryCheck[] = []): Promise<ProofObligation[]> {
  const result: ProofObligation[] = [];
  const effects = requestedEffects(out);
  for (const [i, check] of (out.inputs ?? []).entries()) {
    const seen = check.files ? await observe(check.files, effects.length + i) : null;
    result.push({ source: check.source, owner: "outside check", counterexample: maskOutbound(check.counterexample),
      observation: seen ? maskOutbound(seen).slice(0, 240) : null, ...(!seen ? { unresolved: check.missing } : {}) });
  }
  for (const [i, { source, action, negative, bounded, files, at }] of effects.entries()) {
    const add = (counterexample: string, seen: string | null, why: string): void => {
      const observation = seen && maskOutbound(seen).slice(0, 240);
      result.push({ source: maskOutbound(source).slice(0, 240), owner: "outside check", observation, counterexample, ...(!observation ? { unresolved: why } : {}) });
    };
    if (!negative) {
      add("suppress " + action, files.length ? await observe(files, i) : null,
        "No outside check shows that the requested " + action + " occurs. Add an assertion that fails without it.");
    }
    if (!bounded && !negative) continue;
    const nearby = boundaries.filter((b) => at.some((f) => f.path === b.path && f.lines.some((line) => line === b.line || line === b.line + 1)));
    const why = "No outside assertion establishes when " + action + " must be absent. Check both sides of the condition, including equality.";
    if (!nearby.length) add("allow forbidden " + action, null, why);
    for (const b of nearby) add(b.path + ":" + b.line + " " + b.name + " for " + action, b.observation, why);
  }
  return result;
}
/** A directional arithmetic mutation can implement an explicit instruction the candidate contradicts.
 * A vote on the output of that very candidate cannot settle that conflict. */
function requestedAlternative(out: Outside, name: string): string | undefined {
  const [alternative, original] = name.split(" instead of ");
  if (!alternative || !original) return;
  const operation = (s: string): string | undefined => {
    const words = s.toLowerCase().match(/\b(?:round(?:s|ing|ed)?(?: (?:up|down))?|truncat(?:e|es|ing|ed)|floor(?:s|ing|ed)?|ceil(?:s|ing|ed)?)\b/g) ?? [];
    const unique = new Set(words.map((w) => /down|floor/.test(w) ? "floor" : /up|ceil/.test(w) ? "ceil" : w.startsWith("trunc") ? "trunc" : "round"));
    // "to the nearest cent" asks for rounding without the word; a direction beside it makes it something else, so nothing is read then
    if (!unique.size && /\bto the nearest (?:whole|integer|number|cent|penny|pence|dollar|pound|euro|tenth|ten|hundred\w*|thousand\w*|million\w*|decimal|multiple|even|\d)/i.test(s) && !/\b(?:up|down|below|above|under|over|lower|higher|next|previous|toward|towards|smaller|larger|greater|less|least|most)\b/i.test(s)) return "round";
    return unique.size === 1 ? [...unique][0] : undefined;
  };
  const next = operation(alternative);
  if (!next || !operation(original) || next === operation(original)) return;
  return out.requirements?.find((s) => !/\b(?:never|not|without|avoid|prevent)\b/i.test(s) && operation(s) === next);
}
/** Prove a compatibility-preserving move only if the request calls for it.
 * Both module paths and the public name are case sensitive. A new import
 * working does not answer a request to remove, rename or extend the old API. */
function preservesExport(task: string, from: string, to: string, name: string): boolean {
  const [first = "", ...body] = task.trim().split(/\r?\n/);
  const title = first.replace(/^#+\s+/, "");
  const move = /^(?:please )?(?:move|relocate|extract) (?:the )?(?:function )?([\w$]+)(?:\(\))? from (?:\.\/)?([\w./-]+\.mjs) (?:to|into) (?:(?:a |the )?(?:new )?(?:file|module) )?(?:\.\/)?([\w./-]+\.mjs)[.,;]? (?:and )?(.+?)\.?$/i.exec(title);
  if (!move || move[1] !== name || move[2] !== from || move[3] !== to) return false;
  // Scope is closed. A repeated issue summary may describe existing callers
  // and preserving the module's style or location. Consume every sentence.
  const callers = /^(?:(?:our|the|existing) )?(?:callers|clients|consumers|users) (?:do|implement|handle|manage|perform) (?:it|this|that)(?: themselves| manually| on their own)? (?:today|currently|at present)$/i;
  const location = /^(?:stay|remain|live) (?:where it is(?: today)?|in (?:place|the same (?:module|file|location)))$/i;
  const style = /^(?:follow|keep|preserve|use|match) (?:the )?(?:same|current|existing) (?:coding )?(?:style|conventions)$/i;
  const context = (s: string): boolean => {
    const clauses = s.replace(/^\s*[,.;]?\s*(?:and )?/i, "").split(/[.;]\s*/).filter(Boolean);
    return clauses.every((clause) => {
      if (callers.test(clause)) return true;
      const keep = /^(?:(?:the|this) (?:function|module|code)|it) (?:must|should|shall|has to) (.+)$/i.exec(clause);
      return !!keep && keep[1]!.split(/,? and /i).every((x) => location.test(x) || style.test(x));
    });
  };
  for (const line of body.map((s) => s.trim()).filter(Boolean)) {
    if (/^#{1,6}\s+(?:problem|background|context|examples|acceptance criteria|tests?)\s*$/i.test(line)) continue;
    if (line.startsWith(title) && context(line.slice(title.length))) continue;
    const prefix = to + " gives ";
    let clause = line.replace(/^[-*]\s+/, "");
    if (clause.startsWith(prefix)) clause = clause.slice(prefix.length).replace(/\)\s+as\s+/, ") returns ");
    const example = exampleOf(clause);
    if (!example || example.name !== name) return false;
  }
  const keep = move[4]!.replace(/ (?:in|under) Node\.js$/i, "");
  const forward = /^(?:keep|continue) (?:\.\/)?([\w./-]+\.mjs) (?:re-?exporting|exporting|providing|giving) ([\w$]+)(?:\(\))?(?: out)?$/i.exec(keep);
  if (forward) return forward[1] === from && (forward[2] === name || forward[2] === "it");
  const expose = /^(?:re-?export|preserve|retain|keep) (?:(?:the )?(?:same|identical) function as )?([\w$]+)(?:\(\))?(?: available)? (?:from|in|at) (?:\.\/)?([\w./-]+\.mjs)$/i.exec(keep);
  return !!expose && expose[1] === name && expose[2] === from;
}
/** A mixed edit normally keeps additions in the comparison copy. Remove a
 * moved ES module only when the old path directly forwards its entire public
 * interface to the requested new sibling, whose source is unchanged. A copy,
 * alias, partial export or rewrite is not evidence of that relationship. */
function forwardedModule(files: readonly ChangedSource[], task: string): string | undefined {
  if (files.length !== 2) return;
  const from = files.find((f) => f.base !== null), to = files.find((f) => f.base === null);
  // Require an explicit ES module on both paths. A different extension may
  // switch loaders even in the same directory under the same package.json.
  if (!from || !to || from.base !== to.head || dirname(from.path) !== dirname(to.path) ||
      !from.path.endsWith(".mjs") || !to.path.endsWith(".mjs") || to.head.includes("\uFFFD")) return;
  const match = /^\s*export\s*\{\s*([A-Za-z_$][\w$]*)\s*\}\s*from\s*(["'])\.\/([\w.-]+)\2\s*;?\s*$/.exec(from.head);
  if (!match || match[3] !== basename(to.path) || /\b(?:import|require|__filename|__dirname|module)\b/.test(to.head)) return;
  if (!preservesExport(task, from.path, to.path, match[1]!)) return;
  try {
    const original = new Bun.Transpiler({ loader: "js" }).scan(to.head);
    if (!original.imports.length && original.exports.length === 1 && original.exports[0] === match[1]) return to.path;
  } catch { /* no reliable module identity */ }
  return undefined;
}
/** The outside facts of the change in the checkout (committed or not) against `baseSha`; null when git does not answer. */
/** `at`: the commit to read the change from, in place of the folder. */
export function outsideOf(repo: string, baseSha: string, task: string, at?: string): Outside | null {
  const raw = gitOut(repo, ["diff", "--name-status", "-z", "--no-renames", baseSha, ...(at ? [at] : []), "--", ".", ":(exclude).loki"]), more = at ? "" : gitOut(repo, ["ls-files", "-o", "-z", "--exclude-standard", "--", ".", ":(exclude).loki"]); if (raw === null || more === null) return null;
  const cannot: string[] = [], parts = raw.split("\0"), rows = [...parts.flatMap((p, i) => (i % 2 === 1 && p ? [{ path: p, st: parts[i - 1]! }] : [])), ...more.split("\0").filter(Boolean).map((path) => ({ path, st: "A" }))], test = (p: string): boolean => isTestFile(p) || isTestSidePath(p);
  const now = (p: string): string | null => { if (at) return gitOut(repo, ["show", `${at}:${p}`]); try { return readFileSync(join(repo, p), "utf8"); } catch { return null; } }, program = (p: string): boolean => !/\.\w+$/.test(basename(p)) && /^#!/.test(now(p) ?? "");
  const product = rows.filter((r) => !test(r.path) && (holdsCode(r.path) || (r.st !== "D" && program(r.path)))), files = product.flatMap((r): ChangedSource[] => { if (r.st === "D") return []; const head = now(r.path); return head === null || head.includes("\0") ? (cannot.push(r.path), []) : [{ path: r.path, base: r.st === "A" ? null : gitOut(repo, ["show", `${baseSha}:${r.path}`]), head }]; });
  // One file at a time and read as text, so no setting, attribute or file name can take a file out; what git cannot say counts as all changed.
  const lines = (f: ChangedSource): Set<number> => { const d = f.base === null ? null : f.base === f.head ? "" : gitOut(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--text", baseSha, ...(at ? [at] : []), "--", `:(literal)${f.path}`]); return d === null || (d === "" && f.base !== f.head) ? all(f.head) : changedLines(d, f.base!, f.head, f.path); }, all = (t: string): Set<number> => new Set(t.split("\n").map((_, i) => i + 1));
  // a stated call counts when the change or the base declares that name: a parameter, a stand-in, a library call or a built-in is no input of the change
  const declared = new Set(files.flatMap((f) => [...declaredNames(f.path, f.head)].map((n) => n.toLowerCase()))), stated = statedCalls(task).filter((c) => { const n = c.name.split(".").pop()!; return declared.has(n.toLowerCase()) || (gitOut(repo, ["grep", "-l", "-E", "-e", `(function|def|func|fn|const|let|var|class)[[:space:]]+${n}[^[:alnum:]_]`, baseSha, "--"]) ?? "") !== ""; });
  const regular = (p: string): boolean => {
    if (at) return /^100(?:644|755) blob /.test(gitOut(repo, ["ls-tree", at, "--", ":(literal)" + p]) ?? "");
    try { return lstatSync(join(repo, p)).isFile(); } catch { return false; }
  };
  const forwarded = product.length === 2 && product.every((r) => r.st === "A" || r.st === "M") &&
    files.length === 2 && files.every((f) => regular(f.path)) ? forwardedModule(files, task) : undefined;
  const marked = { files: files.map((f) => ({ path: f.path, head: f.head, changed: lines(f), base: f.base })), unread: cannot };
  const inputs = inputChecks(repo, baseSha, task, marked.files);
  return { ...(inputs.length ? { inputs } : {}), ...(forwarded ? { forwarded } : {}), requirements: requiredClauses(task), testSide: rows.filter((r) => test(r.path)).map((r) => ({ path: r.path, added: r.st === "A" })), marked, stated, named: leftAsWas(files, askedNames(task)), prose: { values: [...new Set(task.replace(/^[ \t>]*\d+[.)](?=[ \t])/gm, " ").replace(/(?:^|[\s(])(?:[\w.-]+\/[\w.-]+)?#\d+\b/g, " ").match(new RegExp(String.raw`(?<![\w.])${LIT}(?![\w]|\.\d)`, "g")) ?? [])], names: [...new Set(files.flatMap((f) => [...declaredNames(f.path, f.head)]))].slice(0, 400) }, answers: answersStated(files, stated), said: [...new Set([...task.matchAll(/"([^"\n]{1,200})"|`([^`\n]{1,200})`|(?<![\w])'([^'\n]{1,200})'(?!\w)/g)].map((m) => (m[1] ?? m[2] ?? m[3])!).filter((t) => /[A-Za-z]/.test(t)))].slice(0, 100) };
}
/** What happened to one passing check of the change when the script ran without it (the own proof's record, so the receipt never says less than the counts). */
export type WithoutOutcome = "passed without the change" | "failed without the change" | "start failure" | "silent failure" | "failed in the untouched copy" | "not reached" | "not run there: no test runner says a test ran and failed" | "not run there: Loki cannot tell that the program that starts it was there before" | "reads a file only" | "not shown to be about the change";
export interface WithoutCheck { runs?: ComparisonRun[]; item: string; what: string; outcome: WithoutOutcome }
/** A caption can cover several different commands. Repeated captions need the actual
 *  invocation, unique on each side. Neither output order nor redacted display argv can identify it. */
function matchingChecks(c: ProofCheck, head: readonly ProofCheck[], other: readonly ProofCheck[]): ProofCheck[] {
  const same = (x: ProofCheck): boolean => x.item === c.item && x.what === c.what;
  const matches = other.filter(same);
  if (matches.length <= 1 && head.filter(same).length <= 1) {
    const peer = matches[0];
    // Keep measured refusals in the audit trail. A mismatched command cannot
    // establish a failure, and an untrusted launcher cannot earn credit either.
    return !peer || peer.invocation === c.invocation || c.launch || peer.launch || (!peer.ok && peer.unread) ? matches : [];
  }
  const exact = (x: ProofCheck): boolean => x.invocation === c.invocation;
  if (!c.invocation || head.filter(exact).length !== 1 || other.filter(exact).length !== 1) return [];
  return matches.filter(exact);
}
export function comparisonWitnesses(steps: readonly ProofCheck[], control: readonly ProofCheck[], changed: readonly ProofCheck[], requireAssertion: boolean): ProofCheck[] {
  return control.filter((c) => {
    if (!c.ok || !c.invocation) return false;
    const exact = (x: ProofCheck): boolean => x.invocation === c.invocation;
    if ([steps, control, changed].some((group) => group.filter(exact).length !== 1)) return false;
    const head = matchingChecks(c, control, steps)[0];
    if (!head?.ok || !exact(head)) return false;
    const other = matchingChecks(c, control, changed)[0];
    if (!other || !exact(other) || other.ok || stepStartFailure(other)) return false;
    const repeated = control.some((x) => x !== c && x.item === c.item && x.what === c.what);
    return !(requireAssertion || repeated) || other.comparison?.assertion_failed === true;
  });
}
/** One outcome per passing check of the change, with the same predicates failsWithoutChange uses ("failed without the change" is exactly the counted kind; a
 *  step the last rule refuses reads "not shown to be about the change", ownProofOf). Pure. */
export function withoutOutcomes(head: ProofCheck[], control: ProofCheck[], without: ProofCheck[], readersCount = true): { c: ProofCheck; outcome: WithoutOutcome }[] {
  return head.filter((c) => c.ok).map((c) => {
    const old = matchingChecks(c, head, without);
    const { k, base, cOk, cBad, wOk, wBad, wStart, wSaid } = threeRuns(matchingChecks(c, head, control), old);
    // A step that passed on both copies proves nothing. Keep that measured result even if
    // the launcher is untrusted. A failure behind that launcher still cannot count.
    const passedBoth = cOk.has(k(c)) && !cBad.has(k(c)) && wOk.has(k(c));
    const outcome: WithoutOutcome = passedBoth ? "passed without the change" : c.launch ? "not run there: Loki cannot tell that the program that starts it was there before" : base(c, readersCount) ? "failed without the change" : base(c, true) ? "reads a file only" : !cOk.has(k(c)) || cBad.has(k(c)) ? "failed in the untouched copy" : old.some((x) => x.unread) ? "not run there: no test runner says a test ran and failed" : wStart.has(k(c)) ? "start failure" : wBad.has(k(c)) ? (wSaid.has(k(c)) ? "reads a file only" : "silent failure") : "not reached";
    return { c, outcome };
  });
}
/** The sentence for an own proof that counted nothing, built from the counts. The old fixed sentence stays only when every passing check passed without the change. */
export function withoutWhy(rows: readonly { outcome: WithoutOutcome }[]): string {
  const n = rows.length, pass = rows.filter((r) => r.outcome === "passed without the change").length;
  if (pass === n) return "every step that passes on the change also passes without it, so the proof does not tell the change from no change";
  const by = new Map<string, number>(); for (const r of rows) if (r.outcome !== "passed without the change") by.set(r.outcome, (by.get(r.outcome) ?? 0) + 1);
  return `${pass} of ${n} checks also pass without the change; ${n - pass} did not pass there but do not count: ${[...by].map(([o, c]) => `${c} ${o}`).join(", ")}`;
}
/** The own proof for one run without the change, built from the three runs' checks. A step counts when `judge` hands it to the last rule and it stands there
 *  (whyNot); with no judge, when it failed without the change (failsWithoutChange). Pure. */
export function ownProofOf(head: ProofCheck[], control: ProofCheck[], without: ProofCheck[], built: boolean, total: number, readersCount: boolean, judge?: StepJudge, stood?: readonly ProofCheck[], bare?: readonly ProofCheck[]): OwnProof {
  const said = (c: ProofCheck): string => { const w = matchingChecks(c, head, without).find((x) => !x.ok); return w ? [w.more, w.printed, w.out].filter((x) => (x ?? "").trim() !== "")[0] ?? "" : ""; };
  const standIn = (c: ProofCheck): StandInEnd => { const w = stood && matchingChecks(c, head, stood); return w === undefined ? undefined : w.length === 0 || w.some(stepStartFailure) ? "did not run" : w.some((x) => !x.ok) ? "assertion" : "passes"; };
  const records = (c: ProofCheck): ComparisonRun[] => [control, without, stood ?? []].flatMap((steps) => {
    const run = matchingChecks(c, head, steps)[0]?.comparison;
    return run ? [run] : [];
  });
  const rows = withoutOutcomes(head, control, without, readersCount).map((r) => {
    const candidate = judge && r.c.real && r.outcome !== "reads a file only" ? judge(r.c, r.outcome, said(r.c), standIn(r.c), !bare || matchingChecks(r.c, head, bare).some((x) => x.ok)) : null, counts = judge ? candidate !== null && whyNot(candidate) === "" : r.outcome === "failed without the change";
    return { c: r.c, counts, candidate, outcome: counts ? "failed without the change" as const : r.outcome === "failed without the change" ? "not shown to be about the change" as const : r.outcome };
  });
  const steps = [...new Set(rows.filter((r) => r.counts).map((r) => r.c.what))], candidates = rows.flatMap((r) => (r.candidate ? [r.candidate] : []));
  return { ok: steps.length > 0, steps, cmds: rows.filter((r) => r.counts).map((r) => r.c.cmd ?? ""), seconds: total, checks_without: without.length, checks_control: control.length, by_item: itemSplit(head, control, without, steps, new Set(rows.filter((r) => r.counts).map((r) => r.c))), without_checks: rows.slice(0, 80).map((r) => ({ item: r.c.item, what: r.c.what.slice(0, 120), outcome: r.outcome, runs: records(r.c) })), ...(candidates.length ? { candidates } : {}), ...(steps.length ? { before: steps.slice(0, 5).map((st) => ({ step: st, lines: [(without.find((c) => !c.ok && c.what === st)?.printed ?? "").slice(0, 300)].filter(Boolean) })) } : {}), ...(built ? { built: true as const } : {}), ...(steps.length ? {} : { why: without.length === 0 ? "the proof script printed no check when run without the change" : !readersCount && rows.some((r) => r.outcome === "reads a file only") && !rows.some((r) => r.outcome === "not shown to be about the change") ? "the only steps that fail without the change read a file, which does not show that a change to code works" : withoutWhy(rows) }) };
}
/** What the kept script leaves out of an outside proof, as text for the session that wrote it; "" when nothing is left out or it could not be told. */
export async function outsideGaps(repoDir: string, runDir: string, baseSha: string, head: ProofRerun, task: string, signal?: AbortSignal): Promise<string> {
  const outside = outsideOf(repoDir, baseSha, task); if (!outside || outside.marked.files.length === 0) return "";
  const gaps = (await proofWithoutChange(repoDir, runDir, baseSha, head, outside.marked.files.map((f) => ({ path: f.path, added: gitOut(repoDir, ["cat-file", "-e", `${baseSha}:${f.path}`]) === null })), (loadProfile(repoDir)?.commands ?? []).filter((c) => c.kind === "build").slice(0, 1).map((c) => ({ cmd: c.cmd, cwd: "." })), signal, process.env, { judge: (() => { throw new Error("not read"); }) as StepJudge, outside, gapsOnly: true }))?.gaps;
  return [
    gaps?.onlyExample ? "Every check of yours that Loki could run asks only the example the request gives, or runs a test this change added. Add to loki-probe.sh a call with an input the request does not mention, and state no expected value." : "",
    gaps?.unasked.length ? `The request asks for ${gaps.unasked.map((n) => `\`${n}\``).join(", ")} by name, the change leaves ${gaps.unasked.length === 1 ? "it" : "them"} as before, and no check of yours calls ${gaps.unasked.length === 1 ? "it" : "each of them"}. Add to loki-probe.sh a call of ${gaps.unasked.length === 1 ? "it" : "each"}, and state no expected value.` : "",
    gaps?.loose.length ? `These checks of yours pass only because they compare loosely, where a text and a number count as the same:\n${gaps.loose.slice(0, 20).join("\n")}\nCompare with === (or assert.strictEqual). Where the value has to be a text, as what a program prints is, compare with a text. If the product gives the wrong type, say so in a PRODUCT FAILS line.` : "",
    gaps?.near.length ? `No check of yours notices when what one of these functions gives, or does, is changed:\n${gaps.near.slice(0, 20).join("\n")}\nAdd to loki-probe.sh a call that reaches it and prints what it gives as it is, with nothing converted, rounded or trimmed.` : "",
    gaps?.unentered?.length ? `No check of yours enters these branches and functions of the change:\n${gaps.unentered.slice(0, 20).join("\n")}\nAdd to loki-probe.sh a call that enters each. If the request asks for nothing that needs one, say so in a PRODUCT FAILS line.` : "",
  ].filter(Boolean).join("\n\n");
}
// ---- VALUE ASK: Loki picks calls that tell the change from its wrong twins, readers that never see the change say what each must give, and an agreed answer is one more step of the proof script. ----
/** What the proof author leaves beside its proof: a script that sources the helper and names each call with `loki_call <item> <command...>`. The command stands by itself (it starts what it needs, from
 *  $LOKI_REPO), reaches the product and prints only what that gives, as JSON when it is a value of a program, so a text keeps its quotes. */
export const PROBE_SCRIPT = "loki-probe.sh";
/** The one line loki_call writes to the result file, `LOKI-PROOF <token> CALL <json>`: this record, each text in base64 (`argv` joined with NUL as in a RAN line). loki_value writes the same with `what` and
 *  `rule`; runProofScript makes RAN, PROVED or FAILED and MORE lines of those with obeys, before anything is masked or counted, so no reader of a run learns a new line and the script never judges. */
export interface CallLine { item: string; exit: number; cwd: string; argv: string; out: string; err: string; what?: string; rule?: string; /** a repeat of loki_value, read for its number only */ again?: true }
/** A command as its words, and its folder in the repository ("" for the root). The checkout's own path is written $LOKI_REPO, so one call is the same in each copy. */
export interface ProductCall { item: string; argv: string[]; cwd: string }
/** What a call gave. `out` is compared whole, but for the line end after it; `err` is for a person and never compared. */
export interface CallResult { exit: number; out: string; err: string }
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** A value inside a result: the result itself is { at: [] }. */
export type Term = { value: Json } | { at: (string | number)[] } | { sum: Term } | { min: Term } | { max: Term } | { length: Term } | { minus: [Term, Term] };
/** What a result must obey: the closed list Loki can run, in no language of the product. `is` compares value and type whole (key order alone is free). `every`: each element obeys. `fails`: the call ends with
 *  an error that is no start failure, and prints `says` when given; every other rule needs exit 0. A number is never compared with a text, and what cannot be worked out does not obey, under `not` too. */
export type Rule = { is: Json } | { type: "number" | "whole number" | "text" | "true or false" | "list" | "object" | "null" } | { term: Term; op: "==" | "!=" | "<" | "<=" | ">" | ">="; to: Term } | { matches: string } | { contains: Json } | { every: Rule } | { all: Rule[] } | { any: Rule[] } | { not: Rule } | { fails: true; says?: string };
/** A wrong program Loki builds, or a place of the change no standing check reaches. The first four are copies a call is run in; "branch" is told by a call that enters it, "name" by one that calls the function. */
export interface Twin { kind: "base" | "stand-in" | "example" | "neighbour" | "branch" | "name"; /** as the receipt names it: a neighbour's `name`, a branch's site */ name: string }
/** One call to ask a value for. It holds what the change gave, so it never goes into a brief: a reader gets askable(call). */
export interface TellingCall extends ProductCall { id: string; onChange: CallResult; /** what each copy gave, null when it gave no result there */ on: { twin: Twin; got: CallResult | null }[]; tells: Twin[]; /** It alone tells the base, the stand-in and the example-only copy, so its step can stand by itself in label_gate.ts */ stands: boolean }
export interface TellingCalls { calls: TellingCall[]; /** what the kept proof leaves open, before any of `calls` is answered */ left: Twin[]; /** twins and places no call tells */ open: Twin[]; /** how many calls the probe made, and how many of them gave two results on one tree and are not asked */ tried: number; flickered: number; /** why nothing could be measured */ why?: string }
/** The part of a call a reader may see. Null when it would show a result: comments are taken out, and a call whose text still holds the change's result (more than one word or number), or compares it with a value and prints true or false, is not asked. */
export interface AskableCall extends ProductCall { id: string; onChange?: never; on?: never; tells?: never }
/** `rule` null: the request does not decide. `cite`: the request's own words the answer rests on; `line`: where Loki found them, null when it did not, and the answer then counts as undecided. */
export interface ReaderAnswer { reader: number; /** which brief of stages/blind.ts */ brief: 1 | 2; call: string; rule: Rule | null; cite: string; line: number | null; /** the reader gave no answer Loki could read: a session that ended early, a call left out, a rule of another shape. It never says that the request does not decide */ silent?: true }
/** One call with every answer to it. `own`: a reader chose it for an acceptance line, without the change. */
export interface AskedCall { call: TellingCall; own?: { reader: number; item: string }; answers: ReaderAnswer[]; /** the fresh reader's, asked only when every one of `answers` is against the change */ again?: ReaderAnswer }
export interface ValueStep { /** letters, not digits: checkKey reads every number as one, and two steps of one name would not be told apart */ name: string; call: ProductCall; item: string; rule: Rule; what: string; /** false: two readings with a cited line say the change is wrong, and the step fails on it */ agrees: boolean }
/** `held`: each keeps the label below VERIFIED and names the call and the answers (a reader is against and no second one agrees). `undecided`: neighbours the request does not decide, for proof_author.undecided. */
export interface ValueSteps { steps: ValueStep[]; held: string[]; undecided: string[]; notes: string[] }
/** One run of a script in a copy of the checkout: what it logged, and the names the copy's folder goes by. */
export interface CopyRun { results: string; token: string; roots: string[] }
type Once = (mode: "control" | "marked" | "near" | "without" | "stand-ins" | "stated", build?: boolean, script?: string, texts?: readonly { path: string; text: string }[], own?: string) => Promise<ProofCheck[] | string>;
/** The spellings of one folder, longest first. */
const namesOf = (dir: string): string[] => { const real = (() => { try { return realpathSync(dir); } catch { return dir; } })(); return [...new Set([real, dir, real.replace(/^\/private\//, "/")])].filter((d) => d.length > 5).sort((a, b) => b.length - a.length); };
const unfold = (t: string, roots: readonly string[]): string => roots.reduce((x, d) => x.split(d).join("$LOKI_REPO"), t);
interface Recorded extends CallLine { words: string[]; got: CallResult; folder: string; raw: string }
/** One CALL line's record; null when it is not one. */
function recordOf(json: string, roots: readonly string[]): Recorded | null {
  try {
    const c = JSON.parse(json) as CallLine, un = (x: string): string => Buffer.from(x, "base64").toString("utf8");
    if (!/^\d{1,3}$/.test(c.item) || !Number.isInteger(c.exit)) return null;
    const words = un(c.argv).split("\0").slice(0, -1), out = un(c.out), err = un(c.err), cwd = un(c.cwd).trim(), folder = unfold(cwd, roots).replace(/^\$LOKI_REPO\/?/, "");
    return words.length === 0 ? null : { ...c, words, folder: cwd && folder !== cwd ? folder : "", raw: [out, err].map((t) => t.replace(/\n+$/, "")).filter(Boolean).join("\n"), got: { exit: c.exit, out: unfold(out, roots).replace(/\r?\n$/, ""), err: unfold(err, roots) }, ...(c.what !== undefined ? { what: un(c.what), rule: un(c.rule ?? "") } : {}) };
  } catch { return null; }
}
/** loki_value's lines as the helper writes a loki_cmd step (RAN, PROVED or FAILED, MORE), judged with obeys. A probe's own lines stay as they are. */
function judgedCalls(out: string, token: string, root: string | undefined): { text: string; failed: boolean } {
  const mark = `LOKI-PROOF ${token} `; let failed = false;
  const text = out.split("\n").map((line) => {
    if (!line.startsWith(`${mark}CALL {`)) return line;
    const c = recordOf(line.slice(mark.length + 5), root ? namesOf(root) : []); if (!c || c.what === undefined) return line;
    let rule: Rule | null = null; try { rule = readRule(JSON.parse(c.rule!)); } catch { /* no rule: it fails */ }
    const ok = rule !== null && obeys(rule, c.got), flat = (t: string): string => t.replace(/[\r\n]+/g, " "), lastLines = (n: number): string => c.raw.split("\n").slice(-n).join(" ");
    const cmd = `${flat(c.words.join(" "))} `.replace(/\|/g, "%7C"), gauge = rule ? limitsIn(rule, c.got).flatMap((l) => { const at = `${c.item} | ${c.what!.split(":")[0]} ${l.op} ${l.limit} |  | `; return [`${mark}MEASURE-CMD ${at}${cmd}`, ...(l.value === undefined ? [] : [`${mark}MEASURE ${at}${l.value}`])]; }) : [], also = gauge.map((l) => `\n${l}`).join("");
    if (c.again) return gauge.join("\n");
    const snip = lastLines(3).slice(0, 300), b64 = (t: string): string => Buffer.from(t).toString("base64");
    const ran = `${mark}RAN ${c.item}: ${c.exit} ${c.cwd} ${c.argv} ${b64(c.raw.slice(-65536))}`;
    if (ok) return `${ran}\n${mark}PROVED ${c.item}: ${c.what} | exit 0 | cmd: ${cmd}| ${snip}${also}`;
    failed = true;
    const got = c.exit === 0 ? snip || "nothing" : `exit ${c.exit}: ${snip}`;
    return `${ran}\n${mark}FAILED ${c.item}: ${c.what} | exit 1 | cmd: ${cmd}| got ${got}, wanted ${flat(rule ? JSON.stringify(rule) : "a rule Loki can read")}\n${mark}MORE ${c.item}: ${lastLines(40).slice(0, 4000)}${also}`;
  }).join("\n");
  return { text, failed };
}
const typeOf = (v: Json): string => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v === "string" ? "text" : typeof v === "boolean" ? "true or false" : typeof v);
/** A whole number too large to be read exactly is compared with nothing. */
const inexact = (v: Json): boolean => (typeof v === "number" ? !Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)) : v !== null && typeof v === "object" && Object.values(v).some(inexact));
const same = (a: Json, b: Json): boolean => {
  if (typeOf(a) !== typeOf(b)) return false;
  if (a === null || typeof a !== "object") return a === b;
  const x = a as Record<string, Json>, y = b as Record<string, Json>, keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.prototype.hasOwnProperty.call(y, k) && same(x[k]!, y[k]!));
};
function termOf(t: Term, v: Json): Json | undefined {
  if ("value" in t) return t.value;
  if ("at" in t) { let x: Json = v; for (const k of t.at) { if (x === null || typeof x !== "object" || !Object.prototype.hasOwnProperty.call(x, k)) return undefined; x = (x as Record<string, Json>)[k as string]!; } return x; }
  if ("minus" in t) { const a = termOf(t.minus[0], v), b = termOf(t.minus[1], v); return typeof a === "number" && typeof b === "number" ? a - b : undefined; }
  if ("length" in t) { const x = termOf(t.length, v); return typeof x === "string" || Array.isArray(x) ? x.length : undefined; }
  const x = termOf("sum" in t ? t.sum : "min" in t ? t.min : t.max, v);
  if (!Array.isArray(x) || !x.every((n): n is number => typeof n === "number") || (!("sum" in t) && x.length === 0)) return undefined;
  return "sum" in t ? x.reduce((a, n) => a + n, 0) : x.reduce((a, n) => ("min" in t ? Math.min(a, n) : Math.max(a, n)));
}
/** true, false, or undefined when it cannot be worked out. */
function holds(rule: Rule, v: Json): boolean | undefined {
  if ("is" in rule) return inexact(v) || inexact(rule.is) ? undefined : same(v, rule.is);
  if ("type" in rule) return rule.type === "whole number" ? Number.isInteger(v) : typeOf(v) === rule.type;
  if ("term" in rule) {
    const a = termOf(rule.term, v), b = termOf(rule.to, v); if (a === undefined || b === undefined || typeOf(a) !== typeOf(b) || inexact(a) || inexact(b)) return undefined;
    if (rule.op === "==" || rule.op === "!=") return same(a, b) === (rule.op === "==");
    if (typeof a !== "number" && typeof a !== "string") return undefined;
    const x = a, y = b as typeof a; return rule.op === "<" ? x < y : rule.op === "<=" ? x <= y : rule.op === ">" ? x > y : x >= y;
  }
  if ("matches" in rule) return typeof v === "string" ? new RegExp(rule.matches).test(v) : undefined;
  if ("contains" in rule) return typeof v === "string" ? (typeof rule.contains === "string" ? v.includes(rule.contains) : undefined) : Array.isArray(v) ? v.some((x) => same(x, rule.contains)) : undefined;
  const join = (all: (boolean | undefined)[], every: boolean): boolean | undefined => (all.includes(!every) ? !every : all.includes(undefined) ? undefined : every);
  if ("every" in rule) return Array.isArray(v) ? join(v.map((x) => holds(rule.every, x)), true) : undefined;
  if ("all" in rule) return join(rule.all.map((r) => holds(r, v)), true);
  if ("any" in rule) return join(rule.any.map((r) => holds(r, v)), false);
  if ("not" in rule) { const x = holds(rule.not, v); return x === undefined ? undefined : !x; }
  return undefined; // fails, inside a value
}
const startFailed = (got: CallResult): boolean => got.exit !== 0 && stepStartFailure({ item: "", what: "", ok: false, exit: got.exit, out: `${got.out}\n${got.err}` });
const readOut = (got: CallResult): Json => { try { return JSON.parse(got.out) as Json; } catch { return got.out; /* a text as it was printed */ } };
/** The limits a rule sets on a number in every case (never one under `any` or `not`), each with the number the result has there. This is how Loki measures a line that names a number; util/gauge.ts compares it. */
function limitsIn(rule: Rule, got: CallResult): { op: string; limit: number; value?: number }[] {
  if ("all" in rule) return rule.all.flatMap((r) => limitsIn(r, got));
  if (!("term" in rule) || !/^[<>]/.test(rule.op) || !("value" in rule.to) || typeof rule.to.value !== "number") return [];
  const v = got.exit === 0 ? termOf(rule.term, readOut(got)) : undefined;
  return [{ op: rule.op, limit: rule.to.value, ...(typeof v === "number" && !inexact(v) ? { value: v } : {}) }];
}
/** Whether a result obeys a rule. Pure. */
export function obeys(rule: Rule, got: CallResult): boolean {
  const read = (r: Rule): boolean | undefined => {
    if ("fails" in r) return startFailed(got) ? undefined : got.exit !== 0 && (r.says === undefined || `${got.out}\n${got.err}`.includes(r.says));
    if ("not" in r) { const x = read(r.not); return x === undefined ? undefined : !x; }
    if ("all" in r || "any" in r) { const every = "all" in r, all = ("all" in r ? r.all : r.any).map(read); return all.includes(!every) ? !every : all.includes(undefined) ? undefined : every; }
    if (got.exit !== 0) return undefined;
    return holds(r, readOut(got));
  };
  return read(rule) === true;
}
const isObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const onlyKeys = (x: Record<string, unknown>, ...keys: string[]): boolean => Object.keys(x).every((k) => keys.includes(k));
function readTerm(raw: unknown): Term | null {
  if (!isObject(raw) || Object.keys(raw).length !== 1) return null;
  const [k, v] = Object.entries(raw)[0]!;
  if (k === "value") return v === undefined ? null : { value: v as Json };
  if (k === "at") return Array.isArray(v) && v.every((p) => typeof p === "string" || (Number.isInteger(p) && (p as number) >= 0)) ? { at: v as (string | number)[] } : null;
  if (k === "minus") { if (!Array.isArray(v) || v.length !== 2) return null; const a = readTerm(v[0]), b = readTerm(v[1]); return a && b ? { minus: [a, b] } : null; }
  if (k !== "sum" && k !== "min" && k !== "max" && k !== "length") return null;
  const t = readTerm(v); return t ? ({ [k]: t } as Term) : null;
}
/** A rule read from a session's answer; null for any other shape. Pure. */
export function readRule(raw: unknown): Rule | null {
  if (!isObject(raw)) return null;
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(raw, k), one = Object.keys(raw).length === 1;
  if (has("term")) { const term = readTerm(raw["term"]), to = readTerm(raw["to"]), op = raw["op"]; return onlyKeys(raw, "term", "op", "to") && term && to && typeof op === "string" && ["==", "!=", "<", "<=", ">", ">="].includes(op) ? { term, op: op as "==", to } : null; }
  if (has("fails")) { const says = raw["says"]; return onlyKeys(raw, "fails", "says") && raw["fails"] === true && (says === undefined || typeof says === "string") ? { fails: true, ...(typeof says === "string" ? { says } : {}) } : null; }
  if (!one) return null;
  if (has("is")) return raw["is"] === undefined ? null : { is: raw["is"] as Json };
  if (has("type")) return ["number", "whole number", "text", "true or false", "list", "object", "null"].includes(raw["type"] as string) ? { type: raw["type"] as "number" } : null;
  if (has("matches")) { try { new RegExp(raw["matches"] as string); } catch { return null; } return typeof raw["matches"] === "string" ? { matches: raw["matches"] } : null; }
  if (has("contains")) return raw["contains"] === undefined ? null : { contains: raw["contains"] as Json };
  if (has("every")) { const r = readRule(raw["every"]); return r ? { every: r } : null; }
  if (has("not")) { const r = readRule(raw["not"]); return r ? { not: r } : null; }
  for (const k of ["all", "any"] as const) if (has(k)) { const l = raw[k]; if (!Array.isArray(l) || l.length === 0) return null; const rs = l.map(readRule); return rs.every((r): r is Rule => r !== null) ? (k === "all" ? { all: rs } : { any: rs }) : null; }
  return null;
}
const callKey = (c: ProductCall): string => JSON.stringify([c.item, c.cwd, c.argv]);
const quoted = (w: string): string => w.split("$LOKI_REPO").map((p) => (p ? `'${p.replace(/'/g, `'\\''`)}'` : "")).join('"$LOKI_REPO"') || "''";
const inFolder = (cwd: string, cmd: string): string => `( cd "$LOKI_REPO"${cwd ? `/${quoted(cwd)}` : ""} && ${cmd} )`;
/** The probe of one run: what each call gave, by callKey, in the order made. */
function probed(run: CopyRun | null): Map<string, { call: ProductCall; got: CallResult }> {
  const calls = new Map<string, { call: ProductCall; got: CallResult }>(); if (!run) return calls;
  const mark = `LOKI-PROOF ${run.token} CALL `;
  for (const line of run.results.split("\n")) {
    const c = line.startsWith(mark) ? recordOf(line.slice(mark.length), run.roots) : null; if (!c || c.what !== undefined) continue;
    const call: ProductCall = { item: c.item, argv: c.words.map((w) => unfold(w, run.roots)), cwd: c.folder };
    calls.set(callKey(call), { call, got: c.got });
  }
  return calls;
}
/** The branches each probe call entered, from the step log of a marked copy. */
function enteredByCall(log: string, roots: readonly string[]): Map<string, Set<string>> {
  let said = ""; try { said = readFileSync(log, "utf8"); } catch { /* nothing was entered */ }
  const out = new Map<string, Set<string>>(); let got = new Set<string>();
  for (const l of said.split("\n")) {
    if (l.startsWith("start ")) got = new Set();
    else if (l.startsWith("call ")) out.set(JSON.stringify(Buffer.from(l.slice(5), "base64").toString("utf8").split("\0").slice(0, -1).map((w) => unfold(w, roots))), got);
    else if (/^\d+(?::\w-?)?$/.test(l)) got.add(l);
  }
  return out;
}
interface Probing { calls: (TellingCall & { key: string })[]; kept: Twin[] /* what the kept proof leaves open */; all: string[]; flickered: string[]; why?: string }
/** Runs `probe` in each copy. With a head, the kept proof runs there too, to say what it leaves open. */
async function probeCopies(repoDir: string, runDir: string, baseSha: string, probe: string, task: string, head: ProofRerun | null, signal: AbortSignal | undefined, gaps = ""): Promise<Probing> {
  const none = (why: string): Probing => ({ calls: [], kept: [], all: [], flickered: [], why });
  const refusal = proofScriptRefusal(probe); if (refusal) return none(`Loki did not run the probe: ${refusal}`);
  const out = outsideOf(repoDir, baseSha, task); if (!out || out.marked.files.length === 0) return none("Loki read no changed product file");
  const files = out.marked.files, builds = (loadProfile(repoDir)?.commands ?? []).filter((c) => c.kind === "build").slice(0, 1).map((c) => ({ cmd: c.cmd, cwd: "." })), build = builds.length > 0;
  const stubs = lookAlikes(files), neighbours = await neighboursOf(files);
  let kept = ""; if (head) try { kept = readFileSync(withheldFile(runDir, PROOF_SCRIPT), "utf8"); } catch { /* no kept proof: everything is open */ }
  const passed = (head?.checks ?? []).filter((c) => c.ok && c.real && c.kind !== "other"); // a program Loki does not know leaves everything open here: more is asked
  let result: Probing = none("the run in a copy of the checkout could not be made");
  const run = async (once: Once, last: () => CopyRun | null, logDir: string): Promise<void> => {
    type Copy = { twin: Twin; mode: Parameters<Once>[0]; texts: readonly { path: string; text: string }[] };
    const copies: Copy[] = [{ twin: { kind: "base", name: "the code before the change" }, mode: "without", texts: [] },
      ...(stubs.length ? [{ twin: { kind: "stand-in" as const, name: "a stand-in for each name the change adds" }, mode: "stand-ins" as const, texts: [] }] : []),
      ...(out.stated.length && out.answers.texts.length ? [{ twin: { kind: "example" as const, name: "code that answers the request's example alone" }, mode: "stated" as const, texts: [] }] : []),
      ...neighbours.map((n) => ({ twin: { kind: "neighbour" as const, name: n.name }, mode: "near" as const, texts: [{ path: n.path, text: n.text }] }))];
    const got = async (mode: Parameters<Once>[0], texts: Copy["texts"], own: string): Promise<ReturnType<typeof probed> | null> => { if (probe === "") return new Map(); const r = await once(mode, build, probe, texts, join(logDir, own)); return typeof r === "string" ? null : probed(last()); };
    const first = await got("control", [], "one"); if (!first) return;
    const again = await got("control", [], "two"); if (!again) return;
    const all = [...new Set([...first.keys(), ...again.keys()])], flickered = all.filter((k) => { const a = first.get(k)?.got, b = again.get(k)?.got; return !a || !b || a.exit !== b.exit || a.out !== b.out; });
    const calls = [...first].filter(([k]) => !flickered.includes(k)).map(([k, c]) => ({ ...c.call, key: k, id: `call-${createHash("sha256").update(k).digest("hex").slice(0, 12)}`, onChange: c.got, on: [] as TellingCall["on"], tells: [] as Twin[], stands: false }));
    const open: Twin[] = [], core: Twin[] = [], beaten = new Map<ProofCheck, number>();
    for (const [i, copy] of copies.entries()) {
      if (signal?.aborted) return;
      const near = copy.twin.kind === "neighbour", there = await got(copy.mode, copy.texts, `copy-${i}`);
      const proof = kept ? await once(copy.mode, build, kept, copy.texts, join(logDir, `kept-${i}`)) : null;
      const ran = (c: ProofCheck): ProofCheck[] => (Array.isArray(proof) ? proof.filter((x) => x.item === c.item && x.what === c.what) : []);
      if (near) {
        if (there === null) continue; // one that does not build or does not end is no program a check could take for the change
        if (passed.length === 0 || !Array.isArray(proof) || passed.every((c) => ran(c).length > 0 && ran(c).every((x) => x.ok))) open.push(copy.twin);
      } else {
        core.push(copy.twin);
        for (const c of passed) if (ran(c).length > 0 && ran(c).every((x) => !x.ok && (copy.twin.kind === "base" || !stepStartFailure(x)))) beaten.set(c, (beaten.get(c) ?? 0) + 1);
      }
      for (const call of calls) {
        const x = there?.get(call.key)?.got ?? null; call.on.push({ twin: copy.twin, got: x });
        if (x && (x.exit !== call.onChange.exit || x.out !== call.onChange.out) && (copy.twin.kind === "base" || !startFailed(x))) call.tells.push(copy.twin);
      }
    }
    for (const call of calls) call.stands = core.every((t) => call.tells.includes(t));
    if (![...beaten.values()].some((n) => n === core.length)) open.push(...core); // no one kept step beats them all
    for (const n of out.named) if (!passed.some((c) => callsName(n, noShellComments(c.cmd ?? ""), true))) {
      const twin: Twin = { kind: "name", name: n }; open.push(twin);
      for (const call of calls) if (callsName(n, call.argv.join(" "), true)) call.tells.push(twin);
    }
    const ownLog = join(logDir, "kept-marked"), probeLog = join(logDir, "probe-marked"), marks = await markBranches(files, probeLog);
    if (marks.branches.length > 0 && !signal?.aborted) {
      let whole = new Set<string>();
      if (kept) { const m = await markBranches(files, ownLog); if (typeof (await once("marked", build, kept, m.texts, ownLog)) !== "string") whole = enteredBy(ownLog, head!.checks ?? []).whole; }
      const r = probe === "" ? "" : await once("marked", build, probe, marks.texts, probeLog), entered = typeof r === "string" ? new Map<string, Set<string>>() : enteredByCall(probeLog, last()?.roots ?? []);
      for (const b of marks.branches) {
        if (whole.has(String(b.n)) && !gaps.includes(`(${b.path}:${b.line}) `)) continue; // entered, and what a function gives there is looked at
        const twin: Twin = { kind: "branch", name: `${b.path}:${b.line} ${b.text}` }; open.push(twin);
        for (const call of calls) if (call.stands && entered.get(JSON.stringify(call.argv))?.has(String(b.n))) call.tells.push(twin);
      }
    }
    result = { calls, kept: open, all, flickered };
  };
  await proofWithoutChange(repoDir, runDir, baseSha, head ?? NO_HEAD, files.map((f) => ({ path: f.path, added: f.base === null })), builds, signal, process.env, { outside: out, stubs, probe: run });
  return result;
}
const NO_HEAD: ProofRerun = { exit: null, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 0, stopped: 0, left: 0, lines: {} };
const CORE: readonly Twin["kind"][] = ["base", "stand-in", "example"];
/** Runs the kept probe on the change (twice), on the base, stand-in, example-only and neighbour copies, and on the change with its branches marked. Returns the smallest set of calls that tells what the kept
 *  proof (`head`) leaves open, one that `stands` first. `known`: calls already asked, not returned again. `gaps`: outsideGaps' text, whose functions nobody looks at count as open too. With no probe only `open` is told. Builds each copy with proofWithoutChange's own `once`. Never throws. */
export async function tellingCalls(repoDir: string, runDir: string, baseSha: string, head: ProofRerun, task: string, known: readonly ProductCall[] = [], gaps = "", signal?: AbortSignal): Promise<TellingCalls> {
  const nothing = (why: string): TellingCalls => ({ calls: [], left: [], open: [], tried: 0, flickered: 0, why });
  try {
    let probe = ""; try { probe = readFileSync(withheldFile(runDir, PROBE_SCRIPT), "utf8"); } catch { /* the proof author left none */ }
    const p = await probeCopies(repoDir, runDir, baseSha, probe, task, head, signal, gaps); if (p.why) return nothing(p.why);
    const asked = new Set(known.map(callKey)), left = new Set(p.kept), chosen: Probing["calls"] = [];
    let pool = p.calls.filter((c) => !asked.has(c.key) && askable(c) !== null);
    // the base, stand-in and example-only copy count only together, in one step
    const gain = (c: TellingCall): number => c.tells.filter((t) => left.has(t) && (c.stands || !CORE.includes(t.kind))).length;
    const take = (from: Probing["calls"]): boolean => {
      const best = from.reduce<Probing["calls"][number] | null>((a, c) => (gain(c) > (a ? gain(a) : 0) ? c : a), null); if (!best) return false;
      chosen.push(best); pool = pool.filter((c) => c !== best); for (const t of best.tells) if (best.stands || !CORE.includes(t.kind)) left.delete(t); return true;
    };
    if ([...left].some((t) => CORE.includes(t.kind))) take(pool.filter((c) => c.stands));
    while (take(pool));
    const covered = (l: Probing["calls"]): number => p.kept.filter((t) => l.some((c) => c.tells.includes(t) && (c.stands || !CORE.includes(t.kind)))).length;
    let calls = chosen; for (const c of [...chosen].reverse()) { const rest = calls.filter((o) => o !== c); if (covered(rest) === covered(calls)) calls = rest; } // the smallest set that tells as much
    return { calls: calls.map(({ key: _key, ...c }) => c), left: p.kept, open: [...left], tried: p.all.length, flickered: p.flickered.length };
  } catch (e) { return nothing(`the calls could not be measured: ${(e as Error).message}`.slice(0, 200)); }
}
/** The same runs for calls a reader chose. A call that does not start on the change comes back with why, and is no answer. */
export async function runCalls(repoDir: string, runDir: string, baseSha: string, calls: readonly ProductCall[], task: string, signal?: AbortSignal): Promise<{ calls: TellingCall[]; dropped: { call: ProductCall; why: string }[] }> {
  const fits = (c: ProductCall): boolean => /^\d{1,3}$/.test(c.item) && c.argv.length > 0 && !isAbsolute(c.cwd) && !c.cwd.split("/").includes("..");
  const bad = calls.filter((c) => !fits(c)).map((call) => ({ call, why: "it is not a command in a folder of the repository" })), good = calls.filter(fits);
  if (good.length === 0) return { calls: [], dropped: bad };
  try {
    const probe = [`. "$LOKI_SCRATCH/${PROOF_HELPER}"`, ...good.map((c) => inFolder(c.cwd, `loki_call ${c.item} ${c.argv.map(quoted).join(" ")}`))].join("\n") + "\n";
    const p = await probeCopies(repoDir, runDir, baseSha, probe, task, null, signal), got: TellingCall[] = [], dropped = [...bad];
    for (const call of good) {
      const k = callKey(call), c = p.calls.find((x) => x.key === k);
      if (c && !startFailed(c.onChange)) { const { key: _key, ...one } = c; got.push(one); }
      else dropped.push({ call, why: p.why ?? (p.flickered.includes(k) ? "it gave two results on the same code" : "it did not start on the change") });
    }
    return { calls: got, dropped };
  } catch (e) { return { calls: [], dropped: [...bad, ...good.map((call) => ({ call, why: `it could not be run: ${(e as Error).message}`.slice(0, 200) }))] }; }
}
/** Comments of a program text handed over after an option, outside its quotes. A tail that closes a bracket the code opened is code; any other word is data and stays whole. */
function withoutComments(word: string): string {
  let out = "", q = "";
  const closes = (t: string): boolean => { let d = 0; for (const ch of t) { if ("([{".includes(ch)) d++; else if (")]}".includes(ch) && --d < 0) return true; } return false; };
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (q) { out += c; if (c === "\\") out += word[++i] ?? ""; else if (c === q) q = ""; continue; }
    if (c === "'" || c === '"' || c === "`") { q = c; out += c; continue; }
    if (c === "/" && word[i + 1] === "*") { const end = word.indexOf("*/", i + 2); if (end >= 0) { out += " "; i = end + 1; continue; } }
    const mark = c === "#" ? 1 : c === "/" && word[i + 1] === "/" ? 2 : 0;
    if (mark && (i === 0 || /[\s;]/.test(word[i - 1]!)) && /^(\s|$)/.test(word.slice(i + mark, i + mark + 1))) {
      const nl = word.indexOf("\n", i), end = nl < 0 ? word.length : nl;
      if (!closes(word.slice(i, end))) { out = out.replace(/[ \t]+$/, ""); i = end - 1; continue; }
    }
    out += c;
  }
  return out;
}
export function askable(call: TellingCall): AskableCall | null {
  const argv = call.argv.map((w, i) => (call.argv[i - 1]?.startsWith("-") ? withoutComments(w) : w)), text = argv.join(" ");
  const flat = (t: string): string => t.replace(/'/g, '"').replace(/\s+/g, " ").replace(/ ?([^\w ]) ?/g, "$1").trim();
  const results = [call.onChange.out, ...(call.onChange.exit !== 0 ? call.onChange.err.split("\n") : [])].map(flat).filter((r) => (r.match(/[\p{L}\p{N}_.]+/gu)?.length ?? 0) > 1);
  // a program text that compares and prints only true or false holds the value it compares with, and that came from a session that read the change
  if (/^\s*(?:true|false)\s*$/i.test(call.onChange.out) && argv.some((w, i) => call.argv[i - 1]?.startsWith("-") && /(?<![=!<>])[=!]==?(?!=)/.test(w))) return null;
  if (results.some((r) => flat(text).includes(r)) || redactSecrets(text) !== text) return null;
  return { id: call.id, item: call.item, argv, cwd: call.cwd };
}
/** Loki's own steps start with it. g to v after it: no digit for checkKey to read as any other, and no run of them that reads as an id. */
const stepName = (key: string): string => `${VALUE_STEP}${[...createHash("sha256").update(key).digest("hex").slice(0, 10)].map((h) => "ghijklmnopqrstuv"[parseInt(h, 16)]).join("")}`;
/** Whether one result could obey them all, as far as Loki can tell: a value all of them name, limits with room between them, an error or none. Two readers who ask for different things do not agree. */
function together(rules: readonly Rule[]): boolean {
  const fails = rules.filter((r) => "fails" in r).length; if (fails > 0) return fails === rules.length;
  const exact = rules.find((r): r is { is: Json } => "is" in r); if (exact) return rules.every((r) => holds(r, exact.is) === true);
  const room = new Map<string, { low: number; lowOut: boolean; high: number; highOut: boolean }>();
  const limit = (r: Rule): void => {
    if ("all" in r) return r.all.forEach(limit);
    if (!("term" in r) || r.op === "!=" || !("value" in r.to) || typeof r.to.value !== "number") return;
    const k = JSON.stringify(r.term), x = r.to.value, at = room.get(k) ?? { low: -Infinity, lowOut: false, high: Infinity, highOut: false };
    if (!r.op.startsWith("<") && (x > at.low || (x === at.low && r.op === ">"))) { at.low = x; at.lowOut = r.op === ">"; }
    if (!r.op.startsWith(">") && (x < at.high || (x === at.high && r.op === "<"))) { at.high = x; at.highOut = r.op === "<"; }
    room.set(k, at);
  };
  rules.forEach(limit);
  return [...room.values()].every((x) => x.low < x.high || (x.low === x.high && !x.lowOut && !x.highOut));
}
/** The answers as steps. Every reader with the change: one step that asks all their rules. All against, the fresh reader too, each with a cited line and all three asking for one thing: the step stands and fails. Anything else: no step; with an
 *  answer against among them, `held`. Pure. */
export function valueSteps(asked: readonly AskedCall[]): ValueSteps {
  const out: ValueSteps = { steps: [], held: [], undecided: [], notes: [] }, told = new Set<string>(), open = new Set<string>();
  for (const a of asked) {
    const c = a.call, neighbours = c.tells.filter((t) => t.kind === "neighbour").map((t) => t.name), all = [...a.answers, ...(a.again ? [a.again] : [])];
    const read = a.answers.map((x) => (x.rule !== null && x.line !== null ? x.rule : null)), decided = read.filter((r): r is Rule => r !== null), against = decided.filter((r) => !obeys(r, c.onChange));
    const again = a.again && a.again.rule !== null && a.again.line !== null ? a.again.rule : null;
    const agrees = decided.length > 0 && decided.length === read.length && against.length === 0;
    const wrong = decided.length > 0 && against.length === read.length && again !== null && !obeys(again, c.onChange) && together([...decided, again]);
    const what = maskOutbound(`line ${c.item} of the request on ${c.argv.join(" ")}`.replace(/\s+/g, " ")).slice(0, 200);
    if (agrees || wrong) {
      const rules = [...new Map([...decided, ...(wrong ? [again!] : [])].map((r) => [JSON.stringify(r), r])).values()], cite = all.find((x) => x.rule !== null && x.line !== null)!.cite;
      out.steps.push({ name: stepName(callKey(c)), call: { item: c.item, argv: c.argv, cwd: c.cwd }, item: c.item, rule: rules.length === 1 ? rules[0]! : { all: rules }, what: maskOutbound(cite.replace(/\s+/g, " ")).slice(0, 160), agrees });
      for (const n of neighbours) told.add(n);
      continue;
    }
    const says = maskOutbound(`${what}: it gave ${c.onChange.exit === 0 ? "" : `exit ${c.onChange.exit} `}${c.onChange.out.slice(0, 120) || "nothing"}; ${all.map((x) => `reader ${x.reader} ${x.silent ? "gave no answer" : x.rule === null ? "says the request does not decide" : x.line === null ? "cites no line of the request" : `wants ${JSON.stringify(x.rule).slice(0, 120)}`}`).join(", ") || "no reader answered"}`.replace(/\s+/g, " "));
    if (against.length > 0 || (again !== null && !obeys(again, c.onChange))) out.held.push(says);
    else { out.notes.push(says); if (all.length > 0 && all.every((x) => x.rule === null && !x.silent)) for (const n of neighbours) open.add(n); }
  }
  out.undecided = [...open].filter((n) => !told.has(n));
  return out;
}
const VALUE_HEAD = "# loki-value: the proof script as its author left it\n(\n", VALUE_TAIL = "\n)\n_loki_exit=$?\n# loki-value: Loki's own steps\n", VALUE_NEXT = "\n# loki-value: next\n", VALUE_END = '\n# loki-value: end\nexit "$_loki_exit"\n';
/** One of Loki's steps as its line in the script: the product's own command stands in it, which is what the last rule reads. */
export const valueLine = (s: ValueStep): string => inFolder(s.call.cwd, `loki_value ${s.item} ${quoted(`${s.name}: ${s.what}`)} '${JSON.stringify(s.rule).replace(/'/g, `'\\''`)}' ${s.call.argv.map(quoted).join(" ")}`);
/** A kept proof script as its author's text and the lines of Loki's steps after it. */
export function valueParts(script: string): { author: string; lines: string[] } {
  const end = script.lastIndexOf(VALUE_TAIL); if (!script.startsWith(VALUE_HEAD) || end < 0) return { author: script, lines: [] };
  const block = script.slice(end + VALUE_TAIL.length), from = block.indexOf(VALUE_NEXT), to = block.lastIndexOf(VALUE_END);
  return { author: script.slice(VALUE_HEAD.length, end), lines: from < 0 || to < from ? [] : block.slice(from + VALUE_NEXT.length, to).split(VALUE_NEXT).filter(Boolean) };
}
/** The author's text with those lines in one marked block after it: the text runs in ( ), since it may end in `exit`, and the script exits as that did. Null when bash cannot parse the result. */
export function withValueSteps(author: string, lines: readonly string[]): string | null {
  const out = lines.length === 0 ? author : `${VALUE_HEAD}${author}${VALUE_TAIL}. "$LOKI_SCRATCH/${PROOF_HELPER}"\n: "\${LOKI_REPO:=$PWD}"; export LOKI_REPO${VALUE_NEXT}${lines.join(VALUE_NEXT)}${VALUE_END}`;
  try { execFileSync("bash", ["-n"], { input: out, stdio: ["pipe", "ignore", "ignore"], timeout: 20_000 }); } catch { return null; }
  return out;
}
/** Runs the kept proof script in a copy of the checkout without the change (see the block comment above). `revert`: the change's non-test files, each with
 *  whether the change added it. Keep added files on mixed edits, except where the old path directly forwards the
 *  unchanged source to its new home. Keeping that copy would let a check still call the moved implementation.
 *  An import failure on its own does not show behavior. The stand-in must also be challenged. The files the
 *  base commit has are put back to their base content (read from the repository's objects, so no git command runs inside the copy and the run's own index is
 *  never touched). `stubs`: one more run on the base commit's code made to look like the change (base_stubs.ts lookAlikes): a step that passes there shows how the change looks. `madeUp`: when a step still
 *  counts, one more run on the change without what it made up beside itself (withoutMadeUp). `builds`: the build commands of the packages that own those files, tried only when
 *  no step fails without them. Null when it is off or there is nothing to run. Never throws, never touches the working tree. */
export async function proofWithoutChange(repoDir: string, runDir: string, baseSha: string | undefined, onChange: ProofRerun | null, revert: readonly { path: string; added: boolean }[], builds: readonly { cmd: string; cwd: string }[], signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env, opts: { readersCount?: boolean; judge?: StepJudge; stubs?: readonly { path: string; text: string }[]; madeUp?: readonly { path: string; text: string }[]; outside?: Outside | null; /** only what the outside checks leave out, for the session that writes them */ gapsOnly?: boolean; /** the near neighbours the request does not decide, as the readers of the value ask said */ undecided?: readonly string[]; /** the value ask: runs its own scripts in these copies, whatever the proof's run gave */ probe?: (once: Once, last: () => CopyRun | null, logDir: string) => Promise<void> } = {}): Promise<OwnProof | null> {
  if (!ownProofOn(env) || !proofRerunOn(env) || !baseSha || !onChange) return null;
  const head: ProofRerun = { ...onChange }; // its checks lose what does not count here; the caller's stay as they are
  const no = (why: string, seconds = 0): OwnProof => ({ ok: false, steps: [], cmds: [], why, seconds, checks_without: 0, checks_control: 0 });
  let total = 0;
  const stopped = () => no("Verification stopped before the comparisons finished.", total);
  if (signal?.aborted) return stopped();
  const skipped = revert.length === 0 ? "the change edits no file but tests, so there is nothing to put back" : opts.probe ? "" : head.refused ? `Loki did not run the proof script: ${head.refused}` : head.not_run_hung ? "a step of the proof script stopped working on the change" : head.failed > 0 || head.exit !== 0 ? "the proof script does not pass on the change" : !head.checks?.some((c) => c.ok && c.real) ? "no step of the proof script ran a command that could tell the two apart" : !opts.judge && !revert.some((f) => !f.added) ? "the change only adds files" : "";
  if (skipped) return no(skipped);
  let text = ""; try { text = readFileSync(withheldFile(runDir, PROOF_SCRIPT), "utf8"); } catch { if (!opts.probe) return no("the kept proof script could not be read"); }
  const onlyAdds = !revert.some((f) => !f.added);
  const moved = opts.outside?.forwarded;
  const restoreMove = moved && opts.judge && opts.stubs?.some((f) => f.path === moved);
  const out = opts.outside ?? null, logDir = out ? mkdtempSync(join(tmpdir(), "loki-branches-")) : "", log = join(logDir, "entered"); let marks = { texts: [] as { path: string; text: string }[], branches: [] as Branch[], unread: [] as string[] };
  // A changed value can make a loop of the program endless, and a process that works is never stopped as hung: a near run is cut at three times the longest of the other runs and 15 seconds, and what it did not reach says nothing.
  // A step whose program Loki does not know failed in a copy only when the runner behind it says so: what else ends it (a service that is not up, a queue that takes no job) says nothing about the code.
  // And its program has to be one the check and the change did not write (whyNoStart): else the step was not compared, in any copy. A file of the repository that starts a runner is held to the same.
  const kindOf = new Map<string, Set<StepKind | undefined>>(); for (const c of head.checks ?? []) if (c.ok) { const k = `${c.item}\u0001${c.what}`; kindOf.set(k, (kindOf.get(k) ?? new Set()).add(c.kind)); }
  const since = runBegan(runDir), edits = ((): string[] | null => { try { return changedFiles(repoDir, baseSha); } catch { return null; } })(); let root = "", scratch = "";
  const observed = new Map<string, Set<string>>(), controlFiles = createHash("sha256");
  let manifests: string | null = null;
  const read = (cs: ProofCheck[], r: { results: string; token: string; given?: { path: string; env: string } }, phase: string): ProofCheck[] => {
    const ran = ranCommands(r.results, r.token);
    return cs.map((c, i) => {
      const key = c.item + "\u0001" + c.what, kinds = kindOf.get(key), run = ran[i];
      if (!kinds) return c;
      const argv = run?.argv ?? [], lead = leadWords(argv), program = basename(lead[0] ?? "");
      const indirect = packageExecutor(program, lead[1]) || kinds.has("other") || (kinds.has("path") && runnerAt(argv) > 0);
      const launch = !indirect ? null : r.given && edits ? whyNoStart(run, { repoDir, baseSha, root, path: r.given.path, env: r.given.env, since, changed: edits }) : "Loki could not read the change, or the environment of the program that starts the check";
      if (!run) return launch ? { ...c, launch, ...(!c.ok ? { unread: true as const } : {}) } : c;
      const guarded = indirect || /^(npm|pnpm|yarn|bun)$/.test(program) && lead[1] === "run";
      const m = RAN_RECORD.exec(run.line)!;
      const printed = maskCaptured(Buffer.from(m[5]!, "base64").toString("utf8"));
      const { cwd, normalized, scratchFiles, invocation } = recordedInvocation(run, root, scratch);
      const identity = JSON.stringify([key, cwd, normalized, scratchFiles]);
      if (c.ok && !launch && (phase === "control" || phase === "marked")) {
        observed.set(identity, passedAssertions(printed));
        controlFiles.update(JSON.stringify([identity, manifests, run.start?.files.map((f) => [f.i, f.hash])]));
      }
      const changed = !c.ok && !observed.has(identity);
      const startFailed = stepStartFailure(c);
      const asserted = !c.ok && !launch && !changed && !startFailed && (c.asserted === true || standaloneAssertion(printed, observed.get(identity)));
      const unread = !c.ok && ((changed && phase !== "marked" && phase !== "control") || (guarded && (!asserted || !!launch)));
      const args = normalized.map((a, j) => {
        const prev = normalized[j - 1] ?? "";
        if (/^-[ce]$|^--(?:eval|command)$/.test(prev)) return "[code]";
        if (/^--?(?:[\w.-]+[-_.])?(?:password|passwd|secret|token|api[-_]key|authorization)$/i.test(prev)) return "[redacted]";
        if (/^(?:[A-Za-z_]\w*|--(?:password|passwd|secret|token|api[-_]key|authorization))=/i.test(a)) return a.split("=")[0] + "=[redacted]";
        return maskOutbound(maskCaptured(a)).slice(0, 500);
      });
      const started = asserted || passedAssertions(printed).size > 0 || (executedCount(printed, undefined, c.ok) ?? 0) > 0;
      const comparison: ComparisonRun = {
        phase, executable: args[0] ?? "", argv: maskOutbound(args.join(" ")) === args.join(" ") ? args : [], cwd: cwd && maskOutbound(cwd), manifests_sha256: manifests,
        expected: maskOutbound(run.expected ?? c.what).slice(0, 500), exit: Number(m[2]), test_started: startFailed ? false : started ? true : null,
        assertion_failed: asserted, ...(launch || startFailed || unread ? { reason: launch ?? (startFailed ? "could not start" : changed ? "the command, script bytes or working directory differ from the control" : "no assertion failure was observed") } : {}),
      };
      return { ...c, comparison, ...(!launch && invocation ? { invocation } : {}), ...(launch ? { launch } : {}), ...(unread ? { unread: true as const } : {}), ...(!c.ok ? { asserted } : {}) };
    });
  };
  // One repository and one proof. Keep only successful reads of a pinned
  // base. The buffers never leave this closure. Each copy still gets its own
  // files and must run every build, probe and proof.
  const originals = new Map<string, Buffer>();
  let room = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseSha) ? 16 << 20 : -1;
  const restore = (wt: string, path: string): void => {
    let bytes = originals.get(path);
    if (!bytes) {
      bytes = execFileSync("git", ["-C", repoDir, "show", `${baseSha}:${path}`], { maxBuffer: 64 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
      if (bytes.length <= room && originals.size < 1024) {
        originals.set(path, bytes);
        room -= bytes.length;
      }
    }
    const dst = join(wt, path);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, bytes);
  };
  const slow = { script: 0, build: 0 }; let cut = false, lastRun: CopyRun | null = null;
  const once = async (mode: "control" | "marked" | "near" | "without" | "stand-ins" | "stated" | "bare", build = false, script = text, texts: readonly { path: string; text: string }[] = [], own = log): Promise<ProofCheck[] | string> => {
    lastRun = null; let roots: string[] = [], prepWhy = "", wt = "", ended = 0, look: ReturnType<typeof setTimeout> | undefined; const near = mode === "near", within = (s: number): number => (near ? Math.min(proofRerunS(env), 3 * s + 15) : proofRerunS(env));
    const r = await runProofScript(env, signal, runDir, async (scratchDir) => {
      wt = join(scratchDir, "without");
      if (process.platform !== "darwin") { try { const f = statfsSync(scratchDir); if (Number(f.bavail) * Number(f.bsize) < 5 * 2 ** 30) { prepWhy = "less than 5 GiB of disk is free, and off macOS the copy of the checkout may be a full copy"; return null; } } catch { /* unknown free space: the copy's own time limit still holds */ } }
      const cp = await run(process.platform === "darwin" ? ["cp", "-cR", repoDir, wt] : ["cp", "-R", "--reflink=auto", repoDir, wt], { timeoutMs: DEPS_COPY_MS, signal });
      if (cp.exitCode !== 0) { prepWhy = "Loki could not copy the checkout for the run without the change"; return null; }
      // No assertion of the session that wrote the change is in any copy.
      for (const f of out?.testSide ?? []) {
        try { if (f.added) rmSync(join(wt, f.path), { force: true }); else restore(wt, f.path); }
        catch { prepWhy = `Loki could not put ${f.path} back to the base commit in the copy`; return null; }
      }
      if (mode === "without" || mode === "stand-ins" || mode === "stated") for (const f of revert) {
        try {
          if (!f.added) restore(wt, f.path);
          else if (onlyAdds || (restoreMove && moved === f.path)) rmSync(join(wt, f.path), { force: true });
        } catch { prepWhy = `Loki could not put ${f.path} back to the base commit in the copy`; return null; }
      }
      if (mode === "stand-ins" || mode === "bare" || mode === "marked" || mode === "near" || mode === "stated") for (const f of (mode === "bare" ? opts.madeUp : mode === "marked" ? (texts.length ? texts : marks.texts) : mode === "near" ? texts : mode === "stated" ? out?.answers.texts : opts.stubs) ?? []) { try { mkdirSync(dirname(join(wt, f.path)), { recursive: true }); writeFileSync(join(wt, f.path), f.text); } catch { prepWhy = `Loki could not write a stand-in for ${f.path} in the copy`; return null; } }
      if (build) for (const b of builds) { const b0 = Date.now(), br = await run(["bash", "-c", b.cmd], { check: true, cwd: join(wt, b.cwd), timeoutMs: within(slow.build) * 1000, group: true, signal }); if (!near) slow.build = Math.max(slow.build, (Date.now() - b0) / 1000); if (br.exitCode !== 0) { prepWhy = `the build (${b.cmd}) did not finish in the copy without the change`; return null; } }
      const real = (() => { try { return realpathSync(repoDir); } catch { return repoDir; } })(), names = [...new Set([real, repoDir, real.replace(/^\/private\//, "/")])].filter((d) => d.length > 5).sort((a, b) => b.length - a.length);
      let t = script; for (const d of names) t = t.split(d).join(wt); // a script that names the repository's path as a literal must run the copy, not the changed tree
      const rel = relative(real, (() => { try { return realpathSync(runDir); } catch { return runDir; } })()), dir = rel && !rel.startsWith("..") && !rel.startsWith("/") ? join(wt, rel) : join(scratchDir, "without-proof");
      mkdirSync(dir, { recursive: true }); writeProofKit(dir, null); writeFileSync(join(dir, PROOF_SCRIPT), t, { mode: 0o700 });
      for (const f of HANDED) { try { const su = withheldFile(runDir, f); if (existsSync(su)) copyFileSync(su, join(dir, f)); } catch { /* a script that needs it says so */ } }
      scratch = scratchDir;
      roots = namesOf(wt); try { root = realpathSync(wt); } catch { root = wt; }
      manifests = !near && edits ? dependencySnapshot(root, edits) : null;
      if (near && Number.isFinite(within(slow.script))) look = setTimeout(() => { try { ended = (readFileSync(own, "utf8").match(/^end /gm) ?? []).length; } catch { /* no step ended */ } }, within(slow.script) * 1000 - 500);
      return { script: join(dir, PROOF_SCRIPT), cwd: wt, extra: { LOKI_REPO: wt, ...(mode === "marked" || mode === "near" ? { LOKI_STEP_LOG: own } : {}) }, limitS: within(slow.script), sumEnv: true };
    });
    clearTimeout(look); if (!near) slow.script = Math.max(slow.script, r?.seconds ?? 0);
    if (wt) { try { rmSync(wt, { recursive: true, force: true }); } catch { /* the scratch cleanup removes it */ } }
    if (!r) return "Loki could not create a scratch directory for the run without the change";
    total += r.seconds;
    if (!r.ran) return prepWhy || "the run without the change could not be prepared";
    lastRun = { results: r.results, token: r.token, roots };
    if (near) cut = r.timedOut;
    if (near && r.timedOut && ended > 0 && notRunLines(r.results, r.token).length === 0) return read(proofChecks(r.results, r.token, undefined, undefined, { more: true }), r, mode).slice(0, ended); // cut: the steps that had ended before it say what they saw, the rest say nothing
    if (r.exit === null || r.timedOut) return mode === "control" || mode === "marked" || mode === "near" ? "the proof script did not finish in a copy of the checkout" : "the run without the change did not finish";
    return read(proofChecks(r.results, r.token, undefined, undefined, { more: mode !== "control" && mode !== "marked" }), r, mode); // the wider text of a failed step, for the statement it failed on
  };
  // NEAR NEIGHBOURS: the script runs once with each in place of the change. One is told apart when a step that passes on the change does not pass there. The answer is kept for this script and this text of the files, so seal does not ask again.
  let obligations: ProofObligation[] = [];
  const alikeTo = async (steps: readonly ProofCheck[], control: readonly ProofCheck[]): Promise<string[]> => {
    if (!out) return [];
    const list = await neighboursOf(out.marked.files);
    if (!list.length && !out.requirements?.length && !out.inputs?.length) return [];
    const file = withheldPath(runDir, "neighbours.json"), id = controlFiles.update(JSON.stringify([KEPT_V, text, out.requirements, out.inputs, steps.map((c) => [c.item, c.what]), out.marked.files.map((f) => [f.path, f.base, f.head, [...f.changed]])])).digest("hex");
    try {
      const kept = JSON.parse(readFileSync(file, "utf8")) as { id: string; alike: string[]; obligations: ProofObligation[] };
      if (kept.id === id && Array.isArray(kept.obligations)) { obligations = kept.obligations; return kept.alike; }
    } catch { /* not asked yet */ }
    const alike: string[] = [], boundaries: BoundaryCheck[] = [];
    const witnesses = (cs: ProofCheck[] | string, requireAssertion = false): ProofCheck[] =>
      typeof cs === "string" ? [] : comparisonWitnesses(steps, control, cs, requireAssertion);
    const record = (source: string, counterexample: string, witness: ProofCheck | undefined, why: string): void => {
      obligations.push({ source: maskOutbound(source).slice(0, 240), counterexample, owner: "outside check", observation: witness?.what ?? null, ...(!witness ? { unresolved: why } : {}) });
    };
    for (const [i, n] of list.entries()) {
      if (signal?.aborted) return alike;
      const cs = await once("near", builds.length > 0, text, [n], `${log}-beside-${i}`), failed = witnesses(cs, !!n.requireAssertion);
      const complete = typeof cs !== "string" && steps.length > 0 && steps.every((c) => cs.some((x) => x.item === c.item && x.what === c.what));
      if ((complete || n.requireAssertion) && !failed.length) alike.push(n.name);
      if (n.name.includes("limit")) boundaries.push({ path: n.path, line: n.line, name: n.name, observation: witnesses(cs, true)[0]?.what ?? null });
      const source = requestedAlternative(out, n.name);
      if (source && !complete) {
        record(source, n.path + ":" + n.line + " " + n.name, undefined, "The comparison did not finish. Check an independently specified value where the operations differ.");
      } else if (source && failed.some((c) => c.what.startsWith(VALUE_STEP))) {
        record(source, `${n.path}:${n.line} ${n.name}`, witnesses(cs, true).find((c) => !c.what.startsWith(VALUE_STEP)), `The value readers reject a change that ${n.name}. Check an independently specified value where the operations differ.`);
      }
    }
    obligations.push(...await effectObligations(out, async (files, index) => {
      if (signal?.aborted) return null;
      const cs = await once("near", builds.length > 0, text, files, log + "-effect-" + index);
      return witnesses(cs, true)[0]?.what ?? null;
    }, boundaries));
    if (signal?.aborted) return alike;
    const said = [...new Set(alike)]; try { writeFileSync(file, JSON.stringify({ id, alike: said, obligations }), { mode: 0o600 }); } catch { /* asked again */ } return said;
  };
  try {
    if (opts.probe) { await opts.probe(once, () => lastRun, logDir); return null; }
    let near: Near | null = null, plainMarks = marks, alike: string[] | null = null;
    if (out) {
      plainMarks = await markBranches(out.marked.files, log); plainMarks.unread.push(...out.marked.unread); marks = plainMarks;
      const fns = [...new Set(marks.branches.flatMap((b) => (b.fn ? [b.fn.replace(/^["'\[#]+|["'\]]+$/g, "")] : [])))].filter(Boolean), uses = fns.length === 0 ? "" : gitOut(repoDir, ["grep", "--untracked", "-I", "-l", "-z", "-w", "-F", ...fns.flatMap((n) => ["-e", n]), "--"]) ?? "";
      if (marks.branches.some((b) => b.fn !== undefined)) {
        near = { kinds: null, product: [...new Set([...out.marked.files.map((f) => f.path), ...uses.split("\0").filter((f) => f && !isTestFile(f) && !isTestSidePath(f))])], said: out.said };
        marks = await markBranches(out.marked.files, log, near); marks.unread.push(...out.marked.unread); if (marks.unread.length > plainMarks.unread.length) { marks = plainMarks; near = null; }
      }
    }
    const key = (c: ProofCheck): string => `${c.item}\u0001${c.what}`;
    // the control with the marks in it: when each step passes there it is the control and tells which branches were entered. Else the marks may be what failed, so it is run plain and the branches read "not measured".
    // Its JavaScript compares strictly there too: a step that passes with the marks alone and not so compares loosely. Where the marks broke the program, nobody can tell, and the unmeasured branches hold the label.
    const strict = out ? strictJs(text) : text, tight = strict !== text, marked = marks.branches.length > 0; let first = marked || tight ? await once("marked", false, strict) : null, unentered: string[] | null = null, built0 = false, told1: ReturnType<typeof enteredBy> | null = null, nearTold: ReturnType<typeof enteredBy> | null = null; const off = new Set<string>();
    const whole = (cs: ProofCheck[] | string | null): cs is ProofCheck[] => { if (cs === null || typeof cs === "string") return false; const ok = new Set(cs.filter((c) => c.ok).map(key)); return cs.every((c) => c.ok) && head.checks!.every((c) => !c.ok || ok.has(key(c))); };
    const site = (b: Branch): string => `${b.path}:${b.line} ${b.text}`, read = (): string[] => { told1 = enteredBy(log, head.checks!); return marks.branches.filter((b) => !told1!.whole.has(String(b.n))).map(site); };
    let control: ProofCheck[] | string, told = tight;
    if (whole(first)) {
      unentered = read();
      // Strict JavaScript is a separate experiment. The baseline and nearby changes
      // must be compared to the original invocation, even when strict checks pass.
      control = tight ? await once("control") : first;
    } else {
      // A step can fail there for want of the change's own tests, which are taken out ("calc.test.js passes"). The marks broke nothing when the same steps pass and fail without them.
      const plain = await once("control"), ends = (cs: readonly ProofCheck[]): string => cs.map((c) => `${key(c)}\u0001${c.ok}`).sort().join("\n"), asPlain = (cs: ProofCheck[] | string | null): boolean => cs !== null && typeof cs !== "string" && typeof plain !== "string" && ends(cs) === ends(plain);
      if (first !== null && !asPlain(first) && near !== null) { // one step compares loosely, or what reads the values changes how one ends: each other step is still measured
        let m: ProofCheck[] | string = first; if (tight) { rmSync(log, { force: true }); m = await once("marked"); }
        if (asPlain(m)) unentered = read(); else {
          if (typeof m !== "string" && typeof plain !== "string" && m.length === plain.length && m.some((c, i) => c.ok && plain[i]!.ok && key(c) === key(plain[i]!))) { nearTold = enteredBy(log, head.checks!); m.forEach((c, i) => { if (key(c) !== key(plain[i]!) || c.ok !== plain[i]!.ok) off.add(key(plain[i]!)); }); } else near = null;
          marks = plainMarks; rmSync(log, { force: true }); first = await once("marked", false, strict); // the branches are measured without it
        }
      }
      if (unentered !== null) { /* measured above */ } else if (first !== null && asPlain(first)) unentered = read();
      else if (tight && marks.branches.length > 0) { rmSync(log, { force: true }); if (asPlain(await once("marked"))) unentered = read(); else told = false; }
      else told = tight && marks.branches.length === 0;
      if (nearTold !== null && told1 !== null) told1 = nearTold;
      control = plain;
    }
    if (out && marks.branches.length === 0) unentered = [];
    // What the steps run may be what a build wrote (dist/), and that holds no mark until it is built again: with something not entered, once more with the build, and the better of the two counts.
    if (unentered !== null && unentered.length > 0 && builds.length > 0 && typeof control !== "string" && !signal?.aborted) {
      const was = { told1, unentered: unentered as string[] }, ends = (cs: readonly ProofCheck[]): string => cs.map((c) => `${key(c)}\u0001${c.ok}`).sort().join("\n"); rmSync(log, { force: true });
      if (near) { const more = { ...near, built: true }, m = await markBranches(out!.marked.files, log, more); m.unread.push(...out!.marked.unread); marks = m; near = more; }
      const again = await once("marked", true, strict), better = whole(again) || (typeof again !== "string" && ends(again) === ends(control)) ? read() : was.unentered;
      if (better.length < was.unentered.length) { unentered = better; built0 = true; } else { told1 = was.told1; unentered = was.unentered; if (near) near = { ...near, built: false }; }
    }
    if (marks.unread.length > 0) unentered = null; // a changed file no mark could be put in: not measured, and the last rule holds that
    if (typeof control === "string") return no(control, total);
    const cOk = new Set(control.filter((c) => c.ok).map(key)), notRun = new Map(control.flatMap((c) => (c.launch ? [[key(c), c.launch] as const] : [])));
    // Even a held comparison has a measured control. Keep its invocation and refusal, and
    // never invent a result for the copy without the change when no such copy was run.
    const heldControl = (why: string): OwnProof => ({ ...ownProofOf(head.checks!, control, [], false, total, false), why });
    if (notRun.size > 0) {
      head.checks = head.checks!.map((c) => { const launch = notRun.get(key(c)); if (!launch || !c.ok) return c; const { real: _, ...rest } = c; return { ...rest, launch }; });
      if (!head.checks.some((c) => c.ok && c.real)) return heldControl([...new Set(notRun.values())].join("; "));
    }
    if (!head.checks!.some((c) => c.ok && c.real && cOk.has(key(c)))) return heldControl("no step of the proof script passes in a copy of the checkout, so a failure there would say nothing about the change");
    const nth = (cs: readonly ProofCheck[], c: ProofCheck): number => cs.filter((x) => key(x) === key(c)).indexOf(c), at = (cs: readonly ProofCheck[], c: ProofCheck): ProofCheck | undefined => cs.filter((x) => key(x) === key(c))[nth(head.checks!, c)]; // two steps of one line may have one name
    const plainRun = control, loose = (c: ProofCheck): true | null | undefined => { if (!told || first === null || first === plainRun) return undefined; const x = typeof first === "string" ? undefined : at(first, c); return x?.ok ? undefined : !x || stepStartFailure(x) ? null : at(plainRun, c)?.ok ? true : undefined; };
    const inTest = (n: string): string => { const own = new Set(out!.testSide.map((f) => f.path)); return (gitOut(repoDir, ["grep", "-l", "-z", "-w", "-F", "-e", n, "--"]) ?? "").split("\0").filter((f) => f && !own.has(f) && isTestFile(f)).slice(0, NAMED_TEST_CAP).map((f) => { try { return readFileSync(join(repoDir, f), "utf8"); } catch { return ""; } }).join("\n"); }; // never a test the change wrote
    const ran = head.checks!.filter((c) => c.ok && c.real && cOk.has(key(c)) && (c.kind !== "other" || TEST_RUN.test(c.cmd ?? ""))).map((c) => noShellComments(c.cmd ?? "")), inline = /(?<!\b(?:ba|da|z|k)?sh)\s(?:-[a-z]*[ecp]|--eval|--print|eval)\s/;
    const unasked = (out?.named ?? []).filter((n) => !ran.some((cmd) => callsName(n, cmd, true) || (TEST_RUN.test(cmd) && callsName(n, inTest(n))) || (!inline.test(cmd) && callsName(n, noShellComments(text)))));
    // the base commit with the change's answer for the calls the request states: a step that passes there asks nothing else
    const stated = out && out.stated.length > 0 && out.answers.texts.length > 0 ? await once("stated", built0) : null;
    const asked = (c: ProofCheck, calls: readonly StatedCall[]): boolean => calls.some((x) => { const cmd = c.cmd ?? "", texts = checkTexts([cmd], x.name.split(".").pop()!, { repo: repoDir, base: baseSha }); return [...texts, ...(TEST_RUN.test(cmd) ? [text] : [])].some((t) => holdsCall(x.name, x.args, t)); }); // a test run may read a file the script itself wrote
    const beyond = (c: ProofCheck): NonNullable<Candidate["beyond"]> => {
      if (!out || (out.stated.length === 0 && out.prose.values.length === 0)) return "no example";
      const there = typeof stated === "string" || stated === null ? [] : stated.filter((x) => key(x) === key(c));
      if (there.length > 0 && there.every((x) => x.ok)) return "passes";
      if (there.some((x) => !x.ok && !stepStartFailure(x)) && !asked(c, out.answers.left)) return "fails";
      if (asked(c, out.stated)) return "not known";
      const cmd = c.cmd ?? ""; // not measured: only an input the request does not write shows that the step asks more
      return [cmd, ...out.prose.names.flatMap((n) => (cmd.includes(n) || TEST_RUN.test(cmd) || /\.\w+/.test(cmd) ? checkTexts([cmd], n, { repo: repoDir, base: baseSha }) : [])), ...(TEST_RUN.test(cmd) ? [text] : [])].some((t) => newInput(out.prose, t)) ? "asks no example" : "not known";
    };
    // NEAR MISS: each function the change edits or adds has to be asked by a step that shows the change: what it gives is changed in a copy, until nearMiss has its answer. A function is done with the first
    // step that asks it, and functions no step enters both of share a run. Each run is alone: beside another a step may fail for a port or a folder both want, and that would read as noticed.
    const fns = marks.branches.filter((b) => b.fn !== undefined), called = (b: Branch): string => `${b.fn || b.text} (${b.path}:${b.line})`; let left = new Map<ProofCheck, { fn: string; why: string }[]>(); const blind = new Map<ProofCheck, string | null>(), saws = new Map<string, Saw>(), nearlyAll: string[] = [];
    const measureNear = async (all: readonly ProofCheck[]): Promise<void> => {
      const cs = all.filter((c) => !off.has(key(c)));
      if (!out || told1 === null || fns.length === 0) return;
      if (near === null) { for (const c of all) blind.set(c, null); return; }
      const t = told1 as ReturnType<typeof enteredBy>, steps = cs.map((c, i) => { const got = t.of(c), by = new Map<number, string[]>(); for (const b of fns) if (got.has(String(b.n))) by.set(b.n, [...got].filter((x) => !x.endsWith(":P")).flatMap((x) => (x.startsWith(`${b.n}:`) ? [x.slice(String(b.n).length + 1)] : [])).map((x) => (b.still && x[0] === "u" ? "g" : x))); return { c, i, by }; });
      const end = (s: (typeof steps)[number], n: number): NearEnd => {
        const cls = s.by.get(n)!, saw = (k: NearKind): Saw => saws.get(`${s.i} ${n} ${k}`), firm = cls.filter((x) => /^[niNSCT]$/.test(x));
        if (firm.length > 0) { const all = firm.map((x) => nearMiss(x, saw)), run = all.flatMap((r) => (r !== null && typeof r === "object" && "run" in r ? r.run : [])); return all.find((r) => r !== null && typeof r === "object" && "misses" in r) ?? (run.length > 0 ? { run } : all.includes("unknown") ? "unknown" : null); }
        const any = (cls.length > 0 ? cls : fns.find((b) => b.n === n)!.fixed ? ["z"] : ["g"]).map((x) => nearMiss(x, saw)); if (any.includes(null)) return null;
        return any.find((r) => r !== null && typeof r === "object" && "run" in r) ?? (any.includes("unknown") ? "unknown" : any[0]!);
      };
      const asks = (n: number): boolean => steps.some((s) => s.by.has(n) && end(s, n) === null); let again: ProofCheck[] | string | null = null, alone = false;
      const planted = async (kinds: Map<number, NearKind> | null, own: string): Promise<ProofCheck[] | string> => once("near", built0, text, (await markBranches(out.marked.files, own, { ...near!, kinds })).texts, own);
      for (let round = 0; !signal?.aborted; round++) {
        const now = new Map<number, NearKind>(); // two functions one step runs are planted one at a time
        for (const { n } of fns) if (!(alone && now.size > 0) && !asks(n) && !steps.some((s) => s.by.has(n) && [...now.keys()].some((o) => s.by.has(o)))) for (const s of steps) { const r = s.by.has(n) ? end(s, n) : null; if (r !== null && typeof r === "object" && "run" in r) { now.set(n, r.run[0]!); break; } }
        if (now.size === 0) break;
        const own = `${log}-near-${round}`, cs = await planted(now, own); if (now.size > 1 && cut) { alone = true; continue; } // one of them may have made the run endless: each by itself
        const got = enteredBy(own, head.checks!);
        for (const s of steps) for (const [n, k] of now) if (s.by.has(n)) {
          const x = typeof cs === "string" ? undefined : at(cs, s.c), seen = got.of(s.c), put = seen.has(`${n}:P`); let says: Saw = !x || x.unread || (!x.ok && !put) ? null : !x.ok ? true : put ? false : seen.has(String(n)) ? "same" : null;
          if (says === true) { again ??= await planted(null, `${log}-near-again`); if (typeof again === "string" || !at(again, s.c)?.ok) says = null; } // the control: a step that fails in one more copy with nothing planted says nothing
          saws.set(`${s.i} ${n} ${k}`, says);
        }
      }
      const say = (s: (typeof steps)[number], b: Branch): string | null => { const r = end(s, b.n); return r === null ? null : r === "unknown" ? `it runs ${called(b)}, and Loki could not tell whether it looks at what that gives` : "misses" in r ? `it passes too when ${called(b)} ${r.misses}` : ""; };
      left = new Map(); blind.clear(); for (const c of all) if (off.has(key(c))) blind.set(c, null); for (const s of steps) {
        const own = fns.filter((b) => s.by.has(b.n)).map((b) => ({ b, why: say(s, b) })), not = own.filter((x) => x.why !== null);
        left.set(s.c, fns.flatMap((b) => { const x = own.find((y) => y.b === b); return x ? (x.why === null ? [] : [{ fn: site(b), why: x.why }]) : t.whole.has(String(b.n)) ? [{ fn: site(b), why: "" }] : []; }));
        if (own.length > 0 && not.length === own.length && not.every((x) => x.why !== "")) blind.set(s.c, not.map((x) => x.why).slice(0, 3).join(", and "));
      }
      nearlyAll.push(...fns.filter((b) => steps.some((s) => s.by.has(b.n)) && !asks(b.n)).map((b) => steps.flatMap((s) => (s.by.has(b.n) ? [say(s, b) ?? ""] : [])).find(Boolean) ?? "").filter(Boolean));
    };
    const judge = opts.judge && out ? (...a: Parameters<StepJudge>): Candidate => ({ ...opts.judge!(...a), beyond: beyond(a[0]), unentered, ...(marks.unread.length > 0 ? { unread: marks.unread } : {}), unasked, ...(obligations.length ? { obligations } : {}), ...(alike ? { alike, ...(opts.undecided?.length ? { undecided: opts.undecided.filter((n) => alike!.includes(n)) } : {}) } : {}), ...(blind.has(a[0]) ? { near: blind.get(a[0])! } : {}), ...(left.get(a[0])?.length ? { left: left.get(a[0])! } : {}), ...(loose(a[0]) === undefined ? {} : { loose: loose(a[0])  }) }) : opts.judge;
    const result = (without: ProofCheck[], built: boolean, stood?: ProofCheck[], bare?: ProofCheck[]): OwnProof => ownProofOf(head.checks!, control, without, built, total, opts.readersCount !== false, judge, stood, bare);
    const real = head.checks!.filter((c) => c.ok && c.real && cOk.has(key(c))); if (opts.gapsOnly) await measureNear(real);
    if (opts.gapsOnly) return { ...no("", total), gaps: { unentered, unasked, near: nearlyAll, loose: head.checks!.filter((c) => c.ok && c.real && loose(c) === true).map((c) => `${c.what}: ${(c.cmd ?? "").replace(/\s+/g, " ").slice(0, 200)}`), onlyExample: !head.checks!.some((c) => c.ok && c.real && cOk.has(key(c)) && ["fails", "asks no example", "no example"].includes(beyond(c))) } };
    const w1 = await once("without"); if (typeof w1 === "string") return heldControl(w1);
    let from = w1, built = false, found = result(w1, false);
    if (signal?.aborted) return stopped();
    if (w1.length === 0) return found;
    const w2 = !found.ok && builds.length > 0 ? await once("without", true) : ""; // build output made from the change can let a step pass without it: build in the copy and run once more
    if (typeof w2 !== "string") { const second = result(w2, true); if (second.ok) { from = w2; built = true; found = second; } }
    if (signal?.aborted) return stopped();
    if (!opts.judge) return found;
    const w3 = opts.stubs?.length ? await once("stand-ins", built) : undefined; // a step that fails only because a name is missing, or because the text is another one, shows nothing: with both in place, does it fail on what it checks?
    const stood = typeof w3 === "string" ? (found.ok ? [] : null) : w3; // no such run and a step that counts: it is not shown, and the step reads so
    if (stood) found = result(from, built, stood);
    const w4 = found.ok && opts.madeUp?.length ? await once("bare", builds.length > 0) : null;
    const last = w4 === null ? found : result(from, built, stood ?? undefined, typeof w4 === "string" ? [] : w4);
    if (signal?.aborted) return stopped();
    if (!last.ok || !out) return { ...last, seconds: total };
    await measureNear(real.filter((c) => last.steps.includes(c.what))); // only the steps that count are asked
    if (out.marked.files.length > 0 && !signal?.aborted) alike = await alikeTo(real, control);
    if (signal?.aborted) return stopped();
    return { ...(blind.size === 0 && left.size === 0 && !alike?.length && !obligations.length ? last : result(from, built, stood ?? undefined, w4 === null ? undefined : typeof w4 === "string" ? [] : w4)), seconds: total };
  } catch (e) { return no(`the run without the change did not complete: ${(e as Error).message}`.slice(0, 200), total); } finally { if (logDir) rmSync(logDir, { recursive: true, force: true }); }
}
/** SUITE-NOTICES: whether a suite that exits 0 and prints no count Loki can read runs, measured and not parsed. In a copy of the checkout it has to pass with a mark in each changed function, say no failure,
 *  enter each of them, and fail as a failing check (check_result.ts endedAs) when what that one function gives or does is a little off (nearMiss's own list of ways), twice the same way; then it has to
 *  pass again, and to print what it prints for the code before the change: a line that differs may be a failure in words Loki does not know. A change that also touches a test, a setting, a script or
 *  anything else that is not product code or text is not asked: it may be what the suite no longer runs. `noticed` is what goes beside the check; it is no count of tests, so the check is
 *  never the proof of the change (isExecutedProof). `why`: what the line of the check that stays not run says. Never throws, never touches the working tree. */
export async function suiteNotices(o: { repoDir: string; baseSha: string; line: string; cwd: string; env: Record<string, string>; timeoutMs: number; tookS: number; signal?: AbortSignal | undefined; skip?: ((f: string) => boolean) | undefined }): Promise<{ noticed: string } | { why: string }> {
  let top = "";
  try {
    const all = changedFiles(o.repoDir, o.baseSha, o.skip), facts = outsideOf(o.repoDir, o.baseSha, ""); if (!facts) return { why: "Loki could not read the change" };
    const files = facts.marked.files.filter((f) => all.includes(f.path)), not = all.filter((f) => !files.some((x) => x.path === f) && !DOC_FILE.test(f)); // a deleted, unread, test or settings file is in `not`
    if (files.length === 0) return { why: "the change edits no code it could notice" };
    if (not.length > 0) return { why: `the change also edits ${not.slice(0, 3).join(", ")}, which may decide what the suite runs` };
    if (o.line.split(/[\s"'=;&|()]+/).some((w) => files.some((f) => w.replace(/^\.\//, "") === relative(o.cwd, f.path) || w.endsWith(`/${f.path}`)))) return { why: "the change edits a file the command itself runs" };
    top = mkdtempSync(join(tmpdir(), "loki-suite-")); const wt = join(top, "change"), real = (() => { try { return realpathSync(o.repoDir); } catch { return o.repoDir; } })();
    const cp = await run(process.platform === "darwin" ? ["cp", "-cR", o.repoDir, wt] : ["cp", "-R", "--reflink=auto", o.repoDir, wt], { timeoutMs: DEPS_COPY_MS, ...(o.signal ? { signal: o.signal } : {}) }); if (cp.exitCode !== 0) return { why: "Loki could not copy the checkout" };
    const line = [...new Set([real, o.repoDir])].filter((d) => d.length > 5).sort((a, b) => b.length - a.length).reduce((t, d) => t.split(d).join(wt), o.line), near = { product: files.map((f) => f.path), said: [] }; let k = 0;
    const once = async (kinds: Map<number, NearKind> | null): Promise<{ exit: number | null; out: string; err: string; seen: Set<string>; branches: Branch[]; unread: string[] }> => {
      const log = join(top, `log-${k++}`), m = await markBranches(files, log, { ...near, kinds }); if (m.unread.length > 0) return { exit: null, out: "", err: "", seen: new Set(), branches: [], unread: m.unread };
      for (const f of m.texts) writeFileSync(join(wt, f.path), f.text);
      return { ...(await go()), seen: enteredBy(log, []).whole, branches: m.branches, unread: [] };
    };
    const go = async (): Promise<{ exit: number | null; out: string; err: string }> => {
      const limit = Math.min(Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : Infinity, (3 * o.tookS + 30) * 1000), r = await run(["bash", "-c", line], { check: true, cwd: join(wt, o.cwd), timeoutMs: limit, group: true, env: o.env, ...(o.signal ? { signal: o.signal } : {}) }); // a changed value can make a loop endless
      return { exit: r.timedOut || o.signal?.aborted ? null : r.exitCode, out: r.stdout, err: r.stderr };
    };
    const plain = await once(null); if (plain.unread.length > 0) return { why: `Loki can put no mark in ${plain.unread[0]}` };
    if (plain.exit !== 0) return { why: "the suite does not pass in a copy of the checkout" };
    const said = saysFailure(`${plain.out}\n${plain.err}`); if (said !== null) return { why: `the suite exits 0 and says a check failed: ${said.slice(0, 120)}` };
    const fns = plain.branches.filter((b) => b.fn !== undefined), name = (b: Branch): string => `${b.fn || b.text} (${b.path}:${b.line})`, missed = fns.find((b) => !plain.seen.has(String(b.n))), none = files.find((f) => !fns.some((b) => b.path === f.path));
    if (missed || none) return { why: `the suite does not enter ${missed ? name(missed) : `a changed function of ${none!.path}`}` };
    for (const b of fns) { // each on its own: a suite that notices one function says nothing of another
      const saw = new Map<string, Saw>(), own = [...plain.seen].flatMap((x) => (x.startsWith(`${b.n}:`) ? [x.slice(String(b.n).length + 1)] : [])).map((x) => (b.still && x[0] === "u" ? "g" : x)); let noticed = false, broke = "";
      while (!noticed) {
        const kind = (own.length > 0 ? own : ["g"]).flatMap((c) => { const r = nearMiss(c, (x) => saw.get(x)); return r !== null && typeof r === "object" && "run" in r ? [r.run[0]!] : []; })[0];
        if (o.signal?.aborted || kind === undefined) return { why: broke ? `the suite ends otherwise when what ${name(b)} gives is a little off, but not as a failing check: ${broke}` : `the suite still passes when what ${name(b)} gives is a little off, so it does not notice a broken change` };
        const now = new Map([[b.n, kind]]), red = await once(now), put = red.seen.has(`${b.n}:P`);
        if (red.exit === null || red.exit === 0) { saw.set(kind, red.exit === null ? null : put ? false : "same"); if (red.exit === null) broke = "it does not end"; continue; }
        if (!put) return { why: "the suite failed in the altered copy before the altered code gave anything" };
        const as = endedAs(plain, { ...red, exit: red.exit }); if (as !== "test") { broke = as; saw.set(kind, null); continue; }
        const twice = await once(now); if (twice.exit !== red.exit || !twice.seen.has(`${b.n}:P`) || endedAs(plain, { ...twice, exit: twice.exit }) !== "test") return { why: "the suite does not end the same way twice" };
        noticed = true;
      }
    }
    const again = await once(null), text = (r: { out: string; err: string }): string => endedText(`${r.out}\n${r.err}`, [wt]); // as it is once more: a suite that fails every other run, or once it has left something behind, is told apart
    if (again.exit !== 0 || text(again) !== text(plain)) return { why: "the suite does not end the same way twice" };
    for (const f of files) if (f.base === null || f.base === undefined) rmSync(join(wt, f.path), { force: true }); else writeFileSync(join(wt, f.path), f.base);
    const before = await go(); if (before.exit !== 0 || text(before) !== text(plain)) return { why: "the suite does not print the same for the code before the change, and Loki cannot tell whether what differs is a failure" };
    return { noticed: `no count of tests could be read; the suite passes, and fails when what ${fns.slice(0, 3).map(name).join(", ")} gives is a little off, twice each` };
  } catch (e) { return { why: `Loki could not measure it: ${(e as Error).message}`.slice(0, 200) }; } finally { if (top) rmSync(top, { recursive: true, force: true }); }
}
/** One run of a bash script that Loki owns from start to end: a new scratch directory holding Loki's own copy of the helper, an EMPTY directory inside it as
 *  the script's argument (a script that checks for emptiness refused the scratch itself), the user's own database settings blanked, a time cap, and the
 *  ownership cleanup that stops what the script left and removes the directory. Null when no scratch directory could be made. Never throws. */
const RESULT_LOG = "loki-proof-results.log"; // the helper appends every result here: a script that sent its checks' output to a log or to /dev/null (one did, and 16 passing checks counted as 0) is still counted
async function runOwned(repoDir: string, script: (scratchDir: string) => string, timeoutS: number, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv, extra: Record<string, string>): Promise<{ exit: number | null; out: string; logged: string; seconds: number; stopped: number; left: number; dir: string } | null> {
  let scratch: ReturnType<typeof createSessionScratch>;
  try { scratch = createSessionScratch(); } catch { return null; }
  const blank: Record<string, string> = {}; for (const k of Object.keys(env)) if (CONNECTION_ENV.test(k)) blank[k] = ""; // the run never sees the user's own database settings either
  writeProofKit(scratch.dir, null);
  const t0 = Date.now();
  let exit: number | null = null, out = "";
  try {
    const emptyDir = join(scratch.dir, "run"); mkdirSync(emptyDir, { mode: 0o700 }); // the script's argument is an EMPTY directory: the scratch itself holds Loki's helper, and a script that checks for emptiness refused it
    const r = await run(withScratchMarker(scratch, ["bash", script(scratch.dir), emptyDir]), { check: true, cwd: repoDir, timeoutMs: timeoutS * 1000, group: true, signal, env: { ...blank, ...scratchSessionEnv(scratch), ...extra, LOKI_GAUGE_RUNS: "1", LOKI_PROOF_LOG: join(scratch.dir, RESULT_LOG) } }); // #713: the run's marker (runner/worker_proc.ts)
    exit = r.exitCode; out = `${r.stdout}\n${r.stderr}`;
  } catch (e) { out = `Loki's re-run did not complete: ${(e as Error).message}`; }
  const seconds = Math.round((Date.now() - t0) / 1000);
  let logged = ""; try { logged = readFileSync(join(scratch.dir, RESULT_LOG), "utf8"); } catch { /* no result file: the output alone is counted */ }
  const clean = cleanupSessionScratch(scratch);
  return { exit, out: plain(out), logged: plain(logged), seconds, stopped: clean.stopped.length, left: clean.left.length, dir: scratch.dir };
}
const SETUP_CHECK_S = 120, SETUP_TAIL_CHARS = 1000;
/** SETUP CHECK (e10ext/repomemory.ts): runs a stored setup, the part of an earlier proof script before its first check, by itself on this checkout. A cut
 *  script has no meaningful exit status, so Loki appends one line that prints a token made for this run: the setup reached its end only when that line printed.
 *  The tail names the run's directory as $DIR and the repository root as `.`, so the same failure reads the same on every run and in every clone. */
export async function runSetupScript(repoDir: string, setup: string, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env, runDir?: string): Promise<{ reached: boolean; exit: number | null; seconds: number; tail: string }> {
  const token = randomBytes(8).toString("hex"), end = `LOKI-SETUP-END ${token}`;
  const r = await withTrackedRestored(repoDir, () => runOwned(repoDir, (dir) => { const p = join(dir, "loki-setup-check.sh"); writeFileSync(p, `${setup}\nprintf '\\n%s\\n' '${end}'\n`, { mode: 0o700 }); return p; }, SETUP_CHECK_S, signal, env, {}), (p) => { if (runDir) noteHarnessRestored(runDir, p); }, env);
  if (!r) return { reached: false, exit: null, seconds: 0, tail: "" };
  const names = (d: string, as: string): [string, string][] => { const real = (() => { try { return realpathSync(d); } catch { return d; } })(); return [...new Set([real, d, real.replace(/^\/private\//, "/")])].filter((x) => x.length > 5).map((x): [string, string] => [x, as]); };
  let text = r.out.split(end).join("").replace(/\[\d{1,3}(;\d{1,3})*m/g, ""); for (const [d, as] of [...names(r.dir, "$DIR"), ...names(repoDir, ".")].sort((a, b) => b[0].length - a[0].length)) text = text.split(d).join(as);
  return { reached: r.out.includes(end), exit: r.exit, seconds: r.seconds, tail: text.replace(/\s+$/, "").slice(-SETUP_TAIL_CHARS) };
}
/** RW-02 ONE ROAD: a text task that carries its own acceptance list is never VERIFIED on a reading alone. When Loki has no run of its own to count (the
 *  session left no proof script, so rerunProof returned null), the label is held with this note: without it the acceptance check, a model reading the diff and
 *  the session's reply, would decide every line by itself. Only for a text task (intake source "text") with a list of its own (`listed` > 0): it stated what
 *  done means and was asked for the script. An issue run keeps its measured behavior, and a stand-in title line never holds a label. Off with the re-run
 *  itself (LOKI_E10_PROOF_RERUN=0). */
export { NO_OWN_PROOF_NOTE };
/** THIN-WRAP (#712): a run whose proof was given to an independent proof session (implement output proof_author) and that left no script Loki could
 *  run is never VERIFIED either: without this note a model reading of the diff and the reply could decide every line. It holds for every source
 *  and every kind of acceptance line (`asks`: the lines the label is checked against, the issue's own list, the plan's, the promise's or a title stand-in, plus
 *  the fresh-install line), not only an issue's own list. `independent` is false for every run off that route, which keeps its measured behavior. LABEL: this
 *  can only lower a label. */
export { NO_INDEPENDENT_PROOF_NOTE };
export const noOwnProofNotes = (source: unknown, listed: number, r: ProofRerun | null, env: NodeJS.ProcessEnv = process.env, independent = false, asks = listed): string[] =>
  independent && asks > 0 && !r && proofRerunOn(env) ? [NO_INDEPENDENT_PROOF_NOTE] : source === "text" && listed > 0 && !r && proofRerunOn(env) ? [NO_OWN_PROOF_NOTE] : [];
/** The facts for the acceptance line check: what Loki's own run of the script returned, and the script itself (so a script that checks nothing is visible).
 *  OUTBOUND-EVIDENCE-MASK (#741): every string goes through maskOutbound here, after its cut (the result listing, the tail, the script text): these facts
 *  reach a model brief and from there a receipt or a pull request, so no caller needs a mask of its own. The stored re-run record stays raw. */
export function proofFacts(runDir: string, r: ProofRerun | null, expected: boolean): string[] {
  if (!r) return expected ? ["The session left no proof script ($LOKI_SCRATCH/loki-proof.sh), so Loki could not re-run anything itself. Nothing in the reply counts as proof from running."] : [];
  let script = "", cut = 0; try { const full = readFileSync(withheldFile(runDir, PROOF_SCRIPT), "utf8"); script = full.slice(0, 12000); cut = Math.max(0, full.length - 12000); } catch { /* the facts still say what ran */ }
  const all = r.checks && r.checks.length > 0 ? r.checks.map((c) => `${c.ok ? "PROVED" : "FAILED"} ${c.item}: ${c.what}`) : r.tail.split("\n").map((l) => l.trim()).filter((l) => /\b(PROVED|FAILED) \d{1,3}: /.test(l)); // the tail alone loses the first lines of a long run: every result line is listed first, whole or counted as left out
  const listing = [...all.slice(0, 120).map((l) => (l.length > 160 ? l.slice(0, 160) : l)), ...(all.length > 120 ? [`(${all.length - 120} more lines not shown)`] : [])];
  return [
    `Loki re-ran the session's proof script by itself, after the session and every fix round, in a new empty directory: exit ${r.exit === null ? "none (it did not complete)" : r.exit} after ${r.seconds}s; ${r.proved} passing check(s), ${r.failed} failing check(s), counted by Loki from its own helper functions. Only this run counts as proof from running; what the reply says about earlier runs does not.`,
    ...(listing.length ? [`Every PROVED and FAILED line of Loki's own run, one per line:\n${listing.join("\n")}`] : []),
    `Output of Loki's own run (real, last ${TAIL_CHARS} characters):\n${r.tail || "(no output)"}`,
    `The script Loki ran (check that each PROVED line comes from a real request or command and its response, not from an unconditional echo):\n${script || "(unreadable)"}${cut > 0 ? `\n(script cut: ${cut} more characters not shown)` : ""}`,
  ].map(maskOutbound);
}

const recordedBase = (repoDir: string, runDir: string): { repo: string; base: string } | null => { // the base revision the run recorded (baseline.json), or none
  try { const b = (JSON.parse(readFileSync(join(runDir, "baseline.json"), "utf8")) as { revision?: unknown }).revision; return typeof b === "string" && /^[0-9a-f]{7,64}$/i.test(b) ? { repo: repoDir, base: b } : null; } catch { return null; }
};
/** LITERAL-DATA (e10-20261210T173128Z-1a40): the text of a backtick span with its quoted string literals blanked, and escape sequences such as \\n with them. A
 *  string literal in a code span is the data an example passes to the code (`new Error('database exploded')`), never a product the change must integrate:
 *  read as names, 'database exploded' held a proved line as "names exploded" and 'Invalid input\\nSELECT' as "names nselect". Only a literal with a space
 *  or an escape in it (a phrase of example data) is blanked: a one-token literal ('stripe', provider: 'sendgrid', a URL) and a module specifier (after
 *  require(, import(, import or from) are still read. A quote with a letter or digit beside it is an apostrophe, not a literal. Off with LOKI_E10_OWN_CODE_NAMES=0 (the 11.197.0 reading). Pure. */
export function codeSpanNames(span: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!ownCodeNamesOn(env)) return span;
  return span.replace(/(\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s+|\bimport\s+)?(?<![A-Za-z0-9_$])(['"])((?:\\.|(?!\2)[^\\\n])*)\2(?![A-Za-z0-9_$])/g, (m, pre: string | undefined, _q: string, body: string) => (pre || !/[\s\\]/.test(body) ? m : " ")).replace(/\\+[nrtvf0]/g, " ");
}
/** Only explicit UI text declarations introduce prose literals. Read a list of
 * sentence-case phrases, leaving product mentions outside them (and product
 * names in the separate names answer) intact. A service, URL, module name,
 * title or ambiguous quotation keeps its ordinary reading. */
function displayLiterals(line: string): string {
  if (!line.includes('"') || !/\b(?:label|message|text)/i.test(line)) return line;
  let end = -1;
  return line.replace(/"([^"\\\x60\n]{1,100})"/gu, (raw: string, value: string, at: number) => {
    const before = line.slice(Math.max(0, at - 128), at);
    const field = /\b(?:display|button|menu|status|error|field)\s+(?:labels?|messages?|text)\s*(?:is\b|are\b|:|=)\s*$/i;
    const list = /^(?:\s+(?:at|if|when|for|from|on)\s+[\p{L}\p{N} -]{1,60}?)?(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)$/iu;
    const follows = end >= 0 && at - end < 100 && list.test(line.slice(end, at));
    end = -1;
    if ((!field.test(before) && !follows) || !/^\p{Lu}[\p{Ll}\p{N}-]+(?: (?:[\p{Ll}\p{N}-]+|\p{Lu}))+$/u.test(value) ||
        /[\p{L}\p{N}_"]/u.test(line[at + raw.length] ?? "")) return raw;
    end = at + raw.length;
    return "value";
  });
}
/** The whole line with every backtick span read through codeSpanNames, so the capitalized-word rule does not read a literal's words either. */
const blankLiterals = (line: string, env: NodeJS.ProcessEnv = process.env): string => line.replace(/`([^`]+)`/g, (_m, span: string) => `\`${codeSpanNames(span, env)}\``);
const LOKI_LINE = /\(added by Loki\)/i; // a line Loki added itself names nothing
const WORDS = /[\p{L}\p{N}]+/gu; // the words of a text in any script
/** The capitalized words of 3 or more characters, not all capitals, that open neither the text nor a sentence in it ("Maybe add caching?" is prose; "e.g. Sendgrid" is not a sentence start), lower case. Pure. */
const capitalNames = (text: string): string[] => {
  const out: string[] = []; let prev = -1;
  for (const m of text.matchAll(/\p{L}[\p{L}\p{N}]*/gu)) {
    const w = m[0], at = m.index ?? 0, opens = prev < 0 || (/[.!?]\s+["'(\[]*$/.test(text.slice(prev, at)) && !/\b(?:e\.g|i\.e|etc|vs)\.\s+["'(\[]*$/i.test(text.slice(Math.max(0, prev - 4), at)));
    prev = at + w.length;
    if (!opens && /^\p{Lu}/u.test(w) && w.length >= 3 && w !== w.toUpperCase()) out.push(w.toLowerCase());
  }
  return out;
};
/** OUTSIDE-LINE: the names an acceptance line gives for a product (a capitalized word of 3 or more characters that is not all capitals and opens neither the line nor a sentence, and any word inside backticks outside a string literal, codeSpanNames), lower case, no repeats. A line Loki added itself gives none. */
export function outsideNames(line: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (LOKI_LINE.test(line)) return [];
  const text = blankLiterals(line, env);
  const out = new Set<string>(capitalNames(ownCodeNamesOn(env) ? displayLiterals(text) : text));
  for (const span of line.matchAll(/`([^`]+)`/g)) for (const w of codeSpanNames(span[1]!, env).matchAll(WORDS)) out.add(w[0].toLowerCase());
  return [...out];
}
// ---- OWN-CODE-NAMES (#714): a backticked name the change itself declares and the acceptance list writes as a call is the change's own code ----
/** LOKI_E10_OWN_CODE_NAMES: on by default; 0 restores the 11.197.0 reading (every name inside backticks the base lacks can hold its line). */
export const ownCodeNamesOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_OWN_CODE_NAMES"] ?? "").trim());
/** The identifiers the acceptance list writes as a call inside backticks (`name(`), exact case, not after a dot (a method of something else). */
export function calledInBackticks(lines: readonly string[]): Set<string> {
  const s = new Set<string>();
  for (const l of lines) for (const span of l.matchAll(/`([^`]+)`/g)) for (const m of span[1]!.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) s.add(m[1]!);
  return s;
}
/** The names of a line (as outsideNames gives them, lower case) that come only from inside backticks, each with the whole identifiers (exact case) it was cut
 *  from. A name the line also gives as a capitalized word outside backticks is not one: that branch is never released. */
function backtickOnly(line: string): Map<string, Set<string>> {
  const cap = new Set<string>(), out = new Map<string, Set<string>>();
  for (const n of capitalNames(blankLiterals(line))) cap.add(n);
  for (const span of line.matchAll(/`([^`]+)`/g)) for (const tok of codeSpanNames(span[1]!).matchAll(/[A-Za-z_$][\w$]*/g)) for (const w of tok[0].matchAll(/[A-Za-z0-9]+/g)) { const n = w[0].toLowerCase(); if (!cap.has(n)) out.set(n, (out.get(n) ?? new Set()).add(tok[0])); }
  return out;
}
/** The names of `line` that are the change's own code, not an outside product: each comes only from inside backticks, and every identifier it was cut from is
 *  one the change declares in a non-test code file (`symbols`, exact case) AND one the acceptance list (`lines`) writes as a call inside backticks. A name the
 *  list never writes as a call (`Use \`stripe\` for payments`) is never one, whatever the change declares. Pure. */
export function ownCodeNames(line: string, lines: readonly string[], symbols: readonly string[]): string[] {
  const sym = new Set(symbols), called = calledInBackticks(lines);
  return [...backtickOnly(line)].filter(([, toks]) => [...toks].every((t) => sym.has(t) && called.has(t))).map(([n]) => n);
}
/** Whether any of `names` could be released by ownCodeNames for some set of symbols (it comes only from backticks and every identifier is written as a call). */
const ownCodeCandidate = (line: string, lines: readonly string[], names: readonly string[]): boolean => { const called = calledInBackticks(lines), bt = backtickOnly(line); return names.some((n) => { const t = bt.get(n); return !!t && [...t].every((x) => called.has(x)); }); };
/** OUTSIDE-LINE: the line allows another product or a stand-in (similar, equivalent, or other, or another, e.g., such as). */
export const allowsAlternative = (line: string): boolean => /\b(similar|equivalent)\b|\bor (other|another)\b|\be\.g\.|\bsuch as\b/i.test(line);
/** OUTSIDE-LINE: why a line that names an outside product is not met yet, or null. `absent` are names of the text rule the base does not hold, `missing` the products of the names
 *  answer nothing shows; `manifestAdded` counts the packages the change adds, and `sendsOut` says whether its code sends anything out: for a product known to be one, a request
 *  the change answers itself (its own endpoint with a stub behind it) shows nothing. Pure. */
export function outsideHold(f: { line: string; absent: string[]; inManifest: string[]; manifestAdded: number; http: number; missing?: string[]; sendsOut?: boolean }): string | null {
  const open = f.http > 0 || (allowsAlternative(f.line) && f.manifestAdded > 0) ? [] : f.absent.filter((n) => !f.inManifest.includes(n)), names = [...new Set([...open, ...(f.http > 0 && f.sendsOut ? [] : f.missing ?? [])])];
  const sure = names.some((n) => f.missing?.includes(n)), demand = "Add the package and prove the path that sends to it against a local stand-in"; // no answer says a name of the text rule is a product: the words say so
  return names.length ? `the line names ${names.join(", ")}, which this repository did not use before the change; no dependency manifest declares a package for it, and no check for this line shows the change sending it a request, so nothing shows the integration runs. ${sure ? demand : "If it is a product or service, add its package and prove the path that sends to it against a local stand-in; a value, a type or sample text read as a name is for a person to accept"}` : null;
}
const BASE_MEMO = new Map<string, boolean>();
const gitOut = (repo: string, args: string[]): string | null => { try { return execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); } catch (e) { return (e as { status?: number }).status === 1 ? "" : null; } }; // git grep exits 1 for no match
const EDGE = ["(?<![\\p{L}\\p{N}])", "(?![\\p{L}\\p{N}])"] as const, wholeWord = (name: string, flags = "iu"): RegExp => new RegExp(EDGE[0] + escapeRegex(name) + EDGE[1], flags);
const wordsOf = (t: string): string[] => t.toLowerCase().match(WORDS) ?? [];
/** NAME-READING: the words of `line` that write the product: each whole word of its name of 3 or more characters, else a shorter one (S3; a name of one letter in its own case),
 *  else its longest word inside another one (StripeError, a script with no spaces), else the name spelled apart or shortened (Send Grid, Postgres). Empty when the line does not name it. */
function productWords(line: string, name: string): string[] {
  const ws = wordsOf(name), at = wordsOf(line), joined = ws.join(""), whole = ws.filter((w) => (w.length > 1 ? at.includes(w) : ws.length === 1 && wholeWord(name.trim(), "u").test(line))), long = whole.filter((w) => w.length > 2);
  if (whole.length) return long.length ? long : whole;
  const inside = [...ws].sort((a, b) => b.length - a.length).find((w) => (w.length > 3 || (w.length > 1 && /[^\x00-\x7f]/.test(w))) && line.toLowerCase().includes(w)); if (inside) return [inside];
  for (let i = 0; i < at.length; i++) for (let j = i + 1; j <= at.length && at.slice(i, j).join("").length <= joined.length; j++) if (at.slice(i, j).join("") === joined) return at.slice(i, j);
  return at.filter((w) => w.length > 3 && joined.startsWith(w) && w.length >= joined.length * 0.7).slice(0, 1);
}
type Placed = ProductRead & { words: string[] };
/** NAME-READING: what can hold `line`. The text rule nominates names; the run's names answer (util/intent_card.ts NAMES_ASK) drops one where the line writes it as something else
 *  (every place it stands in is part of an `other` entry, as written: "Stripe Checkout", a label, says nothing about "Stripe" beside it) and gives the products the line names,
 *  however it writes them. With no answer the nominated names stand. Pure. */
export function namesToHold(line: string, read?: NamesRead, env: NodeJS.ProcessEnv = process.env): { names: string[]; products: Placed[] } {
  const products = LOKI_LINE.test(line) ? [] : (read?.outside ?? []).flatMap((p): Placed[] => { const words = productWords(line, p.name); return words.length ? [{ ...p, words }] : []; }), known = new Set(products.flatMap((p) => p.words));
  const gone = "\u0298", said = (read?.other ?? []).flatMap((o) => o.words).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean).sort((a, b) => b.length - a.length); // a letter no line writes: it keeps the place of what it replaces, so the word after it does not become the first of the line
  let rest = line; for (const w of said) rest = rest.replace(new RegExp(EDGE[0] + w.split(/[\s`]+/).map(escapeRegex).join("[\\s`]+") + EDGE[1], "giu"), gone);
  return { names: outsideNames(rest, env).filter((n) => n !== gone && !known.has(n)), products };
}
/** NAME-READING: the products of the names answer that no acceptance line writes (another spelling, another script, or a part of the request no line repeats). The answer says a line
 *  needs them, so the first line carries the question instead of nobody. Pure. */
const unplacedProducts = (asks: readonly string[], read?: NamesRead): Placed[] => (read?.outside ?? []).filter((p) => !asks.some((l) => !LOKI_LINE.test(l) && productWords(l, p.name).length)).map((p) => ({ ...p, words: wordsOf(p.name) }));
/** A client that sends to any vendor. The names answer may list one for a product by mistake; adding it shows nothing about that product. */
const GENERAL_CLIENT = /^(?:axios|node_fetch|got|ky|undici|superagent|request|requests|httpx|aiohttp|urllib3|reqwest|faraday|httparty|guzzlehttp\/guzzle|nodemailer)$/;
/** Whether a declared package is one for the product: one the answer lists (a go major version aside), one of the product's own scope or group, or one whose name begins with the
 *  product's. With no list, one that holds the name. A common name (square-root) needs the list or the scope. Pure. */
function packageFor(p: Placed, dep: string): boolean {
  const key = (s: string): string => s.toLowerCase().replace(/(?<=.)@.*$|\/v\d+$/g, "").replace(/[-_.]+/g, "_"), d = key(dep), forms = [wordsOf(p.name).join(""), ...(wordsOf(p.name).length === 1 ? [p.words.join("")] : [])], parts = d.split(/[/:]/), last = parts.pop()!;
  if (p.packages.map(key).some((k) => k !== "" && !GENERAL_CLIENT.test(k) && (d === k || d.startsWith(`${k}/`) || (!p.common && d.startsWith(`${k}_`)) || (dep.includes(":") && !k.includes(":") && last === k)))) return true;
  const own = (s: string): string[] => wordsOf(s.replace(/_/g, " ")), starts = (s: string): boolean => { const w = own(s); return w.some((_, i) => forms.includes(w.slice(0, i + 1).join(""))); };
  return parts.some((s) => { const w = own(s); return forms.includes(w.join("")) || (!p.common && starts(s)) || (s.includes("_") && forms.includes(w.at(-1)!)); }) || (!p.common && (starts(last) || (!p.packages.length && own(last).some((_, i, w) => w.some((_x, j) => j > i && forms.includes(w.slice(i, j).join(""))) || forms.includes(w.slice(i).join(""))))));
}
/** Whether the base commit already uses the product, or null when git cannot say: a file of code named after it, a setting or an address that names it, an image it runs, or a package
 *  it declares. The bare word shows nothing (a stripe in a style sheet, a page that says "not yet"), and for a common name only its setting, its interface's address and its package
 *  do. A document, a page, a style sheet, a test and a file of a dot folder (.github) say nothing. */
function usedAtBase(repo: string, base: string, p: Placed): boolean | null {
  const memo = `${repo}\0${base}\0${JSON.stringify(p)}`, was = BASE_MEMO.get(memo); if (was !== undefined) return was;
  const near = (ws: string[]): string => ws.map(escapeRegex).join("[^A-Za-z0-9]{0,3}"), own = wordsOf(p.name), any = `(${[...new Set([near(own), own.join(""), ...(own.length === 1 ? [near(p.words)] : [])])].join("|")})`;
  const code = (f: string): boolean => CODE_SIDE(f) && !/(^|\/)\.[^/]+\//.test(f), grep = (...args: string[]): boolean | null => { const o = gitOut(repo, ["grep", "-I", "-l", ...args, base, "--"]); return o === null ? null : o.split("\n").some((l) => l !== "" && code(l.slice(base.length + 1))); };
  const at = gitOut(repo, ["ls-tree", "-r", "--name-only", "-z", base]), files = (at ?? "").split("\0").filter(Boolean), kind = "(KEY|TOKEN|SECRET|URL|URI|DSN|HOST|WEBHOOK|ENDPOINT)([^A-Za-z0-9_]|$)", named = new RegExp(EDGE[0] + any, "iu");
  const asked = [
    () => (at === null ? null : !p.common && files.some((f) => code(f) && named.test(f))),
    () => (p.common ? grep("-E", "-e", `(^|[^A-Za-z0-9])${any.toUpperCase()}_([A-Z0-9]+_)*${kind}`) : grep("-i", "-E", "-e", `(^|[^A-Za-z0-9])${any}[._-]?([A-Z0-9]+[._-])*${kind}`)),
    () => grep("-i", "-E", "-e", `://([^/ "'<>]*${p.common ? "(api|hooks)[.]" : "[.@]"})${p.common ? "" : "?"}${any}([.:/"' ]|$)`, "-e", `(^|[^A-Za-z0-9])${any}://`, "-e", `image: *["']?([^ "']*/)?${any}([:@"' ]|$)`),
    () => { for (const f of files) if (isDependencyManifest(f)) { const t = gitOut(repo, ["show", `${base}:${f}`]); if (t === null) return null; if (declaredPackages(f, t).some((d) => packageFor(p, d))) return true; } return false; },
  ];
  let used = false; for (const ask of asked) { const a = ask(); if (a === null) return null; if (a) { used = true; break; } }
  BASE_MEMO.set(memo, used); return used;
}
/** A file that is code or a setting of the product itself: no test, no document, no page, picture or style sheet, no lock file. */
const CODE_SIDE = (f: string): boolean => !isTestFile(f) && !TEST_SIDE_DIR_RE.test(f) && !DOC_FILE.test(f) && !/\.(?:html?|svg|png|jpe?g|gif|ico|webp|s?css|less)$/i.test(f) && !LOCKFILE_RE.test(f);
/** Whether the changed code that is no test sends anything out: a call of a client for it, an address outside this machine, or a setting that holds one or a key. A call of the
 *  change's own address (fetch("/api/pay")), a page and a comment do not count. */
const SENDS = /\b(?:fetch|axios(?:\.\w+)?)\s*\(\s*(?!["'`]\/)|\bhttps?\.(?:request|get|post|client|newrequest|defaultclient)\b|\b(?:urllib\w*|urlopen|httpx|aiohttp|reqwest|HttpClient|RestTemplate|WebClient|OkHttp\w*|openConnection|Faraday|HTTParty|curl\w*|file_get_contents|Guzzle\w*|smtplib|nodemailer|net\.(?:connect|createConnection|Dial))\b|\brequests\.\w+\s*\(|Net::HTTP|:\/\/(?!localhost|127\.|0\.0\.0\.0|\[::)[\w-]+\./i, SETTING = /\b[A-Z0-9]+_(?:[A-Z0-9]+_)*(?:URL|URI|WEBHOOK|ENDPOINT|DSN|KEY|TOKEN|SECRET)\b/;
function changeSendsOut(repo: string, base: string): boolean {
  const list = [["diff", "--name-only", "-z", base, "--"], ["ls-files", "-o", "-z", "--exclude-standard"]].flatMap((a) => (gitOut(repo, a) ?? "").split("\0")).filter((f) => f && !f.startsWith(".loki/") && CODE_SIDE(f) && !f.endsWith(".json") && !isDependencyManifest(f));
  return list.some((f) => { try { const t = readFileSync(join(repo, f), "utf8").replace(/\/\*[^]*?\*\/|^\s*(?:\/\/|#|\*).*$|\s\/\/ .*$/gm, ""); return SENDS.test(t) || SETTING.test(t); } catch { return false; } });
}
/** OUTSIDE-LINE: the git facts for a line, or null when a call for the text rule's names fails (no hold; a product of the answer is then held). The base part is kept per repository,
 *  base and name; the manifest part is read fresh, because the session may add the package between proof rounds. `more` are products no line writes. */
function outsideFacts(repo: string, base: string, line: string, asks: readonly string[] = [], read?: NamesRead, more: Placed[] = [], env: NodeJS.ProcessEnv = process.env): Omit<Parameters<typeof outsideHold>[0], "line" | "http"> | null {
  const { names, products } = namesToHold(line, read, env), wanted = [...products, ...more].filter((p) => usedAtBase(repo, base, p) !== true); let absent: string[] = [], failed = false;
  for (const n of names) {
    const key = `${repo}\0${base}\0${n}`; let there = BASE_MEMO.get(key);
    if (there === undefined) { const o = gitOut(repo, ["grep", "-I", "-i", "-w", "-l", "-F", "-e", n, base, "--"]); if (o === null) { failed = true; break; } there = o.split("\n").some((l) => l && !LOCKFILE_RE.test(l.slice(base.length + 1))); BASE_MEMO.set(key, there); }
    if (!there) absent.push(n);
  }
  if (failed) absent = [];
  // OWN-CODE-NAMES (#714): read fresh on every call, like the manifest part (the session adds code between proof rounds); a failed git call removes nothing.
  if (absent.length && ownCodeNamesOn(env) && ownCodeCandidate(line, asks, absent)) {
    const files = gitOut(repo, ["diff", "--name-only", "-z", "--no-renames", base, "--"]), code = files === null ? [] : files.split("\0").filter((f) => f && CODE_FILE_EXT.test(f) && !isTestFile(f));
    const d = code.length ? gitOut(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--", ...code]) : null;
    if (d) { let own: string[] = []; try { own = ownCodeNames(line, asks, changedSymbols(d, (p) => readFileSync(join(repo, p), "utf8"))); } catch { own = []; } absent = absent.filter((n) => !own.includes(n)); }
  }
  if (!absent.length && !wanted.length) return null;
  const now = (gitOut(repo, ["ls-files", "-z"]) ?? "").split("\0").filter((f) => f && isDependencyManifest(f) && !TEST_SIDE_DIR_RE.test(f)).map((f) => { let t = ""; try { t = readFileSync(join(repo, f), "utf8"); } catch { /* deleted: it declares nothing */ } return { f, deps: declaredPackages(f, t), own: repositoryPackages(f, t) }; });
  const own = new Set(now.flatMap((m) => m.own)); for (const m of now) m.deps = m.deps.filter((d) => !own.has(d));
  const deps = now.flatMap((m) => m.deps), changed = new Set((gitOut(repo, ["diff", "--name-only", "-z", base, "--"]) ?? "").split("\0"));
  const manifestAdded = now.filter((m) => changed.has(m.f)).flatMap((m) => { const had = new Set(declaredPackages(m.f, gitOut(repo, ["show", `${base}:${m.f}`]) ?? "")); return m.deps.filter((d) => !had.has(d)); }).length;
  const missing = wanted.filter((p) => !deps.some((d) => packageFor(p, d)) && !(!p.packages.length && manifestAdded > 0 && allowsAlternative(line))).map((p) => p.words.join(" "));
  return { absent, inManifest: absent.filter((n) => deps.some((d) => wholeWord(n).test(d))), manifestAdded, missing, sendsOut: missing.length > 0 && changeSendsOut(repo, base) };
}
/** OUTSIDE-QUESTION (item 3, #770): whether a tracked file differs from `base` (committed or not), `.loki` and Loki's Wall files (loki_wall_*) excluded. null when git
 *  fails. Untracked files never count: install-owned paths (install_created) are untracked only, and the already-done seal path (seal.ts alreadyRealLines) must
 *  not read a question row as met on an unchanged commit. Cost: mid-implement, a session that has only added new files is handed the line back once more. */
const treeChanged = (repo: string, base: string): boolean | null => { const d = gitOut(repo, ["diff", "--name-only", "-z", base, "--", ".", ":(exclude).loki", ":(exclude,glob)**/loki_wall_*"]); return d === null ? null : d !== ""; };
// EXAMPLE-ASKED: a line that gives an example, name(literals) returns <literal>, is met only by a check that asks that example. Loose on purpose: the name and
// every literal have to be in the check, not the same call, so a table of cases or a short alias still counts.
const LIT = String.raw`(?:-?\d+(?:\.\d+)?|"[^"]*"|'[^']*')`;
const EXAMPLE_LINE = new RegExp(String.raw`^\s*(?:(?:[-*]|\d{1,2}[.)])\s+)?([A-Za-z_][\w.]*)\(\s*((?:${LIT}(?:\s*,\s*${LIT})*)?)\s*\)\s+(?:returns|gives|is|equals|prints)\s+(${LIT})\s*\.?\s*$`, "i");
export interface Example { name: string; args: string[]; answer: string }
export function exampleOf(line: string): Example | null {
  const m = EXAMPLE_LINE.exec(line.replace(/`/g, ""));
  return m ? { name: m[1]!, args: m[2]!.match(new RegExp(LIT, "g")) ?? [], answer: m[3]! } : null;
}
/** Every call the request writes with fixed arguments (`total(80)`), wherever it stands and whatever it says of the answer: the inputs a check must go beyond. */
export function statedCalls(task: string): StatedCall[] {
  const out = new Map<string, StatedCall>();
  for (const m of task.replace(/`/g, "").matchAll(new RegExp(String.raw`(?<![\w.])([A-Za-z_][\w.]*)\(\s*(${LIT}(?:\s*,\s*${LIT})*)\s*\)`, "g"))) { const args = m[2]!.match(new RegExp(LIT, "g")) ?? []; out.set(`${m[1]}(${args.join(",")})`, { name: m[1]!, args }); }
  return [...out.values()].slice(0, 40);
}
/** Whether a check's text holds the example: the name as a word, each number as a whole token with its sign (as often as the line writes it), each string by its content. */
export const asksExample = (x: Example, text: string): boolean => holdsCall(x.name, [...x.args, x.answer], text);
export function holdsCall(name: string, lits: readonly string[], text: string): boolean {
  const word = (w: string): boolean => new RegExp(`${/^\w/.test(w) ? "(?<![A-Za-z0-9_])" : ""}${escapeRegex(w)}${/\w$/.test(w) ? "(?![A-Za-z0-9_])" : ""}`).test(text);
  const have = new Map<number, number>();
  for (const m of text.replace(/(?<=\d)_(?=\d)/g, "").matchAll(/(?<![\w.])(-?\d+(?:\.\d+)?)(?:_?(?:[iuf](?:8|16|32|64|128|size)|[nLlfFdD]))?(?!\w|\.\d)/g)) have.set(Number(m[1]), (have.get(Number(m[1])) ?? 0) + 1);
  return (word(name.split(".").pop()!) || word(name.split(".").pop()!.replace(/^[a-z]/, (c) => c.toUpperCase()))) && lits.every((lit) => {
    if (/^["']/.test(lit)) { const s = lit.slice(1, -1); return s ? word(s) : /""|''|``/.test(text); }
    const n = Number(lit), left = have.get(n) ?? 0; have.set(n, left - 1); return left > 0;
  });
}
/** A command without its shell comments: a `#` that starts a word outside quotes, to the end of its line. What a comment says, the command does not ask. */
function noShellComments(cmd: string): string {
  return cmd.split("\n").map((l) => { let q = ""; for (let i = 0; i < l.length; i++) { const c = l[i]!; if (c === "\\" && q !== "'") { i++; continue; } if (q) { if (c === q) q = ""; continue; } if (c === '"' || c === "'") q = c; else if (c === "#" && (i === 0 || /[\s;&|(]/.test(l[i - 1]!))) return l.slice(0, i); } return l; }).join("\n");
}
/** A command that runs the repository's tests without having to name a test file. */
const TEST_RUN = /(?:^|[\s;&|('"\/])(?:(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test|t)|(?:go|cargo|make|mvn|gradle|gradlew|rails|mix|dotnet|swift|deno)\s+test|node\s+--test|python3?\s+-m\s+(?:pytest|unittest)|pytest|jest|vitest|mocha|rspec|phpunit)(?![\w-])/;
/** How many tracked test-side files that hold the example's name are read for one command that names none. */
const NAMED_TEST_CAP = 40;
/** The texts of the checks: each command without its shell comments, plus each test-side file of the repository it names, or, when it names none, the test-side files
 *  the change touches. A command that runs tests and names none also gets, one text each (so the example is not put together out of several files), the tracked test
 *  files that hold the example's name, under the folder it ran in or names. Comment lines of a file ask nothing. A Wall file (loki_wall_*) is not the check's. */
function checkTexts(cmds: readonly string[], name: string, facts?: { repo: string; base: string }): string[] {
  if (!facts) return cmds.map(noShellComments);
  const side = (rel: string): boolean => !!rel && !rel.startsWith("..") && !rel.startsWith(".loki/") && !basename(rel).startsWith("loki_wall_") && isTestSidePath(rel);
  const read = (rel: string): string => { try { const p = join(facts.repo, rel); return statSync(p).isFile() && statSync(p).size < 512_000 ? noCommentLines(readFileSync(p, "utf8")) : ""; } catch { return ""; } };
  const isDir = (rel: string): boolean => { try { return statSync(join(facts.repo, rel)).isDirectory(); } catch { return false; } };
  let touched: string[] | null = null;
  return cmds.flatMap((raw) => {
    const cmd = noShellComments(raw);
    let at = ""; const named: string[] = [], dirs: string[] = [], words = cmd.split(/[\s;&|()]+/).map((w) => w.replace(/^["'`]+|["'`]+$/g, "").split("::")[0]!);
    for (const [i, w] of words.entries()) {
      if (words[i - 1] === "cd") { at = isAbsolute(w) ? relative(facts.repo, w) : join(at, w); continue; }
      const rel = w && !isAbsolute(w) ? join(at, w) : relative(facts.repo, w || ".");
      if (side(rel) && read(rel)) named.push(rel);
      else if (w && !w.startsWith("-") && !/^(?:npm|pnpm|yarn|bun|run|go|cargo|make|mvn|gradle|gradlew|rails|mix|dotnet|swift|deno)$/.test(words[i - 1] ?? "") && rel !== "." && !rel.startsWith("..") && isDir(rel)) dirs.push(rel);
    }
    const files = named.length ? named : (touched ??= [["diff", "--name-only", "-z", "--no-renames", facts.base, "--"], ["ls-files", "-o", "-z", "--exclude-standard"]].flatMap((a) => (gitOut(facts.repo, a) ?? "").split("\0")).filter(side));
    const texts = [[cmd, ...files.map(read)].join("\n")];
    if (named.length || !TEST_RUN.test(cmd)) return texts;
    const under = dirs.length ? dirs : at && at !== "." ? [at] : [];
    const holding = (gitOut(facts.repo, ["grep", "-l", "-z", "-w", "-F", "-e", name, "--", ...under]) ?? "").split("\0").filter((f) => side(f) && isTestFile(f)).slice(0, NAMED_TEST_CAP);
    return [...texts, ...holding.map((f) => `${cmd}\n${read(f)}`)];
  });
}
export const SPEC_EXAMPLE_CHECK = "For a literal example use a separate loki_cmd, import from the changed module, print only the call result and check that value. For example, node -e 'const {f}=require(\"./mod\");const got=f(2);console.log(got);if(got!==4)process.exit(1)' or python3 -c 'from mod import f; got=f(2); print(got); assert got==4'.";
/** A literal example in a frozen specification needs a direct comparison, not
 *  coincidence of tokens in a script or output. Consume the entire recorded
 *  inline program. Never evaluate task text, examples or a log as code. */
function bindsExample(x: Example, run: RanCommand, repo: string, changed: Set<string>): boolean {
  const [bin, flag, source] = run.argv;
  if (!source || source.length > 4096 || run.argv.length !== 3 || run.start?.type !== "file" ||
      !bin || !isAbsolute(run.start.found) || basename(run.start.found) !== bin || !/^[A-Za-z_]\w*$/.test(x.name)) return false;
  const node = bin === "node" && flag === "-e";
  if (!node && !((bin === "python3" || bin === "python") && flag === "-c")) return false;
  // A success exit alone can come from an early exit during import or the call.
  // Read only the observed value. Never add a copy of the output to a receipt.
  const result = RAN_RECORD.exec(run.line);
  if (!result?.[5] || result[2] !== "0") return false;
  const printed = Buffer.from(result[5], "base64").toString("utf8");
  const value = /^["']/.test(x.answer) ? x.answer.slice(1, -1) : x.answer;
  if (printed !== value && (/^["']/.test(x.answer) || printed !== String(Number(value)))) return false;
  // Quoted strings are single tokens. Unsupported escapes, comments,
  // arithmetic, branching, short circuits or trailing code give no credit.
  const tokens = source.match(/"[^"\\\r\n]*"|'[^'\\\r\n]*'|[A-Za-z_]\w*|-?\d+(?:\.\d+)?|!==|==|\S/g) ?? [];
  let i = 0;
  const take = (...words: string[]): boolean => {
    if (words.some((word, j) => tokens[i + j] !== word)) return false;
    i += words.length; return true;
  };
  const literal = (s: string): boolean => /^["']/.test(s)
    ? !s.includes("\\") && (take('"' + s.slice(1, -1) + '"') || take("'" + s.slice(1, -1) + "'"))
    : take(s);
  const call = (): boolean => take(x.name, "(") && x.args.every((a, j) => (!j || take(",")) && literal(a)) && take(")");
  const end = (): boolean => { take(";"); return i === tokens.length; };
  const product = (path: string): boolean => {
    const rel = relative(repo, resolve(run.cwd, path));
    return changed.has(rel) && !isTestSidePath(rel) && !isAbsolute(rel) && !rel.split("/").includes("..");
  };
  let assertion = false;
  if (node) {
    assertion = take("const", "assert", "=", "require", "(");
    if (assertion && !(literal('"node:assert/strict"') && take(")", ";"))) return false;
    if (!take("const", "{", x.name, "}", "=", "require", "(")) return false;
    const specifier = tokens[i++] ?? "";
    if (!/^(["'])\.\/[\w./-]+\1$/.test(specifier) || !take(")", ";")) return false;
    const path = specifier.slice(1, -1);
    if (!product(existsSync(resolve(run.cwd, path)) ? path : path + ".js") || !take("const")) return false;
  } else {
    if (!take("from")) return false;
    const parts: string[] = [];
    do { const p = tokens[i++]; if (!p || !/^[A-Za-z_]\w*$/.test(p)) return false; parts.push(p); } while (take("."));
    if (!product(parts.join("/") + ".py") || !take("import", x.name)) return false;
    take(";");
  }
  const got = tokens[i++] ?? "";
  if (!/^[A-Za-z_]\w*$/.test(got) || got === x.name || !take("=") || !call()) return false;
  if (!node) {
    take(";");
    if (!take("print", "(", got, ")")) return false;
    take(";");
    return take("assert", got, "==") && literal(x.answer) && end();
  }
  if (!take(";", "console", ".", "log", "(", got, ")", ";")) return false;
  if (assertion) return take("assert", ".") && (take("strictEqual") || take("equal")) &&
    take("(", got, ",") && literal(x.answer) && take(")") && end();
  return take("if", "(", got, "!==") && literal(x.answer) &&
    take(")", "process", ".", "exit", "(", "1", ")") && end();
}

/** The reason a line with an example is not met, or null: no example, or a counted passing check asks it. */
function exampleUnasked(line: string, cmds: readonly string[], facts?: { repo: string; base: string }): string | null {
  const x = exampleOf(line); if (!x || checkTexts(cmds, x.name.split(".").pop()!, facts).some((t) => asksExample(x, t))) return null;
  return `no passing check of this line asks for what it states. Write one that calls ${x.name} with ${x.args.join(", ") || "no arguments"} and compares with ${x.answer}.`;
}
/** The fixed rule: an acceptance line is met when Loki's own run has at least one passing check for its number and no failing one, and (when `base` is
 *  given and its comparison is available) at least one of those checks does not also pass on the base commit. No model is asked. A passing check that read nothing
 *  of the product or the tree (stepKind inert) is not counted. OUTBOUND-EVIDENCE-MASK (#682): the run text quoted in an evidence or reason goes through
 *  maskOutbound before the cut (the rows reach the receipt and the pull request); the counts and the stored lines stay raw. */
export function ruleStatus(asks: string[], r: ProofRerun | null, base?: ProofBase | null, read?: NamesRead, specification?: unknown): { line: string; status: "met" | "unmet"; evidence?: string; reason?: string; optional?: true; question?: string; check?: string; exit?: number | null; output?: string }[] {
  const empty = new Set(provesNothing(asks, r, base)), homeless = unplacedProducts(asks, read), first = homeless.length ? asks.findIndex((l) => !LOKI_LINE.test(l) && !optionalAsk(l)) : -1;
  const unrun = (i: number): string[] => [...new Set((r?.checks ?? []).filter((c) => c.item === String(i + 1)).flatMap((c) => checkCouldNotRun(c) ?? []))];
  // An independent check cannot stand for multiple owner criteria on the strength of its captions.
  const owners = new Map<string, string>();
  if (specification) for (const c of r?.checks ?? []) {
    if (!c.ok || !c.real || !c.invocation) continue;
    const previous = owners.get(c.invocation);
    owners.set(c.invocation, previous === undefined || previous === c.item ? c.item : "");
  }
  const old: ReturnType<typeof ruleStatus> = asks.map((line, i) => {
    const e = r?.lines[String(i + 1)], opt = optionalAsk(line) ? { optional: true as const } : {}, counted = e ? e.proved - (e.inert ?? 0) : 0;
    const ev = (): string => `Loki's own run: ${counted} passing check${counted === 1 ? "" : "s"}; first: ${maskOutbound(e!.first_counted ?? e!.first_proved ?? "")}`.slice(0, 300);
    if (e && e.not_run && e.failed === 0) return { line, status: "unmet" as const, reason: notRunReason(e.first_not_run ?? "").slice(0, 300), ...opt }; // HUNG-NOT-SLOW: a step that could not run is never a pass, and a line with one is never met
    if (e && e.proved > 0 && e.failed === 0 && counted === 0) return { line, status: "unmet" as const, reason: `its only passing check${e.proved === 1 ? "" : "s"} read nothing of the product or the tree when ${e.proved === 1 ? "it" : "they"} ran (for example: ${maskOutbound(e.first_inert ?? "")}); make the request with loki_http or run the real command inside loki_cmd, so Loki sees it`.slice(0, 300), ...opt };
    if (e && e.proved > 0 && e.failed === 0 && empty.has(i + 1)) return { line, status: "unmet" as const, reason: provesNothingReason(base!, i + 1), ...opt };
    if (specification && e && e.proved > 0 && e.failed === 0) {
      const distinct = r?.checks?.filter(c => c.item === String(i + 1) && c.ok && c.real && c.invocation && owners.get(c.invocation) === c.item);
      if (!distinct?.length) return { line, status: "unmet" as const, reason: "No distinct command was recorded for this criterion. Run a separate check of this behavior under its own line number." };
      if (exampleOf(line) && !distinct.some(c => c.example_spec === specification))
        return { line, status: "unmet" as const, reason: "No direct comparison of this exact call and result was confirmed. " + SPEC_EXAMPLE_CHECK };
    }
    const unasked = e && e.proved > 0 && e.failed === 0 ? exampleUnasked(line, e.cmds ?? [], r?.facts) : null;
    if (unasked) return { line, status: "unmet" as const, reason: maskOutbound(unasked).slice(0, 300), ...opt };
    if (e && e.proved > 0 && e.failed === 0 && r?.facts) { const f = outsideFacts(r.facts.repo, r.facts.base, line, asks, read, i === first ? homeless : []), hold = f ? outsideHold({ line, ...f, http: e.http ?? 0 }) : null; if (hold) return treeChanged(r.facts.repo, r.facts.base) === true ? { line, status: "met" as const, evidence: ev(), question: maskOutbound(hold).slice(0, 400), ...opt } : { line, status: "unmet" as const, reason: hold.slice(0, 400), ...opt }; } // OUTSIDE-QUESTION (#770): passing checks on a changed tree are met; the text rule asks the person instead
    if (e && e.proved > 0 && e.failed === 0) return { line, status: "met" as const, evidence: ev(), ...opt };
    return { line, status: "unmet" as const, reason: (!r ? "there is no proof script for Loki to run" : r.refused ? `Loki did not run the proof script: ${r.refused}` : r.exit === null ? "Loki's own run of the proof did not finish" : e && e.failed > 0 && unrun(i).length ? `Loki's own run could not start a check of this line: ${unrun(i).join(", ")} was not found on this machine` : e && e.failed > 0 ? `a check failed in Loki's own run: ${maskOutbound(e.first_failed ?? "")}` : !e && r.not_run_names?.length ? `Loki's own run could not start: ${r.not_run_names.join(", ")} is not installed or did not start on this machine` : "Loki's own run has no passing check for this line").slice(0, 300), ...opt, ...(r && !r.refused && r.exit !== null && e && e.failed > 0 ? ((ff) => { const xm = / \| exit (\d+) \| cmd: /.exec(ff); return { check: maskOutbound(ff.split(/ \| (?:exit \d|wanted |no result after )/)[0] ?? "").slice(0, 200), exit: xm ? Number(xm[1]) : null, output: RERUN_CACHE }; })(e.first_failed ?? "") : {}) }; // FAILED-CHECK FIELDS (#770): the failed step, its exit (a cmd step) and the run-dir file holding its output
  });
  return needNumbers(old, r);
}
/** A line that names a number also needs its measurement, whoever read the line. This pass only takes met away or adds the sentence; it never makes a line met. */
export function needNumbers<T extends { line: string; status: string; evidence?: string; reason?: string; optional?: true }>(rows: readonly T[], r: ProofRerun | null): T[] {
  const numbers = numberAsks(rows.map((row) => row.line));
  return rows.map((row, i): T => {
    const mine = numbers.filter((a) => a.n === i + 1);
    if (!mine.length || (row.status !== "met" && row.status !== "unmet")) return row;
    const gauges = mine.map((a) => r?.gauges?.find((g) => g.n === a.n && g.asked.sense === a.sense && g.asked.strict === a.strict && g.asked.value === a.value && g.asked.unit === a.unit) ?? unmeasured(a, "Loki has not measured this run"));
    const said = gauges.map(gaugeLine).join(" ");
    if (row.status === "unmet") return { ...row, reason: `${row.reason ?? ""} ${said}`.slice(0, 500) };
    if (gauges.every((g) => g.verdict === "met")) return { ...row, evidence: `${row.evidence ?? ""} | ${said}`.slice(0, 500) };
    return { line: row.line, status: "unmet", reason: gauges.filter((g) => g.verdict !== "met").map(gaugeLine).join(" ").slice(0, 500), ...(row.optional ? { optional: true } : {}) } as T;
  });
}
