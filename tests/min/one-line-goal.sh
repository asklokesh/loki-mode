#!/usr/bin/env bash
# R01 one-line goal: a bare `loki "<goal>"` (no flags) on the stub provider needs no flags and,
# headless, asks nothing. Asserts, on throwaway repos:
#   headless, no remote:   exit 0, VERIFIED, zero prompts, a local run branch holding the change, the
#                          checkout back on main, and the Next row naming that branch and the merge command printed.
#   headless, GitHub remote but no gh login: exit 0 (was a refusal that said "pass --no-pr"), VERIFIED,
#                          next command is `gh auth login && git push ... && gh pr create`.
#   dirty tracked tree:    refused, the message names the one safe option, nothing was stashed.
#   ask (pty):             RELEASE A: an open question with numbered choices; Enter takes the default, a typed number picks,
#                          Ctrl-C leaves the checkout untouched, and the live console never draws over the waiting question.
#   interactive (pty):     no question at all, no rating line after VERIFIED, and the run exits within 5 s of its
#                          Outcome line with nothing typed (a stdin read would hold it for 30 s).
#   provider inference:    claude missing but another supported CLI on PATH picks that CLI.
#
#   MW (Builder 2, plan 2026-12-09 sections 5, 8, 9): a worktree started from a user checkout on a feature branch with an unpushed commit, an
#                          uncommitted edit and an untracked file is based on origin's default branch, the user's side is unchanged, the worktree is
#                          under <record>/worktrees; two starters on one mirror serialize on mirror.lock; a two-issue batch gives each issue its own
#                          worktree named after its child's run id, its own lease and its own cap (LOKI_START_RUN_CAP_USD, read back by resolveCap,
#                          no shared ledger), one start and one end line each, leases released; the total is kept by reservation; a leased issue is not
#                          started and its holder is named; a dead holder's lease is taken over; and through bin/loki: `loki start owner/repo#N` from a
#                          folder that is not a checkout, while a live process holds the issue's lease, exits 2, names the holder, makes no worktree and
#                          runs no session; once the holder is gone, a start whose issue fetch fails before any event leaves no worktree, lease
#                          or run line.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/src/util/one_line_goal.ts publishPlan: return { noPr: false, reason: null } for the
#      gh_unauthenticated case (the run refuses again; the gh scenario must fail).
#   2. loki-ts/src/engine10/supervisor.ts: put back the maybeAsk call after a VERIFIED run (the rating line
#      appears and the run waits on stdin past the 5 s bound).
#   MW3. issues_run.ts freshStart: start a checkout base from its HEAD; the MW base leg fails (and ISOLATION a in engine10-e2e-stub.sh).
#   MW4. issues_run.ts recordSession end: drop the lease release; the MW batch leases-released leg and the dead-holder leg fail.
#   MW5. issues_run.ts runOne: drop LOKI_BUDGET_LIMIT and LOKI_BUDGET_LEDGER from the child overlay; the MW batch cap leg and the caps leg fail.
#   MW6. issues_run.ts addManaged: root outside <record>/worktrees; the MW base under-the-record leg, both batch legs and the leased-issue leg fail.
#   MW7. issues_watch.ts ensureMirror: run without withMirrorLock; the MW lock leg fails (the two fetch spans overlap).
#   MW8a. issues_run.ts runOne: drop the lease pre-check; the MW leased-issue leg fails (#51 starts beside its holder).
#   MW8b. supervisor.ts runInManaged: drop the lease pre-check; the MW CLI leg fails (a worktree is made; the child's own takeLease still refuses, rc 2).
#   MW11. supervisor.ts runInManaged: drop the managedIdentity refusal; the MW CLI identity leg fails (the run starts, fetches the issue).
#   MW12. issues_run.ts managedIdentity: skip the gh login; the MW identity gh leg fails. Write the identity with git config --global: the includeIf leg fails.
#   MW13. util/base_guard.ts sweepRunBranches: drop held.has(id); the MW sweep leg fails (the kept and the unfinished run branches are deleted).
#   R11. supervisor.ts main ANYWHERE: drop the inRecords test; the MW CLI records leg fails (the run takes the HOME repository: a worktree and a
#        local/ record appear there).
#   R8. repo_record.ts holderLive: read an unknown start time now (ps failing) as dead; the MW lease ps-failing leg fails. Write "" for an unread start: it fails too.
#   R9. repo_record.ts holderLive: apply expires_at first for this host too; the MW lease past-expiry leg fails (the suspended holder's lease is taken).
#   MW10. issues_run.ts finishManaged: key "never started" on the run directory instead of events.jsonl; the MW CLI never-started leg fails (kept).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: one-line goal (bare loki \"<goal>\" on the stub provider)"

FIX="$ROOT/tests/min/fixtures/e2e"
GOAL="add a multiply(a, b) function to calc.ts"
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 120)
NOCI=(-u CI -u GITHUB_ACTIONS -u GITLAB_CI -u JENKINS_URL -u BUILDKITE -u CIRCLECI -u TRAVIS -u TF_BUILD -u TEAMCITY_VERSION)

# mkrepo <name> [remote-url] -> REPO
mkrepo() {
    REPO="$T/$1"
    mkdir -p "$REPO"
    cp -R "$FIX/repo/." "$REPO/"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    [ -n "${2:-}" ] && git -C "$REPO" remote add origin "$2"
    return 0
}

# Common env for every run: stub claude, throwaway HOME (lib.sh), no gh login, no tokens, no flags.
run_headless() { # run_headless <repo> -> OUT, RC
    mkdir -p "$T/ghcfg"
    OUT="$(cd "$1" && env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN -u LOKI_ALLOW_AGENT_GITHUB_TOKEN \
        GH_CONFIG_DIR="$T/ghcfg" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" \
        E2E_STUB_MODE=done E2E_STUB_LOG="$T/stub.log" LOKI_E10_PLAN=1 LOKI_NO_COMPLETIONS=1 \
        LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$GOAL" </dev/null 2>&1)"
    RC=$?
}
QUESTION_RE='Enter skips|\[y/N\]|\[Y/n\]|\(y/n\)|Choose'

# 1. headless, fresh repo, no remote
mkrepo norem
run_headless "$REPO"
[ "$RC" -eq 0 ] && ok "no remote: bare goal exits 0 with zero flags" || { bad "no remote: exit $RC"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" && ok "no remote: Outcome VERIFIED" || bad "no remote: not VERIFIED"
# implement.ts emits acceptance.round after each acceptance check of a passing proof; the live console and the compaction card read it
ar="$(python3 -I -c 'import glob, json, sys; e = [json.loads(l)["data"] for f in glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl") for l in open(f) if "\"acceptance.round\"" in l]; print(" ".join(str(d.get(k)) for d in e[-1:] for k in ("round", "met", "unmet")) or "none")' "$REPO" 2>&1)"
case "$ar" in [1-9]*" "[1-9]*" 0") ok "no remote: the run recorded its acceptance check (acceptance.round round, met, unmet: $ar)" ;; *) bad "no remote: acceptance.round: $ar" ;; esac
grep -Eq "$QUESTION_RE" <<< "$OUT" && bad "headless asked a question" || ok "headless: zero questions"
br="$(git -C "$REPO" branch --list 'loki/*' | tr -d ' *')"
[ -n "$br" ] && ok "no remote: the result is on a local branch ($br)" || bad "no remote: no local loki/ branch"
has "no remote: the Next row names that branch and the one merge command" "$OUT" "Next:       Look at the change, then merge it: git merge $br"
git -C "$REPO" show "$br:calc.ts" 2>/dev/null | grep -q 'export function multiply' && ok "no remote: the change is on that branch" || bad "no remote: $br has no multiply() in calc.ts"
[ "$(git -C "$REPO" branch --show-current)" = main ] && ok "no remote: the checkout is back on main" || bad "no remote: the checkout is on '$(git -C "$REPO" branch --show-current)', not main"

# 2. headless, GitHub remote, no gh login
mkrepo ghno https://github.com/example/nothing.git
run_headless "$REPO"
[ "$RC" -eq 0 ] && ok "github remote, no gh login: exit 0 without --no-pr" || { bad "github remote, no gh login: exit $RC"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'; }
has "github remote, no gh login: next command publishes after gh auth login" "$OUT" "gh auth login && git push -u origin loki/"
grep -Eq "$QUESTION_RE" <<< "$OUT" && bad "gh scenario asked a question" || ok "gh scenario: zero questions"

# 3. dirty tracked tree: refuse, name the one safe option, stash nothing
mkrepo dirty
echo "// wip" >> "$REPO/calc.ts"
run_headless "$REPO"
[ "$RC" -ne 0 ] && ok "dirty tree: refused (exit $RC)" || bad "dirty tree: run proceeded over uncommitted edits"
has "dirty tree: message names the safe option" "$OUT" "git stash push -m wip yourself"
[ -z "$(git -C "$REPO" stash list)" ] && grep -q '// wip' "$REPO/calc.ts" && ok "dirty tree: nothing stashed, the user's edit is intact" || bad "dirty tree: loki touched the user's edit or stash"

# 4. interactive (pty): count questions and answer none; time from the Outcome line to exit
mkrepo tty
export REPO_TTY="$REPO" FIXDIR="$FIX" GOAL ROOT T
PTY_OUT="$(env "${NOCI[@]}" -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN python3 -I - <<'PY' 2>&1
import os, pty, sys, time, select, re
repo, fix, root, t, goal = (os.environ[k] for k in ("REPO_TTY", "FIXDIR", "ROOT", "T", "GOAL"))
env = dict(os.environ, GH_CONFIG_DIR=t + "/ghcfg", LOKI_E10_INVOKER="cli", LOKI_CLAUDE_CLI=fix + "/bin/claude",
           PATH=fix + "/bin:" + os.environ["PATH"], E2E_STUB_MODE="done", E2E_STUB_LOG=t + "/stub.log",
           LOKI_E10_PLAN="1", LOKI_NO_COMPLETIONS="1", LOKI_RECEIPT_SIGNING_KEY_FILE=t + "/k.pem")
os.chdir(repo)
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("bash", ["bash", root + "/bin/loki", goal], env)
buf, end, seen = b"", time.time() + 100, None
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 1)
    if r:
        try: chunk = os.read(fd, 4096)
        except OSError: break
        if not chunk: break
        buf += chunk
    if seen is None and b"Outcome:" in buf: seen = time.time()
_, status = os.waitpid(pid, 0)
tail = time.time() - seen if seen is not None else -1
sys.stdout.write(buf.decode("utf8", "replace"))
sys.stdout.write("\nPTY_RC=%d\nPTY_TAIL_S=%.1f\n" % (os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99, tail))
PY
)"
qn="$(printf '%s\n' "$PTY_OUT" | grep -Ec "$QUESTION_RE" || true)"
grep -q 'PTY_RC=0' <<< "$PTY_OUT" && ok "interactive: bare goal exits 0 with zero flags" || { bad "interactive: nonzero exit"; printf '%s\n' "$PTY_OUT" | tail -6 | sed 's/^/    | /'; }
grep -Eq 'Outcome:[[:space:]]+VERIFIED' <<< "$PTY_OUT" && ok "interactive: Outcome VERIFIED" || bad "interactive: not VERIFIED"
tail_s="$(sed -n 's/^PTY_TAIL_S=//p' <<< "$PTY_OUT")"
[ "${qn:-0}" -eq 0 ] && ! grep -q 'Rate this verified run' <<< "$PTY_OUT" && ok "interactive: a VERIFIED run on a TTY asks nothing and prints no rating line" || bad "interactive: $qn question(s) asked or a rating line printed"
python3 -I -c 'import sys; t = float(sys.argv[1]); sys.exit(0 if 0 <= t < 5 else 1)' "${tail_s:--1}" && ok "interactive: the run exits ${tail_s}s after its Outcome line with nothing typed (stdin is not read)" || bad "interactive: the run took ${tail_s:-?}s after its Outcome line (a stdin read?)"

# 4b. RELEASE A ASK ONCE on a real terminal (pty): the understand call (a wrapper stub answers it) leaves one question open. The question shows its
# numbered choices with the default marked; Enter takes the default, a typed number picks, Ctrl-C stops the run with the checkout untouched (on main,
# no change, no session run); and the live console panel is wiped while the question waits and never redrawn over it or the typed answer.
# Planted defects: supervisor.ts drops holdConsoles(true) (the redraw legs fail); replyChoice ignores a typed number (the '2' leg fails).
mkdir -p "$T/askbin"
{ printf '#!/usr/bin/env bash\nSTUB="%s"\n' "$FIX/bin/claude"; cat <<'ASKW'
prompt=""; args=("$@"); i=0
while [ $i -lt ${#args[@]} ]; do [ "${args[$i]}" = "-p" ] && prompt="${args[$((i+1))]:-}"; i=$((i+1)); done
[ -z "$prompt" ] && [ ! -t 0 ] && { prompt="$(cat)"; exec 0<<<"$prompt"; }
case "$prompt" in
  "Question (understand)"*)
    r='{\"size\":\"small\",\"title\":\"multiply\",\"acceptance\":[{\"line\":\"calc.ts exports multiply(a, b)\",\"source\":\"implied\",\"from\":\"the request\"}],\"assumptions\":[],\"contradictions\":[],\"questions\":[{\"question\":\"Should multiply round its result?\",\"choices\":[\"Return the exact product\",\"Round to an integer\"],\"default\":\"Return the exact product\",\"default_reason\":\"the request does not say\",\"blocks\":false}],\"not_here\":null}'
    echo "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"$r\",\"total_cost_usd\":0.001,\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}"; exit 0 ;;
esac
exec "$STUB" "$@"
ASKW
} > "$T/askbin/claude"; chmod +x "$T/askbin/claude"
ask_pty() { # ask_pty <name> <keys: enter|2|ctrlc> -> ASK_OUT, ASK_REPO
    mkrepo "ask-$1"; ASK_REPO="$REPO"
    ASK_OUT="$(env "${NOCI[@]}" -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN -u LOKI_E10_ASSUME -u LOKI_E10_INTAKE_ASK -u LOKI_CONSOLE REPO_TTY="$REPO" FIXDIR="$FIX" ASKBIN="$T/askbin" GOAL="$GOAL" ROOT="$ROOT" T="$T" KEYS="$2" python3 -I - <<'PY' 2>&1
import os, pty, sys, time, select, re, signal
repo, fix, askbin, root, t, goal, keys = (os.environ[k] for k in ("REPO_TTY", "FIXDIR", "ASKBIN", "ROOT", "T", "GOAL", "KEYS"))
env = dict(os.environ, GH_CONFIG_DIR=t + "/ghcfg", LOKI_E10_INVOKER="cli", LOKI_CLAUDE_CLI=askbin + "/claude", TERM="xterm-256color",
           PATH=fix + "/bin:" + os.environ["PATH"], E2E_STUB_MODE="done", E2E_STUB_LOG=t + "/ask-stub-" + keys + ".log", LOKI_JUDGE="on",
           LOKI_NO_COMPLETIONS="1", LOKI_RECEIPT_SIGNING_KEY_FILE=t + "/k.pem")
for k in ("REPO_TTY", "FIXDIR", "ASKBIN", "KEYS"): env.pop(k, None)
os.chdir(repo)
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("bash", ["bash", root + "/bin/loki", goal], env)
buf, end, asked_at, sent, quiet = b"", time.time() + 90, None, False, b""
prompt = b"Choose 1-2, Enter for 1: "
def pump(s):
    global buf
    r, _, _ = select.select([fd], [], [], s)
    if not r: return True
    try: chunk = os.read(fd, 4096)
    except OSError: return False
    if not chunk: return False
    buf += chunk; return True
while time.time() < end:
    if not pump(0.5): break
    if asked_at is None and prompt in buf:
        asked_at = len(buf); t0 = time.time()
        while time.time() - t0 < 3:
            if not pump(0.3): break
        quiet = buf[asked_at:]
        os.write(fd, {"enter": b"\r", "2": b"2\r", "ctrlc": b"\x03"}[keys]); sent = True
def reap(s):  # never block: a run still alive at the deadline (a question asked again and again) fails the leg instead of hanging it
    t1 = time.time()
    while time.time() - t1 < s:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done: return st
        pump(0.2)
    return None
status = reap(5)
if status is None:
    os.write(fd, b"\x03"); status = reap(20)
if status is None:
    try: os.killpg(pid, signal.SIGKILL)
    except OSError: pass
    status = reap(5)
text = buf.decode("utf8", "replace")
q = text.find("Should multiply round its result?")
redraw = re.search(r"\x1b\[\d*[AJ]|\x1b\[2K", quiet.decode("utf8", "replace"))
sys.stdout.write(text + "\nASK_ASKED=%d\nASK_CHOICES=%d\nASK_REDRAW_WHILE_ASKED=%d\nASK_RC=%d\n" % (asked_at is not None,
  int("1. Return the exact product  (default: the request does not say)" in text and "2. Round to an integer" in text),
  1 if redraw else 0, 97 if status is None else os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)))
PY
)"
}
und_answer() { python3 -I -c 'import glob, json, sys; f = sorted(glob.glob(sys.argv[1] + "/.loki/runs/*/understand.json")); a = (json.load(open(f[-1])).get("asked") or {}).get("answers") or [{}] if f else [{}]; print("%s %s" % (a[0].get("choice"), a[0].get("by")))' "$1"; }
for k in enter 2; do
    ask_pty "$k" "$k"; ans="$(und_answer "$ASK_REPO")"; want="0 person"; [ "$k" = 2 ] && want="1 person"
    grep -qx 'ASK_ASKED=1' <<< "$ASK_OUT" && grep -qx 'ASK_CHOICES=1' <<< "$ASK_OUT" && grep -qx 'ASK_RC=0' <<< "$ASK_OUT" && [ "$ans" = "$want" ] && grep -Eq 'Outcome:[[:space:]]+' <<< "$ASK_OUT" \
        && ok "ask on a terminal ($k): one question with numbered choices and the default marked; the answer is recorded as the person's choice ($ans) and the run finishes" \
        || { bad "ask on a terminal ($k): answer '$ans', want '$want'"; grep '^ASK_' <<< "$ASK_OUT" | sed 's/^/    | /'; printf '%s\n' "$ASK_OUT" | tail -5 | cut -c1-200 | sed 's/^/    | /'; }
    grep -qx 'ASK_REDRAW_WHILE_ASKED=0' <<< "$ASK_OUT" && ok "ask on a terminal ($k): the live console draws nothing over the waiting question for 3 s" || bad "ask on a terminal ($k): the console redrew over the question"
done
ask_pty ctrlc ctrlc
st="$(git -C "$ASK_REPO" status --porcelain --untracked-files=no)"
grep -qx 'ASK_ASKED=1' <<< "$ASK_OUT" && ! grep -qx 'ASK_RC=0' <<< "$ASK_OUT" && [ "$(git -C "$ASK_REPO" branch --show-current)" = main ] && [ -z "$st" ] && ! grep -q 'multiply' "$ASK_REPO/calc.ts" \
    && ! grep -q 'implement' "$T/ask-stub-ctrlc.log" 2>/dev/null \
    && ok "ask on a terminal (Ctrl-C): the run stops at the question with a nonzero exit; the checkout is on main, unchanged, and no build session ran" \
    || { bad "ask on a terminal (Ctrl-C): branch '$(git -C "$ASK_REPO" branch --show-current)', status '$st'"; grep '^ASK_' <<< "$ASK_OUT" | sed 's/^/    | /'; printf '%s\n' "$ASK_OUT" | tail -5 | cut -c1-200 | sed 's/^/    | /'; }

# 5. provider inference: claude absent, another supported CLI present
mkdir -p "$T/pbin"
printf '#!/bin/sh\necho opencode 0\n' > "$T/pbin/opencode"; chmod +x "$T/pbin/opencode"
inf="$(PBIN="$T/pbin" bun --no-env-file --config=/dev/null -e 'const m = await import(process.env.ROOT + "/loki-ts/src/util/one_line_goal.ts"); const a = m.inferProvider({ PATH: process.env.PBIN }, false); const b = m.inferProvider({ PATH: process.env.PBIN }, true); const c = m.inferProvider({ PATH: process.env.PBIN + ":" + process.env.FIXDIR + "/bin" }, false); console.log(a?.provider + " " + b + " " + c)' 2>&1)"
[ "$inf" = "opencode null null" ] && ok "provider inference: opencode when claude is missing; none when named or claude present" || bad "provider inference gave: $inf"

