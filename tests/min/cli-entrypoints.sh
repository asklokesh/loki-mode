#!/usr/bin/env bash
# Every shipped entrypoint answers, offline, with the same version as VERSION:
# bin/loki, the committed Bun bundle, the bash CLI, the npm launcher; plus
# `loki --help`, `loki doctor --json` (valid JSON, same version), `loki mcp --help`
# and the bash completion file loading.
#
# CLI surface (registry truth): loki-ts/src/cli/registry.ts is the one source. Exactly 11 commands are
# visible (start chat status verify receipt stop undo deploy doctor config control), no command or alias
# name is declared twice, every FOLD and REMOVED entry names its replacement, `loki --help` rows, the
# `help all` hidden and renamed lists, completions/loki.bash, completions/_loki and the generated completion
# tree all equal the registry, each of the 11 answers --help with exit 0, and hidden commands still run.
#
# Planted defects used to prove this test can fail (each committed first, then reverted by file):
#   1. in loki-ts/dist/loki.js change the embedded version string to the previous release (a stale
#      bundle); the `bun loki-ts/dist/loki.js version` case must fail.
#   2. registry.ts: cmd("quick", "HIDE" ...) back to "KEEP": the 11-visible and the help, completion
#      and help-all list checks fail.
#   3. help-core.sh: add a `plan` row to help_core_commands: the help-rows check fails.
#   4. registry.ts: a second cmd("intent", ...) entry: the duplicate-name check fails.
#   5. registry.ts: drop migrate from one FOLD entry: the replacement check fails.
#   6. completions/loki.bash: add quick to main_commands: the bash completion check fails.
#   7. completions/_loki: add a 'plan:...' row to _loki_commands: the zsh completion check fails.
#   8. autonomy/loki show_help_all: add a `quick` line to the hidden list: the help-all hidden check fails.
#   10. bin/loki: drop one name from the _loki_removed_suffix table: the table-equals-registry check and that name's
#       exit-2 check fail.
#   11. bin/loki: print the removal line without the replacement: every removed-command message check fails.
#   12. bin/loki: move the removed-command arm below the bun lookup (PATH without bun): the no-engine exit-2 checks fail.
#   13. registry.ts: flip one FOLD entry to REMOVED without a table row in bin/loki: the table check fails.
#   14. bin/loki: re-add `outcomes` to the removed table (and registry REMOVED): the outcomes live-command checks fail.
#   15. help-core.sh: print "Default spend cap per run: 100 USD" again: the no-default-cap help check fails (#744).
#   16. autonomy/loki start help: say "Default is the provider model" for --haiku again: the Sonnet-default help check fails (#744).
#   9. bin/loki: make `plan` exit 2 (hidden command removed early): the hidden-commands-still-run check fails.
#   17. #747: autonomy/loki and mcp/magic_tools.py from ae83a6dfb (placement='${placement}' in the python -c source, no
#       placement check in the MCP tool): the three magic generate legs fail (marker files written, placement "x3").
#   #743 (loki-ts/src/commands/control.ts unless named; legs in fixtures/control-open.js unless named; dist rebuilt where the leg runs bin/loki):
#   P1. superviseChild: never give up (`if (false)` for the cap): backoff-doubles-and-the-6th-crash-gives-up fails.
#   P2. superviseChild: drop the halted() check after the backoff sleep: a-stop-during-the-backoff-prevents-the-respawn fails.
#   P3. keeperMatches returns true: stop-and-replace-refuse-a-pid-the-server-does-not-name fails.
#   P4. keepRefusal: drop the throwaway-install line: keep-refuses-tests-temp-and-throwaway fails.
#   P5. keepControlPlane: a tick ignores `stopped`: start-clears-a-stop-and-a-tick-honours-it and the real "tick after the stop" leg fail.
#   P6. keepControlPlane: a tick calls restartStaleControlPlane first: the another-install and this-install-stale legs fail.
#   P7. routes/service.ts: drop originOk and the same-host rule: the real restart-guard leg and control-ui's guard leg fail.
#   P9. serve.ts: no orphan check: the real "wrapper killed with SIGKILL" leg fails.
#   P10. ensureControlPlane: no start lock (`locked = true`): two-concurrent-starts-start-one fails.
#   P11. stopControlPlane: write the stop after the signal: control-stop-records-the-stop-before-the-signal fails.
#   P12. serviceFile follows recordFile: a-throwaway-stop-never-touches-the-persons-stop-record fails.
#   P13. keepRefusal: LOKI_CONTROL_ALLOW_TMP=1 lifts without a temp HOME: keep-refuses-tests-temp-and-throwaway fails.
#   P14. the stop is cleared inside ensureControlPlane instead of keepControlPlane: a-stop-between-a-ticks-decision-and-its-spawn-wins fails.
#   P15. serve: do not own the stop signals: the real "SIGTERM to the wrapper" leg fails (cli.ts exits 143 before the stop is recorded).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need node
need python3
cd "$ROOT" || exit 2

