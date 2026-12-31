#!/usr/bin/env bash
# The first-touch path a new user takes.
#   tour:      `loki tour` replays the bundled demo receipt offline, prints the verifier's VERIFIED
#              line, then TAMPERED on a one-byte copy, and leaves the bundled files untouched.
#   L034 key:  with only ANTHROPIC_API_KEY and no claude CLI on PATH, preflight passes, doctor says
#              the API-key path is ready with no LOKI_SDK_MODE item, and `loki "<goal>"` runs end to
#              end on the bundled Agent SDK (a stub SDK binary, tests/min/fixtures/e2e/sdk) to VERIFIED.
#   L050 deps: that same run has no python3 and no jq on PATH and matches a control run that has
#              them (exit code, outcome, verify checks); doctor exits 0 and lists both as optional.
#   L035 all:  no git identity, no commits and a logged-out claude give one exit 2 with 3 numbered
#              blockers; --dry-run prints the same list; running the printed fixes verbatim passes.
#   L009 one engine: bare `loki start` and `loki quick` exit 64 with the loki "<goal>" usage; `loki start
#              ./prd.md`, `loki quickstart <prd> --yes` and `loki demo --yes` each seal an engine10 receipt;
#              no bun and LOKI_PROVIDER=foo each exit 2 with the fix; none writes .loki/autonomy-state.json.
#              quickstart in an empty folder and demo with no git identity still seal; LOKI_PRD_FILE is a bare
#              start's PRD; bare start outside a repo shows the sample; data commands ignore the provider.
#   One decision: autonomy/route.sh decides every start and quick shape, `start --attempts 1` included (stub bun and
#              bash CLI print the argv each case reached); LOKI_SDK_LOOP=1 prints one notice naming the default engine
#              and changes nothing else; `start --attempts 1` and LOKI_SDK_LOOP=1 each seal an engine10 receipt.
#              A PRD up to 100000 bytes runs engine10 (a 99 KB one with --session-model small seals on the claude CLI
#              invoker with every brief and argument under 128 KiB, and, with LOKI_SDK_MODE=full and no claude CLI, on the
#              SDK); a bigger one also runs engine10, handed over as its file (--prd PATH) under every provider and
#              SDK mode, and --dry-run previews it (no spec is refused for its size); --engine legacy and
#              LOKI_ENGINE=legacy are refused in one line (the legacy engine was removed).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. skills/fixtures/demo-receipt/pubkey.jwk replaced with {}: the tour stops printing VERIFIED.
#   26. loki-ts/src/runner/agent_fetch.ts: drop --ignore-scripts from the npm ci argv, or leave a failed fetch's .part folder, or fetch again when a copy is there: the L901 checks fail.
#   2. loki-ts/src/commands/doctor.ts claudeSdkReady returns false: the key-only preflight, doctor
#      and run checks fail (no_provider).
#   3. loki-ts/src/engine10/preflight.ts keeps only the first blocker: the L035 list checks fail.
#   4. autonomy/lib/setup-requirements.json python3 level back to required: the doctor checks fail.
#   5. autonomy/route.sh: a no-positional start returns undecided again (legacy cmd_start): the bare start checks fail.
#   6. autonomy/quickstart.sh: build with `cmd_start "$target" --yes --no-plan` again: the quickstart receipt check fails.
#   7. autonomy/loki cmd_demo: build with `cmd_start prd.md --simple --yes` again: the demo receipt check fails.
#   8. bin/loki: no working bun sets _e10=0 (legacy fallback) instead of exit 2: the no-bun checks fail.
#   9. autonomy/quickstart.sh: no LOKI_FIRST_RUN_FILES for the PRD it wrote: the empty-folder quickstart checks fail (exit 2).
#   10. loki-ts/src/util/first_run_repo.ts: no repo-local identity fallback: the no-identity demo, empty-folder and
#       no-template brief checks fail.
#   11. bin/loki: drop the data-command arm (provider checked for every engine10 call): keys export, verify,
#       export --sarif and the no-bun bare verify checks fail.
#   12. autonomy/route.sh: ignore LOKI_PRD_FILE: the LOKI_PRD_FILE start checks fail (exit 64).
#   13. autonomy/route.sh: no-repo sample branch without the legacy-flag guard: the outside-a-repo --openspec,
#       --bmad-project and --issue checks fail (they reach the legacy loop).
#   14. bin/loki: plan back in the data-command arm: the plan --spec provider checks fail.
#   15. autonomy/loki cmd_demo: no refusal for a --dir inside a repo: the outer-repo checks fail.
#   16. retired with the legacy engine (#777).
#   17. bin/loki: skip route.sh for --attempts again: the four --attempts 1 route checks and its receipt check fail.
#   18. autonomy/route.sh: _route_task_first returns at once: the start/quick "<task>" --help and quick --workspace checks fail.
#   19. bin/loki: drop the LOKI_SDK_LOOP notice: the three notice route checks and the notice-count check fail.
#   20. retired with the legacy engine (#777): --engine legacy is refused by route.sh before --attempts is read.
#   21. bin/loki: send LOKI_SDK_LOOP=1 start to the Bun start command before route.sh: three route checks and the
#       LOKI_SDK_LOOP receipt check fail.
#   22. autonomy/route.sh: a PRD over 100000 bytes inlined again (no --prd PATH): the four 100001-byte route checks fail.
#   23. autonomy/route.sh: accept --engine legacy again: the --engine legacy and LOKI_ENGINE=legacy refusal route checks fail.
#   24. retired with the legacy engine (#777).
#   25. loki-ts/src/commands/start.ts: the PRD_MAX refusal put back: the two over-100000-byte --dry-run checks fail.
#   First screen: in an empty folder with no git and a fresh HOME, `loki --help` exits 0, lists exactly the 11 core commands
#              (start chat status verify receipt stop undo deploy doctor config control), points a new user at
#              `loki doctor --fix`, shows none of the old front-page commands as a row (edit quick setup models plan resume
#              cost), and each of those old names still runs (--help exits 0).
#   26. registry.ts: cmd("quick", "HIDE" ...) to "KEEP": the first-screen rows check fails.
#   27. registry.ts renderHelp: drop the "Start here: loki doctor --fix" line: the first-screen hint check fails.
#   28. bin/loki: make `edit` exit 2: the old-names-still-run check fails.
#   29. bin/loki (#759): drop the `--` stop from the --verbose banner scan: the start --brief=--verbose route check fails.
#   First label (#923): on a machine that never ran Loki, doctor and the run say how long it has been, the run that gives the first label says the total, and
#              nothing is printed after it, in CI, or on a machine that ran Loki before. docs/QUICKSTART.md gives the four commands.
#   30. util/first_label.ts open(): drop the USED check: the upgraded-machine check fails.
#   31. util/first_label.ts roadNext: swap the git and model checks: the one-next-step check fails.
#   32. util/first_label.ts firstFix: change the regex: the first-thing-to-fix check fails.
# No network, no model, no real key: the fake key never leaves the machine (stubs answer every call).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
cd "$ROOT" || exit 2

echo "TEST: newcomer path (loki tour)"

export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
FX="$ROOT/skills/fixtures/demo-receipt"
for f in receipt.json events.jsonl pubkey.jwk; do
    [ -s "$FX/$f" ] && ok "fixture present: $f" || bad "fixture missing or empty: $f"
done
before="$(cat "$FX/receipt.json" "$FX/events.jsonl" "$FX/pubkey.jwk" | shasum -a 256 | cut -d' ' -f1)"

for launcher in bin/loki autonomy/loki; do
    for flag in --help -h; do
        info="$(bash "$launcher" tour "$flag" 2>&1)"; rc=$?
        if [ "$rc" = 0 ] && [[ "$info" == "Usage: loki tour"* ]] &&
           [[ "$info" == *"offline"* && "$info" == *"VERIFIED"* && "$info" == *"TAMPERED"* &&
              "$info" == *"loki tour --delivery"* && "$info" == *"scripted"* &&
              "$info" == *"loki tour --live"* && "$info" == *"model charges"* &&
              "$info" != *"loki demo"* && "$info" != *"Result: "* ]]; then
            ok "$launcher tour $flag distinguishes the sample, store and paid model"
        else
            bad "$launcher tour $flag does not describe the offline tour first"
        fi
    done
done

out="$(bash bin/loki tour 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "loki tour exits 0" || bad "loki tour exited $rc"
v_line="$(printf '%s\n' "$out" | grep -n 'Result: VERIFIED' | head -1 | cut -d: -f1)"
t_line="$(printf '%s\n' "$out" | grep -n 'Result: TAMPERED' | head -1 | cut -d: -f1)"
[ -n "$v_line" ] && ok "tour prints Result: VERIFIED" || bad "tour never prints Result: VERIFIED"
[ -n "$t_line" ] && ok "tour prints Result: TAMPERED for the one-byte copy" || bad "tour never prints Result: TAMPERED"
[ -n "$v_line" ] && [ -n "$t_line" ] && [ "$v_line" -lt "$t_line" ] && ok "VERIFIED comes before TAMPERED" || bad "tour verdict order is wrong"
has "tour says it is a sample" "$out" "This is a SAMPLE"

has_not() { grep -qF "$3" <<< "$2" && bad "$1" || ok "$1"; }
# The sample speaks today's words only, and the command it hands over is run as printed. Planted defects: "WITH GAPS" back in the text; `loki proof verify` as the command.
t_old="$(grep -E 'WITH GAPS|NOT VERIFIED|findings|proof verify|\$[1-9]' <<< "$out" | head -3)"
[ -z "$t_old" ] && ok "tour names no label but the four, no open finding and no cost" || bad "tour still says: $t_old"
has "tour names the test that proves the sample" "$out" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["proof"]["by"])' "$FX/receipt.json")"
t_cmd="$(sed -n 's/^  loki \(verify .*\)$/\1/p' <<< "$out" | head -1)"
t_run="$(eval "bash bin/loki $t_cmd" 2>&1)"; t_rc=$?
[ -n "$t_cmd" ] && [ "$t_rc" = 0 ] && grep -qx 'verdict: VERIFIED' <<< "$t_run" && ok "the command the tour hands over works as printed" || bad "the tour's command (loki $t_cmd) exited $t_rc: $(tail -2 <<< "$t_run")"
has_not "the offline tour never mentions spending" "$out" "makes real model calls"
# Live tour (loki tour --live = loki wow): a ready provider (a fake claude that logs every call) and no terminal.
# It must say it makes model calls and what it can cost, then spend nothing: no provider call, exit 2.
LV="$T/live-tour"; mkdir -p "$LV/bin" "$LV/home/.claude"
printf '#!/bin/sh\necho "$*" >> "%s/calls.log"\nexit 1\n' "$LV" > "$LV/bin/claude"; chmod +x "$LV/bin/claude"
lv_out="$(cd "$LV" && env -u LOKI_ASSUME_YES -u CI HOME="$LV/home" PATH="$LV/bin:$PATH" ANTHROPIC_API_KEY=sk-ant-test-not-a-real-key bash "$ROOT/bin/loki" tour --live </dev/null 2>&1)"; lv_rc=$?
[ "$lv_rc" = 2 ] && ok "loki tour --live with no terminal spends nothing and exits 2" || bad "loki tour --live with no terminal exited $lv_rc: $(printf '%s' "$lv_out" | tail -3)"
has "loki tour --live says it makes model calls and the most it can cost" "$lv_out" 'This makes real model calls through claude and can cost up to $2'
has "loki tour --live says nothing was spent" "$lv_out" "nothing was spent"
[ ! -s "$LV/calls.log" ] && ok "loki tour --live made no provider call before a yes" || bad "loki tour --live called the provider without a yes: $(head -2 "$LV/calls.log")"

after="$(cat "$FX/receipt.json" "$FX/events.jsonl" "$FX/pubkey.jwk" | shasum -a 256 | cut -d' ' -f1)"
[ "$before" = "$after" ] && ok "bundled fixture untouched by the tour" || bad "the tour modified the bundled fixture"

# ---------------------------------------------------------------------------
echo "TEST: newcomer path (first run: key only, optional tools, every blocker at once)"
E2E="$ROOT/tests/min/fixtures/e2e"
SDKNM="$E2E/sdk"
GOAL="add a multiply(a, b) function to calc.ts"
FAKEKEY="sk-ant-test-not-a-real-key"
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 120)

# A PATH with the system tools but no claude, python3 or jq: what a fresh machine or slim image has.
BARE="$T/bare-bin"; mkdir -p "$BARE"
for d in /usr/bin /bin; do
    for f in "$d"/*; do
        n="${f##*/}"
        case "$n" in claude|jq|python|python3*) continue ;; esac
        [ -e "$BARE/$n" ] || ln -s "$f" "$BARE/$n"
    done
done
for tool in bun git node; do p="$(command -v "$tool")" && ln -sf "$p" "$BARE/$tool"; done
for tool in claude jq python3; do
    PATH="$BARE" command -v "$tool" >/dev/null 2>&1 && bad "bare PATH still has $tool" || ok "bare PATH has no $tool"