# 6. FR01 goalRef: pasted URLs, "#N" and "fix #N" become the ref the issue path takes; anything else stays text
gr="$(bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/util/one_line_goal.ts");
const RE = /^(?:[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+\/(?:-\/)?issues\/\d+)$/;
const isRef = (s: string) => RE.test(s) || /^(?:jira|linear):/.test(s);
const GH = "https://github.com/acme/calc.git", gh = "https://github.com/acme/calc/issues/7";
const rows: [string, string | null, string | null, NodeJS.ProcessEnv?][] = [
  [gh + "#issuecomment-1", GH, gh], [gh + "/", GH, gh], [gh + "?x=1", GH, gh], [gh, GH, null],
  ["https://gitlab.com/g/p/-/issues/3#note_1", null, "https://gitlab.com/g/p/-/issues/3"],
  ["https://acme.sentry.io/issues/4001/?project=1", null, "https://acme.sentry.io/issues/4001"],
  ["#7", GH, "acme/calc#7"], ["fix #7", GH, "acme/calc#7"], ["Fix issue 7.", GH, "acme/calc#7"],
  ["fix acme/other#3", GH, "acme/other#3"], ["fix jira:ENG-1", null, "jira:ENG-1"],
  ["#7", null, null], ["#7", "https://gitlab.com/g/p.git", null],
  ["fix #7 and add a test", GH, null], ["add 7 tests", GH, null], ["7", GH, null], ["fix #7\nand more", GH, null],
  ["#7", GH, null, { LOKI_GOAL_REF: "0" }],
];
const bad = rows.filter(([t, o, w, e]) => (m.goalRef(t, o, isRef, e ?? {})?.ref ?? null) !== w).map(([t]) => t);
console.log(bad.length ? "BAD " + JSON.stringify(bad) : "OK " + rows.length);' 2>&1)"
[ "$gr" = "OK 18" ] && ok "goalRef: 18 rows (URL suffixes, #N, verb prefix, text stays text, off switch)" || bad "goalRef table: $gr"

# 7. the live console of an interactive run (loki-ts/src/e10ext/console.ts) redraws ONE panel in place. The driver draws it into
# a terminal emulator (cursor-up, erase, newline, scrollback, reflow on resize) and after every step compares the whole terminal
# with the console's current frame: nothing of an older frame may be left. Each leg failed on the code before the fix:
#   other-output-during-a-run  a line printed by the process during a run (the console is built as `loki start` builds it)
#   console-calls-during-a-run console.log and console.warn, which under Bun do not pass through process.stdout.write
#   taller-than-the-window     more lines than the window has rows (the cursor cannot go up past the top row)
#   resize                     the window made narrower, wider and shorter between two frames
#   long-and-wide-lines        a line longer than the window, and two-cell characters
# grow-and-shrink and details-on-and-off (the list growing 7, 8, 9 then dropping to 3; the d key) hold the cases that already worked.
#   worker-stderr-above-the-panel  the engine worker (a child process) writes to stderr while the console is up: its stderr is a
#                              pipe then, and each line (the intent card, a warning, a crash trace with no final newline) is printed
#                              once above the panel, in order, and the worker is told stderr is a terminal (LOKI_E10_STDERR_TTY=1)
# In every other case the worker's stderr stays the process's own stderr, as before (worker-stderr-inherited): no console at all
# (--json, --verbose) even on a terminal, and a console whose stderr is not the terminal. That leg runs twice below, with stderr
# to a file (2>file) and to a pipe, and the bytes that arrived must be exactly the worker's, in order, crash trace included.
# (--quiet on a terminal has the console, so it is the first case; --quiet with stderr elsewhere is the second.)
LCD="$ROOT/tests/min/fixtures/live-console.js"; LCC="$ROOT/loki-ts/src/e10ext/console.ts"
lc="$(bun --no-env-file --config=/dev/null "$LCD" "$LCC" 2>"$T/lc-all.err")"
for leg in grow-and-shrink details-on-and-off long-and-wide-lines taller-than-the-window resize other-output-during-a-run console-calls-during-a-run worker-stderr-above-the-panel; do
    grep -qx "PASS $leg" <<< "$lc" && ok "live console, $leg: the terminal holds exactly one panel after every redraw" || bad "live console, $leg: $(grep -A12 "^FAIL $leg" <<< "$lc" | cut -c1-240)"
done
# The o key (this run's page in the dashboard) and the Dashboard: line of the final summary. The dashboard, the page choice and the
# browser are stand-ins passed through the console's options: no server is started, no browser is opened, port 47821 is never touched.
#   keys-line                          `o dashboard` is always on the keys line; a narrow window drops the link, then whole words
#   o-opens-this-run                   the browser gets this run's URL once (argv), the panel says so, the run goes on
#   o-run-not-known-yet                the repository's page or the home page instead of a broken link, and the panel says which
#   o-without-a-browser-shows-the-link LOKI_NO_BROWSER=1 or no terminal: nothing is spawned, the whole link is on the panel
#   o-cannot-start-says-so-in-one-line one line ending in the command to run; the run goes on
#   summary-dashboard-line             Dashboard: <url> on its own line in the final summary (never on Spend or Time; #765), absent when no dashboard runs
for leg in keys-line o-opens-this-run o-run-not-known-yet o-without-a-browser-shows-the-link o-cannot-start-says-so-in-one-line summary-dashboard-line; do
    grep -qx "PASS $leg" <<< "$lc" && ok "dashboard key, $leg" || bad "dashboard key, $leg: $(grep -A12 "^FAIL $leg" <<< "$lc" | cut -c1-300)"
done
printf 'no console: tty=[]\nno console: second line\nstderr is not the terminal: tty=[]\nTraceback: boom, no newline' > "$T/lc-want.err"
lcf="$(bun --no-env-file --config=/dev/null "$LCD" "$LCC" worker-stderr-inherited 2>"$T/lc-file.err")"
[ "$lcf" = "PASS worker-stderr-inherited" ] && cmp -s "$T/lc-file.err" "$T/lc-want.err" && ok "worker stderr, no console (--json, --verbose) or stderr to a file: the worker's bytes arrive untouched, in order, crash trace included" || bad "worker stderr to a file: $lcf; got: $(head -c 400 "$T/lc-file.err")"
bun --no-env-file --config=/dev/null "$LCD" "$LCC" worker-stderr-inherited 2>&1 >"$T/lc-pipe.out" | /bin/cat > "$T/lc-pipe.err"
[ "$(/bin/cat "$T/lc-pipe.out")" = "PASS worker-stderr-inherited" ] && cmp -s "$T/lc-pipe.err" "$T/lc-want.err" && ok "worker stderr to a pipe (not a terminal): the worker's bytes arrive untouched, in order, crash trace included" || bad "worker stderr to a pipe: $(/bin/cat "$T/lc-pipe.out"); got: $(head -c 400 "$T/lc-pipe.err")"

# ---- RW-02 ONE ROAD: which road a goal takes (engine10/supervisor.ts workRoad, runRoad), the one gate the stages read (types.ts issueRunBrief) and the time
# cap rule (util/run_cap.ts issueCapRule, resizeCap). No model, no run.
#   road: (RELEASE B2) every text task takes the work road, prose and a goal under the small bar included (its lines are its own list, else the promise list);
#         (RELEASE A) a spec that sizes large by structure too; every provider takes the road; --spec, --seal-existing, a group unit and LOKI_E10_PROVE_BY_RUNNING=0 keep theirs;
#         LOKI_E10_ONE_ROAD=0 turns the road off; an issue ref and an issue supplied as a file are "issue".
#   gate: a text source is on the proof and acceptance road only with the run's flag, on any provider, and not under the prove-by-running opt-out; an issue
#         source is as before.
#   words: the three lines written for an issue run (the finish line, take the time, deliver each) say "task" to a text task on the road; an issue run is
#         sent them as they were; nothing else in the rules differs between the two. Plant: types.ts taskWording: return its input (cells 1 and 2 read true).
#   cap:  a text task on the road gets the issue floor (2400 s) exactly as a run directory with issue.json does; a plain text task keeps the sized cap (900 s);
#         a fixed cap wins. RELEASE A cap2: with no plan session the understand call's 40 files size the cap (900 + 20 x 37 = 1640 s plain; x1.5 = 2460 s for a
#         large text goal on the road and for an issue), never below the plan scope alone (a 3-file plan scope sharing one file with the 40 gives 42 files, 1680 s), and a fixed cap still wins.
# Plants: supervisor.ts workRoad: put the small bar back (road row 2 reads false); put `deliverables(task, []).large` back (row 3 reads false); put the list test back (row 11, prose, reads false);
#         run_cap.ts resizeCap: drop understandFiles (cap2 reads 900,2400,2400,500,900).
#         types.ts issueRunBrief drop `workRoadOn(env)` -> `true` (gate cell 1 reads true); run_cap.ts issueCapRule drop `workRoadOn(env)` (cap cell 2 reads 900).
rw="$(cd "$ROOT/loki-ts" && RWT="$T" bun --no-env-file --config=/dev/null -e '
const sv = await import("./src/engine10/supervisor.ts"), ty = await import("./src/engine10/types.ts"), rc = await import("./src/util/run_cap.ts"), fs = await import("node:fs");
const T = process.env.RWT, o = { spec: false, sealPatch: false, provider: "claude" };
const prose = "Fix the startup wait: " + "the server waits two seconds for a slow dependency and then gives up, although a longer timeout is configured. ".repeat(6);
const work = prose + "\n\n## Acceptance criteria\n\n- the wait honours the configured timeout\n- with none configured it stays at two seconds\n";
const spec = "# Product\n\n" + "It is a calculator people use from the command line. ".repeat(12) + "\n\n## Requirements\n\n- add\n- subtract\n- multiply\n- divide\n\n## Acceptance criteria\n\n- [ ] add works\n- [ ] subtract works\n- [ ] multiply works\n- [ ] divide works\n";
fs.writeFileSync(T + "/rw-issue.json", JSON.stringify({ title: "t", body: "b" })); fs.mkdirSync(T + "/rw-run-plain", { recursive: true }); fs.mkdirSync(T + "/rw-run-issue", { recursive: true }); fs.writeFileSync(T + "/rw-run-issue/issue.json", "{}");
const road = [
  sv.workRoad(work, o, {}), sv.workRoad("add a multiply(a, b) function to calc.ts", o, {}), sv.workRoad(spec, o, {}), sv.workRoad(work, { ...o, spec: true }, {}), sv.workRoad(work, { ...o, sealPatch: true }, {}),
  sv.workRoad(work, o, { LOKI_UNIT_ID: "u1" }), sv.workRoad(work, o, { LOKI_E10_ONE_ROAD: "0" }), sv.workRoad(work, { ...o, provider: "opencode" }, {}), sv.workRoad(work, o, { LOKI_E10_PROVE_BY_RUNNING: "0" }), sv.workRoad(prose, o, {}), sv.workRoad(prose, o, { LOKI_E10_ONE_ROAD: "all" }), sv.workRoad("fix the typo", o, { LOKI_E10_ONE_ROAD: "all" }),
  sv.runRoad(work, { isIssue: false, ...o }, {}), sv.runRoad("acme/x#1", { isIssue: true, ...o }, {}), sv.runRoad(work, { isIssue: false, ...o }, { LOKI_E10_ISSUE_JSON: T + "/rw-issue.json" }),
  sv.runRoad(work, { isIssue: false, ...o }, { LOKI_E10_ISSUE_JSON: T + "/missing.json" }), sv.runRoad(work, { isIssue: false, ...o, spec: true }, {}), sv.runRoad("fix the typo", { isIssue: false, ...o }, {}),
];
const on = { LOKI_E10_WORK_ROAD: "1" };
const gate = [ty.issueRunBrief("claude", "text", {}), ty.issueRunBrief("claude", "text", on), ty.issueRunBrief("opencode", "text", on), ty.issueRunBrief("claude", "text", { ...on, LOKI_E10_PROVE_BY_RUNNING: "0" }), ty.issueRunBrief("claude", "issue", {}), ty.issueRunBrief("claude", undefined, on)];
const cap = [rc.resizeCap(T + "/rw-run-plain", null, true, undefined, {}), rc.resizeCap(T + "/rw-run-plain", null, true, undefined, on), rc.resizeCap(T + "/rw-run-issue", null, true, undefined, {}),
  rc.resizeCap(T + "/rw-run-plain", null, true, undefined, { LOKI_E10_ISSUE_JSON: T + "/rw-issue.json" }), rc.resizeCap(T + "/rw-run-plain", null, true, 500, on), rc.resizeCap(T + "/rw-run-plain", null, false, undefined, on)];
const und = JSON.stringify({ v: 1, task_sha256: "x", outcome: "answered", tries: 1, answer: null, files: Array.from({ length: 40 }, (_, i) => `src/m${i}.ts`) });
for (const d of ["rw-und-text", "rw-und-issue", "rw-und-scope"]) { fs.mkdirSync(T + "/" + d, { recursive: true }); fs.writeFileSync(T + "/" + d + "/understand.json", und); }
fs.writeFileSync(T + "/rw-und-issue/issue.json", "{}"); fs.writeFileSync(T + "/rw-und-scope/plan-scope.json", JSON.stringify({ files: ["src/m0.ts", "lib/other.ts", "lib/third.ts"] }));
const cap2 = [rc.resizeCap(T + "/rw-und-text", null, true, undefined, {}), rc.resizeCap(T + "/rw-und-text", null, true, undefined, on), rc.resizeCap(T + "/rw-und-issue", null, true, undefined, {}), rc.resizeCap(T + "/rw-und-issue", null, true, 500, {}), rc.resizeCap(T + "/rw-und-scope", null, true, undefined, {})];
const cx = await import("./src/e10ext/context.ts"), blk = (src) => cx.proveByRunningBlock("claude", src, on), tail = (b) => b.split("\n\n").slice(-2).join(" ");
const words = [/\bissue\b/.test(ty.TEXT_FINISH_LINE), /\bissue\b/.test(tail(blk("text"))), /\btask\b/.test(tail(blk("text"))), cx.fixedRules({}, "text").endsWith(ty.TEXT_FINISH_LINE), cx.fixedRules({}, true).endsWith(ty.ISSUE_FINISH_LINE),
  blk("issue").includes("This is an issue to deliver in full") && blk("issue").includes("This issue lists several things"), cx.fixedRules({}, "text").slice(0, -ty.TEXT_FINISH_LINE.length) === cx.fixedRules({}, true).slice(0, -ty.ISSUE_FINISH_LINE.length)];
console.log([road.join(","), gate.join(","), cap.join(","), words.join(","), cap2.join(",")].join(" | "));' 2>&1 | tail -1)"
[ "$rw" = "true,true,true,false,false,false,false,true,false,true,true,true,work,issue,issue,work,spec,work | false,true,true,false,true,false | 900,2400,2400,2400,500,2400 | false,false,true,true,true,true,true | 1640,2460,2460,500,1680" ] \
    && ok "RW-02 road, gate and cap (Release B2, Release A): every text task takes the work road and the issue time cap rule, prose, a short goal and a large spec included; every provider takes the road; --spec, --seal-existing, a group unit, the prove-by-running opt-out and the road opt-out keep theirs; with no plan session the understand call's files size the cap, never below the plan scope, and a fixed cap wins ($rw)" || bad "RW-02 road, gate and cap gave: $rw"
# ---- end RW-02 ----

# --- ANYWHERE: a GitHub issue ref started outside a checkout of that repository runs in Loki's own clone ---------------------------------
# Planted defects: startPlace returns "here" for null remotes (9th field), ignores every remote but the first (14th), or treats a checkout with no
# GitHub remote as foreign (10th, 11th); startSlug accepts two repositories (5th field non-empty).
AW="$(cd "$ROOT/loki-ts" && bun -e '
import { startSlug, startPlace } from "./src/util/one_line_goal.ts";
const G = "https://github.com/acme/calc.git";
console.log([
  startSlug("acme/calc#7", null), startSlug("https://github.com/acme/calc/issues/7", null), startSlug("acme/calc#7 acme/calc#9", null), startSlug("acme/calc", "loki"),
  startSlug("acme/calc#7 other/x#1", null), startSlug("fix the login bug", null), startSlug("https://gitlab.com/a/b/-/issues/3", null), startSlug("jira:ABC-1", null),
  startPlace("acme/calc", null), startPlace("acme/calc", []), startPlace("acme/calc", ["/tmp/o.git"]), startPlace("acme/calc", [G]), startPlace("Acme/Calc", ["git@github.com:acme/calc.git"]),
  startPlace("acme/calc", ["https://github.com/me/calc.git", G]), startPlace("acme/calc", ["https://github.com/other/thing.git"]),
].join(","));' 2>&1)"
[ "$AW" = "acme/calc,acme/calc,acme/calc,acme/calc,,,,,clone,here,here,here,here,here,clone" ] \
    && ok "anywhere: one repository is read from an issue ref, an issue URL, several refs or owner/repo --label; a folder that is not a checkout, or a checkout whose GitHub remotes are all another repository, runs in Loki's clone; a matching remote, a fork that also has the upstream remote, and a checkout with no GitHub remote stay where they are" \
    || bad "anywhere gave: $AW"
SUP="$ROOT/loki-ts/src/engine10/supervisor.ts"
grep -qF 'startPlace(slug, remotes) === "clone"' "$SUP" && grep -qF '[...SAFE_BUN_FLAGS, process.argv[1]!, "engine10", ...args]' "$ROOT/loki-ts/src/commands/issues_run.ts" && grep -qF '[...SAFE_BUN_FLAGS, process.argv[1]!, ...passArgv(a)]' "$ROOT/loki-ts/src/commands/issues_watch.ts" \
    && ok "anywhere wiring: the start path asks startPlace, and both respawns into a checkout carry the Bun safety flags" \
    || bad "anywhere wiring is missing in supervisor.ts, issues_run.ts or issues_watch.ts"

# --once over a checkout that cannot be prepared (not made by the watch, so no gh and no git is called) says so and exits 1, not 0.
WO="$T/watch-once"; mkdir -p "$WO/d/acme__calc/.git" "$WO/home"
WOOUT="$(cd "$ROOT/loki-ts" && HOME="$WO/home" WOD="$WO/d" bun --no-env-file --config=/dev/null -e 'const { runIssuesWatch } = await import("./src/commands/issues_watch.ts");
console.log("rc=" + await runIssuesWatch(["acme/calc", "--once", "--no-follow-up", "--dir", process.env.WOD]));' 2>&1)"
grep -q '^rc=1$' <<< "$WOOUT" && grep -q 'pass 1 skipped: .*was not created by loki issues watch' <<< "$WOOUT" \
    && ok "issues watch --once: a pass that was skipped exits 1" || bad "issues watch --once with an unusable checkout gave: $WOOUT"

# --- FOLLOW-UP: the watch loop answers open Loki pull requests, steps aside for PR Steward, and looks again only when something changed ------------
# Planted defects: followUpTargets keeps a fork's pull request (3rd field 2); drops the STEWARD_LABEL test (4th field empty); leaves the check states
# out of the print (6th field true); parseWatchArgs ignores --no-follow-up (2nd field true); addressArgv drops --post (7th field differs); the loop records the
# print only on exit 0 or keeps every failed clone (8th field false).
FU="$(cd "$ROOT/loki-ts" && bun -e '
import { parseWatchArgs, followUpTargets, addressArgv, STEWARD_LABEL, ADDRESS_AGAIN } from "./src/commands/issues_watch.ts";
const fs = await import("node:fs"), ws = fs.readFileSync("./src/commands/issues_watch.ts", "utf8");
const O = "a".repeat(40), row = (n, o = {}) => ({ number: n, headRefName: "loki/e10-abc", headRefOid: O, labels: [], isCrossRepository: false, updatedAt: "t1", mergeable: "MERGEABLE", statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }], ...o });
const list = (rows) => followUpTargets({ slug: "acme/calc" }, () => ({ code: 0, out: JSON.stringify(rows) }));
const t = list([row(1), row(2, { isCrossRepository: true }), row(3, { headRefName: "feature/x" }), row(4, { labels: [{ name: STEWARD_LABEL }] }), row(5, { headRefOid: "short" })]);
const p1 = list([row(1)]).work[0].print, p2 = list([row(1, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] })]).work[0].print, p3 = list([row(1, { mergeable: "CONFLICTING" })]).work[0].print;
const on = parseWatchArgs(["acme/calc"]), off = parseWatchArgs(["acme/calc", "--no-follow-up"]);
console.log([on.followUp, off.followUp, t.work.map((w) => w.number).join("+"), t.aside.map((x) => x.number).join("+"), String(followUpTargets({ slug: "acme/calc" }, () => ({ code: 1, out: "" }))), p1 === p2 || p1 === p3, addressArgv({ slug: "acme/calc" }, 7, "/w/s.json").join(" "),
  ADDRESS_AGAIN === 75 && ws.includes("if (n === 0 || n >= maxAttempts()) { lastPrint.set(p.number, p.print); tries.delete(p.number); }") && ws.includes("if (await endLeftClones(root, p.number))")].join(","));' 2>&1)"
[ "$FU" = "true,false,1,4,null,false,address acme/calc#7 --post --seen /w/s.json,true" ] \
    && ok "follow-up: on by default and off with --no-follow-up; only a same-repository pull request on a loki/<run> head is answered; one carrying PR Steward's label is set aside; a changed check or mergeable state changes the print; the command is loki address --post with the seen file; a failing answer is tried a bounded number of times and never leaves more than one clone" \
    || bad "follow-up gave: $FU"

# STACK-BASE: a stacked pull request goes into the parent's target once the parent has merged. A stand-in gh holds the pull requests and records every edit. Rows: the
# parent merged; it is still open; it was closed; a parent that went into a parent that merged too, and into one still open; the base is no loki/* branch (GitHub did it);
# GitHub did it between the list and the look; a person changed the base before; a person force-pushed; the body without Loki's mark; the body that names another base;
# the only merged parent is a fork's; gh cannot read the history. Fields: the edits of each row, then every other gh command that writes or pushes (none).
# Plants: drop the events test (rows 8 and 9 edit); drop the isCrossRepository test (row 12 edits); return into[0] at the first step (rows 4 and 5 edit to loki/a).
SB="$(cd "$ROOT/loki-ts" && bun -e '
import { followUpTargets, retargetStacked } from "./src/commands/issues_watch.ts";
const O = "a".repeat(40), pr = (state, base, o = {}) => ({ state, headRefName: "", baseRefName: base, isCrossRepository: false, ...o });
const LINE = "<!-- loki-result e10-kid -->\n\nStacked on `loki/e10-b`: review and merge that pull request first.\n", other = [];
const go = (o) => {
  const edits = [], base = o.base ?? "loki/e10-b", heads = { "loki/e10-b": [pr("MERGED", "main")], ...o.heads };
  const gh = (_c, argv) => {
    const a = argv.join(" "), json = (x) => ({ code: 0, out: JSON.stringify(x) });
    if (a.startsWith("pr list") && a.includes("--head")) { const h = argv[argv.indexOf("--head") + 1]; return json((heads[h] ?? []).map((x) => ({ ...x, headRefName: h }))); }
    if (a.startsWith("pr list")) return json([{ number: 7, headRefName: "loki/e10-kid", baseRefName: base, headRefOid: O, labels: [], isCrossRepository: false }]);
    if (a.startsWith("api") && !/-X|--method|-f |-F /.test(a)) return o.noHistory ? { code: 1, out: "" } : { code: 0, out: ["committed", "labeled", ...(o.events ?? [])].join("\n") };
    if (a.startsWith("pr view")) return json({ state: "OPEN", baseRefName: o.now ?? base, body: o.body ?? LINE });
    if (a.startsWith("pr edit")) { edits.push(argv.slice(2).join(" ")); return { code: 0, out: "" }; }
    other.push(a); return { code: 1, out: "" };
  };
  retargetStacked("acme/calc", followUpTargets({ slug: "acme/calc" }, gh).work, () => {}, gh);
  return edits.join("+") || "-";
};
const A = "loki/e10-a", up = [pr("MERGED", A)];
console.log([go({}), go({ heads: { "loki/e10-b": [pr("OPEN", "main")] } }), go({ heads: { "loki/e10-b": [pr("CLOSED", "main")] } }), go({ heads: { "loki/e10-b": up, [A]: [pr("MERGED", "dev")] } }), go({ heads: { "loki/e10-b": up, [A]: [pr("OPEN", "dev")] } }),
  go({ base: "main" }), go({ now: "main" }), go({ events: ["base_ref_changed"] }), go({ events: ["head_ref_force_pushed"] }), go({ body: LINE.split("\n").slice(1).join("\n") }), go({ body: LINE.replace("e10-b`", "e10-x`") }),
  go({ heads: { "loki/e10-b": [pr("MERGED", "main", { isCrossRepository: true })] } }), go({ noHistory: true }), `other:${other.length}`].join(","));' 2>&1)"
[ "$SB" = "7 --repo acme/calc --base main,-,-,7 --repo acme/calc --base dev,-,-,-,-,-,-,-,-,-,other:0" ] && grep -qF 'retargetStacked(a.slug, t.work, say);' "$ROOT/loki-ts/src/commands/issues_watch.ts" \
    && ok "stacked base: the watch sends a pull request Loki stacked into the target of its merged parent, once, and leaves one whose parent has not merged, whose base GitHub or a person changed, that a person force-pushed or that is not Loki's own" \
    || bad "stacked base gave: $SB"

# GREEN LABEL after a push (issues_watch.ts dropStaleGreen): the label speaks for the commit the receipt sealed. Rows: the head moved past the receipt; the head has
# a successful loki/receipt status; the comment names the head; no receipt comment; the head is this run's Wall commit on the sealed one. Only the first edits.
SG="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
import { followUpTargets, dropStaleGreen } from "./src/commands/issues_watch.ts";
const O = "a".repeat(40), P = "b".repeat(40), GREEN = "loki: checks passed, please review";
const comment = (head) => JSON.stringify(["<!-- loki-receipt -->", "<!-- loki-receipt-run: e10-kid -->", "<!-- loki-passport:dsse -->", "```json", JSON.stringify({ payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify({ predicate: { run_id: "e10-kid", head_sha: head, verdict: "VERIFIED" } })).toString("base64"), signatures: [{ keyid: "k", sig: "s" }] }), "```"].join("\n"));
const go = (status, comments, commit = { commit: { message: "more" }, parents: [{ sha: P }] }) => {
  const edits = [];
  const gh = (_c, argv) => {
    const a = argv.join(" ");
    if (a.startsWith("pr list")) return { code: 0, out: JSON.stringify([{ number: 7, headRefName: "loki/e10-kid", baseRefName: "main", headRefOid: O, labels: [{ name: GREEN }, { name: "mine" }], isCrossRepository: false, statusCheckRollup: status }]) };
    if (a.includes("/comments")) return { code: 0, out: comments.join("\n") };
    if (a.includes("/commits/")) return { code: 0, out: JSON.stringify(commit) };
    if (a.startsWith("pr edit")) edits.push(argv.slice(2).join(" "));
    return { code: 0, out: "" };
  };
  for (const p of followUpTargets({ slug: "acme/calc" }, gh).work) dropStaleGreen("acme/calc", p, () => {}, gh);
  return edits.join("+") || "-";
};
console.log([go([], [comment(P)]), go([{ context: "loki/receipt", state: "SUCCESS" }], [comment(P)]), go([], [comment(O)]), go([], []), go([], [comment(P)], { commit: { message: "t\n\nLoki-Wall-Publish: e10-kid" }, parents: [{ sha: P }] })].join(","));' 2>&1)"
[ "$SG" = '7 --repo acme/calc --remove-label "loki: checks passed, please review",-,-,-,-' ] && grep -qF 'if (post) dropStaleGreen(a.slug, p, say);' "$ROOT/loki-ts/src/commands/issues_watch.ts" \
    && ok "green label: a head the receipt is not for loses Loki's green label and no other; a head with its own receipt, or none to compare with, keeps it" \
    || bad "stale green label gave: $SG"

