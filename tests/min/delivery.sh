#!/usr/bin/env bash
# Delivery stage (lane C2) and the deploy step (12.1): `loki deploy --execute` (loki-ts/src/ship/deploy.ts) puts the deploy on its Change, `loki deploy
# status` and `loki status` read it, and the GitHub Actions pipeline watch records deploys Loki did not perform as observed. Hermetic: throwaway HOME and
# repos, a stub vercel and a counting stub gh on PATH, health URLs on a closed loopback port, no model, no network. Every deploy runs the real gate: each
# repo holds a sealed run whose signed receipt names its HEAD, its tree and its change, and `loki verify` reads it VERIFIED.
# Asserts:
#   D1. nothing configured: deploy --execute (success, failure, rollback) and `loki deploy status` print the lines the deploy always printed, exit
#       0, 3 and 5, write no .loki/delivery, and make zero gh calls.
#   D2. with record_deploys: one signed deploy.recorded (source performed:loki, the change from LOKI_CHANGE_ID or from the deploy's policy
#       decision, with its decision_id), stdout and exit code unchanged; the Control Plane counts it (signed true, status deployed).
#   D3. a failed deploy is recorded failed; an auto rollback that ran is recorded rolled_back with its facts.
#   D4. a record write failure (the stream path is a file) or a stuck writer (a held lock, a 0.5 s bound) leaves the deploy's exit code and
#       stdout unchanged and adds one stderr line.
#   D5. the watch: a merged PR's workflow run is recorded observed (never signed); `loki deploy status` shows it as observed; a gh failure
#       records nothing and prints one line; exactly two gh calls per PR.
#   D6. hostile input is inert: a workflow name with shell syntax is refused by the settings check (no gh call, no file written); a hostile
#       run URL is dropped and a non-numeric run id is ignored.
#   D8. no policy file and no LOKI_CHANGE_ID: a commit a sealed run produced is on that run's Change; a malformed override is not used.
#   D9. a deploy record for a commit no run produced is not linked: no event, one stderr line naming why.
#   D12. with no settings file, loki status and the shipper ignore a stream (S1).
#   D11. a hand-written or badly signed receipt never links a deploy; a VERIFIED one does.
#   D10. LOKI_CHANGE_ID is honoured only when a run of that Change sealed the commit; otherwise ignored with one line and the receipt rule applies.
#   D7. `loki status` prints exactly as before when no deploy is recorded for the run's Change, and adds the deploys when one is.
#   D17 (#913, #915). a live preview: an unproven build gets a preview labelled "preview of an unproven build" on its link page, in its statement and in its
#       record, with its own database made and removed with it; a failed deploy leaves no database; an address that does not answer is not called live;
#       `loki deploy down` removes only what a file signed by this machine names; no secret or database address is shown or kept. After `loki start` the
#       preview is of the commit the run left, not of the branch the checkout went back to; a start that left no commit gets none.
# Planted defects (each reverted; each turned the named legs red; rerun on the final HEAD):
#   Q1 delivery.ts statusOfRecord: always "succeeded": the D3 failed, rolled back and health legs.
#   Q2 delivery.ts recordPerformedDeploy: sign whenever this machine holds a key: the D2 hand-written unsigned record leg.
#   Q3 ship/record.ts recordOnChange: drop the settings-file check: the D1 writer-never-started leg.
#   Q4 github.ts observe: keep any URL GitHub returns: the D6 hostile URL leg.
#   Q7 delivery.ts observePr: drop the already-recorded check: the D5 not-recorded-twice leg.
#   Q10 ship/record.ts recordOnChange: drop the SIGKILL after the bound: the D4 stuck-writer leg.
#   Q11 run_status.ts: add the deploys key to --json even when none is recorded: the D7 unchanged leg.
#   Q17 delivery.ts changeIdForDeploy: skip the receipt resolver: the D8 legs. Q18 delivery.ts changeIdForDeploy: when no receipt names the
#   commit, fall back to the change on the deploy's policy decision (the pre-(a) rule): the D9 leg.
#   Q23 delivery.ts recordPerformedDeploy: sign an event with no finished_at: the D2 no-finished_at leg.
#   Q25 delivery.ts linkDeploy: honour any well-formed LOKI_CHANGE_ID: the D10 legs.
#   Q26 delivery.ts verified: trust any receipt: the D11 hand and badsig legs.
#   Q27 run_status.ts and backfill.ts: read and ship the stream without the settings check: the D12 legs.
#   Q28 delivery.ts appendDeliveryEvent: next seq is the largest seq plus one: the D13 leg.
#   Q30 ship/deploy.ts execute: put the Change record back before the deploy's result lines: the D4 order leg.
#   Q14 shipper/backfill.ts: return early when .loki/runs is missing (the stream is never shipped): the D2 shipper leg.
#   Fold and watch plants (Q5, Q6, Q8, Q9, Q12, Q13) are in tests/min/fixtures/change-graph.ts, run by outcome-metrics.sh.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun; need git; need python3; need node

# Our own rehearsal of signed payment and shipment batches from two separate services, over SQLite and PostgreSQL ledgers.
# Run alone (ten minutes on a four-core cloud machine; LOKI_REHEARSAL_TRIALS=1 is shorter): bash tests/min/delivery.sh --payments. It ends with a table of what was measured.
if [ "${1:-}" = --payments ]; then
    mkdir -p "$T/home"
    if HOME="$T/home" bun --no-install --no-env-file "$ROOT/tests/min/fixtures/payment-rehearsal.ts" "$ROOT" "$T"; then ok "payment and shipment rehearsal"; else bad "payment and shipment rehearsal"; fi
    finish; exit
fi

# `bash tests/min/delivery.sh schema`: only the column retirement rehearsal (SQLite, and a private Postgres when initdb, pg_ctl and postgres are here),
# ending with a table of what was measured. As root Postgres does not start, so run it as an ordinary user.
if [ "${1:-}" = schema ]; then
    pg_bin="$(_min_postgres_bin)" && PATH="$PATH:$pg_bin"
    mkdir -p "$T/schema/home"
    HOME="$T/schema/home" bun --no-install --no-env-file "$ROOT/tests/min/fixtures/ship-program.ts" "$ROOT" "$T/schema" --drain-only
    exit $?
fi

# The interrupted-payment rehearsal: the story on a SQLite Hub and, where there is a server, a Postgres one (LOKI_TEST_PG names a running one;
# otherwise a private one is started here, which initdb refuses to root). Prints one table of what each run measured. All under $T, removed on exit.
incident_rehearsal() {
    local store res rc pgbin port
    local -a run
    if [ -z "${LOKI_TEST_PG:-}" ] && pgbin="$(_min_postgres_bin)" && port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')" &&
        "$pgbin/initdb" -D "$T/pgdata" -A trust -U loki --locale=C -E UTF8 >"$T/pg-init.log" 2>&1 &&
        "$pgbin/pg_ctl" -D "$T/pgdata" -l "$T/pg.log" -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -w start >/dev/null 2>&1 </dev/null; then
        rehearsal_pgbin="$pgbin" # not local: the trap runs after this function returns
        trap '"$rehearsal_pgbin/pg_ctl" -D "$T/pgdata" -m immediate stop >/dev/null 2>&1; _min_cleanup' EXIT
        LOKI_TEST_PG="postgres://loki@127.0.0.1:$port"
    fi
    : >"$T/measured"
    for store in sqlite postgres; do
        run=(env -u LOKI_TEST_PG bun --no-install --no-env-file)
        if [ "$store" = postgres ]; then
            if [ -z "${LOKI_TEST_PG:-}" ]; then echo "  SKIP: incident rehearsal on Postgres NOT RUN (no server: set LOKI_TEST_PG, or run as a user initdb accepts)"; continue; fi
            run=(env "LOKI_TEST_PG=$LOKI_TEST_PG" bun --no-install --no-env-file --preload "$ROOT/tests/min/fixtures/on-postgres.ts")
        fi
        mkdir -p "$T/incident-$store/home"
        res="$(HOME="$T/incident-$store/home" "${run[@]}" "$ROOT/tests/min/fixtures/ship-program.ts" "$ROOT" "$T/incident-$store" --incident-rehearsal 2>&1)"; rc=$?
        if [ "$rc" = 0 ] && grep -q '^PASS P51 ' <<< "$res" && ! grep -q '^FAIL ' <<< "$res" && grep -q '^MEASURE ' <<< "$res"; then
            ok "incident rehearsal ($store)"
            sed -n "s/^MEASURE /$store	/p" <<< "$res" >>"$T/measured"
        else
            bad "incident rehearsal ($store) exit $rc: $(grep -v '^ ' <<< "$res" | head -5 | tr '\n' ' ')"
        fi
    done
    echo "Our own rehearsal on this machine (stand-in provider and on-call, synthetic data), not a customer's. Each value: one run, n=1."
    echo "The times follow the driver's own pace (it files each report and asks for the notice itself), so they are not production detection or paging latency."
    awk -F'\t' 'BEGIN { printf "| %-8s | %-62s | %-14s |\n", "store", "measured", "value" } { printf "| %-8s | %-62s | %-14s |\n", $1, $2, $3 }' "$T/measured"
}
if [ "${1:-}" = --incident-rehearsal ]; then incident_rehearsal; finish; exit; fi

# The walkthrough and the full suite use the same ordered evidence.
journey_summary() {
    python3 -I -u -c '
import sys
steps = [
    ("workspace-verified", "The cart reaches 30 only with both service changes."),
    ("price-merged", "The price change merged first."),
    ("queue-drift-held", "A changed branch or check sender stopped the second merge."),
    ("stock-merged", "With the checks restored, stock merged next."),
    ("merged-release-verified", "Both merged versions passed together. The signed result identifies both builds."),
    ("bad-release-held", "Changing the evidence stopped the rollout."),
    ("preview-healthy", "Both services answered correctly in preview."),
    ("staging-healthy", "Staging passed with the same builds."),
    ("production-held", "A missing approval prevented the production rehearsal."),
    ("production-approved", "Both simulated approvals matched the tested versions."),
    ("production-rehearsed", "The local production rehearsal passed."),
    ("rollback-healthy", "Both earlier versions were restored and healthy."),
]
def report(lines, show):
    i, passed = 0, False
    for line in lines:
        if not passed and line.startswith(("HELD ", "QUEUE ")):
            continue
        if not passed and i < len(steps) and line == "MILESTONE " + steps[i][0]:
            if show and i + 1 < len(steps):
                print("%2d / %d  %s" % (i + 1, len(steps), steps[i][1]))
            i += 1
        elif not passed and i == len(steps) and line == "PASS J28 a signed workspace admits one local PR at a time, detects drift and rehearses a reversible rollout":
            passed = True
        else:
            return False
    return passed

if sys.argv[1] == "check":
    lines = [s for s in sys.stdin.read().splitlines() if s.startswith(("MILESTONE", "PASS J28", "SKIP J28", "FAIL J28"))]
    if not report(lines, False):
        sys.exit("Missing or unexpected steps in the two-service rehearsal.")
    invalid = [lines[:-1], lines[1:], lines + lines[-1:], lines[:1] + lines,
               lines[1:2] + lines[:1] + lines[2:], lines[:-1] + ["FAIL J28 failed"],
               lines[:-1] + ["PASS J28 FAILED"], lines + ["SKIP J28 skipped"],
               lines + ["HELD changed"], lines + ["QUEUE changed"],
               lines[:2] + [lines[2] + " extra"] + lines[3:]]
    if any(report(sample, False) for sample in invalid):
        sys.exit("An incomplete rehearsal was accepted.")
elif not report((line.rstrip("\r\n") for line in sys.stdin), True):
    sys.exit("The local driver did not confirm all twelve steps in order.")
# T is newly created for each run. A transcript without the final restored
# release in this directory must never count as a successful rehearsal.
from pathlib import Path
import re
witness = Path(sys.argv[2], "rehearsal.ok")
if (witness.is_symlink() or not witness.is_file() or witness.stat().st_size != 65
        or not re.fullmatch(b"[0-9a-f]{64}\\n", witness.read_bytes())):
    sys.exit("No release was restored by this run.")
if sys.argv[1] == "show":
    print("%2d / %d  %s" % (len(steps), len(steps), steps[-1][1]), file=Path(sys.argv[2], "last-step").open("x"))
' "$1" "$2"
}

