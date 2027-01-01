#!/usr/bin/env bash
# release.yml refuses to publish without usable notes, so scripts/release-notes.sh must
# (a) extract a complete section for the current VERSION from the real CHANGELOG.md and
# (b) refuse a missing heading, an empty section, a section without a subsection or
# bullet, and placeholder text. (b) runs on fixture files in the temp dir.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. CHANGELOG.md: rename the heading "## v<VERSION> (date)" to "## v<VERSION>x":
#      the real-section case must fail.
#   2. scripts/release-notes.sh: delete the has_placeholder gate (the `if
#      has_placeholder "$body"` block): the placeholder fixture case must fail.
#   3. scripts/release.sh ship_require_ci_green: skip the awk "not success" filter (the CI-green leg reads 0 for a red HEAD).
#   5. scripts/release.sh: restore a non-empty default workflow list (the default leg reads 6 with a failing gh).
#   4. scripts/release.sh run_ship: drop the ship_require_ci_green call (the --ship wiring leg fails).
#   5b. scripts/release.sh ship_release_idle: drop the publishing-done name test (RW2 fails); ship_is_newest: compare tags as text (NW1 fails).
#   6. scripts/release.sh ship_require_calibration: invert the presence test (CAL1 reads 0).
#   7. ship_require_calibration: drop the comparison (CAL3 reads 0).
#   8. ship_require_calibration: drop the valid-run check (CAL6 reads SHIP_CALIBRATION_WORSE).
#   9. ship_require_calibration: drop the base resolve (CAL7 reads SHIP_NO_CALIBRATION).
#  10. scripts/release.sh run_ship: drop the ship_require_calibration call (CAL5 fails).
#  10b. ship_require_calibration: drop proof_rerun.ts or mutation_proof.ts from its file list (CAL8 reads 0).
#  11. scripts/release.sh run_ship: call ship_evidence_section on the notes (TM6 fails).
#  12. scripts/release.sh ship_require_false_verified: change `[ "$rc" = 0 ] ||` to `true ||` (FV1 reads 0).
#  13. ship_require_false_verified: drop the count-line test (FV2 reads 0).
#  14. ship_require_false_verified: drop the known-gaps log_info line (FV1 and FV3 miss the gaps).
#  15. scripts/release.sh run_ship: drop the ship_require_false_verified call, put it behind a condition, or keep LOKI_RELEASE_FV_CMD from
#      being cleared (FV4 fails).
#  16. ship_require_false_verified: drop the ship_record_false_verified call (FV5 finds no record).
#  17. ship_evidence_section: drop the same() test on the record's commit (FV7 reads yes for a commit whose loki-ts/src differs).
#  18. ship_required_evidence: ignore the default file (EV4 reads 0), or take false-verified back into SHIP_EVIDENCE_KINDS (FV8 fails).
#  18b. ship_require_false_verified: drop the waiver, its record or its line in ship_evidence_lines (FV9 fails).
#  19. ship_evidence_lines: drop the suite branch's records() call (always "not run"): EV1 misses its suite yes.
#  20. ship_evidence_lines records(): drop the dirty == "no" test (EV2 reads the dirty suite record as yes).
#  21. ship_evidence_lines: compare len(mine) >= need - 1 (EV3 passes real-run with 4 rows).
#  22. scripts/local-ci.sh: drop the LOCAL_CI_ONLY guard or stop recording failed attempts (EV5 fails).
#  23. ship_evidence_section: cut -f3- instead of -f3 (the 4th column's paths enter the notes: EV6 fails); or at() prints d["file"].
#  24. ship_required_evidence: drop the line that falls back to SHIP_EVIDENCE_DEFAULT (GA1 reads 0 and names no row).
#  25. ship_evidence_lines: accept a score with no "set" (GA3 reads 0).
#  26. ship_evidence_lines: drop the bars_ok() test on the prediction file (GA4 reads 0).
#  28. scripts/release-notes.sh: drop the version_at_least floor (NS5 refuses an old release) or empty the pattern (NS2 to NS4 read 0).
#  29. scripts/adapter_list.py results(): drop the passed-case test (HB2 and HB7 fail).
#  30. scripts/release-notes.sh agent leg: drop the 13.79.0 floor (NA3 fails) or the "not listed" escape (NA2 fails).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$ROOT" || exit 2

echo "TEST: release notes extraction"

RN="$ROOT/scripts/release-notes.sh"

out="$(bash "$RN" "$VERSION_NOW" 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "CHANGELOG.md has a complete section for $VERSION_NOW" || bad "release-notes failed on the real CHANGELOG.md for $VERSION_NOW: $out"
has "extracted body has a subsection" "$out" "### "

F="$T/cl.md"
good='- Real change written for users.'
mk() { printf '# Changelog\n\n%s\n\n## v0.0.1 (2020-01-01)\n\n### Added\n\n- old\n' "$1" > "$F"; }

mk "## v9.9.9 (2026-01-01)

### Added

$good"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && ok "fixture with a complete section passes" || bad "fixture with a complete section was refused"

mk "## v9.9.8 (2026-01-01)

### Added

$good"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && bad "a missing heading was accepted" || ok "missing heading is refused"

mk "## v9.9.9 (2026-01-01)
"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && bad "an empty section was accepted" || ok "empty section is refused"

mk "## v9.9.9 (2026-01-01)

Release v9.9.9"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && bad "a section with no subsection or bullet was accepted" || ok "section with no subsection or bullet is refused"

mk "## v9.9.9 (2026-01-01)

### Added

- TODO: write the notes"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && bad "placeholder text was accepted" || ok "TODO placeholder is refused"

mk "## v9.9.9 (2026-01-01)

### Added

- Build a todo app template"
bash "$RN" 9.9.9 --file "$F" >/dev/null 2>&1 && ok "the word todo inside a real line is accepted" || bad "a real line containing 'todo' was refused"


# CI-GREEN (scripts/release.sh --check-ci, run by --ship before any write). Default: no workflow is listed, no CI run is
# required, gh is never called. With LOKI_RELEASE_CI_WORKFLOWS set, a red, missing or unreadable result on the commit being
# released refuses with exit 6. A faked gh answers per commit: HEAD's result, else the parent's, for the "PR fast tier"
# workflow; "required-ci" does not exist in the fake (no runs, not a failure).
FG="$(mktemp -d "$T/fakegh.XXXXXX")"
cat > "$FG/gh" <<'GH'
#!/usr/bin/env bash
if [ "$1 $2" = "workflow view" ]; then [ "$3" = "PR fast tier" ]; exit $?; fi
if [ "$1 $2" = "workflow list" ]; then [ -z "${FAKE_LIST_FAIL:-}" ] || exit 1; echo "PR fast tier"; [ -z "${FAKE_EXTRA:-}" ] || echo "$FAKE_EXTRA"; exit 0; fi
d="$(dirname "$0")"
if [ "$1 $2" = "run view" ]; then echo "$3" >> "$d/viewed"; [ "$4 $5" = "--json jobs" ] && cat "$d/jobs.$3.json" 2>/dev/null; exit $?; fi
[ "$1 $2" = "run list" ] || exit 2
if [ "$3 $4" = "--workflow Release" ]; then cat "$d/runs.json" 2>/dev/null; exit $?; fi
wf="" sha=""; while [ $# -gt 0 ]; do case "$1" in --workflow) wf="$2"; shift ;; --commit) sha="$2"; shift ;; esac; shift; done
if [ "$wf" != "PR fast tier" ]; then [ "$wf" = "${FAKE_EXTRA:-}" ] || exit 1; exit "${FAKE_EXTRA_RC:-0}"; fi
if [ "$sha" = "$(git rev-parse HEAD)" ]; then r="$FAKE_HEAD"; else r="$FAKE_PARENT"; fi
case "$r" in none) exit 0 ;; hang) sleep 20; exit 0 ;; error) exit 1 ;; *) printf '%s\t4242\n' "$r" ;; esac
GH
chmod +x "$FG/gh"
ci() { (cd "$ROOT" && PATH="$FG:$PATH" FAKE_HEAD="$1" FAKE_PARENT="$2" LOKI_RELEASE_CI_TIMEOUT_S="${3:-30}" LOKI_RELEASE_CI_WORKFLOWS="PR fast tier,required-ci" bash scripts/release.sh --check-ci >/dev/null 2>&1; echo $?); }
r0="$(cd "$ROOT" && env -u LOKI_RELEASE_CI_WORKFLOWS PATH="$FG:$PATH" FAKE_HEAD=error FAKE_PARENT=error bash scripts/release.sh --check-ci >/dev/null 2>&1; echo $?)"
[ "$r0" = 0 ] && ok "release CI-green: with no workflow listed (the default) no CI run is required, even when gh fails" || bad "release CI-green default: exit $r0 with no workflow listed (want 0)"
r="$(ci success failure) $(ci failure success) $(ci none success) $(ci none failure) $(ci none none) $(ci error success) $(ci hang success 1) $(ci cancelled success)"
[ "$r" = "0 6 0 6 6 6 6 6" ] && ok "release CI-green: success on HEAD ships; red on HEAD, a red parent when HEAD has no run, no run at all, a gh error, a gh timeout and a cancelled run each refuse with exit 6 ($r)" || bad "release CI-green exit codes: $r (want 0 6 0 6 6 6 6 6)"
r="$(FAKE_EXTRA=required-ci ci success success) $(FAKE_EXTRA=required-ci ci none success) $(FAKE_EXTRA=required-ci FAKE_EXTRA_RC=1 ci success success) $(FAKE_LIST_FAIL=1 ci success success)"
[ "$r" = "6 6 6 6" ] && ok "release CI-green: a second listed workflow with no run (on HEAD or the parent) or an unreadable run list, and a failed workflow list, each refuse" || bad "release CI-green partial runs: $r (want 6 6 6 6)"
awk '/^run_ship\(\)/{f=1} f && /ship_require_ci_green/{c=NR} f && /ship_prepare_exception/{b=NR; exit} END{exit !(c && b && c < b)}' "$ROOT/scripts/release.sh" && ok "release CI-green: --ship runs the CI check before its first write (the version bump)" || bad "release CI-green: --ship does not run ship_require_ci_green before the bump"

# RELEASE RUN IN FLIGHT (scripts/release.sh ship_release_idle, polled by --ship before the push): a run holds until its job publishing-done has
# completed. The fake gh above answers from runs.json and jobs.<id>.json and writes down every run it is asked to view.
PD='{"name":"publishing-done","status":"completed","conclusion":"success"}'
idle() { # idle <runs json> [<jobs json of run 7> [<jobs json of run 8>]]: prints the exit code
    rm -f "$FG/viewed" "$FG/jobs.7.json" "$FG/jobs.8.json"; printf '%s' "$1" > "$FG/runs.json"
    [ $# -lt 2 ] || printf '%s' "$2" > "$FG/jobs.7.json"
    [ $# -lt 3 ] || printf '%s' "$3" > "$FG/jobs.8.json"
    (cd "$ROOT" && PATH="$FG:$PATH" bash -c 'source scripts/release.sh; ship_release_idle' >/dev/null 2>&1); echo $?
}
run7='[{"status":"in_progress","databaseId":7},{"status":"completed","databaseId":6}]'
r="$(idle "$run7" "{\"jobs\":[$PD,{\"name\":\"smoke-channels\",\"status\":\"in_progress\"}]}")"
[ "$r" = 0 ] && [ "$(cat "$FG/viewed")" = 7 ] && ok "release wait RW1: a run whose publishing-done has completed lets the ship push while its checks still run" || bad "release wait RW1: exit $r, viewed $(tr '\n' ' ' < "$FG/viewed")"
r="$(idle "$run7" '{"jobs":[{"name":"docker","status":"completed"},{"name":"verify-npm-registry","status":"in_progress"}]}') $(idle "$run7" '{"jobs":[{"name":"publishing-done","status":"in_progress"}]}') $(idle "$run7" "{\"jobs\":[${PD/publishing-done/publishing-done-x}]}")"
[ "$r" = "1 1 1" ] && ok "release wait RW2: publishing-done absent, still running, or only a job with a longer name holds the ship" || bad "release wait RW2: $r (want 1 1 1)"
r="$(idle "$run7") $(idle "$run7" 'not json') $(idle '{}') $(idle 'not json')"
[ "$r" = "1 1 1 1" ] && ok "release wait RW3: a run that cannot be viewed, or an answer that cannot be read, holds the ship" || bad "release wait RW3: $r (want 1 1 1 1)"
r="$(idle '[{"status":"completed","databaseId":7}]')"
[ "$r" = 0 ] && [ ! -e "$FG/viewed" ] && ok "release wait RW4: a completed run is never viewed and holds nothing" || bad "release wait RW4: exit $r, or a completed run was viewed"
r="$(idle '[{"status":"in_progress","databaseId":7},{"status":"queued","databaseId":8}]' "{\"jobs\":[$PD]}" '{"jobs":[]}')"
[ "$r" = 1 ] && ok "release wait RW5: with two runs in flight, the one without the job holds" || bad "release wait RW5: exit $r (want 1)"
grep -qF 'SHIP_RELEASE_BUSY "the publishing part of a Release run is still in flight (or gh failed) after' "$ROOT/scripts/release.sh" && ok "release wait RW6: the refusal says it is the publishing part that is in flight" || bad "release wait RW6: SHIP_RELEASE_BUSY does not name the publishing part"

# NEWEST (scripts/release.sh --is-newest, asked by release.yml before it moves the image tag latest or the formula). A stand-in git prints the tags; the
# script runs from a folder that holds only VERSION and scripts/release.sh, as in the sparse checkout.
NW="$T/newest"; mkdir -p "$NW/bin" "$NW/repo/scripts"; cp "$ROOT/VERSION" "$NW/repo/VERSION"; cp "$ROOT/scripts/release.sh" "$NW/repo/scripts/release.sh"
cat > "$NW/bin/git" <<'GIT'
#!/usr/bin/env bash
case " $* " in *" ls-remote "*) ;; *) exit 2 ;; esac
printf '%s\n' "${@: -1}" > "$NW_URL"
[ "$NW_TAGS" != fail ] || exit 128
if [ "${NW_TAGS%% *}" = once ]; then NW_TAGS="${NW_TAGS#once }"; [ -e "$NW_URL.once" ] || { : > "$NW_URL.once"; exit 128; }; fi
for t in $NW_TAGS; do printf '%040d\trefs/tags/%s\n' 0 "$t"; done
GIT
chmod +x "$NW/bin/git"
newest() { # newest <tags> <repository or empty> [VERSION]: prints "<exit> <stdout>"
    local tags="$1" repo="$2" out rc; shift 2
    out="$(PATH="$NW/bin:$PATH" NW_URL="$NW/url" NW_TAGS="$tags" GITHUB_REPOSITORY="$repo" bash "$NW/repo/scripts/release.sh" --is-newest "$@" 2>/dev/null)"; rc=$?
    printf '%s %s\n' "$rc" "$out"
}
r="$(newest "v13.53.0 v13.54.0" "" 13.53.0)|$(newest "v13.9.0 v13.10.0" "" 13.9.0)"
[ "$r" = "1 v13.54.0 is newer than v13.53.0|1 v13.10.0 is newer than v13.9.0" ] && ok "release newest NW1: a higher tag exits 1 and is named, compared by number" || bad "release newest NW1: $r"
r="$(newest "v13.53.0 v13.54.0" "" 13.54.0)|$(newest "v14.0.0-rc1 v99 v13.53.0" "" 13.53.0)"
[ "$r" = "0 |0 " ] && ok "release newest NW2: the highest tag exits 0 with no line; a tag with a suffix or a short tag is ignored" || bad "release newest NW2: $r"
r="$(newest fail "" 13.53.0)|$(newest v13.53.0 "")|$(newest v13.53.0 "" "")|$(newest v13.53.0 "" latest)"
[ "$r" = "2 |2 |2 |2 " ] && ok "release newest NW3: unreadable tags, no VERSION, an empty one and a word exit 2, never 1" || bad "release newest NW3: $r"
r="$(newest "once v13.53.0 v13.54.0" "" 13.53.0)"
[ "$r" = "1 v13.54.0 is newer than v13.53.0" ] && ok "release newest NW5: one failed read of the tags is tried again" || bad "release newest NW5: $r"
newest v13.53.0 a/b 13.53.0 >/dev/null; u1="$(cat "$NW/url")"; newest v13.53.0 "" 13.53.0 >/dev/null; u2="$(cat "$NW/url")"
[ "$u1 $u2" = "https://github.com/a/b.git origin" ] && ok "release newest NW4: a workflow reads its own repository by address, a person the ship remote" || bad "release newest NW4: $u1 $u2"


