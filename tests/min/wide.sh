#!/usr/bin/env bash
# One change in every repository (loki-ts/src/wide, routes/wide.ts, `loki wide`) over a stand-in company: 40 local git repositories connected to the knowledge
# layer of a throwaway HOME (tests/fixtures/wide/make_company.sh), a stub model with fixed answers, a stub `loki start` that is a table of run records with a
# label given per repository, and the real Hub app on a throwaway store. No account, no network, no cluster, no real model. The legs are in
# tests/min/fixtures/wide.ts, which prints PASS: and FAIL: lines; this script turns them into legs of the suite.
#
# What it holds to (section 6 of the plan; every item has a leg, none is left to "it still works"):
#   a. scope: 40 sources, 39 read, 13 in with a cited hit each, 3 unsure, 23 out with their reason, 1 unread with its cause; read + unread is the whole
#   b. order: the library is in the pilot and no user of it starts before it is good
#   c. with no model answer: the signs given are used, every repository with a hit is unsure, nothing is in until a person says so
#   d. the way: written from the pilot with what it did not show, approved by a named person, carried by every later try with its hash and the frozen text
#   e. waves: one FAILED holds the change; "again" with a note makes try 2 under the same change id; all good lets the next wave go
#   f. a kill in the middle of a wave, before or after the run began: no item starts twice and the record goes on
#   g. one set of counts for the page, the summary and `loki wide show --json`; the audit events name the person; the trace has its spans
#   h. stop ends the running tries and takes nothing back; undo lists a line per repository and applies through the run's own undo
#   i. refused: an agent or service credential on any decision (403 person_only); go with a repository unsure; the way before the pilot ended; a model's "in"
#      with no cited hit; a second driver on a live lock; nothing connected; an edit of the way after approval; a held person seeing other repositories;
#      a secret in a hit line; a line in a repository that tells the model what to do
#   j. the command line with no Hub and no model (second round): one add of the folder connects all 40; one headline in show --json and in show; before a look
#      the headline says it was not searched again, after a look the record holds where the old way is; the plan says "no figure yet" on a machine with no
#      finished run and that the first ones are drafts nobody is told of; ready, and go --others, by an agent seat are refused (exit 4); go --others with
#      nothing waiting for a merge is refused; an example with no Hub, a wrong example and a stop amount that is not a number are refused
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. scope.ts placeItems: take a model's "in" without checking its cite: R3 and M3 (note-02) fail.
#   2. waves.ts blockedBy: return [] for every item: M2 fails (a user starts before the library is good).
#   3. machine.ts step: do not save the try before deps.start: M7 fails (an item starts twice after the kill).
#   4. machine.ts step: follow only by request id, never by change id: M7 fails (the item whose run had begun starts again).
#   5. counts.ts isGood: accept NOT_PROVEN: M6 fails (the failed wave does not hold) and M8 fails.
#   6. routes/wide.ts: drop the person guard from go: R1 fails (the service credential is let through).
#   7. counts.ts seenBy: keep the items of other repositories in waves: R4 fails.
#   8. way.ts briefFor: leave the frozen text out: M5 fails.
#   9. scope.ts: do not redact a hit line: R8 fails.
#  10. record.ts locked: ignore a live holder: R5 fails.
#  11. way.ts runEnvFor: add LOKI_GOAL_ID: M5 fails (a wide change must never look like a goal).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

need git
need bun
[ -f "$ROOT/loki-ts/dist/loki.js" ] || { echo "wide: loki-ts/dist is not built (scripts/local-ci.sh builds it), skipped"; exit 0; }

# A wide change answering what owners ask on its open pull requests (fixtures/wide-answer.ts), and bringing up to date one that conflicts with its
# base (fixtures/wide-conflict.ts), over the stand-in forge.
for d in answer conflict; do
    mkdir -p "$T/wide-$d/home"
    ans="$(HOME="$T/wide-$d/home" bun "$ROOT/tests/min/fixtures/wide-$d.ts" "$ROOT" "$T/wide-$d" 2>&1)"; arc=$?
    while IFS= read -r line; do
        case "$line" in
            PASS\ *) ok "wide $d: ${line#PASS }" ;;
            FAIL\ *) bad "wide $d: ${line#FAIL }" ;;
        esac
    done <<< "$ans"
    [ "$arc" = 0 ] || bad "wide-$d ended with exit $arc: $(printf '%s' "$ans" | grep -v '^PASS ' | tail -4 | tr '\n' ' ')"
    case "$ans" in *"PASS "*) ;; *) bad "wide-$d printed no leg" ;; esac