# Exercise the same entry point a customer gets. Both cancellation and completion must leave the caller unchanged.
delivery_tour() {
    python3 -IB - "$ROOT" "$T" <<'TOUR'
from pathlib import Path
import json, os, re, select, signal, socket, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

root, temp = map(Path, sys.argv[1:])
# A shell job started with & ignores interrupts, and children would inherit that; the interruption checks need the default.
signal.signal(signal.SIGINT, signal.SIG_DFL)
exe = root / "bin/loki"
def check(ok, message):
    if not ok:
        raise RuntimeError(message)
# Each rehearsal gets its own caller folder, home and temp folder, so the slow ones can run side by side.
def room(base):
    work, scratch, home = [base / s for s in ("my shop", "local tour", "customer")]
    for folder in work, scratch, home:
        folder.mkdir(parents=True)
    (work / "order").write_text("uncommitted\n")
    (home / "profile").write_text("unchanged\n")
    trap = home / "entry.mjs"
    trap.write_text('require("fs").writeFileSync("unexpected", "bad"); process.exit(73);\n')
    env = dict(os.environ, HOME=str(home), TMPDIR=str(scratch), LOKI_TS_ENTRY=str(trap), LOKI_E10_ISSUE_JSON=str(trap),
               GIT_INDEX_FILE=str(work / "index"), GIT_TRACE2_EVENT=str(home / "trace"))
    return work, scratch, home, env
def preserved(at):
    work, scratch, home, _ = at
    check(list(work.iterdir()) == [work / "order"] and (work / "order").read_text() == "uncommitted\n", "caller changed")
    check(set(home.iterdir()) == {home / "profile",home / "entry.mjs"} and (home / "profile").read_text() == "unchanged\n", "home changed")
    check(not list(scratch.glob("loki-store.*")), "tour did not clean up")
def listening(port):
    with socket.socket() as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0
def live_app(child, scratch):
    # Inspect only this example's detached journey checkouts. app.pid can be the shell, so also check the listener.
    end = time.monotonic()+720
    while child.poll() is None and time.monotonic()<end:
        for file in scratch.glob("loki-store.*/home/.loki/repos/*/*/*/deliver/app-*/.loki/app-runner/app.pid"):
            try:
                pid = int(file.read_text().strip())
                record = json.loads(file.with_name("state.json").read_text())
                port = record["port"]
                if pid > 1 and record["main_pid"] == pid and type(port) is int and 0 < port < 65536 and listening(port):
                    os.kill(pid, 0)
                    return pid, port
            except (KeyError, OSError, ValueError):
                pass
        time.sleep(0.05)
    raise RuntimeError("no live worker to interrupt")
def gone(pid):
    try:
        os.kill(pid, 0)
        return False
    except ProcessLookupError:
        return True
def run(cmd, at, stop=False, extra={}):
    work, scratch, _, env = at
    with subprocess.Popen(cmd, cwd=work, env={**env, **extra}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        try:
            if stop == "app":
                pid, port = live_app(child, scratch)
                child.terminate()
            elif stop:
                line, end = b"", time.monotonic()+90
                while b"Building and testing inventory" not in line and time.monotonic() < end:
                    if not select.select([child.stdout], [], [], 1)[0]:
                        continue
                    block = os.read(child.stdout.fileno(), 32768)
                    if not block:
                        break
                    line += block
                check(b"Building and testing inventory" in line, "no progress before interruption")
                child.send_signal(signal.SIGHUP if stop == "hangup" else signal.SIGINT)
            out, err = child.communicate(timeout=240 if stop else 900)
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=240)
        if stop == "app":
            for _ in range(50):
                if gone(pid) and not listening(port):
                    break
                time.sleep(0.1)
            check(gone(pid) and not listening(port), "stopped walkthrough left a service running")
        preserved(at)
        return child.returncode, out, err

first = room(temp / "tour")
for entry in [exe, root / "autonomy/loki"]:
    for args in [("--delivery","--live"), ("--live","--delivery"), ("--delivery=store",), ("--delivery","--json","--yes"), ("--delivery","--attempts","1")]:
        rc, out, err = run([entry, "tour", *args], first)
        check(rc == 64 and not out and b"Usage: loki tour --delivery" in err, "mixed flags entered a different route")
cmd = [exe, "tour", "--delivery"]
rc, out, err = run(cmd + ["--help"], first)
check(rc == 0 and all(k in out for k in (b"simulated",b"Git",b"Node",b"Python 3")) and not err, "missing local help")
rc, out, err = run(cmd + ["--json"], first, extra={"TMPDIR": str(first[2] / "entry.mjs")})
failure = json.loads(out)
check(rc == 1 and not err and not failure["ok"] and failure["events"] == [] and bytes(temp) not in out, "unreadable startup failure")
with ThreadPoolExecutor(max_workers=4) as pool:
    interrupted, hung_up, app_stopped, complete = [pool.submit(run, args, room(temp / name), stop) for name, args, stop in (
        ("tour-interrupt", cmd, True), ("tour-hangup", cmd, "hangup"), ("tour-app", cmd + ["--json"], "app"), ("tour-full", cmd + ["--json"], False))]
rc, out, err = interrupted.result()
check(rc == 130 and b"stopped at your request" in err, "interruption did not drain")
rc, out, err = hung_up.result()
check(rc == 129 and not err, "closing the terminal did not drain")
rc, out, err = app_stopped.result()
stopped = json.loads(out)
check(rc == 143 and not err and stopped["ok"] is False and "stopped at your request" in stopped["error"] and
      "complete" not in {r["step"] for r in stopped["events"]}, "incorrect result after stopping live app")
rc, out, err = complete.result()
check(rc == 0 and not err and bytes(temp) not in out, "store run failed or leaked paths")
data = json.loads(out)
rows = data["events"]
expected = "start building building building verified rules waiting merged merged merged rebuilt held tested tested production-held restored restored complete"
check(data["ok"] is True and data["simulated"] == rows[0]["simulated"] and "code host" in data["simulated"], "missing disclosure")
check([row["step"] for row in rows] == expected.split(), "missing, reordered or repeated step")
check(all(type(r.get("since_previous_ms")) is int and r["since_previous_ms"] >= 0 for r in rows) and
      sum(r["since_previous_ms"] for r in rows) > 1000, "a step carries no time")
for group in [rows[1:4], rows[7:10]]:
    check([r["id"] for r in group] == ["inventory", "shelf", "catalog"], "wrong service order")
for r in rows[7:10]:
    ids = {r[k] for k in ("before", "head", "merged")}
    check(len(ids)==3 and all(re.fullmatch("[a-f0-9]{40}",x) for x in ids), "missing local merge")
artifacts = rows[10]["artifacts"]
check(len(artifacts) == len(set(artifacts)) == 3 and all(re.fullmatch("[a-f0-9]{64}",x) for x in [*artifacts,rows[4]["workspace"],rows[10]["release"]]), "missing build identities")
for n, stage in [(12,"preview"),(13,"staging"),(15,"staging"),(16,"preview")]:
    check(rows[n]["environment"] == stage and rows[n]["examples"] == 6 and rows[n]["item"] == {"units":2,"label":"Only 2 left" if n<14 else None}, "incorrect store view")
check(rows[14]["authorized"] is False and rows[16]["automatic"] is True and rows[-1]["healthChecks"] == 45, "incorrect boundary or incomplete health checks")
print("Local store passed, three merges, preview, staging, retry, production hold, rollback, interruption and cleanup.")
TOUR
}
if [ "$#" -eq 1 ] && [ "$1" = --tour ]; then
    delivery_tour
    exit $?
fi

# --lab: the lab rollout on a real local cluster (the LAB legs of fixtures/ship.ts). Not part of the suite: it needs Docker, kind, kubectl and openssl.
# It makes one kind cluster, one image registry and one PostgreSQL, all named for this process, and removes them and the images it built when it ends.
if [ "$#" -eq 1 ] && [ "$1" = --lab ]; then
    for tool in docker kind kubectl openssl bun git; do command -v "$tool" >/dev/null || { echo "FAIL: --lab needs $tool on PATH" >&2; exit 2; }; done
    docker info >/dev/null 2>&1 || { echo "FAIL: --lab needs a running Docker" >&2; exit 2; }
    lab="loki-lab-$$"
    export HOME="$T/lab-home" GIT_CONFIG_NOSYSTEM=1
    # an exported KUBECONFIG would otherwise have kind and the legs write their users and contexts into the person's own file
    export KUBECONFIG="$HOME/.kube/config"
    mkdir -p "$HOME/.kube"
    lab_down() {
        kind delete cluster --name "$lab" >/dev/null 2>&1
        docker rm -f -v "$lab-registry" "$lab-pg" >/dev/null 2>&1
        [ -f "$T/lab-images" ] && while IFS= read -r image || [ -n "$image" ]; do docker image rm "$image" >/dev/null 2>&1; done < "$T/lab-images"
        _min_cleanup
    }
    trap lab_down EXIT
    trap 'exit 130' INT TERM
    docker run -d --name "$lab-registry" -p 127.0.0.1::5000 registry:2 >/dev/null || exit 1
    registry="$(docker port "$lab-registry" 5000/tcp | head -1)"; registry="${registry##*:}"
    pg_password="$(openssl rand -hex 16)"
    docker run -d --name "$lab-pg" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$pg_password" postgres:16-alpine >/dev/null || exit 1
    pg="$(docker port "$lab-pg" 5432/tcp | head -1)"; pg="${pg##*:}"
    read -r p1 p2 p3 p4 <<< "$(python3 -I -c 'import socket
s=[socket.socket() for _ in range(4)]
[x.bind(("127.0.0.1",0)) for x in s]
print(*[x.getsockname()[1] for x in s])')"
    cat > "$T/audit.yaml" <<'YAML'
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
rules:
  - level: Metadata
    verbs: ["create", "update", "patch", "delete"]
    resources: [{group: "apps", resources: ["deployments", "deployments/scale"]}]
  - level: None
YAML
    # restrict_oom_score_adj: a host that withholds CAP_SYS_RESOURCE (some VMs) cannot start the control plane without it; elsewhere it changes nothing here.
    cat > "$T/kind.yaml" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
containerdConfigPatches:
- |-
  [plugins."io.containerd.cri.v1.runtime"]
    restrict_oom_score_adj = true
  [plugins."io.containerd.cri.v1.images".registry]
    config_path = "/etc/containerd/certs.d"
nodes:
- role: control-plane
  extraMounts:
  - {hostPath: $T/audit.yaml, containerPath: /etc/kubernetes/audit.yaml, readOnly: true}
  extraPortMappings:
  - {containerPort: 30081, hostPort: $p1, listenAddress: "127.0.0.1"}
  - {containerPort: 30082, hostPort: $p2, listenAddress: "127.0.0.1"}
  - {containerPort: 30083, hostPort: $p3, listenAddress: "127.0.0.1"}
  - {containerPort: 30090, hostPort: $p4, listenAddress: "127.0.0.1"}
  kubeadmConfigPatches:
  - |
    kind: ClusterConfiguration
    apiServer:
      extraArgs:
        audit-policy-file: /etc/kubernetes/audit.yaml
        audit-log-path: /var/log/kubernetes/audit.log
      extraVolumes:
      - {name: audit-policy, hostPath: /etc/kubernetes/audit.yaml, mountPath: /etc/kubernetes/audit.yaml, readOnly: true, pathType: File}
      - {name: audit-log, hostPath: /var/log/kubernetes, mountPath: /var/log/kubernetes, pathType: DirectoryOrCreate}
YAML
    echo "lab: creating the cluster $lab"
    kind create cluster --name "$lab" --config "$T/kind.yaml" --wait 180s > "$T/kind.log" 2>&1 || { tail -30 "$T/kind.log"; exit 1; }
    hosts="/etc/containerd/certs.d/localhost:$registry"
    docker exec "$lab-control-plane" mkdir -p "$hosts"
    printf '[host."http://%s:5000"]\n' "$lab-registry" | docker exec -i "$lab-control-plane" tee "$hosts/hosts.toml" >/dev/null
    docker network connect kind "$lab-registry" || exit 1
    for image in busybox:1.36 busybox:1.36.1; do
        docker pull -q "$image" >/dev/null && docker tag "$image" "localhost:$registry/$image" && docker push -q "localhost:$registry/$image" >/dev/null || { echo "FAIL: cannot put $image in the lab registry" >&2; exit 1; }
        echo "localhost:$registry/$image" >> "$T/lab-images"
    done
    for _ in $(seq 60); do docker exec "$lab-pg" pg_isready -U postgres -q && break; sleep 1; done
    printf '{"cluster":"%s","registry":%s,"pg":%s,"pgPassword":"%s","kubectl":"%s","ports":{"preview":%s,"staging":%s,"production":%s,"edge":%s}}\n' \
        "$lab" "$registry" "$pg" "$pg_password" "$(command -v kubectl)" "$p1" "$p2" "$p3" "$p4" > "$T/lab.json"
    LOKI_LAB="$T/lab.json" SHIP_LEGS=LAB bun --no-install --no-env-file "$ROOT/tests/min/fixtures/ship.ts" "$ROOT" "$T"
    rc=$?
    lab_down
    trap - EXIT
    left="$(docker ps -aq --filter "name=$lab" | wc -l | tr -d ' ')"
    echo "lab: $left containers of $lab left after cleanup"
    [ "$rc" = 0 ] && [ "$left" = 0 ]
    exit
fi

if [ "$#" -ne 0 ]; then
    if [ "$#" -ne 1 ] || [ "$1" != --journey ]; then
        echo "Usage: bash tests/min/delivery.sh [--journey|--tour|--lab]" >&2
        exit 2
    fi
    if [ ! -f "$ROOT/loki-ts/dist/loki.js" ] || [ ! -d "$ROOT/loki-ts/node_modules" ] ||
       [ ! -d "$ROOT/packages/control-plane/node_modules" ]; then
        echo "Use a source checkout with local dependencies and the built CLI. See docs/DEPLOYMENT.md." >&2
        exit 2
    fi
    cd "$ROOT" || exit 2
    echo "Checkout rehearsal | Two local pull requests, no hosted actions"
    echo "The plan, coding provider, code host and approvals are simulated. The tests, builds and Git merges run here."
    # Only the fixed local example runs. Show each result as it arrives, but a
    # successful ending requires the exact order, the final leg and a zero exit.
    if env -i PATH="$PATH" HOME="$HOME" TMPDIR="$T" LOKI_RUN_TMP="${LOKI_RUN_TMP:-}" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file \
        GIT_TERMINAL_PROMPT=0 DO_NOT_TRACK=1 LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 \
        npm_config_offline=true SHIP_LEGS=J28 bun --no-install --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/ship.ts" "$ROOT" "$T" 2>&1 \
        | journey_summary show "$T" && cat "$T/last-step"; then
        echo "Rehearsal complete. No production system changed."
        exit 0
    fi
    echo "Stopped. See the full local delivery check in docs/DEPLOYMENT.md for diagnostics." >&2
    exit 1
fi

echo "TEST: delivery stage (deploy on its Change, pipeline watch)"
[ -f "$ROOT/loki-ts/dist/loki.js" ] || { echo "delivery: build loki-ts/dist first (cd loki-ts && bun run build)" >&2; exit 2; }
# The walkthrough runs later, beside the drivers, on the PATH from before this suite's stubs.
TOUR_PATH="$PATH"
# The tour's worker is replaced by one that exits while a process it left holds its stdout open: the command returns and keeps every event line.
# Planted defect: tour.ts without the drain after the worker ends (it waits for the holder).
tourheld="$(cd "$ROOT/loki-ts" && TMPDIR="$T" TOUR_HOLDER="$T/tour-holder.pid" bun --no-env-file --config=/dev/null -e '
const { runDeliveryTour } = await import("./src/ship/tour.ts");
const spawn = Bun.spawn, log = console.log, said = [], out = [];
Bun.spawn = (_argv, o) => spawn(["/bin/sh", "-c", `i=0; while [ $i -lt 400 ]; do i=$((i+1)); echo "loki:store-event {\\"step\\":\\"building\\",\\"words\\":\\"line $i\\"}"; done; echo "loki:store-event {\\"step\\":\\"complete\\",\\"words\\":\\"done\\"}"; sleep 30 & echo $! >> "$0"`, process.env.TOUR_HOLDER], o);
console.log = (s) => said.push(s);
for (const json of [false, true]) {
  const at = Date.now(), rc = await runDeliveryTour(json), took = Date.now() - at;
  const n = json ? JSON.parse(said.at(-1)).events.length : said.filter((s) => s.startsWith("Sample: ")).length;
  out.push(`${rc} ${n} ${took < 15000}`);
}
// A worker that ends on its own leaves no 500 ms drain timer behind, so the command exits at once.
Bun.spawn = (_argv, o) => spawn(["/bin/sh", "-c", `echo "loki:store-event {\\"step\\":\\"complete\\",\\"words\\":\\"done\\"}"`], o);
const set = globalThis.setTimeout, clear = globalThis.clearTimeout, left = new Set();
globalThis.setTimeout = (f, ms, ...a) => { const t = set((...x) => { left.delete(t); f(...x); }, ms, ...a); if (ms === 500) left.add(t); return t; };
globalThis.clearTimeout = (t) => { left.delete(t); clear(t); };
const rc = await runDeliveryTour(true);
out.push(`${rc} ${left.size}`);
log(out.join(" | "));' 2>&1 | tail -1)"
if [ -f "$T/tour-holder.pid" ]; then while read -r p; do kill "$p" 2>/dev/null; done < "$T/tour-holder.pid"; fi
[ "$tourheld" = "0 401 true | 0 401 true | 0 0" ] && ok "tour: a worker that exits with its stdout held open: the command returns with every event line, with and without --json, and an ordinary end leaves no drain wait" || bad "tour: held stdout: $tourheld"
# every Bun entry the deploy block makes is logged, so "nothing configured" can show it never asks for the delivery writer
export LOKI_TS_ENTRY="$T/entry.mjs" C2_ENTRY_LOG="$T/entry.log"
printf 'require("fs").appendFileSync(process.env.C2_ENTRY_LOG, process.argv.slice(2).join(" ") + (process.env.VERCEL_TOKEN ? " [VERCEL_TOKEN]" : "") + "\\n");\nif (process.env.C2_PID_LOG) require("fs").appendFileSync(process.env.C2_PID_LOG, process.pid + " " + process.argv.slice(2).join(" ") + "\\n");\nif (process.env.C2_IGNORE_TERM) process.on("SIGTERM", () => {});\nawait import(%s);\n' "\"$ROOT/loki-ts/dist/loki.js\"" > "$LOKI_TS_ENTRY"
: > "$C2_ENTRY_LOG"
mkdir -p "$HOME/.loki/keys" && chmod 700 "$HOME/.loki/keys"
node -e 'const c=require("crypto");require("fs").writeFileSync(process.argv[1],c.generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600})' "$HOME/.loki/keys/receipt-ed25519.pem"

# stubs: vercel (exit STUB_RC; rollback exits 0) and gh (counts calls; answers from STUB_GH_DIR files)
BIN="$T/bin"; mkdir -p "$BIN"
cat > "$BIN/vercel" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" = rollback ] && { echo "rolled back"; exit 0; }
[ "${1:-}" = remove ] && { echo "remove=$*" >> "${STUB_ARGS_LOG:-/dev/null}"; exit "${STUB_RM_RC:-0}"; }
if [ "${1:-}" = --yes ] && [ -n "${STUB_SITE:-}" ]; then # a preview: what was uploaded becomes what the stand-in link serves
    rm -rf "$STUB_SITE"; mkdir -p "$STUB_SITE"; cp -R . "$STUB_SITE/"; echo "folder=$(basename "$PWD")" >> "${STUB_ARGS_LOG:-/dev/null}"
    echo "args=$*" >> "${STUB_ARGS_LOG:-/dev/null}"; echo "building with $5 https://inspect.example/build" >&2
    [ "${STUB_RC:-0}" = 0 ] && echo "$STUB_LINK"; exit "${STUB_RC:-0}"
