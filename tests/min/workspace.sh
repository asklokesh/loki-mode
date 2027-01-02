#!/usr/bin/env bash
# Workspaces in TypeScript (loki-ts/src/workspace): inferred ordering, the clone of a member with no checkout, the deploy of a finished workspace goal, the
# workspace check on the final trees, the status of an older version's run, the infer output, the loki.yaml keys and the CLI. A run itself is a goal
# (loki-ts/src/plan). Offline: throwaway git repos (acme/api, acme/web, acme/docs), local bare repositories in place of the code host, rehearsal deploy
# targets and a fake gh on PATH. The legs are in tests/min/fixtures/workspace.ts.
#
# Capability list of the workspace path (from docs/WORKSPACES.md); every item has a leg here or a run, none is left to "it still works":
#   a. config: the `workspaces:` block is validated against the schema and fails closed (a misspelled key names itself)      schema legs
#   b. list, show, status, infer, run: the CLI, usage and exit 2 for a missing goal or an unknown workspace        CLI legs
#   c. integration command once on the final trees, LOKI_WS_DIR_* for every repo, its exit a row before the label is decided  workspace check legs
#   d. a member with no path and no checkout is cloned into ~/.loki/repos, or one sentence says why not                       clone legs
#   e. `loki start --workspace NAME <brief>` is the same goal from the primary command, combinable with --deploy              deploy legs
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. select.ts inferEdges: drop the manifest branch: the infer golden assertion fails.
#   2. config.ts validate: ignore additionalProperties false: the schema assertion fails.
# Plants for the deploy and clone legs (not run yet): front.ts deployGoal without the `program` branch; front.ts without workspaceDeployRefusal; index.ts
# cloneMissing without the `e.path` test; index.ts without the call of cloneMissing.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
offline_env=()
if _min_offline; then
    offline_env=(GIT_ALLOW_PROTOCOL=file BUN_INSTALL_AUTO=disable npm_config_offline=true PIP_NO_INDEX=1
        "LOKI_OFFLINE_DEPENDENCIES_ROOT=${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" "npm_config_cache=$npm_config_cache")
fi

if [ "${1:-}" = "--reopen-linked" ]; then
    need bun
    env -i HOME="$HOME" TMPDIR="$T" PATH="$PATH" \
        ${offline_env[@]+"${offline_env[@]}"} \
        LOKI_ENTERPRISE_SIMULATION="${LOKI_ENTERPRISE_SIMULATION:-}" \
        LOKI_ENTERPRISE_MERGE_INPUT="${LOKI_ENTERPRISE_MERGE_INPUT:-}" \
        LOKI_ENTERPRISE_INSTALLATION_INPUT="${LOKI_ENTERPRISE_INSTALLATION_INPUT:-}" \
        LOKI_ENTERPRISE_SERVING_INPUT="${LOKI_ENTERPRISE_SERVING_INPUT:-}" \
        LOKI_ENTERPRISE_WORKER_TRUST_SHA256="${LOKI_ENTERPRISE_WORKER_TRUST_SHA256:-}" \
        LOKI_ENTERPRISE_LINKED_ORDER_REPORT="${LOKI_ENTERPRISE_LINKED_ORDER_REPORT:-}" \
        LOKI_ENTERPRISE_OUTCOME_REPORT="${LOKI_ENTERPRISE_OUTCOME_REPORT:-}" \
        LOKI_ENTERPRISE_RECHECK_REPORT="${LOKI_ENTERPRISE_RECHECK_REPORT:-}" \
        LOKI_ENTERPRISE_TRUST_SHA256="${LOKI_ENTERPRISE_TRUST_SHA256:-}" \
        LOKI_ENTERPRISE_OBSERVER_PIN="${LOKI_ENTERPRISE_OBSERVER_PIN:-}" \
        bun --no-install --no-env-file "$ROOT/tests/min/fixtures/workspace-cancellation.ts" "$T" --reopen-linked
    exit $?
fi