# --- ONE-PR WATCH: `loki address owner/repo#N --watch` follows one pull request from fresh clones until it is merged or closed ------------------
# Behaviour, through runPrWatch with the pull request read, the pass, the wait and the clock injected. Fields: 1 parse (--watch alone does not post,
# --post does, --interval 5 is refused, a pull URL parses); 2 prWatchView (merged and closed end, a Loki head is work, a feature head is refused, PR
# Steward's label steps aside, a gh failure is unreadable); 3 work then merged: one pass, no post, exit 0; 4 --post reaches the pass; 5 unreadable on
# the first read exits 1 with no pass; 6 a feature head exits 2; 7 steward then closed runs no pass; 8 --once with a failed address exits 1, with a
# good one 0; 9 the same print twice runs one pass; 10 the 7-day cap ends a loop that never sees merged; 11 a second live watch on the PR is refused
# and the watch root is not the service's; 12 the hand-off names the watch for a github.com pull request only; 13 the dispatcher routes --watch
# before the checkout tests and the registry lists --watch.
# 14 a watch that ends on a merged or closed pull request notes how it ended once, for the work record; one that never ends notes nothing at its end.
# Planted defects (each turns its field red): prWatchView no longer ends on MERGED/CLOSED (3, 7, 10); parsePrWatchArgs posts by default (1, 3);
# the first unreadable read retries instead of exiting (5); --interval accepts 5 (1); the steward test dropped (7); --once ignores a failed pass (8);
# the lock never refuses (11); decisionCommands names a gitlab URL (12); the ended branch no longer notes (14).
PW="$(cd "$ROOT/loki-ts" && PW_DIR="$T/pw" bun -e '
import { parsePrWatchArgs, prWatchView, runPrWatch, lockPrWatch, prWatchRoot, addressArgv, STEWARD_LABEL } from "./src/commands/issues_watch.ts";
import { decisionCommands } from "./src/util/run_summary.ts";
const fs = await import("node:fs"), dir = process.env.PW_DIR, O = "a".repeat(40);
const row = (o = {}) => ({ number: 7, state: "OPEN", headRefName: "loki/e10-abc", headRefOid: O, labels: [], isCrossRepository: false, updatedAt: "t1", mergeable: "MERGEABLE", statusCheckRollup: [], ...o });
const pv = (r, code = 0) => prWatchView({ slug: "acme/calc", number: 7 }, () => ({ code, out: JSON.stringify(r) })).kind;
const w = (print) => ({ kind: "work", pr: { number: 7, head: "loki/e10-abc", oid: O, print } });
async function drive(args, views, passCodes = [0], step = 0) {
  // view: the 100-read cap only stops a broken loop from hanging the suite
  let i = 0, t = 0, passes = 0; const posts = [], errs = [], notes = [];
  const code = await runPrWatch(["acme/calc#7", "--watch", "--dir", dir, ...args], { view: () => i >= 100 ? { kind: "ended", state: "merged" } : views[Math.min(i++, views.length - 1)], pass: async (a, work, st, post) => { posts.push(post); st.lastPrint.set(7, work[0].print); return passCodes[passes++] ?? 0; },
    sleep: async () => {}, now: () => (t += step), say: () => {}, err: (s) => errs.push(s), note: async (slug, n) => { notes.push(`${slug}#${n}`); } });
  return { code, passes, posts, views: i, errs, notes };
}
const p1 = parsePrWatchArgs(["acme/calc#7", "--watch"]), p2 = parsePrWatchArgs(["acme/calc#7", "--watch", "--post"]), p3 = parsePrWatchArgs(["acme/calc#7", "--interval", "5"]), p4 = parsePrWatchArgs(["https://github.com/acme/calc/pull/9"]);
const f1 = [p1.post, p2.post, typeof p3, p4.number, p1.intervalS].join("|");
const f2 = [pv(row({ state: "MERGED" })), pv(row({ state: "CLOSED" })), pv(row()), pv(row({ headRefName: "feature/x" })), pv(row({ labels: [{ name: STEWARD_LABEL }] })), pv({}, 1)].join("|");
const r3 = await drive([], [w("p1"), { kind: "ended", state: "merged" }]), f3 = [r3.code, r3.passes, r3.posts.join("+")].join("|");
const r4 = await drive(["--post"], [w("p1"), { kind: "ended", state: "merged" }]), f4 = r4.posts.join("+");
const r5 = await drive([], [{ kind: "unreadable", why: "HTTP 404" }, w("p1")]), f5 = [r5.code, r5.passes, /could not read acme\/calc#7/.test(r5.errs.join(""))].join("|");
const r6 = await drive([], [pv(row({ headRefName: "feature/x" })) === "refused" ? { kind: "refused", why: "not a pull request Loki opened" } : w("p1")]), f6 = [r6.code, r6.passes].join("|");
const r7v = (k) => k === "aside" ? { kind: "aside", label: STEWARD_LABEL } : k === "ended" ? { kind: "ended", state: "closed" } : w("p1");
const r7 = await drive([], [r7v(pv(row({ labels: [{ name: STEWARD_LABEL }] }))), r7v(pv(row({ state: "CLOSED" })))]), f7 = [r7.code, r7.passes].join("|");
const r8a = await drive(["--once"], [w("p1")], [1]), r8b = await drive(["--once"], [w("p1")], [0]), f8 = [r8a.code, r8b.code, r8a.passes, r8a.views].join("|");
const r9 = await drive([], [w("p1"), w("p1"), w("p2"), { kind: "ended", state: "merged" }]), f9 = [r9.code, r9.passes].join("|");
const r10v = (k) => k === "ended" ? { kind: "ended", state: "merged" } : w(String(Math.random()));
const r10 = await drive([], Array.from({ length: 50 }, () => r10v(pv(row({ state: "OPEN" })))), [], 2 * 86_400_000), f10 = [r10.code, r10.passes <= 4, r10.passes >= 2].join("|");
const root = prWatchRoot({ slug: "acme/calc", dir }); fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(`${root}/pr-7.watch.pid`, `${process.ppid}\n`);
const held = lockPrWatch(root, 7), r11 = await drive([], [w("p1")]); fs.rmSync(`${root}/pr-7.watch.pid`, { force: true });
const f11 = [held === process.ppid, r11.code, r11.passes, root.endsWith("acme__calc.address-watch"), addressArgv({ slug: "acme/calc" }, 7, "/s", false).includes("--post")].join("|");
const f12 = [decisionCommands({ prUrl: "https://github.com/acme/calc/pull/7", branch: null, baseSha: null, outcome: "VERIFIED" }).follow, String(decisionCommands({ prUrl: "https://gitlab.com/acme/calc/-/merge_requests/7", branch: null, baseSha: null, outcome: "VERIFIED" }).follow), String(decisionCommands({ prUrl: null, branch: "loki/x", baseSha: null, outcome: "VERIFIED" }).follow)].join("|");
const vp = fs.readFileSync("./src/commands/verify_pr.ts", "utf8"), rg = fs.readFileSync("./src/cli/registry.ts", "utf8");
const f13 = [vp.indexOf("if (args.includes(\"--watch\"))") > 0 && vp.indexOf("if (args.includes(\"--watch\"))") < vp.indexOf("const si = args.indexOf(\"--seen\")"), /cmd\("address"[^\n]*bool\("--watch"/.test(rg)].join("|");
const f14 = [r3.notes.join("+"), r5.notes.length, r7.notes.join("+"), r8a.notes.length].join("|");
console.log([f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, f13, f14].join(","));' 2>&1)"
PW_WANT="false|true|string|9|300,ended|ended|work|refused|aside|unreadable,0|1|false,true,1|0|true,2|0,0|0,1|0|1|1,0|2,0|true|true,true|2|0|true|false,loki address acme/calc#7 --watch --post|undefined|undefined,true|true,acme/calc#7|0|acme/calc#7|0"
[ "$PW" = "$PW_WANT" ] \
    && ok "one-PR watch: --watch alone pushes and posts nothing and --post does; merged or closed ends it, an unreadable first read exits 1, a pull request Loki did not open exits 2, PR Steward's label steps aside, --once reports a failed pass, one state is answered once, 7 days end it, a second live watch is refused in its own root; the hand-off names it for a github.com pull request only" \
    || { bad "one-PR watch gave: $PW"; printf '    want: %s\n' "$PW_WANT"; }

# --- HANDS OFF: a person puts loki-hands-off on a pull request to work on it, and takes it off to give it back -------------------------------
# Behaviour, through followUpTargets and runPrWatch reading rows with the real prWatchView from a stand-in gh. Fields: 1 a labelled pull request is set
# aside and not worked (number:label, work count); 2 labelled on three passes, one of them unreadable between: no pass run, the line said once; 3 the
# label removed: one pass, at the new head; 4 the same print before and after the label: looked at again (2 passes); 5 both labels: nothing to work, one
# entry; 6 PR Steward's line is unchanged; 7 a labelled fork is still refused and is in neither list; 8 the label put back is said again; 9 the follow's
# first line names the label.
# Planted defects: the list drops loki-hands-off (1, 2); the line is said on every pass (2); the print is kept while aside (4); the labels are read
# before the fork test (7).
HO="$(cd "$ROOT/loki-ts" && HO_DIR="$T/ho" bun -e '
import { followUpTargets, prWatchView, runPrWatch, HANDS_OFF_LABEL, STEWARD_LABEL } from "./src/commands/issues_watch.ts";
const fs = await import("node:fs"), dir = process.env.HO_DIR, O = "a".repeat(40), N = "b".repeat(40), H = [{ name: HANDS_OFF_LABEL }];
const row = (o = {}) => ({ number: 7, state: "OPEN", headRefName: "loki/e10-abc", headRefOid: O, labels: [], isCrossRepository: false, updatedAt: "t1", mergeable: "MERGEABLE", statusCheckRollup: [], ...o });
const list = (rows) => followUpTargets({ slug: "acme/calc" }, () => ({ code: 0, out: JSON.stringify(rows) }));
async function drive(rows) {
  let i = 0; const oids = [], lines = [];
  await runPrWatch(["acme/calc#7", "--watch", "--dir", dir], { view: (a) => { const r = i < rows.length ? rows[i++] : row({ state: "CLOSED" }); return prWatchView(a, () => (r ? { code: 0, out: JSON.stringify(r) } : { code: 1, out: "HTTP 502" })); },
    pass: async (a, work, st) => { if (st.lastPrint.get(7) !== work[0].print) { oids.push(work[0].oid); st.lastPrint.set(7, work[0].print); } return 0; }, sleep: async () => {}, say: (s) => lines.push(s), err: () => {}, note: async () => {} });
  return { oids, lines };
}
const said = (r) => r.lines.filter((l) => l === "#7 carries the label loki-hands-off: a person is working on it, Loki starts nothing there. Remove the label to give it back.").length;
const t = list([row({ labels: H })]), f1 = [t.aside.map((x) => `${x.number}:${x.label}`).join("+"), t.work.length].join("|");
const r2 = await drive([row({ labels: H }), null, row({ labels: H }), row({ labels: H, headRefOid: N })]), f2 = [r2.oids.length, said(r2)].join("|");
const r3 = await drive([row({ labels: H }), row({ headRefOid: N }), row({ headRefOid: N })]), f3 = [r3.oids.length, r3.oids[0] === N].join("|");
const r4 = await drive([row(), row({ labels: H }), row()]), f4 = String(r4.oids.length);
const b = list([row({ labels: [...H, { name: STEWARD_LABEL }] })]), f5 = [b.work.length, b.aside.length].join("|");
const r6 = await drive([row({ labels: [{ name: STEWARD_LABEL }] })]), f6 = String(r6.lines.includes(`carries the label ${STEWARD_LABEL}; PR Steward owns the fixes there, Loki steps aside`));
const fork = list([row({ labels: H, isCrossRepository: true })]), f7 = [prWatchView({ slug: "acme/calc", number: 7 }, () => ({ code: 0, out: JSON.stringify(row({ labels: H, isCrossRepository: true })) })).kind, fork.work.length + fork.aside.length].join("|");
const r8 = await drive([row({ labels: H }), row(), row({ labels: H })]), f8 = String(said(r8));
const f9 = String(fs.readFileSync("./src/commands/issues_watch.ts", "utf8").includes("turns it off; to work on it yourself, add the label ${HANDS_OFF_LABEL}` });"));
console.log([f1, f2, f3, f4, f5, f6, f7, f8, f9].join(","));' 2>&1)"
HO_WANT="7:loki-hands-off|0,0|1,1|true,2,0|1,true,refused|0,2,true"
[ "$HO" = "$HO_WANT" ] \
    && ok "hands off: a pull request labelled loki-hands-off is set aside with nothing run and the line said once; with the label gone it is read as it then stands; both labels, PR Steward's wording and the fork refusal hold" \
    || { bad "hands off gave: $HO"; printf '    want: %s\n' "$HO_WANT"; }

# --- FOLLOW AFTER START: a start at a person's terminal goes on watching the pull request it opened (commands/issues_watch.ts followStart) -----
# The watch is a stand-in. Fields: 1 a terminal start: --no-follow gone, the PR its run noted is watched with --post, the spend line and provider of
# the start reach the watch, its one line says it costs money and how to stop, the marker is gone after; 2 no terminal, CI, LOKI_NONINTERACTIVE, a
# Hub or queue start: nothing set, nothing watched; 3 --no-follow, --no-pr, --json, pr.follow: false: nothing watched; 4 cancelled or stopped at the
# spend line: nothing watched; 5 no pull request, or one not on github.com: nothing watched; 6 a live watch of the repository covers it; 7 a run of a
# following start decides nothing and only notes its pull request; 8 the task after -- is not read as a flag; 9 the hand-off says it is followed.
# Plants: drop the tty test (2); drop the code test (4); drop the liveMark test (6); drop `env[OPENED_PRS_ENV] ||` (7).
mkdir -p "$T/fol/home" "$T/fol/off" "$T/fol/on" "$T/fol/watch"; printf 'pr:\n  follow: false\n' > "$T/fol/off/loki.yaml"
FOL="$(cd "$ROOT/loki-ts" && HOME="$T/fol/home" FD="$T/fol" bun -e '
import { followStart, noteOpenedPr, followsAfter, OPENED_PRS_ENV } from "./src/commands/issues_watch.ts";
import { renderHandoff, composeHandoff } from "./src/util/run_summary.ts";
const fs = await import("node:fs"), D = process.env.FD, PR = "https://github.com/acme/calc/pull/7";
const go = async (args, o = {}) => {
  const env = { LOKI_WATCH_DIR: `${D}/watch`, ...o.env }, calls = [], said = [];
  const f = followStart(args, env, { tty: o.tty ?? true, cwd: o.cwd ?? `${D}/on`, say: (s) => said.push(s), watch: async (a, d) => { calls.push({ a, d }); return 0; } });
  const marked = env[OPENED_PRS_ENV]; noteOpenedPr(o.url === undefined ? PR : o.url, env); await f.after(o.code ?? 0);
  return { args: f.args, calls, said, env, marked };
};
const a = await go(["fix it", "--max-cost", "2", "--provider=opencode"]), c = a.calls[0];
const f1 = [a.calls.length, c.a.join(" "), c.d.env.LOKI_BUDGET_LIMIT, c.d.env.LOKI_PROVIDER, /costs money \(each run has its own limit of \$2\.00\)\. Ctrl-C stops it; --no-follow/.test(c.d.intro), a.env[OPENED_PRS_ENV] === undefined, fs.existsSync(a.marked)].join("|");
const q = []; for (const o of [{ tty: false }, { env: { CI: "true" } }, { env: { LOKI_NONINTERACTIVE: "1" } }, { env: { LOKI_STARTED_BY: "queue:1" } }]) { const r = await go(["x"], o); q.push(`${r.calls.length}${r.marked ?? "-"}`); }
const off = []; for (const [args, o] of [[["x", "--no-follow"]], [["x", "--no-pr"]], [["x", "--json"]], [["x"], { cwd: `${D}/off` }]]) { const r = await go(args, o); off.push(`${r.calls.length}${r.args.includes("--no-follow") ? "F" : ""}`); }
const f4 = [(await go(["x"], { code: 130 })).calls.length, (await go(["x"], { code: 3 })).calls.length, (await go(["x"], { code: 6 })).calls.length].join("|");
const f5 = [(await go(["x"], { url: null })).calls.length, (await go(["x"], { url: "https://ghe.example.com/a/b/pull/1" })).calls.length].join("|");
fs.writeFileSync(`${D}/watch/acme__calc.watch.pid`, `${process.pid}\n`); const s = await go(["x"]); fs.rmSync(`${D}/watch/acme__calc.watch.pid`);
const f6 = [s.calls.length, s.said.join("").includes("already covers")].join("|");
const kid = `${D}/kid`, k = await go(["x"], { env: { [OPENED_PRS_ENV]: kid } });
const f7 = [k.calls.length, fs.readFileSync(kid, "utf8").trim() === PR, followsAfter({ [OPENED_PRS_ENV]: "/dev/null" })].join("|");
const f8 = followStart(["--no-follow", "--", "--no-follow"], {}, { tty: false }).args.join(" ");
const hand = (following) => renderHandoff(composeHandoff({ following, repoDir: `${D}/on`, runId: "e10-x", events: [], outcome: "VERIFIED", prUrl: PR, usd: null, elapsedS: null, notProven: [] }));
const f9 = [hand(true).includes("this loki start follows the pull request"), hand(true).includes("loki address acme/calc#7 --watch --post"), hand(false).includes("until merged): loki address acme/calc#7 --watch --post")].join("|");
console.log([f1, q.join("|"), off.join("|"), f4, f5, f6, f7, f8, f9].join(","));' 2>&1)"
FOL_WANT="1|acme/calc#7 --post|2|opencode|true|true|false,0-|0-|0-|0-,0|0|0|0,0|0|1,0|0,0|true,0|true|false,-- --no-follow,true|true|true"
[ "$FOL" = "$FOL_WANT" ] \
    && ok "follow after start: only a terminal start follows the github.com pull request its run opened, with the start's spend line; --no-follow, --no-pr, --json, pr.follow: false, a script, CI, the Hub or a queue, a cancelled or spend-stopped run, no pull request and a live watch of the repository follow nothing" \
    || { bad "follow after start gave: $FOL"; printf '    want: %s\n' "$FOL_WANT"; }
# The same start on a real terminal (a pty), with a stand-in fix run (a sleep in a group of its own). typed+ctrl-c: followed, Ctrl-C stops the fix run and the
# command ends with the start's own code 6; typed+close: closing the terminal stops the fix run too; script and background: not followed, ends at once with 6.
# Plants: typedHere always true (script, background); no SIGHUP handler in runPrWatch (typed+close); after() returning the watch's code (typed+ctrl-c).
cat > "$T/fol/tty.ts" <<'TS'
const { followStart, noteOpenedPr, runPrWatch, stopPass } = await import(`${process.argv[2]}/loki-ts/src/commands/issues_watch.ts`);
const { spawn } = await import("node:child_process");
const f = followStart(["x"], process.env, { watch: (a: string[], d: object) => runPrWatch(a, { ...d, note: async () => {}, view: () => ({ kind: "work", pr: { number: 7, print: "p", head: "h", oid: "o" } }),
  pass: (async (_a: unknown, _w: unknown, st: { ctl: { child: unknown } }) => { const c = spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); st.ctl.child = c; process.stdout.write(`FIX ${c.pid}\n`); await new Promise((r) => c.on("exit", r)); return 0; }) as never }) });
noteOpenedPr("https://github.com/acme/calc/pull/7");
await f.after(6);
process.stdout.write("END\n");
process.exit(6);
TS
FTTY="$(HOME="$T/fol/home" python3 -I - "$(command -v bun)" "$T/fol/tty.ts" "$ROOT" "$T/fol" <<'PY'
import os, pty, re, select, signal, sys, time
bun, ts, root, d = sys.argv[1:]
env = {k: v for k, v in os.environ.items() if not k.startswith("LOKI_") and k != "CI"}; env["LOKI_WATCH_DIR"] = d + "/ttywatch"
run = "%s --no-env-file --config=/dev/null %s %s" % (bun, ts, root)
def alive(p):
    try: os.kill(p, 0); return True
    except OSError: return False
def go(argv, how):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(d + "/on"); os.execve(argv[0], argv, env)
    out, end, fix, rc = "", time.time() + 60, None, None
    while time.time() < end:
        if fd is not None and select.select([fd], [], [], 0.1)[0]:
            try: out += os.read(fd, 4096).decode("utf8", "replace")
            except OSError: pass
        m = re.search(r"FIX (\d+)", out)
        if m and fix is None:
            fix = int(m.group(1))
            if how == "ctrl-c": os.write(fd, b"\x03")
            else: os.close(fd); fd = None
        if fd is None: time.sleep(0.1)
        w, st = os.waitpid(pid, os.WNOHANG)
        if w: rc = os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st); break
    if rc is None: os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)
    left = fix is not None and alive(fix)
    if left: os.kill(fix, signal.SIGKILL)
    return "%s:%s:%s" % ("followed" if fix else "not", "left" if left else "clean", rc if how == "ctrl-c" else "-")
typed = run.split(" ")
print(",".join([go(typed, "ctrl-c"), go(typed, "close"), go(["/bin/bash", "-c", run + "; exit $?"], "ctrl-c"), go(["/bin/bash", "-c", "set -m; " + run + " & wait $!; exit $?"], "ctrl-c")]))
PY
)"
[ "$FTTY" = "followed:clean:6,followed:clean:-,not:clean:6,not:clean:6" ] \
    && ok "follow at a real terminal: a typed start follows, Ctrl-C and closing the terminal stop its fix run, Ctrl-C keeps the start's exit code, and a script or a background start does not follow" \
    || bad "follow at a real terminal gave: $FTTY"