fi
echo "token=${VERCEL_TOKEN:-none}" >> "${STUB_ENV_LOG:-/dev/null}"
echo "args=$*" >> "${STUB_ARGS_LOG:-/dev/null}"
echo "Deploying (stub)"; [ -n "${STUB_LIVE:-}" ] && echo "$STUB_LIVE"; exit "${STUB_RC:-0}"
SH
cat > "$BIN/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "${STUB_GH_LOG:?}"
case "$1 $2" in
  "pr view") f="${STUB_GH_DIR:-/nonexistent}/pr.json" ;;
  "run list") f="${STUB_GH_DIR:-/nonexistent}/runs.json" ;;
  *) exit 1 ;;
esac
[ -f "${STUB_GH_DIR:-/nonexistent}/fail" ] && { echo "API rate limit exceeded" >&2; exit 1; }
[ -f "$f" ] && { cat "$f"; exit 0; }
exit 1
SH
cat > "$BIN/neon" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "${STUB_NEON_LOG:-/dev/null}"
case "$1 $2" in
  "projects create") [ "${STUB_NEON_RC:-0}" != kill ] || kill -9 $$
     [ "${STUB_NEON_RC:-0}" = 0 ] || { echo "ERROR: project limit reached" >&2; exit "$STUB_NEON_RC"; }
     printf '{"project":{"id":"quiet-moon-%s","name":"%s"},"connection_uris":[{"connection_uri":"postgresql://app:pw-of-this-preview@db.example/neondb?sslmode=require"}]}\n' "$(wc -l < "$STUB_NEON_LOG" | tr -d ' ')" "$4" ;;
  "projects delete") exit "${STUB_NEON_RM_RC:-0}" ;;
  *) exit 9 ;;
esac
SH
chmod +x "$BIN/vercel" "$BIN/gh" "$BIN/neon"
export PATH="$BIN:$PATH" STUB_GH_LOG="$T/gh.log"
: > "$STUB_GH_LOG"
# scripts/local-ci.sh may run this suite as parts p/k: every part runs its share of the legs of ship and ship-program, and part 1 also everything else.
DPART="${LOCAL_CI_PART:-1/1}"
unset SHIP_PART
gh_calls() { wc -l < "$STUB_GH_LOG" | tr -d ' '; }
if [ "${DPART%/*}" = 1 ]; then # the rows of this file up to the drivers

# the person's yes for each deploy target the legs use (policy.sh covers asking for it and a target without one)
YES="$(for t in vercel-production vercel-staging vercel-preview; do printf '%s"%s":{"by":"tester","at":"2026-12-21T09:00:00Z"}' "${sep:-}" "$t"; sep=,; done)"
# a nextjs repo with one commit; Loki's own .loki folder is ignored as it is in a real run, so a sealed run leaves the tree clean
mkrepo() {
    local r="$T/repo-$1"
    mkdir -p "$r/public" && git -C "$r" init -q && git -C "$r" config user.email t@example.com && git -C "$r" config user.name t
    printf '{"dependencies":{"next":"14"}}\n' > "$r/package.json"; printf 'x\n' > "$r/public/a.txt"
    git -C "$r" add -A && git -C "$r" commit -qm init
    mkdir -p "$r/.loki"; printf '*\n' > "$r/.loki/.gitignore"
    printf '{"deploy_targets":{%s}}\n' "$YES" > "$r/.loki/policies.json"
    printf '%s' "$r"
}
# sealrun <repo> <change_id> [ok|hand|badsig]: a Loki run whose receipt sealed HEAD. ok: a receipt `loki verify` reads VERIFIED (signed with this
# HOME's receipt key) and a log the Control Plane attests (receipt.sealed, run.completed, a signed log.sealed). hand: a hand-written {"head_sha"}.
# badsig: the ok receipt with its attestation signature changed.
cat > "$T/seal.ts" <<'TS'
import { createHash, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [ROOT, runsDir, runId, changeId, head, mode] = process.argv.slice(2) as string[];
const { signReceipt, loadSigningKey } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
const { proofBlock } = await import(join(ROOT, "loki-ts/src/util/label_gate.ts"));
const d = join(runsDir, runId); mkdirSync(d, { recursive: true });
if (mode === "hand") { writeFileSync(join(d, "receipt.json"), JSON.stringify({ head_sha: head })); writeFileSync(join(d, "events.jsonl"), JSON.stringify({ v: 1, seq: 0, ts: "2026-12-09T09:00:00.000Z", run: runId, type: "run.started", stage: null, data: { change_id: changeId } }) + "\n"); process.exit(0); }
const lines: string[] = [];
const add = (type: string, stage: string | null, data: object) => lines.push(JSON.stringify({ v: 1, seq: lines.length, ts: `2026-12-09T09:00:0${lines.length}.000Z`, run: runId, type, stage, data }));
add("run.started", null, { task_source: "text", provider: "claude", model: "sonnet", change_id: changeId });
const repo = join(runsDir, "..", "..");
const tree = execFileSync("git", ["-C", repo, "rev-parse", `${head}^{tree}`], { encoding: "utf8" }).trim();
// the record a VERIFIED receipt carries, made by the product's own function as seal.ts does: one test that was there before, failed without the change and passes with it
const proof = proofBlock([{ id: "test/app.test.js: greets", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: { text: "assert.equal(greet(), 'hi')", line: 3 }, rests_on: { kept: ["greet"], invented: [] }, kept_lines_ran: ["app.js:1"] }], { defects: [], tree });
const r: Record<string, unknown> = { schema: "loki.v10.receipt/1", run_id: runId, head_sha: head, tree, base_sha: head, diff_sha256: createHash("sha256").update("").digest("hex"), verdict: "VERIFIED", proof, events_sha256: createHash("sha256").update(lines.join("\n") + "\n").digest("hex"), time: { stages: {} } };
r.receipt_sha256 = computeReceiptHash(r);
const s = signReceipt(runId, r.receipt_sha256 as string);
r.verification = { jwt: mode === "badsig" ? s.jwt!.slice(0, -6) + "AAAAAA" : s.jwt, kid: s.kid };
add("receipt.sealed", "seal", { verdict: "VERIFIED", signed: true, kid: s.kid, receipt_sha256: r.receipt_sha256, path: `.loki/runs/${runId}/receipt.json` });
add("run.completed", null, { verdict: "VERIFIED", not_proven: [], wall_s: 3 });
const sha = createHash("sha256").update(lines.join("\n") + "\n").digest("hex");
add("log.sealed", null, { tampered: false, kid: s.kid, events_sha256: sha, sig: sign(null, Buffer.from(`${sha}:false`), loadSigningKey(false)!).toString("base64url") });
writeFileSync(join(d, "events.jsonl"), lines.join("\n") + "\n");
writeFileSync(join(d, "receipt.json"), JSON.stringify(r, null, 2));
TS
sealrun() { bun "$T/seal.ts" "$ROOT" "$1/.loki/runs" "e10-20261209T090000Z-$2" "$2" "$(git -C "$1" rev-parse HEAD)" "${3:-ok}" >/dev/null 2>&1 || bad "sealrun $2 failed"; }
# run <repo> [VAR=value...]: `loki deploy --execute` in the repo, as the TypeScript entry runs it; OUT, ERR, RC. H_URL, H_RB, DEST, CANARY and ENVF become
# --health-url, --auto-rollback, --destination, --canary and --env-file.
run() {
    local repo="$1" kv; shift
    local -a fl=(--execute --no-clip) ev=()
    for kv in "$@"; do
        case "$kv" in H_URL=*) fl+=(--health-url "${kv#H_URL=}") ;; H_RB=true) fl+=(--auto-rollback) ;; DEST=*) fl+=(--destination "${kv#DEST=}") ;; CANARY=1) fl+=(--canary) ;; ENVF=*) fl+=(--env-file "${kv#ENVF=}") ;; *) ev+=("$kv") ;; esac
    done
    (cd "$repo" && env ${ev[@]+"${ev[@]}"} bun "$LOKI_TS_ENTRY" deploy "${fl[@]}") >"$T/out" 2>"$T/err"
    RC=$?; OUT="$(cat "$T/out")"; ERR="$(cat "$T/err")"
}
mask() { sed -E 's#[^ ]*\.loki/deploys/[0-9TZ]+-[0-9]+\.json#<record>#g; s#[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z#<ts>#g; s#\([0-9a-f]{12}\)#(<sha>)#g; s#/repo-[A-Za-z0-9-]+/#/<repo>/#g; s#e10-[0-9TZ]+-[A-Za-z0-9-]+#<run>#g' <<< "$1"; }
CLOSED="http://127.0.0.1:9/health"
HE=(LOKI_DEPLOY_HEALTH_ATTEMPTS=1 LOKI_DEPLOY_HEALTH_INTERVAL=0)
stream() { cat "$1/.loki/delivery/events.jsonl" 2>/dev/null; }
jf() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const ls=s.trim().split("\n").filter(Boolean);const e=JSON.parse(ls[ls.length-1]);let v=e;for(const k of process.argv[1].split("."))v=v==null?undefined:v[k];process.stdout.write(v===undefined?"<absent>":v===null?"<null>":typeof v==="object"?JSON.stringify(v):String(v))})' "$1"; }

# ---- D1. nothing configured: the lines the deploy always printed, no gh call, no delivery file ----
for case in ok:0 fail:3 rb:5; do
    name="${case%%:*}" rc="${case##*:}"
    extra=(STUB_RC="$([ "$name" = fail ] && echo 3 || echo 0)"); [ "$name" = rb ] && extra+=(H_URL="$CLOSED" H_RB=true "${HE[@]}")
    R2="$(mkrepo "d1n-$name")"; sealrun "$R2" "chg-d1-$name"; run "$R2" "${extra[@]}"
    want="Evidence gate PASSED.*Running: vercel --prod"; [ "$name" = rb ] && want="Rolling back: vercel rollback"
    { [ "$name" = rb ] && grep -q "$want" <<< "$ERR"; } || { [ "$name" != rb ] && grep -q "Running: vercel --prod" <<< "$OUT" && grep -q "Evidence gate PASSED" <<< "$OUT"; } \
        && [ "$RC" = "$rc" ] && [ ! -e "$R2/.loki/delivery" ] \
        && ok "D1 nothing configured, deploy $name: gate passed, the deploy ran, exit $RC; no .loki/delivery" \
        || bad "D1 $name: rc $RC (want $rc) out=$(mask "$OUT" | head -5 | tr '\n' '|') err=$(mask "$ERR" | head -5 | tr '\n' '|')"
done
R="$(mkrepo d1s)"
out="$(cd "$R" && TARGET_DIR="$R" bun "$LOKI_TS_ENTRY" deploy status 12 --no-clip 2>&1)"
grep -q "Detected nextjs project" <<< "$out" && ok "D1 nothing configured: 'loki deploy status 12' is the deploy advisory" || bad "D1 deploy status: $out"
[ "$(gh_calls)" = 0 ] && ok "D1 nothing configured: zero gh calls across the deploy and status invocations" || bad "D1 gh calls: $(gh_calls)"
! grep -q 'internal delivery' "$C2_ENTRY_LOG" && ok "D1 nothing configured: the delivery writer is never started" || bad "D1 bun entries: $(tr '\n' ';' < "$C2_ENTRY_LOG")"

# mkrecord <repo> <name>: a signed loki.deploy/1 record for the repo's HEAD, written the way the deploy writes it, for the legs that test the writer alone
mkrecord() {
    local r="$1" n="$2" h; h="$(git -C "$r" rev-parse HEAD)"; mkdir -p "$r/.loki/deploys"
    printf '{"schema":"loki.deploy/1","head_sha":"%s","anchor_sha":"%s","exit_code":0,"health_status":"unchecked","rollback_attempted":false,"finished_at":"2026-12-09T10:00:00Z","target":"vercel","destination":"production"}\n' "$h" "$h" > "$r/.loki/deploys/$n.json"
    (cd "$r" && bun "$LOKI_TS_ENTRY" engine10 verify --sign-deploy "$r/.loki/deploys/$n.json" >/dev/null 2>&1)
}