echo "TEST: CLI entrypoints (offline, hermetic HOME)"

# Pin the shipped bundle: a dev checkout would otherwise prefer loki-ts/src when it is newer.
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
want="Loki Mode v$VERSION_NOW"

if command -v timeout >/dev/null 2>&1; then run() { timeout 60 "$@" 2>&1; }; else run() { "$@" 2>&1; }; fi

has "bin/loki --version" "$(run bin/loki --version)" "$want"
has "bun loki-ts/dist/loki.js version" "$(run bun loki-ts/dist/loki.js version)" "$want"
has "bash autonomy/loki --version" "$(run bash autonomy/loki --version)" "$want"
has "node bin/loki-mode.js --version" "$(run node bin/loki-mode.js --version)" "$want"

help_out="$(run bin/loki --help)"
has "loki --help prints the versioned title" "$help_out" "$want"
has "loki --help lists start" "$help_out" "start"
# #744: the help states the engine's real defaults (budget_cap.ts resolveCap: no cap; claude_model.ts DEFAULT_SESSION_MODEL: sonnet).
has "loki --help says there is no default spend cap" "$help_out" "Default spend cap per run: none"
start_help="$(run bash autonomy/loki start --help)$(run bash autonomy/loki help all)$(run bash autonomy/loki run --help)$(run bash autonomy/loki factory --help)"
case "$help_out$start_help" in
    *"cap per run: 1"[0-9]*|*"(default 100"*|*"Cost cap in USD (default 100"*) bad "a help screen still states a 100 USD default cap for the default engine" ;;
    *"--engine legacy defaults to"*) ok "start, help all and run help name no default cap and give 100 USD only for --engine legacy" ;;
    *) bad "start/help all/run help lost the --engine legacy default" ;;
esac
case "$start_help" in
    *"Default is the provider model"*|*"keeps the provider model"*) bad "--haiku help still says the default is the provider model" ;;
    *"Without it a Claude run uses Sonnet"*"runs Claude on Sonnet by default"*) ok "--haiku and factory help say a Claude run defaults to Sonnet" ;;
    *) bad "--haiku or factory help does not name the Sonnet default" ;;
esac

doc_out="$(run bin/loki doctor --json)"
doc_ver="$(printf '%s' "$doc_out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["loki_mode_version"])' 2>/dev/null)"
[ "$doc_ver" = "$VERSION_NOW" ] && ok "loki doctor --json is valid JSON at $VERSION_NOW" || bad "doctor --json version '$doc_ver' (want $VERSION_NOW)"

has "loki mcp --help" "$(run bin/loki mcp --help)" "Usage: loki mcp"

