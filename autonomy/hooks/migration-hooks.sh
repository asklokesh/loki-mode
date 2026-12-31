#!/usr/bin/env bash
#===============================================================================
# Healing Hooks
#
# Deterministic shell-level enforcement for `loki heal`. These are NOT LLM
# calls: they are shell functions with binary pass/fail.
#
# Live caller: `loki heal --resume` (autonomy/loki cmd_heal) sources this file
# and runs hook_healing_phase_gate on a phase transition.
#
# Environment:
#   LOKI_CODEBASE_PATH    - Path to target codebase
#   LOKI_TEST_COMMAND     - Test command to run (auto-detected when unset)
#   LOKI_HEAL_MODE        - "true" inside a heal run (gates are no-ops otherwise)
#   LOKI_HEAL_PHASE       - Current healing phase
#===============================================================================

set -euo pipefail

# Auto-detect test command for the codebase
detect_test_command() {
    local codebase_path="${1:-.}"

    if [[ -n "${LOKI_TEST_COMMAND:-}" ]]; then
        echo "$LOKI_TEST_COMMAND"
        return
    fi

    # Detection priority
    if [[ -f "${codebase_path}/package.json" ]] && grep -q '"test"' "${codebase_path}/package.json" 2>/dev/null; then
        echo "cd '${codebase_path}' && npm test"
    elif [[ -f "${codebase_path}/pom.xml" ]]; then
        echo "cd '${codebase_path}' && mvn test -q"
    elif [[ -f "${codebase_path}/build.gradle" || -f "${codebase_path}/build.gradle.kts" ]]; then
        echo "cd '${codebase_path}' && ./gradlew test --quiet"
    elif [[ -f "${codebase_path}/Cargo.toml" ]]; then
        echo "cd '${codebase_path}' && cargo test --quiet"
    elif [[ -f "${codebase_path}/setup.py" || -f "${codebase_path}/pyproject.toml" ]]; then
        echo "cd '${codebase_path}' && python -m pytest -q"
    elif [[ -f "${codebase_path}/go.mod" ]]; then
        echo "cd '${codebase_path}' && go test ./..."
    elif [[ -d "${codebase_path}/tests" ]]; then
        echo "cd '${codebase_path}' && python -m pytest tests/ -q"
    else
        # No framework detected and LOKI_TEST_COMMAND unset.
        # In healing mode the gates MUST fail closed: "no tests" can never be
        # treated as "tests passed", or the behavioral-preservation guarantee
        # is silently defeated. Emit a sentinel the healing consumers detect and
        # turn into a hard BLOCK (see is_no_test_cmd). The bare token also fails
        # if eval'd directly (command-not-found, exit 127) so the default is
        # fail-closed even if a string check is ever missed.
        # Outside healing mode, keep the prior fail-open echo so an `eval` of
        # the result never exits 127.
        if [[ "${LOKI_HEAL_MODE:-false}" == "true" ]]; then
            echo "__LOKI_NO_TEST_CMD__"
        else
            echo "echo 'No test command detected. Set LOKI_TEST_COMMAND.'"
        fi
    fi
}

# Returns 0 (true) when detect_test_command yielded the no-test-command
# sentinel, i.e. no framework was detected and LOKI_TEST_COMMAND is unset.
# Used by the healing gates to distinguish "no tests available" (block) from
# "tests ran and passed" (allow) and "tests ran and failed" (block).
is_no_test_cmd() {
    [[ "${1:-}" == "__LOKI_NO_TEST_CMD__" ]]
}

# Run the test command in a subshell, so a cd or exit in it never reaches the gate.
# A detected command cds by itself; a set LOKI_TEST_COMMAND runs in the codebase.
_heal_run_tests() (
    if [[ -n "${LOKI_TEST_COMMAND:-}" ]]; then
        cd -- "$1" || exit 1
    fi
    eval "$2"
)

#===============================================================================
# RANK 4: Golden-master boundary-equivalence for heal/migrate
#
# The whole-suite exit-code check in hook_healing_phase_gate is necessary but not
# sufficient: a transform can keep unit tests green while ALTERING an observable
# boundary (CLI stdout, HTTP response, file/DB delta). Golden-master capture
# records the OBSERVED output of each detected boundary during archaeology; the
# modernize->validate gate re-runs each boundary and compares to that baseline
# PER-BOUNDARY. A changed boundary is BLOCKED unless a documented-intentional-
# change record exists for exactly that boundary.
#
# These are deterministic shell/python functions (NOT LLM calls), consistent with
# the file contract at the top: they run whether the agent cooperates or not.
#===============================================================================