# ---- D2. record_deploys: a signed performed deploy on its Change ----
printf '{"record_deploys": true}\n' > "$HOME/.loki/delivery.json"
R="$(mkrepo d2)"; sealrun "$R" chg-d2; run "$R" LOKI_CHANGE_ID=chg-d2; d2_out="$(mask "$OUT")"; d2_rc=$RC
grep -q "Deploy command exited 0" <<< "$OUT" && [ "$d2_rc" = 0 ] && ok "D2 recording on: the deploy's stdout and exit code are the deploy's own" || bad "D2 stdout or rc changed ($d2_rc)"
S="$(stream "$R")"
[ "$(wc -l <<< "$S" | tr -d ' ')" = 1 ] && [ "$(jf type <<< "$S")" = deploy.recorded ] && ok "D2 one deploy.recorded line appended to .loki/delivery/events.jsonl" || bad "D2 stream: $S"
got="$(jf data.change_id <<< "$S")|$(jf data.status <<< "$S")|$(jf data.source <<< "$S")|$(jf data.environment <<< "$S")|$(jf data.commit <<< "$S")|$(jf data.signature.alg <<< "$S")"
[ "$got" = "chg-d2|succeeded|performed:loki|production|$(git -C "$R" rev-parse HEAD)|EdDSA" ] && ok "D2 the event names the change, status succeeded, performed:loki, production, the commit, and is signed ($got)" || bad "D2 event fields: $got"
rsha="$(shasum -a 256 "$(ls "$R"/.loki/deploys/*.json | sed -n '1p')" | cut -d' ' -f1)"
[ "$(jf data.record_sha256 <<< "$S")" = "$rsha" ] && ok "D2 record_sha256 is the sha256 of the signed deploy record file" || bad "D2 record_sha256 $(jf data.record_sha256 <<< "$S") vs $rsha"
# the Change comes from the receipt of the deployed commit (lane A2's runChangeIdForCommit); the deploy's policy decision gives decision_id
R="$(mkrepo d2p)"; H="$(git -C "$R" rev-parse HEAD)"; sealrun "$R" chg-run; mkdir -p "$R/.loki/policy"
printf '{"v":1,"seq":0,"ts":"2026-12-09T10:00:00Z","run":"change-policy","type":"policy.decided","stage":null,"data":{"id":"%s","action":"deploy","decision":"allow","inputs":{"point":"pre_deployment","action":"deploy","subject":"%s"},"change_id":"chg-run"}}\n' "$(printf '%064d' 1)" "$H" > "$R/.loki/policy/events.jsonl"
run "$R"; S="$(stream "$R")"
[ "$(jf data.change_id <<< "$S")|$(jf data.decision_id <<< "$S")" = "chg-run|$(printf '%064d' 1)" ] && ok "D2 with no LOKI_CHANGE_ID the Change comes from the sealed run's receipt and decision_id from the deploy's policy decision" || bad "D2 policy chain: $(jf data.change_id <<< "$S") $(jf data.decision_id <<< "$S")"
# the same chain with the real policy engine: check.js records the deploy decision (as the deploy gate asks it) on the same Change
R="$(mkrepo d2real)"; H="$(git -C "$R" rev-parse HEAD)"; sealrun "$R" chg-real; printf '{"actions":{"deploy":"allow"},"deploy_targets":{%s}}' "$YES" > "$R/.loki/policies.json"
(cd "$R" && env -i PATH="$PATH" HOME="$HOME" LOKI_PROJECT_DIR="$R" LOKI_POLICY_RECORD=1 node "$ROOT/src/policies/check.js" pre_deployment "{\"action\":\"deploy\",\"subject\":\"$H\"}" >/dev/null 2>&1)
DID="$(sed -n 's/.*"type":"policy.decided".*"id":"\([0-9a-f]\{64\}\)".*/\1/p' "$R/.loki/policy/events.jsonl" | sed -n '1p')"
DCID="$(sed -n 's/.*"type":"policy.decided".*"change_id":"\([^"]*\)".*/\1/p' "$R/.loki/policy/events.jsonl" | sed -n '1p')"
run "$R"; S="$(stream "$R")"
[ -n "$DID" ] && [ "$(jf data.decision_id <<< "$S")|$(jf data.change_id <<< "$S")|$DCID" = "$DID|chg-real|chg-real" ] && ok "D2 a decision check.js recorded is the deploy's decision_id, and the decision and the deploy name the same Change" || bad "D2 real decision: did=$DID dcid=$DCID event=$(jf data <<< "$S")"
# D8: no policy file, no LOKI_CHANGE_ID: the commit a sealed run produced is recorded on that run's Change; a malformed override is ignored
R="$(mkrepo d8)"; sealrun "$R" chg-d8; run "$R"; S="$(stream "$R")"
[ ! -e "$R/.loki/policy" ] && [ "$(jf data.change_id <<< "$S")" = chg-d8 ] && ok "D8 no policy file and no LOKI_CHANGE_ID: the deploy of a commit a sealed run produced is on that run's Change" || bad "D8 receipt link: $(jf data <<< "$S") err $ERR"
R="$(mkrepo d8b)"; sealrun "$R" chg-d8b; run "$R" LOKI_CHANGE_ID='bad id!'; S="$(stream "$R")"
[ "$(jf data.change_id <<< "$S")" = chg-d8b ] && ok "D8 a LOKI_CHANGE_ID that fails the change id format is not used; the receipt's Change is" || bad "D8 bad override: $(jf data <<< "$S")"
# D9: a deploy record for a commit no run produced (a deploy of something Loki did not build): nothing recorded, one line saying why, the writer exits 0, even
# when its policy decision names a change of its own (policy:deploy:...)
R="$(mkrepo d9)"; mkdir -p "$R/.loki/policy"
printf '{"v":1,"seq":0,"ts":"2026-12-09T10:00:00Z","run":"change-policy","type":"policy.decided","stage":null,"data":{"id":"%s","action":"deploy","decision":"allow","inputs":{"point":"pre_deployment","action":"deploy","subject":"%s"},"change_id":"policy:deploy:x"}}\n' "$(printf '%064d' 2)" "$(git -C "$R" rev-parse HEAD)" > "$R/.loki/policy/events.jsonl"
mkrecord "$R" d9; ERR="$(cd "$R" && bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/d9.json" 2>&1 >/dev/null)"; RC=$?
[ ! -s "$R/.loki/delivery/events.jsonl" ] && [ "$RC" = 0 ] && [ "$(grep -c 'not linked to a Change: no Loki run receipt' <<< "$ERR")" = 1 ] && ok "D9 a commit no run sealed is not linked: no event, one stderr line naming why, exit 0" || bad "D9 unlinked: rc $RC err $ERR"
# a machine with no usable key: the sealing receipt cannot be verified, so the signed record is not linked (one line)
R="$(mkrepo d2u)"; sealrun "$R" chg-d2u; mkrecord "$R" d2u; ERR="$(cd "$R" && LOKI_RECEIPT_SIGNING_KEY="not a key" bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/d2u.json" 2>&1 >/dev/null)"
[ ! -s "$R/.loki/delivery/events.jsonl" ] && [ "$(grep -c 'does not verify' <<< "$ERR")" = 1 ] && ok "D2 with no usable key the sealing receipt cannot be verified, so the deploy is not linked (one line)" || bad "D2 no key: $ERR $(stream "$R")"
# D11 (S2): the link is trusted only through a receipt that verifies; the deploy gate refuses such a receipt, and the writer, read alone, does not link it
for m in hand badsig; do
    R="$(mkrepo "d11-$m")"; sealrun "$R" "chg-$m" "$m"; run "$R"
    [ "$RC" = 1 ] && grep -q "REFUSED: not deploying" <<< "$ERR" && [ ! -d "$R/.loki/deploys" ] && ok "D11 a $m receipt naming the commit does not pass the deploy gate: nothing ran" || bad "D11 $m gate: rc $RC err $ERR"
    mkrecord "$R" "d11-$m"; ERR="$(cd "$R" && bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/d11-$m.json" 2>&1 >/dev/null)"; RC=$?
    [ ! -s "$R/.loki/delivery/events.jsonl" ] && [ "$(grep -c 'does not verify' <<< "$ERR")" = 1 ] && [ "$RC" = 0 ] && ok "D11 a $m receipt naming the commit does not link a deploy record: nothing recorded, one line" || bad "D11 $m: rc $RC err $ERR stream $(stream "$R")"