# ---- #747: loki magic generate never runs a path value as python ----
# Stub magic package (SKILL_DIR) records the kwargs each python -c step receives; no model runs.
mg="$T/magic-skill"; mp="$T/magic-proj"; mkdir -p "$mg/magic/core" "$mp"
: > "$mg/magic/__init__.py"; : > "$mg/magic/core/__init__.py"
printf 'def load_tokens():\n    pass\n' > "$mg/magic/core/design_tokens.py"
printf 'import json\ndef generate_spec(**kw):\n    open(kw["out_path"], "w").write("spec")\n    json.dump(kw, open("spec-kwargs.json", "w"))\n' > "$mg/magic/core/spec.py"
printf 'import json\ndef generate_component(**kw):\n    json.dump(kw, open("gen-kwargs.json", "w"))\n' > "$mg/magic/core/generator.py"
printf 'import json\ndef register_component(**kw):\n    json.dump(kw, open("reg-kwargs.json", "w"))\n' > "$mg/magic/core/registry.py"
# A quote and a semicolon; the old code evaluated it inside placement='...' and wrote the marker file.
mg_place="x' + str(open('pwned','w').write('a;b')) + '"
mg_shot="s' + str(open('pwned2','w').write('1')) + '.png"
: > "$mp/$mg_shot"
(cd "$mp" && SKILL_DIR="$mg" run bash "$ROOT/autonomy/loki" magic generate Foo --from-screenshot "$mg_shot" --placement "$mg_place" >"$T/magic.log"); mg_rc=$?
[ "$mg_rc" -eq 0 ] && [ ! -e "$mp/pwned" ] && [ ! -e "$mp/pwned2" ] && ok "magic generate with a quote and semicolon in --placement and --from-screenshot runs no code" || bad "magic generate injection: rc $mg_rc, files: $(ls "$mp" | tr '\n' ' ') $(tail -3 "$T/magic.log")"
mg_seen="$(cd "$mp" && MG_PLACE="$mg_place" MG_SHOT="$mg_shot" python3 -I -c 'import json,os
p, s = os.environ["MG_PLACE"], os.environ["MG_SHOT"]
g, r, k = (json.load(open(f + "-kwargs.json")) for f in ("gen", "reg", "spec"))
print(g["placement"] == p and r["placement"] == p and k["from_screenshot"] == s)' 2>&1)"
[ "$mg_seen" = "True" ] && ok "magic generate passes placement and the screenshot path byte-identical to the generator, registry and spec steps" || bad "magic generate kwargs differ: $mg_seen"
# MCP boundary: loki_magic_generate refuses a placement outside the allowed path shape before any loki call.
mkdir -p "$T/magic-bin"; printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/magic-bin/called"\necho "{}"\n' "$T" > "$T/magic-bin/loki"; chmod +x "$T/magic-bin/loki"
mg_mcp="$(PATH="$T/magic-bin:$PATH" MG_PLACE="$mg_place" python3 -I -c 'import importlib.util,os,sys
spec = importlib.util.spec_from_file_location("magic_tools_747", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
bad = [os.environ["MG_PLACE"], "/etc/x", "-x", "a/../b", "..", "ok\n", "a b", 7]
refused = all(m.loki_magic_generate("Foo", placement=v).get("ok") is False for v in bad)
good = m.loki_magic_generate("Foo", placement="src/components/Foo.tsx").get("ok")
print(refused, good)' "$ROOT/mcp/magic_tools.py" 2>&1)"
mg_called="$(cat "$T/magic-bin/called" 2>/dev/null)"
[ "$mg_mcp" = "True True" ] && [ "$mg_called" = "magic generate Foo --target react --placement src/components/Foo.tsx" ] && ok "MCP loki_magic_generate refuses 8 bad placements without calling loki and passes a good one through" || bad "MCP placement check: '$mg_mcp', loki called with: '$mg_called'"

# ---- CLI surface: registry is the source ----
CORE="start chat status verify receipt stop undo deploy doctor config control"
words() { tr ' ' '\n' | sed '/^$/d' | sort -u | tr '\n' ' '; }
rb() { (cd "$ROOT/loki-ts" && bun -e "$1" 2>&1); }
reg_visible="$(rb 'import { visibleCommands } from "./src/cli/registry.ts"; console.log(visibleCommands().map((c) => c.name).join(" "))')"
[ "$reg_visible" = "$CORE" ] && ok "registry: exactly the 11 core commands are visible, in front-page order" || bad "registry visible commands: '$reg_visible' (want: $CORE)"
reg_dups="$(rb 'import { REGISTRY, allNames } from "./src/cli/registry.ts"; const n = REGISTRY.flatMap((c) => allNames(c)); console.log([...new Set(n.filter((x, i) => n.indexOf(x) !== i))].join(" "))')"
[ -z "$reg_dups" ] && ok "registry: no command or alias name is declared twice" || bad "registry duplicate names: $reg_dups"
reg_bad="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const ok = ["KEEP", "HIDE", "FOLD", "REMOVED"]; console.log(REGISTRY.filter((c) => !ok.includes(c.cls ?? "") || ((c.cls === "FOLD" || c.cls === "REMOVED") && !c.migrate) || ((c.cls === "KEEP" || c.cls === "HIDE") && c.migrate)).map((c) => c.name).join(" "))')"
[ -z "$reg_bad" ] && ok "registry: every entry has a class; FOLD and REMOVED name a replacement" || bad "registry entries with a bad class or replacement: $reg_bad"
reg_hide="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => c.cls === "HIDE" && !["help", "version", "internal", "completion", "__complete"].includes(c.name)).map((c) => c.name).join(" "))' | words)"
reg_fold="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => c.cls === "FOLD").map((c) => c.name).join(" "))' | words)"
reg_tree="$(rb 'import { completionTree } from "./src/cli/completions.ts"; console.log(completionTree().children.map((c) => c.names[0]).join(" "))' | words)"
core_sorted="$(printf '%s' "$CORE" | words)"
help_rows="$(printf '%s\n' "$help_out" | awk '/^  [a-z]/ && $1 != "loki" { print $1 }' | words)"
[ "$help_rows" = "$core_sorted" ] && ok "loki --help rows are exactly the 11 core commands" || bad "loki --help rows: '$help_rows' (want: $core_sorted)"
all_out="$(run bin/loki help all)"
all_core="$(printf '%s\n' "$all_out" | sed -n '1,/^Integration and maintenance/p' | awk '/^  [a-z]/ && $1 != "loki" { print $1 }' | words)"
all_hide="$(printf '%s\n' "$all_out" | sed -n '/^Integration and maintenance/,/^Renamed/p' | sed '1d;$d' | words)"
all_fold="$(printf '%s\n' "$all_out" | awk '/^  [a-z][a-z0-9-]* +->/ { print $1 }' | words)"
[ "$all_core" = "$core_sorted" ] && ok "loki help all starts with the same 11" || bad "loki help all core rows: '$all_core'"
[ "$all_hide" = "$reg_hide" ] && ok "loki help all hidden list equals the registry HIDE class" || bad "help all hidden list differs from registry HIDE: '$all_hide' vs '$reg_hide'"
[ "$all_fold" = "$reg_fold" ] && ok "loki help all renamed list equals the registry FOLD class" || bad "help all renamed list differs from registry FOLD: '$all_fold' vs '$reg_fold'"
case "$help_out$all_out" in *"review queue"*) bad "help lists a review queue command (it is a section of loki status, not a command)" ;; *) ok "help does not list a review queue command" ;; esac
bash_words="$(sed -n 's/^    local main_commands="\(.*\)"$/\1/p' "$ROOT/completions/loki.bash" | words)"
[ "$bash_words" = "$core_sorted" ] && ok "completions/loki.bash top-level words are the 11" || bad "completions/loki.bash top-level words: '$bash_words'"
zsh_words="$(sed -n '/^function _loki_commands/,/^}/p' "$ROOT/completions/_loki" | sed -n "s/^        '\([a-z0-9-]*\):.*/\1/p" | words)"
[ "$zsh_words" = "$core_sorted" ] && ok "completions/_loki top-level words are the 11" || bad "completions/_loki top-level words: '$zsh_words'"
[ "$reg_tree" = "$core_sorted" ] && ok "generated completion tree top-level words are the 11" || bad "generated completion tree: '$reg_tree'"
for c in $CORE; do
    run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "loki $c --help exits 0" || bad "loki $c --help exited $rc"