done
# The control differs from the bare PATH only by python3 and jq: the caller's PATH may hold a real claude CLI, which a key-only run would reach.
OPT="$T/opt-bin"; mkdir -p "$OPT"
for tool in jq python3; do p="$(command -v "$tool")" && ln -sf "$p" "$OPT/$tool"; done
FULLPATH="$BARE:$OPT"

# fixture_repo <name> [noid] [nocommit] -> REPO: the e2e calc repo, with or without identity and a first commit
fixture_repo() {
    REPO="$T/$1"; mkdir -p "$REPO"; cp -R "$E2E/repo/." "$REPO/"
    git -C "$REPO" init -q -b main
    [ "${2:-}" = noid ] || { git -C "$REPO" config user.name e2e; git -C "$REPO" config user.email e2e@example.invalid; }
    [ "${3:-}" = nocommit ] || { git -C "$REPO" add calc.ts calc.test.ts bunfig.toml; git -C "$REPO" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m base; }
}
run_id() { sed -n 's/.*"run_id" *: *"\([^"]*\)".*/\1/p' "$1/.loki/engine.json" 2>/dev/null | head -1; }
# verify_checks <repo>: "<name>=<result>" for each verify check of the run, sorted
verify_checks() {
    local rid; rid="$(run_id "$1")"
    [ -n "$rid" ] && bun -e '
const ev = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
const v = ev.filter((e) => e.type === "stage.completed" && e.stage === "verify").pop();
console.log(((v && v.data && v.data.checks) || []).map((c) => `${c.name}=${c.result}`).sort().join(" "));' "$1/.loki/runs/$rid/events.jsonl"
}

# L034 unit: checkPreflight with no claude on PATH, a key set and the SDK binary present.
fixture_repo pf-key
pf() { # pf <repo> <env...> -> JSON {fatal, blocker} of checkPreflight
    local repo="$1"; shift
    env -i HOME="$HOME" PATH="$BARE" "$@" bun -e '
const { checkPreflight } = await import(process.argv[1]);
const r = await checkPreflight({ repoDir: process.argv[2], provider: "claude", pr: false, env: process.env });
console.log(JSON.stringify({ fatal: r.fatal, blocker: r.blocker ?? null }));' "$ROOT/loki-ts/src/engine10/preflight.ts" "$repo" 2>&1
}
r="$(pf "$REPO" ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM")"
[ "$r" = '{"fatal":null,"blocker":null}' ] && ok "L034 preflight: key + SDK binary, no claude CLI -> fatal null" || bad "L034 preflight refused a key-only host: $r"
r="$(pf "$REPO" LOKI_SDK_NODE_MODULES="$SDKNM")"
has "L034 preflight: no key and no CLI still refuses as no_provider" "$r" '"blocker":"no_provider"'
has "L034 preflight: that refusal offers the key as a fix" "$r" "export ANTHROPIC_API_KEY=<your key>"
r="$(pf "$REPO" ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" LOKI_E10_INVOKER=cli)"
has "L034 preflight: LOKI_E10_INVOKER=cli still needs the claude CLI" "$r" '"blocker":"no_provider"'

# L034 AC3 + L050 doctor: only a key, no claude, python3 or jq.
doc_env=(env -i HOME="$HOME" PATH="$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" LOKI_TS_ENTRY="$LOKI_TS_ENTRY")
out="$(cd "$T" && "${doc_env[@]}" bash "$ROOT/bin/loki" doctor --requirements 2>&1)"
has "L034 doctor --requirements: API-key path ready" "$out" "Anthropic API-key path (Agent SDK, no claude CLI): ready"
case "$out" in *LOKI_SDK_MODE*) bad "L034 doctor --requirements still asks for LOKI_SDK_MODE" ;; *) ok "L034 doctor --requirements has no LOKI_SDK_MODE item" ;; esac
has "L050 doctor --requirements: All paths ready without python3 and jq" "$out" "All paths: ready"
grep -q '\[MISS\] optional *Python 3.8' <<< "$out" && ok "L050 doctor lists Python 3.8 as optional" || bad "L050 doctor does not list Python as optional"
grep -q '\[MISS\] optional *jq' <<< "$out" && ok "L050 doctor lists jq as optional" || bad "L050 doctor does not list jq as optional"
has "doctor --requirements lists gh with what it is for" "$out" "gh, the GitHub CLI, logged in (issue refs and pull requests"
grep -q 'Node.js 18' "$ROOT/docs/QUICKSTART.md" && bad "QUICKSTART still names Node.js 18" || ok "QUICKSTART names the Node minimum the requirements table has"
grep -q 'gh auth login' "$ROOT/README.md" && grep -q 'gh auth login' "$ROOT/docs/INSTALLATION.md" && ok "README and INSTALLATION name gh and its login" || bad "README or INSTALLATION does not name gh"
out="$(cd "$T" && "${doc_env[@]}" LOKI_AIRGAP=true bash "$ROOT/bin/loki" doctor 2>&1)"; rc=$?
grep -Eq 'INFO.*Compared 0 of [1-9][0-9]* models.*unavailable' <<< "$out" && ok "offline model comparison is informational" || bad "offline doctor must report the unavailable model comparison"
[ "$rc" -eq 0 ] && ok "L050 loki doctor exits 0 with only a key, no python3, no jq" || { bad "loki doctor exited $rc on a key-only host"; printf '%s\n' "$out" | grep -E 'FAIL|^  - ' | sed 's/^/    | /'; }
has "L034 loki doctor names loki \"<goal>\" on the bundled SDK" "$out" 'loki "<goal>" needs no separate CLI'

# #901: the agent binary is not in the install; the API-key path fetches it once on first use. The network is a stub npm on PATH (it writes the platform binary where
# `npm ci --prefix` would), so nothing is downloaded; the real npm call is the same argv. A key-only host with no binary installed and npm on PATH is ready, one with no npm is not.
FB="$T/fetch-bin"; mkdir -p "$FB"
cat > "$FB/npm" <<'NPM'
#!/bin/sh
[ "$1" = "--version" ] && { echo 10.0.0; exit 0; }
echo "$@" >> "$FETCH_LOG"
[ -n "$FETCH_OFFLINE" ] && exit 1
prefix=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done
d="$prefix/node_modules/@anthropic-ai/claude-agent-sdk-stubplat"; mkdir -p "$d"; printf '#!/bin/sh\nexit 0\n' > "$d/claude"; chmod +x "$d/claude"
exit 0
NPM
chmod +x "$FB/npm"
FH="$T/fetch-home"; mkdir -p "$FH"; FLOG="$T/fetch.log"; : > "$FLOG"
fe=(env -i HOME="$FH" PATH="$FB:$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 FETCH_LOG="$FLOG")
fo="$(cd "$T" && "${fe[@]}" bun "$ROOT/loki-ts/src/cli.ts" doctor --fetch-agent 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "L901 doctor --fetch-agent fetches the binary and exits 0" || bad "L901 doctor --fetch-agent exited $rc: $fo"
has "L901 the fetch says what it fetched and its size" "$fo" "Fetched the Claude Agent SDK binary"
has "L901 the fetch names the pinned version" "$fo" "$(python3 -c 'import json; print(list(json.load(open("'"$ROOT"'/loki-ts/data/agent-sdk/package.json"))["optionalDependencies"].values())[0])')"
[ "$(grep -c '^ci --prefix' "$FLOG")" = 1 ] && has "L901 npm ci ran once, with scripts off" "$(cat "$FLOG")" "--ignore-scripts" || bad "L901 npm ci did not run exactly once: $(cat "$FLOG")"
ls "$FH"/.loki/agent-sdk/*/node_modules/@anthropic-ai/claude-agent-sdk-stubplat/claude >/dev/null 2>&1 && ok "L901 the binary is kept under ~/.loki/agent-sdk/<version>" || bad "L901 no fetched binary under $FH/.loki/agent-sdk"
: > "$FLOG"
fo="$(cd "$T" && "${fe[@]}" bun "$ROOT/loki-ts/src/cli.ts" doctor --fetch-agent 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ ! -s "$FLOG" ] && ok "L901 a second fetch finds the copy and downloads nothing" || bad "L901 the second fetch ran npm again (rc $rc): $(cat "$FLOG")"
FH2="$T/fetch-home2"; mkdir -p "$FH2"; : > "$FLOG"
fo="$(cd "$T" && env -i HOME="$FH2" PATH="$FB:$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 FETCH_OFFLINE=1 FETCH_LOG="$FLOG" bun "$ROOT/loki-ts/src/cli.ts" doctor --fetch-agent 2>&1)"; rc=$?
[ "$rc" -ne 0 ] && [ "$(printf '%s\n' "$fo" | grep -c 'could not reach the network')" = 1 ] && has "L901 with no network it refuses in one line that says how to fetch" "$(printf '%s\n' "$fo" | tail -1)" 'run `loki doctor --fetch-agent`' || bad "L901 the offline refusal is not one line (rc $rc): $fo"
ls "$FH2"/.loki/agent-sdk/ 2>/dev/null | grep -q . && bad "L901 a failed fetch left a folder behind: $(ls "$FH2"/.loki/agent-sdk)" || ok "L901 a failed fetch leaves nothing behind"
# The same machine, key only, no claude CLI: ready while npm can fetch, not ready with no npm; the Claude Code CLI invoker never asks for the binary.
rdy="$(cd "$T" && env -i HOME="$FH2" PATH="$FB:$BARE" ANTHROPIC_API_KEY="$FAKEKEY" bun -e 'const d = await import(process.argv[1]); console.log(JSON.stringify([d.claudeSdkReady(process.env), d.claudeSdkReady({ ...process.env, LOKI_E10_INVOKER: "cli" })]))' "$ROOT/loki-ts/src/commands/doctor.ts" 2>&1)"
[ "$rdy" = "[true,false]" ] && ok "L901 key only, no binary installed, npm on PATH: the API-key path is ready; the CLI invoker does not use it" || bad "L901 readiness is $rdy, want [true,false]"
rdy="$(cd "$T" && env -i HOME="$FH2" PATH="$BARE" ANTHROPIC_API_KEY="$FAKEKEY" bun -e 'const d = await import(process.argv[1]); console.log(JSON.stringify(d.claudeSdkReady({ ...process.env, LOKI_SDK_NODE_MODULES: process.argv[2] })))' "$ROOT/loki-ts/src/commands/doctor.ts" "$T/no-such-node-modules" 2>&1)"
[ "$rdy" = "false" ] && ok "L901 a seam that names a folder with no binary is not ready, whatever npm can fetch" || bad "L901 the seam folder with no binary read as $rdy"
# First hour: a setup that never asked for an integration is not warned about it, Bun is a required tool, and the one next step is the one command.
case "$out" in *"WARN"*"ChromaDB"*|*"WARN"*"OTEL"*|*"WARN"*"sentrux"*|*"WARN"*"LSP servers"*|*"WARN"*"MCP SDK"*|*"WARN"*"LOKI_MODEL_OVERRIDE"*|*"newer than the qualified"*) bad "doctor warns about an integration the default path does not use" ;; *) ok "doctor shows no warning row for an integration nobody turned on" ;; esac
has "doctor lists Bun under Required" "$(printf '%s\n' "$out" | sed -n '/^Required:/,/^AI Providers:/p')" "Bun (>= 1.3)"
has "doctor ends with one next step: loki \"<goal>\"" "$out" 'Next: loki "<goal>"'
case "$out" in *quickstart*|*"loki demo"*) bad "doctor still names quickstart or demo" ;; *) ok "doctor names neither quickstart nor demo" ;; esac
# A healthy default setup on the system bash prints no WARN row at all: an absent optional provider, an old bash and an unlinked skill are quiet rows.
case "$out" in *WARN*) bad "a healthy default setup prints a WARN row: $(printf '%s\n' "$out" | grep WARN | head -3 | tr '\n' '|')" ;; *) ok "a healthy default setup prints no WARN row" ;; esac
# Bun is the process running loki, so a plain npm install (Bun only under node_modules, none on PATH) passes doctor, with Bun as found.
NOBUN="$T/nobun-bin"; mkdir -p "$NOBUN"; for f in "$BARE"/*; do [ "${f##*/}" = bun ] || ln -s "$(readlink "$f" || echo "$f")" "$NOBUN/${f##*/}"; done
BUNBIN="$(command -v bun)"
PATH="$NOBUN" command -v bun >/dev/null 2>&1 && bad "the no-Bun PATH still has bun" || ok "the no-Bun PATH has no bun"
nb_out="$(cd "$T" && env -i HOME="$HOME" PATH="$NOBUN" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" "$BUNBIN" "$ROOT/loki-ts/src/cli.ts" doctor 2>&1)"; nb_rc=$?
[ "$nb_rc" -eq 0 ] && ok "doctor exits 0 when Bun runs loki but is not on PATH" || { bad "doctor exited $nb_rc with Bun off PATH"; printf '%s\n' "$nb_out" | grep -E 'FAIL|Blocking|^  - ' | sed 's/^/    | /'; }
case "$nb_out" in *"FAIL"*Bun*|*"Bun is not installed"*) bad "doctor says Bun is missing while it is running" ;; *) ok "doctor does not call the running Bun missing" ;; esac
nb_req="$(cd "$T" && env -i HOME="$HOME" PATH="$NOBUN" TERM=dumb LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" "$BUNBIN" "$ROOT/loki-ts/src/cli.ts" doctor --requirements 2>&1)"
grep -Eq '\[MISS\].*Bun' <<< "$nb_req" && bad "doctor --requirements calls the running Bun missing" || ok "doctor --requirements finds the running Bun"
grep -q '"id": "bun", "path": "common", "level": "required"' "$ROOT/autonomy/lib/setup-requirements.json" && ok "the requirements table lists Bun as required" || bad "the requirements table does not list Bun as required"
grep -q 'falls back to the slower bash' "$ROOT/autonomy/lib/setup-requirements.json" && bad "the requirements table still promises a bash fallback" || ok "the requirements table promises no bash fallback"
grep -q 'REQUIRED.*bun\|_lsw_tool bun REQUIRED' "$ROOT/autonomy/setup-wizard.sh" && ok "the setup wizard marks Bun required" || bad "the setup wizard does not mark Bun required"
grep -q 'bun (optional' "$ROOT/loki-ts/src/commands/doctor_fix.ts" && bad "doctor --fix still calls Bun optional" || ok "doctor --fix does not call Bun optional"
# doctor --fix links the Loki skill: a missing link is made, a dangling one is repaired, and doctor is clean after.
SKH="$T/skill-home"; mkdir -p "$SKH/.claude/skills" "$SKH/proj"; ln -s "$SKH/nowhere" "$SKH/.claude/skills/loki-mode"
sk_env=(env -i HOME="$SKH" PATH="$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM")
sk_before="$(cd "$SKH/proj" && "${sk_env[@]}" bash "$ROOT/bin/loki" doctor 2>&1)"
has "doctor names the fix for a broken skill link" "$sk_before" "loki doctor --fix"
(cd "$SKH/proj" && "${sk_env[@]}" bash "$ROOT/bin/loki" doctor --fix --yes >/dev/null 2>&1 </dev/null)
[ -f "$SKH/.claude/skills/loki-mode/SKILL.md" ] && ok "loki doctor --fix repaired the broken skill link" || bad "loki doctor --fix left the skill link broken"
sk_after="$(cd "$SKH/proj" && "${sk_env[@]}" bash "$ROOT/bin/loki" doctor 2>&1)"; sk_rc=$?
case "$sk_after" in *"broken symlink"*) bad "doctor still reports the skill link broken after the fix" ;; *) [ "$sk_rc" -eq 0 ] && ok "doctor is clean after the fix" || bad "doctor exits $sk_rc after the fix" ;; esac
rm -rf "$SKH/.claude"; mkdir -p "$SKH/.claude"
(cd "$SKH/proj" && "${sk_env[@]}" bash "$ROOT/bin/loki" doctor --fix --yes >/dev/null 2>&1 </dev/null)
[ -f "$SKH/.claude/skills/loki-mode/SKILL.md" ] && ok "loki doctor --fix links the skill into a fresh ~/.claude" || bad "loki doctor --fix made no skill link in a fresh ~/.claude"
# Home's legacy file and a project settings directory are different stores.
# Plant: always create .loki/config, or print the summary before repairs.
DFH="$T/doctor-home"; DFP="$T/doctor-project"
mkdir -p "$DFH/.loki" "$DFP/.loki"
printf '%s\n' "legacy settings" >"$DFH/.loki/config"
ln -s "$DFH" "$T/doctor-home-alias"
df_env=(env -i HOME="$DFH" PATH="$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM")
df_out="$(cd "$T/doctor-home-alias" && "${df_env[@]}" bash "$ROOT/bin/loki" doctor --fix </dev/null 2>&1)"; df_rc=$?
if [ "$df_rc" -eq 0 ] && [ "$(cat "$DFH/.loki/config")" = "legacy settings" ] && [ ! -e "$DFH/.config/loki-mode/settings.json" ] &&
    [[ "$df_out" == *"project folder"*"Summary:"* ]] && [[ "$df_out" != *"EEXIST"* && "$df_out" != *"loki config set provider"* ]]; then
    ok "doctor at HOME leaves the legacy file alone and reports readiness after repairs"