done
R="$(mkrepo d11-ok)"; sealrun "$R" chg-ok11; run "$R"; S="$(stream "$R")"
[ "$(jf data.change_id <<< "$S")" = chg-ok11 ] && [ "$(jf data.receipt_sha256 <<< "$S")" = "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).receipt_sha256)' "$R/.loki/runs/e10-20261209T090000Z-chg-ok11/receipt.json")" ] && ok "D11 a VERIFIED receipt links the deploy and its digest is the one the verifier computed" || bad "D11 ok: $(jf data <<< "$S")"
# a record with no signature while this machine has a key: the event is not signed either
R="$(mkrepo d2h)"; H="$(git -C "$R" rev-parse HEAD)"; mkdir -p "$R/.loki/deploys"
printf '{"schema":"loki.deploy/1","head_sha":"%s","exit_code":0,"health_status":"unchecked","rollback_attempted":false}\n' "$H" > "$R/.loki/deploys/hand.json"
sealrun "$R" chg-d2h; (cd "$R" && bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/hand.json" >/dev/null 2>&1); S="$(stream "$R")"
[ "$(jf data.change_id <<< "$S")|$(jf data.signature <<< "$S")" = "chg-d2h|<absent>" ] && ok "D2 an unsigned deploy record is not signed into an event even though this machine holds the key" || bad "D2 hand record: $S"
# a signed record with no finished_at: the event is written unsigned with one line (the Control Plane never orders by an unsigned time)
R="$(mkrepo d2t)"; H="$(git -C "$R" rev-parse HEAD)"; mkdir -p "$R/.loki/deploys"
printf '{"schema":"loki.deploy/1","head_sha":"%s","exit_code":0,"health_status":"unchecked","rollback_attempted":false}\n' "$H" > "$R/.loki/deploys/nt.json"
(cd "$R" && bun "$LOKI_TS_ENTRY" engine10 verify --sign-deploy "$R/.loki/deploys/nt.json" >/dev/null 2>&1)
sealrun "$R" chg-d2t; e="$(cd "$R" && bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/nt.json" 2>&1 >/dev/null)"; S="$(stream "$R")"
grep -q '"signature"' "$R/.loki/deploys/nt.json" && [ "$(jf data.signature <<< "$S")" = "<absent>" ] && [ "$(grep -c 'no finished_at' <<< "$e")" = 1 ] && ok "D2 a signed deploy record with no finished_at gives an unsigned event and one line" || bad "D2 no finished_at: $e $S"
# the Control Plane counts the real writer's event
cat > "$T/cp.ts" <<'TS'
import { readFileSync } from "node:fs";
import { join } from "node:path";
const [ROOT, DB, SHIPREPO, NORUNS, ...files] = process.argv.slice(2);
const { createApp } = await import(join(ROOT!, "packages/control-plane/src/server/app.ts"));
const { backfill } = await import(join(ROOT!, "packages/control-plane/src/shipper/backfill.ts"));
const cp = createApp({ dbPath: DB });
const out: unknown[] = [];
// the shipper path: a repo with a delivery stream and no .loki/runs ships the stream through backfill
const fetchImpl = ((u: string, init: RequestInit) => cp.app.request(new URL(u).pathname, init)) as unknown as typeof fetch;
const env = { LOKI_CONTROL_URL: "http://cp.invalid", HOME: process.env.HOME };
const b0 = await backfill({ repoDir: NORUNS!, env, attempts: 1, fetchImpl });
const nr = await (await cp.app.request("/v1/changes/chg-norun")).json() as any;
out.push(["no-runs", b0.runs, nr.status, nr.deploys?.at(-1)?.counted]);
const b = await backfill({ repoDir: SHIPREPO!, env, attempts: 1, fetchImpl });
const shipped = await (await cp.app.request("/v1/changes/chg-d2")).json() as any;
out.push(["shipped", b.runs, b.failed.length, shipped.status, shipped.deploys?.at(-1)?.counted]);
for (const f of files) {
  const evs = readFileSync(f!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const r = await cp.app.request("/v1/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: `src-${out.length}`, run_id: evs[0].run, events: evs }) });
  const d = await (await cp.app.request(`/v1/changes/${evs[evs.length - 1].data.change_id}`)).json() as any;
  out.push([r.status, d.status, d.deploys?.at(-1)?.counted, d.deploys?.at(-1)?.signed, d.deploys?.at(-1)?.source, d.unsigned_deploy_count]);
}
cp.close();
console.log(JSON.stringify(out));
TS
NR="$T/repo-norun"; mkdir -p "$NR/.loki/delivery"; sed 's/"change_id":"chg-d2"/"change_id":"chg-norun"/' "$T/repo-d2/.loki/delivery/events.jsonl" > "$NR/.loki/delivery/events.jsonl"
cpres="$(cd "$T" && LOKI_CONTROL_ALLOW_TEMP_SOURCES=1 bun "$T/cp.ts" "$ROOT" "$T/cp.db" "$T/repo-d2" "$NR" "$T/repo-d2/.loki/delivery/events.jsonl" "$T/repo-d2h/.loki/delivery/events.jsonl" 2>/dev/null)"
[ "$cpres" = '[["no-runs",1,"recorded",false],["shipped",2,0,"deployed",true],[200,"deployed",false,true,"performed:loki",1],[200,"recorded",false,false,"performed:loki",1]]' ] && ok "D2 backfill ships a stream from a repo with no .loki/runs (listed, nothing to bind it); it ships the sealing run and the stream, and the Control Plane counts the signed deploy (deployed); the same event posted again from another source is listed, signed but uncounted; the unsigned one is uncounted" || bad "D2 control plane: $cpres"

# D10 (M3a): LOKI_CHANGE_ID names a Change only when a run of that Change sealed the deployed commit
R="$(mkrepo d10)"; mkrecord "$R" d10; ERR="$(cd "$R" && LOKI_CHANGE_ID=victim bun "$LOKI_TS_ENTRY" internal delivery-record "$R/.loki/deploys/d10.json" 2>&1 >/dev/null)"; RC=$?
[ ! -s "$R/.loki/delivery/events.jsonl" ] && [ "$(grep -c 'LOKI_CHANGE_ID=victim was ignored' <<< "$ERR")" = 1 ] && [ "$RC" = 0 ] && ok "D10 LOKI_CHANGE_ID=victim on a commit no run sealed: nothing recorded, one line says the override was ignored and why" || bad "D10 victim: rc $RC err $ERR stream $(stream "$R")"
R="$(mkrepo d10b)"; sealrun "$R" chg-real10; run "$R" LOKI_CHANGE_ID=victim; S="$(stream "$R")"
[ "$(jf data.change_id <<< "$S")" = chg-real10 ] && [ "$(jf data.run_id <<< "$S")" = e10-20261209T090000Z-chg-real10 ] && [ -n "$(jf data.receipt_sha256 <<< "$S" | tr -d '<>nul')" ] && ok "D10 LOKI_CHANGE_ID=victim on a commit chg-real10's run sealed: recorded on chg-real10 with that run's id and receipt digest" || bad "D10 override on a sealed commit: $(jf data <<< "$S")"

# D13 (S4): a line with a huge seq does not choose the next seq: two deploys after it get distinct seqs (the line count)
R="$(mkrepo d13)"; sealrun "$R" chg-d13; mkdir -p "$R/.loki/delivery"
printf '{"v":1,"seq":9007199254740991,"ts":"2026-12-09T10:00:00Z","run":"change-delivery","type":"deploy.recorded","stage":null,"data":{"change_id":"x","environment":"p","status":"failed"}}\n' > "$R/.loki/delivery/events.jsonl"
run "$R"; git -C "$R" commit -q --allow-empty -m two; sealrun "$R" chg-d13b; run "$R"
seqs="$(node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(l=>JSON.parse(l).seq).join(","))' "$R/.loki/delivery/events.jsonl")"
[ "$seqs" = "9007199254740991,1,2" ] && ok "D13 a hand-written seq 9007199254740991 does not choose the next seq: the two deploys after it are 1 and 2" || bad "D13 seqs: $seqs"

# ---- D3. failed and rolled back ----
R="$(mkrepo d3f)"; sealrun "$R" chg-d3f; run "$R" STUB_RC=3; S="$(stream "$R")"
[ "$RC" = 3 ] && [ "$(jf data.status <<< "$S")" = failed ] && ok "D3 a deploy that exited 3 exits 3 and is recorded failed" || bad "D3 failed: rc $RC status $(jf data.status <<< "$S")"
R="$(mkrepo d3r)"; sealrun "$R" chg-d3r; run "$R" H_URL="$CLOSED" H_RB=true "${HE[@]}"; S="$(stream "$R")"
[ "$RC" = 5 ] && [ "$(jf data.status <<< "$S")|$(jf data.rollback <<< "$S")|$(jf data.health <<< "$S")" = 'rolled_back|{"exit":0,"post_health":"FAILED_HEALTH"}|FAILED_HEALTH' ] \
    && ok "D3 a failed health check with an auto rollback exits 5 as before and is recorded rolled_back with the rollback facts" || bad "D3 rollback: rc $RC $(jf data <<< "$S")"
R="$(mkrepo d3h)"; sealrun "$R" chg-d3h; run "$R" H_URL="$CLOSED" "${HE[@]}"; S="$(stream "$R")"
[ "$RC" = 4 ] && [ "$(jf data.status <<< "$S")" = failed ] && ok "D3 a deploy that exited 0 but failed its health check (exit 4) is recorded failed, never succeeded" || bad "D3 health: rc $RC $(jf data.status <<< "$S")"

# ---- D4. a write failure or a stuck writer never changes the deploy ----
R="$(mkrepo d4)"; mkdir -p "$R/.loki"; printf 'not a dir' > "$R/.loki/delivery"
sealrun "$R" chg-d4; run "$R" STUB_RC=3; d4="$(mask "$OUT")|$RC"; d4err="$ERR"
R0="$(mkrepo d4base)"; sealrun "$R0" chg-d4base; run "$R0" STUB_RC=3 LOKI_DATA_DIR="$T/no-settings"
[ "$d4" = "$(mask "$OUT")|$RC" ] && [ "$(grep -c 'not on its Change' <<< "$d4err")" = 1 ] && ok "D4 the stream cannot be written: stdout and exit 3 as with recording off, one stderr line" || bad "D4 write failure: $d4 vs $(mask "$OUT")|$RC; err $d4err"
l_exit="$(grep -n 'Deploy command exited 3' <<< "$d4err" | cut -d: -f1)"; l_rec="$(grep -n 'not on its Change' <<< "$d4err" | cut -d: -f1)"
[ -n "$l_exit" ] && [ -n "$l_rec" ] && [ "$l_exit" -lt "$l_rec" ] && ok "D4 the record line comes after the deploy's own result lines (stderr line $l_exit, then $l_rec)" || bad "D4 order: exit line $l_exit, record line $l_rec"
R="$(mkrepo d4l)"; mkdir -p "$R/.loki/delivery"; : > "$R/.loki/delivery/events.jsonl.lock"
sealrun "$R" chg-d4l; t0=$(date +%s); run "$R" LOKI_DELIVERY_RECORD_TICKS=5; t1=$(date +%s)
[ "$RC" = 0 ] && [ "$(grep -c 'took too long' <<< "$ERR")" = 1 ] && ! grep -q 'locked by another writer' <<< "$ERR" && [ $((t1 - t0)) -lt 10 ] && [ ! -s "$R/.loki/delivery/events.jsonl" ] && ok "D4 a stuck writer is stopped at the bound: exit 0, one stderr line, $((t1 - t0)) s" || bad "D4 stuck: rc $RC $((t1 - t0)) s err $ERR"

R="$(mkrepo d4k)"; mkdir -p "$R/.loki/delivery"; : > "$R/.loki/delivery/events.jsonl.lock"; : > "$T/pids"
sealrun "$R" chg-d4k; run "$R" LOKI_DELIVERY_RECORD_TICKS=5 C2_PID_LOG="$T/pids" C2_IGNORE_TERM=1; wpid="$(sed -n 's/^\([0-9]*\) internal delivery-record.*/\1/p' "$T/pids" | sed -n 1p)"
for _ in $(seq 1 10); do kill -0 "$wpid" 2>/dev/null || break; sleep 0.05; done
[ -n "$wpid" ] && ! kill -0 "$wpid" 2>/dev/null && [ "$RC" = 0 ] && ok "D4 a stuck writer that ignores SIGTERM is killed at the bound, not left running" || bad "D4 writer pid '$wpid' alive or rc $RC: $ERR"

# ---- D5. the pipeline watch (observed) ----
R="$(mkrepo d5)"; git -C "$R" remote add origin https://github.com/acme/web.git
mkdir -p "$R/.loki/runs/e10-20261209T100000Z-aaaa"
printf '%s\n' '{"v":1,"seq":0,"ts":"2026-12-09T10:00:00Z","run":"e10-20261209T100000Z-aaaa","type":"run.started","stage":null,"data":{"change_id":"chg-d5"}}' \
    '{"v":1,"seq":1,"ts":"2026-12-09T10:01:00Z","run":"e10-20261209T100000Z-aaaa","type":"pr.opened","stage":null,"data":{"url":"https://github.com/acme/web/pull/7"}}' > "$R/.loki/runs/e10-20261209T100000Z-aaaa/events.jsonl"
printf '{"record_deploys": true, "repos": {"acme/web": {"provider": "github_actions", "workflow": "deploy.yml", "environment": "production"}}}\n' > "$HOME/.loki/delivery.json"
G="$T/gh-d5"; mkdir -p "$G"; M="$(printf '%040d' 5 | tr 0 c)"
printf '{"state":"MERGED","mergedAt":"2026-12-09T11:00:00Z","mergeCommit":{"oid":"%s"}}' "$M" > "$G/pr.json"
printf '[{"databaseId":991,"status":"completed","conclusion":"success","url":"https://github.com/acme/web/actions/runs/991","createdAt":"2026-12-09T11:01:00Z","headSha":"%s"}]' "$M" > "$G/runs.json"
ds() { (cd "$R" && STUB_GH_DIR="$G" TARGET_DIR="$R" bun "$LOKI_TS_ENTRY" deploy status "$@" 2>&1); }
c0=$(gh_calls); o="$(ds 7)"; c1=$(gh_calls); S="$(stream "$R")"
[ "$((c1 - c0))" = 2 ] && [ "$(jf data.source <<< "$S")|$(jf data.status <<< "$S")|$(jf data.signature <<< "$S")|$(jf data.url <<< "$S")" = "observed:github_actions|succeeded|<absent>|https://github.com/acme/web/actions/runs/991" ] \
    && ok "D5 a merged PR's workflow run is recorded observed, succeeded, unsigned, with its run URL; two gh calls" || bad "D5 observe: calls $((c1 - c0)) $(jf data <<< "$S")"
# The observed deploy's time is when Loki read the pipeline (observed_at, the wall clock), so the line is pinned to the stream's value, not a date.
d5at="$(jf data.observed_at <<< "$S")"
[[ "$d5at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && has "D5 loki deploy status shows the deploy as observed, not signed by Loki, at its observed_at" "$o" "production: succeeded at $d5at (observed" || bad "D5 observed_at is not an ISO time: $d5at"
has "D5 loki deploy status marks it observed" "$o" "(observed (github_actions, not signed by Loki))"
o2="$(ds 7)"; [ "$(stream "$R" | wc -l | tr -d ' ')" = 1 ] && ok "D5 the same run and status read again is not recorded twice" || bad "D5 duplicate: $(stream "$R" | wc -l)"
: > "$G/fail"; c0=$(gh_calls); o3="$(ds 7)"; rm -f "$G/fail"
[ "$(stream "$R" | wc -l | tr -d ' ')" = 1 ] && [ "$(grep -c 'GitHub rate limit' <<< "$o3")" = 1 ] && has "D5 a rate limit keeps the previous value" "$o3" "observed (github_actions," || bad "D5 rate limit: $o3"

# ---- D6. hostile input is inert ----
printf '{"repos": {"acme/web": {"provider": "github_actions", "workflow": "$(touch %s/pwned)", "environment": "production"}}}\n' "$T" > "$HOME/.loki/delivery.json"
c0=$(gh_calls); o="$(ds 7)"
[ "$(gh_calls)" = "$c0" ] && [ ! -e "$T/pwned" ] && has "D6 a workflow name with shell syntax is refused by the settings check, no gh call" "$o" "delivery settings ignored" || bad "D6 hostile workflow: calls $(( $(gh_calls) - c0 )) $o"
printf '{"repos": {"acme/web": {"provider": "github_actions", "workflow": "deploy.yml", "environment": "production"}}}\n' > "$HOME/.loki/delivery.json"
printf '[{"databaseId":"12; touch %s/pwned2","status":"completed","conclusion":"success","url":"https://evil.example/x","headSha":"%s"},{"databaseId":992,"status":"in_progress","conclusion":"","url":"javascript:alert(1)//github.com/acme/web/actions/runs/992","headSha":"%s"}]' "$T" "$M" "$M" > "$G/runs.json"
o="$(ds https://github.com/acme/web/pull/7)"; S="$(stream "$R")"
[ ! -e "$T/pwned2" ] && [ "$(jf data.pipeline_run_id <<< "$S")|$(jf data.url <<< "$S")|$(jf data.status <<< "$S")" = "992|<null>|started" ] \
    && ok "D6 a non-numeric run id is skipped and a URL that is not https://github.com/<repo>/actions/runs/<id> is dropped" || bad "D6 hostile run: $(jf data <<< "$S")"

# ---- D7. loki status ----
RS="$(mkrepo d7)"; RID=e10-20261209T120000Z-bbbb; mkdir -p "$RS/.loki/runs/$RID"
printf '%s\n' "{\"v\":1,\"seq\":0,\"ts\":\"2026-12-09T12:00:00Z\",\"run\":\"$RID\",\"type\":\"run.started\",\"stage\":null,\"data\":{\"change_id\":\"chg-d7\"}}" \
    "{\"v\":1,\"seq\":1,\"ts\":\"2026-12-09T12:05:00Z\",\"run\":\"$RID\",\"type\":\"run.completed\",\"stage\":null,\"data\":{\"verdict\":\"VERIFIED\",\"not_proven\":[]}}" > "$RS/.loki/runs/$RID/events.jsonl"
# D7 has no wait: it compares reads of `loki status`. What can differ between two reads on a loaded machine is masked: elapsed and ago values,
# and the Control Plane discovery probe (it can answer one read and time out on the next), its lines and its stderr. A mismatch prints the diff.
st() { (cd "$RS" && bun "$LOKI_TS_ENTRY" status "$@" 2>/dev/null) | sed -E '/Control Plane/d; s/"control_plane_(url|run_url)":("[^"]*"|null),?//g; s/[0-9]+/N/g'; }
s0="$(st)"; j0="$(st --json)"
mkdir -p "$RS/.loki/delivery"; stream "$T/repo-d2" | sed 's/"change_id":"chg-d2"/"change_id":"chg-other"/' > "$RS/.loki/delivery/events.jsonl"
s0b="$(st)"; j0b="$(st --json)"
[ "$s0b" = "$s0" ] && [ "$j0b" = "$j0" ] && case "$j0$s0" in *eploys*) false ;; esac && ok "D7 loki status (text and --json) is unchanged when no deploy is recorded for the run's Change" || bad "D7 status changed with an unrelated deploy: text $(diff <(printf '%s\n' "$s0") <(printf '%s\n' "$s0b") | tr '\n' ' ') json $(diff <(printf '%s\n' "$j0") <(printf '%s\n' "$j0b") | tr '\n' ' ')"
stream "$T/repo-d2" | sed 's/"change_id":"chg-d2"/"change_id":"chg-d7"/' > "$RS/.loki/delivery/events.jsonl"
s1="$(st)"
has "D7 loki status lists the run's Change's deploy" "$s1" "Deploys:"
has "D7 a deploy whose signed data was edited (the change id) reads UNSIGNED" "$s1" "UNSIGNED (not counted)"
stream "$T/repo-d2" | sed 's/"change_id":"chg-d2"/"change_id":"chg-d7"/' > /dev/null
cp "$T/repo-d2/.loki/delivery/events.jsonl" "$RS/.loki/delivery/events.jsonl"; sed -i.bak "s/\"change_id\":\"chg-d7\"/\"change_id\":\"chg-d2\"/" "$RS/.loki/runs/$RID/events.jsonl"
has "D7 an intact performed deploy reads performed by Loki, signed" "$(st)" "performed by Loki, signed"

# ---- the production release (loki-ts/src/ship; #1006 to #1014, #772, #1011): environments, secrets, holds, migrations, rollback, pipeline, checks ----
# The driver is tests/min/fixtures/ship.ts: the rehearsal provider, a loopback app, a stub gh. Planted defects (each alone, the named leg red, restored):
#   S1 environments.ts prepare: skip the environment step (NEEDS all null)                    -> E2, E3
#   S2 ledger.ts parsed: trusted always true                                                  -> E6
#   S3 secrets.ts secretsFor: give every value to every step                                  -> X1
#   S4 credential_env.ts: .loki/secrets off the refused list                                  -> X5
#   S5 holds.ts holdStates: accept an approval by anybody                                     -> H7
#   S6 migrations.ts proveOnCopy: do not compare the tables after the reversal                -> M2
#   S7 migrations.ts reverseData: never restore the snapshot                                  -> R3
#   S8 after_deploy.ts readOnlyDoor: let every method through                                 -> D1
#   S9 pipeline.ts: read a run it cannot find as success                                      -> P2
#   S10 database.ts createDatabase: drop the yes                                              -> B1
#   S11 merge_policy.ts: drop the holds                                                       -> G1
#   S12 after_ship.ts: drop the build before                                                  -> O1
#   V1 change.ts changeOf: without --text                                                     -> H8
#   V2 holds.ts fromFile: read added lines only                                               -> H8
#   V3 environments.ts linesFor: return every line                                            -> P3
#   V4 environments.ts layersOf: a rollback takes nothing off                                 -> R5
#   V5 environments.ts takeBack: only the newest deploy's schema change                       -> R6
#   V6 migrations.ts applyMigrations: restore the snapshot at once                            -> M6
#   V7 after_deploy.ts decideAfter: only a dead app stops an accept                           -> D4
#   V8 after_ship.ts: count rehearsals                                                        -> O2
#   V9 merge_policy.ts: without the model's reading                                           -> G4
#   V10 change.ts DOC: every file under docs/ is a document                                   -> G3
#   V11 secrets.ts maskValues: whole values only                                              -> X7
#   V12 environments.ts moveTo: do not read the record again                                  -> E11
# Not yet planted (written from a reading of the code, never seen red): environments.ts yesLine: drop takenBack -> R8, drop same() -> E12; baseOf: standing()
# as it was -> M8; rollBack: no start line -> R9; ledger.ts settled: count unsigned lines -> R9; migrations.ts reverseData: always restore -> R3, no copy -> R7;
# applyMigrations: restore instead of left -> M7; deploy.ts runDeploy: ask sessionProblem with --target only -> E8; pipeline.ts: drop unsure -> P2.
# Not yet planted (13.1): after_deploy.ts runLines: ignore door.refused() -> D5, run lines whose routes write -> D5; decideAfter without failedLines -> D6; environments.ts
# acceptHeld: no health probe -> D7; layersOf: count deploys only -> D7; readOnlyDoor: leave location alone -> D8
# Not yet planted (the join of 13.0 with deploy.ts): deploy.ts executeForTarget: call execute() directly -> P4; providerIo: mask never -> P4
# Each driver must finish successfully as well as report its individual results.
# Postgres conformance uses a private loopback cluster and is mandatory for the enterprise rehearsal.
# Four parts side by side; the walkthrough makes its own HOMEs and folders, and each driver has its own HOME and folder. Results are read back in the order below.
fi
# The tour as a person who installed from npm gets it: the packed files alone, run once to the end with a throwaway HOME.
# Planted defects (each stops the tour short): the local rehearsal not allowing for the owners pin; program_deploy.ts checking a reversal before recording it.
packed_tour() {
    local at="$T/packed"
    mkdir -p "$at/pack" "$at/home" "$at/tmp" "$at/work"
    (cd "$ROOT" && HOME="$at/home" npm pack --offline --ignore-scripts --silent --pack-destination "$at/pack" >/dev/null) || return 1
    tar -xzf "$at"/pack/*.tgz -C "$at" || return 1
    rm -rf "$at/home" && mkdir "$at/home" || return 1
    (cd "$at/work" && env -i PATH="$TOUR_PATH" HOME="$at/home" TMPDIR="$at/tmp" bash "$at/package/bin/loki" tour --delivery --json >"$at/out.json") || { tail -c 600 "$at/out.json"; return 1; }
    [ -z "$(ls -A "$at/tmp" "$at/work" "$at/home" | grep -vE '^$|:$')" ] || { echo "the packed tour left files behind"; return 1; }
    python3 -I - "$at/out.json" <<'PACKED'
import json, sys
data = json.load(open(sys.argv[1]))
rows = data["events"]
expected = "start building building building verified rules waiting merged merged merged rebuilt held tested tested production-held restored restored complete"
ok = data["ok"] is True and [r["step"] for r in rows] == expected.split() and rows[-1]["healthChecks"] == 45 and rows[16]["automatic"] is True
print("The packed tour ran to its end." if ok else "The packed tour: " + " ".join(r["step"] for r in rows))
sys.exit(0 if ok else 1)
PACKED
}
delivery_leg() {
    if [ "$1" = tour ]; then PATH="$TOUR_PATH" delivery_tour; return; fi
    if [ "$1" = packed ]; then packed_tour; return; fi
    mkdir -p "$T/$1/home"
    case "$1" in ship | ship-program) [ "${DPART#*/}" = 1 ] || local -x SHIP_PART="$DPART" ;; esac
    HOME="$T/$1/home" bun --no-install --no-env-file "$ROOT/tests/min/fixtures/$1.ts" "$ROOT" "$T/$1"
}
drivers=(ship ship-program ship-adapters ship-open-targets deliver-line)
if [ "${DPART%/*}" = 1 ]; then
_min_parts delivery_leg "tour" "packed" "ship" "ship-program" "ship-adapters ship-open-targets deliver-line"
_min_part_out tour
printf '%s\n' "$part_out"
if [ "$part_rc" = 0 ]; then ok "tour: three services through rollback with clean cancellation"; else bad "tour: local delivery rehearsal"; fi
_min_part_out packed
printf '%s\n' "$part_out"
if [ "$part_rc" = 0 ]; then ok "tour: the packed product runs it to its end and leaves nothing"; else bad "tour: the packed product"; fi
# Planted defect: cli.ts naming only runDeliveryTour, which lets the build drop the export the tour's worker calls.
grep -qE 'export\{[^}]*runStore' "$ROOT"/loki-ts/dist/loki-*.js && ok "tour: the built chunk keeps the export its worker calls" || bad "tour: the build dropped the tour worker's export"
else
    drivers=(ship ship-program)
    _min_parts delivery_leg "${drivers[@]}"
fi
for f in "${drivers[@]}"; do
    _min_part_out "$f"
    res="$part_out" rc="$part_rc"
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "$f ${l#PASS }" ;; SKIP\ *) printf '%s\n' "$l" ;; FAIL\ *) bad "$f ${l#FAIL }" ;; esac
    done <<< "$res"
    [ "$rc" = 0 ] || bad "$f exited $rc"
    grep -q '^PASS ' <<< "$res" || bad "$f printed no passing legs: $(head -3 <<< "$res" | tr '\n' ' ')"
    if [ "${DPART#*/}" != 1 ] && { [ "$f" = ship ] || [ "$f" = ship-program ]; }; then
        grep -q '^LEG_LISTED ' <<< "$res" || bad "$f named no legs, so no one can say all of them ran"
        [ -z "${LOCAL_CI_LEGS:-}" ] || sed -n "s/^LEG_LISTED /all $f /p; s/^LEG_RAN /ran $f /p" <<< "$res" >> "$LOCAL_CI_LEGS"
    fi
    case "$f" in
        ship)
            _min_enterprise_gate GITOPS_MOVE "$rc" "$res" \
                "operator_confirmation|PASS Q2 a gitops deploy waits for a person: the address that answers may still be the build before it, so nothing moves on by itself" \
                "late_authority|PASS Q3b GitOps rechecks the original queue and window after local preparation before sending" \
                "interrupted_acceptance|PASS Q3c an interrupted acceptance reopens its signed reversal once and leaves the application held" \
                "unknown_push|PASS Q4 an unconfirmed GitOps push keeps the migration until explicit recovery, and a failed reversal stays held" \
                "controller_observation|PASS Q2a accepted GitOps needs a fresh independent controller report for the signed builder image"
            _min_enterprise_gate SCHEMA_WRITE_AUTHORITY "$rc" "$res" \
                "prewrite_holds|PASS M1b authority lost during migration proof preserves the original installation and data" \
                "prefix_held|PASS M1c a later live migration rechecks authority and reverses only the applied prefix" \
                "single_use_move|PASS M1d one deployment approval covers both live migrations and dispatch once" \
                "uncertain_commit_held|PASS M6b a lost commit response holds without reversing any live SQL" \
                "direct_reversal_readback|PASS a stock SQLite rollback with a lost reversal reply requires exact readback and separate acceptance" \
                "automatic_reversal_readback|PASS R1a a lost automatic SQLite reversal reply needs readback and separate acceptance"
            _min_enterprise_gate MERGE_WITHDRAWAL "$rc" "$res" \
            "reviews|J20_WITHDRAWN reviews" "permission|J20_WITHDRAWN permission" "head|J20_WITHDRAWN head" \
            "target|J20_WITHDRAWN target" "lost_reply|J20_WITHDRAWN lost" \
            "j20|PASS J20 a verified pull request merges without a person and goes through rehearsal, a named production yes and rollback" ;;
        ship-open-targets)
            _min_enterprise_gate GITOPS_RETRY "$rc" "$res" \
                "lost_reply|PASS O17 a missing commit ID cannot delete a branch and only one exact remote ref can confirm a cut push (stand-in)" \
                "branch_change|PASS O18 a competing writer to the same GitOps path is never overwritten by retry (stand-in)" \
                "reauthorized|PASS GitOps retries a rejected push only while the original invocation is authorized (stand-in)" \
                "same_destination|PASS GitOps refuses a push URL different from the pinned fetch repository (stand-in)" ;;
        ship-program)
            _min_enterprise_gate SCHEMA_RETIREMENT "$rc" "$res" \
                "delayed_held|DRAIN_CHECK delayed_held" "missing_held|DRAIN_CHECK missing_held" \
                "retirement_applied|DRAIN_CHECK retirement_applied" "old_reader_restored|DRAIN_CHECK old_reader_restored" \
                "sealed_drain_reversal|PASS schema retirement requires every sealed partition and a successful previous reader on reversal"
            _min_enterprise_gate HOSTED_PAYMENTS "$rc" "$res" \
                "swapped_two_failed|P51_CHECK swapped_two_failed" "expired_refused|P51_CHECK expired_refused" \
                "unsettled_held|P51_CHECK unsettled_held" "partial_unknown|P51_CHECK partial_unknown" "duplicate_outstanding|P51_CHECK duplicate_outstanding" \
                "p50|PASS P50 two signed reports must match the intake and the actual result of every order before staging" \
                "p51|PASS P51 hosted payment reports reconcile each order against both live releases" ;;
        deliver-line) _min_enterprise_gate QUEUE_RECOVERY "$rc" "$res" \
            "lost_enqueue|QUEUE_CHECK lost_enqueue" "signed_entry|QUEUE_CHECK signed_entry" \
            "two_restarts|QUEUE_CHECK two_restarts" "unconfirmed_final|QUEUE_CHECK unconfirmed_final" \
            "withdrawn_both|QUEUE_CHECK withdrawn_both" "late_success|QUEUE_CHECK late_success" \
            "signed_removal|QUEUE_CHECK signed_removal" ;;
        ship-adapters) _min_enterprise_gate ROLLOUT_OWNERSHIP "$rc" "$res" \
            "replica_scale|T6_OWNERSHIP replica_scale_preserved" "sidecar_no_patch|T6_OWNERSHIP restarted_sidecar_no_patch" \
            "t6|PASS T6 kubernetes deploy and rollback test and write one installation at a time, with a stand-in kubectl (stand-in)" \
            "t8|PASS T8 the postgres adapter conforms on a private loopback cluster (local PostgreSQL)" ;;
    esac
    if [ "$f" = ship-program ] && [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
        ship_fails="$(grep -c '^FAIL ' <<< "$res" || true)"
        revoked_approval_held=false
        closed_window_held=false
        workspace_delivery=false
        interrupted=false
        grep -Fxq "PASS A later service's withdrawn approval stops the first queued dispatch" <<< "$res" && revoked_approval_held=true
        grep -Fxq "PASS A later service's closed window stops the first queued dispatch" <<< "$res" && closed_window_held=true
        [ "$rc" -lt 128 ] || interrupted=true
        if [ "$rc" = 0 ] && [ "$ship_fails" = 0 ] &&
            [ "$(grep -Fxc "PASS P18b workspace delivery retains the owner's approved service identities and starting commits" <<< "$res" || true)" = 1 ]; then
            workspace_delivery=true
        fi
        printf 'ENTERPRISE_SHIP_PROGRAM {"rc":%s,"fail_count":%s,"interrupted":%s,"revoked_approval_held":%s,"closed_window_held":%s,"workspace_delivery":%s}\n' \
            "$rc" "$ship_fails" "$interrupted" "$revoked_approval_held" "$closed_window_held" "$workspace_delivery"
        [ "$rc" = 0 ] && [ "$ship_fails" = 0 ] && [ "$revoked_approval_held" = true ] &&
            [ "$closed_window_held" = true ] && [ "$workspace_delivery" = true ] ||
            bad "ship-program did not complete both dispatch holds and the workspace delivery case"
        if [ "$rc" = 0 ] && ! grep -q '^FAIL ' <<< "$res" &&
            [ "$(grep -c '^ENTERPRISE_DELIVERY ' <<< "$res")" = 2 ]; then
            sed -n '/^ENTERPRISE_DELIVERY /p' <<< "$res"
        else
            bad "ship-program did not complete both enterprise delivery scenarios"
        fi
    fi
    # the journey is checked where its leg ran; --shard-check sees that one part ran it
    if [ "$f" = ship ] && [ -z "${SHIP_LEGS:-}" ] && { [ "${DPART#*/}" = 1 ] || grep -q '^LEG_RAN J28 a signed workspace admits one local PR' <<< "$res"; }; then
        if journey_summary check "$T/$f" <<< "$res"; then
            ok "ship completed the two-service journey and refused partial or reordered results"
        else
            bad "ship did not confirm the two-service journey"
        fi
    fi
done

if [ "${DPART%/*}" = 1 ]; then # the rows of this file after the drivers
# the words reach it through the real command, and the rest of loki deploy is unchanged
R="$(mkrepo ship-cli)"; mkdir -p "$R/.loki"
printf '{"production":{"targets":[{"name":"web","environments":["preview"],"provider":"rehearsal"}]}}' > "$R/.loki/policies.json"
out="$(cd "$R" && bash "$ROOT/bin/loki" deploy environments 2>&1)"; rc=$?
[ "$rc" = 0 ] && has "loki deploy environments names an environment with nothing in it" "$out" "web preview: nothing (rehearsal" || bad "loki deploy environments: rc $rc $out"
out="$(cd "$R" && bash "$ROOT/bin/loki" deploy to production --target web 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "loki deploy to refuses an environment that is not on the allow list, with exit 1" "$out" "target web is not allowed in production (allowed: preview)" || bad "loki deploy to production: rc $rc $out"
out="$(cd "$R" && bash "$ROOT/bin/loki" merge policy check --base HEAD 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "loki merge policy check says why a change needs a reviewer, with exit 1" "$out" "Needs a reviewer" || bad "loki merge policy check: rc $rc $out"

# ---- D12 (S1): with no settings file every reader and the shipper ignore a stream, even a hand-written one ----
rm -f "$HOME/.loki/delivery.json"
s12="$(st)"; j12="$(st --json)"
case "$s12$j12" in *eploys*) bad "D12 loki status read the stream with no settings file: $s12" ;; *) ok "D12 no settings file: loki status (text and --json) shows no deploys although the stream names this run's Change" ;; esac
b12="$(cd "$T" && bun -e 'const { backfill } = await import(process.argv[1] + "/packages/control-plane/src/shipper/backfill.ts"); let posts = 0; const r = await backfill({ repoDir: process.argv[2], env: { LOKI_CONTROL_URL: "http://cp.invalid", HOME: process.env.HOME }, attempts: 1, fetchImpl: (async () => { posts++; return new Response("{}"); }) as any }); console.log(`${r.runs}|${posts}`);' "$ROOT" "$NR" 2>&1)"
[ "$b12" = "0|0" ] && ok "D12 no settings file: backfill ships nothing from .loki/delivery (0 runs, 0 posts)" || bad "D12 backfill: $b12"