# Enumerate the boundaries to golden-master. Sources of truth (all merged, first
# occurrence of a boundary id wins):
#   1. .loki/healing/boundaries.json    -- canonical heal boundary manifest that
#      archaeology is instructed to write (see the heal prompt). Array of
#      {id, boundary_type, command} (or `characterization_test`).
#   2. .loki/healing/features.json      -- the migrate-flow feature list; each
#      entry's `characterization_test` is a reproducible boundary invocation.
#   3. .loki/healing/characterization-tests/*.json -- per-boundary characterization
#      files (heal archaeology's tool output); any object carrying a runnable
#      `command`/`characterization_test`/`cmd` field is a boundary.
# heal writes (1) and/or (3); migrate writes (2). Reading all three keeps the
# golden-master populated in BOTH real flows, not just the synthetic fixture.
# Emits one TSV line per boundary: <boundary_id>\t<invocation_command>
# Prints nothing (returns 0) when no boundaries are detectable -- callers must
# treat "no boundaries" as an honest degrade, never a green verdict.
_heal_enumerate_boundaries() {
    local heal_dir="$1"
    HEAL_DIR="$heal_dir" python3 -c "
import json, os, sys, glob

heal_dir = os.environ['HEAL_DIR']
seen = set()
out = []

def emit(bid, cmd):
    if not cmd or not str(cmd).strip():
        return
    bid = str(bid).replace('\t', ' ').replace('\n', ' ').strip()
    if not bid or bid in seen:
        return
    seen.add(bid)
    out.append((bid, str(cmd).replace('\n', ' ').replace('\r', ' ')))

def cmd_of(it):
    for k in ('command', 'characterization_test', 'cmd'):
        v = it.get(k)
        if v and str(v).strip():
            return v
    return None

def id_of(it, default='boundary'):
    fid = it.get('id') or it.get('name') or it.get('description') or default
    btype = it.get('boundary_type') or it.get('category') or it.get('type') or 'cli'
    return '%s:%s' % (btype, fid)

def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None

# (1) canonical heal boundary manifest
data = load(os.path.join(heal_dir, 'boundaries.json'))
if data is not None:
    items = data if isinstance(data, list) else data.get('boundaries', data.get('features', []))
    for it in items if isinstance(items, list) else []:
        if isinstance(it, dict):
            emit(id_of(it), cmd_of(it))

# (2) migrate feature list
data = load(os.path.join(heal_dir, 'features.json'))
if data is not None:
    items = data if isinstance(data, list) else data.get('features', [])
    for it in items if isinstance(items, list) else []:
        if isinstance(it, dict):
            emit(id_of(it), cmd_of(it))

# (3) per-boundary characterization files
for path in sorted(glob.glob(os.path.join(heal_dir, 'characterization-tests', '*.json'))):
    data = load(path)
    if data is None:
        continue
    items = data if isinstance(data, list) else [data]
    for it in items:
        if isinstance(it, dict) and cmd_of(it):
            base = os.path.splitext(os.path.basename(path))[0]
            emit(id_of(it, default=base), cmd_of(it))

for bid, cmd in out:
    print('%s\t%s' % (bid, cmd))
" 2>/dev/null || true
}

# Stable, filesystem-safe filename for a boundary id's golden-master artifact.
_heal_boundary_artifact_name() {
    local bid="$1"
    # sha of the id keeps names stable + collision-free across weird chars.
    local h
    h=$(printf '%s' "$bid" | shasum 2>/dev/null | awk '{print $1}')
    [[ -z "$h" ]] && h=$(printf '%s' "$bid" | cksum | awk '{print $1}')
    printf 'boundary-%s.json' "$h"
}