else
    bad "doctor tried to seed project settings at HOME"
fi
df_out="$(cd "$T/doctor-home-alias" && "${df_env[@]}" bash "$ROOT/bin/loki" config set provider claude </dev/null 2>&1)"; df_rc=$?
if [ "$df_rc" -eq 1 ] && [ "$(cat "$DFH/.loki/config")" = "legacy settings" ] &&
    [[ "$df_out" == *"project folder"*"--global"* && "$df_out" != *"Set provider ="* ]]; then
    ok "config set at HOME preserves the legacy file and explains the two scopes"
else
    bad "config set at HOME must not write project settings or claim success"
fi
printf '%s\n' "project conflict" >"$DFP/.loki/config"
df_out="$(cd "$DFP" && "${df_env[@]}" bash "$ROOT/bin/loki" doctor --fix --quiet </dev/null 2>&1)"; df_rc=$?
if [ "$df_rc" -eq 1 ] && [[ "$df_out" == *"Summary:"*"not a directory"* ]] && [[ "$df_out" != *"checks passed"* && "$df_out" != *"Ready:"* && "$df_out" != *"loki config set provider"* ]]; then
    ok "a conflicting project file blocks readiness in quiet mode"
else
    bad "doctor reported a blocked project as ready"
fi
df_json="$(cd "$DFP" && "${df_env[@]}" bash "$ROOT/bin/loki" doctor --fix --json </dev/null 2>/dev/null)"; df_rc=$?
if [ "$df_rc" -eq 1 ] && [ "$(cat "$DFP/.loki/config")" = "project conflict" ] &&
    python3 -I -c 'import json,sys; d=json.load(sys.stdin); assert not d["summary"]["ok"] and d["summary"]["failed"] >= 1 and any("not a directory" in f for f in d["fixes"]["failed"])' <<<"$df_json"; then
    ok "doctor JSON counts the blocked project and preserves the file"
else
    bad "doctor JSON missed a failed repair"
fi
mkdir -p "$DFP/other"
df_json="$(cd "$DFP/other" && "${df_env[@]}" bash "$ROOT/bin/loki" doctor --fix --json </dev/null 2>/dev/null)"; df_rc=$?
if [ "$df_rc" -eq 0 ] && [ -f "$DFP/other/.loki/config/settings.json" ] && [ "$(cat "$DFH/.loki/config")" = "legacy settings" ] &&
    python3 -I -c 'import json,sys; d=json.load(sys.stdin); assert d["summary"]["ok"] and not d["fixes"]["failed"]' <<<"$df_json"; then
    ok "a separate project receives its own settings even with a legacy home file"
else
    bad "doctor failed to prepare a clean project"
fi
grep -rq 'loki setup-skill' "$ROOT/docs/INSTALLATION.md" "$ROOT/README.md" "$ROOT/docs/QUICKSTART.md" && bad "a first-hour page names the folded setup-skill" || ok "no first-hour page names setup-skill"
grep -q 'LOKI_SDK_MODE' "$ROOT/autonomy/setup-wizard.sh" && bad "the setup wizard names LOKI_SDK_MODE" || ok "the setup wizard names no LOKI_SDK_MODE"

# Doctor passes nothing it did not see run, and --json fails what the text fails. Planted defects: checkTool ignores the exit code of --version; buildDoctorJson drops its
# sign-in, selected-provider or loki-installs row; an unreadable error log reads as no errors; --round-trip prints no result.
DW="$T/doctor-honest"; mkdir -p "$DW/home" "$DW/proj" "$DW/ok" "$DW/broken" "$DW/out"
printf '#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.336 (stub)"; exit 0; }\nif [ "$1 $2" = "auth status" ]; then echo "{\\"loggedIn\\":${DW_LOGIN:-true}}"; exit 0; fi\necho "OK sk-ant-api03-%s"\n' "$(printf 'A%.0s' $(seq 1 40))" > "$DW/ok/claude"
printf '#!/bin/sh\necho "cannot find module" >&2\nexit 1\n' > "$DW/broken/claude"; chmod +x "$DW/ok/claude" "$DW/broken/claude"
dw() { # dw <PATH prefix> <env...> -- <doctor args>
    local pre="$1" vars=(); shift
    while [ "$1" != -- ]; do vars+=("$1"); shift; done; shift
    (cd "$DW/proj" && env -i HOME="$DW/home" PATH="$pre:$BARE" TERM=dumb CI=true LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 LOKI_SDK_NODE_MODULES="$DW/none" ${vars[@]+"${vars[@]}"} bun "$ROOT/loki-ts/src/cli.ts" doctor "$@" </dev/null 2>/dev/null)
}
dw_row() { python3 -I -c 'import json,sys; d=json.load(sys.stdin); r=[c for c in d["checks"] if c["name"]==sys.argv[1]]; print(r[0]["status"] if r else "none", "ok" if d["summary"]["ok"] else "notok")' "$1"; }
out="$(dw "$DW/ok" --)"; rc=$?; r="$(dw "$DW/ok" -- --json | dw_row "Claude sign-in")"
[ "$rc:$r" = "0:none ok" ] && ok "doctor control: a signed-in claude passes in text and in JSON" || bad "doctor control gave $rc:$r: $(tail -5 <<< "$out")"
out="$(dw "$DW/broken" --)"; rc=$?; r="$(dw "$DW/broken" -- --json | dw_row "Claude CLI")"
[ "$rc:$r" = "1:warn notok" ] && ok "a claude that does not answer --version is no usable provider, in text and in JSON" || bad "broken claude gave $rc:$r"
has "the broken claude row says it is a broken install" "$out" "did not answer --version"
has "the blocker says to reinstall it" "$out" "No AI provider CLI that runs. Fix: reinstall claude"
out="$(dw "$DW/ok" DW_LOGIN=false --)"; rc=$?; r="$(dw "$DW/ok" DW_LOGIN=false -- --json | dw_row "Claude sign-in")"
[ "$rc:$r" = "1:fail notok" ] && ok "a signed-out claude fails --json as it fails the text" || bad "signed-out claude gave $rc:$r"
out="$(dw "$DW/ok" LOKI_PROVIDER=opencode --)"; rc=$?; r="$(dw "$DW/ok" LOKI_PROVIDER=opencode -- --json | dw_row "Selected provider")"
[ "$rc:$r" = "1:fail notok" ] && ok "a missing LOKI_PROVIDER CLI fails --json as it fails the text" || bad "missing selected provider gave $rc:$r"
for n in a b; do mkdir -p "$DW/$n/bin"; printf '#!/bin/sh\n' > "$DW/$n/bin/loki"; chmod +x "$DW/$n/bin/loki"; printf '{"version":"1.0.0"}\n' > "$DW/$n/package.json"; done
out="$(dw "$DW/ok:$DW/a/bin:$DW/b/bin" --)"; rc=$?; r="$(dw "$DW/ok:$DW/a/bin:$DW/b/bin" -- --json | dw_row "loki installs")"
[ "$rc:$r" = "1:fail notok" ] && ok "two loki installs on PATH fail --json as they fail the text" || bad "two installs gave $rc:$r"
mkdir -p "$DW/out/memory/.errors.log"
r="$(dw "$DW/ok" LOKI_DIR="$DW/out" -- --json | python3 -I -c 'import json,sys; m=json.load(sys.stdin)["memory"]; print(m["status"], bool(m["errors_log_path"]))')"
[ "$r" = "warn True" ] && ok "a memory error log that cannot be read is a warning, not a pass" || bad "unreadable memory log gave $r"
git -C "$DW/proj" init -q
out="$(dw "$DW/ok" LOKI_REPO_BASELINE=0 -- --repo --round-trip)"
has "doctor --repo --round-trip prints the result" "$out" "Round-trip: succeeded"
! grep -qF "sk-ant-api03-AAAA" "$DW/proj/.loki/state/readiness.jsonl" && ok "the round-trip record holds no key the provider echoed" || bad "the round-trip record holds a key"
printf '#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.336 (stub)"; exit 0; }\necho "credit balance is too low" >&2\nexit 1\n' > "$DW/out/claude"; chmod +x "$DW/out/claude"
out="$(dw "$DW/out" LOKI_REPO_BASELINE=0 -- --repo --round-trip)"
has "a failed round-trip prints its reason" "$out" "Round-trip: failed: credit balance is too low"