# ---- D14 (#899). Deploy credentials are in the deploy step and nowhere else ----
: > "$C2_ENTRY_LOG"
R="$(mkrepo d14)"; sealrun "$R" chg-d14; run "$R" VERCEL_TOKEN=s3cr3t-deploy-token STUB_ENV_LOG="$T/vercel.env"
[ "$RC" = 0 ] && [ "$(cat "$T/vercel.env")" = "token=s3cr3t-deploy-token" ] && ok "D14 the provider command gets the deploy credential the person set" || bad "D14 provider env: rc $RC $(cat "$T/vercel.env" 2>&1)"
grep -q '^deploy ' "$C2_ENTRY_LOG" && ! grep '^engine10 verify\|^internal ' "$C2_ENTRY_LOG" | grep -q 'VERCEL_TOKEN' && ok "D14 the verify and delivery-writer processes the deploy starts hold no deploy credential" || bad "D14 entries: $(tr '\n' ';' < "$C2_ENTRY_LOG")"
grep -q 'engine10 verify' "$C2_ENTRY_LOG" || bad "D14 no verify process was started, so the leg above proves nothing"
[ -s "$R/.loki/deploys/$(ls "$R/.loki/deploys" | sed -n 1p)" ] && [ -s "$R/public/.well-known/loki-provenance.json" ] && ! grep -rq 's3cr3t-deploy-token' "$R/.loki/deploys" "$R/public/.well-known" && ! grep -q 's3cr3t-deploy-token' <<< "$OUT$ERR" && ok "D14 the credential is in no record, no provenance doc and no output" || bad "D14 credential leaked"
# the front end: the build, the workspace run and the deploy step, as fake steps
fx="$(cd "$T" && bun --no-install --no-env-file "$ROOT/tests/min/fixtures/ship-front.ts" "$ROOT" 2>&1)" || bad "ship-front exited $?"
while IFS= read -r l; do
    case "$l" in "PASS: "*) ok "${l#PASS: }" ;; "FAIL: "*) bad "${l#FAIL: }" ;; "") ;; *) bad "ship-front: $l" ;; esac
done <<< "$fx"
[ "$(grep -c '^PASS: ' <<< "$fx")" -ge 24 ] || bad "ship-front: fewer than 24 legs ran"
# start --deploy through the real command: the flag checks run before any build
out="$(cd "$T" && bun "$LOKI_TS_ENTRY" start --deploy --health-url notaurl x 2>&1)"; rc=$?
[ "$rc" = 2 ] && has "D15 start --deploy --health-url notaurl is refused with exit 2 before the build" "$out" "--health-url must be an http or https URL" || bad "D15 start flag check: rc $rc $out"
out="$(cd "$T" && bun "$LOKI_TS_ENTRY" start --domain x.example.com fix 2>&1)"; rc=$?
[ "$rc" = 2 ] && has "D15 a deploy flag without --deploy is refused with exit 2 by the Bun start command" "$out" "apply only with --deploy" || bad "D15 start companion flag: rc $rc $out"