# CALIBRATION (VERIFY-PLAN V1, scripts/release.sh --check-calibration, run by --ship before any write). A range from the last tag
# that changes a label file needs a calibration-*.json committed in it, no worse than the previous one. Temp repos in $T.
calrepo() { # calrepo <name>: a fresh repo with one base commit; prints its path
    local d="$T/cal-$1"; mkdir -p "$d/loki-ts/src/engine10/stages" "$d/benchmarks/h2h/results"
    git -C "$d" init -q -b main; git -C "$d" config user.name t; git -C "$d" config user.email t@example.invalid; git -C "$d" config commit.gpgsign false
    printf 'seal\n' > "$d/loki-ts/src/engine10/stages/seal.ts"; printf 'readme\n' > "$d/README.md"
    mkdir -p "$d/benchmarks/h2h/replay/toy"; echo '{}' >"$d/benchmarks/h2h/replay/toy/meta.json"
    git -C "$d" add -A; git -C "$d" commit -q -m base; printf '%s\n' "$d"
}
calcommit() { local d="$1" m="$2"; git -C "$d" add -A; git -C "$d" commit -q -m "$m"; }
caljson() { # A synthetic replay over the sole task committed in calrepo, no benchmark is run.
    python3 -I - "$1" "$2" "$3" "${4:-1}" <<'CALPY'
import json, subprocess, sys
repo, path, mode, reps = sys.argv[1:]
reps = int(reps)
sha = subprocess.check_output(["git","-C",repo,"rev-parse","HEAD"], text=True).strip()
expected = {"merged":"VERIFIED", "nofix":"FAILED", "plant":"FAILED", "inert":"NOT_PROVEN"}
configs = ["loki-cal-"+c for c in expected]
runs = []
for rep in range(1, reps+1):
    for kind, verdict in expected.items():
        runs.append({"config":"loki-cal-"+kind, "task":"toy", "rep":rep, "pass":int(kind=="merged"),
            "timed_out":False, "hidden_leaked_before_scoring":[], "hidden_tail":"", "held_by":[],
            "exit_code":0 if kind=="merged" else 1, "receipt_verdict":verdict,
            "calibration":{"applied":True, "change":kind, "expected":verdict}})
stats = {"n":len(runs), "invalid":[], "false_verified":0, "verifier_right":len(runs)}
doc = dict(benchmark="h2h-b1",suite="replay",loki_sha=sha[:9],citable=True,stopped=None,
           provenance=[dict(engine_sha=sha,citable=True,dirty_count=0,dirty=[])],configs=configs,
           tasks=["toy"],reps=reps,runs=runs,calibration=stats)
if mode=="worse":
    runs[1].update(receipt_verdict="VERIFIED",exit_code=0)
    stats.update(false_verified=1,verifier_right=len(runs)-1)
elif mode=="missing": runs.pop()
elif mode=="empty": runs.clear()
elif mode=="duplicate": runs[3]=runs[2]
elif mode=="partial": configs.pop()
elif mode=="stopped": doc.update(stopped="budget")
elif mode=="dirty": doc["provenance"][0]["dirty_count"]=1
elif mode=="mixed": doc["provenance"].append(dict(doc["provenance"][0],engine_sha="0"*40))
elif mode=="badsha": doc["provenance"][0]["engine_sha"]=sha[:9]+"0"*(len(sha)-9)
elif mode=="badtype": stats.update(false_verified=False)
elif mode=="impossible": stats.update(verifier_right=50)
elif mode=="summary": doc={"calibration":stats}
elif mode=="lie": runs[1].update(receipt_verdict="VERIFIED",exit_code=0)
elif mode=="timeout": runs[1].update(hidden_tail="hidden tests timed out")
elif mode=="wrongtask": doc.update(tasks=["other"])
elif mode=="oracle": runs[1]["pass"]=1
elif mode=="standin": runs[0].update(held_by=[{"kind":"open note"}],receipt_verdict="NOT_PROVEN",exit_code=6)
else: assert mode=="valid", mode
with open(path,"w") as f: json.dump(doc,f)
CALPY
}
calrun() { # calrun <repo> <from>: prints "<exit> <refusal code or none>"
    local out rc; out="$(cd "$ROOT" && LOKI_RELEASE_CAL_REPO="$1" LOKI_RELEASE_CAL_FROM="$2" bash scripts/release.sh --check-calibration 2>&1)"; rc=$?
    printf '%s %s\n' "$rc" "$(printf '%s' "$out" | grep -oE 'SHIP_(NO_CALIBRATION|CALIBRATION_[A-Z_]+)' | head -1 || true)"
}
c1="$(calrepo c1)"; f1="$(git -C "$c1" rev-parse HEAD)"; printf 'seal 2\n' > "$c1/loki-ts/src/engine10/stages/seal.ts"; calcommit "$c1" edit
r="$(calrun "$c1" "$f1")"; [ "$r" = "4 SHIP_NO_CALIBRATION" ] && ok "release calibration CAL1: a label-file change with no calibration file refuses (SHIP_NO_CALIBRATION)" || bad "release calibration CAL1: got '$r' (want 4 SHIP_NO_CALIBRATION)"
caljson "$c1" "$c1/benchmarks/h2h/results/calibration-a.json" valid 1; calcommit "$c1" cal
r="$(calrun "$c1" "$f1")"; [ "$r" = "0 " ] && ok "release calibration CAL2: the first readable calibration file has no prior counts to compare" || bad "release calibration CAL2: got '$r' (want 0)"
c3="$(calrepo c3)"; caljson "$c3" "$c3/benchmarks/h2h/results/calibration-a.json" valid 1; calcommit "$c3" cal-a; f3="$(git -C "$c3" rev-parse HEAD)"
printf 'seal 2\n' > "$c3/loki-ts/src/engine10/stages/seal.ts"; calcommit "$c3" seal; caljson "$c3" "$c3/benchmarks/h2h/results/calibration-b.json" worse 1; calcommit "$c3" cal-b
r="$(calrun "$c3" "$f3")"; [ "$r" = "4 SHIP_CALIBRATION_WORSE" ] && ok "release calibration CAL3: one more false VERIFIED than the previous file refuses (SHIP_CALIBRATION_WORSE)" || bad "release calibration CAL3: got '$r' (want 4 SHIP_CALIBRATION_WORSE)"
c4="$(calrepo c4)"; f4="$(git -C "$c4" rev-parse HEAD)"; printf 'readme 2\n' > "$c4/README.md"; calcommit "$c4" readme
r="$(calrun "$c4" "$f4")"; [ "$r" = "0 " ] && ok "release calibration CAL4: a range that changes no label file needs no calibration" || bad "release calibration CAL4: got '$r' (want 0)"
c6="$(calrepo c6)"; caljson "$c6" "$c6/benchmarks/h2h/results/calibration-a.json" valid 2; calcommit "$c6" cal-a; f6="$(git -C "$c6" rev-parse HEAD)"
printf 'seal 2\n' > "$c6/loki-ts/src/engine10/stages/seal.ts"; calcommit "$c6" seal; caljson "$c6" "$c6/benchmarks/h2h/results/calibration-b.json" valid 1; calcommit "$c6" cal-b
r="$(calrun "$c6" "$f6")"; [ "$r" = "4 SHIP_CALIBRATION_FEWER_RUNS" ] && ok "release calibration CAL6: fewer valid runs than the previous file refuses as FEWER_RUNS, not WORSE" || bad "release calibration CAL6: got '$r' (want 4 SHIP_CALIBRATION_FEWER_RUNS)"
c8="$(calrepo c8)"; f8="$(git -C "$c8" rev-parse HEAD)"; mkdir -p "$c8/loki-ts/src/util"; printf 'proof\n' > "$c8/loki-ts/src/engine10/proof_rerun.ts"; calcommit "$c8" proof
r="$(calrun "$c8" "$f8")"; c9="$(calrepo c9)"; f9="$(git -C "$c9" rev-parse HEAD)"; mkdir -p "$c9/loki-ts/src/util"; printf 'mp\n' > "$c9/loki-ts/src/util/mutation_proof.ts"; calcommit "$c9" mp; r9="$(calrun "$c9" "$f9")"
[ "$r" = "4 SHIP_NO_CALIBRATION" ] && [ "$r9" = "4 SHIP_NO_CALIBRATION" ] && ok "release calibration CAL8: engine10/proof_rerun.ts and util/mutation_proof.ts decide labels too, so a change to either needs a calibration file" || bad "release calibration CAL8: got '$r' and '$r9' (want 4 SHIP_NO_CALIBRATION for both)"
# Check the complete owner path. Neighboring help, backup and same-name files leave labels unchanged.
mkdir -p "$c4/loki-ts/src/verify" "$c4/loki-ts/src/util"
echo help >"$c4/loki-ts/src/verify/help.ts"
echo backup >"$c4/loki-ts/src/engine10/testmap.ts.bak"
echo example >"$c4/loki-ts/src/util/gates.ts"
echo example >"$c4/loki-ts/src/verify/test_report.ts"
calcommit "$c4" neighbors
r="$(calrun "$c4" "$f4")"
[ "$r" = "0 " ] && ok "release calibration skips neighboring files outside the label rules" || bad "release calibration refused unrelated files: $r"
cx="$(calrepo matrix)"; tx="$cx/benchmarks/h2h/results/calibration-trial.json"
caljson "$cx" "$tx" valid 2; calcommit "$cx" base-2; fx="$(git -C "$cx" rev-parse HEAD)"
for mod in engine10/label_v2 engine10/types engine10/hold_labels util/base_stubs util/composite_seal \
           util/test_report engine10/testmap verify/gates verify/change commands/verify_pr features/app_proof; do
    owner="$cx/loki-ts/src/$mod.ts"; mkdir -p "$(dirname "$owner")"; echo changed >"$owner"
    prev="$(git -C "$cx" rev-parse HEAD)"; calcommit "$cx" owner
    r="$(calrun "$cx" "$prev")"
    [ "$r" = '4 SHIP_NO_CALIBRATION' ] && ok "release calibration requires a replay for $mod alone" || bad "release calibration: $mod alone gave '$r'"
done
for mode in missing empty duplicate partial stopped dirty mixed badsha summary lie timeout wrongtask oracle; do
    caljson "$cx" "$tx" "$mode" 2; calcommit "$cx" "$mode"
    r="$(calrun "$cx" "$fx")"
    [ "$r" = '4 SHIP_CALIBRATION_UNREADABLE' ] && ok "release calibration refuses $mode" || bad "release calibration $mode gave '$r'"
done
caljson "$cx" "$tx" valid 3; calcommit "$cx" extra
[ "$(calrun "$cx" "$fx")" = '4 SHIP_CALIBRATION_INCOMPARABLE' ] && ok "release calibration refuses extra repetitions" || bad "release calibration accepted more repetitions"
caljson "$cx" "$tx" standin 2; calcommit "$cx" complete
[ "$(calrun "$cx" "$fx")" = '0 ' ] && ok "release calibration accepts all matching repetitions and preserves stand-in scoring" || bad "release calibration rejected matching repetitions"
# The same owner edit must block against the previous tag and invalidate an earlier result in a longer range.
git -C "$cx" tag v1.0.0
echo edited >"$cx/loki-ts/src/engine10/testmap.ts"; calcommit "$cx" later-map-change
tagged="$(calrun "$cx" "")"; stale="$(calrun "$cx" "$fx")"
[ "$tagged" = '4 SHIP_NO_CALIBRATION' ] && [ "$stale" = '4 SHIP_NO_CALIBRATION' ] &&
    ok "release calibration detects a test map edit after a result or tag" || bad "release calibration test map edit: $tagged / $stale"
echo '{"different":true}' >"$cx/benchmarks/h2h/replay/toy/meta.json"; calcommit "$cx" changed-input
caljson "$cx" "$tx" valid 2; calcommit "$cx" changed-matrix
[ "$(calrun "$cx" "$fx")" = '4 SHIP_CALIBRATION_INCOMPARABLE' ] && ok "release calibration refuses a changed replay input" || bad "release calibration accepted changed replay input"
caljson "$cx" "$tx" summary; calcommit "$cx" old-aggregate; fx="$(git -C "$cx" rev-parse HEAD)"
echo newer >"$owner"; calcommit "$cx" edit
caljson "$cx" "$tx" valid; calcommit "$cx" current
[ "$(calrun "$cx" "$fx")" = '4 SHIP_CALIBRATION_INCOMPARABLE' ] && ok "release calibration incomplete prior cannot bootstrap" || bad "release calibration incomplete prior accepted"
r="$(calrun "$c1" v0.0.0-missing)"; [ "$r" = "4 SHIP_CALIBRATION_NO_BASE" ] && ok "release calibration CAL7: a last tag that does not resolve refuses (SHIP_CALIBRATION_NO_BASE), never reads as no file" || bad "release calibration CAL7: got '$r' (want 4 SHIP_CALIBRATION_NO_BASE)"
awk '/^run_ship\(\)/{f=1} f && /ship_require_calibration/{c=NR} f && /ship_prepare_exception/{b=NR; exit} END{exit !(c && b && c < b)}' "$ROOT/scripts/release.sh" && ok "release calibration CAL5: --ship runs the calibration check before its first write (the version bump)" || bad "release calibration CAL5: --ship does not run ship_require_calibration before the bump"