# ---- MW (Builder 2): mirror, base, lock, batch, caps and leases (tests/min/fixtures/managed-worktrees.ts, MW_SET=mirror) ----
# The temporary HOME and the worker scratch area must be siblings. Both can live inside the suite's temp directory.
MWD="$T/mw"; mkdir -p "$MWD/shim" "$MWD/home" "$MWD/scratch"; mw_git="$(command -v git)"
cat > "$MWD/shim/git" <<SH
#!/bin/sh
printf '%s\n' "\$*" >> "$MWD/git.log"
case " \$* " in *" fetch "*) if [ -n "\${MW_FETCH_SLEEP:-}" ]; then s=\$(python3 -c 'import time; print(int(time.time()*1000))'); "$mw_git" "\$@"; rc=\$?; sleep "\$MW_FETCH_SLEEP"; e=\$(python3 -c 'import time; print(int(time.time()*1000))'); printf '%s %s\n' "\$s" "\$e" >> "\$MW_SPANS"; exit \$rc; fi ;; esac
exec "$mw_git" "\$@"
SH
chmod +x "$MWD/shim/git"
git config --file "$MWD/gitconfig" user.name mw; git config --file "$MWD/gitconfig" user.email mw@example.invalid
(cd "$ROOT/loki-ts" && env -u GIT_CONFIG_SYSTEM HOME="$MWD/home" TMPDIR="$MWD/scratch" GIT_CONFIG_GLOBAL="$MWD/gitconfig" PATH="$MWD/shim:$PATH" MW_T="$MWD" MW_SET=mirror MW_GITLOG="$MWD/git.log" ROOT="$ROOT" LOKI_RECORD_LOOKUP=0 \
    ${TO[@]+"${TO[@]}"} bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/managed-worktrees.ts" 2>&1) > "$MWD/out"
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done < "$MWD/out"
grep -qx 'MW-DONE' "$MWD/out" || { bad "MW: the managed-worktree fixture did not finish"; tail -15 "$MWD/out" | sed 's/^/    | /'; }

# MW CLI: a live process holds issue 7's lease; `loki start acme/fixture#7 --isolation worktree` from a folder that is not a checkout refuses, names it, runs nothing
MWC="$T/mwc"; mkdir -p "$MWC/home" "$MWC/nowhere" "$MWC/ghbin"
git init -q --bare -b main "$MWC/origin.git"; mkrepo mwc-seed "$MWC/origin.git"; git -C "$REPO" push -q origin main
git config --file "$MWC/gitconfig" "url.$MWC/origin.git.insteadOf" https://github.com/acme/fixture.git; git config --file "$MWC/gitconfig" user.name e2e; git config --file "$MWC/gitconfig" user.email e2e@example.invalid
cat > "$MWC/ghbin/gh" <<SH
#!/bin/sh
printf '%s\n' "\$*" >> "$MWC/gh.log"
[ "\$1 \$2" = "pr list" ] && { echo '[]'; exit 0; }
exit 1
SH
chmod +x "$MWC/ghbin/gh"
sleep 300 & MWC_HOLDER=$!
(cd "$ROOT/loki-ts" && HOME="$MWC/home" GIT_CONFIG_GLOBAL="$MWC/gitconfig" H_PID="$MWC_HOLDER" bun --no-env-file --config=/dev/null -e '
const rr = await import("./src/util/repo_record.ts"), { rawHostId } = await import("./src/util/outbox.ts"), { processStartTime } = await import("./src/util/run_pid.ts"), fs = require("node:fs");
const d = rr.ensureRecordTree(process.env, "github.com/acme/fixture"); fs.mkdirSync(d + "/issues", { recursive: true, mode: 0o700 });
const pid = Number(process.env.H_PID), now = Date.now();
fs.writeFileSync(d + "/issues/7.lease", JSON.stringify({ v: 1, host_id: rawHostId(), pid, pid_start: processStartTime(pid), run_id: "e10-20991231T000000Z-beef", run_dir: "/elsewhere/.loki/runs/e10-20991231T000000Z-beef", heartbeat_at: new Date(now).toISOString(), expires_at: new Date(now + 600000).toISOString() }) + "\n", { mode: 0o600 });')
MWC_OUT="$(cd "$MWC/nowhere" && env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN HOME="$MWC/home" GIT_CONFIG_GLOBAL="$MWC/gitconfig" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$MWC/ghbin:$FIX/bin:$PATH" \
    E2E_STUB_MODE=done E2E_STUB_LOG="$MWC/stub.log" LOKI_RECORD_LOOKUP=0 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/fixture#7 --isolation worktree,host --max-cost 3 </dev/null 2>&1)"; MWC_RC=$?
kill "$MWC_HOLDER" 2>/dev/null; wait "$MWC_HOLDER" 2>/dev/null
MWC_REC="$MWC/home/.loki/repos/github.com/acme/fixture"
[ "$MWC_RC" = 2 ] && grep -q '^loki: Run e10-20991231T000000Z-beef is working on this now (/elsewhere/.loki/runs/e10-20991231T000000Z-beef, last seen 20[^ ]*), so nothing was started\.$' <<< "$MWC_OUT" \
    && [ -z "$(ls -A "$MWC_REC/worktrees" 2>/dev/null)" ] && [ ! -s "$MWC/stub.log" ] && [ ! -e "$MWC_REC/runs.jsonl" ] \
    && ok "MW CLI: a start on an issue a live run holds exits 2, names the holder's run and folder, makes no worktree, writes no run line and runs no session" \
    || { bad "MW CLI: rc $MWC_RC"; printf '%s\n' "$MWC_OUT" | tail -6 | sed 's/^/    | /'; ls -A "$MWC_REC/worktrees" 2>&1 | sed 's/^/    wt| /'; }
# MW CLI never started: the holder is gone, so the child takes the lease over, then its issue fetch fails (gh answers nothing) before any event: exit 2,
# the parent removes the unused worktree without --force (the run's .loki/ is excluded), no run line is written, and no lease is left
MWC_OUT2="$(cd "$MWC/nowhere" && env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN HOME="$MWC/home" GIT_CONFIG_GLOBAL="$MWC/gitconfig" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$MWC/ghbin:$FIX/bin:$PATH" \
    E2E_STUB_MODE=done E2E_STUB_LOG="$MWC/stub.log" LOKI_RECORD_LOOKUP=0 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/fixture#7 --isolation worktree,host --max-cost 3 </dev/null 2>&1)"; MWC_RC2=$?
[ "$MWC_RC2" = 2 ] && grep -q 'issue fetch failed' <<< "$MWC_OUT2" && grep -q '^Worktree: removed .*/worktrees/e10-.* (the run did not start)$' <<< "$MWC_OUT2" && [ -z "$(ls -A "$MWC_REC/worktrees" 2>/dev/null)" ] \
    && [ -z "$(git -C "$MWC_REC/mirror.git" worktree list --porcelain | grep '^worktree .*/worktrees/e10-')" ] && [ ! -e "$MWC_REC/issues/7.lease" ] && [ ! -s "$MWC_REC/runs.jsonl" ] && [ ! -s "$MWC/stub.log" ] \
    && ok "MW CLI: a dead holder's lease is taken over; a run refused before its first event (issue fetch failed) leaves no worktree, no lease and no run line" \
    || { bad "MW CLI never started: rc $MWC_RC2"; printf '%s\n' "$MWC_OUT2" | tail -6 | sed 's/^/    | /'; ls -A "$MWC_REC/worktrees" "$MWC_REC/issues" 2>&1 | sed 's/^/    ls| /'; }
# MW CLI identity (lead ruling 4): no git identity anywhere and gh not signed in: refused in one sentence before the issue fetch, no worktree, no session
git config --file "$MWC/noid.gitconfig" "url.$MWC/origin.git.insteadOf" https://github.com/acme/fixture.git; : > "$MWC/gh.log"; mkdir -p "$MWC/home-noid"
MWC_OUT3="$(cd "$MWC/nowhere" && env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL HOME="$MWC/home-noid" GIT_CONFIG_GLOBAL="$MWC/noid.gitconfig" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$MWC/ghbin:$FIX/bin:$PATH" \
    E2E_STUB_MODE=done E2E_STUB_LOG="$MWC/stub.log" LOKI_RECORD_LOOKUP=0 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/fixture#7 --isolation worktree,host </dev/null 2>&1)"; MWC_RC3=$?
[ "$MWC_RC3" = 2 ] && grep -q '^loki: git has no user.name and user.email for this run.s commits and gh is not signed in; set them with git config --global user.name ".*Nothing was run\.$' <<< "$MWC_OUT3" \
    && [ -z "$(ls -A "$MWC/home-noid/.loki/repos/github.com/acme/fixture/worktrees" 2>/dev/null)" ] && ! grep -q '^issue view' "$MWC/gh.log" && [ ! -s "$MWC/stub.log" ] && [ -z "$(git config --file "$MWC/noid.gitconfig" --get user.name)" ] \
    && ok "MW CLI identity: no git identity and no gh sign-in: exit 2 with one plain sentence, before the issue fetch; no worktree, no session, no identity written" \
    || { bad "MW CLI identity: rc $MWC_RC3"; printf '%s\n' "$MWC_OUT3" | tail -4 | sed 's/^/    | /'; }
# MW CLI records (lead ruling 11): HOME is itself a git repository with no GitHub remote; a start from inside <HOME>/.loki/repos/<record> takes Loki's
# own mirror (as the Hub needs), never the enclosing HOME repository: HOME gets no worktree, no local/ record, no loki/ branch
MWH="$MWC/home-git"; mkdir -p "$MWH"; git -C "$MWH" init -q -b main && git -C "$MWH" -c user.name=h -c user.email=h@example.invalid commit -q --allow-empty -m home
mkdir -p "$MWH/.loki/repos/github.com/acme/fixture"; chmod -R 700 "$MWH/.loki"
MWC_OUT4="$(cd "$MWH/.loki/repos/github.com/acme/fixture" && env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN HOME="$MWH" GIT_CONFIG_GLOBAL="$MWC/gitconfig" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$MWC/ghbin:$FIX/bin:$PATH" \
    E2E_STUB_MODE=done E2E_STUB_LOG="$MWC/stub-h.log" LOKI_RECORD_LOOKUP=0 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/fixture#7 --isolation worktree,host </dev/null 2>&1)"; MWC_RC4=$?
grep -q "^loki: this folder is not a checkout of acme/fixture; the run works in a worktree of Loki's own copy under $MWH/.loki/repos/github.com/acme/fixture\$" <<< "$MWC_OUT4" \
    && [ "$(git -C "$MWH" worktree list --porcelain | grep -c '^worktree ')" = 1 ] && [ ! -e "$MWH/.loki/repos/local" ] && [ -z "$(git -C "$MWH" for-each-ref refs/heads/loki/)" ] && [ -d "$MWH/.loki/repos/github.com/acme/fixture/mirror.git" ] \
    && ok "MW CLI records: a start from inside a record under a HOME that is a git repository uses Loki's mirror, never the HOME repository (no worktree, record or branch there)" \
    || { bad "MW CLI records: rc $MWC_RC4"; printf '%s\n' "$MWC_OUT4" | sed -n '1,4s/^/    | /p'; git -C "$MWH" worktree list | sed 's/^/    wt| /'; }

# --- PROGRAM RECORD (#827, lane P3): the durable state of a program, read back by a fresh read, with nothing held only in memory ------------
# Fields: 1 a wave in program mode: part 1 recorded done is skipped, part 2 fails, part 3 (independent) still runs and is recorded under p3, part 4
# (needs p2) is held, the runner is told part 2 and 3, part 3 is not told part 2 is built; 2 local resume: a part on a branch not in HEAD is lost and the
# line it proved is open again, the started part is in flight with its run id, "VERIFIED (not merged)" is held, a null head never lands; 3 remote: the
# same test on a fetched origin ref reads landed, then lost after a force-push; 4 progress: lines added and none proven is no progress, two old lines
# proven is, a reopened line proven again is not; 5 a write under a regular file throws ProgramWriteError; 6 oracle: a seal whose receipt does not name
# the commit is refused, available and unmeasured, red with the old units removed is ran, exit 127 or a kept old file is not, a hash mismatch, a receipt
# that does not verify and a deleted ref are not available; 7 inventory: ls-files lists the old sources, uncovered until covered (the same line again may
# add covers) or excluded with a reason, a dropped line covers nothing; 8 HUMAN_INPUT.md goes into answers and leaves the inbox; 9 an old milestone
# record is found through its plan text; 10 an open program is found for a bare start and for its goal, a complete one is not; 11 a plain milestone record still stops at the first milestone that is not VERIFIED, and a rerun skips the done one.
# Planted defects, each run and each turned the leg red (2026-12-11): runMilestonesLocal program mode breaks on a held part (1); finishPart accepts
# /^VERIFIED/ (2); partLanded skips the ancestor test (2, 3); recoverProgram keeps the proven lines of a lost part (2); waveProgress compares to the
# open count at the wave start (4); writeProgram swallows its error (5); oracleState skips the blob hashes (6) or reads any non-zero exit as red (6);
# sealProgramOracle skips the receipt check (6); inventoryAccount counts a dropped line (7); addAcceptance drops covers on the same text (7);
# openProgramFor returns a complete record (10); runMilestonesLocal no longer stops a plain milestone record (11).
PG="$(cd "$ROOT/loki-ts" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE PG_DIR="$T/pg" GIT_CONFIG_GLOBAL=/dev/null bun -e '
const rg = await import("./src/plan/record.ts"), ml = await import("./src/features/speed/run_group.ts");
const fs = require("node:fs"), cp = require("node:child_process"), D = process.env.PG_DIR, f = [];
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const R = D + "/repo"; fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid");
for (const [n, c] of [["a.cbl", "A"], ["b.cbl", "B"], ["t.test", "T"]]) fs.writeFileSync(R + "/" + n, c + "\n");
g(R, "add", "a.cbl", "b.cbl", "t.test"); g(R, "commit", "-q", "-m", "base"); const base = g(R, "rev-parse", "HEAD");
const G1 = "modernize the app"; let p = rg.openProgram(R, G1);
rg.addProgramWave(p, [{ id: "p1", title: "one", slice: "s1" }, { id: "p2", title: "two", slice: "s2" }, { id: "p3", title: "three", slice: "s3" }, { id: "p4", title: "four", slice: "s4", depends_on: ["p2"] }]);
rg.startPart(p, "p1", { run_id: null, worktree: null }); rg.finishPart(R, p, "p1", { run_id: null, verdict: "VERIFIED", rc: 0, head_sha: base, receipt: null }, "HEAD");
p = rg.readProgram(R, G1); const seen = [], tasks = {};
const ms = ["one", "two", "three", "four"].map((t, i) => ({ n: i + 1, title: t, body: t }));
const code = await ml.runMilestonesLocal(ms, { repoDir: R, env: {}, provider: "claude", spec: "wave 1", specPath: null, say: () => {}, out: () => {}, program: { prog: p, ids: ["p1", "p2", "p3", "p4"] },
  run: async (task, o) => { seen.push(o.part); tasks[o.part] = task; return o.part === 2 ? { rc: 1, verdict: "FAILED" } : { rc: 0, verdict: "VERIFIED" }; } });
let q = rg.readProgram(R, G1).rec; const st = (r, id) => rg.findPart(r, id).state;
f.push([seen.join("+"), st(q, "p1"), st(q, "p2"), st(q, "p3"), st(q, "p4"), code !== 0, tasks[3].includes("1. one") && !tasks[3].includes("2. two")].join(":"));
g(R, "checkout", "-q", "-b", "side"); fs.writeFileSync(R + "/c.txt", "c\n"); g(R, "add", "c.txt"); g(R, "commit", "-q", "-m", "side"); const side = g(R, "rev-parse", "HEAD"); g(R, "checkout", "-q", "main");
const P2 = rg.openProgram(R, "goal two");
rg.addProgramWave(P2, ["x1", "x2", "x3", "x4"].map((id) => ({ id, title: id, slice: id })));
rg.finishPart(R, P2, "x1", { run_id: null, verdict: "VERIFIED", rc: 0, head_sha: base, receipt: "r1" }, "HEAD");
rg.finishPart(R, P2, "x2", { run_id: null, verdict: "VERIFIED", rc: 0, head_sha: side, receipt: "r2" }, "side");
rg.startPart(P2, "x3", { run_id: "e10-x3", worktree: rg.programWorktreeRoot(P2) + "/x3" });
rg.finishPart(R, P2, "x4", { run_id: null, verdict: "VERIFIED (not merged)", rc: 1, head_sha: base, receipt: null }, "HEAD");
const [L] = rg.addAcceptance(P2, 1, [{ text: "side works" }]); rg.proveLine(P2, L, { part: "x2", receipt: "r2" });
const rv = rg.recoverProgram(R, rg.readProgram(R, "goal two"), "HEAD"); q = rg.readProgram(R, "goal two").rec;
f.push([rv.done.join("+"), rv.lost.join("+"), rv.inFlight.map((x) => x.id + "@" + x.run_id + "@" + x.worktree.endsWith(".worktrees/x3")).join("+"), rv.toPlan.join("+"), q.acceptance[0].state, rg.partLanded(R, null, "HEAD")].join(":"));
const O = D + "/origin.git"; cp.execFileSync("git", ["init", "-q", "--bare", O]); g(R, "remote", "add", "origin", O); g(R, "push", "-q", "origin", "side:refs/heads/main"); g(R, "fetch", "-q", "origin");
const remBefore = rg.partLanded(R, side, "refs/remotes/origin/main");
g(R, "push", "-q", "-f", "origin", base + ":refs/heads/main"); g(R, "fetch", "-q", "origin");
const P3 = rg.openProgram(R, "goal three"); rg.addProgramWave(P3, [{ id: "y1", title: "y1", slice: "y1" }]); P3.rec.waves[0].parts.y1.state = "done"; P3.rec.waves[0].parts.y1.result = { verdict: "VERIFIED", rc: 0, head_sha: side, receipt: null }; rg.writeProgram(P3.path, P3.rec);
f.push([remBefore, rg.partLanded(R, side, "refs/remotes/origin/main"), rg.recoverProgram(R, rg.readProgram(R, "goal three"), "refs/remotes/origin/main").lost.join("+")].join(":"));
const mk = (n, closed, best = null) => ({ acceptance: Array.from({ length: n }, (_, i) => ({ id: "L" + (i + 1), state: closed.includes(i + 1) ? "proven" : "open" })), best });
const ra = rg.waveProgress(mk(3, []), mk(8, [])), rb = rg.waveProgress(mk(8, [], ra.best), mk(8, [1, 2])), rc2 = rg.waveProgress(mk(8, [2], rb.best), mk(8, [1, 2]));
f.push([ra.progress, rb.progress, rc2.progress].join(":"));
fs.writeFileSync(D + "/plain", "x\n"); let wf = "none"; try { rg.writeProgram(D + "/plain/sub/r.json", q); } catch (e) { wf = e instanceof rg.ProgramWriteError ? "thrown" : "other"; }
f.push(wf);
const P4 = rg.openProgram(R, "goal oracle"); rg.measureInventory(R, P4, ["*.cbl"]);
fs.mkdirSync(R + "/.loki/runs/e10-s", { recursive: true }); fs.writeFileSync(R + "/.loki/runs/e10-s/receipt.json", JSON.stringify({ head_sha: base }));
let o0 = "sealed"; try { rg.sealProgramOracle(R, P4, { commit: base, files: ["t.test"], sealed_by: { part: "c1", receipt: ".loki/runs/e10-none/receipt.json" } }); } catch { o0 = "refused-" + (P4.rec.oracle === null); }
rg.sealProgramOracle(R, P4, { commit: base, files: ["t.test"], sealed_by: { part: "c1", receipt: ".loki/runs/e10-s/receipt.json" } });
const vr = async () => ({ verdict: "VERIFIED", reasons: [] }), os = async (r, v = vr) => { const s = await rg.oracleState(R, r, v); return (s.available ? "A" : "a") + (s.ran ? "R" : "r"); };
const o1 = await os(P4.rec);
rg.recordOracleEvidence(P4, { kind: "red_without_old", command: "bun test", exit_code: 1, removed: ["a.cbl", "b.cbl"] }); const o2 = await os(P4.rec);
rg.recordOracleEvidence(P4, { kind: "red_without_old", command: "bun test", exit_code: 127, removed: ["a.cbl", "b.cbl"] }); const o3 = await os(P4.rec);
rg.recordOracleEvidence(P4, { kind: "red_without_old", command: "bun test", exit_code: 1, removed: ["a.cbl"] }); const o4 = await os(P4.rec);
const tam = structuredClone(P4.rec); tam.oracle.files[0].sha256 = "0".repeat(64); const o5 = await os(tam), o6 = await os(P4.rec, async () => ({ verdict: "TAMPERED", reasons: [] }));
g(R, "update-ref", "-d", P4.rec.oracle.ref); const o7 = await os(P4.rec);
f.push([o0, o1, o2, o3, o4, o5, o6, o7].join(":"));
const i1 = rg.inventoryAccount(P4.rec), [La] = rg.addAcceptance(P4, 1, [{ text: "a behaves the same" }]), [La2] = rg.addAcceptance(P4, 1, [{ text: "a behaves the same", covers: ["a.cbl"] }]); rg.excludeFromInventory(P4, "b.cbl", "generated at build time, not shipped");
const i2 = rg.inventoryAccount(rg.readProgram(R, "goal oracle").rec); rg.acceptDrop(P4, La, "a person", "out of scope"); const i3 = rg.inventoryAccount(P4.rec);
f.push([P4.rec.inventory.files.join("+"), i1.ok, i1.uncovered.join("+"), La === La2, i2.ok, i3.uncovered.join("+")].join(":"));
fs.writeFileSync(R + "/.loki/HUMAN_INPUT.md", "use python 3.12\n"); const tx = rg.takeSteer(R, P4, 2, {});
f.push([tx, rg.readProgram(R, "goal oracle").rec.answers.map((a) => a.wave + "=" + a.text).join("|"), fs.existsSync(R + "/.loki/HUMAN_INPUT.md")].join(":"));
fs.writeFileSync(rg.milestoneRecordPath(R, "plan text"), JSON.stringify({ spec_sha256: require("node:crypto").createHash("sha256").update("plan text").digest("hex"), spec_path: null, milestones: [{ n: 1, title: "m", run_id: null, verdict: "VERIFIED", rc: 0, head_sha: base, receipt: null }] }));
const old = rg.readProgram(R, "new goal", "plan text"); f.push([old ? old.rec.waves[0].parts.m1.state : "none", rg.readProgram(R, "new goal") === null].join(":"));
const p1 = rg.openProgramFor(R), p2 = rg.openProgramFor(R, "goal two");
for (const n of fs.readdirSync(R + "/.loki/milestones").filter((x) => x.endsWith(".json"))) { const j = JSON.parse(fs.readFileSync(R + "/.loki/milestones/" + n, "utf8")); if (Array.isArray(j.waves)) { j.complete = true; fs.writeFileSync(R + "/.loki/milestones/" + n, JSON.stringify(j)); } }
f.push([typeof p1?.rec.goal, p2?.rec.goal, rg.openProgramFor(R)].join(":"));
const R2 = D + "/legacy"; fs.mkdirSync(R2); g(R2, "init", "-q", "-b", "main"); g(R2, "config", "user.name", "t"); g(R2, "config", "user.email", "t@example.invalid"); g(R2, "commit", "-q", "--allow-empty", "-m", "base");
const lc = [], outL = [], lm = ["a", "b", "c"].map((t, i) => ({ n: i + 1, title: t, body: t })), runL = (failAt) => async (task, o) => { lc.push(o.part); return o.part === failAt ? { rc: 0, verdict: "NOT_PROVEN" } : { rc: 0, verdict: "VERIFIED" }; };
const lctx = (failAt) => ({ repoDir: R2, env: {}, provider: "claude", spec: "legacy prd", specPath: null, say: () => {}, out: (s) => outL.push(s), run: runL(failAt) });
const c1 = await ml.runMilestonesLocal(lm, lctx(2)), first = lc.splice(0).join("+"), c2 = await ml.runMilestonesLocal(lm, lctx(0));
f.push([first, c1 === ml.NOT_PROVEN, /^Stopped at milestone 2; /m.test(outL[0]), lc.join("+"), c2].join(":"));
console.log(f.join(","));' 2>&1)"
[ "$PG" = "2+3:done:held:done:held:true:true,x1:x2:x3@e10-x3@true:x2+x4:open:false,true:false:y1,false:true:false,thrown,refused-true:Ar:AR:Ar:Ar:ar:ar:ar,a.cbl+b.cbl:false:a.cbl+b.cbl:true:true:a.cbl,use python 3.12:2=use python 3.12:false,done:true,string:goal two:,1+2:true:true:2+3:0" ] \
    && ok "program record: parts keyed by id and a held part holds only its dependents; one landed test for local and origin (lost, never VERIFIED; its lines reopen); progress counts only lines that existed before the wave; a failed write throws; the oracle is available only by its ref, blob hashes and sealing receipt and ran only on measured evidence; the inventory is measured and accounted; steer goes into answers; old milestone records are found; a bare start names the open program" \
    || bad "program record gave: $PG"

# --- PROGRAM SURFACE (#827, lane P6): loki status shows a program, loki answer reaches its next round ---------------------------------------
# Fields: 1 with no program record, loki status (text and --json) is the same with and without a plain milestone record, with and without a run,
# and programStatus is null; 2 a program with parts done, running (waiting on a usage limit, read from session.waiting), held, lost, superseded
# (planned again in round 2) and not started, a proven and a dropped line, and an unanswered part question: counts, state, reset time, round,
# the plain first sentence, receipts, the dropped reason, the answer command, the program shown before the single-run lines, and --json carries
# it under "program"; 3 loki answer to the part question and a bare direction both land in record.answers for round 3 without a resume, survive
# the next write of a driver that held the record from before both answers, and the question is no longer open; 4 a finished program reads
# finished, and with no program and no run a bare answer keeps the refusal of today; 2b a gone driver reads stopped, not waiting; 3b a decision
# with no run id that would reach a part run is refused (never a hand resume of a part).
# Planted defect, run and turned the leg red (2026-12-11): writeProgram without the answers merge (3).
P6="$(cd "$ROOT/loki-ts" && env -u LOKI_DIR -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE P6_DIR="$T/p6" GIT_CONFIG_GLOBAL=/dev/null bun -e '
const rg = await import("./src/plan/record.ts"), st = await import("./src/commands/status.ts"), rs = await import("./src/commands/run_status.ts"), ba = await import("./src/features/blocked_answer.ts");
const fs = require("node:fs"), cp = require("node:child_process"), D = process.env.P6_DIR, f = []; fs.mkdirSync(D + "/home", { recursive: true });
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = (n) => { const r = D + "/" + n; fs.mkdirSync(r, { recursive: true }); g(r, "init", "-q", "-b", "main"); g(r, "config", "user.name", "t"); g(r, "config", "user.email", "t@example.invalid"); g(r, "commit", "-q", "--allow-empty", "-m", "base"); return r; };
let seq = 0; const ev = (r, run, type, data, stage = null, ts = new Date().toISOString()) => { const d = r + "/.loki/runs/" + run; fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(d + "/events.jsonl", JSON.stringify({ v: 1, seq: seq++, ts, run, type, stage, data }) + "\n"); };
const cap = async (r, argv) => { const w = process.stdout.write.bind(process.stdout); let o = ""; process.stdout.write = (s) => { o += s; return true; }; try { await rs.runModernStatus(argv, { LOKI_CONTROL: "0", LOKI_E10_REPO_DIR: r, HOME: D + "/home" }); } finally { process.stdout.write = w; } return o; };
// 1 no program record: status output (text and --json) is the same with and without a plain milestone record, with and without a run
const R1 = repo("plain"), a0 = await cap(R1, []), j0 = await cap(R1, ["--json"]);
fs.mkdirSync(R1 + "/.loki/milestones", { recursive: true }); fs.writeFileSync(rg.milestoneRecordPath(R1, "plan"), JSON.stringify({ spec_sha256: "x", spec_path: null, milestones: [] }));
const a1 = await cap(R1, []), j1 = await cap(R1, ["--json"]);
ev(R1, "e10-20261211T000000Z-aaaa", "run.started", {}); ev(R1, "e10-20261211T000000Z-aaaa", "run.completed", { verdict: "VERIFIED" });
const b1 = await cap(R1, ["--json"]); fs.rmSync(R1 + "/.loki/milestones", { recursive: true }); const b0 = await cap(R1, ["--json"]);
f.push([a0 === a1, j0 === j1, a0.startsWith(rs.NO_RUN_HINT), b0 === b1.replace(/"last_event_ago_s":\d+/, (m) => b0.match(/"last_event_ago_s":\d+/)[0]), !b1.includes("program"), await st.programStatus(R1) === null].join(":"));
// 2 a program: parts done, running (waiting on a usage limit), held, lost, superseded, not started; a dropped line; an open question
const R = repo("prog"), GOAL = "port the billing app to go", head = g(R, "rev-parse", "HEAD"), RUN3 = "e10-20261211T010000Z-p3", RUN4 = "e10-20261211T010000Z-p4";
const p = rg.openProgram(R, GOAL);
rg.addProgramWave(p, [{ id: "p1", title: "pin billing behaviour", slice: "s" }, { id: "p2", title: "port invoices", slice: "s" }, { id: "p3", title: "port taxes", slice: "s" }, { id: "p4", title: "port refunds", slice: "s" }, { id: "p5", title: "port reports", slice: "s" }]);
rg.finishPart(R, p, "p1", { run_id: null, verdict: "VERIFIED", rc: 0, head_sha: head, receipt: ".loki/runs/e10-p1/receipt.json" }, "HEAD");
rg.finishPart(R, p, "p2", { run_id: null, verdict: "FAILED", rc: 1, head_sha: null, receipt: ".loki/runs/e10-p2/receipt.json" }, "HEAD");
rg.startPart(p, "p3", { run_id: RUN3, worktree: null }); ev(R, RUN3, "run.started", {}); ev(R, RUN3, "session.waiting", { reason: "usage_limit", resets_at: "2026-12-12T03:00:00.000Z", heartbeat: false });
rg.finishPart(R, p, "p4", { run_id: RUN4, verdict: "SPEC_CONFLICT", rc: 5, head_sha: null, receipt: null }, "HEAD"); ev(R, RUN4, "run.started", {}); ev(R, RUN4, "stage.completed", { task: "port refunds" }, "intake"); ev(R, RUN4, "run.completed", { verdict: "SPEC_CONFLICT" });
p.rec.waves[0].parts.p5.state = "lost"; rg.writeProgram(p.path, p.rec);
rg.addProgramWave(p, [{ id: "p2", title: "port invoices, smaller", slice: "s" }]);
const [L1, L2] = rg.addAcceptance(p, 1, [{ text: "invoices match" }, { text: "taxes match" }, { text: "fax export works" }]); rg.proveLine(p, L1, { part: "p1", receipt: ".loki/runs/e10-p1/receipt.json" }); rg.acceptDrop(p, "L3", "a person", "no customer uses fax");
const s1 = await st.programStatus(R), c = s1.status.counts, t1 = await cap(R, []), jj = JSON.parse(await cap(R, ["--json"]));
f.push([c.done, c.running, c.held, c.lost, c.superseded, c["not started"], s1.status.state, s1.status.waiting_for.reason, s1.status.waiting_for.resets_at, s1.status.wave, s1.status.acceptance.proven + "/" + s1.status.acceptance.total, s1.status.acceptance.dropped[0].reason,
  s1.status.questions.map((q) => q.part + "@" + q.run_id).join("+"), s1.status.opened_by.pid === process.pid, s1.status.opened_by.alive,
  /^This folder has a long goal running as a program; it is waiting for the provider.s usage limit to reset \(at 2026-12-12T03:00:00.000Z\)\. It is on round 2 of parts, 1 of 5 parts are done, and 1 of 3 goal lines are proven\.\n  Goal: port the billing app to go\n/.test(t1),
  t1.includes("receipt .loki/runs/e10-p1/receipt.json") && t1.includes("dropped L3: fax export works (reason: no customer uses fax)") && t1.includes(`Answer: loki answer ${RUN4} --text`), t1.indexOf("This folder") < t1.indexOf("Loki 10 run "),
  jj.program.program_id === p.rec.spec_sha256.slice(0, 16) && jj.program.parts.length === 6 && jj.run_id !== undefined].join(":"));
// 2b the driver process is gone (its start time differs): stopped, not waiting on the old usage limit, and the next step starts it again
const keep = structuredClone(p.rec); p.rec.opened_by.pid_start = "not this process"; rg.writeProgram(p.path, p.rec); const sx = await st.programStatus(R); p.rec = keep; rg.writeProgram(p.path, p.rec);
f.push([sx.status.state, sx.status.waiting_for, sx.status.opened_by.alive, sx.status.next.includes("Then run loki start here")].join(":"));
// 3 loki answer: a part question goes into the record (no resume, other parts go on); a direction with no run id goes into the record too
const resumed = [], outs = [], errs = [], deps = { repoDir: R, env: {}, answerDir: D + "/answers", resume: async (id) => { resumed.push(id); return 0; }, out: (l) => outs.push(l), err: (l) => errs.push(l) };
const drv = rg.readProgram(R, GOAL); // a driver holding the record in memory
const r1 = await ba.runAnswer([RUN4, "--text", "refunds follow the 2025 rules"], deps), r2 = await ba.runAnswer(["--text", "keep the old API names"], deps);
rg.startPart(drv, "p2", { run_id: null, worktree: null }); // the next write by the driver, from its memory copy taken before both answers
const back = rg.readProgram(R, GOAL).rec, s2 = await st.programStatus(R);
f.push([r1, r2, resumed.length, back.answers.map((a) => a.wave + "=" + a.source + "=" + a.text).join("|"), drv.rec.answers.length, rg.findPart(back, "p2").state, s2.status.questions.length, s2.status.answers, errs.length].join(":"));
// 3b with no run id, a decision that would reach a part run (the newest blocked run here) is refused, never a hand resume
const e2 = [], r4 = await ba.runAnswer(["--decide"], { ...deps, err: (l) => e2.push(l) });
f.push([r4, resumed.length, /newest question is from a part of the open program/.test(e2.join("|"))].join(":"));
// 4 finished: shown as finished with nothing to do; a bare answer with no program and no run keeps the refusal of today
p.rec = back; p.rec.complete = true; rg.writeProgram(p.path, p.rec); const s3 = await st.programStatus(R);
const R3 = repo("none"), e3 = [], r3 = await ba.runAnswer(["--text", "hello"], { ...deps, repoDir: R3, err: (l) => e3.push(l) });
f.push([s3.status.state, s3.status.next.startsWith("Nothing to do: the program finished"), r3, e3.join("|")].join(":"));
console.log(f.join(","));' 2>&1)"
[ "$P6" = "true:true:true:true:true:true,1:1:1:1:1:1:waiting:usage_limit:2026-12-12T03:00:00.000Z:2:1/3:no customer uses fax:p4@e10-20261211T010000Z-p4:true:true:true:true:true:true,stopped::false:true,0:0:0:3=loki answer e10-20261211T010000Z-p4 (part p4)=refunds follow the 2025 rules|3=loki answer=keep the old API names:2:started:0:2:0,2:0:true,finished:true:2:loki answer: no runs found; nothing is BLOCKED" ] \
    && ok "program surface: status shows the program (plain sentence, parts with receipts, lines, waits, open questions, next step) and is unchanged with no program record; loki answer lands in the record for the next round and survives a driver write" \
    || bad "program surface gave: $P6"

# ---- LANE 1 legs (12.0.0) begin ----
# ONE WAY IN: a start on an issue takes the next step on its work record. The real bin/loki on the stub provider, https://github.com/acme/one served by a
# local bare origin (insteadOf), and a gh that keeps its pull requests in files. Legs:
#   OW1 a run stopped in its session goes on at the next start in the same folder: the same run id, its intake not done again, the pull request opened,
#       the start says what the issue has cost, and the record reads one attempt, finished
#   OW2 with that pull request open and nothing left, a start ends at once: exit 0, one sentence, one next step, no session
#   OW8 a pull request that was merged ends the start; one whose state GitHub does not give stops it, and neither builds again
#   OW3 --fresh builds anew and closes the pull request it replaced, which is ready for review
#   OW4 a run stopped in Loki's own worktree is found from a folder that is not a checkout, goes on there, and its worktree is removed at the end
#   OW5 a ready pull request with something open is gone on with: the same branch moves, no second pull request
#   OW6 loki resume goes on with the stopped run; with none it says so and does not end with 0
#   OW7 a finished run whose pull request could not be opened is published by the next start, never built again, also with an older one open, which it closes
#   OW9 a stopped run that cannot go on right now (an untracked file, a claim that origin refused once) ends the start with the reason and one next step;
#       no second run begins. The stop was a `loki cancel` request, which does not stop the run again once it goes on
#   OW10 a blocked run that was answered is not waited for: its pull request gets the new commit and is ready, and the next start reads its result
#   OW11 a colleague's pull request, read with no receipt comment, ends the start of a person whose own run was stopped before it: no second one opens
#   OW12 an issue edited while its run was stopped is built to its new text, in a new run, and the start says so
#   OW13 loki claim --takeover stops the run on this machine, says the issue is free when it is, and the next start goes on with that run
# Plants: work_record.ts belongs: compare the request's text (OW1, OW4 red); run_outputs.ts findInterrupted for the newest folder only in issues_run.ts
#   canGoOn (OW4 red); work_record.ts nextStep: continue only a draft (OW5 red); supervisor.ts: no closeReplaced (OW3 red); takeStep: already_done
#   returns StartFrom (OW2 red); engine10/cli.ts resume back on run_outputs.ts resumeMain (OW6 red); takeStep: no unpublished
#   test (OW7 red); takeStep: a pull request that cannot be read counts as closed (OW8 red); takeStep: gone() true for every refusal (OW9 red);
#   supervisor.ts goOnHere: no clearRunControl (OW9 red); blocked_answer.ts: resumeFlag called directly and work_record.ts: no look at events.jsonl
#   (OW10 red), or goOnHere: the push record kept (OW10 red: origin holds the code from before the answer); work_record.ts movedOn: always false (OW11 red); takeStep: the text asked not read for a stopped run (OW12 red); issues_run.ts
#   runClaim: no stopRunNow and no look at the lease (OW13 red); supervisor.ts goOnHere: no closeReplaced (OW3, OW7 red).
OW="$T/ow"; mkdir -p "$OW/home" "$OW/nowhere" "$OW/ghbin" "$OW/prs"
git init -q --bare -b main "$OW/origin.git"; mkrepo ow-repo "$OW/origin.git"; OWR="$REPO"; git -C "$OWR" push -q origin main; git -C "$OWR" remote set-url origin https://github.com/acme/one.git
git config --file "$OW/gitconfig" "url.$OW/origin.git.insteadOf" https://github.com/acme/one.git; git config --file "$OW/gitconfig" user.name e2e; git config --file "$OW/gitconfig" user.email e2e@example.invalid
printf 'MET 1: multiply is defined and tested\n' > "$OW/linecheck.txt"; printf 'Add multiply(a, b) to calc.ts.' > "$OW/issue.txt"
# origin refuses run branches while $OW/reject is there, and claims while $OW/noclaim is
printf '#!/bin/sh\nwhile read o n r; do case "$r" in refs/heads/loki/*) [ -f "%s/reject" ] && { echo "the test origin rejects loki branches today" >&2; exit 1; } ;; refs/loki/*) [ -f "%s/noclaim" ] && { echo "the test origin takes no claim today" >&2; exit 1; } ;; esac; done\nexit 0\n' "$OW" "$OW" > "$OW/origin.git/hooks/pre-receive"; chmod +x "$OW/origin.git/hooks/pre-receive"
cat > "$OW/ghbin/gh" <<'SH'
#!/usr/bin/env bash
# pull requests are files $OW/prs/<n>: branch, draft, state, body (one per line, the body last)
printf '%s\n' "$*" >> "$OW/gh.log"
echo "hint: a tool may always print a notice like this one on stderr" >&2 # every leg of this block reads its values beside it (JW18)
row() { local n="$1" b d s; { read -r b; read -r d; read -r s; } < "$OW/prs/$n"; tail -n +4 "$OW/prs/$n" | B="$b" D="$d" S="$s" N="$n" H="$(git --git-dir "$OW/origin.git" rev-parse "refs/heads/$b" 2>/dev/null)" python3 -I -c '
import json, os, sys
e = os.environ; print(json.dumps({"labels": [], "isCrossRepository": False, "updatedAt": "2026-12-02T00:00:00Z", "mergeable": "MERGEABLE", "statusCheckRollup": [], "number": int(e["N"]), "title": "t", "headRefName": e["B"], "body": sys.stdin.read(), "url": "https://github.com/acme/one/pull/" + e["N"], "headRepositoryOwner": {"login": "acme"}, "isDraft": e["D"] == "true", "headRefOid": e["H"], "baseRefName": "main", "state": e["S"], "mergedAt": None}))'; }
arg() { local want="$1" prev="" a; shift; for a in "$@"; do [ "$prev" = "$want" ] && { printf '%s' "$a"; return; }; prev="$a"; done; }
find_pr() { local f s any=""; for f in $(ls "$OW/prs" | sort -rn); do [ "$(sed -n 1p "$OW/prs/$f")" = "$1" ] || continue; s="$(sed -n 3p "$OW/prs/$f") https://github.com/acme/one/pull/$f"; case "$s" in OPEN*) echo "$s"; return ;; esac; [ -n "$any" ] || any="$s"; done; [ -z "$any" ] || echo "$any"; } # as the push script's --jq prints it: the open one, else the newest, with its state
put() { local n="$1" b="$2" d="$3" s="$4" f="$5" t; t="$(cat "$f" 2>/dev/null)"; printf '%s\n%s\n%s\n%s\n' "$b" "$d" "$s" "$t" > "$OW/prs/$n"; }
case "$1 $2" in
  "--version "*) echo "gh version 2.60.0 (stub)"; exit 0 ;;
  "auth status") echo "Logged in to github.com account acme (stub)"; exit 0 ;;
  "auth token") echo "stub-token-not-real"; exit 0 ;;
  "issue view") n="${3##*/}"; case "$n" in '' | *[!0-9]*) n=7 ;; esac; printf '{"number":'"$n"',"title":"add a multiply(a, b) function to calc.ts","body":"%s","author":{"login":"acme"},"createdAt":"2026-12-01T00:00:00Z","labels":'"$(cat "$OW/labels.json" 2>/dev/null || echo "[]")"',"url":"https://github.com/acme/one/issues/'"$n"'","state":"OPEN","comments":[]}\n' "$(cat "$OW/issue.txt")"; exit 0 ;;
  "repo view") echo main; exit 0 ;;
  "pr list") h="$(arg --head "$@")"; if [ -n "$h" ]; then find_pr "$h"; else echo "[$(for f in "$OW"/prs/*; do [ -f "$f" ] && [ "$(sed -n 3p "$f")" = OPEN ] && row "$(basename "$f")"; done | paste -sd, -)]"; fi; exit 0 ;;
  "pr create") n=$((8 + $(ls "$OW/prs" | wc -l))); d=false; case " $* " in *" --draft "*) d=true ;; esac; put "$n" "$(arg --head "$@")" "$d" OPEN "$(arg --body-file "$@")"; echo "https://github.com/acme/one/pull/$n"; exit 0 ;;
  "pr edit") n="${3##*/}"; [ -z "$(arg --body-file "$@")" ] || put "$n" "$(sed -n 1p "$OW/prs/$n")" "$(sed -n 2p "$OW/prs/$n")" OPEN "$(arg --body-file "$@")"; exit 0 ;;
  "pr close") put "$3" "$(sed -n 1p "$OW/prs/$3")" false CLOSED /dev/null; exit 0 ;;
  "pr view") [ -f "$OW/prs/${3##*/}" ] || exit 1; row "${3##*/}"; exit 0 ;;
  "pr ready") n="${3##*/}"; put "$n" "$(sed -n 1p "$OW/prs/$n")" false OPEN <(tail -n +4 "$OW/prs/$n"); exit 0 ;;
  "pr comment"|"issue comment") exit 0 ;;