# ---- D16 (#899). The gate refuses, and nothing runs; staging before production; --env-file values never leave the provider command ----
R="$(mkrepo d16a)"; : > "$T/vercel.env"; run "$R" STUB_ENV_LOG="$T/vercel.env"
[ "$RC" = 1 ] && grep -q "no receipt for this commit" <<< "$ERR" && [ ! -s "$T/vercel.env" ] && [ ! -d "$R/.loki/deploys" ] && ok "D16 no receipt for HEAD: refused with exit 1, the provider command never ran, no record" || bad "D16 no receipt: rc $RC $ERR"
R="$(mkrepo d16b)"; sealrun "$R" chg-d16b; printf 'edit\n' >> "$R/package.json"; : > "$T/vercel.env"; run "$R" STUB_ENV_LOG="$T/vercel.env"
[ "$RC" = 1 ] && grep -q "working tree is dirty (1 uncommitted change(s))" <<< "$ERR" && [ ! -s "$T/vercel.env" ] && ok "D16 a dirty tree is refused: the bytes that would ship are not the bytes that were verified" || bad "D16 dirty: rc $RC $ERR"
# A local verify override must never authorize a deploy. Withdrawing a receipt while
# the gate is checking it must leave both the provider and the deploy log untouched.
R="$(mkrepo d16unsigned)"; sealrun "$R" chg-unsigned
rp="$(ls "$R"/.loki/runs/*/receipt.json)"
node -e 'const f=require("fs"),p=process.argv[1],r=JSON.parse(f.readFileSync(p));r.verification.jwt=null;f.writeFileSync(p,JSON.stringify(r))' "$rp"
: > "$T/vercel.args"; run "$R" DEST=staging LOKI_VERIFY_ALLOW_UNSIGNED=1 STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 1 ] && grep -q 'UNSIGNED' <<< "$ERR" && [ ! -s "$T/vercel.args" ] && [ ! -d "$R/.loki/deploys" ] && ok "D16 local acceptance of unsigned receipts never opens deployment" || bad "D16 unsigned rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16gone)"; sealrun "$R" chg-gone
rp="$(ls "$R"/.loki/runs/*/receipt.json)"
cat > "$T/withdraw.mjs" <<'JS'
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
const file = process.env.FIXTURE_RECEIPT;
if (process.argv[2] === "engine10" && process.argv[3] === "verify") {
  process.once("exit", () => {
    const mark = process.env.FIXTURE_DIRTY, pending = process.env.FIXTURE_PENDING;
    if (pending) {
      if (existsSync(pending)) renameSync(pending, pending.replace(/\.pending$/, ""));
    } else if (mark) {
      if (existsSync(mark)) appendFileSync("public/a.txt", "changed during verification");
      else writeFileSync(mark, "first check");
    } else if (existsSync(file)) renameSync(file, file + ".withdrawn");
  });
}
await import("./entry.mjs");
JS
: > "$T/vercel.args"; LOKI_TS_ENTRY="$T/withdraw.mjs" run "$R" DEST=staging FIXTURE_RECEIPT="$rp" STUB_ARGS_LOG="$T/vercel.args"
[ -e "$rp.withdrawn" ] && [ "$RC" = 1 ] && [ ! -s "$T/vercel.args" ] && [ ! -d "$R/.loki/deploys" ] && ! grep -q "Evidence gate PASSED" <<< "$OUT" && ok "D16 a withdrawn receipt stops the deploy before the provider" || bad "D16 withdrawn rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16changed)"; sealrun "$R" chg-dirty
: > "$T/vercel.args"; LOKI_TS_ENTRY="$T/withdraw.mjs" run "$R" DEST=staging FIXTURE_DIRTY="$T/verified-once" STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 1 ] && grep -q 'working tree is dirty' <<< "$ERR" && [ ! -s "$T/vercel.args" ] && [ ! -d "$R/.loki/deploys" ] && ok "D16 a tracked edit during final verification stops deployment" || bad "D16 edited rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16replacement)"; sealrun "$R" chg-first; sealrun "$R" chg-second
pending="$R/.loki/runs/e10-20261209T090000Z-chg-second/receipt.json.pending"
mv "${pending%.pending}" "$pending" || bad "D16 could not prepare the replacement receipt"
touch -t 202001010000 "$R"/.loki/runs/*/receipt.json
: > "$T/vercel.args"; LOKI_TS_ENTRY="$T/withdraw.mjs" run "$R" DEST=staging FIXTURE_PENDING="$pending" STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 1 ] && [ ! -e "$pending" ] && grep -q 'authorization changed' <<< "$ERR" && [ ! -s "$T/vercel.args" ] && [ ! -d "$R/.loki/deploys" ] && ok "D16 another signed run cannot replace the selected grant during confirmation" || bad "D16 replacement rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16identity)"; sealrun "$R" chg-id
# No exit code or human verdict line can stand in for the signed identity.
cat > "$T/no-identity.mjs" <<'JS'
if (process.argv[2] === "engine10" && process.argv[3] === "verify") {
  console.log("verdict: VERIFIED");
  process.exit(0);
}
await import("./entry.mjs");
JS
: > "$T/vercel.args"; LOKI_TS_ENTRY="$T/no-identity.mjs" run "$R" DEST=staging STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 1 ] && [ ! -s "$T/vercel.args" ] && [ ! -d "$R/.loki/deploys" ] && ok "D16 missing signed identity stops the deploy" || bad "D16 missing identity rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16c)"; sealrun "$R" chg-d16c; : > "$T/vercel.env"; run "$R" DEST=production STUB_ENV_LOG="$T/vercel.env"
[ "$RC" = 1 ] && grep -q "no VERIFIED staging deploy receipt for this SHA" <<< "$ERR" && [ ! -s "$T/vercel.env" ] && ok "D16 production without a VERIFIED staging deploy of the same SHA is refused" || bad "D16 production first: rc $RC $ERR"
: > "$T/vercel.args"; run "$R" DEST=staging STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 0 ] && [ "$(cat "$T/vercel.args")" = "args=" ] && ok "D16 --destination staging runs the non-production verb (vercel with no --prod) and exits 0" || bad "D16 staging: rc $RC args $(cat "$T/vercel.args")"
: > "$T/vercel.args"; run "$R" DEST=production STUB_ARGS_LOG="$T/vercel.args"
[ "$RC" = 0 ] && [ "$(cat "$T/vercel.args")" = "args=--prod" ] && ok "D16 after a VERIFIED staging deploy of the same SHA, production runs" || bad "D16 production after staging: rc $RC args $(cat "$T/vercel.args") $ERR"
R="$(mkrepo d16d)"; sealrun "$R" chg-d16d; printf 'API_KEY=hunter2-value\nMODE="prod"\n' > "$T/d16.env"; : > "$T/vercel.args"
run "$R" ENVF="$T/d16.env" STUB_ARGS_LOG="$T/vercel.args"; rec="$(ls "$R"/.loki/deploys/*.json | sed -n 1p)"
[ "$RC" = 0 ] && grep -q "args=--prod -e API_KEY=hunter2-value -e MODE=prod" "$T/vercel.args" && ! grep -q "hunter2-value" <<< "$OUT$ERR" && ! grep -q "hunter2-value" "$rec" && grep -q '"API_KEY"' "$rec" && grep -q "API_KEY=\*\*\*" <<< "$OUT" \
    && ok "D16 --env-file: the provider command gets the values, the output shows K=***, the signed record names the keys and holds no value" || bad "D16 env-file: rc $RC args $(cat "$T/vercel.args") out $OUT"
R="$(mkrepo d16e)"; sealrun "$R" chg-d16e; run "$R" CANARY=1
[ "$RC" = 4 ] && grep -q "NOT promoted" <<< "$ERR" && ok "D16 --canary on a preview that prints no URL is not promoted (exit 4)" || bad "D16 canary: rc $RC $ERR"
# The cohort gate runs before the separate promotion verb. No provider, monitor or socket is used.
if (cd "$ROOT" && TRIAL_DIR="$T" bun --no-install --no-env-file - <<'TRIAL'
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { existsSync } from "node:fs";
const dir = process.env.TRIAL_DIR, prior = "a".repeat(40), anchor = "b".repeat(40);
const preview = "https://trial.invalid", monitor = "https://monitor.invalid/";
let mode = "", count = 0, probes = 0, got;
const auth = { kind: "ok", path: dir, runId: "trial", receiptSha: "c".repeat(64), anchor };
const gate = await import("./loki-ts/src/ship/gate.ts");
mock.module("./loki-ts/src/ship/gate.ts", () => ({ ...gate,
  targetOf: () => "web", gate: async () => ({ auth, reasons: ++count === 3 && mode === "revoked" ? ["revoked"] : [] })
}));
const adaptersindex = await import("./loki-ts/src/ship/adapters/index.ts");
mock.module("./loki-ts/src/ship/adapters/index.ts", () => ({ ...adaptersindex,
  firstInstalledCommand: () => "stub", stagedRollout: () => ({ command: "/bin/echo " + preview, promote: () => ["/usr/bin/touch", "promoted"] })
}));
const providers = await import("./loki-ts/src/ship/providers.ts");
mock.module("./loki-ts/src/ship/providers.ts", () => ({ ...providers, provenanceRoot: () => mode === "unsupported" ? null : dir }));
const record = await import("./loki-ts/src/ship/record.ts");
mock.module("./loki-ts/src/ship/record.ts", () => ({ ...record,
  writeProvenance: () => mode !== "unwritten",
  probeLiveBinding: async () => mode === "mismatch" ? 1 : mode === "unreadable" ? 2 : 0,
  clearProvenance: () => {}, writeDeployRecord: (_, facts) => { got = facts; return "stub"; },
  probeHealth: async () => ++probes === 2 && mode === "degraded" ? { ok: false, code: "503" } : { ok: true, code: "200" }
}));
const { execute, NO_FLAGS } = await import("./loki-ts/src/ship/deploy.ts");
globalThis.fetch = async url => {
  assert.equal(url.origin + "/", monitor);
  const { start, end } = Object.fromEntries(url.searchParams);
  const control = { start, end, commit: prior, http: 200, orders: 900, failed: 9 };
  const trial = { start, end, commit: anchor, http: 200, orders: 100, failed: 1 };
  if (mode === "worse") trial.failed = 3;
  if (mode === "thin") trial.orders = 99;
  if (mode === "wide") trial.orders = 101;
  if (mode === "earlier") control.end = start;
  if (mode === "wrong") control.commit = anchor;
  return Response.json({ target: "web", production: true, preview, control, trial });
};
for (mode of ["worse", "thin", "wide", "earlier", "wrong", "revoked", "degraded", "unwritten", "mismatch", "unreadable", "unsupported", "healthy"]) {
  count = 0; probes = 0;
  const policy = { url: monitor, target: "web", prior, min_orders: 100, window_s: 1, max_exposure_bps: 1000, max_increase_bps: 0 };
  const result = await execute(dir, "stub", { ...NO_FLAGS, canary: true, destination: "production" },
    { LOKI_CANARY_COHORT: JSON.stringify(policy) }, { target: "web", environment: "production", secrets: {} });
  const ok = mode === "healthy" || mode === "unsupported";
  assert.deepEqual([result.rc, got.cohort.ok, existsSync(dir + "/promoted")], [ok ? 0 : 7, ok, ok], mode);
  if (ok || mode === "degraded") assert.equal(probes, 2);
  if (ok) (await import("node:fs")).unlinkSync(dir + "/promoted");
  console.log("PASS trial " + mode);
}
TRIAL
); then ok "D16 cohort outcomes and current authorization gate promotion"; else bad "D16 cohort gate"; fi
R="$(mkrepo d16f)"; sealrun "$R" chg-d16f; run "$R" STUB_RC=0
[ "$RC" = 0 ] && grep -q '"signature"' "$R"/.loki/deploys/*.json && grep -q "public/.well-known/loki-provenance.json" <<< "$OUT" && grep -q '"signature"' "$R/public/.well-known/loki-provenance.json" && [ -z "$(git -C "$R" status --porcelain)" ] \
    && ok "D16 the deploy record and the provenance doc are signed, and the provenance doc leaves the tree clean for the next deploy" || bad "D16 signed record: rc $RC"

# ---- D17 (#913, #915). A live preview with its own database: made, looked at, removed ----
# the stand-in for the live link: serves what the vercel stub was given, or 500 when STUB_SITE/down exists
export STUB_SITE="$T/site" STUB_NEON_LOG="$T/neon.log" STUB_ARGS_LOG="$T/pv.args"
: > "$STUB_NEON_LOG"; : > "$STUB_ARGS_LOG"
cat > "$T/site.ts" <<'TS'
import { existsSync, writeFileSync } from "node:fs";
const site = process.env.STUB_SITE!;
const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => {
  if (existsSync(`${site}.down`)) return new Response("no", { status: 500 });
  if (existsSync(`${site}.wall`)) return new Response("sign in", { status: 401 });
  const p = new URL(r.url).pathname, f = Bun.file(`${site}/public${p}`);
  return p === "/" ? new Response("the app") : f.exists().then((y) => (y ? new Response(f) : new Response("none", { status: 404 })));
} });
writeFileSync(process.argv[2]!, String(s.port));
TS
bun "$T/site.ts" "$T/site.port" & SITE_PID=$!
for _ in $(seq 1 50); do [ -s "$T/site.port" ] && break; sleep 0.1; done
export STUB_LINK="http://127.0.0.1:$(cat "$T/site.port")"
# an app that starts here with nothing to install: before a preview is published the safety list is read on it (#912)
serving() { # serving <repo> [a line for the server]
    printf '{"name":"app","version":"1.0.0","scripts":{"start":"node server.js"}}\n' > "$1/package.json"; : > "$1/next.config.js"
    printf 'const h = require("http");\nh.createServer((q, r) => { const path = q.url.split("?")[0]; if (path === "/") return r.end("the app");\n%s\nr.statusCode = 404; r.end("none"); }).listen(process.env.PORT || 3000);\n' "${2:-}" > "$1/server.js"
    git -C "$1" add -A && git -C "$1" commit -qm serve; printf '%s' "$1"
}
mkapp() { local r; r="$(serving "$(mkrepo "$1")" "${2:-}")"; printf 'export const url = process.env.DATABASE_URL;\n' > "$r/db.js"; printf 'SECRET=never-ship\n' > "$r/.env"; printf '.env\n' > "$r/.gitignore"; git -C "$r" add -A && git -C "$r" commit -qm app; printf '%s' "$r"; }
pvstate() { cat "$1"/.loki/previews/pv-*.json; }
R="$(mkapp d17)"; run "$R" DEST=preview "${HE[@]}"; d17="$OUT$ERR"; PV="$(sed -n 's/.*loki deploy down \(pv-[0-9a-f-]*\).*/\1/p' <<< "$OUT" | sed -n 1p)"
[ "$RC" = 0 ] && grep -q "Live preview:.* $STUB_LINK" <<< "$OUT" && grep -q "Label: preview of an unproven build. Not VERIFIED: no Loki run of this commit has a receipt." <<< "$OUT" && grep -q "Host: Vercel" <<< "$OUT" && grep -q "Build on this link: not confirmed" <<< "$OUT" && grep -q "Health: it answers (HTTP 200)" <<< "$OUT" && grep -q "Safety list: nothing found" <<< "$OUT" \
    && ok "D17 a build with no receipt gets a live preview; the statement says it is a preview of an unproven build and names the host, the address and the health result" || bad "D17 unproven preview: rc $RC $(mask "$OUT") $ERR"