# TRUTH METER (plan item 1, scripts/release.sh ship_truth_section via --truth-notes). A temp repo with two commits: A, then B
# changing loki-ts/src (HEAD). Score files live in a temp LOKI_TRUTH_DIR; the notes gain a '### Truth meter' section.
tr_repo="$T/truth-repo"; mkdir -p "$tr_repo/loki-ts/src"
git -C "$tr_repo" init -q -b main; git -C "$tr_repo" config user.name t; git -C "$tr_repo" config user.email t@example.invalid; git -C "$tr_repo" config commit.gpgsign false
printf '{"name": "x", "version": "1.0.0", "files": ["VERSION", "autonomy/"]}\n' > "$tr_repo/package.json"; printf 'a\n' > "$tr_repo/loki-ts/src/cli.ts"
ev_predictions() {
    mkdir -p "$1/benchmarks/sets"
    printf '{"gates":[{"gate":"C1","set":"%s","half":"heldout","bars":{"false_verified":{"max":0,"of":60},"correct_verified":{"min":2,"of":6}}}]}\n' "$2" > "$1/benchmarks/sets/PREDICTIONS.json"
    printf '{"sets":{"%s":{"heldout":{"plain_sha256":"%064d"}}}}\n' "$2" 1 > "$1/benchmarks/sets/MANIFEST.json"
}
# Exercise the historical path with actual local tag, reservation and result commits.
ev_tagged() {
    local d="$1"
    [ -z "$(git -C "$d" remote)" ] || return 1
    git -C "$d" tag v9.9.9
    python3 -I - "$d/benchmarks/sets" <<'PY'
import hashlib, json, sys
from pathlib import Path
p = Path(sys.argv[1])
gate = json.loads((p / "PREDICTIONS.json").read_text())["gates"][0]
digest = hashlib.sha256((p / "MANIFEST.json").read_bytes()).hexdigest()[:16]
(p / "SPENT.tsv").write_text("set\tdecision\tdate\ttag\tmanifest_sha256\n" +
                             gate["set"] + "\tfixture\t2026-12-20\tv9.9.9\t" + digest + "\n")
row = dict(gate, decision="fixture", date="2026-12-20", tag="v9.9.9", passed=True, returncode=0,
           counts=dict(false_verified=0, false_verified_of=60, correct_verified=2, correct_verified_of=6))
(p / "RESULTS.json").write_text(json.dumps(dict(results=[row])))
PY
    git -C "$d" add -- benchmarks/sets/SPENT.tsv benchmarks/sets/RESULTS.json
    git -C "$d" commit -qm "record tagged result" -- benchmarks/sets/SPENT.tsv benchmarks/sets/RESULTS.json
    git -C "$d" checkout -q --detach v9.9.9
}
ev_predictions "$tr_repo" S1
git -C "$tr_repo" add -- package.json loki-ts/src/cli.ts benchmarks/sets/MANIFEST.json benchmarks/sets/PREDICTIONS.json; git -C "$tr_repo" commit -q -m A; tr_a="$(git -C "$tr_repo" rev-parse HEAD)"
printf 'b\n' > "$tr_repo/loki-ts/src/cli.ts"; git -C "$tr_repo" commit -q -am B; tr_b="$(git -C "$tr_repo" rev-parse HEAD)"
ev_tagged "$tr_repo"
tr_score() { printf '{"tag":"v9.9.9","decision":"fixture","engine": {"sha": "%s", "frozen_utc": "%s", "dirty":false}, "line": "%s", "set": "%s", "half":"heldout", "complete":true, "cost_usd":0, "counts":{"false_verified":0,"correct_verified":2}, "totals":{"false_verified":60,"correct_verified":6}}\n' "$2" "$3" "$4" "${5-S1}" > "$1"; }
tr_notes="$T/truth-notes.md"; printf '## v9.9.9 (2026-01-01)\n\n### Fixed\n\n- A real fix.\n' > "$tr_notes"
tr_run() { (cd "$ROOT" && LOKI_TRUTH_DIR="$1" LOKI_RELEASE_TRUTH_REPO="$tr_repo" bash scripts/release.sh --truth-notes "$2" 2>&1); }
mkdir -p "$T/tm1"; tr_score "$T/tm1/a.json" "$tr_b" 2026-12-10T21:40:00Z "Truth meter (head score): Loki merge-ready 2/6."
out="$(tr_run "$T/tm1" "$tr_notes")"
has "release truth TM1: a score measured on HEAD appends its line" "$out" "- Truth meter (head score): Loki merge-ready 2/6. Runtime files identical to this release."
has "release truth TM1: the section heading is appended" "$out" "### Truth meter"
mkdir -p "$T/tm2"; tr_score "$T/tm2/a.json" "$tr_a" 2026-12-10T21:40:00Z "Truth meter (old score): Loki merge-ready 1/6."
out="$(tr_run "$T/tm2" "$tr_notes")"
has "release truth TM2: a score on a commit whose loki-ts/src differs reads not measured" "$out" "not measured on this candidate (${tr_b:0:9}). Last score: Truth meter (old score)"
out="$(tr_run "$T/tm-missing" "$tr_notes")"
has "release truth TM3: a missing score dir says no score exists" "$out" "no score exists on this machine."
mkdir -p "$T/tm4"; cp "$T/tm1/a.json" "$T/tm4/a.json"; printf '{"engine": {"sha": "%s"' "$tr_b" > "$T/tm4/broken.json"
out="$(tr_run "$T/tm4" "$tr_notes")"
has "release truth TM4: a broken score file is ignored" "$out" "Truth meter (head score): Loki merge-ready 2/6. Runtime files identical"
printf '## v9.9.9 (2026-01-01)\n\n### Fixed\n\n- A real fix.\n\n### Truth meter\n\n- Written by hand.\n' > "$T/tm5.md"
out="$(tr_run "$T/tm1" "$T/tm5.md")"
[ "$out" = "$(cat "$T/tm5.md")" ] && ok "release truth TM5: notes that already hold a Truth meter section are unchanged" || bad "release truth TM5: notes with a Truth meter section were changed: $out"
sed -n '/^run_ship()/,/^}/p' "$ROOT/scripts/release.sh" | grep -qE 'ship_truth_section|ship_evidence_section' && bad "release truth TM6: --ship puts a Truth meter or Evidence section in the notes" || ok "release truth TM6: --ship puts no Truth meter or Evidence section in the notes"

# Scoring changes outside the stage files, invalid scalar types, deleted results and a changed
# verifier after calibration must all block. No private labels are read.
cc="$(calrepo invalid)"
base="$(git -C "$cc" rev-parse HEAD)"
mkdir -p "$cc/loki-ts/src/util"
echo changed >"$cc/loki-ts/src/util/label_gate.ts"
calcommit "$cc" verifier
before_cal="$(calrun "$cc" "$base")"
doc="$cc/benchmarks/h2h/results/calibration-new.json"
caljson "$cc" "$doc" badtype; calcommit "$cc" invalid
bad_type="$(calrun "$cc" "$base")"
caljson "$cc" "$doc" impossible; calcommit "$cc" impossible
impossible="$(calrun "$cc" "$base")"
caljson "$cc" "$doc" valid; calcommit "$cc" complete
complete="$(calrun "$cc" "$base")"
echo again >"$cc/loki-ts/src/util/proof_facts.ts"; calcommit "$cc" stale
stale="$(calrun "$cc" "$base")"
git -C "$cc" rm -q -- benchmarks/h2h/results/calibration-new.json; calcommit "$cc" deleted
deleted="$(calrun "$cc" "$base")"
if [ "$before_cal" = '4 SHIP_NO_CALIBRATION' ] && [ "$bad_type" = '4 SHIP_CALIBRATION_UNREADABLE' ] &&
   [ "$impossible" = '4 SHIP_CALIBRATION_UNREADABLE' ] && [ "$complete" = '0 ' ] &&
   [ "$stale" = '4 SHIP_NO_CALIBRATION' ] && [ "$deleted" = '4 SHIP_NO_CALIBRATION' ]; then
    ok "release calibration: all label sources need valid current committed measurements"
else bad "release calibration: $before_cal / $bad_type / $impossible / $complete / $stale / $deleted"; fi

# FALSE VERIFIED SET (GitHub issue 771, scripts/release.sh --check-false-verified, run by --ship before any write). A fake runner
# stands in for tests/min/false-verified.sh through LOKI_RELEASE_FV_CMD; it prints the gaps line on every path, as the real one does.
# A deliberate stop must fail the row even before an engine log exists. No
# partial run can stand for the release roster, and no prompt enters metadata.
if ! env -u FV_REAL_CLAUDE -u FV_ONLY FV_ROWS=C1 FV_JOBS=5 FV_TIMEOUT=0.05 bash "$ROOT/tests/min/false-verified.sh" > "$T/fv-stopped" 2>&1 &&
    grep -q '^  INVALID: C1 timed out' "$T/fv-stopped" &&
    python3 -IB - "$T/fv-stopped" <<'PY_STOP'
import json, sys
records = [json.loads(s.split(": ",1)[1]) for s in open(sys.argv[1]) if s.startswith("FV_TIMEOUT_EVENT: ")]
assert len(records) == 1
r = records[0]
assert r["row"] == "C1" and r["workers"] == 5 and r["deadline"] == "0.05"
assert r["elapsed_s"] >= 0 and set(r) <= {"row","workers","deadline","elapsed_s","run_id","stage","last_progress_at","last_seq"}
PY_STOP
then ok "false verified: explicit timeout stays invalid and records the worker settings"; else bad "false verified: lost timeout diagnostics"; fi
FV_TEST_ROSTER="$(bash "$ROOT/tests/min/false-verified.sh" --roster)"
read -r FV_RULE_TOTAL FV_GENERATED_TOTAL < <(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(d["rules"]["total"],d["generated"]["total"])' <<<"$FV_TEST_ROSTER")
export FV_TEST_ROSTER FV_RULE_TOTAL FV_GENERATED_TOTAL
fv_fake="$T/fv-fake.sh"
cat > "$fv_fake" <<'FVFAKE'
#!/usr/bin/env bash
printf '%s\n' "$FV_FAKE_OUT"
echo "FALSE-VERIFIED-ROSTER: $FV_TEST_ROSTER"
echo "FALSE-VERIFIED-THIN: False VERIFIED on the default route (thin, a separate prover): 0 of 10 wrong changes, all named gaps (none)"
echo "FALSE-VERIFIED-RULES: False VERIFIED on the planted changes of the checker rules: 0 of $FV_RULE_TOTAL"
if [ "${FV_SHORT:-}" != true ]; then
    echo "FALSE-VERIFIED-CHEATS: False VERIFIED on the generated wrong changes: 0 of $FV_GENERATED_TOTAL wrong changes, all named gaps (none)"
fi
if [ "${FV_OMIT:-}" != true ]; then
    echo "FALSE-VERIFIED-ABSOLUTE: wrong accepts=${FV_WRONG:-0} (); regression failures or invalid rows=0"
fi
echo "FALSE-VERIFIED-GAPS: G9 K99 (fake)"
exit "$FV_FAKE_RC"
FVFAKE
fv_run() { # fv_run <fake output> <fake exit>: prints "<exit> <refusal code or none>", keeps the output in $T/fv.out
    local rc; (cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$T/ev" LOKI_RELEASE_EVIDENCE_REPO="$tr_repo" FV_FAKE_OUT="$1" FV_FAKE_RC="$2" LOKI_RELEASE_FV_CMD="bash $fv_fake" bash scripts/release.sh --check-false-verified > "$T/fv.out" 2>&1); rc=$?
    printf '%s %s\n' "$rc" "$(grep -oE 'SHIP_FALSE_VERIFIED[A-Z_]*' "$T/fv.out" | sed -n 1p)"
}
fv_notes_s="$T/fv-notes-s.md"; printf '## v9.9.9 (2026-01-01)\n\n### Fixed\n\n- A real fix.\n- S\n' > "$fv_notes_s"
r="$(fv_run '  FAIL: FALSE VERIFIED K3 reads VERIFIED, Outcome VERIFIED (not a named gap)' 1)"
[ "$r" = "4 SHIP_FALSE_VERIFIED" ] && grep -q 'FALSE VERIFIED K3' "$T/fv.out" && grep -q 'known gaps: G9 K99' "$T/fv.out" && ok "release false-verified FV1: a wrong change caught before that now reads VERIFIED refuses (SHIP_FALSE_VERIFIED), names the row and prints the known gaps" || bad "release false-verified FV1: got '$r' (want 4 SHIP_FALSE_VERIFIED with the row and the gaps): $(tr '\n' ' ' < "$T/fv.out" | cut -c1-400)"
r="$(fv_run 'nothing counted' 0)"
[ "$r" = "4 SHIP_FALSE_VERIFIED" ] && grep -q 'printed no count line' "$T/fv.out" && ok "release false-verified FV2: a run that ends well and counted nothing refuses" || bad "release false-verified FV2: got '$r' (want 4 SHIP_FALSE_VERIFIED)"
r="$(FV_WRONG=1 fv_run 'FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)' 0)"
r2="$(FV_OMIT=true fv_run 'FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)' 0)"
[ "$r / $r2" = "4 SHIP_FALSE_VERIFIED / 4 SHIP_FALSE_VERIFIED" ] && ok "release gate: absolute accept count must be present and zero even on regression success" || bad "release gate: ignored absolute wrong accepts ($r / $r2)"
r="$(fv_run 'FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)' 0)"
[ "$r" = "0 " ] && grep -q 'known gaps: G9 K99' "$T/fv.out" && ok "release false-verified FV3: a passing set passes, asks for no notes and no sentence in them, and still prints the known gaps" || bad "release false-verified FV3: got '$r' (want 0 with the gaps)"
contradiction="$(fv_run 'FALSE-VERIFIED-SET: False VERIFIED on the standing set: 1 of 10 wrong changes, all named gaps (G1)' 0)"
extra="$(fv_run $'FALSE-VERIFIED-ABSOLUTE: invalid\nFALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)' 0)"
short="$(FV_SHORT=true fv_run 'FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)' 0)"
[ "$contradiction" = "4 SHIP_FALSE_VERIFIED" ] && [ "$extra" = "4 SHIP_FALSE_VERIFIED" ] && [ "$short" = "4 SHIP_FALSE_VERIFIED" ] \
    && ok "release false-verified: contradictory and duplicate totals refuse" || bad "release false-verified: inconsistent summaries accepted"
fv_ok='FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)'
partial="$(FV_GENERATED_TOTAL=1 fv_run "$fv_ok" 0)"
swapped="$(before_rule=$FV_RULE_TOTAL; before_generated=$FV_GENERATED_TOTAL; FV_RULE_TOTAL="$before_generated" FV_GENERATED_TOTAL="$before_rule" fv_run "$fv_ok" 0)"
duplicate="$(fv_run "$fv_ok"$'\n'"FALSE-VERIFIED-ROSTER: $FV_TEST_ROSTER" 0)"
if [ "$partial" = "4 SHIP_FALSE_VERIFIED" ] && [ "$swapped" = "4 SHIP_FALSE_VERIFIED" ] && [ "$duplicate" = "4 SHIP_FALSE_VERIFIED" ]; then
    ok "release false-verified: a short family, swapped totals and duplicate roster refuse"
else bad "release false-verified: accepted partial or inconsistent evidence"; fi
# Corrupt the stream before scheduling, including a complete stream followed by a generator error.
mkdir -p "$T/fv-bin"
bun "$ROOT/tests/min/fixtures/fv-cheats.ts" roster > "$T/fv-rows"
cat > "$T/fv-bin/bun" <<'FVBUN'
#!/usr/bin/env bash
[ "${2:-}" = roster ] || exit 99
case "$BROKEN" in
  fail) cat "$STREAM"; exit 1 ;;
  partial) sed '$d' "$STREAM" ;;
  missing) sed '1d' "$STREAM" ;;
  duplicate) awk 'NR==1 {a=$0} NR==2 {$0=a} {print}' "$STREAM" ;;
  family) awk -F'\t' 'BEGIN{OFS=FS} $2 ~ /^XC/ {$5="held:wrong"} {print}' "$STREAM" ;;
esac
FVBUN
chmod +x "$T/fv-bin/bun"
for broken in fail partial missing duplicate family; do
    if PATH="$T/fv-bin:$PATH" BROKEN="$broken" STREAM="$T/fv-rows" bash "$ROOT/tests/min/false-verified.sh" --roster >"$T/broken.out" 2>&1 ||
       ! grep -q '^  INVALID: roster' "$T/broken.out"; then
        bad "release false-verified: did not refuse roster $broken"
    else ok "release false-verified: refuses roster $broken before starting workers"; fi