esac
case "$*" in
  "api repos/acme/one --jq .permissions.push") echo true; exit 0 ;;
  "api user"*) echo acme; exit 0 ;;
  "api graphql"*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}'; exit 0 ;;
  "api --method GET "*"/pulls/"*merged_at*) n="${6##*/}"; [ -f "$OW/prs/$n" ] && [ ! -f "$OW/noread" ] || exit 1; row "$n" | python3 -I -c 'import json,sys; r=json.load(sys.stdin); print(json.dumps({"s": "open" if r["state"]=="OPEN" else "closed", "d": r["isDraft"], "m": "2099-01-02T00:00:00Z" if r["state"]=="MERGED" else None, "c": None, "h": r["headRefOid"] or "0"*40, "b": "main"}))'; exit 0 ;;
  "api --paginate repos/acme/one/pulls/"*"/comments") cat "$OW/threads.json" 2>/dev/null || echo '[]'; exit 0 ;;
  "api --paginate "*) echo '[]'; exit 0 ;;
  "api --method GET "*"/commits?"*) cat "$OW/commits.json" 2>/dev/null || echo '[]'; exit 0 ;;
  *check-runs*--jq*) echo '[]'; exit 0 ;;
  *check-runs*) cat "$OW/checks.json" 2>/dev/null || echo '{"check_runs":[]}'; exit 0 ;;
  "api repos/acme/one/compare/main..."*) h="${2##*...}"; printf '{"behind_by":%s,"base_commit":{"sha":"%s"}}\n' "$(git --git-dir "$OW/origin.git" rev-list --count "$h..main")" "$(git --git-dir "$OW/origin.git" rev-parse main)"; exit 0 ;;
  "api --method GET "*"/compare/"*) echo '{"st":"ahead","a":0,"m":0,"f":0,"ad":0,"de":0,"n":[]}'; exit 0 ;;
  *"/permission") echo '{"permission":"write"}'; exit 0 ;;
  "api repos/acme/one/commits/"*"/status --jq "*) cat "$OW/oldstatus" 2>/dev/null; exit 0 ;;
  "api repos/acme/one/issues/"*"/labels --jq "*) cat "$OW/oldlabels" 2>/dev/null; exit 0 ;;
  "api repos/acme/one/commits/"*"/status") echo '{"statuses":[]}'; exit 0 ;;
  "api -X POST repos/acme/one/pulls/"*"/replies"*) n="${4%%/comments/*}"; python3 -I - "$OW/threads.json" "${4%/replies}" "${6#body=}" <<'PY'
import json, sys
p = sys.argv[1]; c = json.load(open(p)); c.append({"id": 900 + len(c), "in_reply_to_id": int(sys.argv[2].rsplit("/", 1)[1]), "body": sys.argv[3], "user": {"login": "acme"}}); json.dump(c, open(p, "w"))
PY
    exit 0 ;;
  "api -X POST "*) exit 0 ;;
  "repo clone acme/one "*) git clone -q "$OW/origin.git" "$4" --branch "${*: -1}" && git -C "$4" remote set-url origin https://github.com/acme/one.git; exit $? ;;
  "api repos/acme/one/pulls/"*"@tsv"*) n="${2##*/}"; printf 'open\t%s\tacme\n' "$(sed -n 2p "$OW/prs/$n")"; exit 0 ;;
  "api repos/acme/one/pulls/"*) n="${2##*/}"; row "$n" | python3 -I -c 'import json,sys; r=json.load(sys.stdin); print(json.dumps({"number": r["number"], "state": "open" if r["state"]=="OPEN" else "closed", "draft": r["isDraft"], "head": {"ref": r["headRefName"], "sha": r["headRefOid"]}, "base": {"ref": "main"}, "user": {"login": "acme"}, "mergeable": True, "body": r["body"], "created_at": "2026-12-01T00:00:00Z"}))'; exit 0 ;;
  *statuses*) echo '{}'; exit 0 ;;
esac
exit 1
SH
chmod +x "$OW/ghbin/gh"
# 13.1.0 (#229): a run works in its own worktree by default now; these legs read the run folder in the checkout, so they pin the checkout (lib.sh does the same for the other suites). OW-WT below runs the same steps on the default.
OWENV=(env -u LOKI_PROVIDER -u GH_TOKEN -u GITHUB_TOKEN -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_PR_BASE -u LOKI_NO_RESUME LOKI_ISOLATION=none HOME="$OW/home" OW="$OW" GIT_CONFIG_GLOBAL="$OW/gitconfig" GH_CONFIG_DIR="$OW/ghcfg"
    LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$OW/ghbin:$FIX/bin:$PATH" E2E_STUB_LINECHECK_FILE="$OW/linecheck.txt" E2E_STUB_LOG="$OW/stub.log" LOKI_E10_PLAN=1 LOKI_ISSUE_PREFLIGHT=0 LOKI_RECORD_LOOKUP=0 LOKI_NO_COMPLETIONS=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$OW/k.pem")
OWREC="$OW/home/.loki/repos/github.com/acme/one"
ow() { # ow <folder> <loki args...> -> OUT, RC: one start to its end
    local d="$1"; shift; OUT="$(cd "$d" && "${OWENV[@]}" E2E_STUB_MODE="${OW_MODE:-done}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$@" </dev/null 2>&1)"; RC=$?
}
ow_stop() { # ow_stop <folder> <glob of calc.ts> <loki args...>: a start that is stopped once its session wrote the change, by SIGTERM or by OW_STOP -> OUT, RC
    local d="$1" seen="$2" p i; shift 2
    (cd "$d" && exec "${OWENV[@]}" E2E_STUB_MODE=done E2E_STUB_SLEEP=60 bash "$ROOT/bin/loki" "$@" </dev/null > "$OW/stop.out" 2>&1) & p=$!
    for i in $(seq 1 600); do grep -qs 'export function multiply' $seen && break; kill -0 "$p" 2>/dev/null || break; sleep 0.1; done
    ${OW_STOP:-kill -TERM "$p"} 2>/dev/null; for i in $(seq 1 300); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$p" 2>/dev/null && { kill -KILL "$p" 2>/dev/null; bad "one way in: the stopped start did not end within 30s"; }
    wait "$p"; RC=$?; OUT="$(cat "$OW/stop.out")"
}
ow_settle() { # the folder's background deep verify ended: wait for the pids the runs recorded, nothing is killed
    local f p i; for f in "$1"/.loki/runs/e10-*/events.jsonl; do for p in $(sed -n 's/.*"type":"deep.started".*"pid":\([0-9]*\).*/\1/p' "$f" 2>/dev/null); do for i in $(seq 1 900); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done; done; done
}
ow_rec() { # ow_rec [home]: attempts with how each ended | open pull request | cost measured runs, from the stored work record of issue 7
    (cd "$ROOT/loki-ts" && HOME="${1:-$OW/home}" R="$OWREC" bun --no-env-file --config=/dev/null -e 'const m = await import("./src/util/work_record.ts"); const w = m.loadWorkRecord(process.env.R, m.workRefOf({ issueRef: "acme/one#7" })); console.log(w.attempts.map((a) => a.ended).join(","), w.pr?.url ?? "none");' 2>&1)
}
ow_show() { printf '%s\n' "$OUT" | tail -14 | cut -c1-260 | sed 's/^/    | /'; }

# OW1
ow_stop "$OWR" "$OWR/calc.ts" start acme/one#7; OW1="$(ls "$OWR/.loki/runs" | grep '^e10-')"; OW1_RC="$RC"; [ "$OW1_RC" != 0 ] && [ "$(ow_rec)" = "stopped none" ] && [ -z "$(git --git-dir "$OW/origin.git" for-each-ref refs/loki/ refs/heads/loki/)" ] \
    && ok "one way in OW1: a stopped start leaves its record (stopped), no claim and no branch on origin" || { bad "one way in OW1 stop: rc $OW1_RC, record '$(ow_rec)', refs $(git --git-dir "$OW/origin.git" for-each-ref | tr '\n' ' ')"; ow_show; }
# OW9: the same stopped run, first with what keeps it from going on now
printf '{"action":"cancel","ts":1}' > "$OWR/.loki/runs/$OW1/control-request.json"; : > "$OWR/notes.txt"; : > "$OW/stub.log"
ow "$OWR" start acme/one#7; OW9A="$RC $(grep -c '1 uncommitted or untracked file(s)' <<< "$OUT") $(grep -c 'Next: ' <<< "$OUT")"; rm -f "$OWR/notes.txt"; : > "$OW/noclaim"; OW9_OUT="$OUT"
ow "$OWR" start acme/one#7; OW9B="$RC $(grep -c 'could not be reserved on origin' <<< "$OUT") $(grep -c 'Next: ' <<< "$OUT")"; rm -f "$OW/noclaim"
[ "$OW9A" = "2 1 1" ] && [ "$OW9B" = "2 1 1" ] && grep -q 'Next: clear what the line above names, then loki start acme/one#7 again' <<< "$OW9_OUT" && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OWR/.loki/runs" | grep '^e10-')" = "$OW1" ] \
    && ok "one way in OW9: a stopped run that cannot go on right now ends the start with the reason and one next step, and no new run begins" || { bad "one way in OW9: untracked file '$OW9A', refused claim '$OW9B', sessions $(wc -l < "$OW/stub.log"), runs $(ls "$OWR/.loki/runs" | tr '\n' ' ')"; printf '%s\n' "$OW9_OUT" | tail -6 | cut -c1-240 | sed 's/^/    | /'; ow_show; }
ow "$OWR" start acme/one#7
OW1E="$(python3 -I -c 'import json,sys; e=[json.loads(l) for l in open(sys.argv[1])]; print(sum(1 for x in e if x["type"]=="stage.completed" and x["stage"]=="intake"), [x["data"]["step"] for x in e if x["type"]=="work.step"], [x["data"]["ended"] for x in e if x["type"]=="outcome"])' "$OWR/.loki/runs/$OW1/events.jsonl" 2>&1)"
[ "$RC" = 0 ] && [ "$(ls "$OWR/.loki/runs" | grep '^e10-')" = "$OW1" ] && [ "$OW1E" = "1 ['start'] ['stopped', 'finished']" ] && [ "$(ls "$OW/prs")" = 8 ] && [ "$(sed -n 1p "$OW/prs/8")" = "loki/$OW1" ] && [ "$(ow_rec)" = "finished https://github.com/acme/one/pull/8" ] \
    && grep -q '^loki: This issue so far: 1 run, ' <<< "$OUT" && grep -q "^loki: Going on with run $OW1 after its [0-9]* settled steps\. To start over instead: loki start acme/one#7 --fresh$" <<< "$OUT" && grep -q '^PR: *https://github.com/acme/one/pull/8' <<< "$OUT" \
    && ok "one way in OW1: the next start goes on with the same run, its intake not done again, opens the pull request and says what the issue has cost" \
    || { bad "one way in OW1: rc $RC, runs $(ls "$OWR/.loki/runs" | tr '\n' ' '), events $OW1E, pull requests $(ls "$OW/prs" | tr '\n' ' '), record '$(ow_rec)'"; ow_show; }
[ "$(git --git-dir "$OW/origin.git" log --format=%an "main..loki/$OW1" 2>/dev/null | sort -u)" = e2e ] && [ -z "$(git --git-dir "$OW/origin.git" for-each-ref refs/loki/)" ] \
    && ok "one way in OW1: the pull request holds no commit of Loki's own, and the claim went away with the run" || bad "one way in OW1: $(git --git-dir "$OW/origin.git" log --format='%an %s' "main..loki/$OW1" 2>&1 | tr '\n' '|'); $(git --git-dir "$OW/origin.git" for-each-ref refs/loki/)"
ow_settle "$OWR"

# OW2
: > "$OW/stub.log"; ow "$OWR" start acme/one#7
[ "$RC" = 0 ] && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OWR/.loki/runs" | grep -c '^e10-')" = 1 ] && grep -q '^loki: Nothing is left for Loki to do; https://github.com/acme/one/pull/8 waits for your review\.$' <<< "$OUT" && [ "$(grep -c '^  Next: ' <<< "$OUT")" = 1 ] \
    && ok "one way in OW2: with its pull request open and nothing left, a start ends with 0, one sentence and one next step, and starts no session" || { bad "one way in OW2: rc $RC, sessions $(wc -l < "$OW/stub.log")"; ow_show; }

# OW8
sed -i.bak '3s/OPEN/CLOSED/' "$OW/prs/8"; mv "$OW/prs/8.bak" "$OW/pr8"; : > "$OW/noread"; : > "$OW/stub.log"; ow "$OWR" start acme/one#7; OW8_OUT="$OUT"; OW8_RC="$RC"; rm -f "$OW/noread"; mv "$OW/pr8" "$OW/prs/8"; sed -i.bak '3s/OPEN/MERGED/' "$OW/prs/8" && mv "$OW/prs/8.bak" "$OW/pr8.open"; ow "$OWR" start acme/one#7
[ "$OW8_RC" = 2 ] && grep -q '^loki: could not read what became of https://github.com/acme/one/pull/8, so nothing was started\. ' <<< "$OW8_OUT" && [ "$RC" = 0 ] && grep -q '^loki: https://github.com/acme/one/pull/8 already merged this on 2099-01-02\.$' <<< "$OUT" && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OWR/.loki/runs" | grep -c '^e10-')" = 1 ] \
    && ok "one way in OW8: a merged pull request ends the start with 0, and one whose state cannot be read stops it; neither builds again" || { bad "one way in OW8: unread rc $OW8_RC, merged rc $RC, sessions $(wc -l < "$OW/stub.log")"; printf '%s\n' "$OW8_OUT" | tail -3 | cut -c1-240 | sed 's/^/    | /'; ow_show; }
mv "$OW/pr8.open" "$OW/prs/8"

# OW3: stopped in the middle, and gone on with by a plain start
git -C "$OWR" checkout -q main; ow_stop "$OWR" "$OWR/calc.ts" start acme/one#7 --fresh; OW3="$(ls "$OWR/.loki/runs" | grep '^e10-' | tail -1)"; OW3S="$(sed -n 3p "$OW/prs/8") $(grep -c 'this replaces https://github.com/acme/one/pull/8, which will be closed' <<< "$OUT")"; ow "$OWR" start acme/one#7
[ "$RC" = 0 ] && [ "$OW3" != "$OW1" ] && [ "$OW3S" = "OPEN 1" ] && [ "$(ls "$OWR/.loki/runs" | grep '^e10-' | tail -1)" = "$OW3" ] && [ "$(sed -n 3p "$OW/prs/8")" = CLOSED ] && [ "$(sed -n 1p "$OW/prs/9")" = "loki/$OW3" ] && grep -q '^loki: Closed https://github.com/acme/one/pull/8; https://github.com/acme/one/pull/9 replaces it$' <<< "$OUT" \
    && ok "one way in OW3: --fresh builds anew and closes the pull request it replaces, also when it was stopped and gone on with in between" || { bad "one way in OW3: rc $RC, run $OW3, at the stop '$OW3S', states $(sed -n 3p "$OW"/prs/* | tr '\n' ' ')"; ow_show; }
ow_settle "$OWR"

# OW5: what the last attempt left open is in its receipt on this machine; the stored work record is taken away, so it is built again from the runs
python3 -I - "$OWREC/work" "$OWR/.loki/runs/$OW3" "$OWREC/runs/$OW3" <<'PY'
import json, os, sys
for f in os.listdir(sys.argv[1]): os.remove(os.path.join(sys.argv[1], f))
for d in sys.argv[2:]:  # the stored result of the last attempt: one check that did not run
    p = os.path.join(d, "receipt.json"); r = json.load(open(p)); r["verdict"] = "NOT_PROVEN"; r["not_proven"] = ["not run: bun:calc.test.ts"]; r["held_by"] = [{"kind": "check not run", "detail": "bun:calc.test.ts"}]; json.dump(r, open(p, "w"))
    e = os.path.join(d, "events.jsonl"); t = open(e).read().replace('"verdict":"VERIFIED"', '"verdict":"NOT_PROVEN"'); open(e, "w").write(t)
    if os.path.exists(os.path.join(d, "result.json")): os.remove(os.path.join(d, "result.json"))  # worked out again from the receipt
PY
OW5_WAS="$(git --git-dir "$OW/origin.git" rev-parse "refs/heads/loki/$OW3")"; ow "$OWR" start acme/one#7; OW5="$(ls "$OWR/.loki/runs" | grep '^e10-' | tail -1)"
[ "$OW5" != "$OW3" ] && [ "$(ls "$OW/prs" | sort -n | tr '\n' ' ')" = "8 9 " ] && grep -q "^loki: Going on with https://github.com/acme/one/pull/9: 1 open item\. To start over instead: " <<< "$OUT" \
    && [ "$(python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); print(c["branch"], len(c["holds"]))' "$OWR/.loki/runs/$OW5/continue.json" 2>&1)" = "loki/$OW3 1" ] && git --git-dir "$OW/origin.git" merge-base --is-ancestor "$OW5_WAS" "refs/heads/loki/$OW3" \
    && ok "one way in OW5: a ready pull request with something open is gone on with, on its own branch, and no second one opens" || { bad "one way in OW5: rc $RC, run $OW5, pull requests $(ls "$OW/prs" | tr '\n' ' ')"; ow_show; }
ow_settle "$OWR"

# OW4
rm -f "$OW"/prs/*; mkdir -p "$OW/home4"; OWREC4="$OW/home4/.loki/repos/github.com/acme/one"; OWENV+=(HOME="$OW/home4")
ow_stop "$OW/nowhere" "$OWREC4/worktrees/e10-*/calc.ts" start acme/one#7; OW4="$(ls "$OWREC4/worktrees" 2>/dev/null)"
ow "$OW/nowhere" start acme/one#7; for i in $(seq 1 900); do [ -e "$OWREC4/worktrees/$OW4" ] || break; sleep 0.1; done
[ -n "$OW4" ] && [ "$RC" = 0 ] && grep -q "^loki: Going on with run $OW4 after its [0-9]* settled steps" <<< "$OUT" && [ -z "$(ls "$OWREC4/worktrees")" ] && [ "$(ls "$OWREC4/runs")" = "$OW4" ] && [ "$(sed -n 1p "$OW/prs/8")" = "loki/$OW4" ] \
    && ok "one way in OW4: a run stopped in Loki's own worktree is found from any folder, goes on there, and its worktree is removed once its pull request is open" || { bad "one way in OW4: rc $RC, worktree '$OW4', now $(ls "$OWREC4/worktrees" 2>&1 | tr '\n' ' '), runs $(ls "$OWREC4/runs" 2>&1 | tr '\n' ' ')"; ow_show; }