# bash tests/min/workspace.sh --cancellation --containers: the same subject against a real Postgres and a real broker in
# containers this run starts and removes. Needs Docker; REHEARSAL_RUNS sets the runs per configuration (10).
if [ "${1:-}" = "--cancellation" ] && [ "${2:-}" = "--containers" ]; then
    need git
    need bun
    need docker
    started=()
    _rehearsal_down() {
        local id
        for id in ${started[@]+"${started[@]}"}; do docker rm -f -v "$id" >/dev/null || echo "workspace: could not remove container $id" >&2; done
    }
    trap '_rehearsal_down; _min_cleanup' EXIT
    secret="synthetic$RANDOM$RANDOM"
    pg="$(docker create -e POSTGRES_PASSWORD="$secret" -p 127.0.0.1::5432 postgres:17-alpine)" || { echo "workspace: Postgres did not start" >&2; exit 2; }
    started+=("$pg")
    docker start "$pg" >/dev/null || { echo "workspace: Postgres did not start" >&2; exit 2; }
    mq="$(docker create -p 127.0.0.1::6379 redis:7-alpine redis-server --appendonly yes)" || { echo "workspace: Redis did not start" >&2; exit 2; }
    started+=("$mq")
    docker start "$mq" >/dev/null || { echo "workspace: Redis did not start" >&2; exit 2; }
    up=""
    for _ in $(seq 1 120); do
        # -h: the server that first creates the database listens on its socket only.
        if docker exec "$pg" pg_isready -q -h 127.0.0.1 && [ "$(docker exec "$mq" redis-cli ping 2>/dev/null)" = PONG ]; then up=1; break; fi
        sleep 0.5
    done
    [ -n "$up" ] || { echo "workspace: the containers were not ready in 60 s" >&2; exit 2; }
    pg_at="$(docker port "$pg" 5432/tcp | head -n 1)"
    mq_at="$(docker port "$mq" 6379/tcp | head -n 1)"
    echo "  $(docker exec "$pg" postgres --version); $(docker exec "$mq" redis-server --version | cut -d' ' -f1-3)"
    if env -i HOME="$HOME" TMPDIR="$T" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
        GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \
        REHEARSAL_PG="postgres://postgres:$secret@$pg_at/postgres" REHEARSAL_REDIS="redis://$mq_at" REHEARSAL_RUNS="${REHEARSAL_RUNS:-}" \
        bun --no-install --no-env-file "$ROOT/tests/min/fixtures/workspace-cancellation.ts" "$T" --containers; then
        ok "cancellation rehearsal on Postgres and Redis: one refund and no shipment, one ordinary shipment, each missing change fails"
    else
        bad "cancellation rehearsal on Postgres and Redis"
    fi
    finish; exit $?
fi

if [ "${1:-}" = "--cancellation" ]; then
    need git
    need bun
    if [ "${2:-}" = "--broker" ]; then
        need redis-server
        need redis-cli
    fi