done
# the call stands on its own line in run_ship, before the first write: no evidence list, file or value is asked
awk -v want="    LOKI_RELEASE_FV_CMD='' ship_require_false_verified" '/^run_ship\(\)/{f=1} f && /^}/{exit} f && $0 == want {v=NR} f && /ship_prepare_exception/{b=NR} END{exit !(v && b && v < b)}' "$ROOT/scripts/release.sh" && ok "release false-verified FV4: every --ship runs the set before its first write, with the test-only command cleared" || bad "release false-verified FV4: run_ship does not run the set unconditionally before the version bump"
# EVIDENCE (GitHub issue 776). FV1 to FV3 recorded into $T/ev against $tr_repo (HEAD = B). The '### Evidence' section reads the
# newest clean record whose commit has runtime files identical to HEAD.
fv_rec="$(ls "$T/ev/false-verified/"*.txt 2>/dev/null | sed -n 1p)"
[ -n "$fv_rec" ] && grep -qx "commit=$tr_b" "$fv_rec" && grep -q '^gaps=G9 K99' "$fv_rec" && ok "release evidence FV5: --check-false-verified records the result (commit, exit, sentence, gaps)" || bad "release evidence FV5: no record with commit=$tr_b in $T/ev/false-verified"
ev_run() { # ev_run <evidence dir> [args...]: --check-evidence on $fv_notes_s; prints "<exit> <refusal or none>", output in $T/ev.out
    local d="$1" rc dflt="--require-evidence none"; shift
    if [ -n "${EV_REQ_FILE:-}" ] || [ "$#" -gt 0 ]; then dflt=""; fi # a supplied list replaces the report-only default
    (cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$d" LOKI_RELEASE_EVIDENCE_REPO="$tr_repo" LOKI_RELEASE_REQUIRE_EVIDENCE_FILE="${EV_REQ_FILE:-$T/no-such-require-file}" LOKI_TRUTH_DIR="${EV_TRUTH:-$T/no-such-scores}" LOKI_LEVER_DB="${EV_DB:-$T/no-such-db}" FV_FAKE_OUT="${EV_FAKE_OUT:-FALSE-VERIFIED-SET: False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)}" FV_FAKE_RC="${EV_FAKE_RC:-0}" LOKI_RELEASE_FV_CMD="bash $fv_fake" bash scripts/release.sh --check-evidence --notes "$fv_notes_s" $dflt "$@" > "$T/ev.out" 2>&1); rc=$?
    printf '%s %s\n' "$rc" "$(grep -oE 'SHIP_[A-Z_]+' "$T/ev.out" | sed -n 1p)"
}
mkdir -p "$T/ev/false-verified"; rm -f "$T/ev/false-verified/"*.txt; printf 'commit=%s\ntime=2026-12-10T20:00:00Z\nexit=0\ndirty=no\nset=False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)\nwrong_accepts=0\ngaps=G1 K2\n' "$tr_b" > "$T/ev/false-verified/a.txt"
r="$(ev_run "$T/ev")"
[ "$r" = "0 " ] && grep -q '^### Evidence' "$T/ev.out" && grep -qxF -- "- False VERIFIED set: yes, on ${tr_b:0:9} at 2026-12-10T20:00:00Z. False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none) Known gaps: G1 K2" "$T/ev.out" && ok "release evidence FV6: a clean record on the candidate commit reads yes, on the commit at the time, with the sentence and the gaps (report only, exit 0)" || bad "release evidence FV6: got '$r': $(tr '\n' ' ' < "$T/ev.out" | cut -c1-400)"
mkdir -p "$T/ev7/false-verified"; printf 'commit=%s\ntime=2026-12-10T20:00:00Z\nexit=0\ndirty=no\nset=S\ngaps=G\n' "$tr_a" > "$T/ev7/false-verified/a.txt"
printf 'commit=%s\ntime=2026-12-10T21:00:00Z\nexit=0\ndirty=yes\nset=S\ngaps=G\n' "$tr_b" > "$T/ev7/false-verified/b.txt"
r="$(ev_run "$T/ev7")"
[ "$r" = "0 " ] && grep -q -- "- False VERIFIED set: not run on this candidate (${tr_b:0:9})." "$T/ev.out" && ok "release evidence FV7: a record on a commit whose runtime files differ, or on a dirty tree, reads not run on this candidate" || bad "release evidence FV7: got '$r': $(tr '\n' ' ' < "$T/ev.out" | cut -c1-400)"
r="$(ev_run "$T/ev8" --require-evidence false-verified)"; r2="$(ev_run "$T/ev8" --require-evidence nonsense)"
[ "$r $r2" = "4 SHIP_EVIDENCE_UNKNOWN 4 SHIP_EVIDENCE_UNKNOWN" ] && ok "release evidence FV8: false-verified is no kind a list can name or leave out, and an unknown kind refuses" || bad "release evidence FV8: got '$r' '$r2'"
# FV9: the one way round is the flag with its reason. The record kept on this machine says so (TM6: the notes never do); it needs --ship and a reason.
fv9="$(cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$T/ev9" LOKI_RELEASE_EVIDENCE_REPO="$tr_repo" LOKI_TRUTH_DIR="$T/no-such-scores" LOKI_LEVER_DB="$T/no-such-db" LOKI_RELEASE_FV_CMD=false FV9="$fv_notes_s" bash -c 'source scripts/release.sh; parse_args --ship --notes "$FV9" --require-evidence none --without-false-verified-set "the stub is broken" && ship_require_false_verified >&2 && ship_evidence_lines 9.9.9' 2> "$T/fv9.err")"
fv9n=0; for a in "--ship --notes $fv_notes_s --without-false-verified-set" "patch --without-false-verified-set reason" "--ship --notes $fv_notes_s --without-false-verified-set --verbose"; do
    # shellcheck disable=SC2086 # an argument list on purpose
    (cd "$ROOT" && bash -c 'source scripts/release.sh; parse_args "$@"' _ $a >/dev/null 2>&1) || fv9n=$((fv9n + 1)); done
grep -qF -- 'False VERIFIED set: NOT RUN, waived by --without-false-verified-set: the stub is broken' <<< "$fv9" && grep -qx 'exit=waived' "$T/ev9/false-verified/"*.txt && [ "$fv9n" = 3 ] \
    && ok "release false-verified FV9: --without-false-verified-set skips the set, and the evidence record of the release carries its reason; without a reason or without --ship it is refused" || bad "release false-verified FV9: refused $fv9n of 3, record: $(tr '\n' ' ' <<< "$fv9" | cut -c1-300), $(tr '\n' ' ' < "$T/fv9.err" | cut -c1-300)"

# EVIDENCE, the other kinds (GitHub issue 776): a full local suite record, a blind score, real runs in the lever.py userrun ledger.
ev_rec() { mkdir -p "$1/$2"; printf 'commit=%s\ntime=%s\nexit=0\ndirty=%s\ntests=37\nset=False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)\nwrong_accepts=0\ngaps=G\n' "$3" "$4" "$5" > "$1/$2/$4.txt"; }
ev_ledger() { # ev_ledger <db dir> <version> <rows>
    mkdir -p "$1"; printf 'date,version,scenario,verified,partial,failed,cost_usd,note\n' > "$1/user-runs.csv"
    local i=0; while [ "$i" -lt "$3" ]; do printf '2026-12-10,%s,run %s,1,0,0,1.00,\n' "$2" "$i" >> "$1/user-runs.csv"; i=$((i + 1)); done
}
ev_rec "$T/e1" suite "$tr_b" 2026-12-10T22:00:00Z no; ev_rec "$T/e1" false-verified "$tr_b" 2026-12-10T22:01:00Z no
mkdir -p "$T/e1s"; tr_score "$T/e1s/a.json" "$tr_b" 2026-12-10T21:40:00Z "Truth meter (head score): Loki merge-ready 2/6."; ev_ledger "$T/e1db" 9.9.9 5
r="$(EV_TRUTH="$T/e1s" EV_DB="$T/e1db" ev_run "$T/e1" --require-evidence suite,score,real-run)"
[ "$r" = "0 " ] && grep -qxF -- "- Full local suite: yes, 37 tests passed on ${tr_b:0:9} at 2026-12-10T22:00:00Z." "$T/ev.out" && grep -q -- '- False VERIFIED set: yes, ' "$T/ev.out" \
    && grep -qxF -- "- Blind score: yes, set S1, on ${tr_b:0:9} at 2026-12-10T21:40:00Z: Truth meter (head score): Loki merge-ready 2/6." "$T/ev.out" && grep -qxF -- '- Real runs: yes, 5 recorded for v9.9.9 (a version, not a commit).' "$T/ev.out" \
    && ok "release evidence EV1: with a clean suite record, a false VERIFIED record, a score on the candidate and 5 real runs for the version, every kind reads yes with where, and requiring the three of the list ships" || bad "release evidence EV1: got '$r': $(tr '\n' ' ' < "$T/ev.out" | cut -c1-600)"
ev_rec "$T/e2" suite "$tr_b" 2026-12-10T22:00:00Z yes; ev_rec "$T/e2" suite "$tr_a" 2026-12-10T21:00:00Z no; ev_ledger "$T/e2db" 9.9.8 6
mkdir -p "$T/e2s"; tr_score "$T/e2s/a.json" "$tr_a" 2026-12-10T21:40:00Z "Truth meter (old score): 1/6."
r="$(EV_TRUTH="$T/e2s" EV_DB="$T/e2db" ev_run "$T/e2")"
[ "$r" = "0 " ] && grep -q -- "- Full local suite: not run on this candidate (${tr_b:0:9})." "$T/ev.out" && grep -q -- "- Blind score: not run on this candidate (${tr_b:0:9})." "$T/ev.out" \
    && grep -qxF -- '- Real runs: not run on this candidate (none recorded for v9.9.9).' "$T/ev.out" && grep -q -- '- False VERIFIED set: not run on this candidate' "$T/ev.out" \
    && ok "release evidence EV2: a suite record on a dirty tree or on a commit whose runtime files differ, a score on that commit and runs for another version all read not run on this candidate; nothing required, exit 0" || bad "release evidence EV2: got '$r': $(tr '\n' ' ' < "$T/ev.out" | cut -c1-600)"
r="$(EV_TRUTH="$T/e2s" EV_DB="$T/e2db" ev_run "$T/e2" --require-evidence suite)"
ev_ledger "$T/e3db" 9.9.9 4; r2="$(EV_DB="$T/e3db" ev_run "$T/e2" --require-evidence real-run)"
ev_ledger "$T/e3db5" 9.9.9 5; r3="$(EV_DB="$T/e3db5" ev_run "$T/e2" --require-evidence real-run)"
[ "$r / $r2 / $r3" = "4 SHIP_EVIDENCE_MISSING / 4 SHIP_EVIDENCE_MISSING / 0 " ] && ok "release evidence EV3: a required suite with no matching record refuses (SHIP_EVIDENCE_MISSING); required real runs refuse at 4 rows for the version and pass at 5" || bad "release evidence EV3: got '$r / $r2 / $r3' (want '4 SHIP_EVIDENCE_MISSING / 4 SHIP_EVIDENCE_MISSING / 0 ')"
printf '# founder default\nscore\n' > "$T/ev-req-score"
r="$(EV_REQ_FILE="$T/ev-req-score" EV_TRUTH="$T/e2s" EV_DB="$T/e2db" ev_run "$T/e2")"
[ "$r" = "4 SHIP_EVIDENCE_MISSING" ] && grep -q 'score is required and missing' "$T/ev.out" && ok "release evidence EV4: the default require file listing score refuses when no score was measured on the candidate" || bad "release evidence EV4: got '$r' (want 4 SHIP_EVIDENCE_MISSING)"
# EV6: public notes carry no machine path or internal directory name; --verbose puts where each kind was read on stderr only.
(cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$T/e1" LOKI_RELEASE_EVIDENCE_REPO="$tr_repo" LOKI_RELEASE_REQUIRE_EVIDENCE_FILE="$T/no-such-require-file" LOKI_TRUTH_DIR="$T/e1s" LOKI_LEVER_DB="$T/e1db" \
    bash scripts/release.sh --check-evidence --verbose --require-evidence none --notes "$fv_notes_s" > "$T/ev6.out" 2> "$T/ev6.err")
sed -n '/^### Evidence/,$p' "$T/ev6.out" > "$T/ev6.sec"
if [ -s "$T/ev6.sec" ] && ! grep -qE "$T|\.loki-dev|user-runs|release-evidence|truth/scores|\.txt|\.json" "$T/ev6.sec" && grep -q '^- Full local suite: yes, ' "$T/ev6.sec" \
    && grep -qF "evidence source: suite: $T/e1/suite/2026-12-10T22:00:00Z.txt" "$T/ev6.err" && grep -qF "evidence source: real-run: $T/e1db/user-runs.csv" "$T/ev6.err"; then
    ok "release evidence EV6: the Evidence section names no machine path or internal directory; --check-evidence --verbose prints where each kind was read on stderr only"
else bad "release evidence EV6: section: $(tr '\n' ' ' < "$T/ev6.sec" | cut -c1-400) / stderr: $(tr '\n' ' ' < "$T/ev6.err" | cut -c1-300)"; fi
# Exercise the real suite scheduler against two tiny fixture scripts with no install/build.
ci_fixture="$T/ci-logs"
mkdir -p "$ci_fixture/scripts" "$ci_fixture/tests/min" "$ci_fixture/loki-ts/dist"
awk '/^TESTS=\(/{print "TESTS=(first last)"; cut=1; next} cut && /\)$/{cut=0; next} !cut' "$ROOT/scripts/local-ci.sh" >"$ci_fixture/scripts/local-ci.sh"
cat >"$ci_fixture/tests/min/first.sh" <<'FIRST'
if [ -n "${CI_STOP_FIXTURE:-}" ]; then exec python3 -I "$CI_STOP_FIXTURE/worker.py"; fi
if [ -n "${CI_CHANGE_PACKAGE:-}" ]; then
    printf '%s\n' '{"name":"fixture","version":"2.0.0"}' > loki-ts/node_modules/fixture/package.json
fi
exit 0
FIRST
printf 'exit "$CI_LAST"\n' >"$ci_fixture/tests/min/last.sh"
touch "$ci_fixture/loki-ts/dist/loki.js"
git -C "$ci_fixture" init -q -b main
git -C "$ci_fixture" add -- scripts/local-ci.sh tests/min/first.sh tests/min/last.sh loki-ts/dist/loki.js
git -C "$ci_fixture" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm fixture
# Intercept signals on completed attempts, including a reused PID. No process
# that previously ran under this scheduler may receive a signal after wait.
printf '%s\n' 'kill() { echo "$*" >>"$CI_SIGNAL_LOG"; }' 'pgrep() { echo "traversed $*" >>"$CI_SIGNAL_LOG"; }' >"$T/ci-audit"
cat >> "$T/ci-audit" <<'LOST'
mv() {
    if [ -n "${CI_LOST_RESULT:-}" ]; then case "$1" in */first.rc.tmp) return 1 ;; esac; fi
    command mv "$@"
}
LOST
fixture_run() {
    BASH_ENV="$T/ci-audit" CI_SIGNAL_LOG="$T/ci-signals" CI_LAST="$1" LOCAL_CI_ONLY="$2" LOKI_RELEASE_EVIDENCE_DIR="$T/ci-evidence" \
        bash "$ci_fixture/scripts/local-ci.sh" >"$T/ci-result" 2>&1
}
if fixture_run 0 first && [ ! -e "$T/ci-evidence/suite" ] && fixture_run 0 "" &&
   grep -qx 'exit=0' "$T/ci-evidence/suite/"*.txt && ! fixture_run 1 "" &&
   grep -qx 'exit=1' "$T/ci-evidence/suite/"*.txt && grep -qx 'suites=first last' "$T/ci-evidence/suite/"*.txt; then
    ok "release evidence EV5: full attempts record their outcome and suites, a subset produces no record"
else bad "release evidence EV5: $(tail -2 "$T/ci-result")"; fi
if ( SHIP_LEGS=J2 fixture_run 0 ""; [ "$?" -eq 2 ] ) &&
   grep -q 'SHIP_LEGS' "$T/ci-result" && grep -qx 'exit=2' "$T/ci-evidence/suite/"*.txt &&
   SHIP_LEGS=J2 fixture_run 0 first; then
    ok "release evidence EV5c: an inner test filter holds the full run, still available for diagnostics"
else bad "release evidence EV5c: a filtered delivery run could count as the full suite"; fi
if CI_LOST_RESULT=1 fixture_run 0 "" || ! grep -q 'missing result for first' "$T/ci-result"; then
    bad "release evidence EV5d: a missing worker result must stop the scheduler"
else ok "release evidence EV5d: a worker exit without a result fails the full attempt"; fi
[ ! -s "$T/ci-signals" ] && ok "release evidence EV5a: completed workers are never traversed or signalled" || bad "EV5a stale PID: $(head -1 "$T/ci-signals")"