done
for c in quick plan proof resume steer review trigger merge workspace magic test cost explain provider backlog; do
    run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "hidden loki $c --help still runs" || bad "hidden loki $c --help exited $rc"
done

# ---- Removed commands (registry class REMOVED) exit 2 with their migration line ----
rm_reg="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; for (const c of REGISTRY) if (c.cls === "REMOVED") for (const n of [c.name, ...(c.aliases ?? []).filter((a) => !a.startsWith("-"))]) console.log(n + "|" + c.migrate)')"
rm_tab="$(sed -n '/^_loki_removed_suffix() {/,/^}/p' "$ROOT/bin/loki" | sed -n "s/^        \([a-z0-9-]*\)) printf '%s' '.*/\1/p" | words)"
rm_names="$(printf '%s\n' "$rm_reg" | cut -d'|' -f1 | words)"
[ -n "$rm_names" ] && [ "$rm_tab" = "$rm_names" ] && ok "bin/loki removed-command table equals the registry REMOVED names and aliases" || bad "removed table '$rm_tab' differs from registry '$rm_names'"
mkdir -p "$T/rm-empty"
rm_bad=""
while IFS='|' read -r rn rmig; do
    [ -n "$rn" ] || continue
    rout="$(cd "$T/rm-empty" && env PATH=/usr/bin:/bin LOKI_PROVIDER=bogus bash "$ROOT/bin/loki" "$rn" 2>"$T/rm-err" </dev/null)"; rrc=$?
    want_msg="loki: 'loki $rn' was removed in Loki Mode 11.130.0. $rmig."
    [ "$rrc" -eq 2 ] && [ -z "$rout" ] && [ "$(cat "$T/rm-err")" = "$want_msg" ] || rm_bad="$rm_bad $rn"