# Run a single boundary invocation and capture OBSERVED output as a golden-master
# artifact. Captures stdout (the compared channel) + exit code + the reproduction
# command (so validate can re-run it). stderr is captured into a separate field and
# is NOT compared: on a real Py2->Py3 boundary stderr carries DeprecationWarnings
# and tracebacks that vary run-to-run and would false-block equivalence.
# Deterministic-by-contract: the boundary command's STDOUT must not emit
# nondeterministic tokens (timestamps/pids); normalization of such is a documented
# limitation for the real integration, out of scope for the deterministic core.
# Returns 0 on capture, 1 on failure to write.
hook_capture_behavioral_baseline() {
    local codebase_path="${1:-${LOKI_CODEBASE_PATH:-.}}"
    local heal_dir="${codebase_path}/.loki/healing"
    local baseline_dir="${heal_dir}/behavioral-baseline"

    [[ "${LOKI_HEAL_MODE:-false}" != "true" ]] && return 0

    mkdir -p "$baseline_dir" 2>/dev/null || return 1

    local captured=0
    local any=0
    while IFS=$'\t' read -r bid cmd; do
        [[ -z "$bid" || -z "$cmd" ]] && continue
        any=1
        local out rc art errf outf
        errf=$(mktemp)
        outf=$(mktemp)
        # stdout is the compared channel; stderr is diverted to $errf (recorded
        # separately, never compared).
        # stdin is /dev/null: a command that reads it would eat the boundary list.
        out=$(cd "$codebase_path" && eval "$cmd" 2>"$errf" </dev/null) && rc=0 || rc=$?
        art="$baseline_dir/$(_heal_boundary_artifact_name "$bid")"
        # Write a self-describing artifact: id + reproduction command + observed
        # stdout (compared) + stderr (recorded, not compared) + observed exit.
        # validate re-runs `command` and compares stdout+exit only.
        # Output goes to python by file: a large one does not fit the environment.
        if printf '%s' "$out" > "$outf" && BID="$bid" CMD="$cmd" OUTF="$outf" ERRF="$errf" RC="$rc" ART="$art" python3 -c "
import json, os
def read(k):
    with open(os.environ[k], encoding='utf-8', errors='surrogateescape', newline='') as f:
        return f.read()
art = {
    'boundary': os.environ['BID'],
    'boundary_type': os.environ['BID'].split(':', 1)[0],
    'command': os.environ['CMD'],
    'stdout': read('OUTF'),
    'stderr': read('ERRF').rstrip('\\n'),
    'exit_code': int(os.environ['RC']),
    'captured_by': 'hook_capture_behavioral_baseline',
    'note': 'stdout+exit_code are the compared channels; stderr is informational only.',
}
with open(os.environ['ART'], 'w') as f:
    json.dump(art, f, indent=2, sort_keys=True)
" 2>/dev/null; then
            captured=$((captured + 1))
        fi
        rm -f "$errf" "$outf"
    done < <(_heal_enumerate_boundaries "$heal_dir")

    if [[ "$any" -eq 0 ]]; then
        # Honest degrade: no boundaries detected. Do NOT fabricate artifacts.
        echo "BASELINE: no boundaries detected (no runnable boundary command in boundaries.json / features.json / characterization-tests/); nothing to golden-master."
        return 0
    fi
    echo "BASELINE: captured ${captured} golden-master artifact(s) into behavioral-baseline/"
    return 0
}