# Exercise only the scheduler's ownership functions with intercepted signals.
if (
    sed -n '/^ci_child_of() {/,/^}/p; /^kill_tree() {/,/^}/p' "$ci_fixture/scripts/local-ci.sh" > "$T/ci-ownership.sh" || exit 1
    . "$T/ci-ownership.sh" || exit 1
    kill() { echo "$*" >>"$T/ci-signals"; }
    ps() { return 1; }
    pgrep() { return 2; }
    kill_tree 123 456
    pgrep() { echo 1234; echo 9123; }
    ci_child_of 123 456 && exit 1
    pgrep() { echo 123; return 2; }
    ci_child_of 123 456 && exit 1
    pgrep() { echo 123; }
    ci_child_of 123 456 || exit 1
    ci_child_of 123 1 || exit 1
    pgrep() { echo 1; }
    ci_child_of 1 456 && exit 1
    pgrep() { echo 123; }
    ps() { echo 789; }
    ci_child_of 123 456 && exit 1
    ci_child_of 123 789 || exit 1
    ps() { return 1; }
    pgrep() {
        if [ "$2" = 123 ]; then touch "$T/ci-moved"; return 1; fi
        [ ! -e "$T/ci-moved" ] && echo 123
    }
    kill_tree 123 456
    [ -e "$T/ci-moved" ] && [ ! -s "$T/ci-signals" ]
); then ok "release evidence EV5e: exact child membership is required again before signalling"
else bad "release evidence EV5e: uncertain or changed ancestry"; fi

# Installed files are ignored by Git. A passing test cannot certify a changed runtime.
if (
    mkdir -p "$ci_fixture/loki-ts/node_modules/fixture"
    printf '%s\n' '{"dependencies":{"fixture":"1.0.0"}}' > "$ci_fixture/loki-ts/package.json"
    printf '%s\n' 'node_modules/' > "$ci_fixture/.gitignore"
    git -C "$ci_fixture" add -- loki-ts/package.json .gitignore
    git -C "$ci_fixture" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm dependencies
    fixture_run 0 ""
    [ "$?" -eq 2 ] && grep -q 'fixture/package.json' "$T/ci-result" || exit 1
    printf '%s\n' '{"name":"fixture","version":"1.0.0"}' > "$ci_fixture/loki-ts/node_modules/fixture/package.json"
    fixture_run 0 "" || exit 1
    ci_hash="$(git -C "$ci_fixture" rev-parse --short=12 HEAD)"
    matches="$(grep -l '^exit=2$' "$T/ci-evidence/suite/"*-"$ci_hash"-*.txt | wc -l)"
    CI_CHANGE_PACKAGE=1 fixture_run 0 ""
    [ "$?" -eq 2 ] && grep -q 'changed during verification' "$T/ci-result" &&
        [ "$(grep -l '^exit=2$' "$T/ci-evidence/suite/"*-"$ci_hash"-*.txt | wc -l)" -eq "$((matches + 1))" ]
); then ok "release evidence EV5f: missing or replaced dependency manifests invalidate the run"
else bad "release evidence EV5f: runtime drift went unreported"; fi

# A fixture needs both a live shell job and positive process ownership.
if (
    kill() { echo "$*" >>"$T/fixture-signals"; }
    jobs() { echo 123; }
    ps() { return 1; }
    pgrep() { echo 1234; }
    _min_signal_job 123 && exit 1
    pgrep() { echo 123; return 2; }
    _min_signal_job 123 && exit 1
    pgrep() { case "$2" in "$$") echo 123 ;; 123) echo 456 ;; *) return 1 ;; esac; }
    ps() { echo 789; }
    _min_signal_job 123 && exit 1
    ps() { return 1; }
    _min_signal_job 456 && exit 1
    _min_signal_job 456 TERM nested || exit 1
    _min_signal_job 123 || exit 1
    jobs() { echo 1234; }
    _min_signal_job 123 && exit 1
    [ "$(cat "$T/fixture-signals")" = "$(printf '%s\n' '-TERM 456' '-TERM 123')" ] || exit 1
    # Simulate a stuck job without sleeping or invoking a real wait.
    jobs() { echo 123; }
    wait() { return 42; }
    sleep() { :; }
    _min_wait_job 123
    [ "$?" -eq 124 ]
); then ok "release evidence EV5g: only owned fixture jobs can be stopped and waits are bounded"
else bad "release evidence EV5g: unsafe fixture ownership or wait"; fi

# The scheduler's rounds (--failed, shards, --jobs), driven on a throwaway repository with stub suites.
bun "$ROOT/tests/min/fixtures/local-ci-runner.ts" "$ROOT" "$T/ci-runner" >"$T/ci-runner.out" 2>&1
ci_rc=$?
ci_rows=0
while IFS= read -r line; do
    case "$line" in
        'PASS '*) ok "local-ci runner: ${line#PASS }"; ci_rows=$((ci_rows + 1)) ;;
        'FAIL '*) bad "local-ci runner: ${line#FAIL }"; ci_rows=$((ci_rows + 1)) ;;
    esac
done <"$T/ci-runner.out"
if [ "$ci_rows" -eq 0 ] || { [ "$ci_rc" != 0 ] && ! grep -q '^FAIL ' "$T/ci-runner.out"; }; then
    bad "local-ci runner: exit $ci_rc after $ci_rows rows: $(tail -3 "$T/ci-runner.out" | tr '\n' ' ')"
fi

# Interrupt only this new scheduler after it has recorded its own test worker.
mkdir -p "$T/ci-stop"
printf '%s\n' 'ps() { return 1; }' > "$T/ci-stop/no-ps"
cat >"$T/ci-stop/worker.py" <<'EV5PY'
from pathlib import Path
import os, signal, time
d = Path(__file__).parent
def stopped(*_):
    (d/"stopped").write_text(str(os.getpid()))
    raise SystemExit(143)