done <<EOF_RM
$rm_reg
EOF_RM
[ -z "$rm_bad" ] && ok "each removed command exits 2 with one stderr line naming its replacement, with no bun and a bogus provider" || bad "removed commands with a wrong exit, stdout or message:$rm_bad"
[ ! -e "$T/rm-empty/.loki" ] && ok "removed commands create no .loki state" || bad "a removed command created .loki"

# outcomes is a live HIDE command (lib/outcome_ledger.py, canary workflow), not a removed one.
oc_help="$(run bin/loki outcomes --help)"; oc_rc=$?
[ "$oc_rc" = "0" ] && ok "loki outcomes --help exits 0" || bad "loki outcomes --help exit $oc_rc: $oc_help"
run bin/loki outcomes canary --help >/dev/null; oc_rc=$?
[ "$oc_rc" != "2" ] && [ "$oc_rc" = "0" ] && ok "loki outcomes canary --help is not a removed command (exit 0)" || bad "loki outcomes canary --help exit $oc_rc"

# improve (loki improve, A6) is a live HIDE command on the Bun route: --help exits 0, an unknown subcommand exits 2 (a usage error).
im_help="$(run bin/loki improve --help)"; im_rc=$?
[ "$im_rc" = "0" ] && grep -q "loki improve why <run|latest>" <<< "$im_help" && ok "loki improve --help exits 0 and names why" || bad "loki improve --help exit $im_rc: $(head -2 <<< "$im_help" | tr '\n' ' ')"
run bin/loki improve nonsense >/dev/null; im_rc=$?
[ "$im_rc" = "2" ] && ok "loki improve nonsense exits 2" || bad "loki improve nonsense exit $im_rc (want 2)"

# Control Plane hints: `loki ui` is not a command, so no hint may name it; the hints say `loki dashboard`, which opens the Control Plane.
ui_out="$(run bin/loki ui)"; ui_rc=$?
[ "$ui_rc" != "0" ] && grep -q 'Unknown command: ui' <<< "$ui_out" && ok "loki ui is not a command (exit $ui_rc, Unknown command)" || bad "loki ui answered exit $ui_rc: $ui_out"
db_help="$(run bin/loki dashboard --help)"; db_rc=$?
[ "$db_rc" = "0" ] && grep -q "open the Control Plane" <<< "$db_help" && ok "loki dashboard --help exits 0 and opens the Control Plane" || bad "loki dashboard --help exit $db_rc"
ui_hits="$(grep -rn "loki ui\b" "$ROOT/autonomy/loki" "$ROOT/autonomy/lib" "$ROOT/bin/loki" "$ROOT/loki-ts/src" "$ROOT/dashboard" 2>/dev/null | head -5)"
db_hint="$(grep -c 'Control Plane UI: ${CYAN}loki dashboard${NC}' "$ROOT/autonomy/loki")"
[ -z "$ui_hits" ] && [ "$db_hint" -ge 2 ] && ok "CLI hints point at loki dashboard, never the unknown loki ui ($db_hint dashboard hints)" || bad "CLI still hints loki ui or lost the dashboard hint ($db_hint): $ui_hits"

# ---- The dashboard: `loki control open`, `loki dashboard` and the live console's o key share one path ----
# Which running Control Plane may be reused, and what replaces a stale one (driver: tests/min/fixtures/control-open.js, stand-in
# servers on free ports under this test's HOME, LOKI_CONTROL_PORT=0 so the default port 47821 is never probed, nothing real started):
co="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/control-open.js" "$ROOT" 2>&1)"
for leg in stale-install-gone-is-replaced version-mismatch-is-replaced healthy-matching-is-reused missing-page-is-replaced explicit-url-and-off-switch-stop-nothing no-record-is-never-signalled throwaway-install-leaves-the-real-dashboard-alone server-answers-a-missing-install-in-plain-words none-running-so-one-is-started stale-one-is-stopped-and-a-new-one-started cannot-start-gives-one-short-reason browser-rules \
    keeper-respawns-a-crashed-child backoff-doubles-and-the-6th-crash-gives-up a-day-allows-20-crashes exit-0-and-exit-2-are-never-respawned \
    a-requested-restart-is-not-a-crash a-stop-during-the-backoff-prevents-the-respawn a-stop-record-prevents-the-respawn restarts-off-gives-up-at-the-first-crash \
    control-stop-records-the-stop-before-the-signal a-second-stop-writer-keeps-the-first a-throwaway-stop-never-touches-the-persons-stop-record \
    stop-and-replace-refuse-a-pid-the-server-does-not-name a-stale-replacement-announces-itself a-wrapper-waiting-to-restart-is-not-doubled \
    keep-refuses-tests-temp-and-throwaway start-clears-a-stop-and-a-tick-honours-it a-stop-between-a-ticks-decision-and-its-spawn-wins \
    another-installs-dashboard-is-used-and-never-signalled this-installs-stale-one-is-replaced-on-start-only two-concurrent-starts-start-one \
    a-dead-lock-holder-is-taken-over a-tick-starts-at-most-three-times a-failed-automatic-start-is-one-line; do
    grep -qx "PASS $leg" <<< "$co" && ok "dashboard, $leg" || bad "dashboard, $leg: $(grep "^FAIL $leg" <<< "$co" | cut -c1-300)"