# Compare current boundary outputs to the golden-master baseline PER-BOUNDARY.
# Emits a diff report enumerating EVERY changed boundary. A boundary is "changed"
# when its current stdout OR exit code differs from the baseline artifact, UNLESS
# a documented-intentional-change record exists for exactly that boundary id in
# behavioral-baseline/intentional-changes.json.
# Echoes a human-readable report on stdout.
# Returns:
#   0  - no baseline / no boundaries (honest degrade; caller falls through), OR
#        all boundaries equivalent (or every change documented-intentional).
#   1  - at least one undocumented boundary change -> caller must BLOCK.
hook_compare_behavioral_baseline() {
    local codebase_path="${1:-${LOKI_CODEBASE_PATH:-.}}"
    local heal_dir="${codebase_path}/.loki/healing"
    local baseline_dir="${heal_dir}/behavioral-baseline"
    local intentional="${baseline_dir}/intentional-changes.json"

    # Honest degrade: off/greenfield/no-baseline -> byte-identical no-op. The
    # caller falls through to its existing whole-suite check unchanged.
    [[ "${LOKI_HEAL_MODE:-false}" != "true" ]] && return 0
    [[ -d "$baseline_dir" ]] || return 0
    # Any golden-master artifacts at all?
    local art_count
    art_count=$(find "$baseline_dir" -type f -name 'boundary-*.json' 2>/dev/null | wc -l | tr -d ' ')
    if [[ "${art_count:-0}" -eq 0 ]]; then
        echo "BOUNDARY-CHECK: no golden-master baseline present; skipping per-boundary comparison (honest degrade)."
        return 0
    fi

    local changed=0
    local report=""
    local art
    while IFS= read -r art; do
        [[ -z "$art" ]] && continue
        # Read stored boundary id + reproduction command in one python call. A
        # trailing sentinel is appended to each so command-substitution's trailing
        # -newline strip does not corrupt a value (bid/cmd are single-line by
        # construction, but this keeps the read exact and robust).
        local bid cmd base_rc
        # An artifact that cannot be read proves nothing: it counts as changed.
        if ! bid=$(ART="$art" python3 -c "import json,os;print(json.load(open(os.environ['ART']))['boundary'])" 2>/dev/null) ||
            ! cmd=$(ART="$art" python3 -c "import json,os;print(json.load(open(os.environ['ART']))['command'])" 2>/dev/null); then
            changed=$((changed + 1))
            report+="  [CHANGED] ${art}: unreadable golden-master artifact"$'\n'
            continue
        fi
        base_rc=$(ART="$art" python3 -c "import json,os;print(json.load(open(os.environ['ART']))['exit_code'])" 2>/dev/null) || base_rc=""

        # Re-run the boundary NOW. stderr diverted (not compared), matching the
        # capture channel; only stdout + exit are compared.
        local cur_out cur_rc curf same
        cur_out=$(cd "$codebase_path" && eval "$cmd" 2>/dev/null </dev/null) && cur_rc=0 || cur_rc=$?

        # Byte-exact stdout comparison via python (handles trailing newlines /
        # binary-ish content that shell string compare would mangle).
        same="false"
        curf=$(mktemp)
        if printf '%s' "$cur_out" > "$curf" && ART="$art" CURF="$curf" python3 -c "
import json, os, sys
base = json.load(open(os.environ['ART']))['stdout']
with open(os.environ['CURF'], encoding='utf-8', errors='surrogateescape', newline='') as f:
    sys.exit(0 if base == f.read() else 1)
" 2>/dev/null; then
            same="true"
        fi
        rm -f "$curf"
        if [[ "$same" == "true" && "$cur_rc" == "$base_rc" ]]; then
            continue
        fi
        # Recover baseline stdout for the report (may be multi-line).
        local base_out
        base_out=$(ART="$art" python3 -c "import json,os,sys;sys.stdout.write(json.load(open(os.environ['ART']))['stdout'])" 2>/dev/null) || base_out=""

        # Boundary changed. Is it documented-intentional for THIS boundary id?
        local is_doc="false"
        if [[ -f "$intentional" ]]; then
            is_doc=$(INT="$intentional" BID="$bid" python3 -c "
import json, os
try:
    data = json.load(open(os.environ['INT']))
except Exception:
    print('false'); raise SystemExit
changes = data.get('changes', []) if isinstance(data, dict) else []
bid = os.environ['BID']
for c in changes:
    if isinstance(c, dict) and c.get('boundary') == bid and c.get('is_intentional') is True:
        print('true'); break
else:
    print('false')
" 2>/dev/null || echo false)
        fi

        if [[ "$is_doc" == "true" ]]; then
            report+="  [documented-intentional] ${bid}: change accepted (intentional-changes.json)"$'\n'
            continue
        fi

        changed=$((changed + 1))
        report+="  [CHANGED] ${bid}"$'\n'
        report+="    command:  ${cmd}"$'\n'
        report+="    baseline: exit=${base_rc} stdout=$(printf '%q' "$base_out")"$'\n'
        report+="    current:  exit=${cur_rc} stdout=$(printf '%q' "$cur_out")"$'\n'
    done < <(find "$baseline_dir" -type f -name 'boundary-*.json' 2>/dev/null)

    if [[ "$changed" -gt 0 ]]; then
        echo "BOUNDARY-DIFF REPORT (${changed} undocumented boundary change(s)):"
        printf '%s' "$report"
        echo "  To accept a change intentionally, add a record to:"
        echo "    ${intentional}"
        echo "    {\"changes\":[{\"boundary\":\"<id>\",\"is_intentional\":true,\"reason\":\"...\"}]}"
        return 1
    fi

    if [[ -n "$report" ]]; then
        echo "BOUNDARY-CHECK: all changed boundaries are documented-intentional:"
        printf '%s' "$report"
    else
        echo "BOUNDARY-CHECK: all ${art_count} boundary(ies) equivalent to golden-master baseline."
    fi
    return 0
}

# Hook: healing_phase_gate - mechanical verification before healing phase transition
hook_healing_phase_gate() {
    local from_phase="${1:-}"
    local to_phase="${2:-}"
    local codebase_path="${LOKI_CODEBASE_PATH:-.}"
    local heal_dir="${codebase_path}/.loki/healing"

    [[ "${LOKI_HEAL_MODE:-false}" != "true" ]] && return 0

    # BUG-HEAL-002: Validate phase transition ordering
    # Valid healing phases in order: archaeology -> stabilize -> isolate -> modernize -> validate
    # Only forward transitions to the immediately next phase are allowed.
    local valid_phases="archaeology stabilize isolate modernize validate"
    local from_idx=-1
    local to_idx=-1
    local idx=0
    for p in $valid_phases; do
        [[ "$p" == "$from_phase" ]] && from_idx=$idx
        [[ "$p" == "$to_phase" ]] && to_idx=$idx
        idx=$((idx + 1))
    done

    if [[ "$from_idx" -eq -1 ]]; then
        echo "GATE_BLOCKED: Unknown source phase: ${from_phase}" && return 1
    fi
    if [[ "$to_idx" -eq -1 ]]; then
        echo "GATE_BLOCKED: Unknown target phase: ${to_phase}" && return 1
    fi
    if [[ "$to_idx" -le "$from_idx" ]]; then
        echo "GATE_BLOCKED: Cannot transition backwards from ${from_phase} to ${to_phase}" && return 1
    fi
    if [[ "$to_idx" -gt $((from_idx + 1)) ]]; then
        echo "GATE_BLOCKED: Cannot skip phases -- must transition from ${from_phase} to the next sequential phase" && return 1
    fi

    case "${from_phase}:${to_phase}" in
        archaeology:stabilize)
            # Require: friction map has entries, characterization tests pass
            local friction_count
            friction_count=$(HEAL_DIR="$heal_dir" python3 -c "
import json, os
try:
    with open(os.path.join(os.environ['HEAL_DIR'], 'friction-map.json')) as f:
        print(len(json.load(f).get('frictions', [])))
except: print(0)
" 2>/dev/null || echo 0)
            [[ "$friction_count" -eq 0 ]] && echo "GATE_BLOCKED: friction-map.json has 0 entries. Run archaeology first." && return 1

            [[ ! -f "$heal_dir/institutional-knowledge.md" ]] && echo "GATE_BLOCKED: institutional-knowledge.md not found" && return 1

            local test_cmd
            test_cmd=$(detect_test_command "$codebase_path")
            if is_no_test_cmd "$test_cmd"; then
                echo "GATE_BLOCKED: no test command available; set LOKI_TEST_COMMAND"
                return 1
            fi
            if ! _heal_run_tests "$codebase_path" "$test_cmd" >/dev/null 2>&1; then
                echo "GATE_BLOCKED: Characterization tests do not pass"
                return 1
            fi
            ;;
        stabilize:isolate)
            local test_cmd
            test_cmd=$(detect_test_command "$codebase_path")
            if is_no_test_cmd "$test_cmd"; then
                echo "GATE_BLOCKED: no test command available; set LOKI_TEST_COMMAND"
                return 1
            fi
            if ! _heal_run_tests "$codebase_path" "$test_cmd" >/dev/null 2>&1; then
                echo "GATE_BLOCKED: Tests do not pass after stabilization"
                return 1
            fi
            ;;
        isolate:modernize)
            local test_cmd
            test_cmd=$(detect_test_command "$codebase_path")
            if is_no_test_cmd "$test_cmd"; then
                echo "GATE_BLOCKED: no test command available; set LOKI_TEST_COMMAND"
                return 1
            fi
            if ! _heal_run_tests "$codebase_path" "$test_cmd" >/dev/null 2>&1; then
                echo "GATE_BLOCKED: Tests do not pass after isolation"
                return 1
            fi
            ;;
        modernize:validate)
            local test_cmd
            test_cmd=$(detect_test_command "$codebase_path")
            if is_no_test_cmd "$test_cmd"; then
                echo "GATE_BLOCKED: no test command available; set LOKI_TEST_COMMAND"
                return 1
            fi
            if ! _heal_run_tests "$codebase_path" "$test_cmd" >/dev/null 2>&1; then
                echo "GATE_BLOCKED: Tests do not pass after modernization"
                return 1
            fi
            # RANK 4: whole-suite exit code is necessary but NOT sufficient. A
            # transform can keep unit tests green while altering an observable
            # boundary. Compare each boundary to its golden-master baseline; block
            # any undocumented boundary change. Honest degrade (no baseline / no
            # boundaries) falls through as a no-op -- never a false-green.
            # The status is taken on the same line: under set -e a failed assignment of its own would end the gate before it prints the report.
            local boundary_report boundary_rc=0
            boundary_report=$(hook_compare_behavioral_baseline "$codebase_path") || boundary_rc=$?
            if [[ "$boundary_rc" -ne 0 ]]; then
                echo "GATE_BLOCKED: boundary equivalence violated after modernization (unit tests green but an observable boundary changed)."
                echo "$boundary_report"
                return 1
            fi
            [[ -n "$boundary_report" ]] && echo "$boundary_report"
            ;;
    esac

    return 0
}