done

# Go on after a stop, and the hold after an owner's no, on the command line, the Hub route and the page (fixtures/wide-go-on.ts).
mkdir -p "$T/go-on/home"
out="$(HOME="$T/go-on/home" bun "$ROOT/tests/min/fixtures/wide-go-on.ts" "$ROOT" 2>&1)"; rc=$?
while IFS= read -r line; do
    case "$line" in
        PASS\ *) ok "wide go on: ${line#PASS }" ;;
        FAIL\ *) bad "wide go on: ${line#FAIL }" ;;
    esac
done <<< "$out"
[ "$rc" = 0 ] || bad "wide-go-on ended with exit $rc: $(printf '%s' "$out" | grep -v '^PASS ' | tail -4 | tr '\n' ' ')"
case "$out" in *"PASS "*) ;; *) bad "wide-go-on printed no leg" ;; esac

CO="$T/company"
made="$(bash "$ROOT/tests/fixtures/wide/make_company.sh" "$CO" 2>&1)"; mrc=$?
[ "$mrc" = 0 ] && ok "company: 40 repositories written and connected" || { bad "company: make_company.sh exit $mrc: $(printf '%s' "$made" | tail -3)"; finish; exit $?; }
n="$(find "$CO/repos" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[ "$n" = 39 ] && ok "company: 39 checkouts on disk, the fortieth source has no folder" || bad "company: $n checkouts on disk, not 39"

# The HOME is set before bun starts: os.homedir() keeps the one the process began with.
out="$(HOME="$CO/home" bun "$ROOT/tests/min/fixtures/wide.ts" "$ROOT" "$CO" 2>&1)"; rc=$?
while IFS= read -r line; do
    case "$line" in
        PASS\ *) ok "${line#PASS }" ;;
        FAIL\ *) bad "${line#FAIL }" ;;
    esac
done <<< "$out"
[ "$rc" = 0 ] || bad "fixture ended with exit $rc: $(printf '%s' "$out" | grep -v '^PASS ' | tail -4 | tr '\n' ' ')"
case "$out" in *"PASS "*) ;; *) bad "fixture printed no leg" ;; esac