done
# The commands themselves, against a real server from this checkout on a free port (never 47821), in this test's HOME.
mkdir -p "$T/dash-cwd"
dash() { (cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_START_WAIT_MS=30000 run bash "$ROOT/bin/loki" "$@" </dev/null); }
dash_pid() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$HOME/.loki/control/instance.json" 2>/dev/null; }
coh="$(dash control open --help)"; coh_rc=$?
dbh="$(dash dashboard --help)"; dbh_rc=$?
[ "$coh_rc" = 0 ] && [ "$dbh_rc" = 0 ] && grep -q '^Usage: loki control open' <<< "$coh" && [ ! -e "$HOME/.loki/control/instance.json" ] && [ ! -e "$HOME/.loki/control/serve.pid" ] && [ ! -e "$T/dash-cwd/.loki" ] && ok "loki control open --help and loki dashboard --help print help and start nothing (no server, no run)" || bad "dashboard help: rc $coh_rc/$dbh_rc, control dir: $(ls "$HOME/.loki/control" 2>&1 | head -3)"
co1="$(dash control open)"; co1_rc=$?
co_url="$(sed -n 1p <<< "$co1")"; co_pid="$(dash_pid)"
case "$co_url" in http://127.0.0.1:47821/*) bad "loki control open used the default port in a test" ;; http://127.0.0.1:*/) ok "loki control open starts the dashboard when none is running and prints its URL first" ;; *) bad "loki control open (rc $co1_rc) printed: $(head -c 400 <<< "$co1")" ;; esac
[ "$co1_rc" = 0 ] && grep -q '^Started the dashboard' <<< "$co1" && ! grep -qi 'opened it in your browser' <<< "$co1" && [ -n "$co_pid" ] && kill -0 "$co_pid" 2>/dev/null && ok "it says it started one, opens no browser under LOKI_NO_BROWSER=1, and the server's record names a live process" || bad "first loki control open: rc $co1_rc, pid '$co_pid': $(head -c 300 <<< "$co1")"
co2="$(dash control open)"
[ "$(sed -n 1p <<< "$co2")" = "$co_url" ] && ! grep -q '^Started the dashboard' <<< "$co2" && [ "$(dash_pid)" = "$co_pid" ] && ok "a second loki control open reuses the running dashboard (same URL, same process)" || bad "second loki control open: $(head -c 300 <<< "$co2")"
db1="$(dash dashboard)"
[ "$(sed -n 1p <<< "$db1")" = "${co_url%/}" ] && grep -q '^Give it work:' <<< "$db1" && [ "$(dash_pid)" = "$co_pid" ] && ok "loki dashboard is the same path: it prints the same URL and starts no second server" || bad "loki dashboard printed: $(head -c 300 <<< "$db1")"
dash control stop >/dev/null; cs_rc=$?
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$co_pid" 2>/dev/null || break; sleep 0.3; done
[ "$cs_rc" = 0 ] && [ -n "$co_pid" ] && ! kill -0 "$co_pid" 2>/dev/null && ok "loki control stop stops it" || { bad "loki control stop: rc $cs_rc, pid $co_pid still running"; [ -n "$co_pid" ] && kill "$co_pid" 2>/dev/null; }