fi
command -v git >/dev/null 2>&1 || { echo "workspace: git missing, skipped"; exit 0; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

# Run only the three-service example with: bash tests/min/workspace.sh --cancellation
# Add --broker for a private Redis Streams exercise. Never connect to an existing server.
broker=""
if [ "${1:-}" = "--cancellation" ] && [ "${2:-}" = "--broker" ]; then broker=--broker; fi
cancel_report=""
if [ "$broker" = "--broker" ]; then cancel_report="${LOKI_ENTERPRISE_CANCELLATION_REPORT:-}"; fi
# Fixed dates keep the example commit IDs reproducible. The program signing key is new on every run.
if env -i HOME="$HOME" TMPDIR="$T" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    ${offline_env[@]+"${offline_env[@]}"} \
    GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \
    GIT_AUTHOR_DATE=2001-01-01T00:00:00Z GIT_COMMITTER_DATE=2001-01-01T00:00:00Z \
    LOKI_ENTERPRISE_CANCELLATION_REPORT="$cancel_report" \
    LOKI_ENTERPRISE_SIMULATION="${LOKI_ENTERPRISE_SIMULATION:-}" \
    LOKI_ENTERPRISE_LINKED_ORDER_REPORT="${LOKI_ENTERPRISE_LINKED_ORDER_REPORT:-}" \
    LOKI_ENTERPRISE_MERGE_INPUT="${LOKI_ENTERPRISE_MERGE_INPUT:-}" \
    LOKI_ENTERPRISE_OUTCOME_REPORT="${LOKI_ENTERPRISE_OUTCOME_REPORT:-}" \
    LOKI_ENTERPRISE_INSTALLATION_INPUT="${LOKI_ENTERPRISE_INSTALLATION_INPUT:-}" \
    LOKI_ENTERPRISE_SERVING_INPUT="${LOKI_ENTERPRISE_SERVING_INPUT:-}" \
    LOKI_ENTERPRISE_WORKER_TRUST_SHA256="${LOKI_ENTERPRISE_WORKER_TRUST_SHA256:-}" \
    LOKI_ENTERPRISE_JOURNAL_KEY_FILE="${LOKI_ENTERPRISE_JOURNAL_KEY_FILE:-}" \
    LOKI_ENTERPRISE_OBSERVER_KEY_FILE="${LOKI_ENTERPRISE_OBSERVER_KEY_FILE:-}" \
    LOKI_ENTERPRISE_OBSERVER_PIN="${LOKI_ENTERPRISE_OBSERVER_PIN:-}" \
    LOKI_ENTERPRISE_TRUST_SHA256="${LOKI_ENTERPRISE_TRUST_SHA256:-}" \
    LOKI_ENTERPRISE_CUSTOMER_POLICY="${LOKI_ENTERPRISE_CUSTOMER_POLICY:-}" \
    LOKI_ENTERPRISE_CUSTOMER_SHA256="${LOKI_ENTERPRISE_CUSTOMER_SHA256:-}" \
    LOKI_ENTERPRISE_CUSTOMER_HEAD="${LOKI_ENTERPRISE_CUSTOMER_HEAD:-}" \
    LOKI_ENTERPRISE_CUSTOMER_BASE_POLICY="${LOKI_ENTERPRISE_CUSTOMER_BASE_POLICY:-}" \
    LOKI_ENTERPRISE_CUSTOMER_BASE_SHA256="${LOKI_ENTERPRISE_CUSTOMER_BASE_SHA256:-}" \
    LOKI_ENTERPRISE_CUSTOMER_BASE_HEAD="${LOKI_ENTERPRISE_CUSTOMER_BASE_HEAD:-}" \
    LOKI_ENTERPRISE_REQUEST_SHA256="${LOKI_ENTERPRISE_REQUEST_SHA256:-}" \
    LOKI_ENTERPRISE_INVOCATION_ID="${LOKI_ENTERPRISE_INVOCATION_ID:-}" \
    LOKI_ENTERPRISE_TRACE_ID="${LOKI_ENTERPRISE_TRACE_ID:-}" \
    bun --no-install --no-env-file "$ROOT/tests/min/fixtures/workspace-cancellation.ts" "$T" "$broker"; then
    if [ "$broker" = "--broker" ]; then
        ok "cancellation: recovered the pending message after a Redis crash, one refund, no cancelled shipment, one ordinary shipment"
    else
        ok "cancellation: one refund, no cancelled shipment, one ordinary shipment after worker restarts"
    fi
else
    bad "cancellation across three repositories"
fi
if [ "${1:-}" = "--cancellation" ]; then finish; exit $?; fi
command -v python3 >/dev/null 2>&1 || { echo "workspace: python3 missing, remaining checks skipped"; finish; exit $?; }

R="$T/repos"
mk() { # name, then "path:content" pairs
    local n="$1"; shift
    mkdir -p "$R/$n"; git -C "$R/$n" init -q -b main
    local kv
    for kv in "$@"; do
        mkdir -p "$R/$n/$(dirname "${kv%%:*}")"
        printf '%s\n' "${kv#*:}" > "$R/$n/${kv%%:*}"
    done
    git -C "$R/$n" add -A && git -C "$R/$n" commit -q -m init
}
mk api 'package.json:{"name": "@acme/api", "version": "1.0.0"}' 'src/customer.ts:export const customerId = 1' 'src/identity.ts:export const customerIdentity = 2'
mk web 'package.json:{"name": "web", "dependencies": {"@acme/api": "^1.0.0"}}' 'src/view.ts:import { x } from "@acme/api"
const a = row.customer_id'
mk docs 'README.md:Nothing relevant here.'

# fake gh: issue view
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<GEOF
#!/usr/bin/env bash
if [ "\$1 \$2" = "issue view" ]; then
    [ "\${GH_ISSUE_FAIL:-0}" = 1 ] && { echo "boom" >&2; exit 1; }
    echo '{"number":7,"title":"Rename customer id","body":"","labels":[]}'
fi
exit 0
GEOF
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH"

export T ROOT
# Three parts side by side: in one process the legs took 178 to 233 s on a busy machine, past the 150 s each part is held to.
parts=(joint events rest)
part_pids=()
for p in "${parts[@]}"; do
    mkdir -p "$T/home-$p"
    HOME="$T/home-$p" LOKI_WS_PART="$p" bun "$ROOT/tests/min/fixtures/workspace.ts" >"$T/ws-$p.log" 2>&1 &
    part_pids+=($!)
done
for p in "${part_pids[@]}"; do wait "$p" || true; done
out=""
for p in "${parts[@]}"; do
    grep -q "^INFO: DONE $p in " "$T/ws-$p.log" || { bad "workspace fixture part $p did not complete"; grep -vE '^(PASS|FAIL|INFO)' "$T/ws-$p.log" | tail -15 | sed 's/^/    /'; }
    out="$out$(cat "$T/ws-$p.log")"$'\n'
done
while IFS= read -r l; do
    case "$l" in
        "PASS: "*) ok "${l#PASS: }" ;;
        "FAIL: "*) bad "${l#FAIL: }" ;;
        INFO:*) printf '  %s\n' "$l" ;;
        Traceback*|*Error*) bad "python: $l" ;;
    esac