# L034 e2e + L050: `loki "<goal>"` on the bundled SDK path, no claude, python3 or jq; and a control run with them.
run_goal() { # run_goal <repo> <PATH> -> RC, OUT
    OUT="$(cd "$1" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_E10_INVOKER ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
        PATH="$2" ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" E2E_STUB_MODE=done E2E_STUB_PY="$(command -v python3)" E2E_SDK_STUB_LOG="$1.sdk.log" \
        LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$1.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$GOAL" --no-pr 2>&1)"
    RC=$?
}
fixture_repo key-bare
run_goal "$REPO" "$BARE"; bare_rc=$RC; bare_out="$OUT"; bare_repo="$REPO"
[ "$bare_rc" -eq 0 ] && ok "L034 key-only run on the bundled SDK exits 0" || { bad "L034 key-only run exited $bare_rc"; printf '%s\n' "$bare_out" | tail -15 | sed 's/^/    | /'; }
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$bare_out" && ok "L034 key-only run prints Outcome: VERIFIED" || bad "L034 key-only run did not reach VERIFIED"
[ -s "$bare_repo.sdk.log" ] && ok "L034 sessions ran through the SDK binary ($(wc -l < "$bare_repo.sdk.log" | tr -d ' ') calls)" || bad "L034 the SDK binary never ran"
{ grep -q 'export function multiply' "$bare_repo/calc.ts" || git -C "$bare_repo" for-each-ref --format='%(refname:short)' 'refs/heads/loki/' | while read -r b; do git -C "$bare_repo" show "$b:calc.ts"; done | grep -q 'export function multiply'; } && ok "L034 the session's change landed (checkout or run branch)" || bad "L034 calc.ts has no multiply()"
# S1b FINISH-LINE on the bundled SDK (the default invoker): an implement session whose final text has no finish line is resumed; each turn here is auto-compacted
# (E2E_SDK_STUB_COMPACT), so the implement record counts the compactions the SDK stream reported. It never finishes. Every acceptance line is met by Loki's
# own run of the proof script, but that script was written by the same session that wrote the code (a text goal has no independent prover), so the
# unfinished reply caps the run at NOT PROVEN (#841); only a proof an independent prover wrote turns it into a disclosure.
fixture_repo key-nofinish
OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_E10_INVOKER ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
    PATH="$BARE" ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" E2E_STUB_MODE=done E2E_STUB_NOFINISH=never E2E_SDK_STUB_COMPACT=1 \
    LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$REPO.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$GOAL" --no-pr 2>&1)"
SDKF="$(python3 -I -c 'import json,sys,glob
ev = glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl")
f = next((json.loads(l)["data"].get("finish") for l in open(ev[0]) if "\"stage.completed\"" in l and "\"implement\"" in l), None) if ev else None
print("none" if f is None else "%s|%s|%s" % (f.get("continues"), f.get("ended"), f.get("compactions")))' "$REPO" 2>/dev/null)"
# NO-DEFAULT-BUDGET: no continue count by default; the continues end on 2 rounds in a row without progress. Each continue reply here names only work the
# first reply already named (the docs for multiply) and no count, so neither is progress (util/conflict_resume.ts continueMoved): 2 continues.
case "$SDKF" in "2|no progress|"[1-9]*) grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$OUT" && grep -q 'implement ended without a finish line (no progress after 2 resumes): ' "$REPO"/.loki/runs/*/receipt.json && ! grep -q 'without a finish line[^"]*disclosed, does not cap' "$REPO"/.loki/runs/*/receipt.json \
    && ok "S1b SDK path: a reply with no finish line is resumed until 2 rounds in a row make no progress (2 continues, no count cap), the record counts the SDK's compactions (${SDKF##*|}), and with the proof written by the same session the unfinished reply caps the run (NOT_PROVEN, #841)" \
    || bad "S1b SDK path: finish $SDKF but outcome $(printf '%s\n' "$OUT" | grep '^Outcome:') or the unfinished line is missing or still disclosed on NOT PROVEN" ;;
  *) bad "S1b SDK path: finish record '$SDKF' (want 2|no progress|<compactions>)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /' ;; esac
fixture_repo key-full
run_goal "$REPO" "$FULLPATH"; full_rc=$RC; full_out="$OUT"; full_repo="$REPO"
bare_outcome="$(printf '%s\n' "$bare_out" | sed -n 's/^Outcome:[[:space:]]*//p' | head -1)"
full_outcome="$(printf '%s\n' "$full_out" | sed -n 's/^Outcome:[[:space:]]*//p' | head -1)"
bare_checks="$(verify_checks "$bare_repo")"; full_checks="$(verify_checks "$full_repo")"
echo "  L050 record: no python3/jq rc=$bare_rc outcome=$bare_outcome checks=[$bare_checks]; control rc=$full_rc outcome=$full_outcome checks=[$full_checks]"
not_run="$(printf '%s\n' $bare_checks | grep '=not_run$' || true)"
echo "  L050 record: checks that became not_run without python3/jq: ${not_run:-none}"
[ "$bare_rc" = "$full_rc" ] && [ -n "$bare_outcome" ] && [ "$bare_outcome" = "$full_outcome" ] && ok "L050 no python3/jq run matches the control (rc $full_rc, $full_outcome)" || bad "L050 outcome differs without python3/jq: rc $bare_rc/$full_rc outcome '$bare_outcome'/'$full_outcome'"
[ -n "$full_checks" ] && [ "$bare_checks" = "$full_checks" ] && ok "L050 verify checks identical with and without python3/jq" || bad "L050 verify checks differ: [$bare_checks] vs [$full_checks]"

# L035: no git identity, no commits, a logged-out claude -> one exit 2 listing all three, each with its fix.
STUB="$T/stub-bin"; mkdir -p "$STUB"; LOGIN="$T/claude-logged-in"
cat > "$STUB/claude" <<EOF
#!/bin/sh
if [ "\$1 \$2" = "auth status" ]; then if [ -f "$LOGIN" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi; exit 0; fi
if [ "\$1 \$2" = "auth login" ]; then : > "$LOGIN"; exit 0; fi
exec "$E2E/bin/claude" "\$@"
EOF
chmod +x "$STUB/claude"
fixture_repo l035 noid nocommit
l035_env=(env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL -u LOKI_SDK_NODE_MODULES -u LOKI_RECEIPT_SIGNING_KEY PATH="$STUB:$BARE" LOKI_E10_INVOKER=cli E2E_STUB_MODE=done LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l035.pem")
out="$(cd "$REPO" && "${l035_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$GOAL" --no-pr 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && ok "L035 first run exits 2" || bad "L035 first run exited $rc"
has "L035 says how many things to fix" "$out" "3 things to fix before this run can start:"
blk="$(printf '%s\n' "$out" | grep -E '^  [0-9]+\. ')"
[ "$(printf '%s\n' "$blk" | grep -c .)" -eq 3 ] && ok "L035 exactly 3 numbered blockers" || bad "L035 numbered blockers: $(printf '%s\n' "$blk" | grep -c .)"
grep -q '^  1\. git identity is not set; run: ' <<< "$blk" && ok "L035 1: git identity with its fix" || bad "L035 line 1 is not the identity fix"
grep -q '^  2\. repository has no commits; run: ' <<< "$blk" && ok "L035 2: no commits with its fix" || bad "L035 line 2 is not the first-commit fix"
grep -q '^  3\. claude is not logged in; run: ' <<< "$blk" && ok "L035 3: logged-out claude with its fix" || bad "L035 line 3 is not the login fix"
dry="$(cd "$REPO" && "${l035_env[@]}" bash "$ROOT/bin/loki" start --dry-run "$GOAL" 2>&1)"; drc=$?
[ "$drc" -eq 2 ] && [ -n "$blk" ] && [ "$(printf '%s\n' "$dry" | grep -E '^  [0-9]+\. ')" = "$blk" ] && ok "L035 --dry-run reports the same 3 blockers" || { bad "L035 --dry-run differs (rc $drc)"; printf '%s\n' "$dry" | tail -6 | sed 's/^/    | /'; }
# Apply each printed fix verbatim: the text after "run: ", up to a trailing parenthesised alternative.
while IFS= read -r line; do
    case "$line" in *"; run: "*) ;; *) continue ;; esac # a blocker with no copy-paste fix already failed above
    fix="$(printf '%s\n' "$line" | sed -e 's/^.*; run: //' -e 's/ (or .*)$//')"
    (cd "$REPO" && PATH="$STUB:$BARE" bash -c "$fix" >/dev/null 2>&1) && ok "L035 printed fix runs: $fix" || bad "L035 printed fix failed: $fix"
done <<< "$blk"
out="$(cd "$REPO" && "${l035_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$GOAL" --no-pr 2>&1)"; rc=$?
[ -n "$(run_id "$REPO")" ] && [ "$rc" -ne 2 ] && ok "L035 after the printed fixes the next run passes preflight (exit $rc)" || { bad "L035 still refused after the printed fixes (exit $rc)"; printf '%s\n' "$out" | tail -6 | sed 's/^/    | /'; }

# ---------------------------------------------------------------------------
echo "TEST: newcomer path (L009: every first-run entry point runs the default engine, never the legacy loop)"
# The legacy loop (autonomy/run.sh) writes .loki/autonomy-state.json; engine10 seals .loki/runs/e10-*/receipt.json.
printf '[user]\n\tname = e2e\n\temail = e2e@example.invalid\n' > "$HOME/.gitconfig"
l009_env=(env -u ANTHROPIC_API_KEY -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_PROVIDER -u LOKI_ENGINE PATH="$E2E/bin:$BARE" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$E2E/bin/claude" E2E_STUB_MODE=done)
no_legacy() { [ ! -e "$1/.loki/autonomy-state.json" ] && ok "L009 $2: no legacy state (.loki/autonomy-state.json)" || bad "L009 $2 ran the legacy loop"; }
e10_receipt() { ls "$1"/.loki/runs/e10-*/receipt.json >/dev/null 2>&1 && ok "L009 $2: engine10 sealed a receipt" || bad "L009 $2: no .loki/runs/e10-*/receipt.json"; }
fixture_repo l009-bare
out="$(cd "$REPO" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 64 ] && ok "L009 bare loki start exits 64" || bad "L009 bare loki start exited $rc"
has "L009 bare loki start prints the goal usage" "$out" 'usage: loki "<goal>"'
no_legacy "$REPO" "bare start"
out="$(cd "$REPO" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" quick </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 64 ] && ok "L009 bare loki quick exits 64" || bad "L009 bare loki quick exited $rc"
no_legacy "$REPO" "bare quick"
fixture_repo l009-prd
printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n' > "$REPO/prd.md"
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009a.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start ./prd.md --no-pr </dev/null 2>&1)"; rc=$?
e10_receipt "$REPO" "start ./prd.md"; no_legacy "$REPO" "start ./prd.md"
fixture_repo l009-qs
printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n' > "$T/l009-prd.md"
# quickstart's plan step runs the PRD estimator, which needs python3 (absent from BARE).
out="$(cd "$REPO" && "${l009_env[@]}" PATH="$E2E/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009b.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" quickstart "$T/l009-prd.md" --yes </dev/null 2>&1)"; rc=$?
e10_receipt "$REPO" "quickstart <prd> --yes"; no_legacy "$REPO" "quickstart"
NOID=(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1) # a machine with no git identity
DEMO="$T/l009-demo"
out="$("${l009_env[@]}" "${NOID[@]}" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009c.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" demo --yes --dir "$DEMO" </dev/null 2>&1)"; rc=$?
e10_receipt "$DEMO" "demo --yes with no git identity"; no_legacy "$DEMO" "demo"
# quickstart in an EMPTY folder that is not a repo, with no git identity: quickstart writes prd.md, then makes the repo.
QSE="$T/l009-qs-empty"; mkdir -p "$QSE"
out="$(cd "$QSE" && "${l009_env[@]}" "${NOID[@]}" PATH="$E2E/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009d.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" quickstart "$T/l009-prd.md" --yes </dev/null 2>&1)"; rc=$?
[ "$rc" -ne 2 ] && ok "L009 quickstart in an empty folder does not exit 2 (exit $rc)" || { bad "L009 quickstart in an empty folder exited 2"; printf '%s\n' "$out" | tail -4 | sed 's/^/    | /'; }
e10_receipt "$QSE" "quickstart in an empty folder"; no_legacy "$QSE" "quickstart in an empty folder"
# quickstart with a brief that matches no template writes no file; the empty folder plus no identity still runs.
QSB="$T/l009-qs-brief"; mkdir -p "$QSB"
out="$(cd "$QSB" && "${l009_env[@]}" "${NOID[@]}" PATH="$E2E/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009f.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" quickstart "zxqv wibble frobnicator quuxifier" --yes </dev/null 2>&1)"; rc=$?
[ "$rc" -ne 2 ] && ok "L009 quickstart brief with no template, empty folder, no identity: not exit 2 (exit $rc)" || { bad "L009 quickstart brief with no template exited 2"; printf '%s\n' "$out" | tail -4 | sed 's/^/    | /'; }
e10_receipt "$QSB" "quickstart brief with no template"; no_legacy "$QSB" "quickstart brief with no template"
# LOKI_PRD_FILE is the PRD of a bare start (loki start --help documents it).
fixture_repo l009-prdenv
printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n' > "$REPO/prd.md"
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_PRD_FILE=./prd.md LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009e.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start --no-pr </dev/null 2>&1)"; rc=$?
[ "$rc" -ne 64 ] && ok "L009 LOKI_PRD_FILE start is not the no-goal usage (exit $rc)" || bad "L009 LOKI_PRD_FILE start ignored the PRD (exit 64)"
e10_receipt "$REPO" "LOKI_PRD_FILE start"
# Bare start outside a repo shows the offline sample receipt and spends nothing (README).
NR="$T/l009-norepo"; mkdir -p "$NR"
out="$(cd "$NR" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "L009 bare start outside a repo exits 0" || bad "L009 bare start outside a repo exited $rc"
has "L009 bare start outside a repo shows the sample receipt" "$out" "here is a real receipt"
case "$out" in *"No live provider"*|*"Ready for your repo? loki start"*) bad "bare start outside a repo says no provider is live, or points back at itself" ;; *) ok "bare start outside a repo makes no false provider claim and does not point back at itself" ;; esac
[ "$(printf '%s\n' "$out" | tail -1)" = 'To build something real, cd into a git repository and run: loki "<goal>"' ] && ok "bare start outside a repo ends with the one next step" || bad "bare start outside a repo ends with: $(printf '%s\n' "$out" | tail -1)"
no_legacy "$NR" "bare start outside a repo"
renamed_words="$(cd "$ROOT/loki-ts" && bun -e 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => (c.cls === "FOLD" || c.cls === "REMOVED") && c.name !== "verify-pr").map((c) => c.name).join(" "))' 2>&1)"
sc_hit=""; for w in $renamed_words; do grep -Eq "(^|[^A-Za-z-])loki $w( |$)" <<< "$out" && sc_hit="$sc_hit $w"; done
[ -z "$sc_hit" ] && ok "bare start outside a repo names no renamed or removed command anywhere in its output" || bad "bare start outside a repo names a renamed or removed command:$sc_hit"
# A legacy-only flag outside a repo is refused like anywhere else; it never reaches the legacy loop.
mkdir -p "$NR/spec"
for fl in "--openspec $NR/spec --yes" "--bmad-project $NR/spec" "--issue 5"; do
    out="$(cd "$NR" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start ${fl} </dev/null 2>&1)"; rc=$?
    [ "$rc" -eq 2 ] && ok "L009 start ${fl%% *} outside a repo exits 2" || bad "L009 start ${fl%% *} outside a repo exited $rc"
    has "L009 start ${fl%% *} outside a repo is refused" "$out" "is not supported by the Loki 10 engine"
    no_legacy "$NR" "start ${fl%% *} outside a repo"