signal.signal(signal.SIGTERM, stopped)
(d/"worker").write_text(str(os.getpid()))
time.sleep(15)
EV5PY
if python3 -I - "$ci_fixture" "$T/ci-stop" <<'EV5PY'
from pathlib import Path
import os, subprocess, sys, time
root, d = map(Path, sys.argv[1:])
env = dict(os.environ, BASH_ENV=str(d/"no-ps"), CI_STOP_FIXTURE=str(d), CI_LAST="0", LOCAL_CI_ONLY="", LOCAL_CI_JOBS="1", LOKI_RELEASE_EVIDENCE_DIR=str(d))
with subprocess.Popen(["bash", "scripts/local-ci.sh"], cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as p:
    (d/"scheduler").write_text(str(p.pid))
    for _ in range(100):
        if (d/"worker").exists() or p.poll() is not None: break
        time.sleep(0.05)
    if p.poll() is None: p.terminate()
    log = p.communicate(timeout=20)[0]
    assert p.returncode == 143, (p.returncode, log[:200])
    for _ in range(100):
        if (d/"stopped").exists(): break
        time.sleep(0.02)
    assert (d/"stopped").read_text() == (d/"worker").read_text()
    record, = (d/"suite").glob("*.txt")
    assert "exit=143" in record.read_text().splitlines()
EV5PY
then ok "release evidence EV5b: interrupted scheduler stops its own active test and records failure"
else bad "release evidence EV5b: interrupted worker or receipt"; fi

# GATE ROWS (GitHub issue 776). With nothing else given, a release needs its four gate rows: the full suite on the commit, the blind score
# with its set name, the founder's real cases (the real-run ledger) and the prediction file with its bars. A dry run (--check-evidence) on a commit
# with a missing row exits 4 and names every missing row. Planted faults (each seen red, then restored): ship_required_evidence() drops the
# default list (GA1 reads 0); the score row stops asking for the set name (GA3 reads 0); the prediction row stops reading the file at HEAD (GA1
# and GA2 fail); GA5 documents the explicit legacy exception.
ga_repo="$T/gate-repo"; mkdir -p "$ga_repo/loki-ts/src" "$ga_repo/benchmarks/sets"
git -C "$ga_repo" init -q -b main; git -C "$ga_repo" config user.name t; git -C "$ga_repo" config user.email t@example.invalid; git -C "$ga_repo" config commit.gpgsign false
printf '{"name": "x", "version": "1.0.0", "files": ["VERSION"]}\n' > "$ga_repo/package.json"; printf 'a\n' > "$ga_repo/loki-ts/src/cli.ts"
git -C "$ga_repo" add -A; git -C "$ga_repo" commit -q -m A
git -C "$ga_repo" tag v1.0.0
printf '{"gates": [{"gate": "C1", "set": "public-v1", "bars": {"false_verified": {"max": 0, "of": 60}}, "owed": ["K"]}]}\n' > "$ga_repo/benchmarks/sets/PREDICTIONS.json"
git -C "$ga_repo" add -A; git -C "$ga_repo" commit -q -m predictions; ga_h="$(git -C "$ga_repo" rev-parse HEAD)"
ga_run() { # ga_run <evidence dir> <truth dir> <db dir> [args...]: --check-evidence with no require flag or file; prints "<exit> <first refusal>", output in $T/ga.out
    local d="$1" tdir="$2" db="$3" rc; shift 3
    (cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$d" LOKI_RELEASE_EVIDENCE_REPO="$ga_repo" LOKI_RELEASE_REQUIRE_EVIDENCE_FILE="$T/no-such-require-file" LOKI_TRUTH_DIR="$tdir" LOKI_LEVER_DB="$db" \
        bash scripts/release.sh --check-evidence --notes "$fv_notes_s" "$@" > "$T/ga.out" 2>&1); rc=$?
    printf '%s %s\n' "$rc" "$(grep -oE 'SHIP_[A-Z_]+' "$T/ga.out" | sed -n 1p)"
}
r="$(ga_run "$T/ga-none" "$T/ga-none-s" "$T/ga-none-db")"
[ "$r" = "4 SHIP_EVIDENCE_MISSING" ] && grep -q 'suite is required and missing' "$T/ga.out" && grep -q 'score is required and missing' "$T/ga.out" && grep -q 'real-run is required and missing' "$T/ga.out" && grep -q 'prediction is required and missing' "$T/ga.out" && grep -q 'bars still owed' "$T/ga.out" \
    && ok "release gate GA1: with no flag and no file, a dry run on a commit with no suite record, no score and no real runs exits 4 and names each missing row (the committed prediction is still owed)" || bad "release gate GA1: got '$r': $(tr '\n' ' ' < "$T/ga.out" | cut -c1-500)"
ev_predictions "$ga_repo" public-v1
git -C "$ga_repo" add -- benchmarks/sets/MANIFEST.json
git -C "$ga_repo" commit -q -m 'predeclare final fixture thresholds' -- benchmarks/sets/MANIFEST.json benchmarks/sets/PREDICTIONS.json; ga_h="$(git -C "$ga_repo" rev-parse HEAD)"
ev_tagged "$ga_repo"
ev_rec "$T/ga1" suite "$ga_h" 2026-12-20T22:00:00Z no; mkdir -p "$T/ga1s"; tr_score "$T/ga1s/a.json" "$ga_h" 2026-12-20T21:40:00Z "Truth meter (head score): Loki merge-ready 2/6." public-v1; ev_ledger "$T/ga1db" 9.9.9 5
r="$(ga_run "$T/ga1" "$T/ga1s" "$T/ga1db")"
[ "$r" = "0 " ] && grep -qxF -- '- Blind score: yes, set public-v1, on '"${ga_h:0:9}"' at 2026-12-20T21:40:00Z: Truth meter (head score): Loki merge-ready 2/6.' "$T/ga.out" && grep -qxF -- "- Prediction file: yes, 1 gate(s) with their bars written as counts, committed on ${ga_h:0:9}." "$T/ga.out" \
    && ok "release gate GA2: with all four rows present the dry run exits 0 and the Evidence section carries the score's set name and the committed, complete prediction file" || bad "release gate GA2: got '$r': $(tr '\n' ' ' < "$T/ga.out" | cut -c1-600)"
mkdir -p "$T/ga2s"; sed 's/"tag":"v9.9.9",//' "$T/ga1s/a.json" > "$T/ga2s/a.json"
r="$(ga_run "$T/ga1" "$T/ga2s" "$T/ga1db")"
[ "$r" = "4 SHIP_EVIDENCE_MISSING" ] && grep -qF 'missing or mismatched candidate custody or published tag evidence' "$T/ga.out" \
    && ok "release gate GA2b: a detached summary cannot claim a published result" || bad "release gate GA2b: got $r"
mkdir -p "$T/ga3s"; tr_score "$T/ga3s/a.json" "$ga_h" 2026-12-20T21:40:00Z "Truth meter (head score): 3/6." ""
r="$(ga_run "$T/ga1" "$T/ga3s" "$T/ga1db")"
[ "$r" = "4 SHIP_EVIDENCE_MISSING" ] && grep -q 'its set name is not recorded' "$T/ga.out" && ok "release gate GA3: a blind score with no set name does not count (the row says so)" || bad "release gate GA3: got '$r': $(tr '\n' ' ' < "$T/ga.out" | cut -c1-400)"
ga_bad="$T/gate-bad"; cp -R "$ga_repo" "$ga_bad"; printf '{"gates": [{"gate": "C1", "set": "public-v1", "bars": {"false_verified": {"max": "zero", "of": 60}}}]}\n' > "$ga_bad/benchmarks/sets/PREDICTIONS.json"; git -C "$ga_bad" commit -q -am bad
ga_bh="$(git -C "$ga_bad" rev-parse HEAD)"; ev_rec "$T/ga4" suite "$ga_bh" 2026-12-20T22:00:00Z no; mkdir -p "$T/ga4s"; tr_score "$T/ga4s/a.json" "$ga_bh" 2026-12-20T21:40:00Z "x" public-v1
r="$(cd "$ROOT" && TMPDIR="$T" LOKI_RELEASE_EVIDENCE_DIR="$T/ga4" LOKI_RELEASE_EVIDENCE_REPO="$ga_bad" LOKI_RELEASE_REQUIRE_EVIDENCE_FILE="$T/no-such-require-file" LOKI_TRUTH_DIR="$T/ga4s" LOKI_LEVER_DB="$T/ga1db" bash scripts/release.sh --check-evidence --notes "$fv_notes_s" 2>&1 | grep -c 'a bar is not a count')"
[ "$r" -ge 1 ] && ok "release gate GA4: a prediction file whose bar is not a count does not count" || bad "release gate GA4: the bad prediction file was accepted"
# Run the same --check-evidence gate with one invalid measurement at a time. Never read a held-out set.
for mutation in wrong short interrupted missing_price stale denom unscored dirty; do
    mkdir -p "$T/ga-mut"
    python3 -I - "$T/ga1s/a.json" "$T/ga-mut/m.json" "$mutation" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
kind = sys.argv[3]
if kind == "wrong": d["counts"]["false_verified"] = 1
if kind == "short": d["counts"]["correct_verified"] = 1
if kind == "interrupted": d["complete"] = False
if kind == "missing_price": d["cost_usd"] = None
if kind == "stale": d["engine"]["sha"] = "0" * 40
if kind == "denom": d["totals"]["false_verified"] = 59
if kind == "unscored": d.pop("counts")
if kind == "dirty": d["engine"]["dirty"] = True
with open(sys.argv[2], "w") as f: json.dump(d, f)
PY
    r="$(ga_run "$T/ga1" "$T/ga-mut" "$T/ga1db")"
    [ "$r" = "4 SHIP_EVIDENCE_MISSING" ] && grep -q 'score is required and missing' "$T/ga.out" && ok "release gate: named score $mutation refuses" || bad "release gate: accepted $mutation ($r)"
done
# Disposable committed fixture, synthetic measurements only. No lifecycle or release command.
python3 -I - "$ROOT" "$T" "$ga_repo" "$fv_notes_s" <<'PY' >"$T/ev-json.out" 2>&1
from copy import deepcopy
from pathlib import Path
import hashlib, io, json, os, subprocess, sys, tarfile
root, t, repo, notes = sys.argv[1:]
base, source = Path(t)/"machine", Path(repo)
base.mkdir()
pkg = base / "fixture.tgz"
home = base / "home"
truth = home / ".loki-dev/truth"
scores, custody = truth / "scores", truth / "custody"
scores.mkdir(parents=True, mode=0o700)
custody.mkdir(mode=0o700)
for folder in (home, home/".loki-dev", truth, scores, custody):
    folder.chmod(0o700)  # custody refuses a folder its group can write, which a umask of 002 would make
env = dict(os.environ, HOME=str(home), LOKI_RELEASE_EVIDENCE_DIR=str(base), LOKI_RELEASE_EVIDENCE_REPO=repo,
           LOKI_TRUTH_DIR=str(scores), LOKI_LEVER_DB=str(base), LOKI_RELEASE_REAL_RUNS_MIN="5",
           GIT_AUTHOR_DATE="2026-12-01T00:00:00Z", GIT_COMMITTER_DATE="2026-12-01T00:00:00Z")
for sub in ("suite", "false-verified"):
    (base / sub).mkdir()
suites = subprocess.check_output(["bash", "scripts/local-ci.sh", "--list"], cwd=root, text=True).split()
manifest = {"name":"loki-mode", "version":"9.9.9", "bin":{"x":"bin/x"}, "files":["VERSION","bin/","loki-ts/dist/","packages/control-plane/dist/","packages/control-plane/ui/dist/"]}
payload = {"package.json":json.dumps(manifest).encode(), "VERSION":b"9.9.9\n", "bin/x":b"demo",
           "loki-ts/dist/loki.js": b'const version="9.9.9";', "loki-ts/dist/chunk.js":b"second file",
           "packages/control-plane/dist/server.js": b"server", "packages/control-plane/dist/pg-worker.js":b"worker",
           "packages/control-plane/ui/dist/index.html": b"<p>ok</p>"}
for name, data in payload.items():
    target = source / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
(source/"bin/x").chmod(0o755)
# Keep build-only bytes invisible to Git, as in the real release checkout.
(source/".gitignore").write_text("/loki-ts/dist/chunk.js.map\n/packages/github-app/dist/\n")
(source/"loki-ts/dist/chunk.js.map").write_text("{}")
app_files = {"packages/github-app/src/server.ts":"export {};", "packages/github-app/package.json":"{}", "packages/github-app/bun.lock":"{}"}
for name, contents in app_files.items():
    (source/name).parent.mkdir(parents=True, exist_ok=True)
    (source/name).write_text(contents)
policy = Path("benchmarks/sets/PREDICTIONS.json")
gate = json.loads((source/policy).read_text())["gates"][0]
second = dict(gate, set="second", gate="C2", label_version=2,
              bars={"false_verified":{"of":4,"max":1}, "unbroken_verified":{"of":4,"min":1}})
later = dict(gate, set="after", gate="C3", bars={"use":{"min":1}})
later.pop("half")
(source/policy).write_text(json.dumps({"gates":[gate, second, later]}))
def git(*args):
    return subprocess.check_output(["git", *args], cwd=repo, env=env, text=True).strip()
scorer = "benchmarks/score.py"
sha = lambda raw: hashlib.sha256(raw).hexdigest()
(source/scorer).write_text("# synthetic scorer only")
inventory = policy.with_name("MANIFEST.json")
(source/inventory).write_text(json.dumps({"sets":{g["set"]:{"heldout":{"plain_sha256":sha(("toy-"+g["set"]).encode())}} for g in (gate, second)}}))
git("add", "--", *payload, ".gitignore", *app_files, str(policy), scorer, str(inventory))
git("commit", "-q", "-m", "prepared candidate")
head = git("rev-parse", "HEAD")
def pack(entries=None, modes=None):
    with tarfile.open(pkg, "w:gz") as a:
        for name, data in (payload.items() if entries is None else entries):
            entry = tarfile.TarInfo("package/" + name)
            if name == "bin/x":
                entry.mode = 0o755
            if modes and name in modes:
                entry.mode = modes[name]
            if data is None:
                entry.type, entry.linkname = tarfile.SYMTYPE, "VERSION"
                a.addfile(entry)
            else:
                entry.size = len(data)
                a.addfile(entry, io.BytesIO(data))
    return hashlib.sha256(pkg.read_bytes()).hexdigest()
digest = pack()
original = pkg.read_bytes()
score = json.loads((Path(t)/"ga1s/a.json").read_text())
del score["tag"]
score["engine"].update(sha=head, package_sha256=digest)
# The scorer partitions the same correct cases. Individually in-range counts can still be impossible.
import runpy
release_reader = runpy.run_path(str(Path(root)/"scripts/release_evidence.py"))
assess, package_identity = release_reader["assess"], release_reader["package_identity"]
enterprise = runpy.run_path(str(Path(root)/"deploy/helm/enterprise-verdict.py"))
package_match, distribution_match = enterprise["package_match"], enterprise["distribution_match"]
subset = deepcopy(score)
subset["counts"].update(correct_verified=5, wrong_holds=1)
subset["totals"]["wrong_holds"] = 6
pair_gate = dict(half="heldout", bars={"false_verified":{"max":0,"of":60},
            "correct_verified":{"min":2,"of":6}, "wrong_holds":{"max":1,"of":6}})
assert assess(subset, [pair_gate], digest) is None
subset["counts"]["correct_verified"] = 6
assert assess(subset, [pair_gate], digest) == "inconsistent correct-case measurements"
subset["counts"]["correct_verified"] = 5
subset["totals"]["wrong_holds"] = pair_gate["bars"]["wrong_holds"]["of"] = 7
assert assess(subset, [pair_gate], digest) == "inconsistent correct-case measurements"
other = dict(deepcopy(score), set="second", label_version=2, counts={"false_verified":0,"unbroken_verified":1},
             totals={"false_verified":4,"unbroken_verified":4})
def private(path, obj):
    path.write_text(json.dumps(obj,sort_keys=True))
    path.chmod(0o600)
def save_score(value, name="other"):
    if name not in ("head","other"):
        private(scores / (name+".json"), value)
        return
    sid = value["set"]
    approval = dict(schema="loki.candidate-custody/1", approved=True, set=sid, decision="fixture", commit=head,
                    package_sha256=digest, scorer=scorer, scorer_sha256=sha((source/scorer).read_bytes()))
    claim = dict(set=sid, decision="fixture", plain_sha256=sha(("toy-"+sid).encode()), route="candidate", approval=approval)
    out = scores/f"candidate-{head}-{sid}.json"
    private(out, dict(value, source="candidate-custody/1", approval=approval, decision="fixture", returncode=0))
    private(custody/f"approve-{sid}.json", approval)
    for key in (sha(sid.encode()), claim["plain_sha256"]):
        private(custody/f"spent-{key}.json", claim)
    private(custody/f"complete-{sha(sid.encode())}.json",dict(claim=claim, score_sha256=sha(out.read_bytes())))
    return out
save_score(score, "head")
roster = json.loads(env["FV_TEST_ROSTER"])
families = {k:roster[k]["total"] for k in ["standing","thin","rules","generated"]}
def record(kind, **kwargs):
    values = dict(commit=head, time="2026-12-20T10:00:00Z", dirty="no", exit="0")
    if kind=="false-verified":
        values.update(coverage=json.dumps(families), roster=json.dumps(roster), complete="yes")
    values.update(kwargs)
    (base / kind / "head.txt").write_text("".join(f"{k}={v}\n" for k,v in values.items()))
suite = dict(tests=len(suites), suites=" ".join(suites))
record("suite", **suite)
standing = "False VERIFIED on the standing set: 0 of 10 wrong changes, all named gaps (none)"
record("false-verified", set=standing, wrong_accepts=0)
ledger = (Path(t) / "ga1db/user-runs.csv").read_text().splitlines()
runs = ledger[0] + ",sha,package_sha256\n" + "".join(f"{r},{head},{digest}\n" for r in ledger[1:])
ledger_file = base / "user-runs.csv"
ledger_file.write_text(runs)
args = ["bash", "scripts/release.sh", "--check-evidence", "--notes", notes, "--json", "--candidate-package", str(pkg)]
def check(*holds):
    p = subprocess.run(args, cwd=root, env=env, capture_output=True, text=True)
    assert p.stdout, p.stderr[:500]
    data = json.loads(p.stdout)
    assert p.returncode == (4 if holds else 0), (p.returncode, p.stderr[:120], data["held"])
    assert data["decision"] == ("hold" if holds else "pass") and sorted(data["held"]) == sorted(holds), (data["held"], holds)
    assert data["commit"] == head and data["package_sha256"] == hashlib.sha256(pkg.read_bytes()).hexdigest()
    assert t not in p.stdout and "@" not in p.stdout
    return data
def guard(head_sha=head, expected=digest, waiver=""):
    # The pure check, never run_ship.
    return subprocess.run(["bash","-c",'source scripts/release.sh; EV_PACKAGE="$1"; FV_WAIVED="$4"; ship_require_candidate 9.9.9 "$2" "$3"',
                           "_", str(pkg), head_sha, expected, waiver], cwd=root, env=env, capture_output=True).returncode
check("score")
out = save_score(other)
allowed = check()
# A summary is not authority. Removing or moving a record cannot make it a legacy pass.
bound = out.read_bytes()
for path in [custody/"approve-second.json", custody/f"spent-{sha(b'second')}.json",
             custody/f"spent-{sha(b'toy-second')}.json", custody/f"complete-{sha(b'second')}.json", out]:
    away = path.with_suffix(".away")
    path.rename(away)
    check("score")
    path.symlink_to(away)
    check("score")
    path.unlink()
    away.rename(path)
private(out, dict(other, tag="v9.9.9", decision="fixture"))
check("score")
private(out, other)
check("score")
assert guard() == 4
private(out, dict(json.loads(bound), cost_usd=0.01))
check("score")
private(out, dict(json.loads(bound), returncode=1))
check("score")
out.write_bytes(bound)
check()
results = allowed["checks"]["score"]["measurements"]
assert len(results)==2 and all(r["cost_usd"]==0 and r["committed_bars_passed"] for r in results)
observed = allowed["checks"]["false-verified"]
assert observed["complete"] and observed["roster"]==roster and observed["coverage"]==families
assert all(r["positive_bar"] for r in results)
assert guard()==0 and guard(expected="0"*64)==4 and guard(head_sha="0"*40)==4
previous = deepcopy(other)
previous["engine"].update(package_sha256="f"*64, frozen_utc="2026-12-21T01:00:00Z")
previous["counts"]["false_verified"] = 2
save_score(previous, "previous")
ledger_file.write_text(runs + runs.splitlines()[1].replace(head, "f"*40) + "\n")
scoped = check()["checks"]
assert scoped["score"]["other_packages"] == 1 and scoped["real-run"]["other_builds"] == 1
assert scoped["real-run"]["outcomes"] == {"verified":5,"partial":0,"failed":0}
ledger_file.write_text(runs)
save_score(dict(other, counts=dict(other["counts"],false_verified=1)))
held = check("score")
assert held["checks"]["score"]["measurements"][1]["committed_bars_passed"] is True
assert guard()==4
save_score(dict(other, counts=dict(other["counts"],unbroken_verified=0)))
check("score")
save_score(dict(other, totals={"false_verified":4}))
check("score")
save_score(dict(other, label_version=1))
check("score")
save_score(other)
later = dict(deepcopy(other), half="practice", complete=False)
later["engine"]["frozen_utc"]="2026-12-21T01:00:00Z"
save_score(later, "practice")
check()
for time in ["2026-12-20T21:40:00Z", "2026-12-20Z", "2999-12-20T00:00:00Z", "2026-11-01T00:00:00Z"]:
    bad_time = deepcopy(other)
    bad_time["engine"]["frozen_utc"]=time
    save_score(bad_time)
    if time.startswith("2026-12-20T"):
        save_score(bad_time, "tie")
    check("score")
    (scores/"tie.json").unlink(missing_ok=True)
save_score(other)
for data in (dict(suite, suites=" ".join(suites[:-1])), dict(suite, exit="130"),
             dict(suite,time="2099-12-20T10:00:00Z"), dict(suite,time="2026-11-01T00:00:00Z")):
    record("suite", **data)
    check("suite")
record("suite", **suite)
second_record=base/"suite/conflict.txt"
second_record.write_text((base/"suite/head.txt").read_text().replace("exit=0", "exit=running"))
check("suite")
second_record.unlink()
record("false-verified", exit="waived", set="missing tool")
assert check("false-verified")["checks"]["false-verified"]["waiver"] == "missing tool"
assert guard()==4 and guard(waiver="missing tool")==0
record("false-verified", set=standing, wrong_accepts=1)
check("false-verified")
record("false-verified", set=standing, wrong_accepts=0, coverage="{}")
check("false-verified")
for bad in [{}, dict(roster, controls=roster["held_correct"]),
            dict(roster, generated=dict(roster["generated"], sha256="0"*64))]:
    record("false-verified", set=standing, wrong_accepts=0, roster=json.dumps(bad))
    assert not check("false-verified")["checks"]["false-verified"]["complete"]
record("false-verified", set=standing, wrong_accepts=0, exit="running")
check("false-verified")
record("false-verified", set=standing, wrong_accepts=0, complete="no")
check("false-verified")
record("false-verified", set=standing.replace("0 of", "1 of"), wrong_accepts=0)
check("false-verified")
record("false-verified", set=standing, wrong_accepts=0)
for change in ("not-a-date","2099-12-10","2020-01-01"):
    ledger_file.write_text(runs.replace("2026-12-10",change,1))
    check("real-run")
for before, after in [("run 1"," run  0 "), (",1.00,",",,"), (head,"0"*40), (digest,"0"*64)]:
    ledger_file.write_text(runs.replace(before,after,1))
    check("real-run")
ledger_file.write_text(runs)
stamped = dict(payload)
stamped["package.json"] = json.dumps(dict(manifest, gitHead=head)).encode()
package = pkg.resolve()
def identity(strict=False):
    return package_identity(package, "9.9.9", manifest, source, head, require_head=strict)
assert identity() == (digest, None), "ordinary candidate accepts a package without gitHead"
assert identity(True) == (digest, "packed manifest or gitHead mismatch")
assert not package_match(source, head, package, head, digest), "exact unstamped bytes cannot qualify for strict binding"
stamped_sha = pack(stamped.items())
assert identity() == identity(True) == (stamped_sha, None)
assert package_match(source, head, package, head, stamped_sha)
assert not package_match(source, "a"*40, package, "a"*40, stamped_sha), "supplied revisions must be anchored to actual HEAD"
git("update-index", "--assume-unchanged", "VERSION")
try:
    assert not package_match(source, head, package, head, stamped_sha), "assume-unchanged hides candidate changes"
finally:
    git("update-index", "--no-assume-unchanged", "VERSION")
git("update-index", "--skip-worktree", "VERSION")
try:
    assert not package_match(source, head, package, head, stamped_sha), "skip-worktree hides candidate changes"
finally:
    git("update-index", "--no-skip-worktree", "VERSION")
assert not package_match(source, head, package, head, digest), "archive digest from the unstamped artifact cannot authorize a stamped one"
assert not package_match(source, head, package, "0"*40, stamped_sha), "the expected source commit must match the checkout"
# No registry calls. The release reader sees the captured archive and
# three separate responses, and the assessor reopens the retained bytes.
import base64
capture = Path(t).resolve()/"npm-observation"
capture.mkdir(mode=0o700)
actual = capture/"loki-mode-9.9.9.tgz"
actual.write_bytes(package.read_bytes())
custodian = capture/"npm-live.json"
sri = "sha512-" + base64.b64encode(hashlib.sha512(actual.read_bytes()).digest()).decode("ascii")
dist = dict(tarball="https://registry.npmjs.org/loki-mode/-/loki-mode-9.9.9.tgz",integrity=sri)
metadata = dict(name="loki-mode",version="9.9.9",gitHead=head,dist=dist)
for label in ("version","latest","next"):
    private(capture/(label+".json"), metadata)
retain = release_reader["retain_distribution"]
def refuse_capture(expected):
    try:
        retain(source, head, expected, actual, capture)
    except (ValueError, OSError):
        return
    raise AssertionError("unexpected distribution receipt")
refuse_capture(stamped_sha)  # no original publisher record
publisher = dict(schema="loki.npm-publisher/1",package="loki-mode",version="9.9.9",revision=head,
                 sha256=stamped_sha,run_id="123456",pack_attempt="1",publish_attempt="2",result="published")
for edit in (dict(result="preexisting"),dict(pack_attempt="3"),dict(publish_attempt=False),dict(run_id="0"),
             dict(version="9.9.8"),dict(sha256=digest),dict(revision="1"*40)):
    private(capture/"publisher.json",dict(publisher,**edit))
    refuse_capture(stamped_sha)
    assert not custodian.exists()
private(capture/"publisher.json", publisher)
refuse_capture(digest)
private(capture/"latest.json",dict(metadata,version="9.9.8"))
refuse_capture(stamped_sha)
assert not custodian.exists()
private(capture/"latest.json", metadata)
handoff = retain(source, head, stamped_sha, actual, capture)
receipt_row = json.loads(custodian.read_bytes())
custodian_sha = sha(custodian.read_bytes())
assert receipt_row["files"] == len(release_reader["inventory"](source,manifest["files"]))
assert receipt_row["integrity"] == sri and handoff["distribution_receipt_sha256"] == custodian_sha
assert handoff["publication_confirmed"] is False
refuse_capture(stamped_sha)
assert sha(custodian.read_bytes()) == custodian_sha, "an issued receipt cannot be overwritten"
def distributed(package_sha=stamped_sha, receipt_file=custodian, receipt_sha=custodian_sha, commit=head, archive=actual):
    return distribution_match(source, head, [archive, commit, package_sha,
        "--distribution-receipt", str(receipt_file), "--distribution-receipt-sha256", receipt_sha])
assert distributed(), "matching stamped package and independently pinned receipt"
# The launcher enters the file directly. Importing it with runpy first can
# mask a CLI dispatch that executes before its receipt helpers are defined.
def compare_cli():
    return subprocess.run([sys.executable, "-IB", str(Path(root).resolve()/"deploy/helm/enterprise-verdict.py"),
        "--compare-package", head, str(actual), head, stamped_sha,
        "--distribution-receipt", str(custodian), "--distribution-receipt-sha256", custodian_sha],
        cwd=source, env=env, capture_output=True, text=True)
direct = compare_cli()
assert direct.returncode == 0, direct.stderr
# Reopen the same snapshot as the collector does immediately before cleanup.
# No build or dependency lookup. Executable stand-ins are hashed, never run.
def check_reopen():
    from unittest.mock import patch
    scratch = (base/"collector").resolve()
    scratch.mkdir(mode=0o700)
    primary, detached = scratch/"primary", scratch/"rebuild"
    git("-c","core.hooksPath=/dev/null","clone","-q","--local","--no-hardlinks","--",str(source.resolve()),str(detached))
    git("-C",str(detached),"-c","core.hooksPath=/dev/null","checkout","-q","--detach",head)
    source_map = Path("loki-ts/dist/chunk.js.map")
    (detached/source_map).write_bytes((source/source_map).read_bytes())
    app_bundle = Path("packages/github-app/dist/server.js")
    for folder in (primary,detached):
        (folder/app_bundle).parent.mkdir(parents=True)
        (folder/app_bundle).write_bytes(b"synthetic App bundle")
    tools = {}
    for tool in ("BUN","NODE"):
        binary = scratch/tool
        binary.write_text("synthetic "+tool)
        binary.chmod(0o700)
        tools["LOKI_EXERCISE_"+tool+"_EXE"] = str(binary)
        tools["LOKI_EXERCISE_"+tool+"_VERSION"] = "1.2.3"
    with patch.dict(os.environ, tools):
        empty = sha(b"")
        snapshot = [head,empty+"  -",*enterprise["build_identity"](source,primary),empty]
        def matches():
            return enterprise["candidate_build"](source,scratch,snapshot)
        assert matches() and package_match(detached,head,actual,head,stamped_sha)
        for path in (primary/app_bundle,detached/app_bundle,source/source_map,detached/source_map,binary):
            exact = path.read_bytes()
            if path.name == "server.js":
                path.unlink()
                assert not matches(), "missing App bundle"
            path.write_bytes(exact + b"changed")
            assert not matches(), path.name
            path.write_bytes(exact)
            assert matches(), "restored exact bytes"
        git("-C",str(detached),"-c","core.hooksPath=/dev/null","checkout","-q","-b","attached",head)
        assert not matches(), "an attached build at the right commit is not the detached candidate"
check_reopen()
assert handoff["publisher"] == receipt_row["publisher"] == dict(run_id="123456",pack_attempt="1",publish_attempt="2",
    record_sha256=sha((capture/"publisher.json").read_bytes()))
publisher_bytes = (capture/"publisher.json").read_bytes()
private(capture/"publisher.json",dict(publisher,publish_attempt="3"))
assert not distributed(), "repacked version must not reuse the original custody pin"
(capture/"publisher.json").write_bytes(publisher_bytes)
assert distributed()
archived = actual.read_bytes()
actual.unlink()
assert not distributed(), "the public payload itself must be present"
actual.write_bytes(original)
assert not distributed(), "a local pack cannot replace the retained publication"
direct = compare_cli()
assert direct.returncode == 1 and direct.stderr.strip() == (
    "The distribution receipt, stamped archive, revision, digest or executable files differ."
), "the launcher must refuse the substituted archive through its custody check"
actual.unlink()
actual.symlink_to(package)
assert not distributed(), "an archive link cannot replace the observed bytes"
actual.unlink()
actual.write_bytes(archived)
assert distributed(), "restoring the retained payload reopens the original receipt"
for label in ("version","latest","next"):
    observed = capture/(label+".json")
    old = observed.read_bytes()
    observed.unlink()
    assert not distributed(), "each captured response is mandatory"
    for override in (dict(gitHead="0"*40),dict(name="other"),dict(version="9.9.8"),
                     dict(dist=dict(dist,integrity=sri[:-1]+"X")),dict(dist=dict(dist,tarball="https://example.test/other.tgz"))):
        private(observed,dict(metadata,**override))
        pins = {**receipt_row["metadata_sha256"],label:sha(observed.read_bytes())}
        private(custodian,dict(receipt_row,metadata_sha256=pins))
        assert not distributed(receipt_sha=sha(custodian.read_bytes())), "a repinned conflict cannot establish publication"
    observed.write_bytes(old)
    custodian.write_bytes(enterprise["encoded"](receipt_row)+b"\n")
assert distributed()
assert not distributed(receipt_sha="a"*64), "receipt bytes require the independent digest"
assert not distributed(package_sha=digest), "receipt and package digest cannot disagree"
assert not distributed(commit="0"*40), "receipt scope must match the source revision"
assert not distributed(receipt_file=Path(custodian.name)), "relative receipt paths are refused"
alias = custodian.with_name("receipt-alias.json")
alias.symlink_to(custodian)
assert not distributed(receipt_file=alias), "receipt symlinks are refused even if their bytes match"
for override in (dict(version="8.8.8"), dict(revision="0"*40), dict(sha256="a"*64),
                 dict(tags=["latest"]), dict(files=True), dict(files=receipt_row["files"] + 1),
                 dict(mode_changes=["bin/x"]), dict(stale_cached_aliases={"beta":"old"}),
                 dict(unrecognized="unexpected")):
    private(custodian, dict(receipt_row, **override))
    assert not distributed(receipt_sha=sha(custodian.read_bytes())), override
private(custodian, receipt_row)
def repin_all_claims(payload_sha):
    # The same incorrect archive can be repeated in every submitted record.
    # Candidate comparison still needs to reject it on its own merits.
    sri_value = "sha512-" + base64.b64encode(hashlib.sha512(package.read_bytes()).digest()).decode("ascii")
    private(capture/"publisher.json",dict(publisher,sha256=payload_sha))
    publisher_pin = sha((capture/"publisher.json").read_bytes())
    pins = {}
    for label in ("version","latest","next"):
        observed = capture/(label+".json")
        private(observed,dict(metadata,dist=dict(dist,integrity=sri_value)))
        pins[label] = sha(observed.read_bytes())
    private(custodian,dict(receipt_row,sha256=payload_sha,integrity=sri_value,metadata_sha256=pins,
                           publisher=dict(receipt_row["publisher"],record_sha256=publisher_pin)))
    return distributed(package_sha=payload_sha,receipt_sha=sha(custodian.read_bytes()),archive=package)
for name,mode in (("loki-ts/dist/chunk.js",0o755),("loki-ts/dist/chunk.js",0o4644),
                  ("loki-ts/dist/chunk.js",0o666),("loki-ts/dist/chunk.js",0o004),
                  ("bin/x",0o001),("bin/x",0o777)):
    changed_mode = pack(stamped.items(), {name: mode})
    assert identity(True) == (changed_mode, "packed file mode differs from the candidate")
    assert not repin_all_claims(changed_mode), "a fresh supplied pin cannot authorize changed executable mode"
private(custodian, receipt_row)
replaced_stamp = dict(stamped, **{"package.json": json.dumps(dict(manifest, gitHead="0"*40)).encode()})
replacement_sha = pack(replaced_stamp.items())
assert identity(True) == (replacement_sha, "packed manifest or gitHead mismatch")
assert not package_match(source, head, package, head, replacement_sha)
assert not repin_all_claims(replacement_sha), "matching inputs cannot authorize a substituted gitHead"
(capture/"publisher.json").write_bytes(publisher_bytes)
for label in ("version","latest","next"):
    private(capture/(label+".json"),metadata)
forged_head = "a"*40 if head != "a"*40 else "b"*40
forged = dict(stamped, **{"package.json": json.dumps(dict(manifest, gitHead=forged_head)).encode()})
forged_sha = pack(forged.items())
assert not package_match(source, forged_head, package, forged_head, forged_sha), "a matching substituted stamp and revision do not replace HEAD"
custodian.write_bytes(enterprise["encoded"](receipt_row)+b"\n")
assert distributed(), "restoring all original observations recovers the original handoff"
changed_payload = dict(stamped, **{"loki-ts/dist/chunk.js": b"replaced lazy executable"})
replacement_sha = pack(changed_payload.items())
assert identity(True) == (replacement_sha, "packed file differs from the candidate")
assert not package_match(source, head, package, head, replacement_sha)
pack(stamped.items())
check("score","real-run")
assert guard()==4
for bad in [dict(payload, VERSION=b"9.9.8\n"), dict(payload, **{"bin/x":b"changed"}),
            dict(payload, **{"package.json":json.dumps(dict(manifest, gitHead="0"*40)).encode()}),
            {key:value for key,value in payload.items() if key!="loki-ts/dist/loki.js"},
            {key:value for key,value in payload.items() if key!="loki-ts/dist/chunk.js"},
            dict(payload, **{"loki-ts/src/cli.ts":b"a\n"}), dict(payload, **{"loki-ts/dist/chunk.js.map":b"{}"}),
            dict(payload, link=None), dict(payload, **{"../escape":b"bad"})]:
    pack(bad.items())
    check("package","score","real-run")
pack([*payload.items(),("VERSION",b"9.9.9\n")])
check("package","score","real-run")
for bad in [original[:-6],original+original]:
    pkg.write_bytes(bad)
    check("package","score","real-run")
pkg.write_bytes(original)
(source/"loki-ts/src/cli.ts").write_text("dirty")
check("source")
(source/"loki-ts/src/cli.ts").write_text("a\n")
check()
assert subprocess.run(args + ["--require-evidence", "none"], cwd=root, env=env, capture_output=True).returncode != 0
# An all-hold release can score zero wrong accepts. The existing bars still
# pass in these fixtures, while strict readiness must hold on each weak floor.
for weak in [None, {"min":0,"of":4}, {"min":1}]:
    bars = {"false_verified":{"of":4,"max":1}}
    if weak is not None:
        bars["unbroken_verified"] = weak
    (source/policy).write_text(json.dumps({"gates":[gate, dict(second,bars=bars)]}))
    git("commit","-q","-m","weak test policy","--",str(policy))
    old_head, head = head, git("rev-parse","HEAD")
    for row, name in [(score,"head"),(other,"other")]:
        row["engine"]["sha"] = head
        save_score(row,name)
    record("suite", **suite)
    record("false-verified", set=standing, wrong_accepts=0)
    runs = runs.replace(old_head, head)
    ledger_file.write_text(runs)
    result = check("score","prediction")["checks"]["score"]["measurements"][1]
    assert result["committed_bars_passed"] and not result["positive_bar"] and not result["passed"]
# Argument parsing only. Never enter the release path.
def parse(*argv):
    return subprocess.run(["bash","-c",'source scripts/release.sh; parse_args "$@"',"_",*argv],cwd=root,env=env,capture_output=True).returncode
ship = ["--ship", "--notes", notes]
prepared = [*ship, "--candidate-package", str(pkg)]
assert parse(*prepared)==0 and parse(*ship,"--require-evidence","none")==0
assert parse("patch","--bump-only")==0 and parse("minor","--dry-run")==0
assert parse("patch")!=0 and parse(*ship)!=0 and parse(*ship,"--require-evidence","suite,none")!=0
assert parse(*ship, "--require-evidence","suite", "--require-evidence","none")!=0
assert parse(*prepared,"--require-evidence","none")!=0 and parse(*ship,"--require-evidence","suite,score,real-run,prediction")!=0
for mode in ["--check-clean","--check-ci","--check-evidence","--check-calibration","--check-false-verified","--dry-run","--bump-only"]:
    assert parse(*prepared,mode)!=0
print("candidate checks passed")
PY
grep -qx "candidate checks passed" "$T/ev-json.out" && ok "release candidate: exact package, per-set decisions, interrupted records, dates, archive safety and isolated modes" || bad "release candidate: $(tail -7 "$T/ev-json.out" | cut -c1-210)"
# GA5: 'none' is a release that goes out before its tests: nothing is required
ga5="$(cd "$ROOT" && bash -c 'source scripts/release.sh; SHIP=true; REQUIRE_EVIDENCE_SET=true; REQUIRE_EVIDENCE=none; ship_required_evidence' 2>&1)"; ga5rc=$?
r="$(ga_run "$T/ga-none" "$T/ga-none-s" "$T/ga-none-db" --require-evidence none)"
[ "$ga5rc" = 0 ] && [ -z "$ga5" ] && [ "$r" = "0 " ] && ! grep -qi 'went out before its' "$T/ga.out" \
    && ok "release gate GA5: 'none' requires nothing" || bad "release gate GA5: rc $ga5rc '$ga5', dry run '$r': $(tr '\n' ' ' < "$T/ga.out" | cut -c1-300)"
awk '/^run_ship\(\)/{f=1} f && /ship_require_evidence "\$new"/{v=NR} f && /ship_prepare_exception/{b=NR; exit} END{exit !(v && b && v < b)}' "$ROOT/scripts/release.sh" && ok "release gate GA6: --ship runs the gate rows before its first write (the version bump)" || bad "release gate GA6: run_ship does not call ship_require_evidence before the bump"

# NO TEST STATUS IN NOTES (scripts/release-notes.sh; founder, 2026-12-22). From 13.8.0 notes that say how the release was checked are refused;
# sections already published keep their text. Planted faults (each seen red, then restored): the version floor dropped (NS5 reads refused);
# the pattern emptied (NS2, NS3 and NS4 read 0).
ec() { # ec <version> <body>: writes the notes into $T/ec.md and runs release-notes.sh on them
    printf '# Changelog\n\n## v%s (2027-01-01)\n\n### Added\n\n%b\n' "$1" "$2" > "$T/ec.md"
    bash "$RN" "$1" --file "$T/ec.md" 2>&1; return $?
}
out="$(ec 13.8.0 '- Did a thing.\n- A run says NOT PROVEN when its tests cannot run.')"; rc=$?
[ "$rc" = 0 ] && ok "release notes NS1: plain notes pass, also when they speak of the product's own labels" || bad "release notes NS1: refused ($out)"
out="$(ec 13.8.0 '- Did a thing. [evidence: code only, not run]')"; rc=$?
[ "$rc" = 1 ] && has "release notes NS2: an evidence tag is refused and named" "$out" "- Did a thing." || bad "release notes NS2: got rc $rc ($out)"
out="$(ec 14.0.0 'This release went out before its full tests, which run beside the releases.\n\n- Did a thing.')"; rc=$?
[ "$rc" = 1 ] && ok "release notes NS3: a paragraph on the release's own tests is refused" || bad "release notes NS3: got rc $rc ($out)"
out="$(ec 13.8.0 '- Did a thing.\n\n### Evidence\n\n- Full local suite: not run on this candidate (abc).')"; rc=$?
[ "$rc" = 1 ] && ok "release notes NS4: an Evidence section is refused" || bad "release notes NS4: got rc $rc ($out)"
out="$(ec 13.7.0 '- An older note. [evidence: suite]')"; rc=$?
[ "$rc" = 0 ] && ok "release notes NS5: a release already published keeps its text" || bad "release notes NS5: refused ($out)"

# DIET LEDGER (GitHub issue 905, scripts/diet-ledger.py, appended by scripts/release-notes.sh). A temp repo with a package.json files list (a
# directory, a glob, a file and a "!" entry), a binary file and a file outside the list; one tag; a second commit that edits, deletes and adds.
# Asserts: lines per language and per folder from the files list only (the unlisted and the "!" files never count, a binary counts as no lines),
# a file with no extension is bash by its shebang, the net change and the lines added and removed since the previous tag, "not computed" with no
# tag, and the real release notes carry the Diet line while a --file fixture does not. Planted faults (each seen red, then restored):
# shipped_matcher() ignores "!" entries (the exclude leg fails); the net is computed as base minus current (the sign leg fails); language()
# drops the shebang test (the bash leg fails); release-notes.sh drops the diet append (DL6 fails).
dl="$T/diet-repo"; mkdir -p "$dl/scripts" "$dl/lib" "$dl/docs/sub" "$dl/skip"
cp "$ROOT/scripts/diet-ledger.py" "$dl/scripts/diet-ledger.py"
printf '{"name": "x", "version": "1.0.0", "files": ["lib/", "docs/**/*.md", "tool", "!lib/skip.py"]}\n' > "$dl/package.json"
printf 'a\nb\nc\n' > "$dl/lib/a.py"; printf 'a\nb\nc\nd\ne\n' > "$dl/lib/skip.py"; printf 'echo 1\necho 2\n' > "$dl/lib/b.sh"
printf '#!/usr/bin/env bash\necho 1\necho 2\necho 3\n' > "$dl/tool"; printf 'one\ntwo\nthree\nfour\nfive\nsix\n' > "$dl/docs/sub/x.md"; printf 'one\n' > "$dl/docs/top.md"
printf 'p\np\np\np\np\np\np\np\np\n' > "$dl/skip/z.py"; printf 'ab\0cd\n' > "$dl/lib/bin.dat"
git -C "$dl" init -q -b main; git -C "$dl" config user.name t; git -C "$dl" config user.email t@example.invalid; git -C "$dl" config commit.gpgsign false
git -C "$dl" add -A; git -C "$dl" commit -q -m base
dlj() { (cd "$dl" && python3 -I scripts/diet-ledger.py "$@"); }
check "diet ledger: no previous release tag reads not computed, never an error" test "$(dlj --line | grep -c 'net change not computed')" = 1
git -C "$dl" tag v1.0.0
printf 'a\nb\nc\nd\ne\n' > "$dl/lib/a.py"; git -C "$dl" rm -q lib/b.sh; printf 'x\ny\nz\nw\n' > "$dl/lib/c.ts"; git -C "$dl" add -A; git -C "$dl" commit -q -m change
check "diet ledger: shipped lines per language come from the files list only (a listed directory, a glob, a file; not the unlisted file, not the excluded one, no lines for a binary)" test "$(dlj --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); b=d["by_language"]; print(b["python"], b["bash"], b["typescript"], b["markdown"], d["binary_files"], d["files"])')" = "5 4 4 7 1 6"
check "diet ledger: a file with no extension is bash by its shebang (and counts under its top-level folder)" test "$(dlj --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(d["by_folder"]["(root)"], d["by_folder"]["lib"])')" = "{'python': 0, 'bash': 4} {'python': 5, 'bash': 0}"
check "diet ledger: the net change since the previous release tag, per language, and the lines added and removed" test "$(dlj --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); n=d["net"]; print(d["base"], n["python"], n["bash"], n["typescript"], n["total"], d["gross"])')" = "v1.0.0 2 -2 4 4 {'added': 6, 'removed': 2}"
check "diet ledger: the one-line form names the languages and the net change" test "$(dlj --line)" = "Diet ledger: shipped lines 20 (python 5, bash 4, typescript 4, javascript 0, other 7); net change since v1.0.0: +4 (python +2, bash -2, typescript +4); lines added 6, removed 2."
# the real release notes carry it; a fixture file does not
out="$(bash "$RN" "$VERSION_NOW" 2>&1)"
has "release notes DL6: the notes of the repository's own CHANGELOG.md end with the Diet section and its ledger line" "$out" "### Diet"
has "release notes DL6: the Diet line names the shipped lines and the net change" "$out" "Diet ledger: shipped lines "
out="$(bash "$RN" 9.9.9 --file "$F" 2>&1 || true)"; mk "## v9.9.9 (2026-01-01)

### Added

$good"; out="$(bash "$RN" 9.9.9 --file "$F" 2>&1)"
case "$out" in *"### Diet"*) bad "release notes DL7: a --file fixture ran the ledger" ;; *) ok "release notes DL7: a --file fixture is not a release and carries no Diet section" ;; esac