# ---- #743: the dashboard keeps itself up, honours a stop, and restarts from Settings (real processes, this HOME, a free port) ----
# Every PID signalled here is one this block started: a child PID read from its own /health, or the wrapper PID its own record names after
# /health reported that same PID as its keeper. LOKI_CONTROL_RESTART_BACKOFF_MS=100 keeps the backoff short.
kdash() { (cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_START_WAIT_MS=30000 LOKI_CONTROL_RESTART_BACKOFF_MS=100 LOKI_CONTROL_ORPHAN_CHECK_MS=500 run bash "$ROOT/bin/loki" "$@" </dev/null); }
jget() { python3 -I -c 'import json,sys
try: d=json.loads(sys.argv[1])
except Exception: sys.exit(0)
for k in sys.argv[2].split("."): d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else d)' "$1" "$2"; }
hget() { jget "$(curl -s --max-time 3 "$1/health" 2>/dev/null)" "$2"; }
rec="$HOME/.loki/control/instance.json"
k_open="$(kdash control open)"; k_url="$(sed -n 1p <<< "$k_open")"; k_url="${k_url%/}"
case "$k_url" in http://127.0.0.1:47821*|"") bad "#743 setup: no dashboard on a free port ($k_url)"; k_url="" ;; http://127.0.0.1:*) ok "#743 setup: a dashboard on a free port" ;; *) bad "#743 setup printed: $(head -c 300 <<< "$k_open")"; k_url="" ;; esac
if [ -n "$k_url" ]; then
    k_wrap="$(dash_pid)"; k_child="$(hget "$k_url" pid)"; k_keeper="$(hget "$k_url" keeper_pid)"
    [ -n "$k_child" ] && [ "$k_keeper" = "$k_wrap" ] && ok "/health names the recorded wrapper as its keeper" || bad "/health keeper '$k_keeper', record pid '$k_wrap'"
    [ -n "$k_child" ] && [ "$k_child" != "$k_wrap" ] && kill -9 "$k_child" 2>/dev/null
    k_new=""; for _ in $(seq 1 50); do k_new="$(hget "$k_url" pid)"; [ -n "$k_new" ] && [ "$k_new" != "$k_child" ] && break; sleep 0.2; done
    [ -n "$k_new" ] && [ "$k_new" != "$k_child" ] && [ "$(hget "$k_url" keeper_pid)" = "$k_wrap" ] && [ "$(dash_pid)" = "$k_wrap" ] && ok "a server killed with SIGKILL is started again on the same port by the same wrapper (child $k_child -> $k_new)" || bad "after SIGKILL of the child: health pid '$k_new' (was $k_child), wrapper $(dash_pid) (was $k_wrap)"
    k_st="$(kdash control status --json)"
    [ "$(jget "$k_st" restarts)" = "1" ] && [ "$(jget "$k_st" last_restart.signal)" = "SIGKILL" ] && ok "control status --json reads one restart (signal SIGKILL)" || bad "status after the crash: $k_st"
    kpost() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$@" "$k_url/v1/service/restart"; }
    k_codes="$(kpost -d '{}') $(kpost -H 'content-type: application/json' -H 'Origin: http://evil.example' -d '{}') $(kpost -H 'content-type: application/json' -H 'Origin: http://127.0.0.1:1' -d '{}') $(kpost -H 'content-type: application/json' -H 'Host: evil.example' -d '{}')"
    [ "$k_codes" = "403 403 403 403" ] && [ "$(hget "$k_url" pid)" = "$k_new" ] && ok "restart without JSON, from a foreign origin, from another loopback port or with a foreign Host is 403 and restarts nothing" || bad "restart guard codes: '$k_codes' (want 403 x4), pid $(hget "$k_url" pid)"
    sleep 10 # the route refuses a server up for under 10 s
    k_code="$(kpost -H 'content-type: application/json' -d '{}')"; k_r=""
    for _ in $(seq 1 50); do k_r="$(hget "$k_url" pid)"; [ -n "$k_r" ] && [ "$k_r" != "$k_new" ] && break; sleep 0.2; done
    [ "$k_code" = 200 ] && [ -n "$k_r" ] && [ "$k_r" != "$k_new" ] && [ "$(dash_pid)" = "$k_wrap" ] && ok "POST /v1/service/restart answers 200 and a new server answers on the same address" || bad "restart: HTTP $k_code, pid '$k_r' (was $k_new)"
    kdash control stop >/dev/null
    for _ in $(seq 1 30); do kill -0 "$k_wrap" 2>/dev/null || break; sleep 0.2; done
    k_st="$(kdash control status --json)"
    ! kill -0 "$k_wrap" 2>/dev/null && [ "$(jget "$k_st" stopped.by)" = "cli" ] && ok "control stop stops it and records the stop (by cli)" || bad "control stop: wrapper $k_wrap $(kill -0 "$k_wrap" 2>/dev/null && echo alive || echo gone), status $k_st"
    k_tick="$(cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_ALLOW_TMP=1 LOKI_CONTROL_AUTOINGEST=0 bun --no-env-file --config=/dev/null -e 'const c = await import(process.argv[1]); console.log(JSON.stringify(await c.keepControlPlane(process.env, { repoDir: process.cwd(), why: "tick", waitMs: 3000 })));' "$ROOT/loki-ts/src/commands/control.ts" 2>&1)"
    [ "$(jget "$k_tick" action)" = "refused" ] && [ ! -e "$rec" ] && ok "a keep-alive tick after the stop starts nothing ($(jget "$k_tick" reason))" || bad "tick after the stop: $k_tick; record $(cat "$rec" 2>/dev/null)"
    k_text="$(kdash control status)"
    grep -q 'stopped by you (cli)' <<< "$k_text" && ok "control status says it was stopped by you" || bad "control status after the stop: $k_text"
    # loki dashboard stop (the bash route) stops the Control Plane too
    kdash control open >/dev/null; k_wrap="$(dash_pid)"
    k_ds="$(kdash dashboard stop)"
    for _ in $(seq 1 30); do kill -0 "$k_wrap" 2>/dev/null || break; sleep 0.2; done
    [ -n "$k_wrap" ] && ! kill -0 "$k_wrap" 2>/dev/null && ok "loki dashboard stop stops the Control Plane" || { bad "loki dashboard stop left pid $k_wrap: $k_ds"; }
    # a server that crashes as it starts: 5 restarts, then the wrapper gives up with a stated reason
    mkdir -p "$T/db-is-a-dir"
    (cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_RESTART_BACKOFF_MS=100 LOKI_CONTROL_DB="$T/db-is-a-dir" timeout 90 bash "$ROOT/bin/loki" control serve </dev/null >"$T/crash.log" 2>&1); k_rc=$?
    k_lines="$(grep -c 'restarting it in' "$T/crash.log")"; k_st="$(kdash control status --json)"; k_text="$(kdash control status)"
    [ "$k_rc" = 1 ] && [ "$k_lines" = 5 ] && grep -q 'stopped after 5 restarts in 10 minutes' <<< "$(jget "$k_st" failed.reason)" && grep -q 'down: stopped after 5 restarts' <<< "$k_text" && ok "a server that crashes at start is restarted 5 times, then the wrapper exits 1 and status says why" || bad "crash loop: rc $k_rc, $k_lines restart lines, status $k_st / $k_text: $(tail -3 "$T/crash.log")"
    # the wrapper killed with SIGKILL: its server notices and exits by itself
    kdash control open >/dev/null; k_wrap="$(dash_pid)"; k_u="$(jget "$(cat "$rec" 2>/dev/null)" url)"; k_child="$(hget "$k_u" pid)"
    if [ -n "$k_child" ] && [ "$(hget "$k_u" keeper_pid)" = "$k_wrap" ]; then
        kill -9 "$k_wrap" 2>/dev/null
        for _ in $(seq 1 50); do kill -0 "$k_child" 2>/dev/null || break; sleep 0.2; done
        ! kill -0 "$k_child" 2>/dev/null && ok "a server whose wrapper was killed with SIGKILL exits by itself within 10 s" || { bad "orphaned server $k_child still runs"; kill "$k_child" 2>/dev/null; }
    else bad "orphan leg setup: wrapper '$k_wrap', child '$k_child'"; fi
    # a SIGTERM to the wrapper (a hand kill) is a user stop: recorded before it exits, so nothing brings it back on its own
    kdash control open >/dev/null; k_wrap="$(dash_pid)"; k_u="$(jget "$(cat "$rec" 2>/dev/null)" url)"
    if [ -n "$k_wrap" ] && [ "$(hget "$k_u" keeper_pid)" = "$k_wrap" ]; then
        kill -TERM "$k_wrap" 2>/dev/null
        for _ in $(seq 1 30); do kill -0 "$k_wrap" 2>/dev/null || break; sleep 0.2; done
        k_st="$(kdash control status --json)"
        ! kill -0 "$k_wrap" 2>/dev/null && [ "$(jget "$k_st" stopped.by)" = "signal" ] && ok "a SIGTERM to the wrapper stops it and records the stop (by signal)" || bad "SIGTERM to the wrapper: $(kill -0 "$k_wrap" 2>/dev/null && echo alive || echo gone), status $k_st"
    else bad "SIGTERM leg setup: wrapper '$k_wrap'"; fi
    rm -f "$rec"
fi

check "completions/loki.bash loads" bash -c "source '$ROOT/completions/loki.bash'"

finish