# The command line on the same company, with no Hub and no model (LOKI_JUDGE=off): the signs of the sentence itself are searched, so every repository with a hit is
# unsure and nothing starts. One loki per call, a throwaway HOME, no control plane.
# The legs above left a Hub store with finished runs in the company's HOME, so these legs write a second company: a machine with no Hub and no finished run.
CO="$T/company-cli"
bash "$ROOT/tests/fixtures/wide/make_company.sh" "$CO" >/dev/null 2>&1 || bad "company: the second one, for the command line legs, was not written"
wl() { HOME="$CO/home" LOKI_CONTROL=0 LOKI_JUDGE=off LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" wide "$@"; }
made="$(wl "replace every call of oldlog.write( with log.info(" --no-wait 2>&1)"; wrc=$?
wid="$(printf '%s\n' "$made" | grep -o 'wc-[0-9a-f]\{12\}' | head -1)"
[ "$wrc" = 0 ] && [ -n "$wid" ] && ok "F7: a change was made from the command line with no Hub: $wid" || bad "F7: loki wide gave exit $wrc: $(printf '%s' "$made" | tail -2 | tr '\n' ' ')"
if [ -n "$wid" ]; then
    js="$(wl show "$wid" --json 2>&1)"
    head="$(printf '%s' "$js" | bun -e 'const j=JSON.parse(await Bun.stdin.text());process.stdout.write(typeof j.headline==="string"?j.headline:"")' 2>/dev/null)"
    sources="$(printf '%s' "$js" | bun -e 'const j=JSON.parse(await Bun.stdin.text());process.stdout.write(String(j.counts.sources))' 2>/dev/null)"
    [ "$sources" = 40 ] && ok "F1: one add of the folder connected all 40 (not forty single adds)" || bad "F1: $sources sources after one add of the folder, not 40"
    [ -n "$head" ] && ok "F7: show --json carries one headline" || bad "F7: show --json has no headline"
    txt="$(wl show "$wid" 2>&1)"
    case "$txt" in *"$head"*) ok "F7: the printed show holds the same headline as --json" ;; *) bad "F7: printed headline differs from the json one: $head" ;; esac
    case "$head" in *"not searched again yet"*) ok "F7: before a look the headline says it was not searched again" ;; *) bad "F7: headline before a look: $head" ;; esac
    # With no model nothing is in scope, and a plan is printed only for what is: a person puts two in first.
    wl scope "$wid" --in oldlog --in svc-01 --why "the old call is in its code" >/dev/null 2>&1
    txt="$(wl show "$wid" 2>&1)"
    case "$txt" in *"No figure yet"*) ok "F4: no finished run on this machine: the plan says no figure yet" ;; *) bad "F4: the plan words are missing: $(printf '%s' "$txt" | grep -i 'plan' | head -2)" ;; esac
    case "$txt" in *"nobody is told until you approve the way"*) ok "F4: the plan says the first ones are drafts and nobody is told" ;; *) bad "F4: the draft sentence is missing" ;; esac
    lk="$(wl look "$wid" 2>&1)"; lrc=$?
    [ "$lrc" = 0 ] && ok "F7: look searched again and exited 0" || bad "F7: look exit $lrc: $(printf '%s' "$lk" | tail -2 | tr '\n' ' ')"
    after="$(wl show "$wid" --json 2>&1 | bun -e 'const j=JSON.parse(await Bun.stdin.text());process.stdout.write(`${j.left?j.left.places:"none"}|${j.headline}`)' 2>/dev/null)"
    case "$after" in none*|*"not searched again yet"*) bad "F7: after look the record still has no search: $after" ;; *) ok "F7: after look the record holds where the old way is: ${after%%|*} places" ;; esac
    r="$(wl ready "$wid" 2>&1)"; rrc=$?
    [ "$rrc" = 1 ] && case "$r" in *"marked ready once the way is approved"*) ok "F6: ready before the way is approved is refused and says why" ;; *) bad "F6: ready said: $r" ;; esac || bad "F6: ready exit $rrc: $r"
    r="$(LOKI_AGENT_ROLE=builder LOKI_AGENT_ID=run/s1 wl ready "$wid" 2>&1)"; rrc=$?
    [ "$rrc" = 4 ] && ok "F6: ready by an agent seat is refused (exit 4)" || bad "F6: an agent seat got exit $rrc from ready"
    r="$(LOKI_AGENT_ROLE=builder LOKI_AGENT_ID=run/s1 wl go "$wid" --others 2>&1)"; rrc=$?
    [ "$rrc" = 4 ] && ok "F5: the others can go by an agent seat is refused (exit 4)" || bad "F5: an agent seat got exit $rrc from go --others"
    r="$(wl go "$wid" --others 2>&1)"; rrc=$?
    [ "$rrc" = 2 ] && ok "F5: --others with nothing waiting for a merge is refused and nothing starts" || bad "F5: go --others on a change that waits for no merge gave exit $rrc"
    wl diff "$wid" >/dev/null 2>&1; rrc=$?
    [ "$rrc" = 2 ] && ok "F4: diff without a repository says which one to name" || bad "F4: diff with no --repo gave exit $rrc"
fi
wl "replace oldlog.write(" --example commit:oldlog@abc1234 --no-wait >/dev/null 2>&1; erc=$?
[ "$erc" != 0 ] && ok "F4: an example on a machine with no Hub is refused, nothing made" || bad "F4: an example with no Hub was accepted"
r="$(wl "replace oldlog.write(" --example nonsense --no-wait 2>&1)"; erc=$?
[ "$erc" = 2 ] && ok "F4: an example in a wrong form is refused with its forms" || bad "F4: a wrong example gave exit $erc: $r"
r="$(wl "replace oldlog.write(" --stop-at nothing --no-wait 2>&1)"; erc=$?
[ "$erc" = 2 ] && ok "F4: a stop amount that is not a number is refused" || bad "F4: --stop-at nothing gave exit $erc"

# The company holds no checkout of the person's own and nothing outside the throwaway folder.
[ ! -e "$HOME/.loki/wide" ] && ok "isolation: nothing was written under the suite's own HOME" || bad "isolation: wide records appeared under $HOME"
finish