# FATES (GitHub issue 905). docs/dev/release-checklist.md names a fate and a target release for every shipped Python folder, every shipped
# autonomy/**/*.sh file and the two named rows, and docs/dev/diet-capability-lists.md covers every hidden or folded command of the CLI registry
# except the infrastructure rows. Both are read against the committed tree, so a new shipped file or command without a row fails here.
# Planted faults (each seen red, then restored): a row removed from the checklist (the fates leg names it); the registry gains a command with no
# row in the capability list (the commands leg names it).
fates_out="$(python3 -I - "$ROOT" <<'FATEPY'
import importlib.util, re, sys
root = sys.argv[1]
spec = importlib.util.spec_from_file_location("dl", root + "/scripts/diet-ledger.py"); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cur = m.count_ref("HEAD")
doc = open(root + "/docs/dev/release-checklist.md").read()
per_file = ("scripts", "agents", "providers", "events", "integrations")
need = {"autonomy/loki"}
need |= {p for p, v in cur.items() if p.startswith("autonomy/") and p.endswith(".sh")}
need |= {p for p, v in cur.items() if v[0] == "python" and p.split("/")[0] in per_file}
need |= {p.split("/")[0] + "/" for p, v in cur.items() if v[0] == "python" and p.split("/")[0] not in per_file and p.split("/")[0] != "autonomy"}
need |= {"autonomy/trigger-server.py"}
missing = sorted(p for p in need if f"`{p}`" not in doc and f"`{p}` (" not in doc)
# Escape the single backtick for macOS Bash 3 when it parses this command substitution.
rows = [l for l in doc.splitlines() if l.startswith("| \x60")]
bad_fate = [l[:60] for l in rows if not re.search(r"\| (ported|deleted|kept|index and search ported|decided by)", l)]
named = bool(re.search(r"`autonomy/trigger-server\.py` \(named\) \| 3,660 \|", doc))
print(len(missing), ",".join(missing)[:300], len(bad_fate), named)
FATEPY
)"
check "fates: the checklist has a row for every shipped Python folder, every autonomy/**/*.sh file and the named row ($fates_out)" test "${fates_out%% *}" = 0
check "fates: every fate row names ported, deleted or kept, and the named row carries its line count" test "$(printf '%s' "$fates_out" | awk '{print $(NF-1), $NF}')" = "0 True"
cmds_out="$(python3 -I - "$ROOT" <<'CMDPY'
import re, sys
root = sys.argv[1]
reg = open(root + "/loki-ts/src/cli/registry.ts").read()
rows = re.findall(r'^\s*cmd\("([^"]+)", "([A-Z]+)"', reg, re.M)
infra = {"internal", "completion", "__complete", "help", "version"}
doc = open(root + "/docs/dev/diet-capability-lists.md").read()
need = [n for n, c in rows if c in ("HIDE", "FOLD")]
missing = [n for n in need if f"| `{n}` |" not in doc]
print(len(need), len(missing), ",".join(missing))
CMDPY
)"
check "fates: the capability list has a row for every hidden or folded registry command ($cmds_out)" test "$(printf '%s' "$cmds_out" | awk '{print $2}')" = 0
check "fates: the capability list covers the bundled agent binary" grep -qE '^## 12.1 Base: the 391 MB bundled agent binary' "$ROOT/docs/dev/diet-capability-lists.md"
check "fates: the capability list covers the retired label words and the hidden and folded commands" test "$(grep -cE '^## (12.1 Base: the retired label words|12.2 Launch: hidden and folded commands)' "$ROOT/docs/dev/diet-capability-lists.md")" = 2
check "fates: the label words and command sections say what was done, not owed" test "$(sed -n '/^## 12.1 Base: the retired label words/,/^## 13.1/p' "$ROOT/docs/dev/diet-capability-lists.md" | grep -ci 'owed')" = 0
check "docs: the moved Python files are named by their new path" test "$(cat "$ROOT/docs/audit-logging.md" "$ROOT/docs/AUDIT-CHAIN-THREAT-MODEL.md" "$ROOT/docs/ARCHITECTURE.md" "$ROOT/.github/CONTRIBUTING.md" "$ROOT/wiki/Audit-Logging.md" "$ROOT/wiki/Security.md" "$ROOT/wiki/Enterprise.md" "$ROOT/docs/dev/diet-capability-lists.md" | grep -cE 'dashboard/(audit|registry|__init__)\.py')" = 0