done
# An interrupted run of the removed previous loop is named, with how to start the task again on the Loki 10 engine.
fixture_repo l009-oldrun
mkdir -p "$REPO/.loki" "$REPO/sub"; printf '{"status": "interrupted", "iteration": 3, "prdPath": ""}\n' > "$REPO/.loki/autonomy-state.json"
out="$(cd "$REPO/sub" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start </dev/null 2>&1)"; rc=$?
has "L009 bare start (from a subfolder) names the removed loop's run and how to start again" "$out" "cannot be continued; start the task again with: loki start"
# A demo --dir inside someone else's repo is refused with one line; the enclosing checkout is never touched.
OUTER="$T/l009-outer"; mkdir -p "$OUTER"
git -C "$OUTER" init -q -b main; printf 'x\n' > "$OUTER/a.txt"; git -C "$OUTER" add a.txt
git -C "$OUTER" -c user.name=o -c user.email=o@example.invalid commit -q -m outer; printf 'mine\n' > "$OUTER/untracked.txt"
before="$(git -C "$OUTER" reflog | wc -l | tr -d ' ') $(git -C "$OUTER" symbolic-ref --short HEAD) $(git -C "$OUTER" rev-parse HEAD) $(git -C "$OUTER" branch --list | wc -l | tr -d ' ')"
out="$("${l009_env[@]}" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009g.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" demo --yes --dir "$OUTER/demo-x" </dev/null 2>&1)"; rc=$?
after="$(git -C "$OUTER" reflog | wc -l | tr -d ' ') $(git -C "$OUTER" symbolic-ref --short HEAD) $(git -C "$OUTER" rev-parse HEAD) $(git -C "$OUTER" branch --list | wc -l | tr -d ' ')"
[ "$rc" -eq 2 ] && ok "L009 demo --dir inside a repo exits 2" || bad "L009 demo --dir inside a repo exited $rc"
has "L009 demo --dir inside a repo says why" "$out" "is inside the git repository"
[ "$before" = "$after" ] && ok "L009 demo --dir inside a repo: outer reflog, branch, HEAD and branch list untouched" || bad "L009 demo --dir inside a repo changed the outer repo ($before -> $after)"
[ ! -e "$OUTER/.loki" ] && [ ! -e "$OUTER/demo-x" ] && ok "L009 demo --dir inside a repo: nothing written in the outer repo" || bad "L009 demo --dir inside a repo wrote into the outer repo"
[ "$(cat "$OUTER/untracked.txt")" = mine ] && ok "L009 demo --dir inside a repo: outer untracked file kept" || bad "L009 demo --dir inside a repo changed the outer untracked file"
# First-run init details: a directory named in LOKI_FIRST_RUN_FILES never counts as a file Loki wrote, and a user's
# global name is kept when only the email is missing.
fr() { # fr <dir> <global gitconfig> <first-run files> -> init result JSON
    env -i HOME="$HOME" PATH="$PATH" GIT_CONFIG_GLOBAL="$2" GIT_CONFIG_NOSYSTEM=1 bun -e '
const { initEmptyRepo } = await import(process.argv[1] + "/loki-ts/src/util/first_run_repo.ts");
console.log(JSON.stringify(await initEmptyRepo(process.argv[2], { ...process.env, LOKI_FIRST_RUN_FILES: process.argv[3] })));' "$ROOT" "$1" "$3"
}
FRD="$T/l009-fr-dir"; mkdir -p "$FRD/prd.md"
has "L009 first-run init: a directory named in LOKI_FIRST_RUN_FILES is not a written file" "$(fr "$FRD" /dev/null prd.md)" "not empty"
FRN="$T/l009-fr-name"; mkdir -p "$FRN"; printf '# PRD\n' > "$FRN/prd.md"; printf '[user]\n\tname = Real Person\n' > "$T/name-only.gitconfig"
r="$(fr "$FRN" "$T/name-only.gitconfig" prd.md)"
[ "$(GIT_CONFIG_GLOBAL="$T/name-only.gitconfig" git -C "$FRN" config user.name)" = "Real Person" ] && ok "L009 first-run init keeps the global name" || bad "L009 first-run init overrode the global name ($r)"
[ "$(git -C "$FRN" config --local user.email)" = "loki@localhost" ] && ok "L009 first-run init sets only the missing email" || bad "L009 first-run init did not set the missing email"
[ -z "$(git -C "$FRN" config --local user.name)" ] && ok "L009 first-run init sets no repo-local name when the user has one" || bad "L009 first-run init set a repo-local name"
[ "$(git -C "$FRN" ls-files)" = "prd.md" ] && ok "L009 first-run init commits the PRD it was told about" || bad "L009 first-run init did not commit prd.md"
# --issue N points to the issue-ref form.
out="$(cd "$REPO" && "${l009_env[@]}" bash "$ROOT/bin/loki" start --issue 5 </dev/null 2>&1)"; rc=$?
has "L009 --issue N points to loki start owner/repo#N" "$out" "loki start owner/repo#N"
# No working bun: exit 2 with the install command, nothing runs. bun on PATH is the only one (no bundled @oven/bun-* here).
NOBUN="$T/nobun-bin"; mkdir -p "$NOBUN"
for f in "$BARE"/*; do [ "${f##*/}" = bun ] || ln -s "$f" "$NOBUN/${f##*/}"; done
fixture_repo l009-nobun
if ls "$ROOT"/node_modules/@oven/bun-*/bin/bun >/dev/null 2>&1; then
    ok "L009 no-bun leg not applicable: this checkout bundles bun"
else
    out="$(cd "$REPO" && "${l009_env[@]}" PATH="$E2E/bin:$NOBUN" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "fix the login bug" </dev/null 2>&1)"; rc=$?
    [ "$rc" -eq 2 ] && ok "L009 no bun: exits 2" || bad "L009 no bun: exited $rc"
    has "L009 no bun: prints the install command" "$out" "curl -fsSL https://bun.sh/install | bash"
    no_legacy "$REPO" "no bun"
    # verify is one TypeScript command: with no bun every form of it is refused with the way to get one.
    out="$(cd "$T/l009-prd" && "${l009_env[@]}" PATH="$E2E/bin:$NOBUN" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" verify </dev/null 2>&1)"; rc=$?
    [ "$rc" -eq 2 ] && ok "L009 no bun: bare verify exits 2" || bad "L009 no bun: bare verify exited $rc"
    has "L009 no bun: bare verify prints the install command" "$out" "curl -fsSL https://bun.sh/install | bash"
    out="$(cd "$T/l009-prd" && "${l009_env[@]}" PATH="$E2E/bin:$NOBUN" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" verify e10-20260101T000000Z-abcd </dev/null 2>&1)"; rc=$?
    [ "$rc" -eq 2 ] && ok "L009 no bun: verify <run-id> exits 2" || bad "L009 no bun: verify <run-id> exited $rc"
    has "L009 no bun: verify <run-id> prints the install command" "$out" "curl -fsSL https://bun.sh/install | bash"
fi
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_PROVIDER=foo ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "fix the login bug" </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && ok "L009 LOKI_PROVIDER=foo exits 2" || bad "L009 LOKI_PROVIDER=foo exited $rc"
has "L009 LOKI_PROVIDER=foo names the two providers" "$out" "use one of: claude, opencode"
# plan --spec drafts the spec in a model session, so it checks the provider like a run.
out="$(cd "$T/l009-prd" && "${l009_env[@]}" LOKI_PROVIDER=foo ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" plan "add a multiply function" --spec </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && ok "L009 LOKI_PROVIDER=foo plan --spec exits 2" || bad "L009 LOKI_PROVIDER=foo plan --spec exited $rc"
has "L009 LOKI_PROVIDER=foo plan --spec prints the provider fix" "$out" "use one of: claude, opencode"
# Commands that start no model session never check the provider.
for cmd in "keys export" "verify --pubkey $T/none.jwk" "export --sarif" "verify"; do
    out="$(cd "$T/l009-prd" && "${l009_env[@]}" LOKI_PROVIDER=foo LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009a.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" ${cmd} </dev/null 2>&1)"; rc=$?
    case "$out" in *"is not supported"*) bad "L009 LOKI_PROVIDER=foo blocks loki $cmd (exit $rc)" ;; *) ok "L009 LOKI_PROVIDER=foo does not block loki ${cmd%% $T*} (exit $rc)" ;; esac
done
no_legacy "$REPO" "LOKI_PROVIDER=foo"