# OW6
rm -f "$OW"/prs/*; mkdir -p "$OW/home6"; OWENV+=(HOME="$OW/home6"); git clone -q "$OW/origin.git" "$OW/repo6"; git -C "$OW/repo6" remote set-url origin https://github.com/acme/one.git
ow6() { OUT="$(cd "$OW/repo6" && "${OWENV[@]}" E2E_STUB_MODE=done ${TO[@]+"${TO[@]}"} bun "$ROOT/loki-ts/dist/loki.js" engine10 resume "$@" </dev/null 2>&1)"; RC=$?; }
ow6; OW6N="$RC"; ow_stop "$OW/repo6" "$OW/repo6/calc.ts" start acme/one#7; OW6="$(ls "$OW/repo6/.loki/runs" | grep '^e10-')"; ow6
[ "$OW6N" != 0 ] && [ "$RC" = 0 ] && grep -q "^loki: Going on with run $OW6 after its [0-9]* settled steps\. To start over instead: loki start acme/one#7 --fresh$" <<< "$OUT" && grep -q '^PR: *https://github.com/acme/one/pull/8' <<< "$OUT" && [ "$(ls "$OW/repo6/.loki/runs" | grep '^e10-')" = "$OW6" ] \
    && ok "one way in OW6: loki resume goes on with the stopped run; with none it does not end with 0" || { bad "one way in OW6: with none rc $OW6N, then rc $RC, run $OW6"; ow_show; }
ow_settle "$OW/repo6"

# OW7: origin refuses the branch, so a finished run has no pull request; the next start opens it from the same run, with no session
OWENV+=(HOME="$OW/home7"); mkdir -p "$OW/home7"; rm -f "$OW"/prs/*; git clone -q "$OW/origin.git" "$OW/repo7"; git -C "$OW/repo7" remote set-url origin https://github.com/acme/one.git
: > "$OW/reject"
ow "$OW/repo7" start acme/one#7; OW7="$(ls "$OW/repo7/.loki/runs" | grep '^e10-')"; OW7_PRS="$(ls "$OW/prs" | wc -l | tr -d ' ')"; rm -f "$OW/reject"; : > "$OW/stub.log"; ow "$OW/repo7" start acme/one#7
[ "$OW7_PRS" = 0 ] && [ "$RC" = 0 ] && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OW/repo7/.loki/runs" | grep '^e10-')" = "$OW7" ] && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$OW7" ] && [ "$(OWREC="$OW/home7/.loki/repos/github.com/acme/one" ow_rec "$OW/home7")" = "finished https://github.com/acme/one/pull/8" ] \
    && ok "one way in OW7: a finished run whose pull request could not be opened is not built again: the next start opens it, with no session, and the record has it" || { bad "one way in OW7: first $OW7_PRS pull requests, then rc $RC, sessions $(wc -l < "$OW/stub.log"), runs $(ls "$OW/repo7/.loki/runs" | tr '\n' ' '), record '$(OWREC="$OW/home7/.loki/repos/github.com/acme/one" ow_rec "$OW/home7")'"; ow_show; }
ow_settle "$OW/repo7"
: > "$OW/reject"; git -C "$OW/repo7" checkout -q main; ow "$OW/repo7" start acme/one#7 --fresh; OW7B="$(ls "$OW/repo7/.loki/runs" | grep '^e10-' | tail -1)"; rm -f "$OW/reject"; : > "$OW/stub.log"; ow "$OW/repo7" start acme/one#7
[ "$RC" = 0 ] && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OW/repo7/.loki/runs" | grep '^e10-' | tail -1)" = "$OW7B" ] && [ "$(sed -n 1p "$OW/prs/9" 2>/dev/null)" = "loki/$OW7B" ] && [ "$(sed -n 3p "$OW/prs/8")" = CLOSED ] && grep -q '^loki: Closed https://github.com/acme/one/pull/8; https://github.com/acme/one/pull/9 replaces it$' <<< "$OUT" \
    && ok "one way in OW7: with an older pull request open, the newer finished run is published all the same, and the one it replaces is closed" || { bad "one way in OW7 with an older one open: rc $RC, sessions $(wc -l < "$OW/stub.log"), states $(sed -n 3p "$OW"/prs/* | tr '\n' ' ')"; ow_show; }
ow_settle "$OW/repo7"

ow_new() { # ow_new <n>: a home and a checkout of its own, and no pull request yet -> OWN
    rm -f "$OW"/prs/*; mkdir -p "$OW/home$1"; OWENV+=(HOME="$OW/home$1"); OWN="$OW/repo$1"; git clone -q "$OW/origin.git" "$OWN"; git -C "$OWN" remote set-url origin https://github.com/acme/one.git
}
ow_runs() { ls "$1/.loki/runs" 2>/dev/null | grep '^e10-'; }
# OW10
ow_new 10; OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_MEASURED_LABELS=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/one#7 </dev/null 2>&1)"; OW10_RC=$?; OW10="$(ow_runs "$OWN")"; ow "$OWN" start acme/one#7; OW10W="$OW10_RC $RC $(grep -c "^loki: Run $OW10 waits for your answer: " <<< "$OUT")"
ow "$OWN" answer "$OW10" --text "do not round"; OW10A="$RC $(sed -n 2p "$OW/prs/8") $(git --git-dir "$OW/origin.git" show "loki/$OW10:calc.ts" | grep -c 'return a \* b')"; OW10_OUT="$OUT"; ow_settle "$OWN"; : > "$OW/stub.log"; ow "$OWN" start acme/one#7
[ "$OW10W" = "4 2 1" ] && [ "$OW10A" = "0 false 1" ] && grep -q '^PR: *https://github.com/acme/one/pull/8' <<< "$OW10_OUT" && [ "$RC" = 0 ] && [ ! -s "$OW/stub.log" ] && [ "$(ow_runs "$OWN")" = "$OW10" ] && grep -q '^loki: Nothing is left for Loki to do; https://github.com/acme/one/pull/8 waits for your review\.$' <<< "$OUT" \
    && ok "one way in OW10: a blocked run waits for its answer, and once it was answered its pull request holds the answered work, ready for review, and the next start reads its result" || { bad "one way in OW10: waited '$OW10W', answered '$OW10A', then rc $RC, runs $(ow_runs "$OWN" | tr '\n' ' ')"; printf '%s\n' "$OW10_OUT" | tail -8 | cut -c1-240 | sed 's/^/    | /'; ow_show; }

# OW11
ow_new 11; OW11A="$OWN"; ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; OW11="$(ow_runs "$OWN")"; ow_new 11b; ow "$OWN" start acme/one#7; OW11B="$RC $(sed -n 3p "$OW/prs/8" 2>/dev/null)"; ow_settle "$OWN"
OWENV+=(HOME="$OW/home11"); : > "$OW/stub.log"; ow "$OW11A" start acme/one#7
[ "$OW11B" = "0 OPEN" ] && [ "$RC" = 0 ] && [ "$(ls "$OW/prs")" = 8 ] && [ ! -s "$OW/stub.log" ] && [ "$(ow_runs "$OW11A")" = "$OW11" ] && grep -q '^loki: Nothing is left for Loki to do; https://github.com/acme/one/pull/8 waits for your review\.$' <<< "$OUT" \
    && ok "one way in OW11: a verified pull request that a colleague opened since, read with no receipt comment, ends the start; the older stopped run opens no second one and nothing is spent" || { bad "one way in OW11: colleague '$OW11B', then rc $RC, pull requests $(ls "$OW/prs" | tr '\n' ' '), sessions $(wc -l < "$OW/stub.log")"; ow_show; }

# OW12
ow_new 12; ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; OW12="$(ow_runs "$OWN")"; printf 'Add multiply(a, b) to calc.ts, for whole numbers only.' > "$OW/issue.txt"; git -C "$OWN" checkout -qf main; ow "$OWN" start acme/one#7; OW12B="$(ow_runs "$OWN" | tail -1)"; printf 'Add multiply(a, b) to calc.ts.' > "$OW/issue.txt"
[ "$OW12B" != "$OW12" ] && grep -q "^loki: The issue changed after run $OW12 read it, so a new run starts from what it asks now$" <<< "$OUT" && grep -q 'for whole numbers only' "$OWN/.loki/runs/$OW12B/events.jsonl" && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$OW12B" ] \
    && ok "one way in OW12: an issue edited while its run was stopped is built to its new text, in a new run, and the start says so" || { bad "one way in OW12: rc $RC, runs $(ow_runs "$OWN" | tr '\n' ' ')"; ow_show; }
ow_settle "$OWN"

# OW13
ow_new 13; ow_take() { OW13_T="$(cd "$OWN" && "${OWENV[@]}" bash "$ROOT/bin/loki" claim --takeover 7 --yes </dev/null 2>&1)"; OW13_RC=$?; }; OW_STOP=ow_take ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; OW13="$(ow_runs "$OWN")"; OW13R="$(git --git-dir "$OW/origin.git" for-each-ref refs/loki/)"; ow "$OWN" start acme/one#7
[ "$OW13_RC" = 0 ] && grep -q '^Issue #7 is free\. Next: loki start acme/one#7$' <<< "$OW13_T" && [ -z "$OW13R" ] && [ "$RC" = 0 ] && [ "$(ow_runs "$OWN")" = "$OW13" ] && grep -q "^loki: Going on with run $OW13 after its " <<< "$OUT" && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$OW13" ] \
    && ok "one way in OW13: loki claim --takeover stops the run on this machine, says the issue is free once it is, and the next start goes on from what that run did" || { bad "one way in OW13: takeover rc $OW13_RC '$OW13_T', claims '$OW13R', then rc $RC"; ow_show; }
ow_settle "$OWN"

# OW-WT. The legs above pin the checkout; these use the default, a worktree of the run's own (13.1.0, #229), and type every command in the checkout, as a person does. The run is read
# where it works (<home>/.loki/repos/github.com/acme/one), and the checkout stays on main with its files as they were. Plants: cli.ts followRun returns at once (resume and answer
# find no run); autonomy/loki cmd_stop and cmd_resume do not follow the run (both say "No .loki directory found"); issues_run.ts finishManaged keeps no worktree for SPEC_CONFLICT (the
# answer finds no run); supervisor.ts settleIsolation defaults to none (no worktree is made and the checkout's own calc.ts changes).
OWENV_NONE=("${OWENV[@]}"); OWENV=(env -u LOKI_ISOLATION)
for i in "${OWENV_NONE[@]:1}"; do [ "$i" = LOKI_ISOLATION=none ] || OWENV+=("$i"); done
dw_new() { ow_new "$1"; DWREC="$OW/home$1/.loki/repos/github.com/acme/one"; }
dw_runs() { ls "$DWREC/runs" 2>/dev/null | grep '^e10-' | tr '\n' ' ' | sed 's/ $//'; }
dw_own() { [ "$(git -C "$OWN" rev-parse --abbrev-ref HEAD)" = main ] && [ -z "$(git -C "$OWN" status --porcelain -- calc.ts calc.test.ts)" ] && [ -z "$(ow_runs "$OWN")" ] && echo same || echo changed; }
dw_loki() { DW_OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=done ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$@" </dev/null 2>&1)"; DW_RC=$?; }
dw_settle() { local p i; for p in $(sed -n 's/.*"type":"deep.started".*"pid":\([0-9]*\).*/\1/p' "$DWREC"/runs/e10-*/events.jsonl 2>/dev/null); do for i in $(seq 1 900); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done; done; }
# start, stop, start again
dw_new wt1; dw_asked() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["action"])' "$(echo "$DWREC"/worktrees/e10-*/.loki/runs/e10-*/control-request.json)" 2>&1; }
dw_stop() { dw_loki pause; DW1P="$DW_RC $(dw_asked)"; dw_loki cancel; DW1P="$DW1P $DW_RC $(dw_asked)"; dw_loki stop; }; OW_STOP=dw_stop ow_stop "$OWN" "$DWREC/worktrees/e10-*/calc.ts" start acme/one#7; DW1="$(dw_runs)"; DW1S="$DW_RC $([ "$RC" != 0 ] && echo ended) $(dw_own) $(OWREC="$DWREC" ow_rec "$OW/homewt1")"; DW1_OUT="$DW_OUT"; ow "$OWN" start acme/one#7; dw_settle
[[ "$DW1" == e10-* && "$DW1" != *" "* ]] && [ "$DW1P" = "0 pause 0 cancel" ] && [ "$DW1S" = "0 ended same stopped none" ] && [ "$RC" = 0 ] && [ "$(dw_runs)" = "$DW1" ] && grep -q "^loki: Going on with run $DW1 after its [0-9]* settled steps" <<< "$OUT" && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$DW1" ] && [ "$(dw_own)" = same ] \
    && ok "one way in, own worktree: loki pause, cancel and stop typed in the checkout reach the run that works in its worktree, stop ends it, and the next start goes on with it and opens its pull request; the checkout never changes" || { bad "one way in, own worktree, stop: asked '$DW1P', stopped '$DW1S' (run '$DW1'), then rc $RC, runs '$(dw_runs)', checkout $(dw_own)"; printf '%s\n' "$DW1_OUT" | tail -4 | cut -c1-240 | sed 's/^/    | /'; ow_show; }
# resume
dw_new wt2; ow_stop "$OWN" "$DWREC/worktrees/e10-*/calc.ts" start acme/one#7; DW2="$(dw_runs)"; dw_loki resume; dw_settle
[[ "$DW2" == e10-* && "$DW2" != *" "* ]] && [ "$DW_RC" = 0 ] && [ "$(dw_runs)" = "$DW2" ] && grep -q "^loki: Going on with run $DW2 after its [0-9]* settled steps" <<< "$DW_OUT" && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$DW2" ] && [ "$(dw_own)" = same ] \
    && ok "one way in, own worktree: loki resume typed in the checkout goes on with the stopped run in its worktree and opens its pull request" || { bad "one way in, own worktree, resume: rc $DW_RC, run '$DW2', runs '$(dw_runs)', checkout $(dw_own)"; OUT="$DW_OUT"; ow_show; }
# takeover
dw_new wt3; dw_take() { dw_loki claim --takeover 7 --yes; }; OW_STOP=dw_take ow_stop "$OWN" "$DWREC/worktrees/e10-*/calc.ts" start acme/one#7; DW3="$(dw_runs)"; DW3T="$DW_RC $(grep -c '^Issue #7 is free\. Next: loki start acme/one#7$' <<< "$DW_OUT") [$(git --git-dir "$OW/origin.git" for-each-ref refs/loki/)]"; ow "$OWN" start acme/one#7; dw_settle
[[ "$DW3" == e10-* && "$DW3" != *" "* ]] && [ "$DW3T" = "0 1 []" ] && [ "$RC" = 0 ] && [ "$(dw_runs)" = "$DW3" ] && grep -q "^loki: Going on with run $DW3 after its " <<< "$OUT" && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$DW3" ] \
    && ok "one way in, own worktree: loki claim --takeover stops the run in its worktree and frees the issue, and the next start goes on with it" || { bad "one way in, own worktree, takeover: '$DW3T', then rc $RC, run '$DW3', runs '$(dw_runs)'"; printf '%s\n' "$DW_OUT" | tail -4 | cut -c1-240 | sed 's/^/    | /'; ow_show; }
# answer
dw_new wt4; OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_MEASURED_LABELS=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/one#7 </dev/null 2>&1)"; DW4R=$?; DW4="$(dw_runs)"; dw_loki answer "$DW4" --text "do not round"; dw_settle; : > "$OW/stub.log"; ow "$OWN" start acme/one#7
[[ "$DW4" == e10-* && "$DW4" != *" "* ]] && [ "$DW4R $DW_RC $RC" = "4 0 0" ] && [ ! -s "$OW/stub.log" ] && grep -q '^loki: Nothing is left for Loki to do; https://github.com/acme/one/pull/8 waits for your review\.$' <<< "$OUT" && [ "$(dw_runs)" = "$DW4" ] && grep -q '^PR: *https://github.com/acme/one/pull/8' <<< "$DW_OUT" && [ "$(sed -n 2p "$OW/prs/8" 2>/dev/null)" = false ] && [ "$(git --git-dir "$OW/origin.git" show "loki/$DW4:calc.ts" 2>/dev/null | grep -c 'return a \* b')" = 1 ] && [ "$(dw_own)" = same ] \
    && ok "one way in, own worktree: an answer typed in the checkout reaches the run that waits in its worktree, its pull request holds the answered work, and the next start reads its result" || { bad "one way in, own worktree, answer: start $DW4R, answer $DW_RC, run '$DW4', checkout $(dw_own)"; OUT="$DW_OUT"; ow_show; }
# publish: the command the end of a run names when its pull request was not opened is typed in the checkout. Plant: cli.ts followRun without its --resume line ("no stopped run", exit 3)
dw_new wt5; : > "$OW/reject"; ow "$OWN" start acme/one#7; DW5="$(basename "$(echo "$DWREC"/worktrees/e10-*)")"; DW5S="$(grep -c "open its pull request: loki start --resume $DW5\$" <<< "$OUT") $(grep -c '"question":' "$DWREC/worktrees/$DW5/.loki/runs/$DW5/result.json") $(ls "$OW/prs" | wc -l | tr -d ' ')"; rm -f "$OW/reject"; : > "$OW/stub.log"; dw_loki start --resume "$DW5"
[[ "$DW5" == e10-* ]] && [ "$DW5S" = "1 0 0" ] && [ "$DW_RC" = 0 ] && [ ! -s "$OW/stub.log" ] && [ "$(sed -n 1p "$OW/prs/8" 2>/dev/null)" = "loki/$DW5" ] && [ "$(dw_own)" = same ] \
    && ok "one way in, own worktree: the named command, typed in the checkout, opens the pull request of a finished run from its worktree and builds nothing; the result asks nothing about it" || { bad "one way in, own worktree, publish: '$DW5S', then rc $DW_RC, run '$DW5', checkout $(dw_own)"; OUT="$DW_OUT"; ow_show; }
# update: main moves after the pull request opened, by work of its own with a test of its own; the update is a run in a worktree of its own, so its receipt is in the repository's record and
# not in the checkout. Plants: pr_lessons.ts runFolder looks in the checkout only (its receipt reads UNREADABLE and nothing is pushed); targetOnly returns null (the run ended NOT_PROVEN)
dw_new wt6; ow "$OWN" start acme/one#7; dw_settle; DW6B="$(sed -n 1p "$OW/prs/8")"; DW6A="$(git --git-dir "$OW/origin.git" rev-parse "$DW6B")"
git clone -q "$OW/origin.git" "$OW/mover"; printf 'export const twice = (n: number): number => n * 2;\n' > "$OW/mover/twice.ts"; printf 'import { expect, test } from "bun:test";\nimport { twice } from "./twice";\ntest("twice", () => { expect(twice(2)).toBe(4); });\n' > "$OW/mover/twice.test.ts"
git -C "$OW/mover" add twice.ts twice.test.ts; git -C "$OW/mover" -c user.name=ann -c user.email=ann@example.invalid commit -qm "main moves"; git -C "$OW/mover" push -q origin main; DW6M="$(git --git-dir "$OW/origin.git" rev-parse main)"
OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=merge LOKI_WATCH_DIR="$OW/watchwt6" LOKI_PR_RESPOND_CMD= ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" address acme/one#8 --watch --once --update --post </dev/null 2>&1)"; DW6R=$?; DW6T="$(git --git-dir "$OW/origin.git" rev-parse "$DW6B")"
[ "$DW6R" = 0 ] && [ "$(git --git-dir "$OW/origin.git" rev-list --parents -n 1 "$DW6B")" = "$DW6T $DW6A $DW6M" ] && [ -z "$(ow_runs "$OWN")" ] && grep -q "^loki: Updated on main at ${DW6M:0:12}\. Checked again: " <<< "$OUT" && grep -q "receipt e10-[^ ]* for head ${DW6T:0:12}" <<< "$OUT" \
    && ok "one way in, own worktree: a pull request behind main is updated by a run whose receipt is in the repository's record, with one merge commit and a sentence that names the receipt" || { bad "one way in, own worktree, update: rc $DW6R, branch ${DW6A:0:12} to ${DW6T:0:12}, main ${DW6M:0:12}"; ow_show; }
git --git-dir "$OW/origin.git" update-ref refs/heads/main "$(git --git-dir "$OW/origin.git" rev-parse main~1)"
OWENV=("${OWENV_NONE[@]}")

# The joins: the pull request is read before anything is decided, what came in on it is worked on by the same start, and a moved base is measured.
#   JW1 a check that still runs: the start says so, ends with 2 and starts nothing (plant: work_record.ts workItems keeps "unread")
#   JW2 a review comment and a red check on a pull request whose own work is done: the same start works on both and answers them; what is left needs a
#       person, so it ends with 6 and the next start waits for that person (plant: takeStep reads loadWorkRecord in place of followPr)
#   JW3 main moved while the run was stopped: it is merged in before the run goes on, and the receipt and the pull request rest on the new base (plant:
#       supervisor.ts goOnHere drops resumeBaseSync: the receipt names the old base)
#   JW4 a blocked run whose pull request was merged meanwhile: the answer builds nothing (plant: goOnHere drops followed)
ow_new 14; ow "$OWN" start acme/one#7; JW_RUN="$(ow_runs "$OWN")"; ow_settle "$OWN"; : > "$OW/stub.log"
echo '{"check_runs":[{"id":1,"name":"ci","status":"in_progress","conclusion":null}]}' > "$OW/checks.json"; ow "$OWN" start acme/one#7
[ "$RC" = 2 ] && grep -q '^loki: Loki could not tell yet what is open on the pull request: a check is still running (https://github.com/acme/one/pull/8), so nothing was started\.$' <<< "$OUT" && grep -q '^  Next: start again when its checks have ended$' <<< "$OUT" && [ ! -s "$OW/stub.log" ] && [ "$(ow_runs "$OWN")" = "$JW_RUN" ] \
    && ok "joins JW1: with a check still running on the pull request, a start says so and starts nothing" || { bad "joins JW1: rc $RC, sessions $(wc -l < "$OW/stub.log")"; ow_show; }
echo '{"check_runs":[{"id":1,"name":"ci","status":"completed","conclusion":"failure","output":{"title":"2 tests fail"}}]}' > "$OW/checks.json"
echo '[{"id":501,"body":"Please round the result.","path":"calc.ts","line":5,"user":{"login":"ann"},"html_url":"https://github.com/acme/one/pull/8#r501"}]' > "$OW/threads.json"
printf '#!/bin/sh\necho "$1" >> "%s/fixes.log"\necho "{\\"run_id\\":\\"e10-20260101T000000Z-0000\\",\\"outcome\\":\\"NOT_PROVEN\\"}"\n' "$OW" > "$OW/fixer.sh"; chmod +x "$OW/fixer.sh"; OWENV+=(LOKI_PR_RESPOND_CMD="$OW/fixer.sh" LOKI_WATCH_DIR="$OW/watch"); : > "$OW/gh.log"
ow "$OWN" start acme/one#7; JW2="$RC $(grep -c 'Please round the result' "$OW/fixes.log") $(grep -c 'A check fails on the head commit' "$OW/fixes.log") $(grep -c 'pulls/8/comments/501/replies' "$OW/gh.log")"; JW2_OUT="$OUT"; JW2_RUNS="$(ow_runs "$OWN")"
[ "$JW2" = "6 1 1 1" ] && [ "$JW2_RUNS" = "$JW_RUN" ] && grep -q '^loki: Going on with https://github.com/acme/one/pull/8: 2 open items\. ' <<< "$JW2_OUT" && grep -q '^loki:   ann asked on calc.ts: Please round the result\.$' <<< "$JW2_OUT" && [ "$(ls "$OW/prs")" = 8 ] \
    && ok "joins JW2: the same start works on a review comment and a red check, one fix each, and answers on the pull request" || { bad "joins JW2: '$JW2' (want 6 1 1 1), runs $(tr '\n' ' ' <<< "$JW2_RUNS")"; printf '%s\n' "$JW2_OUT" | tail -14 | cut -c1-260 | sed 's/^/    | /'; }
rm -f "$OW/checks.json"; rm -f "$OW/fixes.log"; ow "$OWN" start acme/one#7
[ "$RC" = 2 ] && grep -q '^loki: https://github.com/acme/one/pull/8 waits for you: ann asked on calc.ts: Please round the result\. (Loki tried and could not fix it)' <<< "$OUT" && [ ! -f "$OW/fixes.log" ] \
    && ok "joins JW2: what Loki could not fix there waits for the person at the next start, and is not tried again" || { bad "joins JW2 next start: rc $RC, fixes $(cat "$OW/fixes.log" 2>/dev/null | wc -l)"; ow_show; }
rm -f "$OW/threads.json"

ow_new 15; ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; JW3="$(ow_runs "$OWN")"; git clone -q "$OW/origin.git" "$OW/jw3-mover" || { bad "JW3 could not clone the new main checkout"; finish; }; echo moved > "$OW/jw3-mover/NEWS.txt"; git -C "$OW/jw3-mover" add NEWS.txt; git -C "$OW/jw3-mover" -c user.name=ann -c user.email=ann@example.invalid commit -q -m "news"; git -C "$OW/jw3-mover" push -q origin main; JW3_TIP="$(git --git-dir "$OW/origin.git" rev-parse main)"
ow "$OWN" start acme/one#7
[ "$RC" = 0 ] && [ "$(ow_runs "$OWN")" = "$JW3" ] && grep -q '^loki: main moved since this run started; merged in, and everything is checked again on it$' <<< "$OUT" && [ "$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["base_sha"], r["verdict"])' "$OWN/.loki/runs/$JW3/receipt.json" 2>&1)" = "$JW3_TIP VERIFIED" ] \
    && [ "$(git --git-dir "$OW/origin.git" diff --name-only "main...loki/$JW3" | sort | tr '\n' ' ')" = "calc.ts " ] && ok "joins JW3: main moved while a run was stopped, so it is merged in first, and the label and the pull request rest on the new base" \
    || { bad "joins JW3: rc $RC, base and verdict $(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["base_sha"][:12], r["verdict"])' "$OWN/.loki/runs/$JW3/receipt.json" 2>&1), main ${JW3_TIP:0:12}, files $(git --git-dir "$OW/origin.git" diff --name-only "main...loki/$JW3" 2>&1 | tr '\n' ' ')"; ow_show; }
ow_settle "$OWN"

ow_new 16; OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_MEASURED_LABELS=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/one#7 </dev/null 2>&1)"; JW4="$(ow_runs "$OWN")"; sed -i.bak '3s/OPEN/MERGED/' "$OW/prs/8"; rm -f "$OW/prs/8.bak"; : > "$OW/stub.log"; ow "$OWN" answer "$JW4" --text "do not round"
grep -q '^loki: https://github.com/acme/one/pull/8 was merged on 2099-01-02 while this run waited, so nothing is left to go on with\. ' <<< "$OUT" && [ ! -s "$OW/stub.log" ] && [ "$(ls "$OW/prs")" = 8 ] \
    && ok "joins JW4: an answer to a run whose pull request was merged meanwhile builds nothing and opens no second one" || { bad "joins JW4: rc $RC, sessions $(wc -l < "$OW/stub.log")"; ow_show; }
#   JW5 what became of an earlier pull request of another issue is read before the build session of the next run, and is in its brief's record (plant:
#       supervisor.ts drops refreshOutcomes)
#   JW6 a merge that was reverted is named as that, and the same start builds again (plant: work_record.ts nextStep drops the reverted step)
#   JW7 a run that goes on while its target cannot be read never ends VERIFIED, and says why (plant: goOnHere drops base_unread)
ow_new 17; ow "$OWN" start acme/one#7; JW5="$(ow_runs "$OWN")"; ow_settle "$OWN"; sed -i.bak '3s/OPEN/MERGED/' "$OW/prs/8"; rm -f "$OW/prs/8.bak"; git -C "$OWN" checkout -qf main; ow "$OWN" start acme/one#9; JW5B="$(ow_runs "$OWN" | tail -1)"
[ "$JW5B" != "$JW5" ] && [ "$(python3 -I -c 'import json,sys; print(" ".join(sorted({o["run_id"] + ":" + o["state"] for o in map(json.loads, open(sys.argv[1])) if o["run_id"] == sys.argv[3]})), sys.argv[3] in json.load(open(sys.argv[2])).get("rows", []))' "$OW/home17/.loki/repos/github.com/acme/one/outcomes.jsonl" "$OWN/.loki/runs/$JW5B/outcomes-brief.json" "$JW5" 2>&1)" = "$JW5:merged True" ] \
    && ok "joins JW5: a build session is told what became of an earlier issue's pull request, read by its start" || { bad "joins JW5: runs $(ow_runs "$OWN" | tr '\n' ' '), outcomes $(cut -c1-200 "$OW/home17/.loki/repos/github.com/acme/one/outcomes.jsonl" 2>&1 | head -3), brief $(cut -c1-300 "$OWN/.loki/runs/$JW5B/outcomes-brief.json" 2>&1)"; ow_show; }
ow_settle "$OWN"
echo '[{"s":"dddddddddddddddddddddddddddddddddddddddd","m":"Revert the multiply change\\n\\nReverts acme/one#8"}]' > "$OW/commits.json"; git -C "$OWN" checkout -qf main; ow "$OWN" start acme/one#7; rm -f "$OW/commits.json"
grep -q '^loki: https://github.com/acme/one/pull/8 was merged and then reverted, so its work is not there now; starting again$' <<< "$OUT" && [ "$(ow_runs "$OWN" | wc -l | tr -d ' ')" = 3 ] \
    && ok "joins JW6: a pull request that was merged and then reverted is named as that, and the start builds again" || { bad "joins JW6: rc $RC, runs $(ow_runs "$OWN" | tr '\n' ' ')"; printf '%s\n' "$OUT" | grep '^loki' | head -5 | cut -c1-260 | sed 's/^/    | /'; }
ow_settle "$OWN"

ow_new 18; ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; JW7="$(ow_runs "$OWN")"; OWENV+=(LOKI_E10_NO_FETCH=1); ow "$OWN" start acme/one#7; OWENV+=(LOKI_E10_NO_FETCH=)
[ "$(ow_runs "$OWN")" = "$JW7" ] && grep -q '^loki: could not read whether main moved since this run started, so it goes on from the main it started on, and its result says so$' <<< "$OUT" && ! grep -Eq '^Outcome: +VERIFIED' <<< "$OUT" \
    && grep -q 'the pull request target main could not be read when this run went on' "$OWN/.loki/runs/$JW7/receipt.json" && ok "joins JW7: a run that goes on without being able to read its target is not called VERIFIED, and its receipt says why" || { bad "joins JW7: rc $RC"; ow_show; }