done <<< "$out"
# `loki start --workspace` and `loki workspace` through the real command with a loki.yaml (the YAML parser and the schema check); no goal is started
PRJ="$T/proj"; mkdir -p "$PRJ"; git -C "$PRJ" init -q -b main && printf 'x\n' > "$PRJ/a" && git -C "$PRJ" add -A && git -C "$PRJ" commit -q -m init
printf 'workspaces:\n  shop:\n    repos:\n      - {repo: acme/api, path: %s}\n      - {repo: acme/web, path: %s, after: [acme/api]}\n    integration: {command: "test -d \\"$LOKI_WS_DIR_ACME_API\\"", timeout_s: 30}\n' "$R/api" "$R/web" > "$PRJ/loki.yaml"
[ -f "$ROOT/loki-ts/dist/loki.js" ] || { echo "workspace: build loki-ts/dist first (cd loki-ts && bun run build)" >&2; exit 2; }
for case_name in factory-profile factory-replay factory-qualify factory-delivery; do
    if result="$(bun --no-install --no-env-file "$ROOT/tests/min/fixtures/$case_name.ts" "$T" 2>&1)"; then
        ok "$case_name"
    else
        bad "$case_name: $result"
    fi
done
cat > "$T/factory.yaml" <<'YAML'
schemaVersion: "0.2.0"
name: shop
repositories: [{owner: acme, name: api}, {owner: acme, name: web}]
workerDefaults: {model: unbound}
networkPolicy: {}
x-autonomi:
  profile: 1
  scopeRef: demo/commerce/shop
  autonomy: {requestedMode: observe}
  services:
    writer: {repo: acme/api, provides: [orders]}
    reader: {repo: acme/web, consumes: [orders]}
  contracts:
    orders: {kind: library, source: writer, path: package.json, compatibility: backward}
  verification:
    checkSource: protected-base
    checks:
      view: {repo: acme/web, kind: outcome, script: check-view.sh, assertion: View uses the customer id.}
YAML
for part in api web; do git -C "$R/$part" remote add origin "https://github.com/acme/$part.git"; done
factory_cli() {
    GH_HOST=github.com bun "$ROOT/loki-ts/dist/loki.js" workspace factory "$T/factory.yaml" --root "$R" --changed "${factory_seed:-acme/api}" "$@"
}
if report="$(factory_cli)" && digest="$(python3 -c 'import json,sys; r=json.load(sys.stdin); assert r["declaredImpact"]==["acme/api","acme/web"] and len(r["edges"])==1 and r["effectiveMode"]=="observe" and all(v for _,v in r["revisions"]);print(r["digest"])' <<< "$report")" &&
    factory_cli --expect "$digest" >/dev/null; then
    ok "packaged factory planning checks customer edges and current checkouts"
