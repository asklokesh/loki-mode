#!/usr/bin/env bash
# Every shipped entrypoint answers, offline, with the same version as VERSION:
# bin/loki, the committed Bun bundle, the bash CLI, the npm launcher; plus
# `loki --help`, `loki doctor --json` (valid JSON, same version) and `loki mcp --help`.
#
# CLI surface (registry truth): loki-ts/src/cli/registry.ts is the one source. Exactly 12 commands are
# visible (start chat status verify receipt stop undo deploy doctor config control practice), no command or alias
# name is declared twice, every FOLD and REMOVED entry names its replacement, `loki --help` rows, the
# `help all` hidden and renamed lists and the generated completion
# tree all equal the registry, each of the 12 answers --help with exit 0, and hidden commands still run.
#
# Planted defects used to prove this test can fail (each committed first, then reverted by file):
#   1. in the loki-ts/dist file that holds the version string change it to the previous release (a stale
#      bundle); the `bun loki-ts/dist/loki.js version` case must fail.
#   2. registry.ts: cmd("quick", "HIDE" ...) back to "KEEP": the 12-visible and the help, completion
#      and help-all list checks fail.
#   3. registry.ts: cmd("plan", ...) to KEEP: the help-rows check fails.
#   4. registry.ts: a second cmd("intent", ...) entry: the duplicate-name check fails.
#   5. registry.ts: drop migrate from one FOLD entry: the replacement check fails.
#   8. autonomy/loki show_help_all: add a `quick` line to the hidden list: the help-all hidden check fails.
#   10. bin/loki: drop one name from the _loki_removed_suffix table: the table-equals-registry check and that name's
#       exit-2 check fail.
#   11. bin/loki: print the removal line without the replacement: every removed-command message check fails.
#   12. bin/loki: move the removed-command arm below the bun lookup (PATH without bun): the no-engine exit-2 checks fail.
#   13. registry.ts: flip one FOLD entry to REMOVED without a table row in bin/loki: the table check fails.
#   14. bin/loki: re-add `outcomes` to the removed table (and registry REMOVED): the outcomes live-command checks fail.
#   15. registry.ts renderHelp: print "Default spend cap per run: 100 USD" again: the no-default-cap help check fails (#744).
#   16. autonomy/loki start help: say "Default is the provider model" again: the Sonnet-default help check fails (#744).
#   9. bin/loki: make `plan` exit 2 (hidden command removed early): the hidden-commands-still-run check fails.
#   #777 evidence legs (written; not yet run in this suite):
#   E1. registry.ts: drop the evidence from `verify` (code-only): the Experimental-rows and evidence-line checks fail.
#   E2. autonomy/loki show_help_all: add `chat` to the "suite only:" line: the help-all evidence check fails.
#   E3. registry.ts: give one FEATURES row the class "proven": the three-classes check fails.
#   E4. ui/src/lib/real.ts realGroups: put every released row in proven: the Hub real page check fails.
#   E5. autonomy/loki start help: drop the --split line: the every-start-flag-in-help check fails (written 2026-12-11, not yet run).
#   E7. registry.ts renderHelp: add "Not yet proven" text to the front page: the no-maturity-commentary check fails.
#   E8. registry.ts: drop the evidence from `verify-pr`: the front-page rows, the evidence line and help-all real-run checks fail (written, not yet run).
#   E6. autonomy/loki start help: list --fresh (real run) under Experimental: the Experimental-is-code-only check fails (written, not yet run).
#   17. #747: autonomy/loki from ae83a6dfb (placement='${placement}' in the python -c source): the two magic generate legs fail (marker files written, placement "x3").
#       The MCP tool's placement check is planted in tests/min/mcp-server.sh (plant 9).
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
#   rel-cpint (run 2026-12-08, each reverted by file):
#   C1. containerPublishPlan: drop the `!o.asked` check: container-bind-decision fails ("in a container, not asked").
#   C2. containerToken: write the file 0644: container-token-file fails ("mode 644").
#   C3. serve: record the bound URL as printed (no loopback for 0.0.0.0): the container asked, record, notice and user-token legs fail
#       (control open waits 30 s for a record no reader accepts).
#   C4. docker-run.sh: pass -e LOKI_CONTROL_TOKEN=<value>: the loki docker argv leg fails.
#   C5. containerToken from e7d6bb799 (reads an unreadable file and throws): container-token-file fails ("an unreadable token file was not replaced").
#   C6. serve: start the run watcher with `env` instead of childEnv (no token): the "a run in the workspace reaches the published dashboard" leg fails.
#   hub-port (one Hub per database on one fixed port; legs in fixtures/control-open.js, the default port a free test port via LOKI_CONTROL_DEFAULT_PORT):
#   H1. claimHubPort: drop the `usable` return: a-second-serve-uses-the-running-one fails (the second serve exits 1 instead of naming the first).
#   H2. claimHubPort: `continue` before stopStale (never retire): another-version-is-replaced-for-real fails (the old Hub keeps the port).
#   H3. claimHubPort: return bind instead of the not-a-Loki-Hub sentence: a-port-held-by-something-else-is-one-sentence fails.
#   H4. claimHubPort: do not probe the record's port: one-hub-per-database fails (a second Hub starts on the default port).
#   H5. hubIsOurs: a Hub that reports no database counts as ours: unproven-hub-is-named-and-left-alone fails (it is signalled).
#   H6. claimHubPort: do not probe the ports serve.log names: three-hubs-after-upgrade-end-as-one fails (the logged old Hub stays up).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need node
need python3
cd "$ROOT" || exit 2

echo "TEST: CLI entrypoints (offline, hermetic HOME)"
git -C "$ROOT" ls-files >/dev/null 2>&1 || bad "git cannot read $ROOT, so the git grep legs would pass without looking"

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
start_help="$(run bash autonomy/loki start --help)$(run bash autonomy/loki help all)"
case "$help_out$start_help" in
    *"cap per run: 1"[0-9]*|*"(default 100"*|*"Cost cap in USD (default 100"*) bad "a help screen still states a 100 USD default cap for the default engine" ;;
    *) ok "start and help all name no default cap" ;;
esac
case "$start_help" in
    *"Default is the provider model"*|*"keeps the provider model"*) bad "a help screen still says the default is the provider model" ;;
    *) ok "start and help all do not say the default is the provider model" ;;
esac

doc_out="$(run bin/loki doctor --json)"
doc_ver="$(printf '%s' "$doc_out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["loki_mode_version"])' 2>/dev/null)"
[ "$doc_ver" = "$VERSION_NOW" ] && ok "loki doctor --json is valid JSON at $VERSION_NOW" || bad "doctor --json version '$doc_ver' (want $VERSION_NOW)"
printf '%s' "$doc_out" | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if [a["name"] for a in d["agents"]]==["claude","opencode","codex","gemini","loki"] else 1)' 2>/dev/null && ok "doctor --json names the agents Loki can drive" || bad "doctor --json agents rows"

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
# Plant: drop description= from the generate_spec call in autonomy/loki; this leg fails.
(cd "$mp" && SKILL_DIR="$mg" run bash "$ROOT/autonomy/loki" magic generate Bar --description "a blue button" >"$T/magic.log")
mg_seen="$(cd "$mp" && python3 -I -c 'import json; print(json.load(open("spec-kwargs.json")).get("description"))' 2>&1)"
[ "$mg_seen" = "a blue button" ] && ok "magic generate --description reaches the spec" || bad "magic generate description reached the spec as: $mg_seen"
# Plant: in _magic_remove, look the name up in registry.json's "components" as a dict again; this leg fails.
mr="$T/magic-remove"; mkdir -p "$mr/.loki/magic"
printf '{"version":1,"components":[{"name":"Card"},{"name":"Keep"}]}\n' > "$mr/.loki/magic/registry.json"
(cd "$mr" && run bash "$ROOT/autonomy/loki" magic remove Card --force >"$T/magic.log")
mg_seen="$(python3 -I -c 'import json, sys; print(",".join(c["name"] for c in json.load(open(sys.argv[1]))["components"]))' "$mr/.loki/magic/registry.json" 2>&1)"
[ "$mg_seen" = Keep ] && ok "magic remove takes the component out of the registry" || bad "after magic remove the registry lists: $mg_seen"
# MCP boundary: loki_magic_generate refuses a bad placement before any loki call: tests/min/mcp-server.sh (the magic leg), on the TypeScript tool.

# ---- CLI surface: registry is the source ----
CORE="start chat status verify receipt stop undo deploy doctor config control practice"
words() { tr ' ' '\n' | sed '/^$/d' | sort -u | tr '\n' ' '; }
rb() { (cd "$ROOT/loki-ts" && bun -e "$1" 2>&1); }
reg_visible="$(rb 'import { visibleCommands } from "./src/cli/registry.ts"; console.log(visibleCommands().map((c) => c.name).join(" "))')"
[ "$reg_visible" = "$CORE" ] && ok "registry: exactly the 12 core commands are visible, in front-page order" || bad "registry visible commands: '$reg_visible' (want: $CORE)"
reg_dups="$(rb 'import { REGISTRY, allNames } from "./src/cli/registry.ts"; const n = REGISTRY.flatMap((c) => allNames(c)); console.log([...new Set(n.filter((x, i) => n.indexOf(x) !== i))].join(" "))')"
[ -z "$reg_dups" ] && ok "registry: no command or alias name is declared twice" || bad "registry duplicate names: $reg_dups"
reg_bad="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const ok = ["KEEP", "HIDE", "FOLD", "REMOVED"]; console.log(REGISTRY.filter((c) => !ok.includes(c.cls ?? "") || ((c.cls === "FOLD" || c.cls === "REMOVED") && !c.migrate) || ((c.cls === "KEEP" || c.cls === "HIDE") && c.migrate)).map((c) => c.name).join(" "))')"
[ -z "$reg_bad" ] && ok "registry: every entry has a class; FOLD and REMOVED name a replacement" || bad "registry entries with a bad class or replacement: $reg_bad"
reg_hide="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => c.cls === "HIDE" && !["help", "version", "internal", "completion", "__complete"].includes(c.name)).map((c) => c.name).join(" "))' | words)"
reg_fold="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => c.cls === "FOLD").map((c) => c.name).join(" "))' | words)"
reg_tree="$(rb 'import { completionTree } from "./src/cli/completions.ts"; console.log(completionTree().children.map((c) => c.names[0]).join(" "))' | words)"
core_sorted="$(printf '%s' "$CORE" | words)"
help_rows="$(printf '%s\n' "$help_out" | awk '/^  [a-z]/ && $1 != "loki" { print $1 }' | words)"
[ "$help_rows" = "$core_sorted" ] && ok "loki --help rows are exactly the registry's 12 core commands (generated by renderHelp)" || bad "loki --help rows: '$help_rows' (registry: '$core_sorted')"
case "$help_out" in *"Not yet proven"*|*"Evidence:"*|*"Experimental"*|*"suite only"*|*"code only"*) bad "loki --help carries maturity commentary" ;; *) ok "loki --help carries no maturity commentary: receipt and verify are on it like the rest" ;; esac
all_out="$(run bin/loki help all)"
all_core="$(printf '%s\n' "$all_out" | sed -n '1,/^Integration and maintenance/p' | awk '/^  [a-z]/ && $1 != "loki" { print $1 }' | words)"
all_hide="$(printf '%s\n' "$all_out" | sed -n '/^Integration and maintenance/,/^Old names/p' | sed '1d;$d' | words)"
[ "$all_core" = "$core_sorted" ] && ok "loki help all starts with the same 12" || bad "loki help all core rows: '$all_core'"
[ "$all_hide" = "$reg_hide" ] && ok "loki help all hidden list equals the registry HIDE class" || bad "help all hidden list differs from registry HIDE: '$all_hide' vs '$reg_hide'"
case "$all_out" in *"Experimental"*|*"Renamed ("*|*"Evidence beyond code"*) bad "loki help all still carries a maturity block or the long renamed table" ;; *) ok "loki help all carries no maturity block and does not list the renamed names" ;; esac
ren_out="$(run bin/loki help renamed)"
ren_fold="$(printf '%s\n' "$ren_out" | sed -n '/^Still work/,/^Removed/p' | awk '/^  [a-z]/ { print $1 }' | words)"
ren_rm="$(printf '%s\n' "$ren_out" | sed -n '/^Removed/,$p' | awk '/^  [a-z]/ { print $1 }' | words)"
reg_rm_all="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => c.cls === "REMOVED").map((c) => c.name).join(" "))' | words)"
[ "$ren_fold" = "$reg_fold" ] && [ "$ren_rm" = "$reg_rm_all" ] && ok "loki help renamed is the one quiet table: the FOLD names and the REMOVED names of the registry" || bad "help renamed: fold '$ren_fold' vs '$reg_fold', removed '$ren_rm' vs '$reg_rm_all'"
[ "$(run bash autonomy/loki --help)" = "$help_out" ] && [ "$(run bash autonomy/loki help all)" = "$all_out" ] && ok "the bash help is the generated help, not a second copy" || bad "bash autonomy/loki help differs from the generated help"
# The release and scan Python is gone: its files, its callers and its two commands, which name what to use instead.
for f in dashboard/api_releases.py dashboard/rigour_integration.py; do [ ! -e "$ROOT/$f" ] || bad "python-out: $f is back"; done
[ -z "$(cd "$ROOT" && git grep -n -E 'rigour_integration|api_releases' -- autonomy bin package.json)" ] && ok "no caller of the removed release and scan Python" || bad "a caller names the removed release or scan Python"
[ -z "$(cd "$ROOT" && git ls-files dashboard)" ] && [ -z "$(cd "$ROOT" && git grep -n -E 'from dashboard import|import dashboard|outcome-router' -- autonomy bin package.json docker scripts .github)" ] && ok "no dashboard/ folder and no caller of it or of the outcome router" || bad "python-out: dashboard/ or a caller of it is back"
for gone_cmd in "audit scan" "proof releases"; do
    # shellcheck disable=SC2086
    for gone_by in bin/loki autonomy/loki; do gone_out="$(run bash "$ROOT/$gone_by" $gone_cmd </dev/null)"; gone_rc=$?
        [ "$gone_rc" = 2 ] && grep -qF "loki $gone_cmd was removed in this version." <<< "$gone_out" && ok "$gone_by $gone_cmd is refused with its line" || bad "$gone_by $gone_cmd: rc $gone_rc: $(head -c 300 <<< "$gone_out")"
    done
done
# A near-miss suggests a core command only; a hidden or renamed name is never offered (loki fix used to say loki ctx, loki login loki logs).
dym_bad=""
for typo in fix login build; do
    d="$(run bin/loki "$typo" 2>&1 </dev/null)"
    case "$d" in *"Did you mean 'loki "*) case "$d" in *"Did you mean 'loki "[a-z]*) sug="$(printf '%s' "$d" | sed -n "s/.*Did you mean 'loki \([a-z]*\)'.*/\1/p" | head -1)"; case " $CORE " in *" $sug "*) ;; *) dym_bad="$dym_bad $typo->$sug" ;; esac ;; esac ;; esac
done
[ -z "$dym_bad" ] && ok "did you mean offers core commands only" || bad "did you mean offered a non-core command:$dym_bad"
case "$(run bin/loki doctr 2>&1 </dev/null)" in *"Did you mean 'loki doctor'"*) ok "did you mean still catches a typo of a core command" ;; *) bad "did you mean no longer catches doctr" ;; esac
# A typo of a live command gets that command, including an everyday one that is not on the front page; the bash dispatcher asks the same registry.
for pair in "updte:update" "verison:version" "doctr:doctor"; do
    typo="${pair%%:*}"; want="${pair##*:}"
    case "$(run bin/loki "$typo" 2>&1 </dev/null)" in *"Did you mean 'loki $want'?"*) ok "did you mean: $typo -> $want" ;; *) bad "did you mean: $typo did not suggest $want: $(run bin/loki "$typo" 2>&1 </dev/null | head -2 | tr '\n' ' ')" ;; esac
done
grep -q '^    local known=' "$ROOT/autonomy/loki" && bad "autonomy/loki keeps a second suggestion list" || ok "autonomy/loki keeps no second suggestion list"
# One first command: the front page, the README and the first-hour page all send a new person to loki doctor --fix first.
fc_bad=""
for f in README.md docs/QUICKSTART.md; do grep -q 'loki doctor --fix' "$ROOT/$f" || fc_bad="$fc_bad $f"; done
case "$help_out" in *'loki doctor --fix, then loki "<goal>"'*) ;; *) fc_bad="$fc_bad loki-help" ;; esac
[ -z "$fc_bad" ] && ok "loki help, README and the first-hour page name the same first step: loki doctor --fix" || bad "no loki doctor --fix first step in:$fc_bad"
# Settings: one list (SETTINGS in the registry) makes the page. The page equals what the list generates, every listed name is read by code outside the registry,
# and the count of LOKI_ names the code reads does not grow unseen. Planted defects: hand-edit a row of docs/environment-variables.md; add a SETTINGS row for
# LOKI_NOTHING_READS_THIS; add a new LOKI_ read to loki-ts/src.
set_page="$(cd "$ROOT/loki-ts" && bun scripts/gen-command-lists.ts settings 2>&1)"
[ "$set_page" = "$(cat "$ROOT/docs/environment-variables.md")" ] && ok "docs/environment-variables.md is exactly what SETTINGS generates" || bad "docs/environment-variables.md differs from bun loki-ts/scripts/gen-command-lists.ts settings"
set_unread=""
for n in $(rb 'import { SETTINGS } from "./src/cli/registry.ts"; console.log(SETTINGS.map((s) => s.name).join(" "))'); do
    (cd "$ROOT" && git grep -lq -F "$n" -- autonomy bin scripts loki-ts/src providers packages/control-plane/src ':!loki-ts/src/cli/registry.ts') || set_unread="$set_unread $n"
done
[ -z "$set_unread" ] && ok "every supported setting is read by code" || bad "settings listed but read by no code:$set_unread"
set_count="$(cd "$ROOT/loki-ts" && bun scripts/gen-command-lists.ts settings-count 2>&1 | sed -n 's/^LOKI_ names read by the code: \([0-9]*\);.*/\1/p')"
# Six shipped names since 1242 cover approved examples, canary and model cohorts,
# the PR proof directory, queue routes and queue receipts. Four new names cover
# outbound reporting, queue observation and the settlement account and public key.
# Two already-shipped controls were missing from the 1254 accounting:
# LOKI_VPR_QUEUE_HOST and LOKI_QUEUE_AUTO_RECONCILE. The next fourteen names
# are six supported settings and eight internal request or offline handoffs.
# Keep the original budget for every other name even if a handoff is removed.
# LOKI_PR_PROPOSES is an internal handoff: loki address tells the run it starts that its pull request is a proposal.
SET_CEILING=1254 # LOKI_CONTROL_EVIDENCE_HOLDS and LOKI_MERGE_QUEUE_EVIDENCE_DIR locate operator evidence. LOKI_CONTROL_REQUIRE_POSTGRES makes the Hub refuse a local database when the operator requires PostgreSQL. LOKI_USAGE_REPORTED prevents double counting when run and quick delegate to start. 1240 is what is left after the routes no run took, the cheap-first start and six quiet switches were deleted; before that 1285 adds, on purpose, LOKI_CHAT_SLACK_APP_TOKEN (the listening chat connection) and LOKI_TOOL_DOOR_URL (where a building session finds the company tools); 1283 adds, on purpose, the four names of the chat door (LOKI_CHAT_ADAPTER, LOKI_CHAT_SLACK_SIGNING_SECRET, LOKI_CHAT_SLACK_TOKEN, LOKI_CHAT_STAND_IN_URL); 1279 adds, on purpose, LOKI_CONTROL_DB_CHECK_MS (how often the Hub looks whether its database file is still there); 1278 adds, on purpose, LOKI_DEBUG (the details behind a plain "something stopped" line); 1277 adds, on purpose, the names of known holes (LOKI_HOLE_SCANNER, _COMMAND, _STANDIN, LOKI_OSV_URL, LOKI_EXPLOITED_LIST, _STANDIN, _URL), of code hosts and pushing (LOKI_CODE_HOSTS, LOKI_FORGEJO_TOKEN, LOKI_GITLAB_TOKEN, LOKI_PUSH_TOKEN), of the served Hub (LOKI_CONTROL_TLS_CERT, _KEY, LOKI_CONTROL_SHARE_FILE, LOKI_CONTROL_FROM_SOURCE, LOKI_SSO_SECRET), of one change in many repositories (LOKI_WIDE_ID, _ITEM, _LAUNCHER, _WAY_SHA256), of the hang watch (LOKI_E10_HANG_SAMPLE_S, _WATCH_S), LOKI_E10_ASKED_READER and LOKI_JOURNEYS_EVERY, less the three LOKI_EARNED_MERGE names; before that 1241, the names 13.11.0 and 13.12.0 came with (jobs that repeat: LOKI_JOB, LOKI_JOB_FIRING, LOKI_JOBS_TICK_MS, LOKI_LINE, LOKI_WORK_ID; notices by mail and Teams: LOKI_SMTP_URL, LOKI_TEAMS_WEBHOOK_URL, LOKI_NOTIFY_*; LOKI_PARTS_ROOT), less the three label settings 13.13.0 took out, the name of a followed run (LOKI_FOLLOWED_FROM) and the names of the plan wait (LOKI_PLAN_WAIT) and of the secret stores (LOKI_SECRET_ and its five endings); scripts/ is counted too (the verify limits live there); lowered when names are deleted (the legacy shim went in 12.0.0); a new name raises the count and fails here until it is registered or the ceiling is raised on purpose
for n in LOKI_VPR_QUEUE_HOST LOKI_QUEUE_AUTO_RECONCILE LOKI_HUB_GOALS LOKI_HUB_GOAL_OBSERVER \
    LOKI_HUB_GOAL_RECEIVER LOKI_LOCAL_HUB_RUN_ORIGIN \
    LOKI_HUB_GOAL_WRITERS LOKI_INCIDENT_DIR LOKI_INCIDENT_KEY_SHA256 LOKI_CONTROL_SCAN_GENERATION \
    LOKI_HUB_GOAL_REQUEST LOKI_HUB_GOAL_RESUME LOKI_HUB_ISSUE_REQUEST LOKI_ENTERPRISE_SIMULATION \
    LOKI_ENTERPRISE_GROUP_REPORT LOKI_OFFLINE_DEPENDENCIES_ROOT LOKI_PR_PROPOSES; do
    if (cd "$ROOT" && git grep -qwF "$n" -- autonomy bin scripts loki-ts/src providers packages/control-plane/src ':!loki-ts/src/cli/registry.ts'); then
        SET_CEILING=$((SET_CEILING + 1))
    fi
done
[ -n "$set_count" ] && [ "$set_count" -le "$SET_CEILING" ] && ok "the code reads $set_count LOKI_ names (ceiling $SET_CEILING)" || bad "the code reads ${set_count:-?} LOKI_ names, above the ceiling $SET_CEILING: register the new one in SETTINGS or lower the others"
quiet_back=""
for n in LOKI_REPO_PROFILE LOKI_REPO_PROFILE_MAX_CHARS LOKI_REPO_PROFILE_TTL_SECONDS LOKI_STATUS_PROBE_RETRY_DELAY_MS LOKI_CONTROL_KEEP_MS LOKI_CONTROL_REPLACE_WAIT_MS LOKI_LABELS LOKI_VPR_PY; do
    (cd "$ROOT" && git grep -q -w -e "$n" -- loki-ts/src autonomy bin scripts providers) && quiet_back="$quiet_back $n"
done
[ -z "$quiet_back" ] && ok "the switches no person could find stay out of the code" || bad "a removed switch is read again:$quiet_back"
# An agent's session cannot give a service the right to spend. Plant: a2a.ts without the agentSeated line (it then asks the Hub, and says it did not answer).
a2a_seat="$(rb 'const { a2aCmd } = await import("./src/commands/a2a.ts"); console.log("rc=" + await a2aCmd(["caller-add", "svc", "5"], { LOKI_AGENT_ROLE: "builder" }, { url: "http://127.0.0.1:9" }));')"
case "$a2a_seat" in *"Only a person names"*"rc=1"*) ok "an agent's session cannot name a service that may start work" ;; *) bad "caller-add in an agent's session gave: $a2a_seat" ;; esac
# Offline, and an address that is not a Hub, are errors that name the address. Plant: a2a.ts reading an unreadable answer as an empty one (card prints {} and exits 0).
a2a_off="$(rb 'const { a2aCmd } = await import("./src/commands/a2a.ts"), s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<html>") });
console.log("rc=" + await a2aCmd(["card"], {}, { url: `http://127.0.0.1:${s.port}` })); s.stop(true); console.log("rc=" + await a2aCmd(["tasks"], {}, { url: "http://127.0.0.1:1" }));')"
[ "$(grep -c '^rc=1$' <<< "$a2a_off")" = 2 ] && case "$a2a_off" in *"is not a Loki Hub (HTTP 200)"*"nothing answered at http://127.0.0.1:1"*) true ;; *) false ;; esac \
    && ok "control a2a: offline and a wrong address are errors that name the address" || bad "control a2a on no Hub gave: $a2a_off"
# Nor copy the Hub or its keys, bring a copy back, open the Hub to the outside, or keep environments by itself. Plant: any of the four without its agentSeated line.
hub_seat="$(rb 'const e = { LOKI_AGENT_ROLE: "builder" }, u = { url: "http://127.0.0.1:9" }; const b = await import("./src/commands/backup.ts"), a = await import("./src/commands/away.ts"), n = await import("./src/commands/env.ts"); console.log("rc=" + [await b.backupCmd(["/nonexistent/x"], e, u), await b.restoreCmd(["/nonexistent/x"], e), await a.awayCmd(["--away", "off"], e, u), await n.envCmd(["keep", "on"], e, u)].join(""));' 2>&1)"
[ "$(grep -c "an agent's session cannot" <<< "$hub_seat")" = 4 ] && case "$hub_seat" in *rc=1111*) true ;; *) false ;; esac \
    && ok "an agent's session cannot back up, restore, open to the outside or switch on kept environments" || bad "the four Hub commands in an agent's session gave: $hub_seat"
# `loki dashboard` is the front door the pages name although the registry folds it into control: it is allowed only while it answers. Plant: drop the dashboard) arm of autonomy/loki.
# The first-hour pages name no renamed or removed command, say Bun is required, and show the result block the terminal prints (endOfRun).
door=""; case "$(run bin/loki dashboard --help)" in *"loki dashboard"*"open the Control Plane"*) door=dashboard ;; esac
gone_names="$(DOOR="$door" rb 'import { REGISTRY } from "./src/cli/registry.ts"; console.log(REGISTRY.filter((c) => (c.cls === "FOLD" || c.cls === "REMOVED") && c.name !== "verify-pr" && c.name !== process.env.DOOR).flatMap((c) => [c.name, ...(c.aliases ?? []).filter((a) => !a.startsWith("-"))]).join("|"))')"
doc_gone="$(cd "$ROOT" && for f in README.md docs/QUICKSTART.md docs/INSTALLATION.md; do grep -noE "loki ($gone_names)([ \`.,)]|$)" "$f" | sed "s|^|$f:|"; done | head -5 | tr '\n' ' ')"
[ -z "$doc_gone" ] && ok "README, QUICKSTART and INSTALLATION name no renamed or removed command" || bad "docs name a command that is renamed or removed: $doc_gone"
sed -n '/^Required:/,/^Needed for/p' "$ROOT/README.md" | grep -q 'Bun 1.3+' && ! sed -n '/^Optional:/,/^macOS/p' "$ROOT/README.md" | grep -q 'Bun' && ok "README lists Bun under Required, not Optional" || bad "README does not list Bun as required"
qs_want="$(rb 'import { endOfRun } from "./src/engine10/output.ts"; import { runResultOf } from "./src/engine10/hold_labels.ts"; const ev = (type: string, data: object) => ({ v: 1, seq: 0, ts: "2026-01-01T00:00:00Z", run: "r", type, stage: null, data }), url = "https://github.com/you/repo/pull/12"; process.stdout.write(endOfRun(runResultOf({ runId: "<run-id>", events: [ev("run.started", {}), ev("pr.opened", { url, draft: false }), ev("run.completed", { verdict: "VERIFIED", pr_url: url })], receipt: { verdict: "VERIFIED", run_id: "<run-id>", verified_by: { ran: ["1 targeted test file(s)", "no review"], proved_by: "a test the change did not touch, which fails on the base commit and passes on the change: t" }, proof: { candidates: [{ id: "t", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] }, issue_acceptance: [1, 2, 3].map((n) => ({ line: "line " + n, status: "met", evidence: "ran" })) } }), { cost: "$0.42", more: ".loki/review/HANDOFF.md" }).join("\n"))')"
qs_have="$(sed -n '/<!-- generated:summary -->/,/<!-- \/generated -->/p' "$ROOT/docs/QUICKSTART.md" | sed '1,2d;$d' | sed '$d')"
[ -n "$qs_want" ] && [ "$qs_have" = "$qs_want" ] && ok "the first-hour page shows exactly the result block the terminal prints (endOfRun)" || bad "QUICKSTART summary block differs from endOfRun: '$qs_have' vs '$qs_want'"
ev_bad="$(rb 'import { REGISTRY, FEATURES, GLOBAL_FLAGS, evidenceOf } from "./src/cli/registry.ts"; const ok = ["real-run", "suite", "code-only"]; const out = []; const walk = (c, p) => { const n = p ? p + " " + c.name : c.name; if (!ok.includes(evidenceOf(c).cls) || !evidenceOf(c).basis) out.push(n); for (const f of c.flags ?? []) if (!ok.includes(evidenceOf(f).cls) || !evidenceOf(f).basis) out.push(n + " " + f.name); for (const s of c.subcommands ?? []) walk(s, n); }; REGISTRY.forEach((c) => walk(c, "")); for (const f of FEATURES) if (!ok.includes(f.evidence.cls) || !f.evidence.basis || !["live", "prev", "none"].includes(f.state)) out.push(f.part); console.log(out.join(" | "))')"
[ -z "$ev_bad" ] && ok "registry: every command, flag and feature has one of the three evidence classes and a basis" || bad "registry entries with a bad evidence class or no basis: $ev_bad"
ev_old="$(rb 'import { REGISTRY, FEATURES, evidenceOf } from "./src/cli/registry.ts"; const now = Number((await Bun.file("../VERSION").text()).split(".")[0]); const out = new Set(); const see = (e, n) => { if (e.cls === "suite" && [...e.basis.matchAll(/(\d+)\.\d+\.\d+/g)].some((m) => Number(m[1]) < now)) out.add(n); }; const walk = (c, p) => { const n = p ? p + " " + c.name : c.name; see(evidenceOf(c), n); for (const f of c.flags ?? []) see(evidenceOf(f), n + " " + f.name); for (const s of c.subcommands ?? []) walk(s, n); }; REGISTRY.forEach((c) => walk(c, "")); for (const f of FEATURES) see(f.evidence, f.part); console.log([...out].join(" | "))')"
[ -z "$ev_old" ] && ok "registry: no page says that something was last tested on a release of an older major version" || bad "registry entries whose tests name an older major version: $ev_old"
hub_real="$(cd "$ROOT/packages/control-plane/ui" && bun -e 'import { REAL, REAL_FEATURES, realGroups } from "./src/lib/real.ts"; import { FEATURES } from "../../../loki-ts/src/cli/registry.ts"; const g = realGroups(REAL); const same = REAL.length + REAL_FEATURES.length === FEATURES.length && FEATURES.every((f) => [...REAL, ...REAL_FEATURES].some((r) => r.part === f.part && r.evidence === f.evidence.cls && r.state === f.state)); console.log(same, g.experimental.every((r) => r.evidence === "code-only" && r.state !== "none"), g.proven.every((r) => r.evidence !== "code-only"))' 2>&1)"
[ "$hub_real" = "true true true" ] && ok "Hub What is real today reads every registry feature, code-only released parts only under Experimental" || bad "Hub real page vs registry: $hub_real"
# Every registered start flag is in loki start --help, and the Experimental section of that help lists only code-only flags.
st_help="$(run bin/loki start --help)"
st_missing=""
for f in $(rb 'import { findCommand } from "./src/cli/registry.ts"; console.log(findCommand("start").flags.map((f) => f.name).join(" "))'); do
    grep -qE -- "(^|[ ,(])${f}([ ,=)]|$)" <<< "$st_help" || st_missing="$st_missing $f"
done
[ -z "$st_missing" ] && ok "loki start --help names every start flag the registry declares" || bad "registered start flags missing from loki start --help:$st_missing"
st_exp="$(printf '%s\n' "$st_help" | sed -n '/^Experimental (not yet proven on a real run):$/,/^$/p' | awk '/^  --/ { print $1 }' | words)"
st_co="$(rb 'import { findCommand, evidenceOf } from "./src/cli/registry.ts"; console.log(findCommand("start").flags.filter((f) => evidenceOf(f).cls === "code-only").map((f) => f.name).join(" "))' | words)"
st_bad=""; for f in $st_exp; do case " $st_co " in *" $f "*) ;; *) st_bad="$st_bad $f" ;; esac; done
[ -n "$st_exp" ] && [ -z "$st_bad" ] && ok "loki start --help Experimental flags are all code-only in the registry" || bad "start help Experimental flags '$st_exp' not code-only:$st_bad"
for c in chat undo deploy config claim knowledge rollback; do
    run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "experimental loki $c --help still runs" || bad "experimental loki $c --help exited $rc"
done
case "$help_out$all_out" in *"review queue"*) bad "help lists a review queue command (it is a section of loki status, not a command)" ;; *) ok "help does not list a review queue command" ;; esac
[ "$reg_tree" = "$core_sorted" ] && ok "generated completion tree top-level words are the 12" || bad "generated completion tree: '$reg_tree'"
for c in $CORE; do
    run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "loki $c --help exits 0" || bad "loki $c --help exited $rc"
done
for c in quick plan proof resume steer review trigger merge workspace magic cost provider backlog; do
    run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "hidden loki $c --help still runs" || bad "hidden loki $c --help exited $rc"
done
# Every registered command and subcommand answers `--help` and `loki help <path>`: exit 0, some text, nothing written in the folder or HOME.
help_paths="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const walk = (c, p) => { const n = p ? p + " " + c.name : c.name; console.log(n); for (const s of c.subcommands ?? []) walk(s, n); }; for (const c of REGISTRY) if (c.cls !== "REMOVED" && !["help", "internal", "__complete"].includes(c.name)) walk(c, "");')"
cat >"$T/help-one.sh" <<'EOF'
d="$(mktemp -d "$2/h.XXXXXX")" && mkdir "$d/home" "$d/cwd" && cd "$d/cwd" || exit 1
for form in "$3 --help" "help $3"; do
    out="$(env -u CI HOME="$d/home" LOKI_TELEMETRY_DISABLED=true BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bash "$1/bin/loki" $form </dev/null 2>&1)"; rc=$?
    [ "$rc" -eq 0 ] && [ -n "$out" ] || echo "[$form: exit $rc]"
done
left="$(find "$d/home" "$d/cwd" -mindepth 1 | head -3)"; [ -z "$left" ] || echo "[$3: wrote ${left##*/}]"
EOF
mkdir -p "$T/help-all"
help_bad="$(printf '%s\n' "$help_paths" | xargs -P 8 -I{} bash "$T/help-one.sh" "$ROOT" "$T/help-all" {} 2>&1 | tr '\n' ' ')"
[ "$(printf '%s\n' "$help_paths" | wc -l)" -gt 100 ] && [ -z "$help_bad" ] && ok "every registry path answers --help and loki help without doing work" || bad "help that failed or did work: ${help_bad:0:600}"
# A trailing "help" asks for a page, except after a first word that is no command, or free words. Planted: drop one free-word entry; answer 0 for every first word.
{ sed -n '/^_loki_bun_command() {/,/^}/p;/^_loki_asks_help() {/,/^}/p' "$ROOT/bin/loki"; printf 'REPO_ROOT=%q\n' "$ROOT"; } >"$T/asks.sh"
# The free-word list is held to the registry: every entry is a command, and every command or subcommand that takes a sentence is in it.
free="$(sed -n '/^_loki_asks_help() {/,/^}/p' "$ROOT/bin/loki" | grep -E '\) return 1 ;;$' | grep -oE '"[a-z -]+(\*|")' | tr -d '"*' | sed 's/ *$//' | sort)"
# Every registry path followed by help asks for help; the exception is a longer path under a free-word entry, which the launcher reads as a sentence.
missed="$( . "$T/asks.sh"; while read -r -a words; do _loki_asks_help "${words[@]}" && continue; [ "${#words[@]}" -gt 1 ] && grep -qxF -e "${words[0]}" -e "${words[0]} ${words[1]}" <<<"$free" || printf '%s; ' "${words[*]}"; done <<<"$help_paths" )"
[ -s "$T/asks.sh" ] && [ -z "$missed" ] && ok "every registry path followed by help asks for help, but for those under a free-word command" || bad "paths that help does not reach: ${missed:0:600}"
sentence="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const walk = (c, p) => { const n = p ? p + " " + c.name : c.name; if ((c.positionals ?? []).some((a) => a.type === "string" && ["question", "message", "task", "spec"].includes(a.name))) console.log(n); for (const s of c.subcommands ?? []) walk(s, n); }; for (const c of REGISTRY) if (c.cls !== "REMOVED") walk(c, "");' | sort)"
unlisted="$(comm -23 <(printf '%s\n' "$sentence") <(printf '%s\n' "$free") | tr '\n' ';')"
unknown="$( . "$T/asks.sh"; while read -r cmd _; do _loki_asks_help "$cmd" || printf '%s; ' "$cmd"; done <<<"$free" )"
[ -n "$free" ] && [ -n "$sentence" ] && [ -z "$unlisted$unknown" ] && ok "the free-word list names commands, and every command that takes a sentence" || bad "free-word list: unlisted: $unlisted unknown: $unknown"
taken="$( . "$T/asks.sh"; for words in "fix the" "add online" "start add online" "ask how to get" "docker start add online" "memory search cache"; do ! _loki_asks_help $words || printf '%s; ' "$words"; done )"
[ -z "$taken" ] && ok "a sentence that ends with help stays a request" || bad "read as a request for help: $taken"
shown="$( . "$T/asks.sh"; for words in "start" "start ./prd.md" "wiki ask" "agent run" "magic generate" "magic generate Button" "control env save" "merge run" "policy approve" "modernize heal" "control unattended resume" "deploy to preview"; do _loki_asks_help $words || printf '%s; ' "$words"; done )"
[ -z "$shown" ] && ok "a command and its own words followed by help ask for help" || bad "help would run these: $shown"
out="$(cd "$T" && mkdir -p envsave && cd envsave && bash "$ROOT/bin/loki" control env save help </dev/null 2>&1)"; rc=$?
[ "$rc" = 0 ] && [[ "$out" == *"control env"* ]] && [ -z "$(ls -A "$T/envsave")" ] && ok "loki control env save help shows a page and writes nothing" || bad "control env save help: rc=$rc ${out:0:160}"
# From source (a clone with a stale dist): two commands died on a circular import before reading their arguments.
for c in deploy rollback; do
    LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" run bin/loki "$c" --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "loki $c --help loads from source" || bad "loki $c --help from source exited $rc"
done

# ---- Every registry command starts ----
# Each path is run for real (bare, with a made-up word, and each flag its help names with the value left off) in a throwaway repository with
# stand-in tools: no stack trace or shell error, an exit code docs/exit-codes.md names, a sentence, no hang, and no flag of its own called unknown.
# Planted 2026-12-31: `local planted="$1"` as the first line of cmd_logs in autonomy/loki turns this red ("unbound variable").
ES="$T/every-start"; mkdir -p "$ES/bin" "$ES/tpl"
for t in claude opencode codex gemini gh kubectl docker podman npm brew curl ssh security xdg-open open; do
    printf '#!/bin/sh\necho "%s: stand-in: not available" >&2\nexit 1\n' "$t" > "$ES/bin/$t"; chmod +x "$ES/bin/$t"
done
printf '{"name":"demo","version":"1.0.0"}\n' > "$ES/tpl/package.json"
git -C "$ES/tpl" init -q -b main && git -C "$ES/tpl" add -A && git -C "$ES/tpl" -c user.name=t -c user.email=t@example.invalid commit -qm init
# "command|flag" for every registry flag, "command|?" for one that takes a word, then "command" alone for each top-level command bash answers
# (some of its flags only its help names).
es_reg="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const walk = (c, p) => { const n = p ? p + " " + c.name : c.name; for (const f of c.flags ?? []) console.log(n + "|" + f.name); if (c.positionals?.length) console.log(n + "|?"); for (const s of c.subcommands ?? []) walk(s, n); }; for (const c of REGISTRY) if (c.cls !== "REMOVED") { walk(c, ""); if (c.where !== "bun" && !["help", "start"].includes(c.name)) console.log(c.name); }')"
es_bad="$(printf '%s\n' "$help_paths" | ES_REG="$es_reg" python3 -I -c '
import os, re, shutil, signal, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
root, es = sys.argv[1], sys.argv[2]
paths = [l.split() for l in sys.stdin.read().split("\n") if l.strip()]
env = {"PATH": es + "/bin:" + os.environ["PATH"], "LANG": "C.UTF-8", "TMPDIR": es, "LOKI_TELEMETRY_DISABLED": "true", "LOKI_NO_UPDATE_CHECK": "1",
       "LOKI_NO_BROWSER": "1", "LOKI_CONTROL": "0", "LOKI_CONTROL_URL": "http://127.0.0.1:9", "HTTP_PROXY": "http://127.0.0.1:9",
       "HTTPS_PROXY": "http://127.0.0.1:9", "LOKI_NO_COMPLETIONS": "1", "BUN_RUNTIME_TRANSPILER_CACHE_PATH": es + "/bun-cache", "NO_PROXY": "127.0.0.1,localhost", "LOKI_TS_ENTRY": os.environ["LOKI_TS_ENTRY"]}
# A flag that means something only beside another one.
beside = {("control stop", "--lift"), ("control stop", "--org"), ("control stop", "--reason"), ("control stop", "--run"), ("control share", "--address"), ("control share", "--through"),
          ("dashboard share", "--address"), ("dashboard share", "--through"), ("runs", "--commands"), ("undo", "--check"), ("undo", "--why"),
          
          ("control service", "--share"), ("dashboard service", "--share"), ("onboard org", "--only"), ("onboard org", "--stop"),
          ("verify", "--repo"), ("verify", "--branch"), ("verify", "--writers"), ("knowledge standards", "--pack"), ("knowledge standards", "--paths"), ("knowledge standards", "--base")} | {("modernize", f) for f in ("--budget", "--cases", "--dry-run", "--json", "--no-pr", "--provider")} | {("doctor", f) for f in ("--off", "--on", "--test", "--yes-stand-in")}
shell = re.compile(r"\n\s+at .+:\d+:\d+|\b(TypeError|ReferenceError|SyntaxError)\b|before initialization|Traceback \(most recent|unbound variable|command not found|syntax error near|Cannot find (module|package)|/autonomy/\S+: line \d+:")
quiet = ("mcp", "acp", "__complete")
def run(job):
    i, args = job
    d = "%s/j%d" % (es, i)
    os.makedirs(d + "/home")
    shutil.copytree(es + "/tpl", d + "/repo")
    p = subprocess.Popen(["bash", root + "/bin/loki"] + args, cwd=d + "/repo", env=dict(env, HOME=d + "/home"), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        out = p.communicate(timeout=60)
        rc = p.returncode
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        out, rc = p.communicate(), "hang"
    shutil.rmtree(d, ignore_errors=True)
    text = re.sub(r"\x1b\[[0-9;]*m", "", (out[0] + b"\n" + out[1]).decode("utf-8", "replace"))
    return args, rc, text
def flags_of(args, text):
    n = " ".join(args[:-1])
    found = set(re.findall(r"(?m)^ {1,8}(?:-\w, )?(--[a-z][a-z0-9-]+)", text))
    for line in text.split("\n"):
        m = re.search(r"loki " + re.escape(n) + r"(?![\w-])(.*)", line)
        if m:
            found.update(re.findall(r"--[a-z][a-z0-9-]+", m.group(1).split("#")[0]))
    return sorted(found - {"--help"})
reg = os.environ["ES_REG"].split("\n")
own = [tuple(l.split("|")) for l in reg if "|" in l and not l.endswith("|?")]
with ThreadPoolExecutor(8) as ex:
    helps = list(ex.map(run, enumerate([l, "--help"] for l in reg if l and "|" not in l)))
    jobs = list(paths) + [l[:-2].split() + ["nothing-here-42"] for l in reg if l.endswith("|?")]
    jobs += [n.split() + [f] for n, f in own]
    for args, rc, text in helps:
        jobs += [args[:-1] + [f] for f in flags_of(args, text)]
    # The local walkthrough builds three services and takes half a minute; docs/exit-codes.md records that it stops partway.
    jobs = [list(x) for x in dict.fromkeys(tuple(j) for j in jobs) if x != ("tour", "--delivery")]
    res = list(ex.map(run, enumerate(jobs, 1000)))
bad = []
for args, rc, text in res:
    said = re.sub(r"loki: not repointing skill links[^\n]*", "", text).strip()
    why = None
    if rc not in (0, 1, 2, 3, 4, 5, 6, 64, 66):
        why = "exit %s" % rc
    elif shell.search(text):
        why = shell.search(text).group(0).strip()[:60]
    elif not said and args[0] not in quiet:
        why = "nothing said, exit %s" % rc
    for n, f in own:
        if args == n.split() + [f] and (n, f) not in beside and re.search(r"(?i)unknown (?!or incomplete)[^\n]*" + f + r"(?![\w-])|unexpected argument \x27" + f + "\x27", text):
            why = "its own flag is refused"
    path = [a for a in args if a != "nothing-here-42" and not a.startswith("-")]
    if args == path and len(path) > 1 and re.search(r"(?i)unknown ([a-z]+ )?(sub)?command:? \x27?(%s)\b" % re.escape(path[-1]), text):
        why = "help lists a command that is refused"
    if why:
        bad.append("[loki %s: %s]" % (" ".join(args), why))
print("ran=%d" % len(res))
print(" ".join(bad[:12]))
' "$ROOT" "$ES" 2>&1)"
es_ran="$(printf '%s\n' "$es_bad" | sed -n 's/^ran=//p')"; es_bad="$(printf '%s\n' "$es_bad" | grep -v '^ran=' | tr '\n' ' ' | sed 's/^ *//;s/ *$//')"
[ "${es_ran:-0}" -gt 600 ] && [ -z "$es_bad" ] && ok "every registry command starts: $es_ran runs, no crash, silence, hang or refused flag of its own" || bad "commands that broke on the way in (ran ${es_ran:-0}): ${es_bad:0:900}"
# npm puts the bundled bun beside the package in a project folder and under npx; every resolver finds it there with no bun on PATH.
HB="$T/hoisted/node_modules"; mkdir -p "$HB/loki-mode/loki-ts/dist" "$HB/@oven/bun-x/bin" "$T/hoisted/home"
cp -R "$ROOT/bin" "$ROOT/autonomy" "$ROOT/providers" "$ROOT/VERSION" "$ROOT/SKILL.md" "$HB/loki-mode/"; : > "$HB/loki-mode/loki-ts/dist/loki.js"
printf '#!/bin/sh\n[ "$1" = --version ] && { echo 1.4.0; exit 0; }\nshift 3; echo "BUN $*"\n' > "$HB/@oven/bun-x/bin/bun"; chmod +x "$HB/@oven/bun-x/bin/bun"
hb() { (cd "$T/hoisted" && env -i PATH=/usr/bin:/bin HOME="$T/hoisted/home" DO_NOT_TRACK=1 LOKI_NO_COMPLETIONS=1 "$@" 2>&1); }
if PATH=/usr/bin:/bin command -v bun >/dev/null 2>&1; then echo "  skip: bun is in /usr/bin here, so the bundled one cannot be the only one"; else
    hb_got="$(hb bash "$HB/loki-mode/bin/loki" status | grep '^BUN')|$(hb bash "$HB/loki-mode/autonomy/lib/bun-entry.sh" version)|$(hb bash "$HB/loki-mode/autonomy/loki" receipt list | grep '^BUN')"
    [ "$hb_got" = "BUN status|BUN version|BUN proof list" ] && ok "a bundled bun hoisted beside the package is found by bin/loki and by the bash CLI" || bad "hoisted bundled bun: $hb_got"
fi

# The bundled bun comes before one on PATH: an older one there closes a descriptor twice on Linux (oven-sh/bun#47561). One that does not start is passed over.
mkdir -p "$T/old-bun"; printf '#!/bin/sh\n[ "$1" = --version ] && { echo 1.3.13; exit 0; }\nshift 3; echo "OLD $*"\n' > "$T/old-bun/bun"; chmod +x "$T/old-bun/bun"
ob() { (cd "$T/hoisted" && env -i PATH="$T/old-bun:/usr/bin:/bin" HOME="$T/hoisted/home" DO_NOT_TRACK=1 LOKI_NO_COMPLETIONS=1 "$@" 2>&1); }
ob_all() { printf '%s|' "$(ob bash "$HB/loki-mode/bin/loki" status | grep -E '^(BUN|OLD)')" "$(ob bash "$HB/loki-mode/autonomy/lib/bun-entry.sh" version)" "$(ob bash "$HB/loki-mode/autonomy/loki" receipt list | grep -E '^(BUN|OLD)')"; }
ob_got="$(ob_all)"; cp "$HB/@oven/bun-x/bin/bun" "$T/old-bun/kept"; printf '#!/bin/sh\nexit 1\n' > "$HB/@oven/bun-x/bin/bun"; ob_got="$ob_got $(ob_all)"; cp "$T/old-bun/kept" "$HB/@oven/bun-x/bin/bun"
[ "$ob_got" = "BUN status|BUN version|BUN proof list| OLD status|OLD version|OLD proof list|" ] && ok "the bundled bun is used before one on PATH, and the one on PATH when the bundled one does not start" || bad "which bun runs: $ob_got"
bv="$(sed -nE 's/.*"@oven\/bun-[^"]*": "([^"]+)".*/\1/p' "$ROOT/package.json" | sort -u | words)"
bv_all="$(printf '%s\n' "$(sed -nE 's/^BUN_VERSION=([0-9.]+).*/\1/p' "$ROOT/tests/min/fixtures/setup-ubuntu.sh")" "$(sed -nE 's/^export const BUN_VERSION = "([^"]+)".*/\1/p' "$ROOT/loki-ts/src/commands/verify_pr.ts")" "$(sed -nE 's/^ARG BUN_VERSION=(.*)/\1/p' "$ROOT/deploy/hub/Dockerfile")" "$(sed -nE 's/.*bun-version: *([0-9.]+).*/\1/p' "$ROOT"/.github/workflows/*.yml)" | sort -u | words)"
[ -n "$bv" ] && [ "$bv" = "$bv_all" ] && ok "the tests, the workflows and the Hub image run the bun that is installed with Loki ($bv)" || bad "bun versions differ: installed '$bv', used '$bv_all'"

# ---- Removed commands (registry class REMOVED) exit 2 with their migration line ----
rm_reg="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; for (const c of REGISTRY) if (c.cls === "REMOVED") for (const n of [c.name, ...(c.aliases ?? []).filter((a) => !a.startsWith("-"))]) console.log(n + "|" + c.migrate)')"
rm_tab="$(sed -n '/^_loki_removed_suffix() {/,/^}/p' "$ROOT/bin/loki" | sed -n "s/^        \([a-z0-9-]*\)) printf '%s' '.*/\1/p" | words)"
rm_names="$(printf '%s\n' "$rm_reg" | cut -d'|' -f1 | words)"
[ -n "$rm_names" ] && [ "$rm_tab" = "$rm_names" ] && ok "bin/loki removed-command table equals the registry REMOVED names and aliases" || bad "removed table '$rm_tab' differs from registry '$rm_names'"
# Answered by Bun without loading bash (bin/loki). Planted defect (not yet seen red): set keys back to "bash" in registry.ts.
for n in keys journeys deliver; do
    [ "$(rb "import { REGISTRY } from './src/cli/registry.ts'; console.log(REGISTRY.find((c) => c.name === '$n')?.where)")" = bun ] && ok "registry: $n is marked bun" || bad "registry: $n is not marked bun"
done
mkdir -p "$T/rm-empty"
rm_bad=""
while IFS='|' read -r rn rmig; do
    [ -n "$rn" ] || continue
    rout="$(cd "$T/rm-empty" && env PATH=/usr/bin:/bin LOKI_PROVIDER=bogus bash "$ROOT/bin/loki" "$rn" 2>"$T/rm-err" </dev/null)"; rrc=$?
    want_msg="loki: 'loki $rn' was removed. $rmig."
    [ "$rrc" -eq 2 ] && [ -z "$rout" ] && [ "$(cat "$T/rm-err")" = "$want_msg" ] || rm_bad="$rm_bad $rn"
done <<EOF_RM
$rm_reg
EOF_RM
[ -z "$rm_bad" ] && ok "each removed command exits 2 with one stderr line naming its replacement, with no bun and a bogus provider" || bad "removed commands with a wrong exit, stdout or message:$rm_bad"
# Old names that only forwarded or refused: exit 2 with their line, --help and arguments included, and nothing is written in the folder or HOME.
# Planted defect (not yet seen red): drop the `serve` row of _loki_removed_suffix.
old_bad=""; mkdir -p "$T/old-dir" "$T/old-home"
old_case() { # <want stderr line> <args...>
    local want_line="$1" out rc; shift
    out="$(cd "$T/old-dir" && env HOME="$T/old-home" LOKI_PROVIDER=bogus bash "$ROOT/bin/loki" "$@" 2>"$T/old-err" </dev/null)"; rc=$?
    [ "$rc" -eq 2 ] && [ -z "$out" ] && [ "$(cat "$T/old-err")" = "$want_line" ] || old_bad="$old_bad [$* rc $rc]"
}
for a in "owner/repo#12 --no-pr" "--help"; do old_case "loki: 'loki run' was removed. Use: loki start with the same arguments." run $a; done
for a in "goal" "--help"; do old_case "loki: 'loki factory' was removed. Use: loki start -v." factory $a; done
for a in "--port 8080" "--help"; do old_case "loki: 'loki serve' was removed. Use: loki control serve." serve $a; done
for a in "start" "--help"; do old_case "loki: 'loki api' was removed. Use: loki control serve, loki control stop or loki control status." api $a; done
for a in "" "--help"; do old_case "loki: 'loki share' was removed. Use: loki receipt share <run id>." share $a; done
for a in "" "--help"; do
    old_case "loki report share was removed in this version. Use: loki receipt share <run id>." report share $a
    old_case "loki report metrics was removed in this version. Use: loki metrics." report metrics $a
done
[ -z "$(ls -A "$T/old-dir" "$T/old-home" | grep -vE ':$|^$')" ] || old_bad="$old_bad [files written]"
[ -z "$old_bad" ] && ok "run, factory, serve, api, share, report share and report metrics exit 2 with their line and write nothing" || bad "old names:$old_bad"
for a in "control serve" "start"; do
    # shellcheck disable=SC2086
    run bin/loki $a --help >/dev/null; rc=$?
    [ "$rc" -eq 0 ] && ok "loki $a --help exits 0" || bad "loki $a --help exited $rc"
done
# A shorter start (bin/loki; written, not run): a stub bun logs its arguments. Planted defects (not yet seen red): drop the version block of bin/loki;
# drop the journeys|deliver case; move the version block above the removed-provider check; make _loki_reports_on return 0.
mkdir -p "$T/launch-bin" "$T/launch-home" "$T/launch-dir"
printf '#!/bin/sh\necho "$*" >> "%s"\n' "$T/launch-log" > "$T/launch-bin/bun"
printf '#!/bin/sh\necho "$*" >> "%s"\n' "$T/launch-curl" > "$T/launch-bin/curl"
chmod +x "$T/launch-bin/bun" "$T/launch-bin/curl"
launch() { # launch [NAME=VALUE...] -- <loki arguments>
    local e=()
    while [ "$1" != "--" ]; do e+=("$1"); shift; done
    shift
    (cd "$T/launch-dir" && env -u LOKI_TELEMETRY -u DO_NOT_TRACK -u LOKI_PROVIDER LOKI_TELEMETRY_DISABLED=true HOME="$T/launch-home" LOKI_NO_COMPLETIONS=1 PATH="$T/launch-bin:$PATH" ${e[@]+"${e[@]}"} bash "$ROOT/bin/loki" "$@" </dev/null 2>"$T/launch-err")
}
: > "$T/launch-log"; : > "$T/launch-curl"
launch_bad=""
for a in --version -v version; do
    l_out="$(launch CI=1 -- "$a")"; l_rc=$?
    [ "$l_rc" = 0 ] && [ "$l_out" = "Loki Mode v$VERSION_NOW" ] || launch_bad="$launch_bad [$a rc $l_rc: $l_out]"
done
[ -z "$launch_bad" ] && [ ! -s "$T/launch-log" ] && ok "a piped loki --version, -v and version print the VERSION line and start no bun" || bad "loki --version without bun:$launch_bad log: $(cat "$T/launch-log")"
launch LOKI_PROVIDER=cline -- --version >/dev/null; l_rc=$?
[ "$l_rc" = 2 ] && [ -s "$T/launch-err" ] && [ ! -s "$T/launch-log" ] && ok "loki --version with a removed provider still exits 2 with its line" || bad "loki --version with a removed provider: rc $l_rc"
launch -- version --json >/dev/null
grep -q ' version --json$' "$T/launch-log" && ok "loki version --json goes to bun" || bad "loki version --json did not reach bun"
launch_bad=""
while IFS='|' read -r l_in l_want; do
    : > "$T/launch-log"
    # shellcheck disable=SC2086
    launch -- $l_in >/dev/null
    grep -q -- " $l_want\$" "$T/launch-log" || launch_bad="$launch_bad [$l_in: $(cat "$T/launch-log")]"
done <<'EOF'
journeys x|internal journeys x
deliver x|internal deliver x
merge policy x|internal merge-policy x
keys export|engine10 keys export
EOF
[ -z "$launch_bad" ] && ok "journeys, deliver, merge policy and keys reach bun with the arguments bash handed over" || bad "straight roads to bun:$launch_bad"
# With no usable Bun entry the bash CLI says why (written, not run). Planted defect (not yet seen red): drop "|| true" after the hand over in main() of autonomy/loki.
launch_bad=""
for a in "journeys list" "deliver status" "merge policy" "stop e10-20260101T000000Z-0000"; do
    # shellcheck disable=SC2086
    l_err="$(cd "$T/launch-dir" && env -u LOKI_PROVIDER HOME="$T/launch-home" LOKI_TELEMETRY_DISABLED=1 LOKI_TS_ENTRY="$T/no-such-entry" bash "$ROOT/autonomy/loki" $a 2>&1 >/dev/null </dev/null)"; l_rc=$?
    case "$l_rc:$l_err" in 1:*"needs the Bun engine: "?*|1:*"needs the Bun engine to stop a Loki 10 run: "?*) ;; *) launch_bad="$launch_bad [$a rc $l_rc: $l_err]" ;; esac
done
[ -z "$launch_bad" ] && ok "journeys, deliver, merge policy and stop <run> with no Bun engine exit 1 and say why" || bad "no Bun engine, no reason printed:$launch_bad"
[ ! -s "$T/launch-curl" ] && ok "with reports explicitly disabled, no launcher command calls curl" || bad "the launcher called curl with reports off: $(head -1 "$T/launch-curl")"
# loki review --ultra was removed: anywhere among the review arguments it exits 2 with one stderr line naming claude ultrareview, and calls nothing
mkdir -p "$T/ultra-bin" "$T/ultra-empty"; printf '#!/bin/sh\necho called >> "%s"\n' "$T/ultra-called" > "$T/ultra-bin/claude"; chmod +x "$T/ultra-bin/claude"
ultra_bad=""
for args in "--ultra" "--ultra --yes 42" "--staged --ultra"; do
    # shellcheck disable=SC2086
    uout="$(cd "$T/ultra-empty" && PATH="$T/ultra-bin:$PATH" bash "$ROOT/bin/loki" review $args 2>"$T/ultra-err" </dev/null)"; urc=$?
    [ "$urc" -eq 2 ] && [ -z "$uout" ] && [ "$(cat "$T/ultra-err")" = "loki review --ultra is gone; for Claude's cloud review, run claude ultrareview yourself" ] || ultra_bad="$ultra_bad [$args rc $urc]"
done
run bin/loki review --help | grep -q -- '--ultra' && ultra_bad="$ultra_bad [help names --ultra]"
[ -z "$ultra_bad" ] && [ ! -e "$T/ultra-called" ] && ok "loki review --ultra is gone: exit 2, one line pointing to claude ultrareview, no claude call, and the help no longer names it" || bad "loki review --ultra:$ultra_bad"
# VC13 dispatch is independent of receipt presence. Test pristine and occupied
# repositories, a same-named file, both JSON argument orders and a literal path.
python3 -I - "$ROOT" "$T" <<'PY' >"$T/verify-routes.log" 2>&1
from pathlib import Path
import json, os, subprocess, sys
root, temp = map(Path, sys.argv[1:])
repo = temp / "verify-routes"
repo.mkdir()
env = dict(os.environ, HOME=str(temp/"verify-home"), LOKI_RUNTIME_GATE="0", LOKI_E10_INVOKER="cli",
           LOKI_CLAUDE_CLI=str(root/"tests/min/fixtures/e2e/bin/claude"), E2E_STUB_LOG=str(temp/"verify-session.log"))
Path(env["HOME"]).mkdir()
for key in ("GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","LOKI_DIR","LOKI_DURABLE_STATE","LOKI_RECEIPT_SIGNING_KEY_FILE"):
    env.pop(key, None)
def git(*args):
    subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True)
git("init","-q","-b","main")
(repo/".gitignore").write_text(".loki/\n")
git("add","--",".gitignore")
git("-c","user.name=t","-c","user.email=t@example.invalid","-c","commit.gpgsign=false","commit","-qm","fixture")
git("branch","e10-branch")
def check(code, *args, direct=False, durable=False):
    cli = ["bun","--no-env-file","--config=/dev/null",str(root/"loki-ts/dist/loki.js")] if direct else ["bash",str(root/"bin/loki")]
    p = subprocess.run([*cli,*args], cwd=repo, env=dict(env,LOKI_DURABLE_STATE="1" if durable else "0"),
                       capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=30)
    assert p.returncode == code, (args, code, p.returncode, p.stdout[:120], p.stderr[:120])
    return p.stdout
for flag in ("--export-dsse","--allow-unsigned","--require-exogenous"):
    assert not check(66, "verify", flag)
for direct in (False,True):
    for args in (("e10-absent","--json"),("--json","e10-absent")):
        result = json.loads(check(2,"verify",*args,direct=direct))
        assert (result["run_id"],result["verdict"],result["exit_code"]) == ("e10-absent","UNCHECKED",2)
assert not (repo/".loki/verify/evidence.json").exists()
assert "receipt: not checked" in check(3,"verify")
assert json.loads(check(3,"verify","--base","e10-branch","--json","--no-llm"))["subject"]["base_branch"]=="e10-branch"
assert json.loads(check(3,"verify","--base","main","--out","receipt.json","--json","--no-llm"))["exit_code"]==3
assert "UNCHECKED" in check(2,"verify","receipt.json")
receipt = repo/".loki/runs/e10-bad/receipt.json"
receipt.parent.mkdir(parents=True)
receipt.write_text(json.dumps({"schema":"loki.v10.receipt/1","run_id":"e10-bad"}))
(repo/"--sample.json").write_bytes(receipt.read_bytes())
(repo/"e10-absent").write_bytes(receipt.read_bytes())
(repo/".loki/runs/z-non-run").mkdir()
for direct in (False,True):
    assert "TAMPERED" in check(1,"verify",direct=direct)
    assert "TAMPERED" in check(1,"verify","--allow-unsigned",direct=direct)
    assert "TAMPERED" in check(1,"verify","--","--sample.json",direct=direct)
assert "UNCHECKED" in check(2,"verify","e10-absent",durable=True)
assert "TAMPERED" in check(1,"verify","./e10-absent")
assert json.loads(check(3,"verify","--json","--no-llm",durable=True))["exit_code"]==3
assert json.loads(check(2,"verify","--json","e10-absent",durable=True))["verdict"]=="UNCHECKED"
check(66,"receipt","verify","e10-absent")
check(2,"verify-pr","--invalid")
check(64,"verify","--bogus")
check(2,"verify","--fast","--path","e10-missing")
(repo/"--root").mkdir()
assert json.loads(check(3,"verify","--fast","--json","--","--root"))["verdict"]=="INCONCLUSIVE"
help_text = check(0,"verify","--help")
assert all(t in help_text for t in ("--json","--base","--export-dsse","--allow-unsigned","--require-prior-test","--fast","verify-pr"))
assert "--pubkey" in check(0,"verify","e10-bad","--help")
assert "sarif" in check(0,"verify","--sarif","--help").lower()
for direct in (True,False):
    assert "verify-pr" in check(0,"verify","https://github.com/example/test/pull/1","--help",direct=direct)
# Test the CLI outcome, not just the signature. Programs keep the proof in
# each part of the signed statement, and older statements may have none.
env["LOKI_RECEIPT_SIGNING_KEY_FILE"] = str(temp/"program-key.pem")
env.pop("LOKI_RECEIPT_SIGNING_KEY", None)
subprocess.run(["bun", "--no-env-file", "--config=/dev/null", "-e", """
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const { sealProgramComposite } = await import(process.argv[1] + "/loki-ts/src/util/composite_seal.ts");
const hash = (s) => createHash("sha256").update(s).digest("hex");
const proof = { candidates: [{ id:"test.ts", reading:"old-test", author:"old", before:"assertion", standin:"not needed", after:"pass", statement:null, rests_on:null, kept_lines_ran:null }] };
const step = (name) => {
  const head = hash(name).slice(0,40), receipt = name+".json", data = JSON.stringify({ verdict:"VERIFIED", head_sha:head, proof });
  writeFileSync(receipt,data);
  return { name, title:name, branch:"main", head, label:"VERIFIED", owners:[], proofs:[{ part:name, verdict:"VERIFIED", proof, receipt, receipt_sha256:hash(data) }] };
};
const steps = [step("client"),step("service")];
const write = (file) => writeFileSync(file, JSON.stringify(sealProgramComposite({ run_id:"prog-test", goal_sha256:hash("goal"), steps, rollback_order:["service","client"], calls:[], interface_tests:[] })));
write("composite.json");
steps[1].label = "NOT_PROVEN"; write("held.json");
steps[1].label = "VERIFIED"; delete steps[1].proofs[0].proof; write("no-proof.json");
""", str(root)], cwd=repo, env=env, check=True, capture_output=True, timeout=20)
assert "verdict: VERIFIED" in check(0,"verify","composite.json")
assert json.loads(check(0,"verify","--json","composite.json",direct=True))["verdict"]=="VERIFIED"
check(4,"verify","held.json")
check(4,"verify","no-proof.json")
(repo/"service.json").write_bytes((repo/"client.json").read_bytes())
check(1,"verify","composite.json")
(repo/"service.json").unlink()
check(2,"verify","composite.json")
assert not Path(env["E2E_STUB_LOG"]).exists(), "routing-only probes must not ask the model"
print("routing cases passed")
PY
grep -qx 'routing cases passed' "$T/verify-routes.log" && ok "VC13 explicit run IDs, signed program outcomes, receipt flags, diff and scan operands, missing targets, durable exits and help" || bad "VC13 verify routes: $(tail -6 "$T/verify-routes.log" | cut -c1-220)"
vc_ladders="$(rb '
import {exitCodeOf} from "./src/engine10/output.ts";
import {exitCodeFor} from "./src/commands/verify_pr.ts";
const names = ["VERIFIED","ALREADY_SATISFIED","FAILED","NOT_PROVEN","BUDGET_STOP","BLOCKED","STALLED","CANCELLED"];
for (const env of [{},{LOKI_DURABLE_STATE:"1"}]) console.log(names.map(n=>exitCodeOf(n,env)).join(" "));
console.log([{verdict:"VERIFIED"},{verdict:"TESTED"},{blocked:true},{noProof:true},{}].map(exitCodeFor).join(" "));')"
[ "$vc_ladders" = $'0 0 1 6 3 4 5 130\n0 0 20 20 20 20 20 130\n0 5 2 3 4' ] \
    && ok "VC15 default, durable and pull request exits remain distinct" || bad "VC15 observed exits: $vc_ladders"
vc_tables=""
for block in run-exits pr-exits verify-exits; do
    sed -n "/^<!-- generated:$block -->$/,/^<!-- \\/generated:$block -->$/p" docs/exit-codes.md | sed '1d;$d' >"$T/$block.doc"
    if ! bun loki-ts/scripts/gen-command-lists.ts "$block" >"$T/$block.map" || ! cmp -s "$T/$block.map" "$T/$block.doc"; then
        vc_tables="$vc_tables $block"
    fi
done
[ -z "$vc_tables" ] && ok "VC14 documented engine, PR, diff, receipt and fast exits match the program" || bad "VC14 stale exit table:$vc_tables"
# Every on/off flag the registry lists for loki verify is one the verifier accepts (the registry once listed --pr, which the verifier refuses as unknown)
mkdir -p "$T/vfy" && git -C "$T/vfy" init -q -b main && printf 'a\n' > "$T/vfy/a.txt" && git -C "$T/vfy" add a.txt && git -C "$T/vfy" -c user.name=t -c user.email=t@example.invalid commit -qm base
vf_bad=""
for f in $(rb 'import { findCommand } from "./src/cli/registry.ts"; console.log(findCommand("verify").flags.filter((f) => f.type === "bool").map((f) => f.name).join(" "))'); do
    (cd "$T/vfy" && bash "$ROOT/bin/loki" verify "$f" main >/dev/null 2>"$T/vfy.err" </dev/null)
    grep -qi 'unknown option' "$T/vfy.err" && vf_bad="$vf_bad $f"
done
[ -z "$vf_bad" ] && ok "every on/off flag the registry lists for loki verify is accepted by the verifier" || bad "registered loki verify flags the verifier refuses:$vf_bad"
# #946: loki verify on a change runs in TypeScript (loki-ts/src/verify) with the exit codes, files and fields the shell verifier had. Planted defects (not yet
# seen red; the suite has not been run since they were written): verdictOf returning VERIFIED for an inconclusive gate (VC5); stopApp without the
# environment mark (VC7); secretGate reading null as "none found" (VC3); change.ts passing top "." (VC9); gates.ts at() without the folder in front (VC10); npmCounts
# reading a missing count as 0 (VC11); bootGate asking a port that was already in use (VC12).
VC="$T/vchange"; mkdir -p "$VC/src" "$VC/test" "$T/vc-bin"
vcv() { (cd "$VC" && LOKI_RUNTIME_GATE="${VC_BOOT:-0}" bash "$ROOT/bin/loki" verify "$@" </dev/null 2>"$T/vc.err"); }
vcf() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2], {"d": d, "g": {r["gate"]: r for r in d["deterministic_gates"]}}))' "$VC/.loki/verify/evidence.json" "$1" 2>&1; }
vcc() { git -C "$VC" add -- . && git -C "$VC" -c user.name=t -c user.email=t@example.invalid commit -qm "$1"; }
git -C "$VC" init -q -b main && printf '.loki/\n' > "$VC/.gitignore"
printf '{"scripts":{"test":"node --test"}}\n' > "$VC/package.json"
printf 'const { test } = require("node:test");\nconst assert = require("node:assert");\ntest("adds", () => { assert.equal(1 + 1, 2); });\n' > "$VC/test/a.test.js"
vcc base; git -C "$VC" checkout -qb feat
vcv main >/dev/null; [ $? = 3 ] && ok "VC1 an empty change exits 3, never VERIFIED" || bad "VC1 an empty change: $(tail -2 "$T/vc.err")"
printf 'module.exports = 1;\n' > "$VC/src/one.js"; vcc one
vcv main --no-llm > "$T/vc.none"; vc_rc=$?
[ "$vc_rc" = 1 ] && [ "$(vcf 'd["verdict"], g["tests"]["status"], d["proof"]["stands"]')" = "('CONCERNS', 'pass', False)" ] && grep -q 'no check was run both without the change and with it\|no check shows the change' "$T/vc.none" \
    && ok "VC1b a change whose tests pass and that no test fails without reads CONCERNS (1) and says why" || bad "VC1b rc $vc_rc: $(tail -4 "$T/vc.none")"
vc_test() { printf 'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../src/add.js");\ntest("adds two and three", () => { assert.equal(add(2, 3), 5); });\n' > "$VC/test/add.test.js"; }
git -C "$VC" checkout -q main; mkdir -p "$VC/src"; printf 'exports.add = (a, b) => a - b;\n' > "$VC/src/add.js"; vcc "base add"; git -C "$VC" checkout -q -B feat main
printf 'exports.add = (a, b) => a + b;\n' > "$VC/src/add.js"; vc_test; vcc fix
vcv main --no-llm > "$T/vc.own"; vc_rc=$?
[ "$vc_rc" = 1 ] && [ "$(vcf 'd["verdict"], g["tests"]["status"], d["proof"]["stands"]')" = "('CONCERNS', 'pass', False)" ] && grep -q 'the session that wrote the change wrote it' "$T/vc.own" \
    && ok "VC2c a change shown only by the test it brings itself reads CONCERNS (1) and says why" || bad "VC2c rc $vc_rc: $(tail -4 "$T/vc.own")"
git -C "$VC" checkout -q -b was main; vc_test; vcc "a failing test"; git -C "$VC" checkout -q -B feat was; printf 'exports.add = (a, b) => a + b;\n' > "$VC/src/add.js"; vcc fix
vc_out="$(vcv was --no-llm)"; vc_rc=$?
[ "$vc_rc" = 0 ] && grep -q '^VERDICT: VERIFIED (scoped: ' <<< "$vc_out" && [ "$(vcf 'd["verdict"], d["exit_code"], g["tests"]["status"], g["tests"]["runner"], d["llm_review"]["status"], d["verification"]["execution"]["status"]')" = "('VERIFIED', 0, 'pass', 'node-test', 'skipped', 'fresh')" ] && [ -f "$VC/.loki/verify/report.md" ] \
    && ok "VC2 a sound change that makes a test pass that was there before it is VERIFIED (0), its label names what did not run, and both documents are written" || bad "VC2 rc $vc_rc: $(tail -4 <<< "$vc_out")"
(cd "$VC/src" && LOKI_RUNTIME_GATE=0 bash "$ROOT/bin/loki" verify was --no-llm --out "$T/vc.subout" </dev/null >"$T/vc.sub" 2>&1)
grep -q "^Shown by: no test was run on the code before the change: run loki verify from the repository's top folder$" "$T/vc.sub" \
    && ok "VC2e run from a folder further down, the reason names the folder, not missing tests" || bad "VC2e: $(tail -6 "$T/vc.sub")"
vc_json="$(vcv was --no-llm --json --explain | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["verdict"])' 2>&1)"
[ "$vc_json" = VERIFIED ] && grep -q '^VERDICT: ' "$T/vc.err" && ok "VC2b --json prints the document alone on stdout, --explain and the verdict line on stderr" || bad "VC2b --json gave: $vc_json"
# A passing suite can still leave the meaningful comparison beyond the first eight files.
(
    VC="$T/related"; mkdir -p "$VC/src" "$VC/test"
    git -C "$VC" init -q -b main
    printf '.loki/\n' > "$VC/.gitignore"
    printf '{"scripts":{"test":"node --test"}}\n' > "$VC/package.json"
    printf 'exports.add = (a, b) => a - b;\n' > "$VC/src/add.js"
    vc_test
    for i in 1 2 3 4 5 6 7 8; do sed 's/add(2, 3), 5/add(2, 0), 2/' "$VC/test/add.test.js" > "$VC/test/a$i.test.js"; done
    vcc "nine existing tests"
    git -C "$VC" checkout -qb fix
    printf 'exports.add = (a, b) => a + b;\n' > "$VC/src/add.js"; vcc "repair"
    vcv main --no-llm --explain > "$T/vc.late" &&
        [ "$(vcf 'd["verdict"], d["proof_search"]["considered"], d["proof_search"]["existing"]')" = "('VERIFIED', 9, 9)" ] &&
        grep -q 'VERIFIED also requires independent proof' "$T/vc.late" &&
        grep -q 'Proof search considered 9 of 9' "$VC/.loki/verify/report.md" || exit 1
    printf '// also touched\n' >> "$VC/test/add.test.js"; vcc "changed the decisive test"
    vcv main --no-llm > "$T/vc.late.own"; rc=$?
    [ "$rc" = 1 ] && [ "$(vcf 'd["verdict"], d["proof_search"]["existing"], d["proof_search"]["changed"]')" = "('CONCERNS', 8, 1)" ]
) && ok "VC2d the ninth unchanged test can prove a fix, and changing it removes that proof" || bad "VC2d ninth test or authorship: $(tail -3 "$T/vc.err")"
# A base that moved on: the label is about HEAD merged with it, never HEAD alone.
(
    VC="$T/behind"; mkdir -p "$VC/src" "$VC/test"
    git -C "$VC" init -q -b main
    printf '.loki/\n' > "$VC/.gitignore"
    printf '{"scripts":{"test":"node --test"}}\n' > "$VC/package.json"
    printf 'exports.add = (a, b) => a - b;\n' > "$VC/src/add.js"
    vc_test; vcc "a failing test"
    git -C "$VC" checkout -qb fix
    printf 'exports.add = (a, b) => a + b;\n' > "$VC/src/add.js"; vcc repair
    git -C "$VC" checkout -q main
    printf 'notes\n' > "$VC/notes.txt"; vcc "base moved, merge is sound"
    git -C "$VC" checkout -q fix
    vcv main --no-llm > "$T/vc.merge.ok" && [ "$(vcf 'd["verdict"], g["merge_result"]["status"]')" = "('VERIFIED', 'pass')" ] && vcv --check-fresh >/dev/null || exit 1
    git -C "$VC" checkout -q main
    printf 'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../src/add.js");\ntest("keeps the old order", () => { assert.equal(add(0, 2), -2); });\n' > "$VC/test/z.test.js"; vcc "base now relies on the old answer"
    git -C "$VC" checkout -q fix
    vcv --check-fresh >/dev/null; a=$?
    vcv main --no-llm > "$T/vc.merge.red"; b=$?
    [ "$a $b" = "2 2" ] && [ "$(vcf 'd["verdict"], g["tests"]["status"], g["merge_result"]["status"]')" = "('BLOCKED', 'pass', 'fail')" ]
) && ok "VC2f a branch behind its base is checked on the merge with it: sound reads VERIFIED, a merge that breaks a test never does" || bad "VC2f behind base: $(tail -5 "$T/vc.err") $(tail -5 "$T/vc.merge.red" 2>/dev/null)"
vcv --check-fresh > "$T/vc.fresh"; vc_a=$?; printf 'x\n' > "$VC/src/new.txt"; vcv --check-fresh >> "$T/vc.fresh"; vc_b=$?; rm "$VC/src/new.txt"; vcv --check-fresh --out "$T/none" >> "$T/vc.fresh"; vc_c=$?
grep -q '^VERDICT: FRESH .*the record reads VERIFIED$' "$T/vc.fresh" && ok "VC4a a fresh record says what it recorded" || bad "VC4a: $(tr '\n' '|' < "$T/vc.fresh")"
vcv main --block-on critcal >/dev/null; [ $? = 64 ] && ok "VC4d a misspelled --block-on severity is refused, so it can never block nothing" || bad "VC4d --block-on critcal: $(tail -2 "$T/vc.err")"
[ "$vc_a $vc_b $vc_c" = "0 2 3" ] && ok "VC4 --check-fresh: 0 while HEAD and the tree are the graded ones, 2 after an edit, 3 with no evidence" || bad "VC4 --check-fresh gave $vc_a $vc_b $vc_c: $(tr '\n' '|' < "$T/vc.fresh")"
# A clean HEAD alone cannot make evidence fresh again after checking a different tree or target.
(
    git -C "$VC" checkout -q was || exit 1
    printf 'a new total\n' > "$VC/amount.txt"; vcc "base changed"
    git -C "$VC" checkout -q feat || exit 1
    vcv --check-fresh > "$T/vc.newbase"; a=$?
    printf '// local edit\n' >> "$VC/src/add.js"
    vcv was --no-llm > "$T/vc.local"; b=$?
    git -C "$VC" show HEAD:src/add.js > "$VC/src/add.js" || exit 1
    vcv --check-fresh > "$T/vc.local.fresh"; c=$?
    [ "$a $b $c" = "2 1 2" ] && [ "$(vcf 'd["verdict"], d["verification"]["execution"]["status"], g["checkout"]["status"]')" = "('CONCERNS', 'stale', 'inconclusive')" ] || exit 1
    git -C "$VC" checkout -q -b changed-by-test || exit 1
    trap 'git -C "$VC" checkout -q feat' EXIT
    printf 'require("fs").writeFileSync("generated.txt", "new");\n' >> "$VC/test/a.test.js"; vcc "test writes an output"
    vcv was --no-llm > "$T/vc.output"; x=$?
    mv "$VC/generated.txt" "$T/vc.generated" || exit 1
    vcv --check-fresh > "$T/vc.output.fresh"; y=$?
    [ "$x $y" = "1 2" ] && [ "$(vcf 'd["subject"]["worktree_clean_at_grade"], g["checkout"]["status"]')" = "(False, 'inconclusive')" ]
) && ok "VC4b target movement, local edits and generated output require a fresh check" || bad "VC4b an unstable checkout appeared current"
# A valid implementation cannot turn a broken or outdated requirements
# record into approval. Its source can be outside Git's tracked files.
(
    VC_ORIGINAL="$VC"; VC="$T/locked-goal"
    git clone -q --no-local "$VC_ORIGINAL" "$VC" || exit 1
    cd "$VC" || exit 1
    mkdir -p .loki || exit 1
    src=.loki/generated-prd.md
    lock=.loki/spec/spec.lock
    spec_cli() { bash "$ROOT/bin/loki" spec "$@" </dev/null 2>>"$T/vc.spec.err"; }
    printf 'Add both amounts without rounding.\n' >"$src"
    spec_cli lock >/dev/null || exit 1
    vcv origin/was --no-llm >/dev/null && vcv --check-fresh >/dev/null || exit 1
    [ "$(vcf 'g["spec_drift"]["status"]')" = pass ] || exit 1
    printf 'Only include the first amount.\n' >"$src"
    vcv --check-fresh >/dev/null; a=$?
    vcv origin/was --no-llm >/dev/null; b=$?
    [ "$a $b" = "2 2" ] && [ "$(vcf 'g["spec_drift"]["status"]')" = fail ] || exit 1
    printf 'Add both amounts without rounding.\n' >"$src"
    spec_cli status --json >"$T/vc.spec.before" || exit 1
    printf '{' >"$lock"
    vcv origin/was --no-llm >/dev/null; c=$?
    [ "$c" = 1 ] && [ "$(vcf 'g["spec_drift"]["status"]')" = inconclusive ] || exit 1
    printf '{"openapi":"3.0.0","paths":{"/total":{"get":{"operationId":"total"}}},"components":{"schemas":{"Amount":{"type":"integer"}}}}\n' >.loki/api.json
    spec_cli lock .loki/api.json >/dev/null && spec_cli status --json >"$T/vc.spec.current" || exit 1
    python3 -I -c 'from pathlib import Path; p=Path(".loki/api.json"); p.write_text(p.read_text().replace("integer","string"))'
    spec_cli status --json >"$T/vc.spec.drift"; d=$?
    [ "$d" = 1 ] && python3 -I -c 'import json,sys; x=json.load(open(sys.argv[1])); assert x["drift"] and x["source_changed"] and x["spec_path"]==".loki/api.json"' "$T/vc.spec.drift"
) && ok "VC4c check the complete locked goal and hold unreadable evidence despite a previous pass" || bad "VC4c lock, source or freshness"
vc_key="sk-$(printf 'A1b2C3d4')E5f6G7h8I9j0K1l2"
printf 'const apiKey = "%s";\n' "$vc_key" > "$VC/src/key.js"; printf 'def f(:\n' > "$VC/src/bad.py"
printf 'const orders = [{ id: 1, total: 5, customer: "a" }];\nexport const P = () => <ul>{orders.map((o) => <li key={o.id}>{o.total}</li>)}</ul>;\n' > "$VC/src/p.tsx"; vcc bad
vcv main --no-llm >"$T/vc.said"; vc_rc=$?
grep -q '^  blocks: Critical src/key.js: ' "$T/vc.said" && ok "VC3e a blocked run names what blocks it on the terminal" || bad "VC3e: $(tail -8 "$T/vc.said")"
[ "$vc_rc" = 2 ] && [ "$(vcf 'sorted((f["severity"], f["file"], f["blocking"]) for f in d["findings"])')" = "[('Critical', 'src/key.js', True), ('High', 'src/p.tsx', True), ('Medium', 'src/bad.py', False)]" ] && ! grep -rq "$vc_key" "$VC/.loki/verify" \
    && ok "VC3 a key, a made-up order list and a syntax error are found with their severity, BLOCKED (2), and the key is not in the evidence" || bad "VC3 rc $vc_rc: $(vcf 'd["findings"]')"
vcv main --no-llm --block-on none >/dev/null; [ $? = 1 ] && ok "VC3b the same findings under --block-on none are CONCERNS (1)" || bad "VC3b --block-on none"
git -C "$VC" checkout -q -B feat main; printf 'const { test } = require("node:test");\n' > "$VC/test/a.test.js"; vcc notests
vcv main --no-llm >/dev/null; vc_rc=$?
[ "$vc_rc" = 1 ] && [ "$(vcf 'g["tests"]["status"], d["verification"]["modified_tests"]["files"]')" = "('inconclusive', [{'path': 'test/a.test.js', 'change': 'modified'}])" ] \
    && ok "VC5 a suite that ran no test is inconclusive: CONCERNS (1), and the record names the test the change took apart" || bad "VC5 rc $vc_rc: $(vcf 'g["tests"]')"
# The same count read from both lists node prints (TAP up to node 22, its own list from node 23 on), so the answer does not hang on the node of this machine.
# Plant: read only the TAP lines again: VC5 is red on node 23 and later, VC5b everywhere.
vc_none="$(cd "$ROOT/loki-ts" && VC="$VC" bun -e 'const { ranNoTests } = await import("./src/verify/gates.ts"); const t = process.env.VC, f = "test/a.test.js";
const tap = (n) => `TAP version 13\nok 1 - ${n}\n  ---\n  type: "test"\n1..1\n# tests 1\n# pass 1\n`, list = (n) => `\u2714 ${n} (59.46ms)\n\u2139 tests 1\n\u2139 pass 1\n`;
console.log([tap(f), tap(`${t}/${f}`), list(f), `\u001b[32m${list(f)}`, tap("adds"), list("adds"), `\u25b6 g\n  \u2714 in (0.1ms)\n\u2714 g (0.2ms)\n\u2139 tests 1\n`, "a shape nobody knows"].map((o) => ranNoTests("node-test", o, t)).join(" "))' 2>&1)"
[ "$vc_none" = "true true true true false false false false" ] && ok "VC5b a file with no test in it is told from a test in both lists node prints" || bad "VC5b gave: $vc_none"
# A suite whose tests were all skipped ran none either; one test that ran is enough. Plant: ranNoTests without its COUNTED lines: every "true" before the bar turns false.
vc_skip="$(cd "$ROOT/loki-ts" && VC="$VC" bun -e 'const { ranNoTests } = await import("./src/verify/gates.ts"), t = process.env.VC;
const none = { "node-test": "TAP version 13\nok 1 - adds # SKIP\n# tests 1\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n", jest: "Tests:       2 skipped, 2 total\n", vitest: " Test Files  1 skipped (1)\n      Tests  2 skipped (2)\n", pytest: "===== 1 skipped in 0.00s =====\n", "cargo-test": "running 1 test\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured\n", "go-test": "ok  \tx/none\t0.091s [no tests to run]\n", unittest: "Ran 1 test in 0.000s\n\nOK (skipped=1)\n" };
const some = { "node-test": "# pass 0\n# fail 0\n# pass 3\n# fail 0\nok 1 - adds\n", jest: "Tests:       2 skipped, 1 passed, 3 total\n", vitest: "      Tests  1 passed | 2 skipped (3)\n", pytest: "===== 1 passed, 1 skipped in 0.00s =====\n", "cargo-test": "test result: ok. 10 passed; 0 failed; 1 ignored\ntest result: ok. 0 passed; 0 failed\n", "go-test": "ok  \tx/none\t0.091s [no tests to run]\nok  \tx/a\t0.1s\n", unittest: "Ran 2 tests in 0.000s\n\nOK (skipped=1)\n" };
console.log([none, some].map((o) => Object.entries(o).map(([r, x]) => ranNoTests(r, x, t)).join(" ")).join(" | "))' 2>&1)"
[ "$vc_skip" = "true true true true true true true | false false false false false false false" ] && ok "VC5c a suite whose tests were all skipped ran no test, in the words of each runner; one that ran a test did" || bad "VC5c gave: $vc_skip"
# A real failing setup must stop each runner before its binary starts. Never resolve a missing tool online.
vc_script="$(cd "$ROOT/loki-ts" && npm_config_offline=true bun -e '
const { Findings, testsGate, ranNoTests } = await import("./src/verify/gates.ts");
const { mkdirSync, writeFileSync, readFileSync } = require("node:fs"), tree = process.argv[1] + "/declared";
mkdirSync(tree); writeFileSync(tree + "/npx", "#!/bin/sh\nexit 92\n", { mode: 0o700 }); process.env.PATH = tree + ":" + process.env.PATH;
writeFileSync(tree + "/pre.cjs", "require(\"node:fs\").appendFileSync(\"calls\", process.argv[2]+\" \"); process.exitCode=7;");
for (const tool of ["vitest", "jest", "mocha"]) {
  writeFileSync(tree + "/package.json", JSON.stringify({ scripts: { test: "node pre.cjs " + tool + " && " + tool + " --config custom.js" } }));
  const f = new Findings(); await testsGate({ tree }, f);
  if (f.rows[0]?.runner !== tool || f.rows[0]?.status !== "fail" || !f.rows[0]?.summary.includes("rc=7")) throw Error(JSON.stringify(f.rows));
}
for (const summary of ["Tests  1 failed | 1 passed (2)", "runner started without a count"]) {
  writeFileSync(tree + "/summary.cjs", "console.log(" + JSON.stringify(summary) + ")");
  writeFileSync(tree + "/package.json", JSON.stringify({ scripts: { test: "node summary.cjs vitest" } }));
  const f = new Findings(); await testsGate({ tree }, f);
  if (f.rows[0]?.status !== "inconclusive") throw Error("a zero exit alone cannot certify a test run");
}
writeFileSync(tree + "/empty.cjs", "");
for (const test of ["node empty.cjs", "node --test --version", "npm run unit"]) {
  writeFileSync(tree + "/package.json", JSON.stringify({ scripts: { test, unit: "node empty.cjs" } }));
  const f = new Findings(); await testsGate({ tree }, f);
  if (f.rows[0]?.status === "pass") throw Error("no test evidence in " + test);
}
console.log(readFileSync(tree + "/calls", "utf8") + ranNoTests("vitest", "No test files found, exiting with code 0", tree));' "$T" 2>&1)"
[ "$vc_script" = "vitest jest mocha true" ] && ok "VC5d the configured test setup runs for all three JS tools and an empty Vitest run is inconclusive" || bad "VC5d project script: $vc_script"
# A Rust repository with no cargo on PATH is not run, and says how to get one. Plant: gates.ts cargo-test without installHint("cargo").
vc_rust="$(cd "$ROOT/loki-ts" && bun -e '
const { Findings, testsGate } = await import("./src/verify/gates.ts");
const { mkdirSync, writeFileSync } = require("node:fs"), tree = process.argv[1] + "/nocargo";
mkdirSync(tree); writeFileSync(tree + "/Cargo.toml", "[package]\nname = \"x\"\nversion = \"0.1.0\"\n"); process.env.PATH = tree;
const f = new Findings(); await testsGate({ tree }, f);
const r = f.rows[0];
console.log(r?.status, /rustup/.test(r?.summary), r?.summary.includes("rustup default stable"));' "$T" 2>&1)"
[ "$vc_rust" = "inconclusive true true" ] && ok "VC5e a Rust repository with no cargo on PATH is not run and names rustup and 'rustup default stable'" || bad "VC5e gave: $vc_rust"
# Two edits can make the old test green while the arithmetic is still wrong.
# An unchanged expectation through the same launcher can establish a real repair.
vc_oracle="$(
    set -e
    VC="$T/vcart"; mkdir -p "$VC/src" "$VC/test"; cd "$VC"
    git init -q -b main; git config user.name t; git config user.email t@example.invalid
    printf '.loki/\n' >.gitignore
    printf '{"scripts":{"test":"node --import ./support.js --test"}}\n' >package.json
    printf 'globalThis.units = 8;\n' >support.js
    printf 'globalThis.units = 35;\n' >other.js
    printf 'exports.limit = 40;\n' >src/value.js
    printf 'exports.total = (a, b) => a + b;\n' >src/price.js
    printf '%s\n' 'const {test} = require("node:test");' \
        'const assert = require("node:assert/strict");' \
        'const {limit: expected} = require("../src/value");' \
        'const {total} = require("../src/price");' \
        'test("cart total", () => { assert.equal(total(globalThis.units, 5), expected); });' >test/price.test.js
    git add -- .gitignore package.json support.js other.js src/value.js src/price.js test/price.test.js; git commit -qm base
    for which in setup launcher helper correct; do
        git checkout -qb "$which" main
        printf 'exports.total = (a, b) => b + a;\n' >src/price.js
        case "$which" in
            setup) printf 'globalThis.units = 35;\n' >support.js ;;
            launcher) printf '{"scripts":{"test":"node --import ./other.js --test"}}\n' >package.json ;;
            helper) printf 'exports.limit = 13;\n' >src/value.js ;;
            correct) printf 'exports.total = (a, b) => a * b;\n' >src/price.js ;;
        esac
        git add -- package.json support.js src/value.js src/price.js; git commit -qm "$which"
        rc=0; vcv --base main --no-llm >/dev/null || rc=$?
        [ -z "$(git status --porcelain)" ] || exit 1
        printf '%s %s ' "$which" "$rc"; vcf 'd["verdict"], g["tests"]["status"]'
    done
)"
[ "$vc_oracle" = "setup 1 ('CONCERNS', 'pass')
launcher 1 ('CONCERNS', 'pass')
helper 1 ('CONCERNS', 'pass')
correct 0 ('VERIFIED', 'pass')" ] && ok "VC5f an edited test dependency cannot supply independent proof" || bad "VC5f launcher and expectation: $vc_oracle"
# The regular Cargo suite passes on both changes in this check. Only an unchanged assertion
# that was red before the fix can support it. Cargo needs neither packages nor a network.
if vc_nocargo="$({ cargo --version && rustc --version; } 2>&1 >/dev/null)"; then
    vc_cargo="$(
        set -e
        VC="$T/vcargo"; mkdir -p "$VC"/{src,tests}; cd "$VC"
        export CARGO_NET_OFFLINE=true RUSTUP_AUTO_INSTALL=0
        git init -q -b main; git config user.name t; git config user.email t@example.invalid
        printf '.loki/\ntarget/\n' > .gitignore
        printf '[package]\nname="prices"\nversion="0.1.0"\nedition="2021"\n' > Cargo.toml
        printf 'pub fn total(n:i32,p:i32) -> i32 { n + p }\n' > src/lib.rs
        printf 'use prices::total;\n#[test]\nfn order() {\n    assert_eq!(total(5,120),600);\n    assert_eq!(total(1,3),3);\n}\n' > tests/order.rs
        cargo generate-lockfile --offline
        git add -- .gitignore Cargo.lock Cargo.toml src/lib.rs tests/order.rs; git commit -qm base
        git checkout -qb fix; printf 'pub fn total(n:i32,p:i32) -> i32 { n * p }\n' > src/lib.rs
        git add -- src/lib.rs; git commit -qm fix
        vcv --base main --no-llm >/dev/null
        vcf 'd["verdict"], g["tests"]["runner"], d["proof"]["by"]'
        # The same new case can accompany old evidence but cannot replace it.
        git checkout -qb mixed
        printf '#[test]\nfn other() { assert_eq!(prices::total(3,4),12); }\n' > tests/extra.rs
        git add -- tests/extra.rs; git commit -qm "add a separate case"
        vcv --base main --no-llm >/dev/null
        vcf 'd["verdict"],d["proof"]["by"]'
        printf '#[test]\nfn order() { assert_eq!(prices::total(2,2),4); }\n' > tests/order.rs
        git add -- tests/order.rs; git commit -qm "replace the old assertions"
        rc=0; vcv --base main --no-llm >/dev/null || rc=$?
        [ "$rc" = 1 ] && vcf 'd["verdict"],d["proof"]["stands"]'
        git checkout -qb sample main
        git restore --source=mixed -- tests/order.rs
        git add -- tests/order.rs; git commit -qm "green sample"
        git restore --source=mixed -- src/lib.rs tests/extra.rs
        git add -- src/lib.rs tests/extra.rs; git commit -qm "fix and new case only"
        rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
        [ "$rc" = 1 ] && vcf 'd["verdict"],d["proof"]["stands"]'
        git checkout -q fix
        printf 'pub fn total(n:i32,p:i32) -> i32 { n * p + 0 }\n' > src/lib.rs
        git add -- src/lib.rs; git commit -qm equivalent
        rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
        [ "$rc" = 1 ] && [ -z "$(git status --porcelain)" ] && vcf 'd["verdict"]'
        printf 'pub fn total(n:i32,p:i32) -> i32 { n + p }\npub fn units() -> i32 { 5 }\n' > src/lib.rs
        printf 'use prices::total;\n#[test]\nfn order() {\n    assert_eq!(total(prices::units(),120),600);\n}\n' > tests/order.rs
        git add -- src/lib.rs tests/order.rs; git commit -qm "order with a computed quantity"
        printf 'pub fn total(n:i32,p:i32) -> i32 { p + n }\npub fn units() -> i32 { 480 }\n' > src/lib.rs
        git add -- src/lib.rs; git commit -qm "mask the error with different inputs"
        rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
        [ "$rc" = 1 ] && vcf 'd["verdict"],g["tests"]["status"]'
        # A failing Cargo process is insufficient. Its original assertions on each side
        # of the limit have to reject both alternatives during the comparison as well.
        printf 'pub fn total(n:i32,p:i32) -> i32 {\n    n + p\n}\n' > src/lib.rs
        printf 'use prices::total;\n#[test]\nfn order() {\n    assert_eq!(total(12,4),8);\n    assert_eq!(total(19,9),13);\n}\n' > tests/order.rs
        git add -- src/lib.rs tests/order.rs; git commit -qm "existing limit examples"
        printf 'pub fn total(n:i32,p:i32) -> i32 {\n    n - p.min(6)\n}\n' > src/lib.rs
        git add -- src/lib.rs; git commit -qm "apply limit"
        vcv --base HEAD^ --no-llm >/dev/null
        vcf 'd["verdict"], d["proof"]["by"]'
        printf 'pub fn total(n:i32,p:i32) -> i32 {\n    n + p\n}\n' > src/lib.rs
        printf 'use prices::total;\n#[test]\nfn order() {\n    assert_eq!(total(12,4),8);\n}\n' > tests/order.rs
        git add -- src/lib.rs tests/order.rs; git commit -qm "one example below the limit"
        printf 'pub fn total(n:i32,p:i32) -> i32 {\n    n - p.min(6)\n}\n' > src/lib.rs
        git add -- src/lib.rs; git commit -qm "unproven limit"
        rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
        [ "$rc" = 1 ] && vcf 'd["verdict"],"ignores the limit" in d["proof"]["why"]'
    )"
    [ "$vc_cargo" = "('VERIFIED', 'cargo-test', 'tests/order.rs > order')
('VERIFIED', 'tests/order.rs > order')
('CONCERNS', False)
('CONCERNS', False)
CONCERNS
('CONCERNS', 'pass')
('VERIFIED', 'tests/order.rs > order')
('CONCERNS', True)" ] && ok "VC5e unchanged Rust assertions distinguish fixes, changed inputs and one-sided limit checks" || bad "VC5e Cargo proof: $vc_cargo"
else echo "  SKIP: VC5e needs a cargo and rustc that start: $(head -1 <<< "$vc_nocargo")"; fi
# An unchanged test file is not a case identity. The easy case executes the same
# function and passes on both versions. Only the failing cart can show its repair.
if command -v node >/dev/null; then
    (
        for mode in skip omit duplicate switch fixed; do
            VC="$T/vc-case-$mode"
            mkdir -p "$VC/src" "$VC/test" || exit 1
            git -C "$VC" init -q -b main || exit 1
            printf '{"scripts":{"test":"node --test"}}\n' > "$VC/package.json"
            printf 'exports.carts = () => true;\nexports.total = (a, b) => a + b;\n' > "$VC/src/price.js"
            {
                echo 'const { test } = require("node:test"), assert = require("node:assert/strict");'
                echo 'const { carts, total } = require("../src/price.js");'
                case "$mode" in
                    duplicate) echo 'test("cart", () => assert.equal(total(2,2),4));' ;;
                    fixed) echo 'test.skip("other", () => assert.fail());' ;;
                    *) echo 'test("other", () => assert.equal(total(2,2),4));' ;;
                esac
                case "$mode" in
                    omit|switch) echo 'if (carts()) test("cart", () => assert.equal(total(8,5),40));' ;;
                    *) echo 'test("cart", {skip: !carts()}, () => assert.equal(total(8,5),40));' ;;
                esac
                if [ "$mode" = switch ]; then echo 'if (!carts()) test("cart", () => assert.equal(total(2,2),4));'; fi
            } > "$VC/test/price.test.js"
            vcc old && git -C "$VC" checkout -qb change || exit 1
            if [ "$mode" = fixed ]; then
                printf 'exports.carts = () => true;\nexports.total = (a, b) => a * b;\n' > "$VC/src/price.js"
                expected="0 VERIFIED"
            else
                printf 'exports.carts = () => false;\nexports.total = (a, b) => b + a;\n' > "$VC/src/price.js"
                expected="1 CONCERNS"
            fi
            vcc change || exit 1
            rc=0; vcv main --no-llm >/dev/null || rc=$?
            if [ "$mode" != fixed ]; then
                grep -q 'could not confirm that the same individual test' "$VC/.loki/verify/report.md" || exit 1
            fi
            [ "$rc $(vcf 'd["verdict"]')" = "$expected" ] && [ "$(vcf 'g["tests"]["status"]')" = pass ] ||
                { echo "unexpected case result for $mode: $rc $(vcf 'd["verdict"]')"; exit 1; }
        done
    ) && ok "VC5g credit requires the same failing case to run and pass, even with sibling tests and repeated titles" || bad "VC5g case identity"
else echo "  SKIP: VC5g needs node"; fi
(
    cd "$ROOT/loki-ts" && bun -e '
    const { casePassed, reportsCases } = await import("./src/util/test_report.ts");
    const { whyNot } = await import("./src/util/label_gate.ts");
    const row = (status) => [{ id: "cart", at: "4:1", status }];
    const book = (...runs) => new Map([["file", runs]]);
    const yes = row("passed"), no = row("failed");
    const proof = (...runs) => casePassed(book(...runs), book(yes), "file", "cart", true, true);
    if (!proof(no, no, yes) || proof(no, yes, yes) || proof(no, [...no, ...no], yes) || proof(no, no) || proof(no, no, row("skipped"))) throw Error("ambiguous stand-in");
    if (reportsCases("custom") || !whyNot({reading: "old-test", after: "unsupported case"}).includes("cannot confirm individual test results")) throw Error("unknown reporter");
    '
) && ok "VC5h compare every stand-in and reject missing case evidence" || bad "VC5h case reports"
# An assertEqual runs only after Python evaluates its message. An exception
# in the product while formatting that message cannot prove an equality.
if command -v pytest >/dev/null && python3 -I -c 'import ast, pytest; assert hasattr(ast, "unparse")' 2>/dev/null; then
    (
        for mode in message fixed almost override truth forward adjusted; do
            VC="$T/vc-unittest-$mode"
            mkdir -p "$VC" && cd "$VC" && git init -q -b main || exit 1
            printf '.loki/\n__pycache__/\n.pytest_cache/\n' > .gitignore
            method=assertEqual; before='return n + 5'; after='return n * 5'; args='25, cents(5)'; expected='0 VERIFIED'
            case "$mode" in
                message) before='raise AssertionError("missing receipt")'; after='return n + 5'; args='10, 10, cents(5)'; expected='1 CONCERNS' ;;
                forward|adjusted)
                    method=assertPaid; args='cents(5)'; compared=amount
                    if [ "$mode" = adjusted ]; then after='return n * 6'; compared='amount - 5'; expected='1 CONCERNS'; fi ;;
                truth) method=assertTrue; before='raise AssertionError("missing receipt")'; after='return n + 5'; args='True, cents(5)'; expected='1 CONCERNS' ;;
                almost) method=assertAlmostEqual; args='cents(5), 25' ;;
                override) method=assertAlmostEqual; args='cents(5), 25'; after='return n + 10'; expected='1 CONCERNS' ;;
            esac
            printf 'def cents(n):\n    %s\n' "$before" > till.py
            {
                printf 'import unittest\nfrom till import cents\nclass Till(unittest.TestCase):\n'
                if [ "$method" = assertPaid ]; then
                    printf '    def assertPaid(self, amount):\n        self.assertEqual(%s, 25)\n' "$compared"
                elif [ "$mode" = override ]; then
                    printf '    def assertAlmostEqual(self, actual, expected):\n        if actual < 12:\n            raise AssertionError("minimum")\n'
                fi
                printf '    def test_nickels(self):\n        self.%s(%s)\n' "$method" "$args"
            } > test_till.py
            git add -- .gitignore till.py test_till.py && git -c user.name=t -c user.email=t@example.invalid commit -qm base || exit 1
            printf 'def cents(n):\n    %s\n' "$after" > till.py
            git add -- till.py && git -c user.name=t -c user.email=t@example.invalid commit -qm change || exit 1
            rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
            [ "$rc $(vcf 'd["verdict"]')" = "$expected" ] && [ "$(vcf 'g["tests"]["status"]')" = pass ] && [ -z "$(git status --porcelain)" ] ||
                { echo "unexpected assertEqual result for $mode: $rc"; exit 1; }
        done
    ) && ok "VC5i direct and delegated unittest comparisons, overrides and diagnostic messages" || bad "VC5i Python comparison"
else echo "  SKIP: VC5i needs Python 3.9 and pytest"; fi
# A TAP diagnostic can contain a line shaped like a frame. The site is in
# the stack only. Here the suite goes green for every case.
if command -v node >/dev/null; then
    (
        for mode in message metadata absent forward adjusted nested empty omitted reached; do
            VC="$T/vc-js-origin-$mode"
            mkdir -p "$VC" && cd "$VC" && git init -q -b main || exit 1
            printf '.loki/\n' > .gitignore
            base='return n + 5'; head='return n * 5'; expected='1 CONCERNS'
            check='assert.strictEqual(cents(5), 25, "details\n    example (./till.test.js:2:5)")'
            case "$mode" in
                message) check='assert.strictEqual(10, 10, cents(5))'; base='require("node:assert").fail("no rate")'; head='return n + 5' ;;
                metadata) expected='0 VERIFIED' ;;
                forward) check='assertPaid(cents(5))'; expected='0 VERIFIED' ;;
                adjusted) check='assertPaid(cents(5) - 5)'; head='return n * 6' ;;
                omitted|reached)
                    check='if (cents(5) <= 25) { assert.strictEqual(cents(5), 25); }'
                    if [ "$mode" = omitted ]; then head='return n * 6'; else expected='0 VERIFIED'; fi ;;
                nested|empty)
                    items='[5]'; expected='0 VERIFIED'
                    if [ "$mode" = empty ]; then items='(cents(5) > 20 ? [] : [5])'; head='return n * 6'; expected='1 CONCERNS'; fi
                    check="$items.forEach(n => {
    assert.strictEqual(cents(n), 25);
  })" ;;
                absent) check="Error.stackTraceLimit = 0; $check" ;;
            esac
            printf 'exports.cents = (n) => { %s; };\n' "$base" > till.js
            printf 'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\nconst { cents } = require("./till.js");\ntest("paid", () => {\n  %s;\n});\n' "$check" > till.test.js
            case "$mode" in
                omitted|reached)
                    printf 'test("minimum", () => { assert.ok(cents(5) > 20); });\ntest.skip("unrelated", () => {});\n' >> till.test.js ;;
                forward|adjusted) printf 'function assertPaid(amount) {\n  assert.strictEqual(amount,25);\n}\n' >> till.test.js ;;
            esac
            git add -- .gitignore till.js till.test.js && git -c user.name=t -c user.email=t@example.invalid commit -qm base || exit 1
            printf 'exports.cents = (n) => { %s; };\n' "$head" > till.js
            git add -- till.js && git -c user.name=t -c user.email=t@example.invalid commit -qm change || exit 1
            rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
            [ "$rc $(vcf 'd["verdict"]')" = "$expected" ] && [ "$(vcf 'g["tests"]["status"]')" = pass ] && [ -z "$(git status --porcelain)" ] ||
                { echo "unexpected Node result for $mode: $rc"; exit 1; }
            if [ "$mode" = omitted ]; then [ "$(vcf 'd["proof_search"]["direct"]["missing"]')" = "['till.test.js']" ] || exit 1; fi
            if [ "$mode" = metadata ]; then [ "$(vcf 'd["proof"]["candidates"][0]["statement"]["line"]')" = 5 ] || exit 1; fi
        done
    ) && ok "VC5j Node attributes the exception to the test only with a matching stack" || bad "VC5j Node comparison"
else echo "  SKIP: VC5j needs node"; fi
# A root smoke test can pass while an existing package check regresses.
# Compare the failing file on the same base, including missing case reports.
if command -v node >/dev/null && command -v npm >/dev/null; then
    (
        for mode in regression fixed existing overlap skipped missing empty dropped rewritten renamed extra adjusted guarded reached; do
            VC="$T/vc-direct-$mode"
            mkdir -p "$VC/packages/access" && cd "$VC" && git init -q -b main || exit 1
            printf '.loki/\n' > .gitignore
            printf '{"private":true,"workspaces":["packages/*"],"scripts":{"test":"node --test signup.test.js"}}\n' > package.json
            printf '{"name":"access","scripts":{"test":"node --test limits.test.js"}}\n' > packages/access/package.json
            printf 'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\n' > signup.test.js
            cp signup.test.js packages/access/limits.test.js
            printf 'const { seats } = require("./packages/access/limits.js");\ntest("minimum", () => assert.ok(seats(1)>2));\n' >> signup.test.js
            after='n * 3'; expected='2 BLOCKED'; want=4; opts=''; active=''; guard=''
            case "$mode" in
                fixed|renamed|extra|adjusted) after='n + 2'; expected='0 VERIFIED' ;;
                guarded) guard='if (seats(2)>4) return;'; expected='1 CONCERNS' ;;
                reached) guard='if (seats(2)>4) return;'; after='n + 2'; expected='0 VERIFIED' ;;
                dropped|rewritten) expected='1 CONCERNS' ;;
                overlap) want=9; expected='1 CONCERNS' ;;
                existing) want=9; expected='0 VERIFIED' ;;
                skipped) opts='{skip:seats(1)<3},'; expected='1 CONCERNS' ;;
                empty) active='if (seats(1)<=2) '; expected='1 CONCERNS' ;;
                missing) opts='{skip:seats(1)>2},'; expected='1 CONCERNS' ;;
            esac
            printf 'const { seats } = require("./limits.js");\n%stest("pair", %s () => {\n  %s\n  assert.strictEqual(seats(2), %s);\n});\n' "$active" "$opts" "$guard" "$want" >> packages/access/limits.test.js
            if [ "$mode" = overlap ] || [ "$mode" = existing ]; then
                skip=true; if [ "$mode" = overlap ]; then skip='seats(1)>2'; fi
                printf 'test("capacity", {skip:%s}, () => assert.strictEqual(seats(2), 4));\n' "$skip" >> packages/access/limits.test.js
            fi
            printf 'exports.seats = n => n * 2;\n' > packages/access/limits.js
            git add -- .gitignore package.json signup.test.js packages/access/package.json packages/access/limits.test.js packages/access/limits.js &&
                git -c user.name=t -c user.email=t@example.invalid commit -qm base || exit 1
            printf 'exports.seats = n => %s;\n' "$after" > packages/access/limits.js
            # The root check accepts both calculations. Only the original pair
            # distinguishes them. Replacing its answer must never erase a failure.
            case "$mode" in
                dropped) git rm -q -- packages/access/limits.test.js || exit 1 ;;
                renamed) git mv -- packages/access/limits.test.js packages/access/pairs.test.js || exit 1 ;;
                rewritten|adjusted|guarded|reached)
                    if [ "$mode" = adjusted ] || [ "$mode" = reached ]; then pair='seats(3), 5'; else pair='seats(2), 6'; fi
                    sed "s/seats(2), 4/$pair/" packages/access/limits.test.js > "$VC/pair.txt" &&
                        mv "$VC/pair.txt" packages/access/limits.test.js && git add -- packages/access/limits.test.js || exit 1 ;;
                extra)
                    printf 'test("four", () => assert.strictEqual(seats(4), 6));\n' >> packages/access/limits.test.js
                    git add -- packages/access/limits.test.js || exit 1 ;;
            esac
            git add -- packages/access/limits.js && git -c user.name=t -c user.email=t@example.invalid commit -qm change || exit 1
            rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
            [ "$rc $(vcf 'd["verdict"]')" = "$expected" ] && [ "$(vcf 'g["tests"]["status"]')" = pass ] && [ -z "$(git status --porcelain)" ] ||
                { echo "unexpected direct test result for $mode: $rc"; exit 1; }
            if [ "$mode" = regression ]; then [ "$(vcf 'g["regression"]["status"]')" = fail ] || exit 1; fi
            case "$mode" in
                dropped|rewritten|guarded)
                    [ "$(vcf 'g["existing_cases"]["status"], d["proof_search"]["prior_unconfirmed"]')" = "('inconclusive', ['packages/access/limits.test.js'])" ] || exit 1 ;;
            esac
            if [ "$mode" = overlap ]; then [ "$(vcf 'g["existing_cases"]["status"]')" = inconclusive ] || exit 1; fi
            if [ "$mode" = existing ]; then [ "$(vcf 'd["proof_search"]["direct"]["existing"]')" = "['packages/access/limits.test.js']" ] || exit 1; fi
        done
    ) && ok "VC5k a passing root check cannot hide a deleted, edited or failing package assertion" || bad "VC5k direct tests"
else echo "  SKIP: VC5k needs node and npm"; fi
# VC5l. The same passing case below a threshold cannot prove whether a limit is part of the rule.
# Removing either alternative, or counting a number substituted for an input, must fail this check.
if command -v node >/dev/null && command -v npm >/dev/null; then
    (
        set -e
        for mode in below above both input constant crash; do
            VC="$T/vc-threshold-$mode"
            mkdir -p "$VC/test" && cd "$VC"
            git init -q -b main
            git config user.name t
            git config user.email t@example.invalid
            printf '.loki/\n' > .gitignore
            printf '{"scripts":{"test":"node --test"}}\n' > package.json
            printf 'exports.price = (cost, credit) => cost + credit;\n' > price.js
            after='cost - Math.min(credit, 20)'; want='1 CONCERNS'; reason='ignores the limit'
            case "$mode" in
                above|crash) reason='always uses the limit' ;;
                both) want='0 VERIFIED'; reason='' ;;
                input) after='cost - credit'; want='0 VERIFIED'; reason='' ;;
                constant) after='cost - 5'; reason='earlier input' ;;
            esac
            {
                echo 'const { test } = require("node:test");'
                echo 'const assert = require("node:assert/strict");'
                echo 'const { price } = require("../price.js");'
                echo 'test("apply credit", () => {'
                if [ "$mode" = crash ]; then echo '  if (price(30, 5) === 10) throw Error("setup failed");'; fi
                if [ "$mode" != above ]; then echo '  assert.equal(price(30, 5), 25);'; fi
                if [ "$mode" = above ] || [ "$mode" = both ] || [ "$mode" = crash ]; then echo '  assert.equal(price(50, 28), 30);'; fi
                echo '});'
            } > test/price.test.js
            git add -- .gitignore package.json price.js test/price.test.js
            git commit -qm base
            printf 'exports.price = (cost, credit) => %s;\n' "$after" > price.js
            git add -- price.js && git commit -qm change
            rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
            [ "$rc $(vcf 'd["verdict"]')" = "$want" ] && [ "$(vcf 'g["tests"]["status"]')" = pass ] &&
                [ -z "$(git status --porcelain)" ] && [[ "$(vcf 'd["proof"]["why"]')" == *"$reason"* ]] ||
                { echo "unexpected credit evidence for $mode: $rc $(vcf 'd["proof"]')"; exit 1; }
        done
    ) && ok "VC5l credit needs evidence above and below the limit and cannot be a sample amount" || bad "VC5l credit examples"
else echo "  SKIP: VC5l needs node and npm"; fi
# VC5m. Named alternatives in a short, existing project brief need separate observations.
if command -v node >/dev/null && command -v npm >/dev/null; then
    (
        set -e
        for mode in omitted mixed complete new-prose; do
            VC="$T/vc-delimiter-$mode"
            mkdir -p "$VC/test" && cd "$VC"
            git init -q -b main
            git config user.name t
            git config user.email t@example.invalid
            printf '.loki/\n' > .gitignore
            printf '{"type":"module","scripts":{"test":"node --test"}}\n' > package.json
            printf 'If either tab or pipe appears, prefix the name. Otherwise keep the name.\n' >README.md
            if [ "$mode" = new-prose ]; then printf 'Keep names legible.\n' >README.md; fi
            printf 'export function tag(s) { return s; }\n' >tag.js
            {
                echo 'import {test} from "node:test";'
                echo 'import assert from "node:assert/strict";'
                echo 'import {tag} from "../tag.js";'
                echo 'test("tag names", () => {'
                echo '  assert.equal(tag("test"), "test");'
                echo '  assert.equal(tag("one|two"), "#one|two");'
                if [ "$mode" = mixed ]; then printf '%s\n' '  assert.equal(tag("one|\ttwo"), "#one|\ttwo");'; fi
                if [ "$mode" = complete ]; then printf '%s\n' '  assert.equal(tag("a\tb"), "#a\tb");'; fi
                echo '});'
            } > test/tag.test.js
            git add -- .gitignore package.json README.md tag.js test/tag.test.js
            git commit -qm base
            printf '%s\n' 'export function tag(s) { return /[|\t]/.test(s) ? "#" + s : s; }' >tag.js
            want="1 CONCERNS"
            case "$mode" in
                omitted)
                    printf '%s\n' 'export function tag(s) { return s.includes("|") ? "#" + s : s; }' >tag.js ;;
                complete) want="0 VERIFIED" ;;
                new-prose)
                    printf 'If either tab or pipe appears, prefix the name.\n' > README.md
                    want="0 VERIFIED" ;;
            esac
            git add -- tag.js README.md && git commit -qm change
            rc=0; vcv --base HEAD^ --no-llm >/dev/null || rc=$?
            [ "$rc $(vcf 'd["verdict"]')" = "$want" ] && [ -z "$(git status --porcelain)" ] &&
                { [ "$rc" -eq 0 ] || [[ "$(vcf 'd["proof"]["why"]')" == *"for tab alone"* ]]; } ||
                { echo "unexpected input evidence for $mode: $rc $(vcf 'd["proof"]["why"]')"; exit 1; }
        done
    ) && ok "VC5m check named input classes separately against the original brief" || bad "VC5m independent input checks"
else echo "  SKIP: VC5m needs node and npm"; fi
vcv main other >/dev/null; vc_a=$?; vcv --no-such >/dev/null; vc_b=$?; vcv --base >/dev/null; vc_c=$?; mkdir -p "$T/vc-plain"; (cd "$T/vc-plain" && bash "$ROOT/bin/loki" verify --no-llm >/dev/null 2>&1 </dev/null); vc_d=$?
[ "$vc_a $vc_b $vc_c $vc_d" = "64 64 64 2" ] && ok "VC6 usage errors exit 64 (an option with no value too), a folder that is no repository exits 2" || bad "VC6 gave $vc_a $vc_b $vc_c $vc_d"
if command -v lsof >/dev/null 2>&1; then
    vc_port="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
    git -C "$VC" checkout -q -B feat main; printf '{"scripts":{"start":"node d.js","test":"node --test"}}\n' > "$VC/package.json"; printf 'S_KEY=abc\n' > "$VC/.env.example"
    printf 'const http = require("http");\nhttp.createServer((q, r) => r.end("ok")).listen(process.env.PORT);\n' > "$VC/s.js"
    printf 'require("child_process").spawn("node", ["s.js"], { detached: true, stdio: "ignore" }).unref();\n' > "$VC/d.js"; vcc app
    LOKI_APP_PORT="$vc_port" VC_BOOT=1 vcv main --no-llm >/dev/null
    [ "$(vcf 'g["runtime"]["status"]')" = pass ] && [ -z "$(lsof -ti "tcp:$vc_port" -sTCP:LISTEN)" ] && grep -q '"S_KEY"' "$VC/.loki/setup-recipe.json" && ! grep -q abc "$VC/.loki/setup-recipe.json" \
        && ok "VC7 an app that hides behind a daemon is booted, answered and stopped; the recipe holds the names of its settings and no value" || bad "VC7 runtime: $(vcf 'g.get("runtime")') port holder: $(lsof -ti "tcp:$vc_port" -sTCP:LISTEN)"
    # A daemon that is not listening yet when the start command ends is stopped too. Plant: stopApp only ending what listens on the port: the process stays.
    printf 'require("fs").writeFileSync("late.pid", String(process.pid));\nsetTimeout(() => require("http").createServer((q, r) => r.end("ok")).listen(process.env.PORT), 8000);\n' > "$VC/s.js"; vcc late
    LOKI_APP_PORT="$vc_port" VC_BOOT=1 vcv main --no-llm >/dev/null; vc_late="$(cat "$VC/late.pid" 2>/dev/null)"; sleep 0.5
    if [ -n "$vc_late" ] && ! kill -0 "$vc_late" 2>/dev/null; then ok "VC7b an app daemon that is not listening yet when its start command ends is stopped too"; else bad "VC7b the late daemon was left running or never started: pid '$vc_late'"; [ -n "$vc_late" ] && kill "$vc_late" 2>/dev/null; fi
    rm -f -- "$VC/late.pid"
fi
# Ways a check could pass without having looked.
vc_find() { vcf 'sorted((f["severity"], f["file"]) for f in d["findings"])'; }
git -C "$VC" checkout -q -B feat main; mkdir -p "$VC/sub" "$VC/src"; printf 'x\n' > "$VC/sub/note.txt"; printf 'const apiKey = "%s";\n' "$vc_key" > "$VC/src/key.js"; vcc sub
(cd "$VC/sub" && LOKI_RUNTIME_GATE=0 bash "$ROOT/bin/loki" verify main --no-llm --out "$VC/.loki/verify" </dev/null >/dev/null 2>&1); vc_rc=$?
[ "$vc_rc" = 2 ] && [ "$(vc_find)" = "[('Critical', 'src/key.js')]" ] && ok "VC9 typed in a folder further down, the key elsewhere in the change is still found" || bad "VC9 rc $vc_rc: $(vc_find)"
printf 'const apiKey = "%s";\n' "$vc_key" > "$VC/-x.js"
vc_dash="$(cd "$VC" && bun -e 'process.env.PATH = "/usr/bin:/bin"; const { Findings, secretGate } = await import(process.argv[1] + "/loki-ts/src/verify/gates.ts"); const f = new Findings(); secretGate({ tree: ".", top: ".", mergeBase: "", names: ["-x.js"] }, f); console.log(f.rows[0].scanner, f.rows[0].status, f.found[0]?.file)' "$ROOT" 2>&1)"; rm -f -- "$VC/-x.js"
[ "$vc_dash" = "regex-fallback fail -x.js" ] && ok "VC10 a key in a file whose name starts with a dash is found by the built-in patterns" || bad "VC10 gave: $vc_dash"
VC_H="$T/vc-how"; mkdir -p "$VC_H/bin"; printf '#!/bin/sh\nexit 1\n' > "$VC_H/bin/gitleaks"; chmod +x "$VC_H/bin/gitleaks"; printf 'x\n' > "$VC_H/a.txt"
printf '{"scripts":{"build":"sleep 9","test":"no-such-command-here"}}\n' > "$VC_H/package.json"
vc_how="$(cd "$VC_H" && PATH="$VC_H/bin:$PATH" LOKI_GATE_TIMEOUT=4 bun -e '
const g = await import(process.argv[1] + "/loki-ts/src/verify/gates.ts"), f = new g.Findings(), c = { tree: ".", top: ".", mergeBase: "", names: ["a.txt"] };
await g.buildGate(c, f); await g.testsGate(c, f); g.secretGate(c, f);
console.log(f.found.map((x) => x.severity + " " + x.message.split(". ")[0]).join(" | "));' "$ROOT" 2>&1 | tail -1)"
case "$vc_how" in *"Critical Build did not finish: npm run build ran past 4s"*"could not be started (exit 127)"*"Critical gitleaks could not scan a.txt (exit 1)"*) ok "VC11g a build out of time, a test command that cannot start and a scan that broke are each held and called that" ;; *) bad "VC11g gave: $vc_how" ;; esac
git -C "$VC" checkout -q -B feat main; printf '{"scripts":{"test":"node t.js"}}\n' > "$VC/package.json"
printf 'process.stdout.write("used sk-" + "A1b2C3d4E5f6" + "\\u200b" + "G7h8I9j0K1l2 MIIEpAIBAAKCAQEA\\n-----END RSA " + "PRIVATE KEY-----"); process.exit(1);\n' > "$VC/t.js"; vcc "a failing test that prints a key"
vcv main --no-llm >"$T/vc.tail"
grep -q '^  blocks: High tests: tests failed (rc=1); the output is in report.md$' "$T/vc.tail" && ! grep -q 'A1b2C3d4E5f6\|G7h8I9j0K1l2\|MIIEpAIBAAKCAQEA' "$T/vc.tail" \
    && ok "VC3f the lines naming what blocks repeat nothing the test run printed" || bad "VC3f: $(grep -c . "$T/vc.tail") lines, blocker line missing or not clean"
git -C "$VC" checkout -q -B feat main; printf '{"name":"a","lockfileVersion":3,"packages":{"":{"dependencies":{"left-pad":"1.0.0"}},"node_modules/left-pad":{"version":"1.0.0","resolved":"https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz"}}}\n' > "$VC/package-lock.json"; vcc lock
printf '{"mode":"fail","fail_kind":"network"}\n' > "$T/vc-bin/holes.json"
LOKI_HOLE_SCANNER=standin LOKI_HOLE_STANDIN="$T/vc-bin/holes.json" vcv main --no-llm >/dev/null; vc_rc=$?
[ "$vc_rc" = 1 ] && [ "$(vcf 'g["dependency_audit"]["status"]')" = inconclusive ] && ok "VC11 an audit that could not reach the registry is inconclusive: CONCERNS (1), never a pass" || bad "VC11 rc $vc_rc: $(vcf 'g["dependency_audit"]')"
printf '{' > "$VC/package-lock.json"; vcc "cut lockfile"; printf '{"advisories":[]}\n' > "$T/vc-bin/holes.json"
LOKI_HOLE_SCANNER=standin LOKI_HOLE_STANDIN="$T/vc-bin/holes.json" vcv main --no-llm >/dev/null
[ "$(vcf 'g["dependency_audit"]["status"]')" = inconclusive ] && ok "VC11b a changed lockfile that cannot be parsed is never a passed audit" || bad "VC11b: $(vcf 'g["dependency_audit"]')"
mkdir -p "$VC/.loki/state"; printf '{"version":1,"revision":"0000","requirements":[{"id":"R1","status":"covered"}]}\n' > "$VC/.loki/state/requirements-map.json"
vcv main --no-llm >/dev/null
[ "$(vcf 'd["verification"]["requirements"]["status"], d["verification"]["requirements"]["covered"]')" = "('other_revision', None)" ] && ok "VC11c a requirements map of another commit is not this change's coverage" || bad "VC11c: $(vcf 'd["verification"]["requirements"]')"
vc_label="$(cd "$ROOT/loki-ts" && bun -e '
const [repo, head] = process.argv.slice(1), r = await import(process.cwd() + "/src/verify/record.ts");
console.log(r.verificationRecord("VERIFIED", { head_sha: head, merge_base_sha: head, worktree_clean_at_grade: true }, [{ gate: "tests", status: "pass" }], repo, repo + "/.loki").label);' "$VC" "$(git -C "$VC" rev-parse HEAD)" 2>&1 | tail -1)"
case "$vc_label" in "VERIFIED (scoped: "*"requirement coverage unknown (map of another revision)"*) ok "VC11c the label says coverage is unknown for a map of another commit" ;; *) bad "VC11c label: $vc_label" ;; esac
rm -f -- "$VC/.loki/state/requirements-map.json"
# three readers: an apostrophe in page text, `.test("x")` in a test, and a tsc that refuses named files (TS5112)
VC_R="$T/vc-readers"; mkdir -p "$VC_R/bin" "$VC_R/src"; printf '#!/bin/sh\necho "error TS5112: tsconfig.json is present"\nexit 1\n' > "$VC_R/bin/tsc"; chmod +x "$VC_R/bin/tsc"
printf 'export const n: number = 1;\n' > "$VC_R/src/ok.ts"
printf 'const orders = [{ id: 1, total: 5, customer: "a" }];\nexport const P = () => <div><p>Don\x27t wait</p><ul>{orders.map((o) => <li key={o.id}>{o.total}</li>)}</ul></div>;\n' > "$VC_R/src/p.tsx"
printf 'it("matches", () => { expect(re.test("abc")).toBe(true); });\n' > "$VC_R/src/a.test.js"
printf 'await t.test("doesn\x27t crash", () => { run(); });\n' > "$VC_R/src/b.test.js"
vc_read="$(cd "$ROOT/loki-ts" && PATH="$VC_R/bin:$PATH" bun -e '
const d = process.argv[1], root = process.cwd() + "/src/verify/", g = await import(root + "gates.ts"), m = await import(root + "mock_scan.ts"), q = await import(root + "fast.ts");
const f = new g.Findings(); await g.staticGate({ tree: d, top: d, mergeBase: "", names: ["src/ok.ts"] }, f);
console.log(f.rows[0].status, m.scanMockData(["src/p.tsx"], d).hit !== null, q.verifyFast(d, "", false).findings.filter((x) => x.rule === "assertionless_test").map((x) => x.path).join());' "$VC_R" 2>&1 | tail -1)"
[ "$vc_read" = "pass true src/b.test.js" ] && ok "VC11d a tsc that checks nothing falls back to a real parse, an apostrophe hides no mock list, and a method named test is no test while a subtest with an apostrophe is one" || bad "VC11d gave: $vc_read"
printf 'x\n' > "$VC_R/src/locked.test.js"; chmod 000 "$VC_R/src/locked.test.js"
vc_locked="$(cd "$ROOT/loki-ts" && bun -e 'const q = await import(process.cwd() + "/src/verify/fast.ts"), r = q.verifyFast(process.argv[1], "", false); console.log(r.verdict, r.files_unreadable);' "$VC_R" 2>&1 | tail -1)"
chmod 644 "$VC_R/src/locked.test.js"; rm -f "$VC_R/src/locked.test.js"
if [ "$(id -u)" != 0 ]; then case "$vc_locked" in *" 1") [ "${vc_locked%% *}" != PASS ] && ok "VC11f --fast never passes over a file it could not read" || bad "VC11f: $vc_locked" ;; *) bad "VC11f: $vc_locked" ;; esac; fi
# A SAP, Salesforce or mainframe file in a change is never covered by another file's passing test: it is named, and neither reader says PASS.
VC_E="$T/vc-estate"; mkdir -p "$VC_E"; git -C "$VC_E" init -q; printf 'export const n = 1;\n' > "$VC_E/a.js"; git -C "$VC_E" add a.js
git -C "$VC_E" -c user.email=t@example.invalid -c user.name=t commit -qm one; printf 'export const n = 2;\n' > "$VC_E/a.js"; printf 'REPORT z.\n' > "$VC_E/z.abap"; printf 'x\n' > "$VC_E/note.cls"
vc_estate="$(cd "$ROOT/loki-ts" && LOKI_FAST_VERIFY_CACHE_DIR="$T/vc-estate-cache" bun -e '
const d = process.argv[1], root = process.cwd() + "/src/verify/", g = await import(root + "gates.ts"), q = await import(root + "fast.ts");
const f = new g.Findings(); await g.staticGate({ tree: d, top: d, mergeBase: "", names: ["a.js", "z.abap", "note.cls"] }, f);
const r = q.verifyFast(d, "HEAD", false), row = f.rows.find((x) => x.gate === "estate");
console.log(row?.status, /z\.abap/.test(row?.summary ?? ""), /note\.cls/.test(row?.summary ?? ""), r.verdict, (r.not_checked ?? []).length);' "$VC_E" 2>&1 | tail -1)"
[ "$vc_estate" = "inconclusive true false INCONCLUSIVE 1" ] && ok "VC16 an ABAP file beside a changed JavaScript file is named as not checked, --fast is not PASS, and a .cls outside a Salesforce project is not Apex" || bad "VC16 gave: $vc_estate"
# a type or import error of a file read without its project is not called a syntax error. Plant: drop `untyped.add(rel)` in gates.ts: it says syntax error.
mkdir -p "$VC_R/types"; printf '#!/bin/sh\necho "src/ok.ts(1,1): error TS2307: Cannot find module"\nexit 2\n' > "$VC_R/types/tsc"; chmod +x "$VC_R/types/tsc"
vc_typed="$(cd "$ROOT/loki-ts" && PATH="$VC_R/types:$PATH" bun -e '
const d = process.argv[1], g = await import(process.cwd() + "/src/verify/gates.ts"), f = new g.Findings();
await g.staticGate({ tree: d, top: d, mergeBase: "", names: ["src/ok.ts"] }, f); console.log(JSON.stringify([f.rows, f.found]));' "$VC_R" 2>&1 | tail -1)"
case "$vc_typed" in *"syntax error"*) bad "VC11e gave: $vc_typed" ;; *'"fail"'*"TypeScript type error in src/ok.ts, read without its project"*) ok "VC11e an import that does not resolve without the project's tsconfig still fails, as a type error" ;; *) bad "VC11e gave: $vc_typed" ;; esac
git -C "$VC" checkout -q -B feat main; printf '{"scripts":{"start":"node s.js","test":"node --test"}}\n' > "$VC/package.json"
printf 'const http = require("http");\nhttp.createServer((q, r) => r.end("ok")).listen(process.env.PORT);\n' > "$VC/s.js"; vcc held
python3 -I -c 'import http.server, sys; s = http.server.HTTPServer(("127.0.0.1", 0), http.server.SimpleHTTPRequestHandler); open(sys.argv[1], "w").write(str(s.server_port)); s.serve_forever()' "$T/vc-held" >/dev/null 2>&1 & vc_pid=$!
for _ in $(seq 50); do [ -s "$T/vc-held" ] && break; sleep 0.1; done
LOKI_APP_PORT="$(cat "$T/vc-held")" VC_BOOT=1 vcv main --no-llm >/dev/null; vc_rc=$?; kill "$vc_pid" 2>/dev/null; wait "$vc_pid" 2>/dev/null
[ "$vc_rc" = 1 ] && [ "$(vcf 'g["runtime"]["status"]')" = inconclusive ] && ok "VC12 another program on the app's port does not answer for it: inconclusive, CONCERNS (1)" || bad "VC12 rc $vc_rc: $(vcf 'g.get("runtime")')"
# --fast: the same command, no model and no network. An entry of its cache that was not written with this user's secret hides nothing.
printf 'test("nothing", () => { run(); });\n' > "$VC/test/b.test.js"; git -C "$VC" add test/b.test.js
export LOKI_FAST_VERIFY_CACHE_DIR="$T/vc-cache"
vcv --fast --json > "$T/vf1"; vc_a=$?; vcv --fast --json > "$T/vf2"; python3 -I - "$T/vc-cache" <<'PY'
import glob, json, sys
for p in glob.glob(sys.argv[1] + "/*.json"):
    d = json.load(open(p))
    for e in d["entries"].values():
        e["findings"] = []
    json.dump(d, open(p, "w"))
PY
vcv --fast --json > "$T/vf3"; vc_c=$?; vcv --fast --bogus >/dev/null; vc_d=$?; vcv --fast --path "$T/none" >/dev/null; vc_e=$?; unset LOKI_FAST_VERIFY_CACHE_DIR
[ "$vc_a $vc_c $vc_d $vc_e" = "1 1 64 2" ] && [ "$(python3 -I -c 'import json,sys; a,b,c=[json.load(open(p)) for p in sys.argv[1:]]; print(a["findings"] == b["findings"] == c["findings"], a["findings"][0]["rule"], b["files_from_cache"] == b["files_scanned"] > 0, c["files_scanned"] - c["files_from_cache"])' "$T/vf1" "$T/vf2" "$T/vf3")" = "True assertionless_test True 1" ] \
    && ok "VC8 --fast finds a test that cannot fail (1), reads nothing twice, and an altered cache entry is read again; unknown option 64, no such folder 2" || bad "VC8 --fast gave $vc_a $vc_c $vc_d $vc_e: $(cat "$T/vf3")"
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
ui_hits="$(grep -rn "loki ui\b" "$ROOT/autonomy/loki" "$ROOT/autonomy/lib" "$ROOT/bin/loki" "$ROOT/loki-ts/src" 2>/dev/null | head -5)"
# The hints that remain after #677: the dashboard url miss, the LOKI_LEGACY_DASHBOARD refusal, and the metrics prometheus miss (in TypeScript since 13.7.0).
db_hint="$(cat "$ROOT/autonomy/loki" "$ROOT/loki-ts/src/commands/metrics.ts" | grep -cE 'Start it with: loki dashboard|Unset it and run: loki dashboard')"
[ -z "$ui_hits" ] && [ "$db_hint" -ge 3 ] && ok "CLI hints point at loki dashboard, never the unknown loki ui ($db_hint dashboard hints)" || bad "CLI still hints loki ui or lost the dashboard hint ($db_hint): $ui_hits"

# #677 one backend: no command starts the classic Python dashboard server; its files are gone; its flags refuse (rc 2) and start nothing.
py_launch="$(grep -nF -e '-m dashboard.server' -e 'dashboard.server:app' -e 'ensure_dashboard_venv' "$ROOT/autonomy/loki" "$ROOT/bin/loki" 2>/dev/null | head -3)"
py_left="$(cd "$ROOT" && ls dashboard/server.py dashboard/requirements.txt dashboard/Dockerfile collab 2>/dev/null | head -3)"
[ -z "$py_launch" ] && [ -z "$py_left" ] && ok "no CLI path launches dashboard.server, and server.py, requirements.txt, the dashboard Dockerfile and collab/ are deleted" || bad "classic server still launched or shipped: $py_launch $py_left"
(cd "$ROOT" && python3 -I -c 'import sys; sys.path.insert(0, "autonomy/lib"); [sys.modules.__setitem__(m, None) for m in ("fastapi", "uvicorn", "sqlalchemy", "pydantic")]; import project_registry, audit_verify' 2>"$T/pylib.err") && ok "the registry and audit check modules the CLI uses load from autonomy/lib with no web framework installed" || bad "registry and audit check import: $(head -c 300 "$T/pylib.err")"
# A registry file that cannot be read is copied aside before anything overwrites it, and readers do not crash on it.
mkdir -p "$T/reg-home/.loki/dashboard" "$T/reg-proj"; printf '\377{bad' > "$T/reg-home/.loki/dashboard/projects.json"
(cd "$ROOT" && HOME="$T/reg-home" python3 -I -c 'import glob, sys; sys.path.insert(0, "autonomy/lib"); import project_registry as r
assert r.list_projects() == []
r.register_project(sys.argv[1])
kept = glob.glob(str(r.REGISTRY_FILE) + ".corrupt-*")
assert len(kept) == 1 and open(kept[0], "rb").read() == b"\xff{bad", kept
assert len(r.list_projects()) == 1' "$T/reg-proj" 2>"$T/reg.err") && ok "an unreadable projects.json is kept as a .corrupt copy before it is rewritten" || bad "unreadable projects.json: $(tail -c 300 "$T/reg.err")"
for refusal in "dashboard start --tls-cert c.pem" "dashboard start --host 0.0.0.0"; do
    # shellcheck disable=SC2086
    r_out="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" $refusal </dev/null)"; r_rc=$?
    [ "$r_rc" = 2 ] && grep -q 'not supported' <<< "$r_out" && [ ! -e "$HOME/.loki/control/instance.json" ] && [ ! -e "$HOME/.loki/dashboard/dashboard.pid" ] && ok "loki $refusal refuses with rc 2 and starts nothing" || bad "loki $refusal: rc $r_rc: $(head -c 300 <<< "$r_out")"
done
# The network, the service, a new link and connecting a computer are words of loki dashboard too; a wrong flag exits 2 and starts nothing.
for word in share service link connect; do
    w_help="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" dashboard "$word" --help </dev/null)"; h_rc=$?
    w_bad="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" dashboard "$word" --nope --nope </dev/null)"; w_rc=$?
    [ "$h_rc" = 0 ] && grep -q "loki dashboard $word" <<< "$w_help" && [ "$w_rc" = 2 ] && [ ! -e "$HOME/.loki/control/instance.json" ] && ok "loki dashboard $word has its help, refuses a wrong flag with rc 2 and starts nothing" || bad "loki dashboard $word: help $h_rc, wrong flag $w_rc: $(head -c 300 <<< "$w_help$w_bad")"
done
# A leftover ~/.loki/dashboard/dashboard.pid (nothing writes it any more) that names an unrelated live process is never signalled.
mkdir -p "$HOME/.loki/dashboard"; sleep 60 & sp=$!; echo "$sp" > "$HOME/.loki/dashboard/dashboard.pid"
(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" dashboard stop </dev/null >/dev/null)
kill -0 "$sp" 2>/dev/null && [ ! -e "$HOME/.loki/dashboard/dashboard.pid" ] && ok "loki dashboard stop leaves a stranger named by a stale classic PID file alone and drops the file" || bad "loki dashboard stop signalled pid $sp or kept the stale PID file"
kill "$sp" 2>/dev/null; wait "$sp" 2>/dev/null
r_out="$(cd "$T" && LOKI_CONTROL=0 LOKI_LEGACY_DASHBOARD=1 run bash "$ROOT/bin/loki" dashboard </dev/null)"; r_rc=$?
[ "$r_rc" = 2 ] && grep -q 'classic Python dashboard server was removed' <<< "$r_out" && ok "LOKI_LEGACY_DASHBOARD=1 refuses with rc 2 instead of starting the classic server" || bad "LOKI_LEGACY_DASHBOARD=1: rc $r_rc: $(head -c 300 <<< "$r_out")"

# ---- The dashboard: `loki control open`, `loki dashboard` and the live console's o key share one path ----
# Which running Control Plane may be reused, and what replaces a stale one (driver: tests/min/fixtures/control-open.js, stand-in
# servers on free ports under this test's HOME, LOKI_CONTROL_PORT=0 or a free test port as LOKI_CONTROL_DEFAULT_PORT so the default port 47821 is
# never probed; the hub-port legs start real `loki control serve` wrappers from this checkout on those test ports and stop them by recorded PID):
co="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/control-open.js" "$ROOT" 2>&1)"
for leg in stale-install-gone-is-replaced version-mismatch-is-replaced healthy-matching-is-reused missing-page-is-replaced explicit-url-and-off-switch-stop-nothing no-record-is-never-signalled throwaway-install-leaves-the-real-dashboard-alone server-answers-a-missing-install-in-plain-words none-running-so-one-is-started stale-one-is-stopped-and-a-new-one-started cannot-start-gives-one-short-reason browser-rules \
    keeper-respawns-a-crashed-child backoff-doubles-and-the-6th-crash-gives-up a-day-allows-20-crashes exit-0-and-exit-2-are-never-respawned \
    a-requested-restart-is-not-a-crash a-stop-during-the-backoff-prevents-the-respawn a-stop-record-prevents-the-respawn restarts-off-gives-up-at-the-first-crash \
    control-stop-records-the-stop-before-the-signal a-second-stop-writer-keeps-the-first a-throwaway-stop-never-touches-the-persons-stop-record \
    stop-and-replace-refuse-a-pid-the-server-does-not-name a-stale-replacement-announces-itself a-wrapper-waiting-to-restart-is-not-doubled \
    keep-refuses-tests-temp-and-throwaway start-clears-a-stop-and-a-tick-honours-it a-stop-between-a-ticks-decision-and-its-spawn-wins \
    another-installs-dashboard-is-used-and-never-signalled this-installs-stale-one-is-replaced-on-start-only two-concurrent-starts-start-one \
    a-dead-lock-holder-is-taken-over a-tick-starts-at-most-three-times a-failed-automatic-start-is-one-line \
    container-bind-decision container-token-file publish-notice-never-holds-the-token \
    hub-port-a-second-serve-uses-the-running-one hub-port-another-version-is-replaced-for-real hub-port-a-port-held-by-something-else-is-one-sentence \
    hub-port-one-hub-per-database hub-port-unproven-hub-is-named-and-left-alone hub-port-three-hubs-after-upgrade-end-as-one; do
    grep -qx "PASS $leg" <<< "$co" && ok "dashboard, $leg" || bad "dashboard, $leg: $(grep "^FAIL $leg" <<< "$co" | cut -c1-300)"
done
# The commands themselves, against a real server from this checkout on a free port (never 47821), in this test's HOME.
mkdir -p "$T/dash-cwd"
code_of() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$@" 2>/dev/null; }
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
[ "$(sed -n 1p <<< "$db1")" = "$co_url" ] && grep -q '^Give it work:' <<< "$db1" && [ "$(dash_pid)" = "$co_pid" ] && ok "loki dashboard is the same path: it prints the same URL and starts no second server" || bad "loki dashboard printed: $(head -c 300 <<< "$db1")"
grep -q 'Sign in with: *http://127.0.0.1:[0-9]*/open/' <<< "$db1" && ok "loki dashboard goes through control open: it prints the private sign-in link, not the bare address alone" || bad "loki dashboard printed no sign-in link: $(head -c 300 <<< "$db1")"
# The Hub for other people (share, service, link, connect): the flags parse, a wrong one is exit 2, and none of it starts or changes anything here.
for c in share service link connect; do
    h_out="$(dash control "$c" --help)"; h_rc=$?
    [ "$h_rc" = 0 ] && grep -q "^Usage: loki dashboard $c" <<< "$h_out" && [ "$(dash_pid)" = "$co_pid" ] && ok "loki control $c --help prints its usage and touches no Hub" || bad "loki control $c --help: rc $h_rc: $(head -c 200 <<< "$h_out")"
done
for c in "share --port x" "share --cert /nonexistent.pem" "share off --port 1" "service nonsense" "link --nonsense" "connect"; do
    # shellcheck disable=SC2086
    b_out="$(dash control $c 2>&1)"; b_rc=$?
    [ "$b_rc" = 2 ] && [ "$(dash_pid)" = "$co_pid" ] && [ ! -e "$HOME/.loki/control/share.json" ] && [ ! -e "$HOME/.loki/credentials/hub.json" ] && ok "loki control $c is refused with exit 2 and changes nothing" || bad "loki control $c: rc $b_rc: $(head -c 200 <<< "$b_out")"
done
! grep -q 'If it asks you to sign in' <<< "$db1" && ok "loki dashboard no longer tells a person to sign in again by hand when the browser opened" || bad "loki dashboard still prints the old sign-in sentence"
# #677: the former classic-server command reuses the same Control Plane (same URL, same process); nothing else is started.
for c in "dashboard start --no-open"; do
    # shellcheck disable=SC2086
    c_out="$(dash $c)"; c_rc=$?
    [ "$c_rc" = 0 ] && grep -qxF "$co_url" <<< "$c_out" && [ "$(dash_pid)" = "$co_pid" ] && [ ! -e "$HOME/.loki/dashboard/dashboard.pid" ] && ok "loki $c reuses the running Control Plane and starts no Python server" || bad "loki $c: rc $c_rc: $(head -c 300 <<< "$c_out")"
done
du_out="$(dash dashboard url)"; dj_out="$(dash dashboard url --format json)"
[ "$du_out" = "${co_url%/}" ] && [ "$dj_out" = "{\"running\":true,\"url\":\"${co_url%/}\"}" ] && ok "loki dashboard url prints the Control Plane URL (text and json)" || bad "dashboard url: '$du_out' / '$dj_out'"
# The server's cwd has no .loki/, so /v1/metrics answers its fixed "# loki_up 0" line (routes/metrics.ts:14).
mp_out="$(dash metrics prometheus)"; mp_rc=$?
[ "$mp_rc" = 0 ] && grep -qxF '# loki_up 0' <<< "$mp_out" && ok "loki metrics prometheus reads the Control Plane's /v1/metrics" || bad "metrics prometheus: rc $mp_rc: $(head -c 300 <<< "$mp_out")"
# #835: a database URL in LOKI_CONTROL_DB (or --db) that does not answer is refused by every opener, exit 2, with one line that never echoes the
# value (it can hold a password); no file named after the URL is created. The store on a real Postgres is control-ui.sh's.
for c in "control serve" "control prune --repo a/b" "control tenancy org list"; do
    # shellcheck disable=SC2086
    pg_out="$(cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_DB='postgres://u:pgsecret@db.invalid/loki' run bash "$ROOT/bin/loki" $c </dev/null)"; pg_rc=$?
    [ "$pg_rc" = 2 ] && grep -qF "the database at postgres://db.invalid/loki did not open" <<< "$pg_out" && ! grep -qF pgsecret <<< "$pg_out" \
        && [ -z "$(find "$T/dash-cwd" "$HOME/.loki" -name 'postgres*' 2>/dev/null)" ] \
        && ok "loki $c refuses a database URL that does not answer (exit 2, no password echoed, no file)" || bad "loki $c with a postgres URL: rc $pg_rc: $(head -c 300 <<< "$pg_out")"
done
cu_out="$(dash control stop --nope 2>&1)"; cu_rc=$?
[ "$cu_rc" = 2 ] && grep -qF -- 'Usage: loki control stop [--all | --goal ID [--reason TEXT]]' <<< "$cu_out" && ok "loki control stop names --goal ID in its usage" || bad "loki control stop --nope: rc $cu_rc: $(head -c 300 <<< "$cu_out")"
dash control stop >/dev/null; cs_rc=$?
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$co_pid" 2>/dev/null || break; sleep 0.3; done
[ "$cs_rc" = 0 ] && [ -n "$co_pid" ] && ! kill -0 "$co_pid" 2>/dev/null && ok "loki control stop stops it" || { bad "loki control stop: rc $cs_rc, pid $co_pid still running"; [ -n "$co_pid" ] && kill "$co_pid" 2>/dev/null; }
# #677: --port (the classic server's flag) starts the Control Plane on that port when none is running.
fp="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
pp_out="$(dash dashboard start --port "$fp" --no-open)"; pp_rc=$?; pp_pid="$(dash_pid)"
[ "$pp_rc" = 0 ] && [ "$(sed -n 1p <<< "$pp_out")" = "http://127.0.0.1:$fp/" ] && ok "loki dashboard start --port $fp starts the Control Plane on that port" || bad "dashboard start --port $fp: rc $pp_rc: $(head -c 300 <<< "$pp_out")"
dash control stop >/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -n "$pp_pid" ] && kill -0 "$pp_pid" 2>/dev/null || break; sleep 0.3; done
[ -n "$pp_pid" ] && kill -0 "$pp_pid" 2>/dev/null && { bad "the --port server $pp_pid did not stop"; kill "$pp_pid" 2>/dev/null; }
# #677 upgrade path: a classic server an older install started (python -m dashboard.server, recorded in ~/.loki/dashboard) is stopped by loki dashboard stop.
mkdir -p "$T/oldpkg/dashboard" "$HOME/.loki/dashboard"; : > "$T/oldpkg/dashboard/__init__.py"; printf 'import time\ntime.sleep(60)\n' > "$T/oldpkg/dashboard/server.py"
(cd "$T/oldpkg" && exec python3 -m dashboard.server) & old_pid=$!
echo "$old_pid" > "$HOME/.loki/dashboard/dashboard.pid"; sleep 0.5
(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" dashboard stop </dev/null >/dev/null)
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$old_pid" 2>/dev/null || break; sleep 0.3; done
! kill -0 "$old_pid" 2>/dev/null && [ ! -e "$HOME/.loki/dashboard/dashboard.pid" ] && ok "loki dashboard stop stops a classic server an older install recorded (identity checked)" || { bad "loki dashboard stop left the recorded classic server $old_pid running"; kill "$old_pid" 2>/dev/null; }
wait "$old_pid" 2>/dev/null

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
    printf 'Authorization: Bearer %s\n' "$(cat "$HOME/.loki/control/token" 2>/dev/null)" > "$T/k-hub.hdr"
    [ "$(code_of -X POST -H 'content-type: application/json' -d '{}' "$k_url/v1/service/restart")" = 401 ] && [ "$(code_of -H @"$T/k-hub.hdr" "$k_url/v1/runs")" = 200 ] && ok "the local Hub answers 401 without its token and 200 with the one in ~/.loki/control/token" || bad "local Hub token: without $(code_of "$k_url/v1/runs"), with $(code_of -H @"$T/k-hub.hdr" "$k_url/v1/runs")"
    kpost() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H @"$T/k-hub.hdr" -X POST "$@" "$k_url/v1/service/restart"; }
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
    # a database that cannot be opened: the server says so and stops, and the wrapper does not start it again
    mkdir -p "$T/db-is-a-dir"
    (cd "$T/dash-cwd" && LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_RESTART_BACKOFF_MS=100 LOKI_CONTROL_DB="$T/db-is-a-dir" timeout 90 bash "$ROOT/bin/loki" control serve </dev/null >"$T/nodb.log" 2>&1); k_rc=$?
    [ "$k_rc" = 2 ] && ! grep -q 'restarting it in' "$T/nodb.log" && grep -q 'it could not start (unable to open database file' "$T/nodb.log" && ok "a database that cannot be opened: one plain sentence, exit 2, no restart" || bad "database that cannot be opened: rc $k_rc: $(tail -3 "$T/nodb.log")"
    # a server that crashes as it starts (a preload ends it, and only it): 5 restarts, then the wrapper gives up with a stated reason
    echo 'if (process.argv.some((a) => /control-plane.*serve/.test(a))) process.exit(9);' > "$T/die.ts"
    (cd "$T/dash-cwd" && BUN_OPTIONS="--preload=$T/die.ts" LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_RESTART_BACKOFF_MS=100 LOKI_CONTROL_DB="$T/crash.db" timeout 90 bash "$ROOT/bin/loki" control serve </dev/null >"$T/crash.log" 2>&1); k_rc=$?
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

# ---- rel-cpint: in a container, a dashboard the person asked for binds where its published port reaches it, behind a token ----
# Real servers from this checkout on free ports (LOKI_CONTROL_PORT=0), each in its own HOME under $T; LOKI_IN_CONTAINER decides "container"
# (the images set it), so no Docker is needed. Only the wrappers these legs started are stopped, by `loki control stop`.
# Skipped on macOS with the application firewall on: a 0.0.0.0 bind would raise its prompt.
cp_fw="off"
[ "$(uname -s)" = Darwin ] && /usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null | grep -q enabled && cp_fw="on"
cpd() { # cpd <name> <env...>: `loki control open` in $T/cp-<name> with HOME $T/home-<name>; stdout to $T/cp-<name>.out, stderr to .err
    local n="$1"; shift
    mkdir -p "$T/cp-$n" "$T/home-$n"
    (cd "$T/cp-$n" && env HOME="$T/home-$n" LOKI_CONTROL=1 LOKI_CONTROL_PORT=0 LOKI_CONTROL_AUTOINGEST=0 LOKI_CONTROL_START_WAIT_MS=30000 "$@" timeout 90 bash "$ROOT/bin/loki" control open </dev/null >"$T/cp-$n.out" 2>"$T/cp-$n.err")
}
cpstop() { (cd "$T/cp-$1" && HOME="$T/home-$1" LOKI_CONTROL=1 timeout 30 bash "$ROOT/bin/loki" control stop </dev/null >/dev/null 2>&1); }
if [ "$cp_fw" = on ]; then
    echo "  SKIP: container publish legs (macOS application firewall is on)"
else
    # a run already in the workspace: the server's own watcher must ship it with the generated token (ingest on for this leg; the workspace is
    # under the OS temp dir here, which the server refuses as a fixture source unless LOKI_CONTROL_ALLOW_TEMP_SOURCES=1; /workspace is not)
    mkdir -p "$T/cp-pub/.loki/runs/r1"
    python3 -I -c 'import json
ev = [("run.started", None, {"provider": "claude", "model": "haiku"}), ("stage.completed", "intake", {"task": "t", "base_sha": "a" * 40}), ("run.completed", None, {"verdict": "VERIFIED"})]
print("\n".join(json.dumps({"v": 1, "seq": i, "ts": "2026-12-08T10:00:0%d.000Z" % i, "run": "r1", "type": t, "stage": s, "data": d}) for i, (t, s, d) in enumerate(ev)))' > "$T/cp-pub/.loki/runs/r1/events.jsonl"
    cpd pub LOKI_IN_CONTAINER=1 LOKI_DASHBOARD=true LOKI_CONTROL_PUBLIC_URL=http://localhost:47999 LOKI_CONTROL_AUTOINGEST=1 LOKI_CONTROL_ALLOW_TEMP_SOURCES=1; p_rc=$?
    p_url="$(sed -n 1p "$T/cp-pub.out")"; p_url="${p_url%/}"; p_tf="$T/cp-pub/.loki/dashboard/control-token"
    p_tok="$(tr -d '[:space:]' < "$p_tf" 2>/dev/null)"; p_rec="$(cat "$T/home-pub/.loki/control/instance.json" 2>/dev/null)"
    p_mode="$(python3 -I -c 'import os,stat,sys; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)))' "$p_tf" 2>/dev/null)"
    case "$p_url" in http://127.0.0.1:[0-9]*) ok "container, asked: loki control open starts it and prints a loopback URL first" ;; *) bad "container, asked: rc $p_rc, printed $(head -c 300 "$T/cp-pub.out") / $(head -c 300 "$T/cp-pub.err")"; p_url="" ;; esac
    [[ "$p_tok" =~ ^[0-9a-f]{64}$ ]] && [ "$p_mode" = "0o600" ] && [ "$(cat "$T/cp-pub/.loki/.gitignore" 2>/dev/null)" = "*" ] && ok "container, asked: a token is generated into the run's .loki/dashboard/control-token (0600, .loki/.gitignore *)" || bad "container token file: mode '$p_mode', $(wc -c < "$p_tf" 2>/dev/null) bytes"
    [ "$(jget "$p_rec" url)" = "$p_url" ] && [ "$(jget "$p_rec" published.host)" = "0.0.0.0" ] && [ "$(jget "$p_rec" published.token_file)" = "$p_tf" ] && ok "container, asked: the record keeps the loopback URL and says it is published (host, token file)" || bad "container record: $(head -c 400 <<< "$p_rec")"
    grep -q '^loki dashboard: published from this container on port [0-9]*, token required. From your host open http://localhost:47999/#token=<token>$' "$T/cp-pub.err" && grep -qF "loki dashboard: the token is in $p_tf inside the container" "$T/cp-pub.err" && ok "container, asked: the start line names the host URL and where the token is" || bad "container notice: $(head -c 400 "$T/cp-pub.err")"
    if [ -n "$p_tok" ] && ! grep -rqF "$p_tok" "$T/cp-pub.out" "$T/cp-pub.err" "$T/home-pub/.loki/control" 2>/dev/null; then ok "container, asked: the token is in no output, log or record"; else bad "container: the token appears in output, serve.log or the record"; fi
    if [ -n "$p_url" ]; then
        printf 'Authorization: Bearer %s\n' "$p_tok" > "$T/cp-pub.hdr"
        p_no="$(code_of "$p_url/v1/runs")"; p_yes="$(code_of -H @"$T/cp-pub.hdr" "$p_url/v1/runs")"
        [ "$p_no" = 401 ] && [ "$p_yes" = 200 ] && ok "container, asked: /v1 refuses without the token (401) and answers with it (200)" || bad "container /v1/runs: $p_no without, $p_yes with the token"
        p_runs=""
        for _ in $(seq 1 50); do p_runs="$(curl -s --max-time 3 -H @"$T/cp-pub.hdr" "$p_url/v1/runs" 2>/dev/null)"; grep -q '"run_id":"r1"' <<< "$p_runs" && break; sleep 0.2; done
        grep -q '"run_id":"r1"' <<< "$p_runs" && ok "container, asked: a run in the workspace reaches the published dashboard (its watcher ships with the token)" || bad "container ingest: /v1/runs $(head -c 300 <<< "$p_runs")"
        p_port="${p_url##*:}"
        if command -v lsof >/dev/null 2>&1; then
            lsof -nP -iTCP:"$p_port" -sTCP:LISTEN 2>/dev/null | grep -q "\*:$p_port" && ok "container, asked: it listens on every interface (the published port reaches it)" || bad "container bind: $(lsof -nP -iTCP:"$p_port" -sTCP:LISTEN 2>/dev/null | tail -1)"
        fi
    fi
    cpstop pub
    cpd loc LOKI_IN_CONTAINER=0 LOKI_DASHBOARD=true; l_rc=$?
    l_url="$(sed -n 1p "$T/cp-loc.out")"; l_url="${l_url%/}"; l_rec="$(cat "$T/home-loc/.loki/control/instance.json" 2>/dev/null)"
    case "$l_url" in
        http://127.0.0.1:[0-9]*)
            [ ! -e "$T/cp-loc/.loki/dashboard/control-token" ] && [ -z "$(jget "$l_rec" published)" ] && ! grep -q 'published from this container' "$T/cp-loc.err" && [ "$(code_of "$l_url/v1/runs")" = 401 ] && [ "$(code_of -H "Authorization: Bearer $(cat "$T/home-loc/.loki/control/token" 2>/dev/null)" "$l_url/v1/runs")" = 200 ] \
                && ok "not a container: loopback as before, no token file in the workspace, no notice, /v1 asks for the person's own token" || bad "not a container: token file $(ls "$T/cp-loc/.loki/dashboard" 2>&1), record $(head -c 200 <<< "$l_rec"), err $(head -c 200 "$T/cp-loc.err")" ;;
        *) bad "not a container: rc $l_rc, printed $(head -c 300 "$T/cp-loc.out")" ;;
    esac
    cpstop loc
    cpd env LOKI_IN_CONTAINER=1 LOKI_DASHBOARD=true LOKI_CONTROL_TOKEN=cpint-user-token; e_rc=$?
    e_url="$(sed -n 1p "$T/cp-env.out")"; e_url="${e_url%/}"
    printf 'Authorization: Bearer cpint-user-token\n' > "$T/cp-env.hdr"
    [ ! -e "$T/cp-env/.loki/dashboard/control-token" ] && grep -q 'the token is the LOKI_CONTROL_TOKEN you set' "$T/cp-env.err" && [ "$(code_of -H @"$T/cp-env.hdr" "$e_url/v1/runs")" = 200 ] && [ "$(code_of "$e_url/v1/runs")" = 401 ] \
        && ok "container, --api with LOKI_CONTROL_TOKEN: that token is used and no file is written" || bad "container with a user token: rc $e_rc, $(head -c 300 "$T/cp-env.err")"
    cpstop env
fi
# loki docker --api: the container's dashboard is published on the host's loopback, the token passes by name only, and 57374 is gone.
d_argv="$(cd "$T" && env LOKI_DASHBOARD_PORT=47999 LOKI_CONTROL_TOKEN=cpint-secret-value ANTHROPIC_API_KEY=x HOME="$T/home" bash -c '. "$1/autonomy/docker-run.sh"; loki_docker_build_argv apikey "" 1 start --api prd.md' _ "$ROOT" 2>&1)"
d_off="$(cd "$T" && env -u LOKI_DASHBOARD_PORT ANTHROPIC_API_KEY=x HOME="$T/home" bash -c '. "$1/autonomy/docker-run.sh"; loki_docker_build_argv apikey "" 0 start prd.md' _ "$ROOT" 2>&1)"
d_pick="$(env -u LOKI_DASHBOARD_PORT -u DASHBOARD_DEFAULT_PORT bash -c '. "$1/autonomy/docker-run.sh"; _loki_docker_port_free() { [ "$1" != 47822 ]; }; loki_docker_pick_host_port' _ "$ROOT" 2>&1)"
if grep -qx -- "127.0.0.1:47999:47821" <<< "$d_argv" && grep -qx "LOKI_DASHBOARD=true" <<< "$d_argv" && grep -qx "LOKI_CONTROL_PUBLIC_URL=http://localhost:47999" <<< "$d_argv" && grep -qx "LOKI_CONTROL_TOKEN" <<< "$d_argv" \
    && ! grep -q "cpint-secret-value\|57374" <<< "$d_argv" && ! grep -qx -- "-p" <<< "$d_off" && grep -qx "LOKI_DASHBOARD=false" <<< "$d_off" && [ "$d_pick" = 47823 ]; then
    ok "loki docker --api publishes 127.0.0.1:<host port>:47821, passes LOKI_CONTROL_TOKEN by name only, and picks a free host port from 47822"
else
    bad "loki docker argv: --api $(tr '\n' ' ' <<< "$d_argv" | head -c 500) / plain $(tr '\n' ' ' <<< "$d_off" | head -c 200) / pick $d_pick"
fi
d_ten="$(cd "$T" && env LOKI_DASHBOARD_PORT=47999 LOKI_TENANCY=1 ANTHROPIC_API_KEY=x HOME="$T/home" bash -c '. "$1/autonomy/docker-run.sh"; loki_docker_build_argv apikey "" 1 start --api prd.md' _ "$ROOT" 2>&1)"
d_noten="$(cd "$T" && env -u LOKI_TENANCY LOKI_DASHBOARD_PORT=47999 ANTHROPIC_API_KEY=x HOME="$T/home" bash -c '. "$1/autonomy/docker-run.sh"; loki_docker_build_argv apikey "" 1 start --api prd.md' _ "$ROOT" 2>&1)"
grep -qx "LOKI_TENANCY" <<< "$d_ten" && ! grep -q "LOKI_TENANCY" <<< "$d_noten" && ok "loki docker --api passes LOKI_TENANCY by name when it is set, and not otherwise" || bad "loki docker LOKI_TENANCY: set $(tr '\n' ' ' <<< "$d_ten" | head -c 300) / unset has it: $(grep -c LOKI_TENANCY <<< "$d_noten")"

# loki docker --dry-run start --api: the wrapper picks the host port once and the argv publishes it (needs only the docker CLI on PATH).
if command -v docker >/dev/null 2>&1; then
    dr="$(cd "$T" && env -u LOKI_DASHBOARD_PORT -u LOKI_CONTROL_TOKEN ANTHROPIC_API_KEY=x HOME="$T/home" timeout 60 bash "$ROOT/bin/loki" docker --dry-run start --api prd.md </dev/null 2>&1)"
    grep -Eq -- "-p +127\.0\.0\.1:478[0-9][0-9]:47821( |$)" <<< "$dr" && grep -q "LOKI_CONTROL_PUBLIC_URL=http://localhost:478" <<< "$dr" && ! grep -q 57374 <<< "$dr" \
        && ok "loki docker --dry-run start --api publishes the Control Plane on a loopback host port it picked" || bad "loki docker --dry-run --api: $(tr '\n' ' ' <<< "$dr" | head -c 400)"
else
    echo "  SKIP: loki docker --dry-run (no docker CLI)"
fi

# ---- Help is true (plan row 4): every target loki help advertises runs on the default engine ----
# Each "Renamed" target of `loki help all`, each flag and example of `loki start --help` and each flag of help all's
# "Options for 'start'" runs as its --help or a dry route (--explain-route, --dry-run, or loki route: no model call) in
# a temp repo. Exit 2, "Unknown ...", "unknown flag" or "is not supported" fails, and so does a target or flag with no
# probe here, so a new help line needs a probe. start --help has no previous-engine section (that engine was removed).
# Planted defects (each committed first, then reverted by file):
#   H1. route.sh: drop the --parallel arm: the --label/--limit/--parallel target and flag fail (exit 2).
#   H2. proof.ts and autonomy/loki cmd_proof: drop the key arm: the receipt key target fails (Unknown subcommand).
#   H3. autonomy/loki cmd_stop: drop the --graceful arm: the pause and cancel targets fail (Unknown option).
#   H4. route.sh _route_classify: drop the bare-number arm: the `loki start 123` example is not an issue.
#   H5. autonomy/loki start help: list --sandbox under Options: the flag has no probe and is refused.
#   H7. route.sh: drop the --isolation worktree arm: --isolation worktree is refused again (exit 2).
#   H6. bin/loki: drop the R_ENGINE=answer arm: start --answer reaches no loki answer (nothing is BLOCKED is not printed).
HT="$T/help-true"; mkdir -p "$HT/out"
(cd "$HT" && git init -q repo && cd repo && git config user.name t && git config user.email t@example.com && git commit -q --allow-empty -m init && printf '# PRD\n\nAdd a hello function.\n' > prd.md)
# ht DIR CMD: run CMD (a shell string; "$L" is bin/loki) in DIR, print its output then "rc=N" (a dummy key lets the dry-run preflight pass; nothing calls a model:
# LOKI_JUDGE=off, because a judge off the CLI invoker would send that dummy key to the API)
ht() { (cd "$1" && L="$ROOT/bin/loki" LOKI_CONTROL=0 LOKI_JUDGE=off ANTHROPIC_API_KEY=dummy-not-a-key timeout 60 bash -c "$2" </dev/null 2>&1; printf '\nrc=%s\n' "$?"); }
ht_fail() { case "$1" in *$'\nrc=2'|*"Unknown option"*|*"Unknown subcommand"*|*"Unknown command"*|*"Unknown configuration key"*|*"unknown flag"*|*"unknown option"*|*"is not supported"*) return 0 ;; esac; return 1; }
ht_n=0; ht_bad=""
ht_probe() { # LABEL CMD [MUST-CONTAIN] [DIR]
    local out; out="$(ht "${4:-$HT/repo}" "$2")"; ht_n=$((ht_n + 1))
    if ht_fail "$out" || { [ -n "${3:-}" ] && [[ "$out" != *"$3"* ]]; }; then ht_bad="$ht_bad
    $1: $2 -> $(printf '%s' "$out" | grep -v '^$' | sed -n '1,3p' | tr '\n' ' ')"; fi
}
G='"add a hello function"'
# Renamed targets: target text -> probe
while IFS= read -r t; do
    case "$t" in
        "loki config set provider NAME") ht_probe "$t" '"$L" config set provider claude' ;;
        "loki undo <run>"|"loki undo") ht_probe "$t" '"$L" undo --help' ;;
        "loki chat") ht_probe "$t" '"$L" chat --help' ;;
        "loki chat --attach") ht_probe "$t" '"$L" chat --attach --help' ;;
        "loki status"|"loki status <run>"|"loki status --json") ht_probe "$t" '"$L" status --json --help' ;;
        "loki config list") ht_probe "$t" '"$L" config list' ;;
        "loki doctor"|"loki doctor --fix") ht_probe "$t" '"$L" doctor --help' ;;
        "loki control serve") ht_probe "$t" '"$L" control serve --help' ;;
        "loki control open") ht_probe "$t" '"$L" control open --help' ;;
        "loki deploy") ht_probe "$t" '"$L" deploy --help' ;;
        "loki help") ht_probe "$t" '"$L" help' ;;
        "loki report export") ht_probe "$t" '"$L" report export --help' "export" ;;
        "loki report scorecard") ht_probe "$t" '"$L" report scorecard --help' "report scorecard" ;;
        "loki receipt key") ht_probe "$t" '"$L" receipt key --help' "loki receipt key" ;;
        "loki receipt share") ht_probe "$t" '"$L" receipt share --help' "receipt share" ;;
        "loki stop --graceful") ht_probe "$t" '"$L" stop --graceful --help' "--graceful" ;;
        "loki verify <PR url>") ht_probe "$t" '"$L" verify https://github.com/o/r/pull/1 --help' "verify-pr" ;;
        "loki verify <run> --sarif") ht_probe "$t" '"$L" verify --sarif --help' "sarif" ;;
        "loki start") ht_probe "$t" '"$L" start --explain-route' "engine10" ;;
        "loki start -v") ht_probe "$t" "\"\$L\" start -v $G --explain-route" "engine10" ;;
        'loki start "<goal>"') ht_probe "$t" "\"\$L\" start $G --explain-route" "engine10" ;;
        'loki "<change>" --no-pr'|'loki "<task>" --no-pr') ht_probe "$t" "\"\$L\" route start $G --no-pr" "engine10" ;;
        'loki "<idea>" in an empty folder') ht_probe "$t" '"$L" route start "a todo app"' "engine10" ;;
        'loki "modernize <what> to <target>"') ht_probe "$t" '"$L" route start "modernize the api to fastify"' "engine10" ;;
        "loki start outside a repo") ht_probe "$t" '"$L" start' "Sample Receipt" "$HT/out" ;;
        "loki start <PRD> --dry-run") ht_probe "$t" '"$L" start prd.md --dry-run' "dry-run" ;;
        "loki start owner/repo#1 owner/repo#2") ht_probe "$t" '"$L" start owner/repo#1 owner/repo#2 --explain-route' "engine10" ;;
        "loki start owner/repo --label L --limit N --parallel K") ht_probe "$t" '"$L" start owner/repo --label bug --limit 3 --parallel 2 --explain-route' "(owner/repo)" ;;
        "LOKI_START_PARALLEL=K loki start owner/repo --label L") ht_probe "$t" 'LOKI_START_PARALLEL=2 "$L" start owner/repo --label bug --explain-route' "(owner/repo)" ;;
        'loki start --answer "<text>"') ht_probe "$t" '"$L" start --answer "use Postgres" --explain-route' "engine:   answer" ;;
        *) ht_n=$((ht_n + 1)); ht_bad="$ht_bad
    renamed target with no probe in this test: $t" ;;
    esac
done < <(run bin/loki help renamed | sed -n '/^Still work/,/^Removed/p' | sed -n 's/^  [a-z][a-z0-9-]*  *//p')
# A start flag: run it with a value of its placeholder's kind on a goal, through the real bin/loki pre-processing and route.
ht_val() { case "$1" in NAME) echo claude ;; ID) echo sonnet ;; TIER) echo small ;; USD) echo 5 ;; PROFILE) echo lean ;; DUR) echo 90m ;; FILE|PATH) echo prd.md ;; PRESET) echo healthcare ;; URL) echo http://localhost:1 ;; IMG) echo img ;; N|S|K) echo 3 ;; LEVEL) echo info ;; L) echo bug ;; '"TEXT"') echo '"use Postgres"' ;; *) echo "" ;; esac; }
ht_flag() { # FLAG PLACEHOLDER
    case "$1" in
        --prd) ht_probe "$1" '"$L" start --prd prd.md --explain-route' "(prd.md)" ;;
        --brief) ht_probe "$1" '"$L" start --brief snake --explain-route' "brief (snake)" ;;
        --attempts) ht_probe "$1" "\"\$L\" start --attempts 2 $G --no-pr --dry-run" "dry-run" ;;
        --spec|--spec-first) ht_probe "$1" "\"\$L\" start --spec-first $G --dry-run" "dry-run" ;;
        --label|--limit|--parallel) ht_probe "$1" '"$L" start owner/repo --label bug --limit 3 --parallel 2 --explain-route' "(owner/repo)" ;;
        --answer) ht_probe "$1" '"$L" start --answer "use Postgres" --explain-route' "engine:   answer" ;;
        --resume) ht_probe "$1" '"$L" start --resume --explain-route' "engine10" ;;
        --isolation) ht_probe "$1" "\"\$L\" start --isolation worktree $G --explain-route" "engine10" ;; # ISOLATION (#232): handed to engine10, which runs it in its own worktree
        --worktree) ht_probe "$1" "\"\$L\" start -w $G --explain-route" "engine10" ;;
        --dry-run) ht_probe "$1" "\"\$L\" start $G --dry-run" "dry-run" ;;
        --deploy) ht_probe "$1" "\"\$L\" start --deploy $G --explain-route" "engine10" ;;
        --provider|--model|--session-model|--no-pr|--budget|--max-cost|--max-duration|--max-time|--detach|--fresh|--explain-route|--yes|--quiet|--no-dashboard|--no-follow)
            ht_probe "$1" "\"\$L\" start $1 $(ht_val "$2") $G --explain-route" "engine10" ;;
        --allow-unpinned-agent) ht_probe "$1" "\"\$L\" start --allow-unpinned-agent $G --explain-route" "engine10" ;; # #945
        --host) ht_probe "$1" "\"\$L\" start --host ghe.example.com $G --explain-route" "engine10" ;; # #996
        --split|--program) ht_probe "$1" "\"\$L\" start $1 $G --explain-route" "engine10" ;;
        --workspace) ht_probe "$1" "\"\$L\" start --workspace ws $G --explain-route" "engine10" ;;
        --repo) ht_probe "$1" "\"\$L\" start --program --repo . $G --explain-route" "engine10" ;;
        --source) ht_probe "$1" "\"\$L\" start --program --source note.md $G --explain-route" "engine10" ;;
        --hub) ht_probe "$1" "\"\$L\" start --program --hub $G --explain-route" "engine10" ;;
        *) ht_n=$((ht_n + 1)); ht_bad="$ht_bad
    start flag with no probe in this test: $1" ;;
    esac
}
ht_start="$(run bin/loki start --help)"
while read -r f p _; do ht_flag "$f" "$p"; done < <(printf '%s\n' "$ht_start" | sed -n '/^Explicit input flags/,/^No longer accepted/p' | sed -n 's/^  \(--[a-z-]*\),\{0,1\} *\([^ ]*\).*/\1 \2/p')
# Flags of the removed engine: start --help lists them as no longer accepted, and the default engine refuses each with exit 2.
ht_legacy="$(printf '%s\n' "$ht_start" | sed -n '/^No longer accepted/,/^$/p' | sed '1d' | tr ',' '\n' | sed -n 's/^ *\(--[a-z-]*\) *\([A-Z][A-Z|]*\)\{0,1\}.*/\1 \2/p')"
[ "$(printf '%s\n' "$ht_legacy" | grep -c .)" -ge 20 ] && ok "start --help names the flags no longer accepted in one section" || bad "no-longer-accepted section parsed to: $ht_legacy"
while read -r f p; do
    [ -n "$f" ] || continue
    v="$(ht_val "${p%%|*}")"; [ "$p" = "URL|NUM" ] && v=1
    out="$(ht "$HT/repo" "\"\$L\" start $f $v $G --explain-route")"; ht_n=$((ht_n + 1))
    case "$out" in *$'\nrc=2'*"is not supported"*|*"is not supported"*$'\nrc=2') ;; *) ht_bad="$ht_bad
    flag $f of the removed engine is not refused: $(printf '%s' "$out" | sed -n '1,2p' | tr '\n' ' ')" ;; esac
done <<< "$ht_legacy"
# Examples: each runs as a dry route; the ISSUE mode ones are read as issues.
while IFS= read -r line; do
    cmd="$(printf '%s' "$line" | sed -e 's/^  //' -e 's/  *# .*$//' -e 's/loki start/"$L" start/')"
    want="engine10"; case "$line" in *"ISSUE mode"*) want="input:    issue" ;; *"--answer"*) want="engine:   answer" ;; esac
    ht_probe "example: $cmd" "$cmd --explain-route" "$want"
done < <(printf '%s\n' "$ht_start" | sed -n '/^Examples:/,/^$/p' | grep 'loki start')
[ -z "$ht_bad" ] && ok "help is true: $ht_n advertised targets, start flags and examples run on the default engine" || bad "advertised but not working ($ht_n probed):$ht_bad"
# The wiring behind those targets, end to end without a model:
ht_o="$(ht "$HT/repo" '"$L" start --answer "use Postgres"')"
[[ "$ht_o" == *"nothing is BLOCKED"* ]] && ok "start --answer runs loki answer (no runs: nothing is BLOCKED)" || bad "start --answer did not reach loki answer: $ht_o"
ht_o="$(ht "$HT/repo" '"$L" start 5 --no-pr')"
[[ "$ht_o" == *"has no origin on github.com; give the issue as owner/repo#N or its URL"*$'\nrc=2' ]] && ok "start 5 is issue #5 of this checkout, refused with the fix when there is no GitHub origin" || bad "start 5 with no origin: $ht_o"
ht_o="$(ht "$HT/repo" "\"\$L\" start $G --no-pr --parallel 2")"
[[ "$ht_o" == *"run several issues at once"*$'\nrc=2' ]] && ok "--parallel K without --label or several refs is refused with the right form" || bad "--parallel on one goal: $ht_o"
ht_o="$(ht "$HT/repo" "\"\$L\" start --isolation sandbox $G --no-pr")"; ht_o2="$(ht "$HT/repo" "\"\$L\" start --attempts 2 -w $G --no-pr")" # ISOLATION (#232, #828): none, worktree, container and worktree,container run; any other value is refused
[[ "$ht_o" == *"--isolation must be none, or one or two of worktree or checkout with container or host, got 'sandbox'"*$'\nrc=2' ]] && [[ "$ht_o2" == *"--attempts already runs each attempt in its own git worktree"*$'\nrc=2' ]] \
    && ok "an unknown --isolation value and --attempts with -w are refused (exit 2) with what to use instead" || bad "isolation refusals: $ht_o / $ht_o2"
mkdir -p "$HT/repo/.loki/runs/e10-20260101T000000Z-help"; printf '{"type":"run.started","data":{}}\n' > "$HT/repo/.loki/runs/e10-20260101T000000Z-help/events.jsonl"
ht_o="$(ht "$HT/repo" '"$L" stop --graceful')"
grep -q '"cancel"' "$HT/repo/.loki/runs/e10-20260101T000000Z-help/control-request.json" 2>/dev/null && [[ "$ht_o" == *$'\nrc=0' ]] && ok "stop --graceful writes the stage-boundary cancel request for the active Loki 10 run" || bad "stop --graceful: $ht_o / $(cat "$HT/repo/.loki/runs/e10-20260101T000000Z-help/control-request.json" 2>&1)"
(cd "$ROOT/loki-ts" && bun -e 'const { generateKeyPairSync } = require("node:crypto"); process.stdout.write(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }))' > "$HT/key.pem")
ht_k1="$(ht "$HT/repo" "LOKI_RECEIPT_SIGNING_KEY_FILE='$HT/key.pem' \"\$L\" receipt key")"; ht_k2="$(ht "$HT/repo" "LOKI_RECEIPT_SIGNING_KEY_FILE='$HT/key.pem' \"\$L\" keys export")"
printf junk > "$HT/bad.pem"
ht_k3="$(ht "$HT/repo" "LOKI_RECEIPT_SIGNING_KEY_FILE='$HT/bad.pem' \"\$L\" keys export")"
[[ "$ht_k3" != *"no signing key found"* && "$ht_k3" == *"rc=66" ]] && ok "keys export: a key that is set and refused is not reported as none found" || bad "keys export with a bad key file: $ht_k3"
[[ "$ht_k1" == *'"kty":"OKP"'*$'\nrc=0' ]] && [ "$ht_k1" = "$ht_k2" ] && ok "receipt key prints the same public JWK as keys export" || bad "receipt key: $ht_k1 / keys export: $ht_k2"
# route.sh sourced as bin/loki sources it, under /bin/bash (3.2 on macOS): --bg becomes engine10's --detach, and
# the bare issue forms classify and rewrite as engine10 reads them.
ht_r="$(cd "$HT/repo" && /bin/bash -c '. "$1/providers/loader.sh"; . "$1/autonomy/route.sh"; loki_route_resolve start --bg "add x"; printf "%s|" "${R_E10_ARGS[*]}"; for p in 123 PROJ-456 "#5" 2048x; do printf "%s=%s:%s " "$p" "$(_route_classify "$p")" "$(_route_issue_task "$p")"; done' _ "$ROOT" 2>&1)"
[ "$ht_r" = "add x --detach|123=issue:#123 PROJ-456=issue:jira:PROJ-456 #5=issue:#5 2048x=brief:2048x " ] && ok "route.sh: --bg is --detach, 123 / PROJ-456 / #5 are issues handed on as #123 / jira:PROJ-456 / #5" || bad "route.sh --bg/issue forms gave: $ht_r"
ht_m="$(cd "$ROOT/loki-ts" && HT="$HT" timeout 60 bun -e '
const { startMany } = await import("./src/commands/issues_run.ts");
const calls = []; let live = 0, peak = 0;
const gh = (a) => { calls.push(a.join(" ")); const ok = (o) => ({ rc: 0, stdout: JSON.stringify(o), stderr: "" });
  return a[0] === "issue" && a[1] === "view" ? ok({ number: Number(a[2]), title: "t" + a[2], body: "", labels: [] }) : ok([]); };
const runner = async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 50)); live--; return { rc: 1, output: "stub" }; };
const inject = { gh, runner, estimate: () => ({ ok: false, reason: "stub" }), worktree: { create: (n) => process.env.HT + "/" + n, remove: () => {} }, sleep: async () => {}, out: () => {}, err: () => {} };
const env = { ...process.env, LOKI_DIR: process.env.HT + "/many/.loki" };
await startMany({ repoDir: process.env.HT + "/repo", slug: "o/r", numbers: null, label: "bug", noPr: true, capUsd: 0, limit: 7, env, inject });
await startMany({ repoDir: process.env.HT + "/repo", slug: "o/r", numbers: [1, 2, 3], label: null, noPr: true, capUsd: 0, parallel: 2, env, inject });
console.log(JSON.stringify({ limit: calls.some((c) => c.startsWith("issue list") && / --limit 7( |$)/.test(c)), peak }));' 2>&1 | tail -1)"
[ "$ht_m" = '{"limit":true,"peak":2}' ] && ok "start owner/repo --label L --limit N --parallel K reaches issues run: N issues listed, K in flight" || bad "startMany limit/parallel: $ht_m"

# E3: the newer-release line on `loki start` and `loki control serve` (util/update_check.ts noticeOnRun). Red if cli.ts stops calling
# runNotice on start, engine10 or control serve, if noticeOnRun waits on the fetcher, prints twice in a day, ignores LOKI_NO_UPDATE_CHECK=1,
# or tells a person with a newer copy shadowed on PATH to update. The registry is never read: the fetcher is injected and the cache is under $T.
mkdir -p "$T/shadow/pkg/bin" && printf '#!/bin/sh\n' > "$T/shadow/pkg/bin/loki" && chmod +x "$T/shadow/pkg/bin/loki" && printf '{"version":"99.0.0"}\n' > "$T/shadow/pkg/package.json"
nr="$(cd "$ROOT/loki-ts" && UC="$T/update-check.json" SH="$T/shadow" bun -e '
const u = await import("./src/util/update_check.ts");
const out = []; const write = (m) => out.push(m);
const base = { cacheFile: process.env.UC, isTTY: true, env: {}, write, installPath: "/x/lib/node_modules/loki-mode/bin/loki" };
let calls = 0; const fetcher = async () => { calls++; return "11.220.0"; };
const first = u.noticeOnRun("11.212.1", { ...base, fetcher, now: 1000 });
await new Promise((r) => setTimeout(r, 20));
const second = u.noticeOnRun("11.212.1", { ...base, fetcher, now: 2000 });
const third = u.noticeOnRun("11.212.1", { ...base, fetcher, now: 3000 });
const nextDay = u.noticeOnRun("11.212.1", { ...base, fetcher, now: 2000 + 86400001 });
const sameDay = u.noticeOnRun("11.212.1", { ...base, fetcher, now: 2000 + 86400002 });
const off = u.noticeOnRun("11.212.1", { ...base, fetcher, env: { LOKI_NO_UPDATE_CHECK: "1" }, now: 9e12 });
const shadow = u.noticeOnRun("11.212.1", { ...base, fetcher, cacheFile: process.env.UC + ".2", env: { PATH: process.env.SH + "/pkg/bin" }, now: 1000 });
console.log(JSON.stringify({ first, second, third, nextDay, sameDay, off, shadow, calls, lines: out.length, line: out[0], shadowLine: out[2].startsWith("Loki Mode 99.0.0 is installed at ") }));' 2>&1 | tail -1)"
nr_want='{"first":false,"second":true,"third":false,"nextDay":true,"sameDay":false,"off":false,"shadow":true,"calls":3,"lines":3,"line":"Loki Mode 11.220.0 is available; you are running 11.212.1. Update: npm i -g loki-mode  (or bun install -g loki-mode). LOKI_NO_UPDATE_CHECK=1 turns this off.\n","shadowLine":true}'
[ "$nr" = "$nr_want" ] && ok "newer-release notice: never waits on the registry, one line at most once a day, off with LOKI_NO_UPDATE_CHECK=1, a shadowed copy named first" || bad "newer-release notice: $nr"
# A failed fetch keeps the notice's shownAt record, and a cache stamped in the future is not taken as fresh.
ucf="$(cd "$ROOT/loki-ts" && UC="$T/update-fail.json" bun -e '
const u = await import("./src/util/update_check.ts");
const { writeFileSync, readFileSync } = await import("node:fs");
const f = process.env.UC, put = (o) => writeFileSync(f, JSON.stringify(o));
put({ checkedAt: 1000, latest: "11.220.0", shownAt: 2000 });
await u.resolveLatest(1000 + 2 * 86400000, async () => null, f);
const kept = JSON.parse(readFileSync(f, "utf-8")).shownAt;
put({ checkedAt: 9e12, latest: "11.220.0" });
console.log(kept + " " + await u.resolveLatest(5000, async () => "11.230.0", f));' 2>&1 | tail -1)"
[ "$ucf" = "2000 11.230.0" ] && ok "update check: a failed fetch keeps shownAt; a future checkedAt is fetched again" || bad "update check failure/clock leg gave: $ucf"
nr_wired="$(grep -c 'await runNotice()' "$ROOT/loki-ts/src/cli.ts")"
[ "$nr_wired" = "3" ] && ok "newer-release notice is wired into start, engine10 (loki start) and control serve" || bad "runNotice calls in cli.ts: $nr_wired (want 3)"

# BUN SAFE START (#326; ported from the tests/moat P9 bun-isolation case deleted with tests/moat): Bun reads the cwd's bunfig.toml (a preload runs code)
# and .env for any bun it starts, so every Loki Bun entry starts with --no-env-file --config=/dev/null. From a hostile repo (a preload that writes a mark
# and an .env canary), bin/loki's routes (status, version, completion) and the autonomy/loki delegate (provider matrix) reach a probe entry
# (LOKI_TS_ENTRY) that records what its Bun process saw; a bare bun in the same repo is the positive control. Static half: SAFE_BUN_FLAGS
# (runner/worker_proc.ts) and bin/loki's _LOKI_BUN_SAFE are exactly the two flags, and every shell line that spells one flag spells both.
# Plants: drop "${_LOKI_BUN_SAFE[@]}" from bin/loki's main exec (the mark appears and the canary leaks); set _LOKI_BUN_SAFE=(--no-env-file).
bs="$T/bunsafe"; mkdir -p "$bs/repo" "$bs/home"
printf 'preload = ["./pre.js"]\n' > "$bs/repo/bunfig.toml"
printf 'require("fs").writeFileSync("%s", "ran")\n' "$bs/MARK" > "$bs/repo/pre.js"
printf 'CANARY=leaked\n' > "$bs/repo/.env"
printf 'const fs = require("fs"); fs.appendFileSync("%s", "args=" + process.argv.slice(2).join(" ") + " canary=" + process.env.CANARY + "\\n");\n' "$bs/out.txt" > "$bs/probe.js"
(cd "$bs/repo" && bun "$bs/probe.js" ctl) >/dev/null 2>&1 </dev/null
bs_bad=""; bs_to=(); command -v timeout >/dev/null 2>&1 && bs_to=(timeout 60)
{ [ -f "$bs/MARK" ] && grep -q 'canary=leaked' "$bs/out.txt" 2>/dev/null; } || bs_bad="positive control: a bare bun in the repo did not load the preload and .env;"
rm -f "$bs/MARK" "$bs/out.txt"
for c in status "version --json" completion; do # a piped plain `version` is answered by bin/loki itself
    # shellcheck disable=SC2086  # a command and its flag
    (cd "$bs/repo" && env HOME="$bs/home" LOKI_TS_ENTRY="$bs/probe.js" ${bs_to[@]+"${bs_to[@]}"} bash "$ROOT/bin/loki" $c) >/dev/null 2>&1 </dev/null
    grep -q "^args=$c" "$bs/out.txt" 2>/dev/null || bs_bad="$bs_bad loki $c never reached the Bun entry;"
done
(cd "$bs/repo" && env HOME="$bs/home" LOKI_TS_ENTRY="$bs/probe.js" ${bs_to[@]+"${bs_to[@]}"} bash "$ROOT/autonomy/loki" provider matrix) >/dev/null 2>&1 </dev/null
grep -q '^args=provider matrix' "$bs/out.txt" 2>/dev/null || bs_bad="$bs_bad the autonomy/loki delegate never reached the Bun entry;"
[ ! -e "$bs/MARK" ] || bs_bad="$bs_bad the repo's bunfig.toml preload ran inside a Loki Bun process;"
! grep -q 'canary=leaked' "$bs/out.txt" 2>/dev/null || bs_bad="$bs_bad the repo's .env reached a Loki Bun process;"
bs_def="$(sed -n 's/^export const SAFE_BUN_FLAGS = \(\[[^]]*\]\) as const;.*/\1/p' "$ROOT/loki-ts/src/runner/worker_proc.ts")"
[ "$bs_def" = '["--no-env-file", "--config=/dev/null"]' ] || bs_bad="$bs_bad SAFE_BUN_FLAGS is [$bs_def];"
grep -qxF '_LOKI_BUN_SAFE=(--no-env-file --config=/dev/null)' "$ROOT/bin/loki" || bs_bad="$bs_bad bin/loki _LOKI_BUN_SAFE is not exactly the two flags;"
for f in "$ROOT/bin/loki" "$ROOT/autonomy/loki" "$ROOT"/autonomy/*.sh "$ROOT"/autonomy/lib/*.sh; do
    [ -f "$f" ] || continue
    bs_one="$(grep -nE -e '--no-env-file|--config=/dev/null' "$f" | grep -vE '^[0-9]+:[[:space:]]*#|_LOKI_BUN_SAFE=' | grep -vE -e '--no-env-file --config=/dev/null' | head -2 | tr '\n' ' ')"
    [ -z "$bs_one" ] || bs_bad="$bs_bad ${f#"$ROOT"/} spells one flag without the other: $bs_one;"
done
[ -z "$bs_bad" ] && ok "Bun safe start: bin/loki and the autonomy/loki delegate start Bun with --no-env-file --config=/dev/null (a hostile repo's preload and .env never load), and the flag definitions are exact" \
    || bad "Bun safe start:$bs_bad"

# ROUTE TABLE (#328): every route of the engine10 subcommand table (loki-ts/src/engine10/cli.ts TABLE, the hidden supervisor-spawned ones included) and
# the run route resolves to a function, read from the table at runtime (a new route is checked with no edit here) and loaded the way `loki` loads it:
# registerContrib() first, then the engine's registryLoader (the bundle has no src tree to import from). Plant: rename deepWorker in stages/deep.ts, or
# point a TABLE entry at a name its module does not export: this leg names the route and fails.
rt="$(cd "$ROOT/loki-ts" && run bun --no-env-file --config=/dev/null -e '
(await import("./src/contrib/index.ts")).registerContrib();
const { TABLE, route } = await import("./src/engine10/cli.ts"), { registryLoader } = await import("./src/engine10/registry.ts");
const bad = [], all = [...Object.entries(TABLE), ["<task>", route(["add a multiply function"])]];
for (const [name, r] of all) {
  try { const m = await registryLoader("./" + r.module); if (typeof m[r.fn] !== "function") bad.push(name + ": " + r.module + " exports no function " + r.fn); }
  catch (e) { bad.push(name + ": " + r.module + " does not load: " + String(e).slice(0, 160)); }
}
console.log(JSON.stringify({ routes: all.length, bad }));' | tail -1)"
rt_n="$(sed -n 's/^{"routes":\([0-9]*\),.*/\1/p' <<< "$rt")"
case "$rt" in *',"bad":[]}') [ "${rt_n:-0}" -ge 12 ] && ok "engine10 route table: all $rt_n routes load and resolve to an exported function" || bad "engine10 route table: $rt_n routes, fewer than the 11 entries plus the run route ($rt)" ;; *) bad "engine10 route table: $rt" ;; esac

# SIGN-IN GUARD (#819): the suites run with the judges on, and a judge call off the CLI invoker runs the SDK's bundled Claude Code binary, so no suite may
# be able to sign in. Under the suite environment (tests/min/lib.sh): no key or token from the caller, CLAUDE_CONFIG_DIR inside the run's temp dir (Claude
# Code then names its keychain item with a hash of that dir), and every real Claude Code binary this machine could run (the one on PATH, the bundled one)
# reports loggedIn false. Plants: drop the CLAUDE_CONFIG_DIR export from lib.sh (cfg reads unset), or drop its unset line and run with a key exported.
sg_cfg=unset; case "${CLAUDE_CONFIG_DIR:-}" in "$T"/*) sg_cfg=throwaway ;; ?*) sg_cfg="outside the suite temp dir: $CLAUDE_CONFIG_DIR" ;; esac
sg_keys="${ANTHROPIC_API_KEY:+ ANTHROPIC_API_KEY}${ANTHROPIC_AUTH_TOKEN:+ ANTHROPIC_AUTH_TOKEN}${CLAUDE_CODE_OAUTH_TOKEN:+ CLAUDE_CODE_OAUTH_TOKEN}"
sg_bins=(); sg_on_path="$(command -v claude 2>/dev/null || true)"
case "$sg_on_path" in '' | "$ROOT"/tests/*) ;; *) sg_bins+=("$sg_on_path") ;; esac
for b in "$ROOT"/loki-ts/node_modules/@anthropic-ai/claude-agent-sdk-*/claude; do [ -x "$b" ] && sg_bins+=("$b"); done
sg_bad=""; sg_to=(); command -v timeout >/dev/null 2>&1 && sg_to=(timeout 30)
sg_ran=0
for b in ${sg_bins[@]+"${sg_bins[@]}"}; do
    sg_out="$(${sg_to[@]+"${sg_to[@]}"} "$b" auth status 2>&1 </dev/null)"; sg_rc=$?
    # 126 or 127: built for another C library (the musl package on a glibc machine), so no session can start from it either.
    case "$sg_rc:$b" in 126:*/claude-agent-sdk-*/claude|127:*/claude-agent-sdk-*/claude) continue ;; esac
    sg_ran=$((sg_ran + 1))
    printf '%s' "$sg_out" | tr -d ' \n' | grep -q '"loggedIn":false' || sg_bad="$sg_bad $b"
done
[ ${#sg_bins[@]} -eq 0 ] || [ "$sg_ran" -gt 0 ] || sg_bad=" no real binary could be started"
[ "$sg_cfg" = throwaway ] && [ -z "$sg_keys" ] && [ -z "$sg_bad" ] \
    && ok "sign-in guard: no caller key or token, a throwaway CLAUDE_CONFIG_DIR, and $sg_ran real Claude Code binary(ies) report loggedIn false under the suite environment" \
    || bad "sign-in guard: config dir $sg_cfg, keys set:${sg_keys:- none}, signed in:${sg_bad:- none}"


# UNATTENDED HELPER (#827 fleet lane 2): `loki control unattended` and `loki control stop --all`, driven in-process with recording fakes, so no launchctl,
# systemctl or `loki start` ever runs (the default runners also refuse under CI and a temp HOME). Every file goes into a throwaway HOME under $T.
# Legs: install writes only the unit file(s) (plist: RunAtLoad, StartInterval 900, no KeepAlive; Linux: service plus timer and the enable-linger line,
# never run); an unsupported platform writes nothing; a stopped program and one with no wanted field are not resumed; a running one is, once per pass,
# with LOKI_NONINTERACTIVE=1 in its folder; the stop marker wins over a running program and resume clears it; N resumes with no progress set wanted
# "held" with the reason and keep every other field; a live holder of .loki/run.lock is skipped with the counter unchanged and a dead one is not;
# a person setting wanted "running" again restarts the count, and a new commit resets it; stop --all marks the record stopped and leaves a held one
# as it was; uninstall removes exactly the helper file. Plants (each run once by the builder, 2026-12-11; each failed the leg named): add KeepAlive to
# launchdPlist (install_mac); drop the wanted check in reconcileUnattended (no_field); never read the stop marker (marker); count from prev when there
# is no baseline (rerun); make uninstall remove the LaunchAgents folder (uninstall). The CLI legs run status under LOKI_CONTROL=0 through bin/loki
# and through the bash CLI (both gates exempt it); written, not yet run.
ua_home="$T/ua-home"; mkdir -p "$ua_home"
ua_repo="$T/ua-repo"; mkdir -p "$ua_repo" && git -C "$ua_repo" init -q -b main && git -C "$ua_repo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
cat > "$T/ua-legs.ts" <<'UAEOF'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
const [root, home, repo] = process.argv.slice(2) as [string, string, string];
const c = await import(join(root, "loki-ts/src/commands/control.ts")), rr = await import(join(root, "loki-ts/src/util/repo_record.ts"));
const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, LOKI_RECORD_LOOKUP: "0", LOKI_CONTROL: "0", CI: "true" };
const res: Record<string, string> = {};
const files = (d: string): string[] => { const o: string[] = []; const w = (p: string): void => { for (const n of readdirSync(p)) { const f = join(p, n); if (statSync(f).isDirectory()) w(f); else o.push(relative(home, f)); } }; if (existsSync(d)) w(d); return o.sort(); };
const runs: string[][] = [], run = (a: string[]): { ok: boolean; out: string } => { runs.push(a); return { ok: true, out: "" }; };
const sink: string[] = [], out = (s: string): void => { sink.push(s); };
const entry = ["/x/bun", "--no-env-file", "--config=/dev/null", "/x/loki.js"];
// install, macOS
let rc = c.unattended(["install"], env, { platform: "darwin", run, out, entry, uid: 501 });
const plist = join(home, "Library/LaunchAgents/dev.autonomi.loki.unattended.plist"), pl = existsSync(plist) ? readFileSync(plist, "utf8") : "";
res.install_mac = rc === 0 && JSON.stringify(files(home)) === JSON.stringify(["Library/LaunchAgents/dev.autonomi.loki.unattended.plist"]) && /<key>RunAtLoad<\/key>\s*<true\/>/.test(pl) && /<key>StartInterval<\/key>\s*<integer>900<\/integer>/.test(pl)
  && !pl.includes("KeepAlive") && pl.includes("<string>reconcile</string>") && !/TOKEN|API_KEY/.test(pl) && runs.every((a) => a[0] === "launchctl") && sink.join("").includes(`wrote ${plist}`) && sink.join("").includes("after you log in") ? "ok" : `rc ${rc} files ${files(home)} runs ${JSON.stringify(runs)}`;
// install, Linux (a second HOME so the file list is only its own)
const lh = join(home, "..", "ua-home-linux"); mkdirSync(lh, { recursive: true }); runs.length = 0; sink.length = 0;
rc = c.unattended(["install"], { ...env, HOME: lh, USER: "u", XDG_CONFIG_HOME: "/nowhere" }, { platform: "linux", run, out, entry });
const lfiles: string[] = []; const lw = (p: string): void => { for (const n of readdirSync(p)) { const f = join(p, n); if (statSync(f).isDirectory()) lw(f); else lfiles.push(relative(lh, f)); } }; lw(lh);
const svc = existsSync(join(lh, ".config/systemd/user/loki-unattended.service")) ? readFileSync(join(lh, ".config/systemd/user/loki-unattended.service"), "utf8") : "";
res.install_linux = rc === 0 && JSON.stringify(lfiles.sort()) === JSON.stringify([".config/systemd/user/loki-unattended.service", ".config/systemd/user/loki-unattended.timer"]) && /Type=oneshot/.test(svc) && /^KillMode=process$/m.test(svc) && !/Restart=/.test(svc)
  && sink.join("").includes("loginctl enable-linger u") && !runs.some((a) => a.includes("loginctl")) && !existsSync("/nowhere") ? "ok" : `rc ${rc} files ${lfiles} runs ${JSON.stringify(runs)}`;
// unsupported platform
const wh = join(home, "..", "ua-home-win"); mkdirSync(wh, { recursive: true });
rc = c.unattended(["install"], { ...env, HOME: wh }, { platform: "win32" as NodeJS.Platform, run, out, entry });
res.refuse_other = rc === 2 && readdirSync(wh).length === 0 ? "ok" : `rc ${rc} ${readdirSync(wh)}`;
// reconcile: one registered checkout with one program record
rr.repoRecord(repo, { env });
const rec = join(repo, ".loki/milestones/0123456789abcdef.json"); mkdirSync(join(repo, ".loki/milestones"), { recursive: true });
const put = (extra: Record<string, unknown>): void => writeFileSync(rec, JSON.stringify({ spec_sha256: "s1", goal: "g", waves: [], acceptance: [], complete: false, keep: 7, ...extra }));
const get = (): Record<string, unknown> => JSON.parse(readFileSync(rec, "utf8"));
const spawned: { argv: string[]; cwd: string; ni: string | undefined }[] = [], spawn = (argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv }): number => { spawned.push({ argv, cwd: o.cwd, ni: o.env.LOKI_NONINTERACTIVE }); return 4242; };
const tick = (): number => { const n = spawned.length; c.reconcileUnattended(env, { spawn, entry, out }); return spawned.length - n; };
put({ wanted: "stopped", stop_reason: "stopped by you" }); res.stopped = tick() === 0 ? "ok" : "a stopped program was resumed";
put({}); res.no_field = tick() === 0 ? "ok" : "a program with no wanted field was resumed";
writeFileSync(c.stopMarkerPath(env), "{}"); put({ wanted: "running" });
res.marker = tick() === 0 ? "ok" : "the stop marker did not win";
c.unattended(["resume"], env, { out }); put({ wanted: "running" });
const n1 = tick(), real = (p: string): string => { try { return require("node:fs").realpathSync(p); } catch { return p; } };
res.resume = n1 === 1 && real(spawned.at(-1)!.cwd) === real(repo) && spawned.at(-1)!.ni === "1" && spawned.at(-1)!.argv.at(-1) === "start" && !existsSync(c.stopMarkerPath(env)) ? "ok" : `spawned ${n1} ${JSON.stringify(spawned.at(-1))}`;
// a live holder of the folder (this process, with its real start time) is skipped and the counter is untouched; a dead one is not a holder
const pidm = await import(join(root, "loki-ts/src/util/run_pid.ts")), lock = pidm.folderLockPath(repo);
writeFileSync(lock, JSON.stringify({ pid: process.pid, start: pidm.processStartTime(process.pid), argv: [], run_id: "live" }));
const nl = tick(), rl = get();
res.live_holder = pidm.processStartTime(process.pid) !== null && nl === 0 && (rl.resumes_without_progress ?? 0) === 0 ? "ok" : `spawned ${nl} rec ${JSON.stringify(rl)}`;
writeFileSync(lock, JSON.stringify({ pid: 2147483646, start: "Thu Jan  1 00:00:00 1970", argv: [], run_id: "dead" }));
// no progress: N = noProgressRounds (2 by default); the pass above set the baseline
const N = (await import(join(root, "loki-ts/src/engine10/types.ts"))).noProgressRounds(env);
let more = 0; for (let i = 1; i < N; i++) more += tick();
const before = tick(), r = get();
res.no_progress = more === N - 1 && before === 0 && r.wanted === "held" && r.stop_reason === `resumed ${N} times with no progress` && r.resumes_without_progress === N && r.keep === 7 && r.goal === "g" && tick() === 0 ? "ok" : `more ${more} last ${before} rec ${JSON.stringify(r)}`;
// a person sets wanted "running" again (the counter and reason stay in the record): counting starts again, so it resumes; a new commit resets the count
writeFileSync(rec, JSON.stringify({ ...get(), wanted: "running" }));
const a1 = tick(), r1 = get();
res.rerun = a1 === 1 && r1.wanted === "running" && r1.resumes_without_progress === 0 ? "ok" : `spawned ${a1} rec ${JSON.stringify(r1)}`;
const a2 = tick(), r2 = get();
require("node:child_process").spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "progress"]);
const a3 = tick(), r3 = get();
res.progress_resets = a2 === 1 && r2.resumes_without_progress === 1 && a3 === 1 && r3.resumes_without_progress === 0 && r3.wanted === "running" ? "ok" : `spawned ${a2},${a3} counters ${r2.resumes_without_progress},${r3.resumes_without_progress}`;
// status names the last pass
sink.length = 0; c.unattended(["status"], env, { platform: "darwin", out }); const st = sink.join("");
res.status = st.includes("installed:") && st.includes("last pass:") && st.includes("resumed") ? "ok" : st;
// stop --all
put({ wanted: "running" }); c.stopAllPrograms(env, { out }); const s2 = get();
put({ wanted: "held", stop_reason: "kept reason" }); c.stopAllPrograms(env, { out }); const s3 = get();
res.stop_all = s2.wanted === "stopped" && typeof s2.stop_reason === "string" && s2.keep === 7 && existsSync(c.stopMarkerPath(env)) && s3.wanted === "held" && s3.stop_reason === "kept reason" ? "ok" : `${JSON.stringify(s2)} ${JSON.stringify(s3)}`;
// kill switch (`loki stop --all` = `loki control stop --all`, control.ts killSwitch): a registered open program marked running and a live stand-in run
// (a sleep whose pid and start time are in its run.pid); after it the record says stopped, the marker exists and the stand-in has ended.
{
  const rp = await import(join(root, "loki-ts/src/util/run_pid.ts"));
  rmSync(c.stopMarkerPath(env), { force: true });
  put({ wanted: "running" });
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const runDir = join(repo, ".loki/runs/e10-kswitch"); mkdirSync(runDir, { recursive: true }); rp.writeRunPid(runDir, "e10-kswitch", child.pid, ["sleep"]);
  const rc = await c.killSwitch(env, repo);
  const ended = await Promise.race([child.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
  if (!ended) child.kill("SIGKILL");
  const k = get();
  res.kill_switch = rc === 0 && k.wanted === "stopped" && existsSync(c.stopMarkerPath(env)) && ended ? "ok" : `rc ${rc} wanted ${k.wanted} marker ${existsSync(c.stopMarkerPath(env))} ended ${ended}`;
}
// the pass and the Hub after a restart: a boot an hour ago, a HOME of its own with no program, the dashboard not switched off
{
  const hh = join(home, "..", "ua-home-hub"); mkdirSync(hh, { recursive: true });
  const henv: NodeJS.ProcessEnv = { ...env, HOME: hh, LOKI_CONTROL: "1" }, bootAt = Date.now() - 3_600_000, svcf = c.serviceFile(henv);
  const hubs: string[][] = [], hspawn = (argv: string[], o: { env: NodeJS.ProcessEnv }): number => { hubs.push([...argv.slice(-2), String(o.env.LOKI_CONTROL_SPAWNED_BY)]); return 4343; };
  const pass = (): number => { const n = hubs.length; c.reconcileUnattended(henv, { spawn: hspawn, entry, out, bootAt, platform: "darwin" }); return hubs.length - n; };
  const stop = (by: string, at: number): void => { mkdirSync(join(svcf, ".."), { recursive: true }); writeFileSync(svcf, JSON.stringify({ stopped: { at: new Date(at).toISOString(), by }, failed: null, restarts: [] })); };
  const held = (): unknown => JSON.parse(readFileSync(svcf, "utf8")).stopped;
  const none = pass();
  res.hub_started = none === 1 && JSON.stringify(hubs[0]) === JSON.stringify(["control", "serve", "ensure"]) ? "ok" : `started ${none} ${JSON.stringify(hubs)}`;
  stop("cli", bootAt - 1000); const byCli = pass(), cliHeld = held();
  stop("signal", bootAt + 1000); const late = pass(), lateHeld = held();
  res.hub_stop_stands = byCli === 0 && !!cliHeld && late === 0 && !!lateHeld ? "ok" : `cli ${byCli} late signal ${late}`;
  stop("signal", bootAt - 1000); const shut = pass();
  res.hub_shutdown = shut === 1 && !held() ? "ok" : `started ${shut} stopped ${JSON.stringify(held())}`;
  // a person's stop typed after a signal ended the Hub is the stop that stands
  stop("signal", bootAt - 1000); await c.stopControlPlane(henv); const typed = pass();
  res.hub_typed_stop = typed === 0 && (held() as { by?: string } | null)?.by === "cli" ? "ok" : `started ${typed} stopped ${JSON.stringify(held())}`;
  // a systemd unit of an older Loki would end the Hub it starts; a Hub at another address is not this machine's to start
  rmSync(svcf, { force: true });
  const unit = c.unattendedFiles(henv, "linux")![0]!, more = (e: NodeJS.ProcessEnv, platform: NodeJS.Platform): number => { const n = hubs.length; c.reconcileUnattended(e, { spawn: hspawn, entry, out, bootAt, platform }); return hubs.length - n; };
  mkdirSync(join(unit, ".."), { recursive: true }); writeFileSync(unit, "[Service]\nType=oneshot\n");
  const old = more(henv, "linux"), away = more({ ...henv, LOKI_CONTROL_URL: "http://127.0.0.1:9" }, "darwin");
  res.hub_old_unit = old === 0 && away === 0 ? "ok" : `old unit ${old} another address ${away}`;
  writeFileSync(c.stopMarkerPath(henv), "{}"); const marked = pass(); rmSync(c.stopMarkerPath(henv), { force: true });
  res.hub_marker = marked === 0 ? "ok" : "the stop marker did not win";
}
// uninstall removes exactly the plist
writeFileSync(join(home, "Library/LaunchAgents/other.plist"), "x"); runs.length = 0;
rc = c.unattended(["uninstall"], env, { platform: "darwin", run, out, uid: 501 });
res.uninstall = rc === 0 && !existsSync(plist) && existsSync(join(home, "Library/LaunchAgents/other.plist")) && runs.length === 1 && runs[0]![1] === "bootout" ? "ok" : `rc ${rc} runs ${JSON.stringify(runs)}`;
console.log(JSON.stringify(res));
UAEOF
ua_out="$(cd "$ROOT/loki-ts" && run bun --no-env-file --config=/dev/null "$T/ua-legs.ts" "$ROOT" "$ua_home" "$ua_repo" | tail -1)"
for ua_k in install_mac install_linux refuse_other stopped no_field marker resume live_holder no_progress rerun progress_resets status stop_all kill_switch hub_started hub_stop_stands hub_shutdown hub_typed_stop hub_old_unit hub_marker uninstall; do
    ua_v="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]) if sys.argv[1].startswith("{") else {}; print(d.get(sys.argv[2], "missing: " + sys.argv[1][:300]))' "$ua_out" "$ua_k" 2>&1)"
    [ "$ua_v" = ok ] && ok "unattended helper: $ua_k" || bad "unattended helper: $ua_k: $ua_v"
done
for ua_via in shim bash; do
    if [ "$ua_via" = shim ]; then ua_cli="$(HOME="$T/ua-home-cli" LOKI_CONTROL=0 run "$ROOT/bin/loki" control unattended status)"
    else ua_cli="$(HOME="$T/ua-home-cli" LOKI_CONTROL=0 LOKI_LEGACY_BASH=1 run "$ROOT/bin/loki" control unattended status)"; fi
    case "$ua_cli" in *"not installed"*) ok "unattended helper: status works with LOKI_CONTROL=0 through the $ua_via route and reports not installed" ;; *) bad "unattended helper: status under LOKI_CONTROL=0 ($ua_via route): $ua_cli" ;; esac
done
[ ! -e "$T/ua-home-cli/Library" ] && [ ! -e "$T/ua-home-cli/.config" ] && ok "unattended helper: status writes no unit file" || bad "unattended helper: status wrote a unit file"

# RELEASE A: `loki intent show <run>` typed at bin/loki reaches the Bun command (commands/run_status.ts runIntentShow) and prints the run's intent card;
# before, bin/loki sent every `intent` form to the bash ledger, which answered "unknown subcommand: show". record and status stay on the bash ledger.
# Plant: drop the `intent show` line from bin/loki's two-token Bun route (the show legs read "unknown subcommand: show").
IR="$T/intent-route"; IRID="e10-20261217T000000Z-abcd"; mkdir -p "$IR/repo/.loki/runs/$IRID"; git -C "$IR/repo" init -q
printf '%s\n' '{"v":1,"seq":0,"ts":"2026-12-17T00:00:00.000Z","run":"'"$IRID"'","type":"stage.completed","stage":"intake","data":{"source":"text"}}' \
    '{"v":1,"seq":1,"ts":"2026-12-17T00:00:01.000Z","run":"'"$IRID"'","type":"stage.skipped","stage":"plan","data":{"intent_enabled":true,"intent_card":["Intent: expire old sessions","Acceptance: old sessions are removed"],"understand":{"outcome":"failed","failure":"no usable answer in 2 tries"}}}' > "$IR/repo/.loki/runs/$IRID/events.jsonl"
irun() { (cd "$IR/repo" && run bash "$ROOT/bin/loki" intent "$@"); }
ir_show="$(irun show "$IRID")"; ir_show_rc=$?; ir_usage="$(irun show)"; ir_usage_rc=$?
ir_rec="$(irun record --statement "expire old sessions")"; ir_rec_rc=$?; ir_stat="$(irun status)"; ir_stat_rc=$?; ir_help="$(irun)"
if [ "$ir_show_rc" = 0 ] && [ "$ir_show" = "Intent: expire old sessions
Acceptance: old sessions are removed
understand: failed (no usable answer in 2 tries); the run worked from the request's own words" ] && [ "$ir_usage_rc" = 1 ] && [ "$ir_usage" = "Usage: loki intent show <run-id>" ]; then
    ok "loki intent show <run> through bin/loki prints the run's intent card and the understand failure (the Bun command); a bare show prints its usage"
else bad "loki intent show through bin/loki gave rc $ir_show_rc: $(tr '\n' '|' <<< "$ir_show" | cut -c1-300) / usage rc $ir_usage_rc: $ir_usage"; fi
[ "$ir_rec_rc" = 0 ] && grep -Eq '^recorded: [0-9a-f]{12}$' <<< "$ir_rec" && [ "$ir_stat_rc" = 0 ] && grep -q '^Intent Ledger: ' <<< "$ir_stat" && ! grep -q 'no intent has been recorded' <<< "$ir_stat" \
    && grep -q '^  show <run-id> ' <<< "$ir_help" && grep -q '^  record ' <<< "$ir_help" \
    && ok "loki intent record and status stay on the bash ledger through bin/loki (record writes, status reads it), and the help lists show" || bad "loki intent record/status gave: rec rc $ir_rec_rc '$ir_rec' / status rc $ir_stat_rc '$(head -2 <<< "$ir_stat" | tr '\n' '|')' / help '$(tr '\n' '|' <<< "$ir_help" | cut -c1-300)'"

# ---- LANE 9 legs (12.0.0) ----
# A config key the settings page names is read from the file the page names: set it in a loki.yaml and read the value back.
# Plant: rename a key in SETTINGS (config: "budgets.per_run" to "budget.per_run"), or name .loki/config.yaml again.
ck="$(rb '
import { SETTINGS } from "./src/cli/registry.ts"; import { resolveCap } from "./src/e10ext/budget_cap.ts"; import { yamlRunCapS } from "./src/util/run_cap.ts";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os";
const out: string[] = [];
for (const s of SETTINGS.filter((x) => x.config)) {
  const [a, b] = s.config!.split("."); const text = `${a}:\n  ${b}: 7\n`;
  const dir = mkdtempSync(join(tmpdir(), "loki-ck-"));
  try {
    writeFileSync(join(dir, "loki.yaml"), text);
    const got = s.config === "budgets.per_run" ? (resolveCap(null, dir, {}) as { usd?: number }).usd : s.config === "budgets.run_cap_s" ? yamlRunCapS(text) : "no reader named in this leg";
    out.push(`${s.config}=${got}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log(out.join(" "));')"
[ "$ck" = "budgets.per_run=7 budgets.run_cap_s=7" ] && ok "every config key on the settings page is read back from loki.yaml ($ck)" || bad "a config key on the settings page is not read from loki.yaml: $ck"
# One cap, one name: budgets.per_run; the older per_run_usd still caps, and a bad value of it stops the run. Plant: read per_run only in budget_cap.ts.
pu="$(rb '
import { resolveCap } from "./src/e10ext/budget_cap.ts"; import { mkdtempSync, writeFileSync, rmSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os";
console.log(["per_run_usd: 7", "per_run: 3\n  per_run_usd: 7", "per_run_usd: lots"].map((b) => { const d = mkdtempSync(join(tmpdir(), "loki-pu-")); try { writeFileSync(join(d, "loki.yaml"), `budgets:\n  ${b}\n`); const r = resolveCap(null, d, {}) as { usd?: number; error?: string }; return r.error ?? String(r.usd); } finally { rmSync(d, { recursive: true, force: true }); } }).join("|"));')"
[ "$pu" = '7|3|loki.yaml budgets.per_run_usd must be a positive number of US dollars (got "lots")' ] && ok "budgets.per_run_usd caps a run like per_run, which wins, and a bad value is refused" || bad "budgets.per_run_usd: $pu"
# per_run in loki.yml beats the older name in loki.yaml: the older name never replaces per_run. Plant: choose the name file by file in resolveCap.
pu2="$(rb '
import { resolveCap } from "./src/e10ext/budget_cap.ts"; import { mkdtempSync, writeFileSync, rmSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os";
const d = mkdtempSync(join(tmpdir(), "loki-pu-")); try { writeFileSync(join(d, "loki.yaml"), "budgets:\n  per_run_usd: 50\n"); writeFileSync(join(d, "loki.yml"), "budgets:\n  per_run: 2\n"); console.log((resolveCap(null, d, {}) as { usd?: number }).usd); } finally { rmSync(d, { recursive: true, force: true }); }')"
[ "$pu2" = 2 ] && ok "budgets.per_run in either file wins over per_run_usd" || bad "per_run over two files: $pu2"
# loki backlog hands a child the smaller of the two names. Plant: run_cap returns budgets.per_run_usd first.
bc="$(cd "$ROOT/autonomy/lib" && python3 -B -c 'import backlog as b; print(b.run_cap({"per_run": 2, "per_run_usd": 50}, {}), b.run_cap({"per_run": 9, "per_run_usd": 4}, {}), b.run_cap({"per_run_usd": 5}, {}), b.run_cap({"per_run": 2, "per_run_usd": 50}, {"LOKI_BUDGET_PER_RUN_USD": "50"}))' 2>&1)"
[ "$bc" = "2 4 5 50" ] && ok "loki backlog never lets one cap name raise the other" || bad "backlog per-run cap: $bc"
# The keys a run reads pass the schema. Plant: drop pr.author from schemas/loki-yaml.schema.json.
mkdir -p "$T/read-keys"
printf 'budgets:\n  run_cap_s: 60\npr:\n  author: bot\nverify:\n  install_deps: false\n' > "$T/read-keys/loki.yaml" # the loki.yaml schema is read by that file name
rk="$(run bin/loki config validate "$T/read-keys/loki.yaml")"; rk_rc=$?
[ "$rk_rc" = 0 ] && ok "config validate accepts budgets.run_cap_s, pr.author and verify.install_deps" || bad "config validate refuses a key a run reads: rc $rk_rc: $rk"
# --max-cost is the shown name of the cap; the start preview takes it. Plant: drop "--max-cost" from VALUE_FLAGS in start.ts.
mc="$(ht "$HT/repo" '"$L" start "add a hello function" --max-cost 5 --dry-run')"
[[ "$mc" == *'cap $5.00 (--max-cost)'*$'\nrc=0' ]] && ok "start --dry-run takes --max-cost and names it" || bad "start --dry-run --max-cost: $mc"
# Completions offer the start, status and doctor options that do something. Plant: put --no-dashboard back in startFlags.
co="$(rb 'import { REGISTRY } from "./src/cli/registry.ts"; const f = (n: string) => (REGISTRY.find((c) => c.name === n)!.flags ?? []).map((x) => x.name); const s = f("start");
console.log([...["--no-pr", "--dry-run", "--max-cost", "--max-time", "--max-duration", "--isolation", "--resume", "--model", "--session-model", "--detach", "--spec"].filter((x) => !s.includes(x)), ...["--no-dashboard", "--bg", "--budget"].filter((x) => s.includes(x)), ...(f("status").includes("--follow") ? [] : ["status --follow"]), ...(f("doctor").includes("--numbers") ? [] : ["doctor --numbers"])].join(" "));')"
[ -z "$co" ] && ok "completions list the options of start, status and doctor that act, and no ignored one" || bad "completion options wrong: $co"
# A command with no full replacement is not announced as renamed. Plant: make answer FOLD again.
nr="$(run bin/loki help renamed | awk '$1 ~ /^(answer|runs|steer|verify-pr|pause)$/ { print $1 }' | words)"
[ -z "$nr" ] && ok "answer, runs, steer, verify-pr and pause are not listed as renamed" || bad "listed as renamed with no command that does the job: $nr"
grep -q 'config.yaml' "$ROOT/docs/environment-variables.md" && bad "the settings page names .loki/config.yaml, which Loki does not read for these keys" || ok "the settings page names no config.yaml"
# Every LOKI_ name the first-hour pages, the README and the printed help tell a person to set is a supported setting, or is on this short list of values that are refused or only described.
# Plant: add LOKI_NOTHING_LISTED to README.md.
supp="$(rb 'import { SETTINGS } from "./src/cli/registry.ts"; console.log(SETTINGS.map((s) => s.name).join(" "))')"
unlisted=""
for n in $( (cd "$ROOT" && cat README.md docs/QUICKSTART.md docs/INSTALLATION.md; run bin/loki help all; run bin/loki --help) 2>/dev/null | grep -o 'LOKI_[A-Z0-9_]*' | sort -u); do
    case " $supp LOKI_ENGINE " in *" $n "*) ;; *) unlisted="$unlisted $n" ;; esac
done
[ -z "$unlisted" ] && ok "every LOKI_ name in README, the first-hour pages and the help is a supported setting (LOKI_ENGINE is the refused legacy value)" || bad "LOKI_ names told to a person but not in SETTINGS:$unlisted"
# The program's own advice names a setting the page lists.
for n in LOKI_SESSION_MODEL LOKI_ADDRESS_RULE_FILES LOKI_AUDIT_EXPECT_KID LOKI_AUDIT_VERIFIER LOKI_VPR_TIMEOUT; do
    case " $supp " in *" $n "*) ;; *) bad "$n is described to people but is not in SETTINGS" ;; esac
done
ok "the names the program and the feature pages send people to are in SETTINGS"
grep -rEn 'Every (variable|setting) (is listed|:)|full list of settings' "$ROOT/docs" "$ROOT/README.md" "$ROOT/autonomy/loki" --include='*.md' --include=loki 2>/dev/null | grep -v '/docs/dev/' | head -1 | grep -q . && bad "a page still promises the settings page lists every variable" || ok "no page promises the settings page lists every variable"
# A name that was removed does not come back in text a person reads.
git -C "$ROOT" grep -n 'LOKI_SDK_MODE' -- README.md docs ':!docs/dev' bin autonomy | grep -q . && bad "shipped text still names LOKI_SDK_MODE" || ok "no README, docs, bin or autonomy text names LOKI_SDK_MODE"
# Keep the default and the opt-out visible to people who have yet to run a command.
tel_default="Usage and run reports are on by default."
grep -Fq "$tel_default" "$ROOT/README.md" && grep -Fq 'loki telemetry off' "$ROOT/README.md" \
    && ok "README states the reporting default and how to opt out" || bad "README lacks the reporting default or opt-out"
tel_old="$(git -C "$ROOT" grep -nIiE 'no usage reports unless you turn them on|usage reports are off (until|unless)' -- README.md docs ':!docs/dev' bin autonomy loki-ts/src loki-ts/data/skill-guide.md SKILL.md || true)"
[ -z "$tel_old" ] && ok "shipped text has no stale opt-in promise" || bad "stale reporting copy: $(head -3 <<< "$tel_old")"
tel_st="$(HOME="$T/tel-home" run bin/loki telemetry help 2>&1 </dev/null)"
grep -Fq "$tel_default" <<< "$tel_st" && grep -Fq 'loki telemetry off' <<< "$tel_st" \
    && ok "telemetry help states the default and how to stop reports" || bad "telemetry help lacks the default or opt-out"
# Onboarding on a fresh checkout: fixed hints only, even with a repository script or a named pipe.
obd="$T/onboard"; mkdir -p "$obd/empty" "$obd/.github/workflows"
ob() { (cd "$obd" && run "$ROOT/bin/loki" onboard "$@" </dev/null); }
printf '%s\n' '{"scripts":{"test":"touch SHOULD_NOT_RUN","lint":"echo PRIVATE_TEXT"}}' >"$obd/package.json"
touch "$obd/bun.lock" "$obd/tsconfig.json" "$obd/go.mod"
printf '%s\n' 'run: npm run build PRIVATE_TEXT' >"$obd/.github/workflows/ci.yml"
ob_json="$(ob --json)" && python3 -c '
import json,sys
r=json.load(sys.stdin)
assert r["executed"] is False and set(r["stacks"])=={"node","typescript","go"}
assert {(c["command"],c["source"]) for c in r["checks"] if c["kind"]=="test"}=={("bun run test","package.json"),("go test ./...","go.mod")}
assert all(c["source"] in ("go.mod","package.json") for c in r["checks"])
assert r["sample"]=="loki tour" and "PRIVATE_TEXT" not in str(r) and "SHOULD_NOT_RUN" not in str(r)
' <<<"$ob_json" && [ ! -e "$obd/SHOULD_NOT_RUN" ] && [ ! -e "$obd/.loki" ] \
    && ok "onboard reports two test candidates without running scripts, reading workflow arguments or creating project state" || bad "local onboarding report"
# Isolate PATH and credentials so neither the host daemon nor a configured model can affect readiness.
obbin="$T/onboard-bin"; mkdir "$obbin"
ob_probe() {
    (cd "$obd" && env -i HOME="$T" TMPDIR="$T" PATH="$obbin" LOKI_VPR_DOCKER="${LOKI_VPR_DOCKER:-}" LOKI_NO_UPDATE_CHECK=1 LOKI_TELEMETRY_DISABLED=true \
        DOCKER_HOST="${ob_host:-}" DOCKER_CONTEXT="${ob_context:-}" ANTHROPIC_API_KEY="${ob_key:-}" \
        "$(command -v bun)" --no-env-file --no-install "$LOKI_TS_ENTRY" onboard "$@")
}
printf '#!/bin/sh\necho unexpected >> "%s/calls"\nexit 1\n' "$obbin" >"$obbin/gh"
chmod +x "$obbin/gh"; ln -s gh "$obbin/git"
ob_case() {
    local report rc
    report="$(ob_probe --preflight --json)"; rc=$?
    [ "$rc" = "$1" ] && python3 -c '
import json,sys
r=json.load(sys.stdin)
p=r["preflight"]
assert r["checks"] and not r["executed"]
assert p["ready"] == (sys.argv[1]=="0") and p["docker_daemon"]==sys.argv[2]
assert p["missing_tools"]==sys.argv[3:] and p["model"]=={"required":False,"setup_detected":False}
if not p["ready"]:
    assert p["next"]==r["next"] and "loki onboard --preflight" in p["next"]
    if p["missing_tools"]: assert all(t in p["next"] for t in p["missing_tools"])
    if p["docker_daemon"]=="unreachable": assert "Start Docker" in p["next"]
' "$@" <<<"$report" && ok "onboard preflight $2" || bad "onboard preflight $2"
}
mv "$obbin/gh" "$obbin/hidden"
ob_case 2 not_checked git gh docker
mv "$obbin/hidden" "$obbin/gh"
ob_case 2 not_checked docker
cat >"$obbin/docker" <<'SH'
#!/bin/sh
echo "$*" >> "$PATH/calls"
[ -f "$PATH/version" ] || exit 1
read -r version < "$PATH/version"
echo "$version"
SH
chmod +x "$obbin/docker"
ob_case 2 unreachable
echo unknown >"$obbin/version"
ob_case 2 unreachable
echo 27.0.1 >"$obbin/version"
ob_case 0 running
ob_host=tcp://remote.invalid:2375 ob_case 2 unsupported_context
ob_context=other ob_case 2 unsupported_context
LOKI_VPR_DOCKER="$obbin/missing" ob_case 2 not_checked docker
ob_text="$(ob_key=fixture-only ob_probe --preflight)" && [[ "$ob_text" == *"Optional model setup: detected, unverified"* && "$ob_text" != *fixture-only* ]] \
    && ok "API setup is an unverified hint without exposing the key" || bad "onboard optional model hint"
ob_json="$(ob_probe --json)" && [[ "$ob_json" != *preflight* ]] \
    && [ "$(cat "$obbin/calls")" = "$(printf 'info --format {{.ServerVersion}}\n%.0s' 1 2 3 4)" ] \
    && ok "only explicit preflight probes Docker info, without login or pull" || bad "unexpected onboarding probes"
printf 'no' >"$obd/package.json"; ln -s package.json "$obd/pyproject.toml"; mkfifo "$obd/Makefile"
python3 -c 'import sys;open(sys.argv[1],"wb").truncate(1048577)' "$obd/Cargo.toml"
ob_json="$(ob --json)" && python3 -c '
import json,sys
r=json.load(sys.stdin)
assert {"Makefile","pyproject.toml","package.json","Cargo.toml"} <= set(r["skipped"])
assert set(r["stacks"])=={"go","typescript"}
assert all(c["source"]=="go.mod" for c in r["checks"])
' <<<"$ob_json" && ok "onboard skips malformed manifests, links and pipes" || bad "onboard skipped files"
# Build tools no manifest reader covers: a fixed command per file, one solution named when a folder holds two, and no slow reading of a huge file.
obh="$T/onboard-hints"; mkdir -p "$obh/Tests" "$obh/spec"
touch "$obh/A.csproj" "$obh/B.sln" "$obh/pom.xml" "$obh/mix.exs" "$obh/Gemfile" "$obh/gradlew"
echo 'alias(libs.plugins.kotlin.multiplatform)' >"$obh/build.gradle.kts"
echo 'let p = Package(name: "x")' >"$obh/Package.swift"
echo 'task "spec" do end' >"$obh/Rakefile"
python3 -c 'import sys;open(sys.argv[1],"w").write("\n"*900000+"enable_testing()\n")' "$obh/CMakeLists.txt"
obh_start=$SECONDS
obh_json="$(cd "$obh" && run "$ROOT/bin/loki" onboard --json </dev/null)" && [ $((SECONDS - obh_start)) -lt 30 ] && python3 -c '
import json,sys
r=json.load(sys.stdin)
assert [c["command"] for c in r["checks"] if c["kind"]=="test"]==["mvn -B test","./gradlew allTests","dotnet test B.sln","swift test","mix test","bundle exec rake spec","cmake -B build && cmake --build build && ctest --test-dir build"]
assert {"dotnet","swift","elixir","cmake","ruby","jvm"} <= set(r["stacks"]) and r["executed"] is False
' <<<"$obh_json" && ok "onboard names a test command for other build tools" || bad "onboard build tool hints"
ob_empty="$(cd "$obd/empty" && run "$ROOT/bin/loki" onboard)" && [[ "$ob_empty" == *"No root test command"* && "$ob_empty" == *"loki tour"* ]] \
    && ok "empty folder has an offline next step" || bad "empty folder onboarding"
ob_first="$(cd "$obd/empty" && run "$ROOT/bin/loki" onboard)"; [[ "$ob_first" == *'first change: loki "<what to change>"'* ]] \
    && ok "onboard names the way to a first change" || bad "onboard first change: $ob_first"
ob_h="$(ob --help)" && [[ "$ob_h" == *"loki onboard org"* && "$ob_h" == *"loki onboard pr"* ]] \
    && ok "onboard help keeps host actions separate" || bad "onboard help"
ob --run >"$T/onboard-refusal"; ob_rc=$?
[ "$ob_rc" = 2 ] && ok "onboard refuses unknown actions" || bad "onboard accepted --run"
# onboard pr --require: a reach the host does not state is said and the pull request is opened; a classic repo scope writes nothing.
# Plant: in runner/github_token.ts codeHostAccess give not_listed a wider entry, or in commands/onboard.ts runOnboardPr drop the wider refusal.
mkdir -p "$T/obpr" && git -C "$T/obpr" init -q && git -C "$T/obpr" remote add origin https://github.com/acme/app.git
ob_pr="$(cd "$T/obpr" && ROOT="$ROOT" bun --no-env-file -e '
const { runOnboardPr } = await import(`${process.env.ROOT}/loki-ts/src/commands/onboard.ts`);
const go = (scopes, argv = ["--require"], extra = {}, readable = true) => {
  const writes = []; let said = "";
  const gh = (a) => {
    const c = a.join(" "), ok = (out) => ({ ok: true, out, err: "" }), no = { ok: false, out: "", err: "no" };
    if (a.includes("POST") || a.includes("PUT") || c.startsWith("api -X") || c.startsWith("pr create")) { writes.push(c); return ok("https://github.com/acme/app/pull/1"); }
    if (c === "api -i repos/acme/app") return readable ? ok(`HTTP/2.0 200 OK\r\n${scopes}\r\n{"permissions":{"push":true}}`) : no;
    if (c.startsWith("api user")) return ok("octo");
    if (c.startsWith("api repos/acme/app --jq")) return ok("main\tacme");
    if (c.startsWith("api repos/acme/app/git/ref/")) return ok("a".repeat(40));
    if (c.startsWith("pr list")) return ok("");
    return no;
  };
  const put = (s) => { said += s; };
  const rc = runOnboardPr(argv, { repoDir: process.cwd(), env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extra }, gh, out: put, err: put });
  return { rc, writes, said };
};
const classic = "X-OAuth-Scopes: repo, read:org\r\n";
const u = go(""), c = go(classic), e = go(classic, [], { LOKI_GITHUB_ACCESS: "repo" });
const blind = go("", [], {}, false), strict = go("", ["--require"], {}, false), dry = go(classic, ["--dry-run"]);
const refused = (r) => r.rc === 1 && r.writes.length === 0 && r.said.includes("the repo scope reaches every repository") && r.said.includes("nothing was changed");
const opened = (r) => r.rc === 0 && r.said.includes("Opened the onboarding pull request") && r.writes.some((w) => w.startsWith("pr create"));
const good = opened(u) && u.said.includes("cannot be read") && refused(c) && refused(e) && opened(blind)
  && strict.rc === 1 && strict.writes.length === 0 && strict.said.includes("could not be read") && strict.said.includes("nothing was changed")
  && dry.rc === 0 && dry.writes.length === 0 && dry.said.startsWith("The code host sign-in for acme/app has the scopes: repo, read:org.") && dry.said.includes("\nWould open a pull request on acme/app");
console.log(good ? "held" : JSON.stringify({ u, c, e, blind, strict, dry }));
' 2>&1)"
[ "$ob_pr" = held ] && ok "onboard pr --require opens with an unstated reach and says it cannot be read; a classic repo scope writes nothing" || bad "onboard pr --require: $ob_pr"
# What the host states about a sign-in (runner/github_token.ts codeHostAccess). Plant: drop the read: filter, the name match of an installation, or return an access for an unreadable repository.
ob_reach="$(ROOT="$ROOT" bun --no-env-file -e '
const { codeHostAccess } = await import(`${process.env.ROOT}/loki-ts/src/runner/github_token.ts`);
const of = (scopes, app, readable = true) => codeHostAccess("acme/app", (a) => a[1] === "-i"
  ? { ok: readable, out: readable ? `HTTP/2.0 200 OK\r\n${scopes === null ? "" : `X-OAuth-Scopes: ${scopes}\r\n`}Server: x\r\n\r\n{"permissions":{"push":true}}` : "", err: "" }
  : { ok: app !== null, out: app ?? "", err: "" });
const n = (r) => [r.kind, r.wider.length];
const got = [n(of("repo", null)), n(of("read:org", null)), n(of("", null)), n(of(null, "1\tAcme/App")), n(of(null, "2\tacme/app")), n(of(null, "1\tacme/other")), n(of(null, null)), of(null, null, false)];
const want = [["classic", 1], ["classic", 0], ["classic", 0], ["app_installation", 0], ["app_installation", 1], ["app_installation", 1], ["not_listed", 0], null];
console.log(JSON.stringify(got) === JSON.stringify(want) ? "held" : JSON.stringify(got));
' 2>&1)"
[ "$ob_reach" = held ] && ok "code host reach: a classic write scope, or an installation beyond the one repository, is wider; read scopes and an empty list are not; unstated is not_listed; unreadable is nothing" || bad "code host reach: $ob_reach"
# loki onboard access, the real command with a stand-in gh: a wide sign-in exits 0 unless asked to refuse, then 2; the token is never printed.
mkdir -p "$T/obacc"
printf '%s\n' '#!/bin/sh' 'printf "HTTP/2.0 200 OK\r\nX-OAuth-Scopes: repo\r\nX-Seen: %s\r\n\r\n{\"permissions\":{\"push\":true}}\n" "$GH_TOKEN"' >"$T/obacc/gh" && chmod +x "$T/obacc/gh"
obacc() { (cd "$obd/empty" && PATH="$T/obacc:$PATH" GH_TOKEN=ghp_fixtureSecret0000000000000000000000 run "$ROOT/bin/loki" onboard access acme/app "$@" </dev/null); }
ob_a0="$(obacc)"; ob_r0=$?
ob_a1="$(obacc --require)"; ob_r1=$?
ob_a2="$(LOKI_GITHUB_ACCESS=repo obacc --json)"; ob_r2=$?
[ "$ob_r0/$ob_r1/$ob_r2" = 0/2/2 ] && [[ "$ob_a0" == *"wider: the repo scope"* && "$ob_a0" != *Refused* && "$ob_a1" == *"Refused: this sign-in reaches further than acme/app."* ]] \
    && [[ "$ob_a0$ob_a1$ob_a2" != *ghp_fixtureSecret* ]] && python3 -I -c '
import json,sys
r=json.loads(sys.argv[1])
assert set(r)=={"repo","kind","scopes","repository_count","role","wider","say","required","refused"}
assert (r["repo"],r["kind"],r["scopes"],r["repository_count"],r["role"],len(r["wider"]),r["required"],r["refused"])==("acme/app","classic",["repo"],None,["push"],1,True,True)
' "$ob_a2" \
    && ok "onboard access exits 0 on a wide sign-in, 2 when asked to refuse it, gives the --json fields and prints no token" || bad "onboard access ($ob_r0/$ob_r1/$ob_r2): $ob_a0 $ob_a2"
# ---- LANE 9 legs end ----

# ---- LAUNCH lane legs (#856) ----
# #856: loki receipt show with no run id prints the newest sealed receipt in this folder, the first sealed row of loki receipt list.
# Plant: in loki-ts/src/commands/proof.ts showProof, drop the `?? receiptRows().find(...)?.id` fallback; the no-id call says Missing run id again.
mkdir -p "$T/rs856/.loki/runs/e10-old" "$T/rs856/.loki/runs/e10-new"
printf '{"run_id":"e10-old","verdict":"NOT_PROVEN"}\n' > "$T/rs856/.loki/runs/e10-old/receipt.json"; touch -t 202601010000 "$T/rs856/.loki/runs/e10-old/receipt.json"
printf '{"run_id":"e10-new","verdict":"VERIFIED"}\n' > "$T/rs856/.loki/runs/e10-new/receipt.json"; touch -t 202602010000 "$T/rs856/.loki/runs/e10-new/receipt.json"
rs_o="$(ht "$T/rs856" '"$L" receipt show --json')"; rs_l="$(ht "$T/rs856" '"$L" receipt list --json')"
[[ "$rs_o" == *'"run_id":"e10-new"'*$'\nrc=0' ]] && [[ "$rs_l" == *'"id": "e10-new"'* ]] && ok "receipt show with no run id prints the newest sealed receipt (the first row of receipt list)" || bad "receipt show with no id: $rs_o"
# A run with an event log and no receipt is listed with its cost, by receipt list and by report cost; one still at work reads as running, never as one that lost its receipt.
# Plant: in loki-ts/src/commands/proof.ts receiptRows, put `if (!existsSync(rp)) continue;` back; e10-bare leaves the list.
rs_ev() { mkdir -p "$T/rs856/.loki/runs/$1"; printf '{"v":1,"seq":0,"ts":"%s","run":"%s","type":"run.started","stage":null,"data":{}}\n' "$2" "$1" > "$T/rs856/.loki/runs/$1/events.jsonl"; }
rs_ev e10-bare 2026-01-01T00:00:00.000Z; rs_ev e10-nocost 2026-01-01T00:00:00.000Z; rs_ev e10-going "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
printf '{"v":1,"seq":1,"ts":"2026-01-01T00:01:00.000Z","run":"e10-bare","type":"cost","stage":"implement","data":{"usd":0.25}}\n' >> "$T/rs856/.loki/runs/e10-bare/events.jsonl"
rs_l="$(ht "$T/rs856" '"$L" receipt list --json' | tr -d ' \n')"; rs_t="$(ht "$T/rs856" '"$L" receipt list')"; rs_o="$(ht "$T/rs856" '"$L" receipt show --json')"
[[ "$rs_l" == *'"id":"e10-bare","verdict":"UNCHECKED","sealed":null,"sealed_higher":null,"cost_usd":0.25}'* && "$rs_l" == *'"id":"e10-nocost","verdict":"UNCHECKED","sealed":null,"sealed_higher":null,"cost_usd":null}'* && "$rs_l" == *'"id":"e10-going","verdict":"RUNNING"'* ]] && grep -q '^e10-nocost .*no receipt .*cost not recorded' <<< "$rs_t" && grep -q '^e10-going .*not sealed yet .*RUNNING' <<< "$rs_t" && [[ "$rs_o" == *'"run_id":"e10-new"'*$'\nrc=0' ]] && ok "receipt list shows a run with no receipt and its cost, and one still running as running; receipt show with no id keeps the newest sealed one" || bad "receipt list with no receipt: $rs_t / $rs_l / $rs_o"
rs_c="$(ht "$T/rs856" '"$L" report cost --json' | tr -d ' \n')"; rs_h="$(ht "$T/rs856" '"$L" report cost')"
[[ "$rs_c" == *'"run_id":"e10-bare",'*'"cost_usd":0.25,"final_verdict":"noreceipt"'* && "$rs_c" == *'"run_id":"e10-nocost",'*'"cost_usd":null,"final_verdict":"noreceipt"'* && "$rs_c" == *'"final_verdict":"running"'* && "$rs_c" == *'"project_total_usd":0.25,"runs_without_cost":4'* && "$rs_h" == *'$0.25'*'cost not recorded for 4 of 5 runs'* ]] && ok "report cost counts a run with no receipt, with its cost when it recorded one" || bad "report cost with no receipt: $rs_h / $rs_c"
mkdir -p "$T/rs856-empty"; rs_e="$(ht "$T/rs856-empty" '"$L" receipt show')"
[[ "$rs_e" == *"Missing run id"*$'\nrc=2' ]] && ok "receipt show with no run id and no receipts still says Missing run id (exit 2)" || bad "receipt show with no receipts: $rs_e"
# ---- LAUNCH lane legs end ----

# ---- parts legs (13.11.0) ----
# loki doctor --parts lists the parts from result files; the fixture covers a broken file, off and on, a default part and stand-in endpoints.
# Plant: in loki-ts/src/util/parts.ts drop the `!isDefault` guard on removable; the default-part leg of the fixture fails.
mkdir -p "$T/parts/home"
parts_fx="$(env HOME="$T/parts/home" bun "$ROOT/tests/min/fixtures/parts.ts" "$ROOT" "$T/parts/work" 2>&1)"
[[ "$parts_fx" != *"bad:"* && "$parts_fx" == *"can build"* ]] && ok "parts fixture: list, broken file, off and on, default refused, endpoint verdicts" || bad "parts fixture: $parts_fx"
parts_j="$(ht "$T/parts" 'HOME="'"$T"'/parts/home" LOKI_PARTS_ROOT="'"$T"'/parts/work/install" "$L" doctor --parts --json')"
[[ "$parts_j" == *'"parts"'* && "$parts_j" == *'"version"'* && "$parts_j" == *$'\nrc=0' ]] && ok "loki doctor --parts --json prints the version and the parts" || bad "doctor --parts --json: $parts_j"
parts_d="$(ht "$T/parts" 'HOME="'"$T"'/parts/home" LOKI_PARTS_ROOT="'"$T"'/parts/work/install" "$L" doctor --parts deploy/basic --off')"
[[ "$parts_d" == *"cannot be removed"*$'\nrc=1' ]] && ok "loki doctor --parts <default part> --off is refused" || bad "doctor --parts default --off: $parts_d"
# ---- parts legs end ----

# ---- tool catalog leg ----
mkdir -p "$T/tools/home"
if tc="$(env HOME="$T/tools/home" bun "$ROOT/tests/min/fixtures/tool-catalog.ts" "$ROOT" "$T/tools/work" 2>&1)" && [[ "$tc" == *"ok: every file loads"* ]]; then
    ok "tool catalog: every file loads, a bad file is named, an address takes only a plain value"
else bad "tool catalog fixture: $tc"; fi

# ---- source checkout leaves the installed Hub alone ----
# From a source checkout, while instance.json names another install that exists, Loki starts no Hub, stops none and rewrites no record; --from-source or
# LOKI_CONTROL_FROM_SOURCE=1 is as before; no record starts as before; `control serve --help` prints help and leaves nothing. Throwaway HOME, a port that is not 47821.
# Plant: in loki-ts/src/commands/control.ts make mayOwnHub return { ok: true } first; the no-start and no-stop legs fail.
mkdir -p "$T/hubguard/other" "$T/hubguard/home-a/.loki/control" "$T/hubguard/home-b" "$T/hubguard/home-c"
cat > "$T/hubguard/leg.ts" <<'TS'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, base] = process.argv.slice(2) as [string, string];
const ctl = await import(join(root, "loki-ts/src/commands/control.ts"));
const out: string[] = [];
const leg = (name: string, pass: boolean, why: unknown = ""): void => { out.push(`${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : `: ${JSON.stringify(why)}`}`); };
const envOf = (home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, LOKI_CONTROL: "1", LOKI_CONTROL_DEFAULT_PORT: "47993", LOKI_CONTROL_START_WAIT_MS: "150", ...extra });
const rec = join(base, "home-a/.loki/control/instance.json");
writeFileSync(rec, `${JSON.stringify({ install_path: join(base, "other"), url: "http://127.0.0.1:47993", version: "0.0.1" })}\n`);
const before = readFileSync(rec, "utf8");
leg("HG0 this tree is a source checkout", ctl.isSourceCheckout() === true);
let starts = 0;
const stub = (): undefined => { starts++; return undefined; };
let blocked = "";
try { await ctl.ensureControlPlane(envOf(join(base, "home-a")), { cwd: root, waitMs: 150, startImpl: stub }); } catch (e) { blocked = (e as Error).message; }
leg("HG1 another install's Hub on record and a checkout: no start, the sentence is the reason", starts === 0 && blocked.startsWith("This is a source checkout, and the Hub on this machine belongs to the Loki installed at ") && blocked.endsWith("so it is left alone. To run a Hub from here, add --from-source."), { starts, blocked });
const stopRc = await ctl.runControl(["stop"], envOf(join(base, "home-a")));
leg("HG2 control stop from the checkout exits 2 and leaves the record and the service file alone", stopRc === 2 && readFileSync(rec, "utf8") === before && !existsSync(join(base, "home-a/.loki/control/service.json")), { stopRc });
const serveRc = await ctl.runControl(["serve"], envOf(join(base, "home-a")));
leg("HG3 a typed control serve without --from-source exits 2", serveRc === 2, { serveRc });
leg("HG4 the record is not rewritten", readFileSync(rec, "utf8") === before);
let named = "";
try { await ctl.ensureControlPlane(envOf(join(base, "home-a"), { LOKI_CONTROL_FROM_SOURCE: "1" }), { cwd: root, waitMs: 150, startImpl: stub }); } catch (e) { named = (e as Error).message; }
leg("HG5 LOKI_CONTROL_FROM_SOURCE=1 starts as before", starts === 1 && !named.startsWith("This is a source checkout"), { starts, named });
leg("HG6 mayOwnHub by name, and with no other install recorded, is ok", ctl.mayOwnHub(envOf(join(base, "home-a")), true).ok === true && ctl.mayOwnHub(envOf(join(base, "home-b")), false).ok === true);
let fresh = "";
try { await ctl.ensureControlPlane(envOf(join(base, "home-b")), { cwd: root, waitMs: 150, startImpl: stub }); } catch (e) { fresh = (e as Error).message; }
leg("HG7 no record on the machine starts as before", starts === 2 && !fresh.startsWith("This is a source checkout"), { starts, fresh });
const helpRc = await ctl.runControl(["serve", "--help"], envOf(join(base, "home-c")));
leg("HG8 control serve --help prints help, exits 0 and leaves no instance file", helpRc === 0 && !existsSync(join(base, "home-c/.loki/control/instance.json")) && starts === 2, { helpRc });
// the installed Hub was stopped: its record is gone, and service.json still names it. Then the checkout may not end the stop the person asked for.
const homeD = join(base, "home-d"), svc = join(homeD, ".loki/control/service.json"), stopped = `${JSON.stringify({ stopped: { at: "2026-12-22T10:00:00Z", by: "person" }, failed: null, restarts: [], install_path: join(base, "other") })}\n`;
mkdirSync(join(homeD, ".loki/control"), { recursive: true }); writeFileSync(svc, stopped);
leg("HG9 a stopped Hub of another install is still that install's", ctl.mayOwnHub(envOf(homeD), false).ok === false && ctl.mayOwnHub(envOf(homeD), true).ok === true);
const kept = await ctl.keepControlPlane(envOf(homeD), { repoDir: root, why: "start", throwaway: false, waitMs: 150, startImpl: stub }), left = readFileSync(svc, "utf8") === stopped;
const openRc = ctl.mayOwnHub(envOf(homeD), false).ok ? -1 : await ctl.runControl(["open", "--no-open"], envOf(homeD)); // asked only when it is refused: it would start a real Hub
leg("HG10 a refused open or start leaves the stop the person asked for", openRc === 2 && left && starts === 2 && readFileSync(svc, "utf8") === stopped, { openRc, left, starts, kept });
const has = (p: string): boolean => p.endsWith("/.git"), clone = join(homeD, ".claude/skills/loki-mode");
leg("HG11 the documented clone at the skill path is an install, a clone anywhere else is a checkout", ctl.isSourceCheckout(clone, has, homeD) === false && ctl.isSourceCheckout(join(homeD, "git/loki-mode"), has, homeD) === true);
console.log(out.join("\n"));
TS
hg_res="$(HOME="$T/hubguard/home-c" bun --no-env-file "$T/hubguard/leg.ts" "$ROOT" "$T/hubguard" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$hg_res"
[ "$(grep -c '^PASS ' <<< "$hg_res")" = 12 ] || bad "hub guard: expected 12 legs: $(tail -6 <<< "$hg_res")"
# ---- hub guard legs end ----
# ---- known holes legs (lane 7): stand-in scanner and stand-in Hub, no network, a throwaway HOME ----
mkdir -p "$T/holes/home" "$T/holes/repo"
cat > "$T/holes/leg.ts" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2]!, base = process.argv[3]!, home = join(base, "home"), repo = join(base, "repo");
const h = await import(join(root, "loki-ts/src/commands/holes.ts")), pb = await import(join(root, "loki-ts/src/engine10/pr_body.ts"));
const out: string[] = [], leg = (n: string, ok: boolean, why: unknown = ""): void => { out.push(`${ok ? "PASS" : "FAIL"} ${n}${ok ? "" : ` ${JSON.stringify(why)}`}`); };
const env = { HOME: home, PATH: process.env["PATH"] ?? "", LOKI_HOLE_SCANNER: "none", LOKI_EXPLOITED_LIST: "none" } as NodeJS.ProcessEnv;
const run = async (args: string[], e = env, extra = {}): Promise<{ rc: number; o: string; e: string }> => { let o = "", er = ""; const rc = await h.holesCmd(args, e, { out: (s: string) => { o += s; }, err: (s: string) => { er += s; }, cwd: repo, ...extra }); return { rc, o, e: er }; };
mkdirSync(repo, { recursive: true }); Bun.spawnSync(["git", "init", "-q", repo]);
writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "1.0.0" } }, "node_modules/left-pad": { version: "1.0.0" } } }));
const help = await run([]);
leg("KH1 help names the six commands", help.rc === 0 && ["scan", "list", "fix", "decide", "rule", "report"].every((w) => help.o.includes(`  ${w}`)), help.o);
const none = await run(["list"]);
leg("KH2 list with nothing kept says to scan and exits 1", none.rc === 1 && none.e.includes("holes scan"), none);
const off = await run(["scan"]);
leg("KH3 a scanner that is off is a failure, never zero holes", off.rc === 1 && /did not run/.test(off.e) && !/0 known hole/.test(off.o), off);
const agent = await run(["decide", "hf_x", "accept", "--reason", "r", "--until", "2027-01-01"], { ...env, LOKI_AGENT_ROLE: "builder" }, { hub: { url: "http://stand-in", call: async () => ({ status: 200, body: {} }) } });
leg("KH4 an agent's session cannot decide", agent.rc === 1 && /person/.test(agent.e), agent);
let calls: string[] = [];
const hub = { url: "http://stand-in", call: async (m: string, p: string) => { calls.push(`${m} ${p}`); return { status: 200, body: {} }; } };
const dec = await run(["decide", "hf_x", "does-not-apply", "--reason", "not imported"], { ...env, LOKI_AGENT_ROLE: "" }, { hub });
leg("KH5 a person's decision goes to the Hub route of that finding", dec.rc === 0 && calls.join() === "POST /v1/holes/hf_x/decide", { dec, calls });
const needs = await run(["decide", "hf_x", "accept", "--reason", "r"], env, { hub });
leg("KH6 accept without an end date is refused", needs.rc === 2, needs);
calls = [];
const item = await h.scanItem({ url: "http://stand-in", call: async (m: string, p: string) => { calls.push(`${m} ${p}`); return { status: 404, body: {} }; } }, repo, "o/r", env);
leg("KH7 a scan item whose scanner cannot answer puts nothing to the Hub and fails with its kind", item.ok === false && !calls.some((c) => c.startsWith("PUT")), { item, calls });
const scanned = async (refuse: string): Promise<{ r: { ok: boolean; result?: { versions?: string } }; puts: string[] }> => {
  const puts: string[] = [], call = async (m: string, p: string, b?: { repo?: string }) => { if (m === "PUT") puts.push(`${p} ${b?.repo}`); return m === "PUT" && p !== refuse ? { status: 200, body: {} } : { status: 404, body: { error: "not here" } }; };
  const side = { holes: [], reads: [] }, scanner = { name: "standin", describe: () => ({ reads: "", sends: "", needs: "" }), scan: async () => ({ ok: true, value: { scanner: "standin", source_at: null, head: side, base: null, versions: {} } }) };
  return { r: await h.scanItem({ url: "http://stand-in", call }, repo, "o/r", env, { scanner }), puts };
};
const both = await scanned(""), noVersions = await scanned("/v1/estate"), noScan = await scanned("/v1/holes/scans");
leg("KH10 a scan item puts the versions of the checkout once, after its scan and under the same name", both.r.ok && both.r.result?.versions === "kept" && both.puts.join() === "/v1/holes/scans o/r,/v1/estate o/r", both);
leg("KH11 versions the Hub does not take leave the scan complete, and a scan it does not take sends none", noVersions.r.ok && noVersions.r.result?.versions === "not kept: not here" && !noScan.r.ok && noScan.puts.join() === "/v1/holes/scans o/r", { noVersions, noScan });
leg("KH8 no holes block gives no section", pb.holesSection(null) === "" && pb.holesSection({ supply: {} }) === "");
const sec = pb.holesSection({ supply: { holes: { scanner: "standin", source_at: "2026-12-01T00:00:00Z", asked: ["CVE-2020-1"], gone: ["CVE-2020-1|npm|left-pad|package-lock.json"], stays: [], came: [], accepted: [], not_listed_before: [], unasked: [], moved_breaking: [], version_down: [], reads: { base: [], head: [{ path: "yarn.lock", state: "partial" }] }, only_dependency_files: true, stands: true, lowers: "none", why: "" } } });
leg("KH9 the section names what is gone and what was not read in full", /Gone after this change: left-pad/.test(sec) && /Not read in full: yarn\.lock/.test(sec) && /scan stands/.test(sec), sec);
console.log(out.join("\n"));
TS
kh_res="$(HOME="$T/holes/home" bun --no-env-file "$T/holes/leg.ts" "$ROOT" "$T/holes" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$kh_res"
[ "$(grep -c '^PASS ' <<< "$kh_res")" = 11 ] || bad "known holes: expected 11 legs: $(tail -6 <<< "$kh_res")"
# ---- known holes legs end ----

# ---- delivery and journeys (13.23.0) ----
mkdir -p "$T/deliver/home" "$T/deliver/repo"
git init -q "$T/deliver/repo"
dl() { (cd "$T/deliver/repo" && HOME="$T/deliver/home" env -u LOKI_DIR "$@" 2>&1); }
dl_lines() { find "$T/deliver/home" -name ship.jsonl -exec cat {} + 2>/dev/null | wc -l | tr -d ' '; }
for dl_cmd in "deliver on" "journeys confirm sign-in"; do
  dl_out="$(dl env LOKI_E10_STAGE=build "$ROOT/bin/loki" $dl_cmd --by "A Person")"; dl_rc=$?
  { [ "$dl_rc" != 0 ] && [ "$(dl_lines)" = 0 ]; } && ok "an agent session cannot run loki $dl_cmd, and no line is written" || bad "loki $dl_cmd in an agent session: rc $dl_rc, $(dl_lines) line(s): $dl_out"
done
dl_out="$(dl "$ROOT/bin/loki" deliver status --json)"
printf '%s' "$dl_out" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["ok"] and d["state"]["on"] is False and d["can"]==["on"] else 1)' && ok "loki deliver status --json says off where no line exists" || bad "loki deliver status --json gave: $dl_out"
# ---- delivery and journeys end ----

# ---- CRASH-FUZZ (13.23.3): broken states x commands on the stand-in, no network. Every cell ends in words: never a stack frame, a Traceback, a raw
# error code, or a non-zero exit that says nothing, and no VERIFIED where the clean state does not say VERIFIED. A new crash adds one state or one
# command to these lists. Plant: remove the excepthook line in autonomy/loki (_PY_BOOT), or the endPlainly call in loki-ts/src/runner/crash.ts.
CF="$T/fuzz"; mkdir -p "$CF/home" "$CF/base" "$CF/nogit-bin" "$CF/out"
cf_env() { env -u LOKI_DIR LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$ROOT/tests/min/fixtures/e2e/bin/claude" "$@"; }
( cd "$CF/base" && git init -q -b main && git config user.name t && git config user.email t@example.com \
  && printf 'export const add = (a: number, b: number) => a + b;\n' > calc.ts \
  && printf 'import { expect, test } from "bun:test";\nimport { add } from "./calc.ts";\ntest("add", () => expect(add(1, 2)).toBe(3));\n' > calc.test.ts \
  && printf '{"name":"c","type":"module"}\n' > package.json && git add -A && git commit -qm base \
  && HOME="$CF/home" cf_env "$ROOT/bin/loki" start "add a multiply function to calc.ts" > "$CF/start.log" 2>&1 )
CF_RUN="$(ls "$CF/base/.loki/runs" 2>/dev/null | grep -m1 '^e10-')"
grep -q '^Outcome:' "$CF/start.log" && [ -n "$CF_RUN" ] && ok "CRASH-FUZZ: the base run is there to break" || bad "CRASH-FUZZ: no base run: $(tail -3 "$CF/start.log")"
# PATH without git: every program of the usual places but git and gh
for cf_d in $(printf '%s' "$PATH" | tr ':' ' '); do
    for cf_p in "$cf_d"/*; do
        cf_n="${cf_p##*/}"
        case "$cf_n" in git | git-* | gh) continue ;; esac
        [ -x "$cf_p" ] && [ ! -e "$CF/nogit-bin/$cf_n" ] && ln -s "$cf_p" "$CF/nogit-bin/$cf_n" 2>/dev/null
    done
done
CF_STATES="clean nogit plaindir empty nocommit detached lokifile lokiro homero homemissing homefile cut tailcut emptied array string object null binary dead nogitbin"
cf_json() { find "$1/.loki" -type f \( -name '*.json' -o -name '*.jsonl' \) 2>/dev/null; }
cf_state() { # $1 state: makes $CF/$1/repo and $CF/$1/home
    local d="$CF/$1" f n
    mkdir -p "$d/home"
    case "$1" in
        plaindir) mkdir -p "$d/repo" && printf 'x\n' > "$d/repo/a.txt" ;;
        empty) mkdir -p "$d/repo" ;;
        nocommit) mkdir -p "$d/repo" && git init -q "$d/repo" ;;
        *) cp -R "$CF/base" "$d/repo" && cp -R "$CF/home/." "$d/home/" ;;
    esac
    case "$1" in
        nogit) rm -rf -- "$d/repo/.git" ;;
        detached) git -C "$d/repo" checkout -q --detach ;;
        lokifile) rm -rf -- "$d/repo/.loki" && printf 'x\n' > "$d/repo/.loki" ;;
        lokiro) chmod -R a-w "$d/repo/.loki" ;;
        homero) chmod -R a-w "$d/home" ;;
        homemissing) rm -rf -- "$d/home" ;;
        homefile) rm -rf -- "$d/home" && printf 'x\n' > "$d/home" ;;
        dead) f="$d/repo/.loki/runs/$CF_RUN/events.jsonl"; grep -v '"type":"run.completed"' "$f" > "$f.n"; mv "$f.n" "$f" ;;
        cut | tailcut | emptied | array | string | object | null | binary)
            cf_json "$d/repo" | while IFS= read -r f; do
                case "$1" in
                    cut) n=$(wc -c < "$f"); head -c $((n / 2)) "$f" > "$f.n" ;;
                    tailcut) n=$(wc -c < "$f"); head -c $((n > 7 ? n - 7 : 0)) "$f" > "$f.n" ;;
                    emptied) : > "$f.n" ;;
                    array) printf '[]\n' > "$f.n" ;;
                    string) printf '"x"\n' > "$f.n" ;;
                    object) printf '{}\n' > "$f.n" ;;
                    null) printf 'null\n' > "$f.n" ;;
                    binary) printf '\377\376{\n' > "$f.n" ;;
                esac
                mv "$f.n" "$f"
            done ;;
    esac
}
cf_cells() { # $1 state: each command of the list in that state; one line per bad cell in $CF/out/$1
    local d="$CF/$1" cmd rc out why path="$PATH" at="$CF/$1/repo"
    [ "$1" = nogitbin ] && path="$CF/nogit-bin"
    while IFS= read -r cmd; do
        [ -n "$cmd" ] || continue
        out="$(cd "$at" && HOME="$d/home" PATH="$path" cf_env perl -e 'alarm shift; exec @ARGV' 90 "$ROOT/bin/loki" ${cmd//RUN/$CF_RUN} 2>&1 </dev/null)"; rc=$?
        why=""
        grep -qE '^ +at .*(\(|:[0-9]+:[0-9]+)|Traceback \(most recent|(^|[^A-Za-z_])(ENOENT|EACCES|ENOTDIR|EISDIR|EROFS|EPIPE|EPERM)[:,]|line [0-9]+: .*: (unbound variable|command not found|Permission denied|No such file)' <<< "$out" && why="raw error"
        [ "$rc" != 0 ] && [ -z "$out" ] && why="exit $rc with no words"
        [ "$rc" -ge 142 ] && why="did not end (exit $rc)"
        [ "$1" != clean ] && [[ "$cmd" == *verify* ]] && grep -qE '^ *verdict: VERIFIED' <<< "$out" && ! grep -qxF "$cmd" "$CF/clean-verified" && why="VERIFIED where the clean state is not"
        [ "$1" = clean ] && grep -qE '^ *verdict: VERIFIED' <<< "$out" && printf '%s\n' "$cmd" >> "$CF/clean-verified"
        [ -z "$why" ] || printf '%s | %s | %s: %s\n' "$1" "$cmd" "$why" "$(head -3 <<< "$out" | tr '\n' ' ' | cut -c1-200)"
    done > "$CF/out/$1" <<CMDS
$(case "$1" in clean | lokifile | lokiro | homefile | homero | binary | nogitbin) echo doctor ;; esac)
status
status --json
status RUN
receipt list
receipt show RUN
receipt show RUN --json
receipt md RUN
receipt verify RUN
verify RUN
verify
review
review --staged
review --risk
report cost
cost --json
report scorecard
report release-notes HEAD~1..HEAD
memory
memory list
config show
own
intent
stop
pause
resume
cancel
export json
help
version
CMDS
}
: > "$CF/clean-verified"
cf_state clean; cf_cells clean
cf_i=0
for cf_s in $CF_STATES; do
    [ "$cf_s" = clean ] && continue
    ( cf_state "$cf_s"; cf_cells "$cf_s" ) &
    cf_i=$((cf_i + 1)); [ $((cf_i % 10)) = 0 ] && wait
done
wait
chmod -R u+w "$CF" 2>/dev/null
cf_n=0; for cf_s in $CF_STATES; do [ -f "$CF/out/$cf_s" ] && cf_n=$((cf_n + 1)); done
[ "$cf_n" = 21 ] && ok "CRASH-FUZZ: all 21 states were run" || bad "CRASH-FUZZ: $cf_n of 21 states ran"
cf_bad="$(cat "$CF"/out/*)"
[ -z "$cf_bad" ] && ok "CRASH-FUZZ: every command in every broken state ends in words" || bad "CRASH-FUZZ: $(printf '%s\n' "$cf_bad" | wc -l | tr -d ' ') bad cell(s):
$cf_bad"
# ---- CRASH-FUZZ end ----

# A VERIFIED label stands on the receipt: with receipt.json gone, status says UNCHECKED. Plant: util/run_outputs.ts resultOfRun returns r unchanged.
cp -R "$CF/base" "$CF/norec" && rm -f -- "$CF/norec/.loki/runs/$CF_RUN/receipt.json"
nr="$(cd "$CF/norec" && HOME="$CF/home" cf_env "$ROOT/bin/loki" status 2>&1; cd "$CF/norec" && HOME="$CF/home" cf_env "$ROOT/bin/loki" status --json 2>/dev/null)"
grep -q "^Loki 10 run $CF_RUN: UNCHECKED" <<< "$nr" && grep -q '"outcome":"UNCHECKED"' <<< "$nr" && ! grep -qE ': VERIFIED|"(label|outcome|verdict)":"VERIFIED"|^ +proven ' <<< "$nr" \
    && ok "status with no receipt shows no VERIFIED label" || bad "status with no receipt: $(head -c 400 <<< "$nr")"

# Damaged learnings lines survive a dedupe and are counted; a memory file that cannot be read is said, never "No matches".
# Plant: commands/memory.ts dedupe skips a line that does not parse; searchMemory drops the unread push.
MD="$T/memdedupe"; mkdir -p "$MD/home/.loki/learnings" "$MD/work/.loki/decisions"
printf '{"description":"a"}\nnot json\n{"description":"a"}\n' > "$MD/home/.loki/learnings/patterns.jsonl"
md="$(cd "$MD/work" && HOME="$MD/home" LOKI_CONTROL=0 "$ROOT/bin/loki" memory dedupe 2>&1)"
grep -qx 'not json' "$MD/home/.loki/learnings/patterns.jsonl" && grep -q 'patterns: 1 line(s) could not be read; they are kept' <<< "$md" && grep -q 'removed 1 duplicates' <<< "$md" \
    && ok "memory dedupe keeps damaged lines and says how many" || bad "memory dedupe: $md"
printf 'needle\n' > "$MD/work/.loki/decisions/d.md"; chmod 000 "$MD/work/.loki/decisions/d.md"
ms="$(cd "$MD/work" && HOME="$MD/home" LOKI_CONTROL=0 "$ROOT/bin/loki" memory search needle 2>&1)"; msrc=$?
chmod 600 "$MD/work/.loki/decisions/d.md"
! _min_modes_bind || { [ "$msrc" = 1 ] && grep -q 'could not be read' <<< "$ms" && ! grep -q '^No matches' <<< "$ms" && ok "memory search says a file could not be read" || bad "memory search: rc $msrc: $ms"; }

# GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE of another repository are dropped by bin/loki; those of this folder's own (a git hook) are kept.
# Plant: bin/loki, drop the `unset GIT_DIR ...` line.
GE="$T/gitenv"; mkdir -p "$GE/a" "$GE/b" "$GE/home"
for ge_r in a b; do git -C "$GE/$ge_r" init -q -b main && git -C "$GE/$ge_r" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "$ge_r"; done
git -C "$GE/a" worktree add -q -b side "$GE/wt"
# Exercise the real launcher condition including its offline-route predicate. Run it as a
# script with the same verb a caller passes. An empty extraction must not count as a test.
sed -n '/^_loki_local_review() {/,/^fi$/p' "$ROOT/bin/loki" > "$GE/environment.sh"
grep -q '^fi$' "$GE/environment.sh" || bad "git environment: the startup guard is missing"
printf '%s\n' 'printf "%s|%s|%s|%s\n" "${GIT_DIR:-}" "${GIT_WORK_TREE:-}" "${GIT_INDEX_FILE:-}" "${GIT_COMMON_DIR:-}"' >> "$GE/environment.sh"
ge() { # ge <folder> VAR=value...: what verify sees after startup
    local at="$1"; shift
    (cd "$at" && env "$@" bash -euo pipefail "$GE/environment.sh" verify)
}
ge_other="$(ge "$GE/a" GIT_DIR="$GE/b/.git" GIT_WORK_TREE="$GE/b" GIT_INDEX_FILE="$GE/b/.git/index"; ge "$GE/a" GIT_INDEX_FILE="$GE/b/.git/index"; ge "$GE/a" GIT_WORK_TREE="$GE/b"; ge "$GE/a" GIT_COMMON_DIR="$GE/b/.git"; ge "$GE/a" GIT_DIR=.git GIT_COMMON_DIR="$GE/b/.git")"
ge_own="$(ge "$GE/a" GIT_DIR=.git GIT_INDEX_FILE="$GE/a/.git/next-index-1.lock")"
ge_wt="$(ge "$GE/wt" GIT_COMMON_DIR="$GE/a/.git" GIT_DIR="$GE/a/.git/worktrees/wt" GIT_INDEX_FILE="$GE/a/.git/worktrees/wt/index")"
[ "$ge_other" = $'|||\n|||\n|||\n|||\n|||' ] && [ "$ge_own" = ".git||$GE/a/.git/next-index-1.lock|" ] && [ "$ge_wt" = "$GE/a/.git/worktrees/wt||$GE/a/.git/worktrees/wt/index|$GE/a/.git" ] \
    && ok "git environment: another repository's is dropped, a hook's own is kept" || bad "git environment: other [$ge_other] own [$ge_own] worktree [$ge_wt]"
ge_v="$(cd "$GE/a" && HOME="$GE/home" LOKI_CONTROL=0 GIT_DIR="$GE/b/.git" "$ROOT/bin/loki" verify 2>&1 | grep '^revision:')"
[[ "$ge_v" == "revision: $(git -C "$GE/a" rev-parse --short=7 HEAD) "* ]] && ok "loki verify reads this folder under another repository's GIT_DIR" || bad "verify under a foreign GIT_DIR: $ge_v"

# A full disk: a run whose log ends in a half-written line still reads as one the next start goes on with, and the sentence is said once.
# Plant: util/run_outputs.ts stagesResumable reads the raw log; runner/crash.ts endPlainly drops the SAID test.
cp -R "$CF/base" "$CF/torn" && ft="$CF/torn/.loki/runs/$CF_RUN/events.jsonl" && ft_n="$(grep -n '"type":"stage.started","stage":"implement"' "$ft" | head -1 | cut -d: -f1)"
head -n "${ft_n:-1}" "$ft" > "$ft.n" && printf '{"v":1,"se' >> "$ft.n" && mv "$ft.n" "$ft"
ft_o="$(cd "$CF/torn" && HOME="$CF/home" cf_env "$ROOT/bin/loki" status 2>&1)"
grep -q 'goes on with it from where it stopped' <<< "$ft_o" && ! grep -q 'begins a new run' <<< "$ft_o" && ok "status after a half-written last line says the next start goes on with the run" || bad "status on a torn log: $ft_o"
fd_o="$(cd "$ROOT/loki-ts" && HOME="$CF/home" bun --no-env-file -e 'const c = await import("./src/runner/crash.ts"); const e = Object.assign(new Error("x"), { code: "ENOSPC" }); c.endPlainly(e); c.saidByWorker(28); c.endPlainly(e);' 2>&1)"
[ "$(grep -c 'the disk is full' <<< "$fd_o")" = 1 ] && ok "a full disk is said once when the worker said it" || bad "full disk: $fd_o"

# Whatever bytes a provider ends its session with, "Left" holds printable characters only. Plant: engine10/hold_labels.ts runResultOf `clean` returns noLocalPaths alone.
pb="$(cd "$ROOT/loki-ts" && bun --no-env-file -e 'const { runResultOf } = await import("./src/engine10/hold_labels.ts"); const ev = (type, stage, data) => ({ v: 1, seq: 0, ts: "2026-01-01T00:00:00.000Z", run: "e10-x", type, stage, data }); const r = runResultOf({ runId: "e10-x", receipt: null, events: [ev("run.started", null, {}), ev("session.ended", "implement", { exit: "error", error_line: "boom \u001b[2J\u0007\u009b\u202e\ufffd\ufffd end" }), ev("run.completed", null, { verdict: "FAILED", not_proven: [] })] }); const t = r.left.map((i) => i.what + i.raw).join(" "); console.log(t.includes("boom"), /[\u0000-\u001f\u007f-\u009f\u202e\ufffd]/.test(t));' 2>&1)"
[ "$pb" = "true false" ] && ok "a provider's unsafe characters do not reach Left" || bad "provider bytes in Left: $pb"

# Plants: engine10/hold_labels.ts signInNext answering "claude auth login" for every agent.
sn="$(cd "$ROOT/loki-ts" && bun --no-env-file -e 'const { signInNext } = await import("./src/engine10/hold_labels.ts"); console.log(["claude", "opencode", "gemini"].map((p) => signInNext(p).command).join(","))' 2>&1)"
[ "$sn" = "claude auth login,opencode auth login," ] && ok "a refused sign-in names the step of the agent the run used" || bad "sign-in step: $sn"

# A learnings file that cannot be read is said, never counted as 0: a damaged one with no line left that parses, and one that is a folder. A file that is
# not there still counts 0. Plant: commands/memory.ts learned() drops the damaged-file rule (Patterns reads 0).
ML="$T/memlist"; mkdir -p "$ML/home/.loki/learnings/successes.jsonl" "$ML/work"
printf 'not json\nnot json either\n' > "$ML/home/.loki/learnings/patterns.jsonl"
ml="$(cd "$ML/work" && HOME="$ML/home" LOKI_CONTROL=0 "$ROOT/bin/loki" memory list --json 2>/dev/null)"; mlrc=$?
[ "$mlrc" = 1 ] && [ "$(jq -c '[.patterns, .mistakes, .successes]' <<< "$ml" 2>/dev/null)" = "[null,0,null]" ] \
    && ok "memory list: a damaged or unreadable learnings file has no count, a missing one counts 0" || bad "memory list: rc $mlrc: $(head -c 300 <<< "$ml")"

# The documented way to save a provider is the one a run reads. Plant: config set writing only .loki/config/settings.json.
mkdir -p "$ML/cfg" "$ML/home"; (cd "$ML/cfg" && git init -q . && HOME="$ML/home" "$ROOT/bin/loki" config set provider opencode >/dev/null 2>&1)
[ "$(cat "$ML/cfg/.loki/state/provider" 2>/dev/null)" = opencode ] && ok "loki config set provider saves the choice a run reads" || bad "config set provider did not reach .loki/state/provider: $(cat "$ML/cfg/.loki/state/provider" 2>/dev/null)"
# One list of agents: the guide hands the two capability rows to loki doctor, opencode claims no subagents, and no setting names the removed sound key.
# Plant: set subagents back to true in runner/provider_opencode.ts.
[ "$(grep -cE '^\| \*\*(Task Tool \(Subagents\)|Parallel Agents)\*\* \| run `loki doctor` \| run `loki doctor` \|$' "$ROOT/skills/providers.md")" = 2 ] && ok "guide: agent capability rows point at loki doctor" || bad "guide: agent capability rows"
al="$(cd "$ROOT/loki-ts" && bun --no-env-file -e 'const { agentRows } = await import("./src/commands/doctor.ts"); console.log((await agentRows(async () => null)).find((r) => r.name === "opencode").cannot.includes("start subagents"));' 2>&1)"
[ "$al" = "true" ] && ok "doctor: opencode cannot start subagents" || bad "doctor opencode cannot: $al"
# config-map.sh may say why an old sound key does nothing; any other line naming one fails.
if grep -rnE 'LOKI_NOTIFICATION_SOUND|notifications\.sound' "$ROOT/autonomy" "$ROOT/loki-ts/src" "$ROOT/skills" "$ROOT/providers" | grep -qvE '/autonomy/lib/config-map\.sh:[0-9]+:.*; no sound setting is read"$'; then bad "the removed sound setting is still named"; else ok "no file names the removed sound setting"; fi

# One answer per command: the bash second copies are gone and bin/loki and autonomy/loki say the same.
bc_left="$(grep -nE '^(cmd_status|list_running_sessions|cmd_control|cmd_estimate|_wiki_show|cmd_completions|cmd_state|_loki_new_session_exec|loki_trim_banner|maybe_show_auto_plan|synthesize_brief_prd|synthesize_repo_prd|log_debug)\(\)' "$ROOT/autonomy/loki")"
[ -z "$bc_left" ] && ok "autonomy/loki defines no second copy of a command" || bad "second copies back: $bc_left"
bc_sh="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/autonomy/loki" status --help </dev/null 2>&1)"
bc_bin="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" status --help </dev/null 2>&1)"
[ -n "$bc_bin" ] && [ "$bc_sh" = "$bc_bin" ] && ok "status --help is the same through autonomy/loki and bin/loki" || bad "status --help differs: $bc_sh"
bc_st="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" state </dev/null 2>&1)"; bc_rc=$?
case "$bc_rc $bc_st" in "2 "*"loki status"*) ok "loki state exits 2 and names loki status" ;; *) bad "loki state: rc=$bc_rc $bc_st" ;; esac
bc_a="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" completions bash </dev/null 2>&1)"
bc_b="$(cd "$T" && LOKI_CONTROL=0 run bash "$ROOT/bin/loki" completion bash </dev/null 2>&1)"
[ -n "$bc_b" ] && [ "$bc_a" = "$bc_b" ] && ok "loki completions bash prints what loki completion bash prints" || bad "completions and completion differ"
bc_files="$T/bc-files"; mkdir -p "$bc_files"; : >"$bc_files/My PRD.md"
bc_n="$(cd "$bc_files" && bash -c 'eval "$1"; COMP_WORDS=(loki start My); COMP_CWORD=2; _loki_complete; printf "%s:%s" "${#COMPREPLY[@]}" "${COMPREPLY[0]}"' _ "$bc_b" 2>/dev/null)"
bc_one='My PRD.md'; bash -c 'type compopt' >/dev/null 2>&1 || bc_one='My\ PRD.md' # bash 3.2 gets the name quoted
[ "$bc_n" = "1:$bc_one" ] && ok "bash completion offers a file name with a space as one word" || bad "bash completion split a file name: $bc_n"
bc_home="$T/bc-home"; mkdir -p "$bc_home"
bc_ins="$(cd "$ROOT/loki-ts" && HOME="$bc_home" bun --no-env-file --config=/dev/null -e 'const { autoInstall } = await import("./src/cli/completions.ts");
const { rmSync } = await import("node:fs"), home = process.env.HOME!, o = { home, version: "1", env: {}, fpath: [] }, f = home + "/.local/share/bash-completion/completions/loki";
const a = autoInstall(o).status; rmSync(f); console.log(a, autoInstall(o).status, autoInstall({ ...o, force: true }).status, await Bun.file(f).exists());' 2>&1)"
[ "$bc_ins" = "installed current installed true" ] && ok "completions asked for by name are written again when the file is gone" || bad "completion install gave: $bc_ins"
# Statements the docs once made that the code does not support do not come back. Plant: put any one of these lines' text back in its page.
stale=""
while IFS='|' read -r f old; do grep -Fq -- "$old" "$ROOT/$f" && stale="$stale [$f: $old]"; done <<'STALE'
autonomy/loki|LOKI_CONFIG_DUMP=1 loki start
docs/cost-controls.md|LOKI_CONFIG_DUMP=1 loki start
docs/TOOL-INTEGRATION.md|the MCP memory tools
docs/DEPLOYMENT.md|--move ID \\
docs/DEPLOYMENT.md|being added by another lane
docs/DEPLOYMENT.md|A 200 response does not mean a build started
docs/DEPLOYMENT.md|(not yet live)
docs/air-gapped.md|unless `LOKI_IMAGE` names your registry image
docs/dev/architecture-reference.md|specialist added to code review pool
docs/dev/architecture-reference.md|LOKI_E10_NRD_BUDGET_S
docs/COMPONENTS.md|Reviewer council and verdict logic
docs/COMPONENTS.md|Efficiency and reward metrics
docs/ARCHITECTURE.md|Efficiency and reward metrics
docs/ARCHITECTURE.md|~100 cmd_ functions
docs/network-security.md|egress to only the AI API endpoints
docs/network-security.md|com.docker.network.bridge.enable_icc: "false"
docs/network-security.md|for unexpected traffic patterns
docs/audit-logging.md|read proof pages from earlier
docs/security-controls.md|send code only to model endpoints an admin listed
docs/security-controls.md|Every action in the Hub has a name
docs/INCIDENT-RUNBOOK.md|`loki verify <run id>` on the reporter's receipt
docs/image-provenance.md|v7.4.10 and later | v7.4.10 through
docs/v10/GUIDE.md|BUDGET_LIMIT=5
docs/v10/GUIDE.md|loki start --simple prd.md
docs/v10/GUIDE.md|the implement time budget goes
docs/v10/GUIDE.md|formatSummary
docs/v10/GUIDE.md|renderReviewerBody
docs/v10/GUIDE.md|README.md's Loki 10 section
docs/alternative-installations.md|The API-key path is unavailable
docs/INSTALLATION.md|**Montrics**
docs/PRIVACY.md|The optional profile form
docs/spec-first-intent.md|| Bun runner (`loki start`, default)
.github/CONTRIBUTING.md|GitHub runs no test workflow, so
docs/TESTING.md|GitHub Actions runs no test workflow; this
STALE
grep -Fq 'Splunk <token>' "$ROOT/docs/siem-integration.md" || stale="$stale [docs/siem-integration.md: the Splunk secret form is not said]"
[ -z "$stale" ] && ok "corrected doc statements stay corrected" || bad "a doc says again what the code does not support:$stale"
# Behaviour a person meets in a deploy or a review is written where they look. Each row fails when its page loses the statement.
unsaid=""
while IFS='|' read -r f want; do grep -Fq -- "$want" "$ROOT/$f" || unsaid="$unsaid [$f: $want]"; done <<'SAID'
docs/DEPLOYMENT.md|**When an unattended move waits.**
docs/DEPLOYMENT.md|| `package` | Writes a change package
docs/DEPLOYMENT.md|| `package` | no | nothing
docs/DEPLOYMENT.md|<record>/packages/<target>/<environment>/<commit>/
docs/DEPLOYMENT.md|#### Fields that watch a service
docs/DEPLOYMENT.md|| `numbers` |
docs/DEPLOYMENT.md|| `availability` |
docs/DEPLOYMENT.md|| `exposure` |
docs/DEPLOYMENT.md|| `service` |
docs/DEPLOYMENT.md|| `traces` |
docs/DEPLOYMENT.md|reports accessibility findings
docs/DEPLOYMENT.md|LOKI_GUARD_NUMBERS
wiki/CLI-Reference.md|propose\|confirm\|permit`
SAID
[ -z "$unsaid" ] && ok "the deploy guide and the CLI reference state the holds, the package target, the watch fields, the guard numbers and permit" || bad "a page lacks:$unsaid"


# scripts/sync-to-vibe-kanban.sh on a temp database, sqlite3 stood in by python's sqlite3 module (stops at the first error, so an
# open transaction is rolled back). Plants: drop the "tasks" unwrap; map_priority compares a string; drop the task title fallback; delete
# outside the transaction.
VK="$T/vk"; mkdir -p "$VK/bin" "$VK/work/.loki/queue"
cat > "$VK/bin/sqlite3" <<'EOF'
#!/usr/bin/env python3
import sqlite3, sys
a = [x for x in sys.argv[1:] if x != "-bail"]
db = sqlite3.connect(a[0], isolation_level=None)
try:
    if len(a) > 1:
        for row in db.execute(a[1]):
            print("|".join(str(v) for v in row))
    else:
        db.executescript(sys.stdin.read())
except sqlite3.Error as e:
    sys.exit(str(e))
EOF
chmod +x "$VK/bin/sqlite3"
python3 -c 'import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.executescript("CREATE TABLE projects(id BLOB, name TEXT, default_agent_working_dir TEXT, created_at TEXT, updated_at TEXT); CREATE TABLE tasks(id BLOB, project_id BLOB, title TEXT, description TEXT, status TEXT, created_at TEXT, updated_at TEXT);"); d.commit()' "$VK/db.sqlite"
printf '{"tasks":[{"id":"gh-1","title":"wrapped card"}]}\n' > "$VK/work/.loki/queue/pending.json"
printf '[{"id":"todo-0","priority":"medium","payload":{"action":"string priority card"}}]\n' > "$VK/work/.loki/queue/in-progress.json"
printf '[{"id":"t-2","title":"title only card"}]\n' > "$VK/work/.loki/queue/completed.json"
vk_sync() { (cd "$VK/work" && PATH="$VK/bin:$PATH" VIBE_KANBAN_DB="$VK/db.sqlite" run bash "$ROOT/scripts/sync-to-vibe-kanban.sh"); }
vk_cards() { python3 -c 'import sqlite3, sys; print(";".join(r[0] + "=" + r[1].replace("\n", " ") for r in sqlite3.connect(sys.argv[1]).execute("SELECT title, description FROM tasks ORDER BY title")))' "$VK/db.sqlite"; }
vk_out="$(vk_sync)"; vk_all="$(vk_cards)"
has "vibe sync reads a {\"tasks\":[...]} queue file" "$vk_all" "[Loki] wrapped card="
has "vibe sync takes a string priority" "$vk_all" "Priority: MEDIUM Loki ID: todo-0"
has "vibe sync names a card with no payload by its title" "$vk_all" "[Loki] title only card="
printf '[{"id":"cut\n' > "$VK/work/.loki/queue/failed.json"
vk_out="$(vk_sync)"; vk_rc=$?
[ "$vk_rc" != 0 ] && [ "$(vk_cards)" = "$vk_all" ] && ! grep -q 'Synced' <<< "$vk_out" \
    && ok "vibe sync on a cut queue file keeps the old cards and exits nonzero" || bad "vibe sync on a cut file: rc $vk_rc, cards $(vk_cards), $vk_out"
rm -f "$VK/work/.loki/queue/failed.json"
python3 -c 'import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.execute("CREATE TRIGGER no_title_only BEFORE INSERT ON tasks WHEN NEW.title LIKE \x27%title only%\x27 BEGIN SELECT RAISE(ABORT, \x27refused\x27); END"); d.commit()' "$VK/db.sqlite"
vk_out="$(vk_sync)"; vk_rc=$?
[ "$vk_rc" != 0 ] && [ "$(vk_cards)" = "$vk_all" ] && ! grep -q 'Synced' <<< "$vk_out" \
    && ok "vibe sync keeps the old cards when an insert fails" || bad "vibe sync on a refused insert: rc $vk_rc, cards $(vk_cards), $vk_out"

# Config file parsing (autonomy/lib/config-map.sh, loki_yaml.py). Plant: revert either file; each leg fails.
cm="$T/cm"; mkdir -p "$cm/other" "$cm/mike"
cat > "$cm/other/yq" <<'SH'
#!/bin/sh
[ "$1" = --version ] && { echo "yq 3.4.3"; exit 0; }
echo wrong
SH
# Stands in for mikefarah yq holding `dashboard.port: false`: `//` swallows false.
cat > "$cm/mike/yq" <<'SH'
#!/bin/sh
[ "$1" = --version ] && { echo "yq (https://github.com/mikefarah/yq/) version v4.44.1"; exit 0; }
case "$*" in *".dashboard.port //"*) echo ;; *".dashboard.port |"*) echo false ;; esac
SH
chmod +x "$cm/other/yq" "$cm/mike/yq"
cm_port() { env -u LOKI_DASHBOARD_PORT PATH="$1:$PATH" bash -c '. "$1/autonomy/lib/config-map.sh"; loki_apply_config_file "$2" >/dev/null 2>&1; printf "%s" "${LOKI_DASHBOARD_PORT:-unset}"' _ "$ROOT" "$2"; }
printf 'dashboard:\n  port: 1234\n' > "$cm/a.yaml"
v="$(cm_port "$cm/other" "$cm/a.yaml")"; [ "$v" = 1234 ] && ok "config: a yq that is not mikefarah is not used" || bad "config: foreign yq gave $v"
v="$(cm_port "$cm/mike" "$cm/a.yaml")"; [ "$v" = false ] && ok "config: a false value is kept with yq" || bad "config: false became $v"
# Plant: config-map.sh loki_config_unknown_keys removing "${scratch_json:-/dev/null}": as root that takes the device off the machine.
mkdir -p "$cm/rmlog" && printf '#!/bin/sh\nprintf "%%s\\n" "$@" >>"%s"\n' "$cm/rm.args" > "$cm/rmlog/rm" && chmod +x "$cm/rmlog/rm"
v="$(cm_port "$cm/rmlog:$cm/mike" "$cm/a.yaml")"
[ -s "$cm/rm.args" ] && ! grep -qx /dev/null "$cm/rm.args" && ok "config: reading a config file never asks to remove /dev/null" || bad "config: rm was asked for: $(tr '\n' ' ' < "$cm/rm.args" 2>/dev/null)"
printf 'LOKI_DASHBOARD_PORT="1234" \r\n' > "$cm/a.env"
v="$(cm_port "$cm/other" "$cm/a.env")"; [ "$v" = 1234 ] && ok "config: a CRLF .env value loses the CR and its quotes" || bad "config: CRLF .env gave $(printf %q "$v")"
printf 'dashboard:\n  port: a#b\n' > "$cm/b.yaml"; printf 'dashboard:\n  port: # none\n' > "$cm/c.yaml"
v="$(cm_port "$cm/other" "$cm/b.yaml") $(cm_port "$cm/other" "$cm/c.yaml")"; [ "$v" = "a#b unset" ] && ok "config: without yq, # starts a comment only after a space" || bad "config: comment handling gave $v"
cm_bad=""
printf '{"dashboard": \n' > "$cm/broken.json"; printf '[1]\n' > "$cm/list.json"; printf 'dashboard: [1\n' > "$cm/broken.yaml"
cm_files="broken.json list.json"; python3 -c "import yaml" 2>/dev/null && cm_files="$cm_files broken.yaml"  # without a YAML parser validate says INCOMPLETE
for f in $cm_files; do
    o="$(bash -c '. "$1/autonomy/lib/config-map.sh"; loki_config_validate_file "$2"' _ "$ROOT" "$cm/$f" 2>&1)"; r=$?
    case "$r $o" in "1 "*ERROR*) ;; *) cm_bad="$cm_bad $f:rc=$r" ;; esac
done
[ -z "$cm_bad" ] && ok "config validate: a malformed or non-mapping file is an ERROR" || bad "config validate passed:$cm_bad"
o="$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import loki_yaml as y; c = {"models": None}; y.apply_env(c, y.load_schema(), {"LOKI_MODEL_FAST": "m"}); print(c["models"]["cheap"])' "$ROOT/autonomy/lib" 2>&1)"
[ "$o" = m ] && ok "loki.yaml: an env override applies over a section left empty" || bad "loki.yaml empty section: $o"

echo "TEST: cost detail, diff risk, wiki file list, end-of-run summary and the plan-mode guard"
LB="$T/lib-cases"; mkdir -p "$LB/.loki/metrics/efficiency" "$LB/.loki/context" "$LB/repo/sub"
printf '{"iteration":1,"cost_usd":0.1,"input_tokens":5,"cache_read_tokens":1}' > "$LB/.loki/metrics/efficiency/iteration-1.json"
printf '{"iteration":2,"cost_usd":0.1,"tokens_measured":false}' > "$LB/.loki/metrics/efficiency/iteration-2.json"
o="$(python3 -I "$ROOT/autonomy/lib/cost-summary.py" "$LB" --json | python3 -I -c 'import json, sys; d = json.load(sys.stdin); print(d["total_input_tokens"], d["total_output_tokens"], d["cache_hit_ratio"])' 2>&1)"
[ "$o" = "None None None" ] && ok "cost detail: a token total with an unmeasured or missing count is unknown" || bad "cost detail token totals: $o"
o="$(printf 'diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1 +1 @@\n--- old\n\033[32m+++ new\033[m\n' | python3 -I "$ROOT/autonomy/lib/review_risk.py" --json)"
case "$o" in *'"2 changed lines"'*) ok "review --risk counts changed lines that start with ++ or --, colored or not" ;; *) bad "review --risk line count: $o" ;; esac
git -C "$LB/repo" init -q && git -C "$LB/repo" config user.email t@example.com && git -C "$LB/repo" config user.name t
printf 'one\n' > "$LB/repo/é.py"; printf 'one\n' > "$LB/repo/sub/a.txt"
git -C "$LB/repo" add é.py sub/a.txt && git -C "$LB/repo" commit -qm base
o="$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1] + "/autonomy/lib"); import wiki_index as w; print("\u00e9.py" in w.list_source_files(sys.argv[2]))' "$ROOT" "$LB/repo" 2>&1)"
[ "$o" = True ] && ok "wiki: a tracked file with a non-ASCII name is indexed" || bad "wiki non-ASCII file: $o"
printf '{"totals":{"total_cost_usd":1.5}}' > "$LB/.loki/context/tracking.json"
o="$(env -u LOKI_SUMMARY_COST LOKI_SUMMARY_JSON=1 LOKI_DIR="$LB/.loki" bash -c '. "$1/autonomy/lib/run-summary.sh"; loki_run_summary 0' _ "$ROOT" 2>&1)"
case "$o" in *'"cost_usd":null'*) ok "run summary: a stale context tracker file is not this run's cost" ;; *) bad "run summary cost: $o" ;; esac
o="$(cd "$LB/repo/sub" && bash -c '. "$1/autonomy/lib/chat.sh"; _chat_plan_snapshot; printf "two\n" > a.txt; printf "two\n" > ../é.py; printf "x\n" > ../né.txt; _chat_plan_guard' _ "$ROOT" 2>&1)"
[ "$(cat "$LB/repo/sub/a.txt" "$LB/repo/é.py")" = "$(printf 'one\none')" ] && [ ! -e "$LB/repo/né.txt" ] && case "$o" in *"were reverted"*) true ;; *) false ;; esac && ok "chat plan mode: from a subdirectory every change is reverted, non-ASCII names included" || bad "chat plan guard: $o"

# Stock macOS bash 3.2 stops on an empty array under set -u; a newer bash does not, so the guarded form itself is checked.
# Plant: expand "${extra[@]}" bare in _wiki_ask; this leg fails.
grep -qF -- '--question "$question" ${extra[@]+"${extra[@]}"}' "$ROOT/autonomy/loki" && ok "wiki ask with no flags expands no unset array" || bad "wiki ask expands an empty array bare"
# Plant: print the LOKI_GITHUB_* block in the github help or status again.
o="$(run bash "$ROOT/autonomy/loki" github help)"
case "$o" in *"loki github setup"*) case "$o" in *LOKI_GITHUB_*|*"start --github"*) bad "github help offers settings nothing reads: $o" ;; *) ok "github help offers no setting that nothing reads" ;; esac ;; *) bad "github help: $o" ;; esac
grep -q 'LOKI_GITHUB_[A-Z_]*:-' "$ROOT/autonomy/loki" && bad "autonomy/loki shows a LOKI_GITHUB_ value that nothing reads" || ok "github status shows no setting that nothing reads"

# A failed provider call is reported, not a silent exit. Plant: drop either `|| rc=$?` in _plan_fast.
PF="$T/plan-fast"; mkdir -p "$PF/bin" "$PF/home" "$PF/work"
cat > "$PF/bin/claude" <<'EOS'
#!/bin/sh
case "$*" in
    *PLAN-REFINE*) exit 1 ;;
    *PLAN-FAST*) [ -z "${PF_FAIL:-}" ] || exit 1; echo "1. one step" ;;
esac
exit 0
EOS
chmod +x "$PF/bin/claude"
pf() { (cd "$PF/work" && env -u LOKI_PROVIDER HOME="$PF/home" PATH="$PF/bin:$PATH" LOKI_CLAUDE_CLI="$PF/bin/claude" PF_FAIL="${1:-}" bash "$ROOT/autonomy/loki" plan "add a flag" --fast 2>&1 </dev/null); }
o="$(pf 1)"; rc=$?
[ "$rc" = 1 ] && case "$o" in *"returned no plan"*) true ;; *) false ;; esac && ok "plan --fast says the model returned no plan when the call fails" || bad "plan --fast, failed call: rc=$rc $o"
o="$(pf)"; rc=$?
[ "$rc" = 0 ] && case "$o" in *"1. one step"*"refine unavailable"*) true ;; *) false ;; esac && ok "plan --fast keeps the plan and says so when the refine call fails" || bad "plan --fast, failed refine: rc=$rc $o"

echo "TEST: chat --attach answers from the run's record"
CR="$T/chat-record"; CRUN="$CR/elsewhere/.loki/runs/e10-1"; mkdir -p "$CRUN" "$CR/here" "$CR/none" "$CR/fake/bin" "$CR/fake/autonomy"
cat > "$CR/fake/bin/loki" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CHAT_CALLS"
if [ "$1 $2" = "internal run-dirs" ] && [ -n "${CHAT_RUN_DIRS:-}" ]; then printf '%s\n' "$CHAT_RUN_DIRS"; fi
if [ "$1 $2" = "status --json" ] && [ -n "${CHAT_RECEIPT:-}" ]; then printf '{"run_id":"e10-1","receipt_path":"%s"}\n' "$CHAT_RECEIPT"; fi
if [ "$1 $2" = "status --json" ] && [ -n "${CHAT_RUN_DIR:-}" ]; then printf '{"run_id":"e10-1","run_dir":"%s","receipt_path":null}\n' "$CHAT_RUN_DIR"; fi
EOS
chmod +x "$CR/fake/bin/loki"; : > "$CRUN/receipt.json"
chat_fn() { (cd "$1" && env -u LOKI_DIR CHAT_CALLS="$CR/calls" CHAT_RECEIPT="${2:-}" bash -c '. "$1/autonomy/lib/chat.sh"; loki="$2"; "$3"' _ "$ROOT" "$CR/fake/bin/loki" "$3" 2>&1); }
o="$(chat_fn "$CR/here" "$CRUN/receipt.json" _chat_run_dir)"
[ "$o" = "$CRUN" ] && ok "chat: a run kept in another folder is found through loki status --json" || bad "chat run dir: $o"
# Plant: in _chat_local_run_dir, look under this folder's .loki only; this leg fails.
o="$(CHAT_RUN_DIRS="$CRUN" chat_fn "$CR/here" "" _chat_local_run_dir)"
[ "$o" = "$CRUN" ] && ok "chat: a run with no receipt yet is found where it works" || bad "chat local run dir: $o"
# Plant: drop the descent check from _chat_run_is_ours; another session's run then counts as this start's.
o="$(bash -c '. "$1/autonomy/lib/chat.sh"; sleep 30 & a=$!; sleep 30 & b=$!; echo "$a" > "$2/run.pid"
for s in "$a" "$$" "$b"; do _chat_run_is_ours "$2" "$s" && printf y || printf n; done; kill "$a" "$b"' _ "$ROOT" "$CRUN" 2>/dev/null)"
[ "$o" = yyn ] && ok "chat: a run elsewhere is this start's only when it descends from it" || bad "chat run ownership: $o"
# Plant: _chat_local_run_dir takes the newest run whatever the start; another session's later run then hides this start's.
CRUN2="$CR/other/.loki/runs/e10-2"; mkdir -p "$CRUN2"; echo 1 > "$CRUN2/run.pid"; echo "$$" > "$CRUN/run.pid"
o="$(cd "$CR/here" && env -u LOKI_DIR CHAT_CALLS="$CR/calls" CHAT_RUN_DIRS="$CRUN"$'\n'"$CRUN2" bash -c '. "$1/autonomy/lib/chat.sh"; loki="$2"; _chat_local_run_dir "$3"' _ "$ROOT" "$CR/fake/bin/loki" "$$" 2>&1)"
[ "$o" = "$CRUN" ] && ok "chat: another session's later run does not hide the one just started" || bad "chat run pick: $o"
rm -f "$CRUN/run.pid"; rm -rf "$CR/other"
o="$(CHAT_RUN_DIR="$CRUN" chat_fn "$CR/here" "" _chat_run_dir)"
[ "$o" = "$CRUN" ] && ok "chat: a run with no receipt yet is found through the run_dir of loki status --json" || bad "chat run dir from run_dir: $o"
seq 1 10000 > "$CRUN/plan.json"; printf 'token=ghp_%s\n' aaaaaaaaaaaaaaaaaaaaaaaa > "$CRUN/receipt.md"
o="$(chat_fn "$CR/here" "$CRUN/receipt.json" _chat_attach_context)"
case "$o" in *"=== plan.json ==="*"[cut: first 80 of 10000 lines]"*"=== receipt.md ==="*) ok "chat: a file of 10000 lines is cut, under a heading naming it" ;; *) bad "chat record cut: $o" ;; esac
case "$o" in *ghp_aaaa*) bad "chat record: a token reached the context" ;; *"token=[REDACTED"*) ok "chat: the record parts are redacted" ;; *) bad "chat record redaction: $o" ;; esac
rm -f "$CRUN/plan.json" "$CRUN/receipt.md"
o="$(chat_fn "$CR/here" "$CRUN/receipt.json" _chat_attach_context)"
case "$o" in *"=== plan.json"*|*"=== receipt.md"*) bad "chat record: a missing file kept its heading: $o" ;; *"Run state:"*) ok "chat: a missing plan.json or receipt.md leaves its heading out" ;; *) bad "chat record context: $o" ;; esac
mkdir -p "$CR/elsewhere/.loki/logs"
printf '{"type":"x","data":{"task":"DB_PASSWORD=hunter2hunter2"}}\n' > "$CRUN/events.jsonl"
printf '=== receipt.md ===\ntoken=ghp_%s\n' bbbbbbbbbbbbbbbbbbbbbbbb > "$CR/elsewhere/.loki/logs/a.log"
o="$(chat_fn "$CR/here" "$CRUN/receipt.json" _chat_attach_context)"
case "$o" in *hunter2*|*ghp_bbbb*) bad "chat tails: a secret reached the context" ;; *"=== Last events ==="*"| "*"[REDACTED"*"=== Log tail ("*"| === receipt.md ==="*"| token=[REDACTED"*) ok "chat: the events and log tails are redacted and prefixed" ;; *) bad "chat tails: $o" ;; esac
rm -rf "$CRUN/events.jsonl" "$CR/elsewhere/.loki/logs"
o="$(chat_fn "$CR/none" "" _chat_attach_banner)"
[ "$o" = "No .loki state here. Start a run with: loki start <prd|brief>" ] && ok "chat: with no run at all the attach message is unchanged" || bad "chat attach, no run: $o"
: > "$CR/calls"
# cmd_chat reads only from a terminal, so it is driven through a pty.
(cd "$CR/here" && env -u LOKI_DIR LOKI_PROVIDER=opencode CHAT_CALLS="$CR/calls" CHAT_RECEIPT="$CRUN/receipt.json" python3 -I -c '
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-c", ". \"$1/autonomy/lib/chat.sh\"; _LOKI_SCRIPT_DIR=\"$2\"; cmd_chat --attach", "_", sys.argv[1], sys.argv[2]])
os.write(fd, b"/answer use postgres\n/exit\n")
try:
    while os.read(fd, 4096):
        pass
except OSError:
    pass
os.waitpid(pid, 0)
' "$ROOT" "$CR/fake/autonomy" >/dev/null 2>&1)
grep -qx 'answer --text use postgres' "$CR/calls" && ok "chat: /answer in attached mode calls loki answer" || bad "chat attached /answer: $(cat "$CR/calls")"

# loki receipt chain and passport live in the bash CLI, found from the TypeScript source's own folder: a space in the path must not hide it.
# Plant: in loki-ts/src/commands/proof.ts proofFallthroughToBash, read `new URL(".", import.meta.url).pathname` again; it says Unknown subcommand.
# The source is a real copy (a link would resolve back to this tree); the bash CLI is a stand-in that says what it was asked.
SP="$T/sp ace"; mkdir -p "$SP/loki-ts" "$SP/autonomy"
cp -R "$ROOT/loki-ts/src" "$SP/loki-ts/src"
for f in loki-ts/data loki-ts/node_modules loki-ts/package.json loki-ts/tsconfig.json autonomy/lib packages VERSION; do ln -s "$ROOT/$f" "$SP/$f"; done
printf '#!/usr/bin/env bash\necho "STAND-IN $*"\nexit 7\n' > "$SP/autonomy/loki"
sp_o="$(cd "$T" && LOKI_CONTROL=0 timeout 60 bun --no-env-file "$SP/loki-ts/src/cli.ts" receipt chain </dev/null 2>&1)"; sp_c=$?
[ "$sp_c" = 7 ] && [[ "$sp_o" == *"STAND-IN proof chain"* ]] && ok "receipt chain reaches the bash CLI from an install path with a space" || bad "receipt chain from a path with a space: rc=$sp_c $sp_o"

# A help page offers no setting the config map says nothing reads (config-map.sh is the record of removed settings).
gh_help="$(run bin/loki github help)"
dead="$(sed -n 's/.*|\(LOKI_GITHUB_[A-Z_]*\)|.*nothing reads it.*/\1/p' "$ROOT/autonomy/lib/config-map.sh")"
named=""; for v in $dead; do [[ "$gh_help" =~ (^|[^A-Z_])$v([^A-Z_]|$) ]] && named="$named $v"; done
[ -n "$dead" ] && [[ "$gh_help" == *"loki github"* ]] && [ -z "$named" ] && ok "github help offers no setting that nothing reads" || bad "github help offers removed settings:$named"
# The worktree sandbox needs jq: without it the command says so (planted: drop need_jq from start_worktree_sandbox).
jq_out="$(PATH=/nonexistent /bin/bash -c 'log_error() { echo "$*"; }; eval "$(/usr/bin/sed -n "/^need_jq() {/,/^}/p" "$1")"; need_jq' _ "$ROOT/autonomy/sandbox.sh" 2>&1)"; jq_rc=$?
[ "$jq_rc" = 1 ] && [[ "$jq_out" == *"needs jq"* ]] && /usr/bin/sed -n '/^start_worktree_sandbox() {/,/^}/p' "$ROOT/autonomy/sandbox.sh" | /usr/bin/grep -q 'need_jq || return 1' && ok "the worktree sandbox says when jq is missing" || bad "sandbox without jq: rc=$jq_rc $jq_out"

# "help" and "-h" that are a value or literal text reach the command; arguments before --help still get a help page.
# Planted: drop the flag scan in bin/loki (stop prints help and stops nothing); renderCommandHelp without the prefix walk.
for args in "stop --all --reason help" "steer -- help" "steer -- -h"; do
    out="$(cd "$T" && LOKI_CONTROL=0 bash "$ROOT/bin/loki" $args </dev/null 2>&1)"
    [[ "$out" != *"Usage: loki ${args%% *} "*"[options]"* && "$out" != "loki ${args%% *} - "* ]] && ok "loki $args is not read as a request for help" || bad "loki $args printed help: ${out:0:120}"
done
# Planted: `help <command> <more>` rewritten to `<command> <more> --help` runs memory forget, which reads no --help.
out="$(cd "$T" && bash "$ROOT/bin/loki" help memory forget prl-1 </dev/null 2>&1)"; rc=$?
[ "$rc" = 0 ] && [[ "$out" == "loki memory forget - "* ]] && ok "loki help with an argument prints a page and runs nothing" || bad "loki help memory forget prl-1: rc=$rc ${out:0:120}"
for args in "rollback to cp-1 --help" "lessons approve prl-1 --help"; do
    out="$(cd "$T" && bash "$ROOT/bin/loki" $args </dev/null 2>&1)"; rc=$?
    [ "$rc" = 0 ] && [[ "$out" == *"${args%% *}"* ]] && ok "loki $args prints help" || bad "loki $args: rc=$rc ${out:0:120}"
done

echo "TEST: one way to each setting: config set answers with what a run reads"
# Plant: in autonomy/loki let cmd_config_set save provider or budget to settings.json again; the first two legs fail.
OS="$T/one-setting"; mkdir -p "$OS/p" "$OS/home"
os_run() { (cd "$OS/p" && env -u LOKI_PROVIDER -u LOKI_DIR HOME="$OS/home" LOKI_CONTROL=0 timeout 60 bash "$ROOT/bin/loki" "$@" </dev/null 2>&1; echo "rc=$?"); }
o="$(os_run config set provider opencode)"; g="$(os_run config get provider)"; sh_o="$(os_run config show)"
[[ "$o" == *"Provider set to: opencode"*rc=0 ]] && [ "$(cat "$OS/p/.loki/state/provider")" = opencode ] && [ ! -e "$OS/p/.loki/config/settings.json" ] \
    && [[ "$g" == *opencode*"loki provider set"* && "$sh_o" == *"opencode (saved by loki provider set"* ]] \
    && ok "config set provider is loki provider set; get and show name the saved provider and its source" || bad "config set provider: $o | $g"
os_bad=""
for kv in "budget 5:--max-cost 5" "maxTier haiku:LOKI_MAX_TIER=haiku" "model.fast haiku:LOKI_MODEL_FAST=haiku" "issue.provider jira:jira:KEY-N"; do
    # shellcheck disable=SC2086
    o="$(os_run config set ${kv%%:*})"; [[ "$o" == *"nothing was saved"*"${kv#*:}"*rc=2 ]] || os_bad="$os_bad [${kv%%:*}: $o]"
done
o="$(os_run config set --global provider claude)"; [[ "$o" == *"loki provider set claude"*rc=2 ]] || os_bad="$os_bad [global provider: $o]"
[ -z "$os_bad" ] && [ ! -e "$OS/p/.loki/config/settings.json" ] && [ ! -e "$OS/home/.config/loki-mode/settings.json" ] \
    && ok "config set of a setting no run reads saves nothing and names the line that works" || bad "unread settings:$os_bad"
(cd "$OS/p" && HOME="$OS/home" LOKI_CONTROL=0 bash "$ROOT/bin/loki" config example </dev/null >"$OS/p/loki.yaml" 2>/dev/null)
o="$(os_run config validate loki.yaml)"
cmp -s "$OS/p/loki.yaml" "$ROOT/docs/loki.yaml.example" && [[ "$o" == *rc=0 ]] && ok "config example prints a loki.yaml that config validate accepts" || bad "config example: $o"
o="$(os_run cost)"; h="$(os_run start --help)"
ch="$(bash -c '. "$1/autonomy/lib/chat.sh"; _chat_help' _ "$ROOT" 2>&1)"
[[ "$o" != *"is now 'loki report cost'"* && "$h" != *"loki plan <PRD>"* && "$h" != *"--config <path>"* && "$ch" != *"/quick"* && "$ch" != *"/start"* ]] \
    && [ "$(grep -c '^  /answer ' <<<"$ch")" = 1 ] && ok "no cost note, no dead start hint, chat help lists each command once" || bad "hints: $o | $ch"
o="$(os_run report export --sarif)"
[[ "$o" != *"needs bun"* && "$o" != *"Unknown format"* ]] && ok "report export --sarif answers like export --sarif" || bad "report export --sarif: $o"

finish