ow_settle "$OWN"
# GOING ON COSTS WHAT IS OPEN. A pull request whose only open item is a check that did not run, every line proven and the proof script kept (FireLater#101 paid
# for the whole issue again). The stored result of its finished run is edited to say that; the stand-in provider writes one line per session to stub.log.
#   JW8 no session starts, the check runs, the stored proof runs again, the same pull request says VERIFIED (plants: work_record.ts codeItems counts the check as
#       code: a build session; seal.ts drops the carried review: a review session; seal.ts reads the acceptance lines again: a linecheck session)
#   JW9 an item that needs code: the build session's own prompt names that item, what is proven and nothing to prove again; the issue is not read and sized again
#   JW10 the proof fails on the pull request's head: that failure alone is what the build session is told
ow_open() { # ow_open <kind> <detail> <not proven line>: the newest finished run in $OWN ends NOT PROVEN with this one open item
    python3 -I - "$OWN/.loki/runs/$(ow_runs "$OWN" | tail -1)" "$1" "$2" "$3" <<'PY'
import json, os, sys
d, kind, detail, line = sys.argv[1:]; p = os.path.join(d, "receipt.json"); r = json.load(open(p)); r["verdict"] = "NOT_PROVEN"; r["not_proven"] = [line]; r["held_by"] = [{"kind": kind, "detail": detail}]; json.dump(r, open(p, "w"))
e = os.path.join(d, "events.jsonl"); t = open(e).read().replace('"verdict":"VERIFIED"', '"verdict":"NOT_PROVEN"'); open(e, "w").write(t)
if os.path.exists(os.path.join(d, "result.json")): os.remove(os.path.join(d, "result.json"))
PY
    git -C "$OWN" checkout -qf main; : > "$OW/stub.log"
}
ow_code() { ow_open "spec site uncovered" "calc.ts multiply has no check of a negative number" "named spec site uncovered: calc.ts multiply has no check of a negative number"; }
ow_tip() { git --git-dir "$OW/origin.git" rev-parse "refs/heads/$1"; }
ow_while() { # ow_while <command...>: runs the command once the build session of the next start works
    (for _ in $(seq 1 900); do grep -q implement "$OW/stub.log" 2>/dev/null && break; sleep 0.1; done; "$@") >/dev/null 2>&1 & OWW=$!
}
printf 'Add multiply(a, b) to calc.ts. The cache is at redis://:secret@host:6379.' > "$OW/issue.txt"; ow_new 19; OWENV+=(LOKI_RISK_TIER=medium LOKI_REVIEW_PROVIDER=claude E2E_STUB_REVIEW=PASS); ow "$OWN" start acme/one#7; JW8A="$(ow_runs "$OWN")"; ow_settle "$OWN"; ow_open "check not run" "bun:calc.test.ts" "not run: bun:calc.test.ts"; sed -i.bak 's/^- \*\*Left:\*\*.*/- **Left:** OLD/' "$OW/prs/8"; rm -f "$OW/prs/8.bak"
printf '%s\n' '{"key":"explain","model":"stub","outcome":"answered","usd":0.01,"tokens":9,"used":"model","answer":{"calls":[{"name":"multiply","at":"calc.ts","depth":0}]}}' >> "$OWN/.loki/runs/$JW8A/judgments.jsonl"
echo "old failure 2 checks fail" > "$OW/oldstatus"; printf 'bug\nloki: ready for review\n' > "$OW/oldlabels"; : > "$OW/gh.log"
ow "$OWN" start acme/one#7; JW8B="$(ow_runs "$OWN" | tail -1)"; JW8="$(python3 -I -c 'import json,sys; d=sys.argv[1]; r=json.load(open(d+"/receipt.json")); print(r["verdict"], any(c["name"]=="bun:calc.test.ts" and c["result"]=="pass" for c in r["checks"]), sum(json.loads(l)["type"]=="session.started" for l in open(d+"/events.jsonl")), sys.argv[2] in (r.get("review") or {}).get("ran",""))' "$OWN/.loki/runs/$JW8B" "$JW8A" 2>&1)"; OWENV+=(LOKI_RISK_TIER= LOKI_REVIEW_PROVIDER= E2E_STUB_REVIEW=); ow_settle "$OWN"
[ "$RC" = 0 ] && [ "$JW8B" != "$JW8A" ] && [ ! -s "$OW/stub.log" ] && [ "$JW8" = "VERIFIED True 0 True" ] && [ "$(ls "$OW/prs")" = 8 ] && ! grep -q 'OLD' "$OW/prs/8" && grep -q '^loki: No open item needs a change in the code, so Loki only runs the open checks again; no build session is started\.$' <<< "$OUT" && ! grep -q 'estimate: ' <<< "$OUT" \
    && ok "joins JW8: with only a check open, going on starts no session: the check and the stored proof run, and the same pull request says VERIFIED" || { bad "joins JW8: rc $RC, receipt '$JW8' (want VERIFIED True 0 True), sessions $(tr '\n' ' ' < "$OW/stub.log"), pull requests $(ls "$OW/prs" | tr '\n' ' ')"; ow_show; }

# What that run publishes, from the same two starts. A finished request stays finished when only Loki touched the issue.
#   JW11 the red loki/deep-verify an older Loki left on the head follows loki/receipt (plant: engine10-push.sh drops it)
#   JW12 one edit puts the new Loki label on and takes the old one off, on the pull request and on the issue (plant: pr.ts applyLokiLabel drops nothing)
#   JW13 unpriced main sessions plus $0.024 priced children remain a lower bound after a free retry. A run that called no model cost $0.00: the end, the receipt and the next start say so (plant: child_ledger.ts noModelUsed is never true)
#       its pull request keeps the earlier run's shape of the change, which did not change (plant: pr.ts sameChange undefined asks a model for them again)
#       and the start reads that run's receipt, not the one of the run whose commit is the head (plant: issues_run.ts latestAttempt asks the commit first)
#   JW14 Loki's label on the issue, a secret in its text and a record of an older Loki are no edit; a person's word is (plant: work_record.ts askedSha keeps the tracker's section)
JW8H="$(git --git-dir "$OW/origin.git" rev-parse "refs/heads/$(sed -n 1p "$OW/prs/8")")"; rm -f "$OW/oldstatus"
grep -q "^api repos/acme/one/statuses/$JW8H -f state=success -f context=loki/deep-verify -f description=replaced by loki/receipt$" "$OW/gh.log" && ok "joins JW11: an older Loki's red status on the head is replaced by the result" || { bad "joins JW11: $(grep statuses/ "$OW/gh.log" | cut -c1-200 | tr '\n' '|')"; }
[ "$(grep -c -- '--add-label\|--remove-label' "$OW/gh.log")" = 2 ] && grep -qx 'pr edit 8 --repo acme/one --add-label "loki: checks passed, please review" --remove-label loki: ready for review' "$OW/gh.log" && grep -qx 'issue edit 7 --repo acme/one --add-label "loki: checks passed, please review" --remove-label loki: ready for review' "$OW/gh.log" \
    && ok "joins JW12: one edit each sets Loki's one label on the pull request and the issue" || { bad "joins JW12: $(grep -- '-label' "$OW/gh.log" | tr '\n' '|')"; }
JW13="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1]+"/receipt.json")); x=json.load(open(sys.argv[1]+"/result.json")); print(r["cost"]["usd"], x["cost_usd"], any("cost not measured" in n for n in r["not_proven"]))' "$OWN/.loki/runs/$JW8B" 2>&1)"
printf '[{"name":"loki: safe to merge"}]' > "$OW/labels.json"; rm -f "$OW/oldlabels"; JW8O="$OUT"; : > "$OW/stub.log"; ow "$OWN" start acme/one#7
[ "$JW13" = "0 0 False" ] && grep -Eq '^Cost: +\$0\.00 \(no model was used\)(, quoted \$[0-9.]+ to \$[0-9.]+)?$' <<< "$JW8O" && grep -q '^loki: This issue so far: 2 runs, at least \$0\.024 (1 run without a full price)\.$' <<< "$OUT" && grep -q 'multiply  (calc\.ts)' "$OW/prs/8" && ! grep -q '"outcome":"started"' "$OWN/.loki/runs/$JW8B/judgments.jsonl" \
    && ok "joins JW13: a run that called no model cost nothing, in its end, its receipt and the next start, and the pull request keeps what the earlier run said about the change" || { bad "joins JW13: '$JW13' $(grep '^Cost' <<< "$JW8O") | $(grep 'so far' <<< "$OUT")"; }
JW14A="$RC $(grep -c '^loki: Nothing is left for Loki to do; ' <<< "$OUT") $(wc -l < "$OW/stub.log" | tr -d ' ')"
python3 -I - "$OW/home19/.loki/repos/github.com/acme/one/work" <<'PY'
import json, os, sys
for f in os.listdir(sys.argv[1]):
    if f.endswith(".json"): p = os.path.join(sys.argv[1], f); w = json.load(open(p)); w["asked_sha256"] = "a" * 64; w["updated_at"] = "2099-01-01T00:00:00.000Z"; json.dump(w, open(p, "w"))
PY
ow "$OWN" start acme/one#7; JW14B="$RC $(grep -c '^loki: Nothing is left for Loki to do; ' <<< "$OUT") $(wc -l < "$OW/stub.log" | tr -d ' ')"; printf 'Add multiply(a, b) to calc.ts.' > "$OW/issue.txt"
JW14C="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e 'const { askedSha: a, editedSince: e } = await import("./src/util/work_record.ts"), b = "Use redis://:secret@host here."; const w = { asked_sha256: a("T\n\n" + b) }; console.log(e(w, a("T\n\n" + b + "\n\n## Issue tracker context\n\nLabels: loki: safe to merge")), e(w, a("T\n\nUse redis://:other@host here.")), e({ asked_sha256: "a".repeat(64) }, a("T\n\n" + b)));' 2>&1)"
[ "$JW14A" = "0 1 0" ] && [ "$JW14B" = "0 1 0" ] && [ "$JW14C" = "false true false" ] && ok "joins JW14: Loki's own label, a secret in the text and an older record are no edit of the request; a person's change is" || { bad "joins JW14: label '$JW14A', older record '$JW14B' (want 0 1 0), unit '$JW14C' (want false true false)"; ow_show; }
rm -f "$OW/labels.json"

ow_new 20; ow "$OWN" start acme/one#7; ow_settle "$OWN"; ow_open "spec site uncovered" "calc.ts multiply has no check of a negative number" "named spec site uncovered: calc.ts multiply has no check of a negative number"; rm -f "$OW"/p20.*; OWENV+=(E2E_STUB_PROMPT_LOG="$OW/p20"); ow "$OWN" start acme/one#7; OWENV+=(E2E_STUB_PROMPT_LOG=)
JW9="$(cat "$OW"/p20.implement0 2>/dev/null)"; [ "$(ls "$OW/prs")" = 8 ] && grep -q 'Your task is this 1 open item and nothing else; the issue above is background' <<< "$JW9" && grep -q '^- .*no check of a negative number' <<< "$JW9" && grep -q 'things the issue asks for are proven on this tree\. Do not prove them again, do not read the whole feature again' <<< "$JW9" \
    && ! grep -qx 'plan' "$OW/stub.log" && [ "$(grep -c 'estimate: ' <<< "$OUT")" = 1 ] && ok "joins JW9: an open item that needs code is the whole task of the build session, with what is proven beside it, and one estimate is printed" \
    || { bad "joins JW9: sessions $(tr '\n' ' ' < "$OW/stub.log"), estimates $(grep -c 'estimate: ' <<< "$OUT"), prompt end: $(tail -c 900 <<< "$JW9" | tr '\n' '|')"; ow_show; }
ow_settle "$OWN"

ow_new 21; ow "$OWN" start acme/one#7; ow_settle "$OWN"; ow_open "check not run" "bun:calc.test.ts" "not run: bun:calc.test.ts"; JW10B="$(sed -n 1p "$OW/prs/8")"; git clone -q -b "$JW10B" "$OW/origin.git" "$OW/breaker"; sed -i.bak 's/return a \* b/return a + b/' "$OW/breaker/calc.ts"; git -C "$OW/breaker" -c user.name=ann -c user.email=ann@example.invalid commit -qam "a person's edit"; git -C "$OW/breaker" push -q origin "$JW10B"
rm -f "$OW"/p21.*; OWENV+=(E2E_STUB_PROMPT_LOG="$OW/p21"); ow "$OWN" start acme/one#7; OWENV+=(E2E_STUB_PROMPT_LOG=); JW10="$(cat "$OW"/p21.implement0 2>/dev/null)"
grep -q '^- a check fails on this tree: ' <<< "$JW10" && grep -q 'Your task is this 1 open item and nothing else' <<< "$JW10" && ! grep -q '^- not run: ' <<< "$JW10" && ! grep -q 'are proven on this tree' <<< "$JW10" && [ "$(ls "$OW/prs")" = 8 ] \
    && ok "joins JW10: when the stored proof fails on the pull request's head, a build session is told that failure and nothing else" || { bad "joins JW10: sessions $(tr '\n' ' ' < "$OW/stub.log"), prompt end: $(tail -c 900 <<< "$JW10" | tr '\n' '|')"; ow_show; }
ow_settle "$OWN"

# THE PULL REQUEST'S BRANCH IS THE ONE ON ORIGIN. A run that goes on pushes its own tip there, leased on the head it started from (plant for JW15 and JW16: pr.ts
# and issues_run.ts read and move a local branch of that name, as before).
#   JW15 the local branch is removed while the run works (Loki's own clean-up does that): the pull request is updated in place, and no local branch is made
#   JW16 a fresh clone that never had the branch: the same
#   JW17 a person pushes there while the run works: their commit stays, and the run says what happened (plant: pr.ts gives no lease and no source)
ow_new 22; ow "$OWN" start acme/one#7; ow_settle "$OWN"; ow_code; JWB="$(sed -n 1p "$OW/prs/8")"; JW15A="$(ow_tip "$JWB")"
ow_while git -C "$OWN" update-ref -d "refs/heads/$JWB"; ow "$OWN" start acme/one#7; wait "$OWW"; JW15R="$(ow_runs "$OWN" | tail -1)"; JW15T="$(ow_tip "$JWB")"
[ "$(ls "$OW/prs")" = 8 ] && [ "$JW15T" != "$JW15A" ] && git --git-dir "$OW/origin.git" merge-base --is-ancestor "$JW15A" "$JW15T" && git --git-dir "$OW/origin.git" log -1 --format=%B "$JW15T" | grep -q "$JW15R" && ! git -C "$OWN" show-ref -q "refs/heads/$JWB" && ! grep -q 'could not be updated' <<< "$OUT" \
    && ok "joins JW15: with its local branch gone, the pull request is updated in place from the run's own branch" || { bad "joins JW15: rc $RC, origin ${JW15A:0:12} to ${JW15T:0:12}, runs $(ow_runs "$OWN" | tr '\n' ' ')"; ow_show; }
ow_settle "$OWN"; ow_code; OWN="$OW/repo22b"; git clone -q --no-local --single-branch -b main "$OW/origin.git" "$OWN"; git -C "$OWN" remote set-url origin https://github.com/acme/one.git
ow "$OWN" start acme/one#7; JW16R="$(ow_runs "$OWN" | tail -1)"; JW16T="$(ow_tip "$JWB")"
[ -n "$JW16R" ] && [ "$(ls "$OW/prs")" = 8 ] && [ "$JW16T" != "$JW15T" ] && git --git-dir "$OW/origin.git" merge-base --is-ancestor "$JW15T" "$JW16T" && ! git -C "$OWN" show-ref -q "refs/heads/$JWB" \
    && ok "joins JW16: a fresh clone that never had the branch goes on with the pull request and updates it in place" || { bad "joins JW16: rc $RC, origin ${JW15T:0:12} to ${JW16T:0:12}, run '$JW16R'"; ow_show; }
ow_settle "$OWN"; ow_code; git clone -q -b "$JWB" "$OW/origin.git" "$OW/person"; echo mine > "$OW/person/MINE.txt"; git -C "$OW/person" add MINE.txt; git -C "$OW/person" -c user.name=ann -c user.email=ann@example.invalid commit -qm "a person's commit"; JW17T="$(git -C "$OW/person" rev-parse HEAD)"
ow_while git -C "$OW/person" push -q origin "$JWB"; ow "$OWN" start acme/one#7; wait "$OWW"
[ "$(ow_tip "$JWB")" = "$JW17T" ] && [ "$(ls "$OW/prs")" = 8 ] && grep -q "the pull request could not be updated: .*$JWB changed on origin while this run worked" <<< "$(tr '\n' ' ' <<< "$OUT")" \
    && ok "joins JW17: what a person pushed while the run worked stays, and the run says so" || { bad "joins JW17: rc $RC, origin $(ow_tip "$JWB" | cut -c1-12), the person's ${JW17T:0:12}"; ow_show; }
ow_settle "$OWN"