else bad "factory CLI plan or readback failed"; fi
# Only the consumer changed. A provider impact preview alone cannot validate the claim.
mkdir -p "$T/factory-before"
for part in api web; do cp -R "$R/$part" "$T/factory-before/$part"; done
printf 'const a = row.name\n' > "$T/factory-before/web/src/view.ts"
git -C "$T/factory-before/web" -c maintenance.auto=false commit -qm baseline -- src/view.ts
cat > "$T/factory-check.sh" <<PROBE
exec "$(command -v python3)" -IB - <<'PY'
import json, os, pathlib
web = pathlib.Path(json.loads(os.environ["LOKI_WORKSPACE_DIRS"])["acme/web"])
print(json.dumps({"view": "pass" if "customer_id" in (web/"src/view.ts").read_text() else "fail"}))
PY
PROBE
factory_probe=(--before "$T/factory-before" --probe "$(cd "$T" && pwd -P)/factory-check.sh")
if factory_seed=acme/web factory_cli "${factory_probe[@]}" > "$T/factory-report" &&
    python3 -c 'import json,sys; replay=json.load(sys.stdin)["replay"]; assert replay["passed"] and replay["changed"]==["acme/web"]; print(json.dumps(replay["record"]))' < "$T/factory-report" > "$T/factory-evidence" &&
    factory_seed=acme/web factory_cli --replay "$T/factory-evidence" >/dev/null; then
    ok "probe and imported replay identify the changed consumer"
else bad "probe or replay missed the changed consumer"; fi
for mode in probe replay; do
    comparison=("${factory_probe[@]}")
    if [ "$mode" = replay ]; then comparison=(--replay "$T/factory-evidence"); fi
    factory_cli "${comparison[@]}" > "$T/factory-hold"; rc=$?
    if [ "$rc" = 1 ] && python3 -c 'import json,sys; r=json.load(sys.stdin)["replay"]; assert not r["passed"] and r["changed"]==["acme/web"] and "--changed" in r["reasons"][0]' < "$T/factory-hold"; then
        ok "$mode refuses the unchanged producer as the changed repository"
    else bad "$mode did not hold the wrong impact seed"; fi
done
# Compare real descendants of the same broken checkout with the packaged CLI.
if GH_HOST=github.com python3 - "$ROOT/loki-ts/dist/loki.js" "$T" <<'COMPARE'
import json, pathlib, shutil, subprocess, sys
root = pathlib.Path(sys.argv[2]).resolve()
base = root/"factory-before"
probe = root/"factory-check.sh"
command = ["bun", sys.argv[1], "workspace", "compare", root/"factory.yaml", "--before", base]
def git(repo, *args):
    subprocess.run(["git", "-c", "maintenance.auto=false", *args], cwd=repo, check=True)
def candidate(name, content):
    path = shutil.copytree(base, root/("trial-" + name))
    (path/"web/src/view.ts").write_text(content)
    git(path/"web", "commit", "-qm", name, "--", "src/view.ts")
    return path
def compare(*choices, code=0, check=probe, flags=(), reason=""):
    argv = command + ["--probe", check, *flags]
    for label, path in choices:
        argv.extend(["--candidate", label, path])
    result = subprocess.run(argv, cwd=root, text=True, capture_output=True)
    assert result.returncode == code, (choices, result.returncode, result.stderr, result.stdout[:400])
    if code == 2:
        assert reason in result.stderr and '"preferred"' not in result.stdout, result.stderr
        return
    report = json.loads(result.stdout)
    assert report["schema"] == "autonomi.comparison/1" and report["advisoryOnly"]
    return report