has "D17 the link page served with the preview carries the label" "$(cat "$STUB_SITE/public/.well-known/loki-preview.html" 2>&1)" "preview of an unproven build"
has "D17 a preview with no target has its pages read for accessibility" "$d17" "accessibility"
has "D17 pages of a link that returned no build record are filed under no commit" "$d17" "which build answered is not confirmed"
grep -q "Link page to share: $STUB_LINK/.well-known/loki-preview.html" <<< "$OUT" && ok "D17 the link page to share is the one the preview serves" || bad "D17 link page: $OUT"
[ "$(sed -n 1p "$STUB_NEON_LOG")" = "projects create --name loki-preview-$PV --output json" ] && grep -q 'args=--yes -e DATABASE_URL=postgresql://app:pw-of-this-preview@' "$STUB_ARGS_LOG" && ok "D17 the preview gets a database of its own, given to the app as DATABASE_URL" || bad "D17 database: $(cat "$STUB_NEON_LOG") $(cat "$STUB_ARGS_LOG")"
[ -n "$PV" ] && ! grep -q 'pw-of-this-preview' <<< "$d17" && ! grep -rq 'pw-of-this-preview' "$R/.loki" && ok "D17 the database address and password are in no output, state or record" || bad "D17 the database address leaked"
[ ! -e "$STUB_SITE/.env" ] && [ ! -e "$STUB_SITE/.loki" ] && [ -f "$STUB_SITE/db.js" ] && ok "D17 what ships is the commit: no .env and no .loki folder" || bad "D17 shipped: $(ls -A "$STUB_SITE")"
[ -z "$(git -C "$R" status --porcelain)" ] && ok "D17 the project's own tree is left clean" || bad "D17 tree: $(git -C "$R" status --porcelain)"
v="$(cd "$R" && bun "$LOKI_TS_ENTRY" engine10 verify "$(ls "$R"/.loki/deploys/*.json | sed -n 1p)" 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "verdict: UNCHECKED" <<< "$v" && grep -q "preview: preview of an unproven build" <<< "$v" && grep -q "address: $STUB_LINK" <<< "$v" && ok "D17 loki verify on the record states the label, host, address and health, and never says VERIFIED" || bad "D17 verify: rc $rc $v"
o="$(cd "$R" && bun "$LOKI_TS_ENTRY" deploy down "$PV" 2>&1)"; rc=$?
[ "$rc" = 0 ] && grep -q "projects delete quiet-moon-1" "$STUB_NEON_LOG" && grep -q "remove=remove ${STUB_LINK#http://} --yes" "$STUB_ARGS_LOG" && ok "D17 loki deploy down removes the preview and its database, by the names the signed state holds" || bad "D17 down: rc $rc $o"
has "D17 loki deploy previews lists it as removed" "$(cd "$R" && bun "$LOKI_TS_ENTRY" deploy previews 2>&1)" "$PV  removed"
R2="$(mkrepo d17a)"; sealrun "$R2" chg-d17a; run "$R2" STUB_LIVE="$STUB_LINK" "${HE[@]}"
has "D17 a deploy with no target has its live pages read for accessibility" "$OUT" "accessibility"
R="$(mkapp d17v)"; sealrun "$R" chg-d17v; run "$R" DEST=preview "${HE[@]}"
[ "$RC" = 0 ] && grep -q "Label: preview of a VERIFIED build" <<< "$OUT" && [ "$(cd "$R" && bun "$LOKI_TS_ENTRY" engine10 verify "$(ls "$R"/.loki/deploys/*.json | sed -n 1p)" 2>&1 | sed -n 2p)" = "verdict: VERIFIED" ] && ok "D17 a preview of a VERIFIED build says that, and its record verifies" || bad "D17 proven: rc $RC $(mask "$OUT") $ERR"
R="$(mkapp d17h)"; run "$R" DEST=preview "${HE[@]}" H_URL=http://127.0.0.1:1/
[ "$RC" = 0 ] && grep -q "Only the path of --health-url is used for a preview" <<< "$OUT" && grep -q "Health: it answers (HTTP 200)" <<< "$OUT" && ok "D17 --health-url of another host does not stand in for the preview" || bad "D17 health url: rc $RC $OUT"
R="$(mkapp d17q)"; : > "$STUB_NEON_LOG"; run "$R" DEST=preview STUB_LINK= "${HE[@]}"; PVQ="$(basename "$(ls "$R"/.loki/previews/pv-*.json)" .json)"
o="$(cd "$R" && bun "$LOKI_TS_ENTRY" deploy down "$PVQ" 2>&1)"; rc=$?
[ "$rc" = 1 ] && grep -q "does not know whether Vercel made a deployment" <<< "$o" && ! grep -q "is removed\|are removed" <<< "$o" && ok "D17 a publish that gave no address is never reported as removed" || bad "D17 unknown host: rc $rc $o"
R="$(mkapp d17f)"; : > "$STUB_NEON_LOG"; run "$R" DEST=preview STUB_RC=3 "${HE[@]}"
[ "$RC" = 3 ] && grep -q "projects delete" "$STUB_NEON_LOG" && grep -q '"state": "failed"' <<< "$(pvstate "$R")" && [ ! -d "$R/.loki/deploys" ] && ok "D17 a deploy the host refuses leaves no database behind and is not called a preview" || bad "D17 failed deploy: rc $RC $(cat "$STUB_NEON_LOG") $ERR"
R="$(mkapp d17n)"; run "$R" DEST=preview STUB_NEON_RC=1 "${HE[@]}"
[ "$RC" = 1 ] && grep -q "project limit reached" <<< "$ERR" && ok "D17 no database, no preview: the provider's reason is shown" || bad "D17 neon refusal: rc $RC $ERR"
R="$(mkapp d17k)"; run "$R" DEST=preview STUB_NEON_RC=kill "${HE[@]}"
[ "$RC" = 1 ] && grep -q "is in your Neon account, delete it there" <<< "$ERR" && ok "D17 a database creation that was cut off says a project may be left at Neon" || bad "D17 neon cut off: rc $RC $ERR"
R="$(mkapp d17d)"; : > "$STUB_SITE.down"; run "$R" DEST=preview "${HE[@]}"; rm -f "$STUB_SITE.down"
[ "$RC" = 4 ] && grep -q "it does not answer (last status 500)" <<< "$OUT" && ! grep -q "Live preview:" <<< "$OUT" && ok "D17 an address that does not answer is not called a live preview (exit 4)" || bad "D17 down link: rc $RC $OUT"
# A local boot failure and a hosted wall both withhold app health. Only the wall reached the host.
R="$(mkapp d17exit)"; printf 'process.exit(7);\n' > "$R/server.js"; git -C "$R" add server.js && git -C "$R" commit -qm exit
: > "$STUB_ARGS_LOG"; : > "$STUB_NEON_LOG"; run "$R" DEST=preview "${HE[@]}"
[ "$RC" = 1 ] && [ ! -s "$STUB_ARGS_LOG" ] && grep -q "projects delete" "$STUB_NEON_LOG" && grep -q "the safety list has" <<< "$ERR" && ! grep -q "the host asks for a sign-in" <<< "$OUT" && [ ! -d "$R/.loki/deploys" ] \
    && ok "D17 a failed local start removes its database without calling the host or reporting a wall" || bad "D17 local start: rc $RC"
R="$(mkapp d17w)"; : > "$STUB_SITE.wall"; run "$R" DEST=preview "${HE[@]}"; rm -f "$STUB_SITE.wall"
[ "$RC" = 0 ] && grep -q "the host asks for a sign-in first (HTTP 401)" <<< "$OUT" && grep -Eq '"health_status": *"unchecked"' "$R"/.loki/deploys/*.json && grep -Eq '"health_http_code": *401' "$R"/.loki/deploys/*.json \
    && ok "D17 a sign-in wall of the host is named as that and app health stays unchecked" \
    || bad "D17 wall: rc $RC $(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(s.state,s.health.status,s.safety?.findings.map(f=>f.check),s.steps.map(x=>x.name))' "$R"/.loki/previews/pv-*.json 2>/dev/null)"
# a state file nobody here signed names a database: nothing is removed
F="$(ls "$R"/.loki/previews/pv-*.json)"; sed -i.bak 's/quiet-moon-[0-9]*/the-real-database/' "$F"; rm -f "$F.bak"; : > "$STUB_NEON_LOG"; : > "$STUB_ARGS_LOG"
o="$(cd "$R" && bun "$LOKI_TS_ENTRY" deploy down "$(basename "$F" .json)" 2>&1)"; rc=$?
[ "$rc" = 1 ] && [ ! -s "$STUB_NEON_LOG" ] && [ ! -s "$STUB_ARGS_LOG" ] && grep -q "Nothing was removed" <<< "$o" && ok "D17 an edited state file removes nothing: neither host is called" || bad "D17 edited state: rc $rc $o $(cat "$STUB_NEON_LOG")"
R="$(serving "$(mkrepo d17s)")"; : > "$STUB_NEON_LOG"; run "$R" DEST=preview "${HE[@]}"
[ "$RC" = 0 ] && [ ! -s "$STUB_NEON_LOG" ] && grep -q "none: the app reads no database address" <<< "$OUT" && ok "D17 an app that reads no database address gets none, and the statement says so" || bad "D17 no database: rc $RC $OUT"
# #912: a finding of the safety list stops the publish, in plain words with the route, and the database made for the preview goes away again
R="$(mkapp d17safe 'if (path === "/api/notes") { r.setHeader("content-type", "application/json"); return r.end("[{\"id\":1}]"); }')"; : > "$STUB_NEON_LOG"; : > "$STUB_ARGS_LOG"; run "$R" DEST=preview "${HE[@]}"
[ "$RC" = 1 ] && [ ! -s "$STUB_ARGS_LOG" ] && grep -q "GET /api/notes returns data to a visitor who has not signed in" <<< "$ERR" && grep -q "projects delete" "$STUB_NEON_LOG" && ! ls "$R"/.loki/deploys/*.json >/dev/null 2>&1 \
    && ok "D17 a route open to a visitor who has not signed in stops the preview: nothing is uploaded, and its database is removed" || bad "D17 safety list: rc $RC $ERR $(cat "$STUB_ARGS_LOG")"
# #912 (13.1): the same app once a named person accepted that route: it gets its preview, and the statement and the signed record say what was accepted, by whom and why
KEYNAME="$(sed -n 's/.*loki app-proof accept \([0-9a-f]\{8\}\) .*/\1/p' <<< "$ERR" | sed -n 1p)"
o="$(cd "$R" && bun "$LOKI_TS_ENTRY" app-proof accept "$KEYNAME" --by Dana --reason "the notes are public" 2>&1)"; rc=$?
run "$R" DEST=preview "${HE[@]}"
[ "$rc" = 0 ] && [ "$RC" = 0 ] && grep -q "Safety list: nothing open; GET /api/notes returns data to a visitor who has not signed in (accepted on purpose by Dana on .*: the notes are public)" <<< "$OUT" && grep -q "accepted on purpose by Dana" "$(ls "$R"/.loki/deploys/*.json | sed -n 1p)" \
    && ok "D17 a public app gets its preview once a named person accepted the route, and the statement and the record say so" || bad "D17 accepted finding: accept rc $rc $o; preview rc $RC $(mask "$OUT") $ERR"
# after a start: the run put the checkout back on main, so the build is on the run's branch and main still holds the code from before it
R="$(serving "$(mkrepo d17start)")"; RID=e10-20261221T090000Z-ab12; git -C "$R" checkout -q -b "loki/$RID"; printf 'export const url = process.env.DATABASE_URL;\n' > "$R/built.js"; git -C "$R" add built.js; git -C "$R" commit -qm build
BUILT="$(git -C "$R" rev-parse HEAD)"; git -C "$R" checkout -q -
after_start() { (cd "$R" && env "${HE[@]}" TARGET_DIR="$R" bun -e 'const f = await import(process.argv[1] + "/loki-ts/src/ship/front.ts"); const r = await f.productionDeps().preview(["--execute", "--destination", "preview"], Number(process.argv[2])); console.log(`rc=${r.rc} url=${r.url}`);' "$ROOT" "$1" 2>&1); }
: > "$STUB_ARGS_LOG"; o="$(after_start 0)"
grep -q "rc=1 url=$" <<< "$o" && grep -q "this start left no commit" <<< "$o" && [ ! -s "$STUB_ARGS_LOG" ] && ok "D17 a start that left no commit here gets no preview of the older code" || bad "D17 no run: $o"
mkdir -p "$R/.loki/runs/$RID"; printf '{}\n' > "$R/.loki/runs/$RID/events.jsonl"
o="$(after_start 0)"
grep -q "rc=0 url=$STUB_LINK" <<< "$o" && [ -f "$STUB_SITE/built.js" ] && grep -q "of ${BUILT:0:12} on Vercel" <<< "$o" && grep -q '"provider": "Neon Postgres"' <<< "$(pvstate "$R")" && [ ! -e "$R/built.js" ] \
    && ok "D17 after a start the preview is of the commit the run left, with the database that commit reads, and the checkout is not touched" || bad "D17 after a start: $(mask "$o") $(ls "$STUB_SITE")"
kill "$SITE_PID" 2>/dev/null; wait "$SITE_PID" 2>/dev/null

# H1 (honest label): a held reviewer finding in the words every surface prints, and at the deploy gate. A receipt of the old shape says VERIFIED with a first-time
# DEFECT flag open: the console list and the pull request lines say "a reviewer found a fault and it is still open: <place>: <first sentence>", the pull request
# keeps the whole finding with its id in a details block, no line holds the word DEFECT, and the deploy gate refuses the build with the open finding as the reason.
# Planted defects: H1a pr_body.ts noteLines: drop the open-fault arm (the line is counted as a technical note); H1b ship/environments.ts verifiedReceipt: read
# r["verdict"] again (the gate takes the build).
H1="$T/h1"; mkdir -p "$H1/repo/.loki/runs/e10-h1" "$H1/rec"
git -C "$H1/repo" init -q && git -C "$H1/repo" config user.email t@t && git -C "$H1/repo" config user.name t && printf 'x\n' > "$H1/repo/a.txt" && git -C "$H1/repo" add a.txt && git -C "$H1/repo" commit -q -m one
H1C="$(git -C "$H1/repo" rev-parse HEAD)"; H1T="$(git -C "$H1/repo" rev-parse 'HEAD^{tree}')"
cat > "$H1/gen.ts" <<'TS'
import { writeFileSync } from "node:fs";
const [out, commit, tree] = process.argv.slice(2) as [string, string, string];
const flag = "cross-review flag (claude): DEFECT: backend/src/jobs/processors/ticketNotifications.ts candidatesFor sends the notice twice for one ticket";
writeFileSync(out, JSON.stringify({ schema: "loki.v10.receipt/1", run_id: "e10-h1", verdict: "VERIFIED", loki_version: "13.12.2", head_sha: commit, tree, not_proven: [flag], review: { level: "flag", findings: [flag.slice(flag.indexOf("DEFECT:"))] } }) + "\n");
TS
bun "$H1/gen.ts" "$H1/repo/.loki/runs/e10-h1/receipt.json" "$H1C" "$H1T"
cat > "$H1/read.ts" <<'TS'
const src = `${process.env.DL_ROOT}/loki-ts/src`;
const { readFileSync } = await import("node:fs");
const { notProvenForDisplay } = await import(`${src}/engine10/output.ts`);
const { noteLines, faultSection } = await import(`${src}/engine10/pr_body.ts`);
const { verifiedReceipt } = await import(`${src}/ship/environments.ts`);
const { readVerdict } = await import(`${src}/util/label_gate.ts`);
const [dir, commit, rec] = process.argv.slice(2) as [string, string, string];
const receipt = JSON.parse(readFileSync(`${dir}/.loki/runs/e10-h1/receipt.json`, "utf8")) as Record<string, unknown>;
const say = (k: string, v: unknown): void => console.log(`${k}=${String(v)}`);
const rv = readVerdict(receipt), line = `a reviewer's finding is open (D-0123456789ab, claude): DEFECT: ${(receipt["not_proven"] as string[])[0]!.split("DEFECT: ")[1]}`;
const shown = notProvenForDisplay([line], "NOT_PROVEN", []), pr = noteLines([line]), sec = faultSection(receipt);
say("verdict", rv.verdict);
say("console", shown.holding.join(" ;; "));
say("consoleHolds", shown.holding.length);
say("pr", pr.join(" ;; "));
say("section", sec.replace(/\n+/g, " / "));
say("noWord", ![shown.holding.join(" "), shown.rest.join(" "), pr.join(" "), sec].join(" ").includes("DEFECT"));
const gate = await verifiedReceipt(dir, rec, commit);
say("gate", "why" in gate ? gate.why : "TAKEN");
TS
h1="$(cd "$ROOT/loki-ts" && DL_ROOT="$ROOT" bun "$H1/read.ts" "$H1/repo" "$H1C" "$H1/rec" 2>&1)"
h1v() { printf '%s\n' "$h1" | sed -n "s/^$1=//p"; }
[ "$(h1v verdict)" = "NOT_PROVEN" ] && [ "$(h1v consoleHolds)" = 1 ] && case "$(h1v console)" in "a reviewer found a fault and it is still open: backend/src/jobs/processors/ticketNotifications.ts: candidatesFor sends the notice twice for one ticket") true ;; *) false ;; esac && ok "H1 the console lists a held finding as a fault that is still open, with its place and first sentence" || bad "H1 console: $h1"
case "$(h1v pr)" in "A reviewer found a fault and it is still open: backend/src/jobs/processors/ticketNotifications.ts: candidatesFor sends"*) ok "H1 the pull request line says the same, in the same words" ;; *) bad "H1 pull request line: $h1" ;; esac
case "$(h1v section)" in *"<details>"*"Id: D-"*"candidatesFor sends the notice twice for one ticket"*"</details>"*) ok "H1 the pull request keeps the whole finding and its id in a details block" ;; *) bad "H1 details block: $h1" ;; esac
[ "$(h1v noWord)" = true ] && ok "H1 no line of the console or the pull request holds the word DEFECT" || bad "H1 the word DEFECT is shown: $h1"
case "$(h1v gate)" in *"a reviewer's finding is open: "*) ok "H1 the deploy gate does not take a build whose stored VERIFIED has a finding open, and says why" ;; *) bad "H1 gate: $h1" ;; esac

echo "TEST: the numbers read between deploys (service record)"
if [ -d "$ROOT/packages/control-plane/node_modules" ]; then
    mkdir -p "$T/svcnum/home"
    res="$(HOME="$T/svcnum/home" bun "$ROOT/tests/min/fixtures/service-numbers.ts" "$ROOT" "$T/svcnum" 2>&1)"; rc=$?
    [ "$rc" = 0 ] || bad "service numbers driver exited $rc: $(printf '%s' "$res" | tail -3)"
    while IFS= read -r l; do case "$l" in PASS\ *) ok "service numbers: ${l#PASS }" ;; FAIL\ *) bad "service numbers: ${l#FAIL }" ;; esac; done <<< "$res"
else echo "SKIP: service numbers (packages/control-plane is not installed)"; fi

mkdir -p "$T/cr"; cr="$(HOME="$T/cr" bun "$ROOT/tests/min/fixtures/condition-readings.ts" 2>&1)" && ok "each agreement condition gets its own reading" || bad "condition-readings: $cr"

incident_rehearsal

fi
finish