# ANSWERING A PULL REQUEST, as a person sees it. The stand-in gh prints a hint on stderr with every answer, in this whole block.
#   JW18 the start reads the pull request all the same, says whose comment it works on, and names no folder and no interval (plant: issues_watch.ts answered
#        joins stderr to the value: "gh printed no JSON")
#   JW19 loki stop finds that start, ends it and the fix it waits for, and the next start goes on (plants: issues_run.ts writes no run.pid; issues_watch.ts
#        stopPass signals the address run alone: the fix goes on working; verify_pr.ts takes a stopped fix for a failed one: it answers "could not fix it")
ow_new 23; ow "$OWN" start acme/one#7; ow_settle "$OWN"; rm -f "$OW/fixes.log" "$OW/fixer.pid"
echo '[{"id":601,"body":"Please round the result.","path":"calc.ts","line":5,"user":{"login":"ann"},"html_url":"https://github.com/acme/one/pull/8#r601"}]' > "$OW/threads.json"
printf '#!/bin/sh\necho $$ > "%s/fixer.pid"\nexec sleep 90\n' "$OW" > "$OW/slow.sh"; chmod +x "$OW/slow.sh"
(cd "$OWN" && exec "${OWENV[@]}" LOKI_PR_RESPOND_CMD="$OW/slow.sh" LOKI_WATCH_DIR="$OW/watch23" bash "$ROOT/bin/loki" start acme/one#7 </dev/null > "$OW/answer.out" 2>&1) & JWP=$!
for _ in $(seq 1 900); do [ -s "$OW/fixer.pid" ] && break; kill -0 "$JWP" 2>/dev/null || break; sleep 0.1; done; JW19F="$(cat "$OW/fixer.pid" 2>/dev/null)"
JW19S="$(cd "$OWN" && "${OWENV[@]}" bash "$ROOT/bin/loki" stop </dev/null 2>&1)"; JW19SR=$?; for _ in $(seq 1 300); do kill -0 "$JWP" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$JWP" 2>/dev/null; then JW19L=" the start still works"; kill -KILL "$JWP"; else JW19L=""; fi; wait "$JWP"; JW19R=$?; OUT="$(cat "$OW/answer.out")"; [ -z "$JW19F" ] || ! kill -0 "$JW19F" 2>/dev/null || { JW19L="$JW19L the fix still works"; kill -KILL "$JW19F"; }
grep -q '^loki: Working on the review comment of ann$' <<< "$OUT" && [ -n "$JW19F" ] && ! grep -Eq "watching every|clones under|printed no JSON|$OW/watch23" <<< "$OUT" \
    && ok "joins JW18: with a gh that prints hints, the start works on the review comment, says whose it is, and names no folder" || { bad "joins JW18"; ow_show; }
printf '#!/bin/sh\necho "$1" >> "%s/fixes.log"\necho "{\\"run_id\\":\\"e10-20260101T000000Z-0000\\",\\"outcome\\":\\"NOT_PROVEN\\"}"\n' "$OW" > "$OW/fixer.sh"; chmod +x "$OW/fixer.sh"
JW19O="$OUT"; OWENV+=(LOKI_PR_RESPOND_CMD="$OW/fixer.sh" LOKI_WATCH_DIR="$OW/watch23"); ow "$OWN" start acme/one#7
[ -z "$JW19L" ] && [ "$JW19SR $JW19R" = "0 130" ] && grep -q '^Stopped the work on pull request #8\. Next: start again; ' <<< "$JW19S" && ! grep -q 'No active session' <<< "$JW19S" && grep -q '^loki: Stopped\. What is open on https://github.com/acme/one/pull/8 is still open\. ' <<< "$JW19O" \
    && [ -z "$(ls -d "$OWN"/.loki/runs/answer-* 2>/dev/null)" ] && [ "$(grep -c 'Please round the result' "$OW/fixes.log" 2>/dev/null)" = 1 ] \
    && ok "joins JW19: loki stop ends a start that answers a pull request and the fix it waits for; the next start goes on with the comment" || { bad "joins JW19:$JW19L stop rc $JW19SR, start rc $JW19R, fixes $(cat "$OW/fixes.log" 2>/dev/null | wc -l)"; printf '%s\n' "$JW19S" "$JW19O" "-- the next start" "$OUT" | tail -24 | cut -c1-240 | sed 's/^/    | /'; }
rm -f "$OW/threads.json"

# A RUN THAT GOES ON, AND WHAT IT SAYS.
#   JW20 a budget that says no stops a resume and an answer before any session, as it stops a first start (plant: supervisor.ts goOnHere drops budgetStart)
#   JW21 while a stopped run goes on, its earlier result is gone; at the end it has one again (plant: supervisor.ts keeps RESULT_FILE)
#   JW22 loki status names the pull request a run goes on with; its body says in one line under Details what this run added; nothing a person reads starts
#        with "engine10:" (plants: run_status.ts reads no continued_from; pr.ts goesOn is empty; base_guard.ts says engine10: again)
ow_budget() { mkdir -p "$OWN/.loki"; printf '{"budgets":[{"name":"day","repo":"acme/one","period":"day","max_usd":1}]}' > "$OWN/.loki/policies.json"; : > "$OW/stub.log"; }
ow_new 24; ow_stop "$OWN" "$OWN/calc.ts" start acme/one#7; JW20="$OWN/.loki/runs/$(ow_runs "$OWN")"; JW21="$([ -s "$JW20/result.json" ] && echo before)"; ow_budget; ow "$OWN" start acme/one#7; JW20A="$RC $(grep -c '^loki: run not started: ' <<< "$OUT") $(wc -l < "$OW/stub.log" | tr -d ' ')"; JW20O="$OUT"; rm -f "$OWN/.loki/policies.json"
OWENV+=(E2E_STUB_SLEEP=4); ow_while bash -c '[ -e "$1/result.json" ] && echo there > "$2" || echo gone > "$2"' _ "$JW20" "$OW/during"; ow "$OWN" start acme/one#7; wait "$OWW"; OWENV+=(E2E_STUB_SLEEP=0); JW21="$JW21 $(cat "$OW/during") $RC $(ow_runs "$OWN" | wc -l | tr -d ' ')"; JW21O="$OUT"; ow_settle "$OWN"; JW21="$JW21 $([ -s "$JW20/result.json" ] && echo after)"
ow_new 25; OUT="$(cd "$OWN" && "${OWENV[@]}" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_MEASURED_LABELS=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/one#7 </dev/null 2>&1)"; ow_budget; ow "$OWN" answer "$(ow_runs "$OWN")" --text "do not round"
[ "$JW20A" = "3 1 0" ] && [ "$RC $(grep -c '^loki: run not started: ' <<< "$OUT") $(wc -l < "$OW/stub.log" | tr -d ' ')" = "3 1 0" ] \
    && ok "joins JW20: a budget that says no stops a run that goes on, and an answer, before any session" || { bad "joins JW20: start '$JW20A' (want 3 1 0), answer rc $RC, sessions $(wc -l < "$OW/stub.log")"; printf '%s\n' "$JW20O" "-- answer" "$OUT" | tail -14 | cut -c1-240 | sed 's/^/    | /'; }
[ "$JW21" = "before gone 0 1 after" ] && ok "joins JW21: while a stopped run goes on its earlier result is gone, and at its end it has the new one" || { bad "joins JW21: '$JW21' (want before gone 0 1 after)"; OUT="$JW21O"; ow_show; }
ow_new 26; ow "$OWN" start acme/one#7; ow_settle "$OWN"; ow_code; OWENV+=(E2E_STUB_SLEEP=4); ow_while bash -c 'cd "$1" && f="$2" && shift 2 && "$@" status > "$f" 2>&1' _ "$OWN" "$OW/status.out" "${OWENV[@]}" bash "$ROOT/bin/loki"; ow "$OWN" start acme/one#7; wait "$OWW"; OWENV+=(E2E_STUB_SLEEP=0); JW22O="$OUT"; JW22A="$(tail -n +4 "$OW/prs/8")"
ow_settle "$OWN"; ow_open "check not run" "bun:calc.test.ts" "not run: bun:calc.test.ts"; ow "$OWN" start acme/one#7; JW22B="$(tail -n +4 "$OW/prs/8")"; ow_settle "$OWN"
grep -q 'PR: https://github.com/acme/one/pull/8' "$OW/status.out" && grep -Eq '^- This run added 1 commit on top of [0-9a-f]{12} to settle what was open\.$' <<< "$JW22A" && grep -Eq '^- This run added no commit: it checked this pull request again as it was at [0-9a-f]{12}\.$' <<< "$JW22B" && ! grep -q 'Continues this draft' <<< "$JW22A$JW22B" && ! grep -q 'engine10:' <<< "$JW22O$OUT" \
    && ok "joins JW22: loki status names the pull request a run goes on with, and its body says what this run added" || { bad "joins JW22: status '$(grep -h 'PR:' "$OW/status.out" | head -2 | tr '\n' '|')', engine10 lines $(grep -c 'engine10:' <<< "$JW22O$OUT")"; grep -n 'This run added\|Continues this' <<< "$JW22A$JW22B" | cut -c1-200 | sed 's/^/    | /'; head -5 "$OW/status.out" | cut -c1-200 | sed 's/^/    | /'; }

# ONE RESULT FOR THE HEAD. A fix for a review is its own small run; the same start then checks the whole pull request on the new head. The stand-in provider
# replays a patch that adds one test the code already passes, so the fix itself ends NOT PROVEN and is pushed as what it is.
#   JW23 the status waits while that runs, then body, label and status are of the new head together; no build session (plant: takeStep ends after the fix)
#   JW24 a fix that breaks the kept proof: the comment is answered, and the pull request's result turns, in all three places, with no build session (plant:
#        implement.ts checksOnly hands the failing proof to a build session)
ow_said() { grep -- "^api repos/acme/one/statuses/$1 .*context=loki/receipt" "$OW/gh.log" | sed 's/.*-f state=\([a-z]*\) .*description=\(.*\)/\1 \2/'; }
ow_ask() { # ow_ask <comment id> <word>: ann asks for a test; the fix is a patch that adds the test "multiply <word>"
    rm -rf "$OW/patcher"; git clone -q -b "$JWB" "$OW/origin.git" "$OW/patcher"; printf '\ntest("multiply %s", async () => { const c = await import("./calc"); expect((c as any).multiply(0, 3)).toBe(0); });\n' "$2" >> "$OW/patcher/calc.test.ts"; git -C "$OW/patcher" diff > "$OW/$2.patch"
    printf '[{"id":%s,"body":"Please cover %s too.","path":"calc.ts","line":5,"user":{"login":"ann"},"html_url":"https://github.com/acme/one/pull/8#r%s"}]' "$1" "$2" "$1" > "$OW/threads.json"
    OWENV+=(E2E_STUB_APPLY_PATCH="$OW/$2.patch" E2E_STUB_APPLY_MARK="$OW/$2.mark"); git -C "$OWN" checkout -qf main; : > "$OW/stub.log"; : > "$OW/gh.log"
}
ow_new 27; ow "$OWN" start acme/one#7; ow_settle "$OWN"; JWB="$(sed -n 1p "$OW/prs/8")"; JW23A="$(ow_tip "$JWB")"; OWENV+=(LOKI_PR_RESPOND_CMD= LOKI_WATCH_DIR="$OW/watch27" E2E_STUB_PROOF=multiply)
ow_ask 701 zero; OW_MODE=apply ow "$OWN" start acme/one#7; JW23R="$RC"; ow_settle "$OWN"; JW23T="$(ow_tip "$JWB")"; JW23S="$(ow_said "$JW23T")"; JW23N="$(ow_runs "$OWN" | tail -1)"
[ "$JW23R" = 0 ] && [ "$JW23T" != "$JW23A" ] && [ "$(ls "$OW/prs")" = 8 ] && [ "$(head -1 <<< "$JW23S")" = "pending Loki is checking the whole pull request after the last fix" ] && grep -q '^success VERIFIED: ' <<< "$(tail -1 <<< "$JW23S")" \
    && grep -q "<!-- loki-result $JW23N -->" "$OW/prs/8" && grep -q '^## Loki: VERIFIED$' "$OW/prs/8" && grep -q -- 'pr edit 8 .*--add-label "loki: checks passed, please review"' "$OW/gh.log" && [ "$(grep -c implement "$OW/stub.log")" = 2 ] \
    && grep -q '^loki: Added: "multiply zero" in `calc.test.ts`\. It passes\. It also passes on the code before this commit, so the code already did this\.$' <<< "$OUT" && grep -q '^loki: Now the whole pull request is checked again after that fix$' <<< "$OUT" && grep -q '^loki: No open item needs a change in the code, so Loki only runs the open checks again; no build session is started\.$' <<< "$OUT" \
    && ok "joins JW23: after a review fix the same start checks the whole pull request on the new head, and body, label and status are that one result" || { bad "joins JW23: rc $JW23R, head ${JW23A:0:12} to ${JW23T:0:12}, sessions $(tr '\n' ' ' < "$OW/stub.log"), states $(tr '\n' '|' <<< "$JW23S")"; ow_show; }
python3 -I - "$(HOME="$OW/home27" withheld "$OWN/.loki/runs/$JW23N")" <<'PY'
import hashlib, json, os, sys
d = sys.argv[1]; f = os.path.join(d, "loki-proof.sh"); s = open(f).read().rstrip("\n") + "\nloki_cmd 1 \"the test file holds no second zero\" bash -c '! grep -q \"multiply twice\" calc.test.ts'\n"; open(f, "w").write(s)
j = os.path.join(d, "proof-rerun.json"); r = json.load(open(j)); r["script"] = hashlib.sha256(s.encode()).hexdigest(); json.dump(r, open(j, "w"))
PY
ow_ask 702 twice; OW_MODE=apply ow "$OWN" start acme/one#7; JW24R="$RC"; ow_settle "$OWN"; JW24T="$(ow_tip "$JWB")"; JW24S="$(ow_said "$JW24T")"; JW24N="$(ow_runs "$OWN" | tail -1)"
[ "$JW24R" != 0 ] && [ "$JW24T" != "$JW23T" ] && [ "$JW24N" != "$JW23N" ] && grep -q 'Added: "multiply twice"' "$OW/gh.log" && grep -q '^failure ' <<< "$(tail -1 <<< "$JW24S")" && grep -q "<!-- loki-result $JW24N -->" "$OW/prs/8" && ! grep -q '^## Loki: VERIFIED$' "$OW/prs/8" \
    && grep -q -- 'pr edit 8 .*--add-label loki: needs you' "$OW/gh.log" && [ "$(grep -c implement "$OW/stub.log")" = 2 ] \
    && ok "joins JW24: a fix that breaks the proof of the whole request is answered on its comment, and the pull request's one result turns in body, label and status" || { bad "joins JW24: rc $JW24R, head ${JW24T:0:12}, sessions $(tr '\n' ' ' < "$OW/stub.log"), states $(tr '\n' '|' <<< "$JW24S"), labels $(grep -- '-label' "$OW/gh.log" | tr '\n' '|')"; sed -n 4,12p "$OW/prs/8" | cut -c1-200 | sed 's/^/    | /'; ow_show; }
rm -f "$OW/threads.json"; OWENV+=(E2E_STUB_PROOF= E2E_STUB_APPLY_PATCH= E2E_STUB_APPLY_MARK=)
# ---- LANE 1 legs (12.0.0) end ----

# ---- LANE 2 legs (12.0.0) begin ----
# ---- LANE 2 legs (12.0.0) end ----

# ---- LANE 3 legs (12.0.0) begin ----
# WHAT STAYS TRUE WHEN A RUN GOES ON (release 12.0.0 review of the joins). Each plant makes the named leg fail:
#   JQ1 a question to the person beside a check that did not run: the check runs with no session, and the question holds the label, in the receipt, the
#       result and the pull request, until it is answered; a question is no finding to fix (plant: seal.ts drops carriedDecisions)
#   JQ2 the same beside an item that needs code: the session is told the code item, not the question (plant: issues_run.ts takeStep: for_person left out)
#   JQ3 an earlier review counts only for the content it read: a line moved to a like function, a changed binary file, a base that altered one of the
#       files (plant: xreview.ts sameChange returns true)
#   JQ4 an edited issue with only a check open gets a build session (plant: issues_run.ts continuedWork: drop the edited test)
#   JQ5 a line not met with only a check open gets a build session (plant: takeStep checks: drop lines_met === lines_total)
#   JQ6 a conflict with the base beside a check: a session with the conflict as its task, at every start, and it reads as the change's (plants:
#       base_guard.ts continueBaseSync keeps checks_only; seal.ts gives the conflict the cause "loki")
#   JQ7 "already there" ends a start only while the target is where it was read; read alone, it says so (plant: work_record.ts stands = there)
#   JQ8 what unittest, mocha, jest, cargo, maven and the others left out is a skip (plant: proof_rerun.ts PARTLY_RUN and check_result.ts skipped as before)
jq_open() { # jq_open <lines not met beside the met one> <kind> <line> [<kind> <line>...]: the newest finished run in $OWN ends NOT PROVEN with these open items
    python3 -I - "$OWN/.loki/runs/$(ow_runs "$OWN" | tail -1)" "$@" <<'PY'
import json, os, sys
d, unmet, *xs = sys.argv[1:]; p = os.path.join(d, "receipt.json"); r = json.load(open(p)); r["verdict"] = "NOT_PROVEN"; r["not_proven"] = xs[1::2]
r["held_by"] = [{"kind": k, "detail": l[len("not run: "):] if k == "check not run" else l} for k, l in zip(xs[::2], xs[1::2])]
rows = r.get("issue_acceptance") or []; r["issue_acceptance"] = rows + [{**rows[0], "line": f"one more thing {i + 1}", "status": "unmet"} for i in range(int(unmet))]
json.dump(r, open(p, "w")); e = os.path.join(d, "events.jsonl"); t = open(e).read().replace('"verdict":"VERIFIED"', '"verdict":"NOT_PROVEN"'); open(e, "w").write(t)
if os.path.exists(os.path.join(d, "result.json")): os.remove(os.path.join(d, "result.json"))
PY
    git -C "$OWN" checkout -qf main; : > "$OW/stub.log"; rm -f "$OW"/jq.*
}
jq_run() { # jq_run <words of an item>: verdict, label, then how often the newest run's receipt, its holds by a person and its result name the item, and whose turn it is
    python3 -I - "$OWN/.loki/runs/$(ow_runs "$OWN" | tail -1)" "$1" <<'PY' 2>&1
import json, sys
d, q = sys.argv[1:]; r = json.load(open(d + "/receipt.json")); x = json.load(open(d + "/result.json"))
print(r["verdict"], x["label"].replace(" ", "_"), sum(q in n for n in r["not_proven"]), sum(q in h["detail"] and h.get("cause") == "person" for h in r.get("held_by") or []), sum(q in i["raw"] for i in x["left"]), x["who"])
PY
}
jq_start() { OWENV+=(E2E_STUB_PROMPT_LOG="$OW/jq"); ow "$OWN" start acme/one#7; OWENV+=(E2E_STUB_PROMPT_LOG=); JQP="$(cat "$OW"/jq.implement0 2>/dev/null)"; }
JQC="not run: bun:calc.test.ts"; JQN="^loki: No open item needs a change in the code"
jq1() { # jq1 <home> <name> <kind> <line> <words of it>
    local id f; ow_new "$1"; ow "$OWN" start acme/one#7; ow_settle "$OWN"; jq_open 0 "$3" "$4" "check not run" "$JQC"; jq_start; ow_settle "$OWN"
    id="$(ow_runs "$OWN" | tail -1)"; f="$RC $(jq_run "$5") $(wc -l < "$OW/stub.log" | tr -d ' ') $(grep -q "$5" "$OW/prs/8" && echo body)"
    [ "$f" = "6 NOT_PROVEN TESTED 1 1 1 you 0 body" ] && grep -q "$JQN" <<< "$OUT" && grep -q '^loki: It still waits for your answer, and holds the label until then: ' <<< "$OUT" && ! grep -q 'finding.* to fix' <<< "$OUT" \
        && ok "joins JQ1 $2: only the check runs, and the question still holds the label, in the receipt, the result and the pull request" || { bad "joins JQ1 $2: '$f' (want 6 NOT_PROVEN TESTED 1 1 1 you 0 body)"; ow_show; }
    git -C "$OWN" checkout -qf main; ow "$OWN" start acme/one#7; f="$RC $(grep -c '^loki: https://github.com/acme/one/pull/8 waits for you: ' <<< "$OUT")"; ow "$OWN" answer "$id" --accept; ow "$OWN" start acme/one#7
    [ "$f" = "2 1" ] && [ "$RC" = 0 ] && grep -q '^loki: Nothing is left for Loki to do; ' <<< "$OUT" && ok "joins JQ1 $2: the next start waits for the person, and their answer settles it" || { bad "joins JQ1 $2 answer: before '$f' (want 2 1), after rc $RC"; ow_show; }
}
jq1 30 "a conflict the run settled" "open note" "spec conflict the run settled itself instead of stopping (implement): the issue says round and also truncate -> implemented the most likely intent: round" "says round and also truncate"
jq1 31 "a reviewer's question" "review open" "reviewer finding still open after the fix: QUESTION: should negative numbers be refused?" "should negative numbers be refused"

ow_new 32; ow "$OWN" start acme/one#7; ow_settle "$OWN"; jq_open 0 "open note" "open choice the issue does not decide, picked by the run: Open choice: round or truncate -> no evidence picks one" "spec site uncovered" "named spec site uncovered: calc.ts multiply has no check of a negative number"; jq_start; ow_settle "$OWN"; JQ2="$(jq_run "round or truncate" | cut -d' ' -f3-5)"
[ "$JQ2" = "1 1 1" ] && grep -q '^- .*no check of a negative number' <<< "$JQP" && ! grep -q '^- .*round or truncate' <<< "$JQP" && ! grep -Eq '^Outcome: +VERIFIED' <<< "$OUT" && ok "joins JQ2: a build session gets the item that needs code, and the choice asked of the person stays open beside it" || { bad "joins JQ2: '$JQ2' (want 1 1 1), prompt end $(tail -c 500 <<< "$JQP" | tr '\n' '|')"; ow_show; }

ow_new 33; ow "$OWN" start acme/one#7; ow_settle "$OWN"; jq_open 0 "check not run" "$JQC"; printf 'Add multiply(a, b) to calc.ts, for whole numbers only.' > "$OW/issue.txt"; jq_start; printf 'Add multiply(a, b) to calc.ts.' > "$OW/issue.txt"; ow_settle "$OWN"
grep -qx implement "$OW/stub.log" && ! grep -q "$JQN" <<< "$OUT" && grep -q 'the issue was edited after this pull request was opened' <<< "$JQP" && ok "joins JQ4: an issue edited while only a check was open is built, not only checked" || { bad "joins JQ4: sessions $(tr '\n' ' ' < "$OW/stub.log")"; ow_show; }
ow_new 34; ow "$OWN" start acme/one#7; ow_settle "$OWN"; jq_open 1 "check not run" "$JQC"; jq_start; ow_settle "$OWN"
grep -qx implement "$OW/stub.log" && ! grep -q "$JQN" <<< "$OUT" && ok "joins JQ5: with a line of the issue not met, a check that did not run is not all there is to do" || { bad "joins JQ5: sessions $(tr '\n' ' ' < "$OW/stub.log")"; ow_show; }

ow_new 35; ow "$OWN" start acme/one#7; ow_settle "$OWN"; jq_open 0 "check not run" "$JQC"; JQM="$(git --git-dir "$OW/origin.git" rev-parse main)"; git clone -q "$OW/origin.git" "$OW/jqmover"; printf 'export function power(a: number, b: number): number {\n  return a ** b;\n}\n' >> "$OW/jqmover/calc.ts"; git -C "$OW/jqmover" -c user.name=e2e -c user.email=e2e@example.invalid commit -qam "main adds power"; git -C "$OW/jqmover" push -q origin main
jq_start; ow_settle "$OWN"; JQ6="$(grep -qx implement "$OW/stub.log" && echo session) $(grep -c "$JQN" <<< "$OUT") $(grep -q 'FIRST TASK, before anything else: this branch is being merged with main' <<< "$JQP" && echo first) $(grep -q '^- does not merge into main: conflicts in calc.ts' <<< "$JQP" && echo item) $(grep -c "Loki's own limit" <<< "$OUT")"
JQ6L="$(python3 -I -c 'import json,sys; print([h["cause"] for h in json.load(open(sys.argv[1]))["held_by"] if h["detail"].startswith("does not merge into main")])' "$OWN/.loki/runs/$(ow_runs "$OWN" | tail -1)/receipt.json" 2>&1)"; JQ6O="$OUT"
git -C "$OWN" checkout -qf main; : > "$OW/stub.log"; jq_start; JQ6B="$(grep -qx implement "$OW/stub.log" && echo session)"; ow_settle "$OWN"; git --git-dir "$OW/origin.git" update-ref refs/heads/main "$JQM"
[ "$JQ6" = "session 0 first item 0" ] && [ "$JQ6L" = "['change']" ] && [ "$JQ6B" = session ] && ok "joins JQ6: a conflict with the base starts a build session that has it as its first task, and so does the next start while it is there" || { bad "joins JQ6: '$JQ6' (want session 0 first item 0), cause $JQ6L, next start '$JQ6B'"; OUT="$JQ6O"; ow_show; }

cat > "$T/joins-unit.ts" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs"; import { execFileSync } from "node:child_process"; import { join } from "node:path";
const S = `${process.env.JQ_ROOT}/loki-ts/src`, D = process.env.JQ_DIR!, git = (d: string, ...a: string[]): string => execFileSync("git", ["-C", d, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const x = await import(`${S}/engine10/stages/xreview.ts`), w = await import(`${S}/util/work_record.ts`), p = await import(`${S}/engine10/proof_rerun.ts`), c = await import(`${S}/util/check_result.ts`), ir = await import(`${S}/commands/issues_run.ts`), h = await import(`${S}/engine10/hold_labels.ts`), sl = await import(`${S}/engine10/stages/seal.ts`), ev = await import(`${S}/engine10/events.ts`);
const R = join(D, "r"), put = (f: string, t: string | Buffer): void => writeFileSync(join(R, f), t), save = (m: string): string => { git(R, "add", "-A"); git(R, "commit", "-qm", m); return git(R, "rev-parse", "HEAD"); };
mkdirSync(R, { recursive: true }); git(R, "init", "-q", "-b", "main");
// JQ3
const fn = (n: string, g: boolean): string => `export function ${n}(u, id) {\n  const d = docs.get(id);\n${g ? '  if (!u.admin) throw new Error("no");\n' : ""}  return d;\n}\n`, fns = (a: boolean, b: boolean): string => fn("readDoc", a) + fn("deleteDoc", b);
put("a.ts", fns(false, false)); put("b.ts", "one\n\n\n\n\n\n\ntwo\n"); put("other.ts", "x\n"); const base = save("base");
put("a.ts", fns(true, false)); put("b.ts", "ONE\n\n\n\n\n\n\ntwo\n"); put("l.bin", Buffer.from([0, 1, 2])); const head = save("change"), cc = { run_id: "e10-a", base_sha: base, head_sha: head };
const same = (b: string, t: string): boolean => x.sameChange(R, cc, b, t);
put("a.ts", fns(false, true)); const moved = save("moved"); git(R, "checkout", "-q", head); put("l.bin", Buffer.from([0, 1, 3])); const bin = save("bin");
const onBase = (f: string, t: string): [string, string] => { git(R, "checkout", "-q", base); put(f, t); const b = save(`base ${f}`); git(R, "checkout", "-q", head); git(R, "merge", "-q", "--no-edit", b); return [b, git(R, "rev-parse", "HEAD")]; };
console.log("JQ3", same(base, head), same(base, moved), same(base, bin), same(...onBase("other.ts", "y\n")), same(...onBase("b.ts", "one\n\n\n\n\n\n\nTWO\n")), x.sameChange(R, { ...cc, head_sha: "f".repeat(40) }, base, head));
// JQ7: a finished run that read "already there" at the tip of origin/main, then the tip moves
const O = join(D, "o.git"), K = join(D, "k"); execFileSync("git", ["init", "-q", "--bare", "-b", "main", O]); mkdirSync(K, { recursive: true }); git(K, "init", "-q", "-b", "main"); writeFileSync(join(K, "m.ts"), "export const multiply = 1;\n"); git(K, "add", "-A"); git(K, "commit", "-qm", "base"); git(K, "remote", "add", "origin", O); git(K, "push", "-q", "origin", "main"); git(K, "fetch", "-q");
const id = "e10-20261201T000000Z-0001", run = join(K, ".loki", "runs", id), at = git(K, "rev-parse", "HEAD"), stop = { kind: "already_there", pr: null, reason: "the code does it; no test of it ran here", evidence: ["m.ts:1"], tested: false };
const write = (checks: object[], b: string | null): void => {
  mkdirSync(run, { recursive: true }); const evs: [string, string | null, object][] = [["run.started", null, { change_id: w.workRefOf({ issueRef: "acme/one#7" }).id, issue_ref: "acme/one#7" }], ["stage.completed", "intake", { title: "t", pr_base: { target: "origin/main" } }], ["run.completed", null, { verdict: "ALREADY_SATISFIED", cost_usd: 0 }]];
  writeFileSync(join(run, "events.jsonl"), evs.map(([type, stage, data], i) => JSON.stringify({ v: 1, seq: i + 1, ts: "2026-12-01T00:00:00Z", run: id, type, stage, data })).join("\n") + "\n");
  writeFileSync(join(run, "receipt.json"), JSON.stringify({ run_id: id, verdict: "ALREADY_SATISFIED", base_sha: b, checks, not_proven: [], issue_preflight: { stop } }));
};
const start = async (): Promise<string> => { const o: string[] = [], r = await ir.takeStep({ record: null, repoDir: K, task: "acme/one#7", isIssue: true, noPr: false, fresh: false, asked: () => null, out: (s: string) => o.push(s) }), t = o.join(" "); return `${typeof r === "number" ? r : r.work.step}:${/no test ran/.test(t) ? "read" : /already does this/.test(t) ? "tested" : /asked again/.test(t) ? "again" : "?"}`; };
const out: string[] = []; write([], at); out.push(await start()); write([{ name: "bun:m.test.ts", result: "pass", n: 1 }], at); out.push(await start()); write([], null); out.push(await start()); write([], at);
const res = h.runResultOf({ runId: id, events: ev.readEvents(join(run, "events.jsonl")), receipt: h.readReceiptJson(join(run, "receipt.json")) });
git(K, "commit", "-q", "--allow-empty", "-m", "moved"); git(K, "push", "-q", "origin", "main"); out.push(await start()); console.log("JQ7", out.join(" ")); console.log("JQ7B", res.label, res.who, /No test ran/.test(res.next.say));
// JQ8: one step that ran a whole test file and printed this
writeFileSync(join(K, "test_a.py"), "x\n"); writeFileSync(join(K, "a.test.js"), "x\n"); const b64 = (s: string): string => Buffer.from(s).toString("base64");
const n = (cmd: string[], text: string): number => p.proofTestRuns(`LOKI-PROOF tok RAN 1: 0 ${b64(K)} ${b64(`${cmd.join("\0")}\0`)} ${b64(text)}`, "tok", K)[0]?.n ?? -1, py = ["python3", "-m", "unittest", "test_a.py"], mo = ["mocha", "a.test.js"], ut = (v: string): string => `....\n----\nRan 4 tests in 0.001s\n\n${v}\n`;
console.log("JQ8", n(py, ut("OK")), n(py, ut("OK (skipped=1)")), n(py, ut("OK (expected failures=1)")), n(mo, "\n  3 passing (4ms)\n"), n(mo, "\n  3 passing (4ms)\n  1 pending\n"), c.skipped(ut("OK (skipped=1, expected failures=2)")), c.skipped("  3 passing (4ms)\n  1 pending\n"), c.skipped(ut("OK")), c.skipped("2 pending\n3 passed in 0.1s\n"), ["test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out", "[INFO] Tests run: 4, Failures: 0, Errors: 0, Skipped: 1", "Tests:       1 todo, 3 passed, 4 total", "4 examples, 0 failures, 1 pending", "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out", "Tests:       4 passed, 4 total", "4 examples, 0 failures"].map((l) => +p.PARTLY_RUN.test(l)).join(""));
// the rule for a carried line: raised again, read as settled the same way, settled another way, compared again
const q = "open choice the issue does not decide, picked by the run: Open choice: a or b -> implement option 1: a. Evidence (precedent): x", cd = (a: string[], nrd?: string[], l = q): number => sl.carriedDecisions({ intake: { assumptions: a, continued_from: { for_person: [l] } }, implement: nrd ? { no_regression: { receipt: nrd } } : {} }).length, bc = "behavior change the issue does not decide: add(0) changed";
console.log("JQ1U", cd([]), cd(["Open choice: a or b -> implement option 1: a. Evidence (maintainer): y"]), cd(["Open choice: a or b -> implement option 2: b. Evidence (maintainer): y"]), cd([], undefined, bc), cd([], ["differential: 3 calls agree"], bc), cd([], ["NOT PROVEN: did not run"], bc));
TS
JQU="$(cd "$ROOT/loki-ts" && JQ_ROOT="$ROOT" JQ_DIR="$T/joins-unit" bun --no-env-file --config=/dev/null "$T/joins-unit.ts" 2>&1)"
has "joins JQ3: an earlier review counts for the same bytes only: not for a moved line, a changed binary file or a base that altered a reviewed file" "$JQU" "JQ3 true false false true false false"
has "joins JQ7: already there ends a start only while the target is where it was read, and an answer from reading alone says no test ran" "$JQU" "JQ7 0:read 0:tested start:again start:again"
has "joins JQ7: the result of reading alone asks the person to look" "$JQU" "JQ7B ALREADY_SATISFIED you true"
has "joins JQ8: tests that unittest, mocha and the other runners left out are skips, and the file is not read as fully run" "$JQU" "JQ8 4 0 0 3 0 3 1 0 0 1111000"
has "joins JQ1: a carried choice is settled by the same option decided, or by a whole comparison of this run, and by nothing else" "$JQU" "JQ1U 1 0 1 1 0 1"

# The same rules where a fix for a review was pushed and the whole pull request is checked after it.
#   JW25 a question a person has not answered is carried: it still holds the label, in the receipt and the result, and the status is not green (plant: takeStep
#        keeps only the check after a fix)
#   JW26 a conflict with the base starts a build session with the conflict as its task (plant: base_guard.ts continueBaseSync keeps checks_only)
OWENV+=(LOKI_PR_RESPOND_CMD= LOKI_WATCH_DIR="$OW/watch36" E2E_STUB_PROOF=multiply)
ow_new 36; ow "$OWN" start acme/one#7; ow_settle "$OWN"; JWB="$(sed -n 1p "$OW/prs/8")"; jq_open 0 "open note" "open choice the issue does not decide, picked by the run: Open choice: round or truncate -> no evidence picks one"
ow_ask 711 again; OW_MODE=apply ow "$OWN" start acme/one#7; JW25R="$RC"; ow_settle "$OWN"; JW25="$JW25R $(jq_run "round or truncate") $(grep -c implement "$OW/stub.log")"; JW25S="$(ow_said "$(ow_tip "$JWB")" | tail -1)"
[ "$JW25" = "6 NOT_PROVEN TESTED 1 1 1 you 2" ] && grep -q '^loki: Now the whole pull request is checked again after that fix$' <<< "$OUT" && grep -q '^loki: It still waits for your answer, and holds the label until then: ' <<< "$OUT" && [ -n "$JW25S" ] && ! grep -q '^success' <<< "$JW25S" \
    && ok "joins JW25: a question nobody answered still holds the label after a review fix and the check of the whole pull request" || { bad "joins JW25: '$JW25' (want 6 NOT_PROVEN TESTED 1 1 1 you 2), state '$JW25S'"; ow_show; }
ow_new 37; ow "$OWN" start acme/one#7; ow_settle "$OWN"; JWB="$(sed -n 1p "$OW/prs/8")"; ow_ask 712 once; JW26M="$(git --git-dir "$OW/origin.git" rev-parse main)"
rm -rf "$OW/jwmover"; git clone -q "$OW/origin.git" "$OW/jwmover"; printf 'export function power(a: number, b: number): number {\n  return a ** b;\n}\n' >> "$OW/jwmover/calc.ts"; git -C "$OW/jwmover" -c user.name=e2e -c user.email=e2e@example.invalid commit -qam "main adds power"; git -C "$OW/jwmover" push -q origin main
rm -f "$OW"/jw26.*; OWENV+=(E2E_STUB_PROMPT_LOG="$OW/jw26"); OW_MODE=apply ow "$OWN" start acme/one#7; OWENV+=(E2E_STUB_PROMPT_LOG=); ow_settle "$OWN"; git --git-dir "$OW/origin.git" update-ref refs/heads/main "$JW26M"
grep -q '^loki: Now the whole pull request is checked again after that fix$' <<< "$OUT" && ! grep -q "$JQN" <<< "$OUT" && grep -q 'FIRST TASK, before anything else: this branch is being merged with main' "$OW"/jw26.implement* 2>/dev/null \
    && ok "joins JW26: a conflict with the base after a review fix starts a build session that has it as its first task" || { bad "joins JW26: rc $RC, sessions $(tr '\n' ' ' < "$OW/stub.log")"; ow_show; }
rm -f "$OW/threads.json"; OWENV+=(E2E_STUB_PROOF= E2E_STUB_APPLY_PATCH= E2E_STUB_APPLY_MARK=)
#   JW27 a build that changed nothing opens no pull request and pushes nothing, and its next step is never "resume" (plant: seal.ts and hold_labels.ts do not look at shown)
ow_new 38; : > "$OW/gh.log"; OW_MODE=already ow "$OWN" start acme/one#7; ow_settle "$OWN"
[ "$RC" = 6 ] && [ -z "$(ls "$OW/prs")" ] && [ -z "$(git --git-dir "$OW/origin.git" for-each-ref "refs/heads/loki/$(ow_runs "$OWN")")" ] && ! grep -q '^pr create' "$OW/gh.log" && ! grep -Eq -- '--resume|could not be opened|work is on branch' <<< "$OUT" && grep -Eq '^Next: .*loki start acme/one#7 --fresh$' <<< "$OUT" && [ "$(grep -c '^Left: ' <<< "$OUT")" = 1 ] \
    && ok "joins JW27: a build that found the work there pushes nothing and says where to look" || { bad "joins JW27: rc $RC"; ow_show; }
# ---- LANE 3 legs (12.0.0) end ----

# ---- LANE 4 legs (12.0.0) begin ----
# ---- LANE 4 legs (12.0.0) end ----

# ---- LANE 5 legs (12.0.0) begin ----
# ---- LANE 5 legs (12.0.0) end ----

# ---- LANE 6 legs (12.0.0) begin ----
# ---- LANE 6 legs (12.0.0) end ----

# ---- LANE 7 legs (12.0.0) begin ----
# ---- LANE 7 legs (12.0.0) end ----

# ---- LANE 8 legs (12.0.0) begin ----
# ---- LANE 8 legs (12.0.0) end ----

# ---- LANE 9 legs (12.0.0) begin ----
# ---- LANE 9 legs (12.0.0) end ----

finish