tiny = candidate("tiny", "")
target = candidate("target", "const a = row.customer_id\n")
# Derive both candidates from the untouched baseline. Never copy an active commit's transient Git locks.
wide = candidate("wide", "const a = row.customer_id\n")
git(wide/"api", "mv", "src/identity.ts", "src/moved.ts")
git(wide/"api", "commit", "-qm", "also rename")
choices = [("wide", wide), ("tiny", tiny), ("target", target)]
report = compare(*choices)
assert report["preferred"] == ["target"] and report["decision"] == "lowest-churn-passing"
brief = report["reviewBrief"]
assert "C1 | passed, least churn" in brief and "C2 | ineligible" in brief and "C3 | passed |" in brief
assert report["digest"] in brief and "No approval granted" in brief and brief.count("?") == 1
assert all(x not in brief for x in ("target", "tiny", "wide", "acme", "src/", str(root)))
rows = {r["name"]:r for r in report["candidates"]}
assert not rows["tiny"]["eligible"] and rows["tiny"]["lines"] == 1
assert rows["target"]["eligible"] and rows["target"]["lines"] == 2
assert rows["wide"]["eligible"] and (rows["wide"]["lines"], rows["wide"]["files"], rows["wide"]["repositories"]) == (4, 3, 2)
assert rows["target"]["checks"]["before"]["checks"][0]["status"] == "fail"
assert rows["target"]["checks"]["after"]["checks"][0]["status"] == "pass"

other = candidate("other", "const a = Number(row.customer_id)\n")
tie = compare(("z", other), ("a", target))
assert tie["reviewBrief"].count("passed, tied") == 2 and "decide the tie?" in tie["reviewBrief"]
assert tie["decision"] == "tied" and tie["preferred"] == ["a", "z"]
green = root/"always-green.sh"
green.write_text("""echo '{"view":"pass"}'\n""")
none = compare(("green", target), ("tiny", tiny), check=green, code=1)
assert none["reviewBrief"].count("ineligible") == 2 and "different fix?" in none["reviewBrief"]
assert none["decision"] == "no-eligible-candidate" and none["preferred"] == []
assert all(not r["eligible"] and "No outcome assertion" in r["reasons"][0] for r in none["candidates"])

compare(("same", target), ("same", tiny), code=2)
compare(("one", target), ("two", target), code=2, reason="separate")
compare(*choices, flags=("--before", base), code=2)
drift = root/"moving-check.sh"
drift.write_text("echo changed >> moving-check.sh\n" + probe.read_text())
compare(("a", target), ("b", tiny), check=drift, code=2, reason="changed")
for name, reason in [("scratch", "untracked"), ("ignored", "tracked regular files")]:
    if name == "ignored":
        (target/"web/.git/info/exclude").write_text("/ignored\n")
    scratch = target/"web"/name
    scratch.write_text("extra input")
    compare(("a", target), ("b", tiny), code=2, reason=reason)
    scratch.unlink()
# The stricter inventory must also run between probes, not just on the initial snapshot.
import shlex
during = root/"ignored-during.sh"
during.write_text("touch " + shlex.quote(str(scratch)) + "\n" + probe.read_text())
compare(("a", target), ("b", tiny), check=during, code=2, reason="ignored")
scratch.unlink()
# The earlier checkout is a child of the original web commit, so the original cannot be its candidate.
compare(("a", root/"repos"), ("b", tiny), code=2, reason="descend")
git(target/"web", "commit", "--allow-empty", "-qm", "new head, same content")
compare(*choices, flags=("--expect", report["digest"]), code=2, reason="inputs changed")
(target/"web/data.bin").write_bytes(b"\x00\x01")
git(target/"web", "add", "data.bin")
git(target/"web", "commit", "-qm", "binary")
compare(("a", target), ("b", tiny), code=2, reason="binary")
COMPARE
then ok "candidate comparison ranks passing changes and refuses ambiguous, stale or incomplete evidence"
else bad "packaged comparison did not respect the checks or changed inputs"; fi
# Two real revision differences. Only the web change fixes the tested behavior.
printf 'export const customerId = 4\n' > "$T/factory-before/api/src/customer.ts"
git -C "$T/factory-before/api" commit -qm "unrelated baseline difference" -- src/customer.ts
if factory_cli --isolate-changes "${factory_probe[@]}" > "$T/factory-isolated" &&
    python3 - "$T/factory-isolated" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))["replay"]