# ---------------------------------------------------------------------------
echo "TEST: newcomer path (one start decision: autonomy/route.sh; no separate Bun loop)"
# bin/loki + route.sh in a copy whose bun and bash CLI print the argv they were handed, so each case shows where it went.
RT="$T/route-root"; mkdir -p "$RT/bin" "$RT/providers" "$RT/autonomy/lib" "$RT/loki-ts/dist" "$T/route-sb"
cp bin/loki "$RT/bin/loki"; cp autonomy/route.sh "$RT/autonomy/route.sh"; cp VERSION "$RT/VERSION"; cp providers/loader.sh "$RT/providers/loader.sh"
printf '// stub\n' > "$RT/loki-ts/dist/loki.js"
printf '#!/usr/bin/env bash\necho "BASH: $*"\n' > "$RT/autonomy/loki"
printf '#!/usr/bin/env bash\n[ "${1:-}" = --version ] && { echo 1.3.13; exit 0; }\na=(); for x in "$@"; do case "$x" in --no-env-file|--config=/dev/null|*/loki-ts/dist/loki.js) ;; *) a+=("$x") ;; esac; done\necho "BUN: ${a[*]}"\n' > "$T/route-sb/bun"
chmod +x "$RT/autonomy/loki" "$T/route-sb/bun"
RR="$T/route-repo"; mkdir -p "$RR"; git -C "$RR" init -q; printf 'Add x.\n' > "$RR/prd.md"
rt() { (cd "$RR" && env -u LOKI_SDK_LOOP -u LOKI_SDK_MODE -u LOKI_PROVIDER -u LOKI_ENGINE -u LOKI_TS_ENTRY "$@" 2>&1 </dev/null) | tr '\n' '~'; }
route_is() { # route_is "<description>" "<expected output, lines joined by ~>" [VAR=value ...] -- <loki args...>
    local d="$1" want="$2" got; shift 2
    local -a ev=(); while [ "$1" != "--" ]; do ev+=("$1"); shift; done; shift
    got="$(rt ${ev[@]+"${ev[@]}"} PATH="$T/route-sb:/usr/bin:/bin" bash "$RT/bin/loki" "$@")"
    [ "$got" = "$want" ] && ok "route: $d" || bad "route: $d (got: $got)"
}
route_is "FR01 a bare PR URL is verify-pr" "BUN: verify-pr https://github.com/o/r/pull/5~" -- https://github.com/o/r/pull/5
route_is "FR01 a one-word #N reaches engine10" "BUN: engine10 #12~" -- "#12"
route_is "FR01 #12x stays on the legacy CLI" "BASH: #12x~" -- "#12x"
# acc-156: route.sh shows the model engine10 will pin when none is named; its literal must equal DEFAULT_SESSION_MODEL in the TS source
dsm_ts="$(sed -n 's/^export const DEFAULT_SESSION_MODEL = "\(.*\)";$/\1/p' "$ROOT/loki-ts/src/util/claude_model.ts")"
dsm_rt="$(env -u LOKI_SESSION_MODEL -u LOKI_MODEL_OVERRIDE -u LOKI_MODEL_ROUTE -u LOKI_MODEL_DEVELOPMENT -u LOKI_CLAUDE_MODEL_DEVELOPMENT -u LOKI_DEFAULT_SESSION_MODEL -u LOKI_PROVIDER bash "$ROOT/bin/loki" route --json "add a function" 2>/dev/null | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("model",""))' 2>/dev/null)"
dsm_pv="$(env -u LOKI_SESSION_MODEL -u LOKI_MODEL_OVERRIDE -u LOKI_PROVIDER LOKI_DEFAULT_SESSION_MODEL=provider bash "$ROOT/bin/loki" route --json "add a function" 2>/dev/null | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("model",""))' 2>/dev/null)"
[ -n "$dsm_ts" ] && [ "$dsm_rt" = "$dsm_ts (Loki default)" ] && [ "$dsm_pv" = "claude (provider default)" ] && ok "acc-156 route shows the Loki default model ($dsm_rt) and =provider shows the CLI default" || bad "acc-156 route model: ts '$dsm_ts' route '$dsm_rt' provider '$dsm_pv'"
route_is "FR01 a plain one-word stays on the legacy CLI" "BASH: fixit~" -- fixit
route_is "start --attempts 1 <prd> runs engine10 like a plain start" "BUN: engine10 -- Add x.~" -- start --attempts 1 prd.md
route_is "start --attempts 1 flag-first brief runs engine10" "BUN: engine10 fix x --no-pr~" -- start --attempts 1 --no-pr "fix x"
route_is "start --attempts 1 with --parallel is refused by route.sh" "loki: flag --parallel is not supported by the Loki 10 engine; --parallel takes a number and runs several issues at once: loki start owner/repo --label L --parallel K (also loki issues run --parallel K)~" -- start --attempts 1 "fix x" --parallel
route_is "start --attempts 1 --engine legacy is refused: the legacy engine was removed" "loki: the legacy engine was removed; drop --engine legacy (and unset LOKI_ENGINE) and the same task runs on the Loki 10 engine~" -- start --attempts 1 --engine legacy prd.md
route_is "start --attempts 3 goes to the Bun attempts command" "BUN: start --attempts 3 fix x~" -- start --attempts 3 "fix x"
route_is "start <prd> runs engine10" "BUN: engine10 -- Add x.~" -- start prd.md
route_is "start \"<task>\" --help shows the engine10 help" "BUN: engine10 fix the login bug --help~" -- start "fix the login bug" --help
route_is "start owner/repo#N --help shows the engine10 help" "BUN: engine10 owner/repo#12 --help~" -- start owner/repo#12 --help
route_is "start --help is the bash start help" "BASH: start --help~" -- start --help
route_is "start --workspace runs in the Bun start command" "BUN: start --workspace ws fix it now~" -- start --workspace ws "fix it now"
route_is "start --deploy runs in the Bun start command, not in bash" "BUN: start --deploy fix it now --health-url http://x.test~" -- start --deploy "fix it now" --health-url http://x.test
route_is "loki deploy runs in the Bun CLI" "BUN: deploy --help~" -- deploy --help
route_is "loki workspace runs in the Bun CLI" "BUN: workspace list~" -- workspace list
route_is "quick \"<task>\" runs engine10 without a PR" "BUN: engine10 --no-pr fix the bug~" -- quick "fix the bug"
route_is "quick \"<task>\" --help shows the engine10 help" "BUN: engine10 --no-pr fix the bug --help~" -- quick "fix the bug" --help
route_is "quick --help is the bash quick help" "BASH: quick --help~" -- quick --help
route_is "quick \"<task>\" --workspace goes to engine10 as given" "BUN: engine10 --no-pr fix x --workspace ws~" -- quick "fix x" --workspace ws
SDKN="loki: LOKI_SDK_LOOP no longer selects a separate loop; the default engine is Loki 10 (engine10)."
route_is "LOKI_SDK_LOOP=1 start <prd>: one-line notice, then engine10" "$SDKN~BUN: engine10 -- Add x.~" LOKI_SDK_LOOP=1 -- start prd.md
route_is "LOKI_SDK_LOOP=true start --help: notice, then the bash start help" "$SDKN~BASH: start --help~" LOKI_SDK_LOOP=true -- start --help
route_is "LOKI_SDK_LOOP=1 start --workspace: notice, then the Bun start command" "$SDKN~BUN: start --workspace ws fix x~" LOKI_SDK_LOOP=1 -- start --workspace ws "fix x"
route_is "LOKI_SDK_MODE=full start <prd>: no notice, engine10" "BUN: engine10 -- Add x.~" LOKI_SDK_MODE=full -- start prd.md
route_is "LOKI_SDK_LOOP=1 quick: no notice (quick never had a separate loop)" "BUN: engine10 --no-pr fix the bug~" LOKI_SDK_LOOP=1 -- quick "fix the bug"
head -c 100000 /dev/zero | tr '\0' 'a' > "$RR/cap.md"; head -c 100001 /dev/zero | tr '\0' 'a' > "$RR/big.md"
route_is "start <100000-byte PRD> runs engine10" "BUN: engine10 -- $(cat "$RR/cap.md")~" -- start cap.md
route_is "#759 start --brief=-h: the flag-shaped brief reaches engine10 as the task, after --" "BUN: engine10 --words -- -h~" -- start --brief=-h
route_is "#759 start --brief=--verbose: the task word is no flag (no --verbose banner, no engine10 flag)" "BUN: engine10 --words -- --verbose~" -- start --brief=--verbose
BIGN="BUN: engine10 --prd $(cd "$RR" && pwd -P)/big.md~" # BIG-SPEC: a PRD over 100000 bytes runs engine10 as its file, never inlined, never refused
route_is "start <100001-byte PRD> runs engine10 with the file, not its text" "$BIGN" -- start big.md
route_is "LOKI_SDK_MODE=full start <100001-byte PRD> runs engine10 with the file" "$BIGN" LOKI_SDK_MODE=full -- start big.md
route_is "LOKI_SDK_MODE=full LOKI_PROVIDER=opencode start <100001-byte PRD> runs engine10 with the file" "$BIGN" LOKI_SDK_MODE=full LOKI_PROVIDER=opencode -- start big.md
route_is "start <100001-byte PRD> --engine engine10 runs engine10 with the file" "$BIGN" -- start big.md --engine engine10
route_is "start --engine legacy is refused in one line (the legacy engine was removed)" "loki: the legacy engine was removed; drop --engine legacy (and unset LOKI_ENGINE) and the same task runs on the Loki 10 engine~" -- start --engine legacy prd.md
route_is "LOKI_ENGINE=legacy start is refused in one line" "loki: the legacy engine was removed; drop --engine legacy (and unset LOKI_ENGINE) and the same task runs on the Loki 10 engine~" LOKI_ENGINE=legacy -- start prd.md
route_is "LOKI_SDK_MODE=full start --provider opencode --engine legacy is refused in one line" "loki: the legacy engine was removed; drop --engine legacy (and unset LOKI_ENGINE) and the same task runs on the Loki 10 engine~" LOKI_SDK_MODE=full -- start --provider opencode --engine legacy prd.md
[ ! -e "loki-ts/src/runner/""autonomous.ts" ] && ! grep -q "runAutonomous" loki-ts/dist/*.js && ok "the separate Bun loop (runAutonomous) is gone from src and the bundle" || bad "runAutonomous still ships"
# The real engine: `start --attempts 1` and LOKI_SDK_LOOP=1 each seal an engine10 receipt and never write legacy state.
fixture_repo l009-att1
printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n' > "$REPO/prd.md"
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009h.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start --attempts 1 ./prd.md --no-pr </dev/null 2>&1)"; rc=$?
e10_receipt "$REPO" "start --attempts 1 ./prd.md"; no_legacy "$REPO" "start --attempts 1 ./prd.md"
fixture_repo l009-sdkloop
printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n' > "$REPO/prd.md"
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_SDK_LOOP=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009i.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start ./prd.md --no-pr </dev/null 2>&1)"; rc=$?
[ "$(printf '%s\n' "$out" | grep -c 'LOKI_SDK_LOOP')" = 1 ] && ok "LOKI_SDK_LOOP=1 start prints the notice once" || bad "LOKI_SDK_LOOP=1 start notice count is $(printf '%s\n' "$out" | grep -c 'LOKI_SDK_LOOP')"
e10_receipt "$REPO" "LOKI_SDK_LOOP=1 start ./prd.md"; no_legacy "$REPO" "LOKI_SDK_LOOP=1 start ./prd.md"
# A PRD just under 100000 bytes (the largest carried word for word) runs engine10 to a receipt with --session-model small (which adds a context pack to
# the brief) on the claude CLI invoker. The brief carries the PRD; one over 100000 bytes reaches the session as a file
# (LOKI_E10_BRIEF_FILE) and the CLI on stdin (#827), so no environment string and no CLI argument reaches Linux's
# 131072-byte per-string limit. It also seals on the SDK under LOKI_SDK_MODE=full with
# only a key and no claude CLI. --dry-run on a bigger PRD previews it with no size refusal.
bigprd() { { printf '# PRD\n\nAdd a multiply(a, b) function to calc.ts.\n\n<!-- '; head -c "$2" /dev/zero | tr '\0' 'x'; printf ' -->\n'; } > "$1"; }
SIZER="$T/size-claude"
printf '#!/usr/bin/env bash\n[ "$1" != --help ] || exec "%s" --help\nm=0; for a in "$@"; do [ "${#a}" -gt "$m" ] && m=${#a}; done\nb=${LOKI_E10_BRIEF:-}; e=${#b}; [ -n "${LOKI_E10_BRIEF_FILE:-}" ] && b="$(cat "$LOKI_E10_BRIEF_FILE")"; echo "${#b} $m $e" >> "$E2E_SIZE_LOG"\nexec "%s" "$@"\n' "$E2E/bin/claude" "$E2E/bin/claude" > "$SIZER"; chmod +x "$SIZER"
fixture_repo big-cli
bigprd "$REPO/big.md" 98900
[ "$(wc -c < "$REPO/big.md" | tr -d ' ')" -gt 98000 ] && [ "$(wc -c < "$REPO/big.md" | tr -d ' ')" -le 100000 ] && ok "big PRD fixture is $(wc -c < "$REPO/big.md" | tr -d ' ') bytes" || bad "big PRD fixture size is off"
out="$(cd "$REPO" && "${l009_env[@]}" LOKI_CLAUDE_CLI="$SIZER" E2E_SIZE_LOG="$T/size.log" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/l009j.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start ./big.md --no-pr --session-model small </dev/null 2>&1)"; rc=$?
case "$out" in *"Argument list too long"*|*E2BIG*|*"legacy engine"*) bad "99 KB PRD --session-model small on the claude CLI invoker: E2BIG or legacy (exit $rc)" ;; *) ok "99 KB PRD --session-model small on the claude CLI invoker: no E2BIG, no legacy (exit $rc)" ;; esac
e10_receipt "$REPO" "99 KB PRD --session-model small on the claude CLI invoker"; no_legacy "$REPO" "99 KB PRD --session-model small"
mb="$(awk '$1 > m { m = $1 } END { print m + 0 }' "$T/size.log" 2>/dev/null)"; ma="$(awk '$2 > m { m = $2 } END { print m + 0 }' "$T/size.log" 2>/dev/null)"; me="$(awk '$3 > m { m = $3 } END { print m + 0 }' "$T/size.log" 2>/dev/null)"
[ "${mb:-0}" -gt 98000 ] && ok "99 KB PRD: the largest brief is $mb bytes (it carries the PRD)" || bad "99 KB PRD: largest brief is ${mb:-none} bytes"
[ "${me:-0}" -le 100000 ] && [ "${ma:-0}" -lt 131072 ] && ok "99 KB PRD: largest LOKI_E10_BRIEF string $me bytes and largest claude CLI argument $ma bytes (under 128 KiB)" || bad "99 KB PRD: LOKI_E10_BRIEF ${me:-none} or CLI argument ${ma:-none} bytes too large"
fixture_repo big-sdk
bigprd "$REPO/big.md" 98900
out="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_E10_INVOKER -u LOKI_PROVIDER -u LOKI_ENGINE ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
    PATH="$BARE" ANTHROPIC_API_KEY="$FAKEKEY" LOKI_SDK_NODE_MODULES="$SDKNM" LOKI_SDK_MODE=full E2E_STUB_MODE=done E2E_SDK_STUB_LOG="$REPO.sdk.log" \
    LOKI_RECEIPT_SIGNING_KEY_FILE="$REPO.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start ./big.md --no-pr </dev/null 2>&1)"; rc=$?
case "$out" in *"not installed"*|*"No AI provider CLI"*|*"legacy engine"*|*"Argument list too long"*|*E2BIG*) bad "99 KB PRD under LOKI_SDK_MODE=full reached the bash loop or E2BIG (exit $rc)" ;; *) ok "99 KB PRD under LOKI_SDK_MODE=full never reaches the bash loop (exit $rc)" ;; esac
e10_receipt "$REPO" "99 KB PRD, LOKI_SDK_MODE=full, no claude CLI"; no_legacy "$REPO" "99 KB PRD, LOKI_SDK_MODE=full, no claude CLI"
[ -s "$REPO.sdk.log" ] && ok "99 KB PRD under LOKI_SDK_MODE=full ran its sessions on the SDK" || bad "99 KB PRD under LOKI_SDK_MODE=full never ran the SDK binary"
bigprd "$REPO/over.md" 100100
out="$(cd "$REPO" && "${l009_env[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start --dry-run ./over.md </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "--dry-run on a PRD over 100000 bytes previews it (exit 0)" || bad "--dry-run on a PRD over 100000 bytes exited $rc: $(tail -2 <<< "$out")"
case "$out" in *"over the 100000-byte limit"*|*"legacy engine"*) bad "--dry-run on a PRD over 100000 bytes still names a size limit or the legacy engine" ;; *) ok "--dry-run on a PRD over 100000 bytes names no size limit and no legacy engine" ;; esac

# First screen of a new user: empty folder, fresh HOME, no git. The front page is the 11 core commands from the registry; old names still run.
FS="$T/first-screen"; mkdir -p "$FS"
out="$(cd "$FS" && bash "$ROOT/bin/loki" --help 2>&1 </dev/null)"; rc=$?
[ "$rc" -eq 0 ] && ok "first screen: loki --help in an empty folder exits 0" || bad "first screen: loki --help exited $rc"
fs_rows="$(printf '%s\n' "$out" | awk '/^  [a-z]/ && $1 != "loki" { print $1 }' | sort | tr '\n' ' ')"
[ "$fs_rows" = "chat config control deploy doctor practice receipt start status stop undo verify " ] && ok "first screen: the 12 core commands, practice, receipt and verify among them, no maturity commentary" || bad "first screen rows: '$fs_rows'"
has "first screen: points a new user at loki doctor --fix, then the goal" "$out" 'Start here: loki doctor --fix, then loki "<goal>"'
case "$out" in *"Not yet proven"*|*"Evidence:"*) bad "first screen carries maturity commentary" ;; *) ok "first screen says nothing about which commands are proven" ;; esac
old_bad=""
for c in edit quick setup models plan resume cost; do
    (cd "$FS" && bash "$ROOT/bin/loki" "$c" --help >/dev/null 2>&1 </dev/null) || old_bad="$old_bad $c"
done
[ -z "$old_bad" ] && ok "first screen: old front-page names still run (edit quick setup models plan resume cost)" || bad "old names that no longer run:$old_bad"

# RM6 begin
# The stored claude.ai sign-in ending soon: one plain line before any spend, never a block (a stub `claude auth status`).
RM6B="$T/rm6-bin"; RM6J="$T/rm6.json"; mkdir -p "$RM6B"
printf '#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then cat "%s"; exit 0; fi\nexit 1\n' "$RM6J" > "$RM6B/claude"; chmod +x "$RM6B/claude"
rm6_at() { RM6H="$1" bun -e 'console.log(new Date(Date.now() + Number(process.env.RM6H) * 36e5).toISOString())'; }
rm6_ans() { # rm6_ans <authMethod> <loginExpiresAt-json-value>: the stub answer, with an email and organisation that must never surface
    printf '{"loggedIn":true,"authMethod":"%s","apiProvider":"firstParty","loginExpiresAt":%s,"email":"rm6.person@example.invalid","orgName":"Rm6 Secret Org","orgId":"rm6-org-id"}\n' "$1" "$2" > "$RM6J"
}
fixture_repo rm6
rm6_pf() { # rm6_pf <provider> <env...> -> one line: warnings joined by " | ", then fatal; fresh HOME unless RM6_HOME is set
    local prov="$1"; shift; local h="${RM6_HOME:-$(mktemp -d "$T/rm6-home.XXXXXX")}"
    env -i HOME="$h" PATH="$RM6B:$BARE" "$@" bun -e '
const { checkPreflight } = await import(process.argv[1]);
const r = await checkPreflight({ repoDir: process.argv[2], provider: process.argv[3], pr: false, env: process.env });
console.log(r.warnings.join(" | ") + " || fatal=" + r.fatal);' "$ROOT/loki-ts/src/engine10/preflight.ts" "$REPO" "$prov" 2>&1
}
RM6_TAIL="this run may stop before it finishes (run: claude auth login)"
rm6_ans claude.ai "\"$(rm6_at 3.5)\""; r="$(rm6_pf claude)"
has "RM6 3 hours left: the plain line" "$r" "your Claude sign-in ends in 3 hours; $RM6_TAIL"
has "RM6 3 hours left: the run is not blocked" "$r" "fatal=null"
rm6_ans claude.ai "\"$(rm6_at 720)\""; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 30 days left: nothing printed" || bad "RM6 30 days left printed: $r"
printf '{"loggedIn":true,"authMethod":"claude.ai"}\n' > "$RM6J"; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 no loginExpiresAt field: nothing printed" || bad "RM6 no field printed: $r"
rm6_ans claude.ai '""'; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 empty loginExpiresAt: nothing printed" || bad "RM6 empty field printed: $r"
rm6_ans claude.ai '"soon-ish"'; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 unparsable time: nothing printed" || bad "RM6 unparsable time printed: $r"
rm6_ans claude.ai '12345'; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 non-text time: nothing printed" || bad "RM6 non-text time printed: $r"
rm6_ans claude.ai "\"$(rm6_at -2)\""; r="$(rm6_pf claude)"
has "RM6 passed time: the 'ended' line" "$r" "your Claude sign-in has ended; $RM6_TAIL"
has "RM6 passed time: the run goes on" "$r" "fatal=null"
rm6_ans api_key "\"$(rm6_at 3.5)\""; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 API key method: nothing printed" || bad "RM6 API key method printed: $r"
rm6_ans oauth_token "\"$(rm6_at 3.5)\""; r="$(rm6_pf claude)"
[ "$r" = " || fatal=null" ] && ok "RM6 oauth token method: nothing printed" || bad "RM6 oauth token method printed: $r"
rm6_ans claude.ai "\"$(rm6_at 3.5)\""; r="$(rm6_pf claude ANTHROPIC_API_KEY="$FAKEKEY")"
[ "$r" = " || fatal=null" ] && ok "RM6 a key in the environment: nothing printed" || bad "RM6 key in the environment printed: $r"
r="$(rm6_pf claude LOKI_SIGNIN_WARN=0)"
[ "$r" = " || fatal=null" ] && ok "RM6 LOKI_SIGNIN_WARN=0: nothing printed" || bad "RM6 knob off printed: $r"
r="$(rm6_pf opencode)"; case "$r" in *"Claude sign-in"*) bad "RM6 opencode printed the sign-in line: $r" ;; *) ok "RM6 opencode: nothing printed" ;; esac
r="$(rm6_pf claude)"
case "$r" in *rm6.person*|*"Rm6 Secret"*|*rm6-org-id*) bad "RM6 the email or organisation surfaced: $r" ;; *) ok "RM6 the email and organisation never appear in the output" ;; esac
# the 10-minute reuse stays: a second run on the same HOME gets the line from the saved answer with no second probe
RM6_HOME="$(mktemp -d "$T/rm6-home.XXXXXX")"; rm6_ans claude.ai "\"$(rm6_at 3.5)\""; rm6_pf claude >/dev/null
printf '#!/bin/sh\nexit 9\n' > "$RM6B/claude"; r="$(RM6_HOME="$RM6_HOME" rm6_pf claude)"; unset RM6_HOME
has "RM6 reuse: the second run gets the line with no new probe" "$r" "your Claude sign-in ends in 3 hours"
# the doctor row: the same wording, one warning row
printf '#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then cat "%s"; exit 0; fi\nexit 1\n' "$RM6J" > "$RM6B/claude"
rm6_ans claude.ai "\"$(rm6_at 3.5)\""
r="$(env -i HOME="$T" PATH="$RM6B:$BARE" bun -e '
const d = await import(process.argv[1]); const a = d.claudeAuthStatusAnswer("claude", process.env);
const l = d.evaluateClaudeLogin(a.loggedIn, d.claudeSignInNote(a, process.env)); console.log(l.status + " " + l.line);' "$ROOT/loki-ts/src/commands/doctor.ts" 2>&1)"
has "RM6 doctor row: a warning with the same wording" "$r" "warn Claude CLI is logged in, but your Claude sign-in ends in 3 hours; $RM6_TAIL"
rm6_ans claude.ai "\"$(rm6_at 720)\""
r="$(env -i HOME="$T" PATH="$RM6B:$BARE" bun -e '
const d = await import(process.argv[1]); const a = d.claudeAuthStatusAnswer("claude", process.env);
const l = d.evaluateClaudeLogin(a.loggedIn, d.claudeSignInNote(a, process.env)); console.log(l.status + " " + l.line);' "$ROOT/loki-ts/src/commands/doctor.ts" 2>&1)"
has "RM6 doctor row: 30 days left stays a plain pass" "$r" "pass Claude CLI is logged in (subscription/OAuth login)"
# RM6 end

# ---- LAUNCH lane legs (#920) ----
# The first surfaces say the same thing: loki --help, docs/QUICKSTART.md and docs/index.html lead with the two flows and the free doors, word for word
# (the lines are FIRST_SCREEN in registry.ts), say Windows is not tested and to use WSL, and name nothing on the not-claimed list; every `loki` command they show
# is one the registry knows, and the free doors' own help runs on this build.
# Plants: edit one line in docs/index.html; delete the Windows line from QUICKSTART.md; add "better than" to docs/index.html; rename app-proof in the registry.
L920="$(cd "$ROOT/loki-ts" && bun -e 'import { FIRST_SCREEN } from "./src/cli/registry.ts"; console.log(FIRST_SCREEN.join("\n"))' 2>&1)"
l920_help="$(cd "$FS" && bash "$ROOT/bin/loki" --help 2>&1 </dev/null)"
l920_html="$(python3 -I -c 'import html,re,sys; t=open(sys.argv[1]).read(); t=re.sub(r"<(script|style)[^>]*>.*?</\1>","",t,flags=re.S); print(html.unescape(re.sub(r"<[^>]+>","",t)))' "$ROOT/docs/index.html")"
l920_bad=""
while IFS= read -r l; do
    [ -n "$l" ] || continue
    plain="${l#- }"
    grep -qF -- "$l" <<< "$l920_help" || l920_bad="$l920_bad [help lacks: $l]"
    grep -qF -- "$l" "$ROOT/docs/QUICKSTART.md" || l920_bad="$l920_bad [docs/QUICKSTART.md lacks: $l]"
    # docs/index.html keeps its December 24 words by the owner's order (2026-12-25): this one sentence says "proven" there, every other line is the same.
    [ "$plain" != "An issue to a pull request: loki start owner/repo#123" ] || plain="An issue to a proven pull request: loki start owner/repo#123"
    grep -qF -- "$plain" <<< "$l920_html" || l920_bad="$l920_bad [docs/index.html lacks: $plain]"
done <<< "$L920"
[ -n "$L920" ] && [ -z "$l920_bad" ] && ok "first surfaces: loki --help, QUICKSTART and docs/index.html carry the two flows, the free doors and the Windows line word for word" || bad "first surfaces differ:$l920_bad"
l920_pat='better than|cheaper than|better or cheaper|company readiness|certified|certification|production deploy|organi[sz]ation knowledge|long goals|transformation'
# #1002: README says "Loki holds no security certification" on purpose (hygiene pins it); that denial is not a claim, so it is blanked before the check.
l920_claims="$(for f in README.md docs/QUICKSTART.md docs/index.html; do sed 's/Loki holds no security certification//' "$ROOT/$f" | grep -n -i -E "$l920_pat" | sed "s|^|$ROOT/$f:|"; done)$(grep -i -E "$l920_pat" <<< "$l920_help")"
[ -z "$l920_claims" ] && ok "first surfaces: nothing from the not-claimed list (better or cheaper, production deploy, organisation knowledge, long goals, transformation, company readiness, certification)" || bad "a first surface makes a claim the launch does not: $l920_claims"
# Every command the flows and doors show is run once on this build: its help exits 0 and names the command.
l920_run_bad=""
for c in $(grep -o 'loki [a-z][a-z-]*' <<< "$L920" | awk '{print $2}' | sort -u); do
    o="$(cd "$FS" && LOKI_CONTROL=0 timeout 60 bash "$ROOT/bin/loki" "$c" --help 2>&1 </dev/null; echo "rc=$?")"
    case "$o" in *"loki $c"*"rc=0") ;; *) l920_run_bad="$l920_run_bad [$c: ${o:0:80}]" ;; esac
done
[ -z "$l920_run_bad" ] && ok "first surfaces: every command the flows and free doors show (start, app-proof, verify-pr) runs on this build: its help names it and exits 0" || bad "a shown command does not run:$l920_run_bad"
# ---- LAUNCH lane legs end ----

# ---------------------------------------------------------------------------
echo "TEST: newcomer path (from a fresh install to the first label)"
cat >"$T/first-use-pilot.json" <<'JSON'
{"schema":"loki.first-use-pilot/1","source":"rehearsal","attempts":[
  {"id":"r1","cohort":"ready","elapsed_seconds":120,"outcome":"useful"},
  {"id":"r2","cohort":"ready","elapsed_seconds":600,"outcome":"useful"},
  {"id":"r3","cohort":"ready","elapsed_seconds":520,"outcome":"stopped"},
  {"id":"b1","cohort":"blocked","elapsed_seconds":600,"outcome":"prerequisite"},
  {"id":"b2","cohort":"blocked","elapsed_seconds":790,"outcome":"useful"}]}
JSON
pilot="$(bash "$ROOT/bin/loki" onboard pilot-summary "$T/first-use-pilot.json")"; pilot_rc=$?
if [ "$pilot_rc" = 0 ] && python3 -I -c '
import json, sys
d = json.load(sys.stdin)
r, b = d["by_cohort"]
assert d["source"] == "rehearsal" and not d["ready_majority_under_ten_minutes"]
assert (r["cohort"], r["enrolled"], r["useful"], r["unfinished"], r["completed_median_seconds"]) == ("ready", 3, 2, 1, 360)
assert r["unfinished_by_reason"]["stopped"] == r["useful_within_600_seconds"] == 1
assert (b["cohort"], b["enrolled"], b["useful"], b["unfinished"], b["completed_median_seconds"]) == ("blocked", 2, 1, 1, 790)
assert b["unfinished_by_reason"]["prerequisite"] == 1
 ' <<< "$pilot"; then
    ok "first-use rehearsal counts unfinished attempts and treats exactly ten minutes as outside the target"
else
    bad "first-use rehearsal: rc=$pilot_rc $pilot"
fi
sed 's/"outcome":"useful"/"outcome":"stopped","outcome":"useful"/' "$T/first-use-pilot.json" > "$T/first-use-ambiguous.json"
pilot="$(bash "$ROOT/bin/loki" onboard pilot-summary "$T/first-use-ambiguous.json" 2>/dev/null)"; pilot_rc=$?
[ "$pilot_rc" = 2 ] && [ -z "$pilot" ] && ok "first-use rehearsal refuses duplicate outcome labels" || bad "first-use report accepted ambiguous labels"
cat > "$T/first-use-blocked.json" <<'JSON'
{"schema":"loki.first-use-pilot/1","source":"rehearsal","attempts":[
  {"id":"p1","cohort":"blocked","elapsed_seconds":600,"outcome":"time_limit"}]}
JSON
pilot="$(bash "$ROOT/bin/loki" onboard pilot-summary "$T/first-use-blocked.json")"; pilot_rc=$?
if [ "$pilot_rc" = 0 ] && python3 -I -c '
import json, sys
d = json.load(sys.stdin)
ready, blocked = d["by_cohort"]
assert d["ready_ten_minute_result"] == "no_ready_observations"
assert d["evidence"] == {"basis":"supplied_observations","qualification":"not_established"}
assert ready["enrolled"] == 0 and ready["completed_median_seconds"] is None
assert blocked["enrolled"] == 1 and blocked["unfinished_by_reason"]["time_limit"] == 1
' <<< "$pilot"; then
    ok "first-use report identifies an empty ready cohort and retains the blocked participant"
else
    bad "first-use report could not account for an empty ready cohort"
fi
FL="$(bun -e '
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs"); const { join } = await import("node:path");
const f = await import(process.argv[1] + "/loki-ts/src/util/first_label.ts"), T = process.argv[2];
const home = () => mkdtempSync(join(T, "fl-")), root = join(home(), "node_modules", "loki-mode"); mkdirSync(root, { recursive: true });
const t0 = (await import("node:fs")).statSync(root).birthtimeMs, out = [];
const env = { HOME: home() }, at = (s) => ({ env, root, now: t0 + s * 1000 });
f.startFirstRunClock(at(20)); mkdirSync(join(env.HOME, ".loki", "keys")); // the command made its own files after the clock started
out.push(f.firstRunStep("doctor", "Next: x", at(95)), f.firstRunStep("run started", "Y.", at(130)), f.firstLabelLine("CANCELLED", at(200)), f.firstLabelLine("TESTED", at(552)), f.firstLabelLine("VERIFIED", at(700)), f.firstRunStep("doctor", "Z", at(800)));
const kept = JSON.parse(readFileSync(join(env.HOME, ".loki", "first-label.json"), "utf8"));
out.push([kept.label, kept.seconds, kept.steps.length].join(","));
const used = { HOME: home() }; mkdirSync(join(used.HOME, ".loki", "repos"), { recursive: true });
out.push(f.firstRunStep("doctor", "Z", { env: used, root, now: t0 + 5000 }), f.firstRunStep("doctor", "Z", { env: { HOME: home(), CI: "true" }, root, now: t0 + 5000 }));
const fallback = { env: { HOME: home() }, root: T, now: t0 + 5000 };
out.push(f.firstRunStep("doctor", "Z", fallback));
const saved = join(fallback.env.HOME, ".loki", "first-label.json");
const legacy = JSON.parse(readFileSync(saved, "utf8"));
writeFileSync(saved, JSON.stringify({ ...legacy, since: "your first Loki command" }));
out.push(f.firstRunStep("doctor", "Z", { ...fallback, now: t0 + 7000 }),
  String(f.firstRunOpen({ ...fallback, now: t0 + 4000 })));
console.log(out.join("|"));' "$ROOT" "$T" 2>&1)"
[ "$FL" = "First run: 1 min 35 s since the install. Next: x|First run: 2 min 10 s since the install. Y.||First label: TESTED, 9 min 12 s after the install. Read its receipt: loki receipt show|||TESTED,552,2|||First run: 0 s since the first timed step. Z|First run: 2 s since the first timed step. Z|false" ] \
    && ok "first label: each step says the time so far, the first label says the total and only once; nothing in CI or on a machine that ran Loki before" || bad "first label: $FL"
FH="$(bun -e '
const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs"); const { join } = await import("node:path");
const f = await import(process.argv[1] + "/loki-ts/src/util/first_label.ts"), T = process.argv[2];
const line = (gitdir) => {
  const HOME = mkdtempSync(join(T, "fh-")), cwd = join(HOME, ".loki", "repos", "k", "worktrees", "e10-20260101T000000Z-ab12");
  f.startFirstRunClock({ env: { HOME }, root: T }); mkdirSync(cwd, { recursive: true }); writeFileSync(join(cwd, ".git"), `gitdir: ${gitdir}\n`);
  return String(f.firstLabelLine("TESTED", { env: { HOME }, root: T, cwd })).split(/\.(?= Read)|\.$/)[1] || "none";
};
console.log([line("/r/checkout/.git/worktrees/x"), line("/h/.loki/repos/k/mirror.git/worktrees/x")].join("|"));' "$ROOT" "$T" 2>&1)"
[ "$FH" = " Read its receipt: loki receipt show e10-20260101T000000Z-ab12|none" ] \
    && ok "first label: a run in its own worktree is named by id; one in Loki's own copy offers no command that cannot find it" || bad "first label: receipt hint: $FH"
RD="$(bun -e '
const f = await import(process.argv[1] + "/loki-ts/src/util/first_label.ts");
const ok = { git: true, model: "ok", host: "ok", inRepo: true, hub: null };
const out = [{ ...ok, git: false, model: "no" }, { ...ok, model: "no", host: "no" }, { ...ok, host: "no" }, ok, { ...ok, model: "unknown", host: "none" }].map((x) => { const n = f.roadNext(x); return `${n.say} ${n.run}`; });
out.push(f.firstFix("2 things to fix before this run can start:\n  1. A\n  2. B"), f.firstFix("A"));
process.env.CI = "true";
const all = "2 things to fix before this run can start:\n  1. A\n  2. B";
out.push(String(f.refusalText(all) === all));
console.log(out.join("|"));' "$ROOT" 2>&1)"
[ "$RD" = "Git is missing. Install Git, then check again: loki doctor|The model is not signed in. Sign in: claude auth login|Pull requests need gh, the code host's command line tool. Install it, then check again: loki doctor|Open the Hub: loki dashboard|Open the Hub: loki dashboard|Do this first: A
and 1 more after this. Loki names the next one when you start again.|A|true" ] \
    && ok "first label: one next step in order, and a refused start names the first thing to fix" || bad "first label: next step: $RD"
grep -q 'things to fix before this run can start:' "$ROOT/loki-ts/src/engine10/preflight.ts" && ok "first label: preflight still says the sentence firstFix reads" || bad "preflight no longer says 'things to fix before this run can start:'"
! grep -q 'loki tour --live\|Do the fixes above' "$ROOT/loki-ts/src/cli.ts" && ok "first label: doctor's two old roads are gone" || bad "cli.ts still holds an old doctor next line"
flh="$T/fl-doctor"; mkdir -p "$flh"; fl_out="$(cd "$T" && env -u CI HOME="$flh" bun "$ROOT/loki-ts/src/cli.ts" doctor 2>/dev/null | tail -1)"
case "$fl_out" in "First run: "*" since the first timed step. "*) ok "first label: loki doctor on a new machine ends with the time so far and what is next" ;; *) bad "first label: doctor ended with: $fl_out" ;; esac
has_not "first label: the welcome names one next step" "$(sed -n '/^cmd_welcome_terminal() {/,/^}/p' "$ROOT/autonomy/loki")" "loki quickstart"
has_not "first label: doctor's last line names no tour" "$fl_out" "loki tour"
has_not "first label: doctor's last line asks for no issue number" "$fl_out" "owner/repo#N"
grep -q "loki doctor --fix" "$ROOT/docs/QUICKSTART.md" && grep -q "loki tour --live" "$ROOT/docs/QUICKSTART.md" && grep -q "first label in 15 minutes" "$ROOT/docs/QUICKSTART.md" && ok "first label: docs/QUICKSTART.md gives the path" || bad "first label: the path is not in docs/QUICKSTART.md"

# Exercise the real run hooks and seal check with a private HOME and a sender
# stub. No provider, network, or live telemetry process is involved.
mkdir -p "$T/pr-bin"
printf '%s\n' '#!/bin/sh' 'touch "$HOME/sent"' > "$T/pr-bin/bash"
chmod +x "$T/pr-bin/bash"
env -i PATH="$T/pr-bin:$PATH" HOME="$T" bun -e '
const fs = await import("node:fs"), assert = (await import("node:assert/strict")).default;
const src = process.argv[1] + "/loki-ts/src/";
const f = await import(src + "util/funnel.ts");
const { receiptSha256 } = await import(src + "engine10/stages/seal.ts");
const { startFirstRunClock } = await import(src + "util/first_label.ts");
const t = 1700000000000;
for (const minutes of [9, 11]) {
  const home = process.env.HOME = fs.mkdtempSync(process.argv[2] + "/first-pr-");
  const dir = home + "/.loki", id = "synthetic", run = dir + "/runs/" + id;
  startFirstRunClock({ now: t, root: home });
  Date.now = () => t + minutes * 60000;
  fs.mkdirSync(run, { recursive: true });
  const receipt = { run_id: id, verdict: "VERIFIED" };
  receipt.receipt_sha256 = receiptSha256(receipt);
  fs.writeFileSync(run + "/receipt.json", JSON.stringify(receipt));
  const pr = { type: "pr.opened", stage: "pr", run: id,
    data: { url: "https://example.test/a/b/pull/1", existing: false } };
  const complete = async () => {
    delete process.env.LOKI_FIRST_RUN_FILES;
    f.noteRunStarted(home, id);
    f.noteRunStop(id, [pr], false, false);
    f.noteRunSealed(id, receipt.receipt_sha256, receipt.verdict);
    return 0;
  };
  const read = outcome => JSON.parse(fs.readFileSync(dir + "/first-pr-" + outcome + ".json"));
  process.env.DO_NOT_TRACK = "1";
  await f.withRunFunnel([], complete);
  assert.equal(fs.existsSync(home + "/sent"), false);
  assert.equal(fs.existsSync(dir + "/first-pr-decision.json"), false);
  delete process.env.DO_NOT_TRACK;
  process.env.LOKI_FIRST_RUN_FILES = "prd.md";
  await f.withRunFunnel([], complete);
  await f.withRunFunnel([], async () => { f.noteRefusal("no_provider"); return 2; });
  const stopped = async () => { f.noteRunStarted(home, id); return 130; };
  await f.withRunFunnel(["--no-pr"], stopped);
  assert.equal(fs.existsSync(dir + "/first-pr-abandoned.json"), false);
  await f.withRunFunnel([], async () => { f.noteRunStarted(home, id); return 0; });
  assert.deepEqual(read("unknown"), { outcome: "unknown", minutes });
  assert.equal(fs.existsSync(dir + "/first-pr-abandoned.json"), false);
  await f.withRunFunnel([], stopped);
  assert.deepEqual(read("blocked"), { outcome: "blocked", minutes, blocker: "no_provider" });
  assert.equal(read("abandoned").outcome, "abandoned");
  assert.equal(fs.existsSync(dir + "/first-pr-decision.json"), false);
  await f.withRunFunnel([], complete);
  Date.now = () => t + 720000;
  await f.withRunFunnel([], complete);
  assert.deepEqual(read("decision"), { outcome: "decision", minutes, verdict: "VERIFIED" });
}' "$ROOT" "$T" && ok "first PR: local minutes, distinct outcomes and one decision" || bad "first PR funnel"

finish