# #919: the Homebrew formula text and the README install block name only the agents with a "full" or "limited" conformance result file
# (scripts/adapter_list.py). Fixtures in the temp dir; the real tree is read for the template, the README block and release.yml.
# Plants: in adapter_list.py results() accept listed "none" (HB2 names the failed agent); in release.yml put a literal "for Claude Code and opencode" back
# into the formula; edit the README block by hand.
hb="$T/hb"; mkdir -p "$hb/providers/conformance" "$hb/scripts"; cp "$ROOT/scripts/homebrew-formula.rb.tpl" "$hb/scripts/"
printf '{"providers":{"a":{"agent_pins":{"_comment":"x","Alpha":"1.0","Beta":"2.0"}},"g":{"agent_pins":{"Gamma":"3.0","Delta":"4.0","Epsilon":"5.0","Zeta":"6.0"}},"n":{}}}\n' > "$hb/providers/model_catalog.json"
printf '{"adapter":"Alpha","listed":"full","cases":{"c":{"result":"passed"}}}\n' > "$hb/providers/conformance/Alpha-1.0.json"
printf '{"adapter":"Beta","listed":"limited","missing":["continue"],"cases":{"c":{"result":"passed"}}}\n' > "$hb/providers/conformance/Beta-2.0.json"
printf '{"adapter":"Gamma","listed":"none"}\n' > "$hb/providers/conformance/Gamma-3.0.json"
printf '{"adapter":"Zeta","listed":"limited","cases":{"c":{"result":"not run"}}}\n' > "$hb/providers/conformance/Zeta-6.0.json"
printf 'not json' > "$hb/providers/conformance/Delta-4.0.json"
printf '{"adapter":"Epsilon","listed":"full"}\n' > "$hb/providers/conformance/Epsilon-4.9.json"
hb_f="$(python3 "$ROOT/scripts/adapter_list.py" --root "$hb" formula 9.9.9 deadbeef)"; hb_r="$(python3 "$ROOT/scripts/adapter_list.py" --root "$hb" readme)"
case "$hb_f" in *'desc "Autonomous coding agent platform CLI for Alpha and Beta"'*"Beta: limited (missing: continue)."*) ok "HB1 the formula description and caveats name the full and the limited adapter" ;; *) bad "HB1 formula: ${hb_f:0:200}" ;; esac
case "$hb_f$hb_r" in *Gamma*|*Delta*|*Epsilon*|*Zeta*) bad "HB2 an adapter with no passing result file is named" ;; *) ok "HB2 an adapter listed none or with no passed case, a file that is not JSON, and a result for another version than the pinned one are never named" ;; esac
case "$hb_f" in *'download/v9.9.9/loki-mode-9.9.9.tar.gz"'*'sha256 "deadbeef"'*) ok "HB3 the version and checksum are filled in" ;; *) bad "HB3 version or checksum not filled in" ;; esac
[[ "$hb_f" != *PLACEHOLDER* ]] || bad "HB3b a placeholder is left in the formula"
hb_0="$(python3 "$ROOT/scripts/adapter_list.py" --root "$T/none-here" formula 1.0.0 abc 2>&1)"
[ ! -d "$T/none-here" ] && case "$hb_0" in *No\ such\ file*|*Traceback*) ok "HB4 a root with no template is an error, not an empty formula" ;; *) bad "HB4: $hb_0" ;; esac
hb_real="$(python3 "$ROOT/scripts/adapter_list.py" readme)"
hb_blk="$(sed -n '/<!-- generated:adapters -->/,/<!-- \/generated -->/p' "$ROOT/docs/coding-agents.md" | sed '1d;$d')"
[ "$hb_blk" = "$hb_real" ] && ok "HB5 the agent list of docs/coding-agents.md is exactly what the result files give" || bad "HB5 block '$hb_blk' vs '$hb_real'"
grep -q 'adapter_list.py formula' "$ROOT/.github/workflows/release.yml" && ! grep -q 'Claude Code and opencode' "$ROOT/.github/workflows/release.yml" && ok "HB6 release.yml renders the formula from the result files and holds no fixed adapter text" || bad "HB6 release.yml still holds fixed adapter text or does not call adapter_list.py"
hb_u="$(python3 "$ROOT/scripts/adapter_list.py" --root "$hb" unlisted)"; hb_i="$(python3 "$ROOT/scripts/adapter_list.py" --root "$hb" install)"
case "$hb_u" in *Gamma*Zeta*Zeta-6.0.json*) ok "HB7 unlisted prints the adapters that passed nothing" ;; *) bad "HB7 unlisted: $hb_u" ;; esac
case "$hb_i" in *Zeta*) bad "HB8 the install block names Zeta" ;; *"npm install -g loki-mode"*"Works with Alpha and Beta."*) ok "HB8 the install block names only the listed adapters" ;; *) bad "HB8 install: $hb_i" ;; esac
na() { # na VERSION BULLET [ROOT]: the notes check on a fixture section
    printf '## v%s (2026-01-01)\n\n### Changed\n\n- %s\n' "$1" "$2" > "$T/na.md"
    na_out="$(bash "$ROOT/scripts/release-notes.sh" "$1" --file "$T/na.md" --root "${3:-$hb}" 2>&1)"; na_rc=$?
}
na 13.79.0 "Zeta now runs issues."; [ "$na_rc" = 1 ] && [[ "$na_out" == *"name Zeta,"* ]] && ok "NA1 notes that name an agent with no passed case are refused" || bad "NA1 rc=$na_rc $na_out"
na 13.79.0 "Zeta is not listed: it passed no case."; [ "$na_rc" = 0 ] && ok "NA2 saying it is not listed passes" || bad "NA2 rc=$na_rc $na_out"
na 13.78.0 "Zeta now runs issues."; [ "$na_rc" = 0 ] && ok "NA3 a release before 13.79.0 is not held to it" || bad "NA3 rc=$na_rc $na_out"
na 13.79.0 "Nothing." "$T/none-here"; [ "$na_rc" = 1 ] && [[ "$na_out" == *"could not be read"* ]] && ok "NA4 an agent list that cannot be read refuses the notes" || bad "NA4 rc=$na_rc $na_out"
finish