i = r["isolation"]
assert r["passed"] and i["advisoryOnly"] and i["extraRuns"] == 2
api, web = i["results"]
assert api["repo"] == "acme/api" and api["classification"] == "review-removal"
assert web["repo"] == "acme/web" and web["classification"] == "required-by-check" and web["reproduced"] == ["view"]
for row in (api, web):
    for repo, head in row["revisions"].items():
        assert head == r["record"]["before" if repo == row["repo"] else "after"]["revisions"][repo]
PY
then ok "isolated each changed checkout against the full candidate"
else bad "change isolation misclassified the consumer or unrelated producer"; fi
if factory_cli --isolate-changes --replay "$T/factory-evidence" >/dev/null 2>&1; then
    bad "isolated a supplied replay without running a check"
else ok "isolating changes needs a live probe"; fi
cat > "$T/factory-check-crash.sh" <<PROBE
exec "$(command -v python3)" -IB - <<'PY'
import json, os, pathlib
paths = json.loads(os.environ["LOKI_WORKSPACE_DIRS"])
api, web = pathlib.Path(paths["acme/api"]), pathlib.Path(paths["acme/web"])
if api.parent != web.parent and "customer_id" not in (web/"src/view.ts").read_text():
    raise SystemExit(1)
print(json.dumps({"view": "pass" if "customer_id" in (web/"src/view.ts").read_text() else "fail"}))
PY
PROBE
factory_cli --before "$T/factory-before" --probe "$(cd "$T" && pwd -P)/factory-check-crash.sh" --isolate-changes > "$T/partial-out" 2> "$T/partial-err"; rc=$?
if [ "$rc" = 2 ] && grep -q "acme/web" "$T/partial-err" && python3 - "$T/partial-out" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))["replay"]
i = r["isolation"]
assert not r["passed"] and i["incomplete"] and i["failedRepo"] == "acme/web"
assert len(i["results"]) == 1 and i["results"][0]["repo"] == "acme/api"
assert r["record"]["after"]["checks"][0]["status"] == "pass"
PY
then ok "a failed mixed check preserves prior diagnostics without passing"
else bad "missing or unsafe partial isolation report"; fi
# Dirty the test-only baseline after the first substitution. Neither the result nor follow-up checks can be trusted.
cat > "$T/factory-check-drift.sh" <<PROBE
exec "$(command -v python3)" -IB - <<'PY'
import json, os, pathlib
paths = json.loads(os.environ["LOKI_WORKSPACE_DIRS"])
api, web = pathlib.Path(paths["acme/api"]), pathlib.Path(paths["acme/web"])
if api.parent != web.parent:
    (api/"src/customer.ts").write_text("modified during isolation")
print(json.dumps({"view": "pass" if "customer_id" in (web/"src/view.ts").read_text() else "fail"}))
PY
PROBE
factory_cli --before "$T/factory-before" --probe "$(cd "$T" && pwd -P)/factory-check-drift.sh" --isolate-changes > "$T/isolation-out" 2> "$T/isolation-err"; rc=$?
if [ "$rc" = 2 ] && grep -q "modified tracked revision" "$T/isolation-err" && [ ! -s "$T/isolation-out" ]; then
    ok "checkout drift during a mixed probe invalidated the comparison"
else bad "a changed checkout produced a comparison"; fi
printf '\n' >> "$T/factory.yaml"
if factory_cli --expect "$digest" >/dev/null 2>&1; then bad "accepted stale plan"; else ok "stale plan refused"; fi
git -C "$R/api" remote set-url origin https://github.com/another/api
if factory_cli >/dev/null 2>&1; then bad "accepted swapped repository"; else ok "checkout identity mismatch refused"; fi
for part in api web; do git -C "$R/$part" remote remove origin; done
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" workspace list 2>&1)"
[ "$e2e" = "shop: acme/api, acme/web" ] && ok "loki workspace list reads the loki.yaml" || bad "workspace list: $e2e"
printf 'workspaces:\n  shop:\n    repoz: []\n' > "$PRJ/loki.yaml"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" workspace list 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "workspaces.shop.repoz: unknown key" <<< "$e2e" && ok "a misspelled loki.yaml key exits 2 and names the key" || bad "workspace config error: rc $rc $e2e"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" start --workspace shop 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "needs a brief or an issue ref" <<< "$e2e" && ok "start --workspace NAME with no brief exits 2" || bad "start --workspace without brief: rc $rc $e2e"

golden="$(printf '%s\n' "$out" | sed -n '/^INFER_BEGIN$/,/^INFER_END$/p' | sed '1d;$d')"
want='workspace shop: suggested edges (print-only; copy into loki.yaml)
acme/api
  after: []
acme/web
  after: [acme/api]
    acme/api: manifest dependency
acme/docs
  after: []'
[ "$golden" = "$want" ] && ok "infer output is byte-identical to origin/main (golden)" || bad "infer golden differs: $golden"
# Known holes on the Hub (routes/holes.ts): scans, state, organisations and held repositories, decisions by a person, the rule, the report, the queue (fixtures/control-holes.ts).
mkdir -p "$T/holes"
res="$(bun "$ROOT/tests/min/fixtures/control-holes.ts" "$ROOT" "$T/holes" 2>&1)"; holes_rc=$?
[ "$holes_rc" = 0 ] || bad "control-holes exited $holes_rc"
_min_enterprise_gate FEEDBACK "$holes_rc" "$res" \
    "duplicate_redacted|FEEDBACK_CHECK duplicate_redacted" "rejected_no_run|FEEDBACK_CHECK rejected_no_run" \
    "approved_incident|FEEDBACK_CHECK approved_incident" \
    "redacted_example|PASS a consented payment report creates one redacted example linked to its signed release" \
    "approved_followup|PASS a hosted feedback follow-up earns credit only through the same approved work and current signed payment boundary"
while IFS= read -r l; do
    case "$l" in
        "PASS "*) ok "holes: ${l#PASS }" ;;
        "FAIL "*) bad "holes: ${l#FAIL }" ;;
    esac
done <<< "$res"
grep -q '^PASS ' <<< "$res" || bad "holes: the driver printed no legs: $res"
# Signing in to a company tool server, the door the Hub tool routes use (fixtures/tool-sign-in.ts).
res="$(bun "$ROOT/tests/min/fixtures/tool-sign-in.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do
    case "$l" in
        "  PASS: "*) ok "tool sign-in: ${l#  PASS: }" ;;
        "  FAIL: "*) bad "tool sign-in: ${l#  FAIL: }" ;;
    esac
done <<< "$res"
grep -qx 'SIGNIN-DONE' <<< "$res" || bad "tool sign-in: the driver did not finish: $res"
# The steps of an incident of GET /v1/proposals (server/incident_steps.ts; fixtures/incident-steps.ts).
mkdir -p "$T/incident-steps"
res="$(bun "$ROOT/tests/min/fixtures/incident-steps.ts" "$ROOT" "$T/incident-steps" 2>&1)"; steps_rc=$?
[ "$steps_rc" = 0 ] || bad "incident-steps exited $steps_rc"
while IFS= read -r l; do
    case "$l" in
        "PASS "*) ok "incident steps: ${l#PASS }" ;;
        "FAIL "*) bad "incident steps: ${l#FAIL }" ;;
    esac
done <<< "$res"
grep -q '^PASS ' <<< "$res" || bad "incident steps: the driver printed no legs: $res"
# Recovery nobody measured returns to Needs you, and a person confirms it (fixtures/incident-returns.ts).
mkdir -p "$T/incident-returns"
res="$(bun "$ROOT/tests/min/fixtures/incident-returns.ts" "$ROOT" "$T/incident-returns" 2>&1)"; returns_rc=$?
[ "$returns_rc" = 0 ] || bad "incident-returns exited $returns_rc"
while IFS= read -r l; do
    case "$l" in
        "PASS "*) ok "incident returns: ${l#PASS }" ;;
        "FAIL "*) bad "incident returns: ${l#FAIL }" ;;
    esac
done <<< "$res"
grep -q '^PASS ' <<< "$res" || bad "incident returns: the driver printed no legs: $res"

finish
