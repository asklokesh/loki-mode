#!/usr/bin/env bash
# deploy/helm/exercise.sh - install the Loki chart on a real cluster, use it, and write down what was seen (#793).
# Rendering and linting a chart does not show that it installs. This makes one namespace of its own, never touches another, and removes it at the end.
#
# usage: deploy/helm/exercise.sh --context NAME [--chart DIR|FILE.tgz|URL] [--from DIR|FILE.tgz|URL] [--image REPO:TAG] [--issue OWNER/REPO#N --secret-env FILE] [--keep], or --render [--chart DIR], or --local-failover [--jobs N] [--recovery-seconds N]
#   --context     the kubectl context to use. There is no default, so it never lands on whatever cluster happens to be current.
#   --chart       the chart to exercise (default: deploy/helm/autonomi beside this script; a release carries loki-mode-chart-X.Y.Z.tgz)
#   --from        an earlier chart: installed first, given data, then upgraded to --chart
#   --image       a container image other than the chart's own, for a cluster that cannot pull
#   --issue       a real issue a worker pod builds, with a model: this one costs money. Needs --secret-env, a file of KEY=value lines
#                 (a model key and a GitHub token) that becomes the chart's Secret. Its values are never printed.
#   --keep        leave the namespace for a look
#   --render      render only, no cluster and no --context: Hub storage, enterprise HA and external workers
#   --local-failover   run two bundled Hubs and a temporary PostgreSQL pair on loopback only
# Steps, each PASS, FAIL or SKIP with what was seen:
#   install   the chart installs with its default values, its own test pod passes, and a worker pod is running
#   data      a run recorded in the Hub before a `helm upgrade` is there after it
#   scaling   with KEDA in the cluster: worker pods are counted while items are queued and after they are gone (the pods sleep, so no model is used)
#   render    with --render: two Hubs without the database Secret are refused; with it the manifest names the Secret and holds no address
#   run       with --issue: a worker pod takes the item from the Hub, and the run ends with a receipt
# Exit: 0 every step that ran passed, 1 one failed, 2 usage. A skipped step is named and is not a pass.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
usage() { sed -n '5p' "${BASH_SOURCE[0]}" | cut -c3- >&2; exit 2; }
if [ "${1:-}" = --local-failover ]; then
    shift
    exec python3 -IB "$HERE/exercise-postgres.py" "$@"
fi
context="" chart="$HERE/autonomi" from="" image="" issue="" secret_env="" keep=0 render=0
while [ $# -gt 0 ]; do
    case "$1" in
        --context|--chart|--from|--image|--issue|--secret-env) [ -n "${2:-}" ] || usage ;;
    esac
    case "$1" in
        --context) context="$2"; shift ;;
        --chart) chart="$2"; shift ;;
        --from) from="$2"; shift ;;
        --image) image="$2"; shift ;;
        --issue) issue="$2"; shift ;;
        --secret-env) secret_env="$2"; shift ;;
        --keep) keep=1 ;;
        --render) render=1 ;;
        *) usage ;;
    esac
    shift
done
if [ "$render" = 1 ]; then
    command -v helm >/dev/null 2>&1 || { echo "exercise: helm is needed" >&2; exit 2; }
    rc=0
    out="$(helm template ex "$chart" --set controlplane.replicas=2 2>&1)"
    got=$?
    if [ "$got" != 0 ] && [[ "$out" == *"needs controlplane.database.existingSecret"* ]]; then
        echo "PASS  render: two Hubs without the database Secret are refused"
    else
        echo "FAIL  render: two Hubs without the database Secret: exit $got: $(tail -2 <<< "$out" | tr '\n' ' ')"
        rc=1
    fi
    out="$(helm template ex "$chart" --set controlplane.replicas=2 --set controlplane.database.existingSecret=ex-db 2>&1)"
    got=$?
    if [ "$got" = 0 ] && [[ "$out" == *'name: "ex-db"'* && "$out" == *"key: LOKI_CONTROL_DB"* && "$out" != *"postgres://"* && "$out" != *"claimName:"* && "$out" != *'control.db"'* ]]; then
        echo "PASS  render: with the Secret the manifest names it and holds no address"
    else
        echo "FAIL  render: with the Secret: exit $got, $(grep -E 'postgres://|claimName:|control\.db"|Error' <<< "$out" | head -3 | tr '\n' ' ')"
        rc=1
    fi
    # Test the actual install overlay, including its external worker queue.
    # Use only placeholder Secret names. Rendering must not contact a cluster.
    out="$(helm template ex "$chart" -f "$chart/values-enterprise.yaml" -f "$chart/values-enterprise-ha.yaml" \
        --set secrets.existingSecret=hub-auth --set controlplane.database.existingSecret=hub-db 2>&1)"
    if [ "$?" = 0 ] && [ "$(grep -c '^kind: Deployment$' <<< "$out")" = 1 ] &&
       [ "$(grep -c '^kind: PodDisruptionBudget$' <<< "$out")" = 1 ] &&
       ! grep -Eq '^kind: (PersistentVolumeClaim|Job|ScaledJob)$|claimName:' <<< "$out" &&
       grep -q 'replicas: 3$' <<< "$out" && grep -q 'type: RollingUpdate' <<< "$out" &&
       grep -q 'maxUnavailable: 0$' <<< "$out" && grep -q 'maxSurge: 1$' <<< "$out" &&
       grep -q 'topologyKey: "kubernetes.io/hostname"' <<< "$out" && grep -q 'topologyKey: "topology.kubernetes.io/zone"' <<< "$out" &&
       grep -q 'path: /live$' <<< "$out" && grep -q 'path: /ready$' <<< "$out" &&
       grep -A1 'name: LOKI_CONTROL_REQUIRE_POSTGRES$' <<< "$out" | grep -q 'value: "1"' &&
       grep -A1 'name: LOKI_QUEUE$' <<< "$out" | grep -q 'value: "control"'; then
        echo "PASS  render: replicated enterprise Hub, writer required, external queue, probes and disruption budget"
    else
        echo "FAIL  render: enterprise Hub overlay or its availability settings"
        rc=1
    fi
    # The private worker install must never fall back to a local Hub or owner
    # token, including in the KEDA metrics request. All names are synthetic.
    fleet=(-f "$chart/values-worker-only.yaml" --set worker.hubQueue.externalUrl=https://hub.example.internal:8443/
        --set worker.hubQueue.tokenSecret.name=worker-auth,worker.hubQueue.tokenSecret.key=WORKER
        --set-json 'worker.extraEnv=[{"name":"GITHUB_TOKEN","valueFrom":{"secretKeyRef":{"name":"build-auth","key":"GIT"}}}]'
        --set-json 'security.networkPolicy.workerEgress=[{"to":[{"ipBlock":{"cidr":"192.0.2.1/32"}}],"ports":[{"port":8443}]}]')
    stats=(--set worker.hubQueue.statsTokenSecret.name=scale-auth,worker.hubQueue.statsTokenSecret.key=STATS)
    # An in-cluster route supplies every destination, including the model
    # gateway. This checks manifests only. Enforcement needs a supporting CNI.
    private=(-f "$chart/values-worker-only.yaml" --namespace builders
        --set worker.hubQueue.tokenSecret.name=worker-auth,worker.hubQueue.tokenSecret.key=WORKER
        --set config.airgap=true,worker.privateServices.hub=hub-proxy,worker.privateServices.git=git-internal
        --set-json 'worker.extraEnv=[{"name":"ANTHROPIC_API_KEY","valueFrom":{"secretKeyRef":{"name":"build-auth","key":"MODEL"}}}]')
    for mode in deployment serverless; do
        if ! out="$(helm template ex "$chart" "${private[@]}" "${stats[@]}" --set worker.mode="$mode",worker.privateServices.model=model-proxy 2>&1)" ||
           ! grep -q 'value: "https://hub-proxy.builders.svc.cluster.local"' <<< "$out" ||
           ! grep -A1 'name: ANTHROPIC_BASE_URL' <<< "$out" | grep -q 'value: "https://model-proxy.builders.svc.cluster.local"' ||
           ! grep -A1 'name: GH_HOST' <<< "$out" | grep -q 'value: "git-internal.builders.svc.cluster.local"' ||
           ! grep -q 'k8s-app: kube-dns' <<< "$out" ||
           [ "$(grep -Ec 'app.kubernetes.io/name: "(git-internal|hub-proxy|model-proxy)"' <<< "$out")" != 3 ] ||
           grep -Eq 'ipBlock:|0\.0\.0\.0/0|::/0' <<< "$out"; then
            echo "FAIL  private workers: $mode routes and isolation"
            rc=1
        else
            echo "PASS  private workers: $mode renders cluster-only routes"
        fi
    done
    for setting in worker.replicas=1 worker.privateServices.model=public.example \
        worker.privateServices.model=hub-proxy worker.privateServices.model=model-proxy,config.airgap=false \
        worker.privateServices.model=model-proxy,worker.hubQueue.externalUrl=https://hub.invalid \
        worker.privateServices.model=model-proxy,security.networkPolicy.enabled=false \
        'worker.privateServices.model=model-proxy,worker.extraEnv[0].valueFrom.secretKeyRef.optional=true'; do
        if helm template ex "$chart" "${private[@]}" --set "$setting" >/dev/null 2>&1; then
            echo "FAIL  private workers: accepted $setting"
            rc=1
        fi
    done
    for mode in Deployment ScaledObject ScaledJob; do
        flags=("${fleet[@]}")
        case "$mode" in
            ScaledObject) flags+=("${stats[@]}" --set keda.enabled=true) ;;
            ScaledJob) flags+=("${stats[@]}" --set worker.mode=serverless) ;;
        esac
        if ! out="$(helm template ex "$chart" "${flags[@]}" 2>&1)" ||
           ! grep -qx "kind: $mode" <<< "$out" ||
           grep -Eq '^kind: (Service|Secret|Pod|Job|Role|RoleBinding|PersistentVolumeClaim)$|secretRef:|controlplane|control-token|LOKI_CONTROL_DB' <<< "$out" ||
           [ "$(grep -c 'automountServiceAccountToken: false' <<< "$out")" != 2 ] ||
           ! grep -q 'ingress: \[\]' <<< "$out" || ! grep -q 'cidr: 192.0.2.1/32' <<< "$out" ||
           ! grep -A1 'name: LOKI_CONTROL_URL$' <<< "$out" | grep -q 'value: "https://hub.example.internal:8443"$' ||
           ! grep -A4 'name: LOKI_CONTROL_TOKEN$' <<< "$out" | grep -q 'key: "WORKER"$' ||
           ! grep -q 'name: worker-auth' <<< "$out" || ! grep -q 'name: build-auth' <<< "$out" ||
           ! grep -A1 'name: LOKI_QUEUE$' <<< "$out" | grep -q 'value: "control"'; then
            echo "FAIL  workers: $mode isolation, network policy or credential references"
            rc=1
        elif [ "$mode" != Deployment ] && { ! grep -q 'url: https://hub.example.internal:8443/v1/queue/stats$' <<< "$out" ||
             ! grep -A1 'name: scale-auth' <<< "$out" | grep -q 'key: "STATS"' ||
             ! grep -q 'valueLocation: workers_wanted' <<< "$out"; }; then
            echo "FAIL  workers: $mode stats URL or credential"
            rc=1
        elif [ "$mode" = ScaledJob ] && ! grep -q -- '- --once$' <<< "$out"; then
            echo "FAIL  workers: ScaledJob missing --once"
            rc=1
        else
            echo "PASS  workers: $mode uses the existing Hub and named Secret keys"
        fi
    done
    rejected=0
    for setting in worker.hubQueue.externalUrl=http://hub.invalid worker.hubQueue.externalUrl=https://user@hub.invalid \
        worker.hubQueue.externalUrl=https://hub.invalid/api worker.hubQueue.tokenSecret.key= profile.workerOnly=false \
        secrets.existingSecret=owner security.rbac.enabled=true security.networkPolicy.enabled=false \
        worker.mode=job worker.mode=serverless keda.enabled=true worker.enabled=false 'queue.command={other}' \
        security.containerSecurityContext.privileged=true 'worker.extraEnv[0].valueFrom.secretKeyRef.name=worker-auth' \
        'worker.extraEnv[0].name=LOKI_CONTROL_URL' 'worker.extraEnv[0].name=GITHUB_TOKEN,worker.extraEnv[0].value=example' \
        'worker.mode=serverless,worker.hubQueue.statsTokenSecret.name=worker-auth,worker.hubQueue.statsTokenSecret.key=WORKER'; do
        # --set-json is processed before --set. Index overrides replace the
        # worker.extraEnv name even when a Secret reference was already given.
        if helm template ex "$chart" "${fleet[@]}" --set "$setting" >/dev/null 2>&1; then
            echo "FAIL  workers: accepted $setting"
            rc=1
        else
            rejected=$((rejected + 1))
        fi
    done
    echo "INFO  workers: $rejected unsafe or incomplete configurations refused"
    exit "$rc"
fi
[ -n "$context" ] || usage
[ -z "$issue" ] || [ -f "$secret_env" ] || usage
for t in kubectl helm curl python3; do command -v "$t" >/dev/null 2>&1 || { echo "exercise: $t is needed" >&2; exit 2; }; done

ns="loki-exercise-$$"
rel="ex"
name="$rel-autonomi"
wait_s="${LOKI_EXERCISE_WAIT:-300}"
port="${LOKI_EXERCISE_PORT:-47931}"
K() { kubectl --context "$context" --namespace "$ns" "$@"; }
H() { helm --kube-context "$context" --namespace "$ns" "$@"; }
failed=0
forward=""
pass() { echo "PASS  $*"; }
skip() { echo "SKIP  $*"; }
fail() { echo "FAIL  $*"; failed=1; }
finish() {
    [ -z "$forward" ] || kill "$forward" 2>/dev/null
    if [ "$keep" = 1 ]; then echo "left in place: namespace $ns (kubectl --context $context delete namespace $ns)"; else kubectl --context "$context" delete namespace "$ns" --wait=false >/dev/null 2>&1; fi
}
kubectl --context "$context" create namespace "$ns" >/dev/null || { echo "exercise: no namespace could be made in $context" >&2; exit 1; }
trap finish EXIT

values=()
[ -z "$image" ] || values+=(--set "image.repository=${image%:*}" --set "image.tag=${image##*:}")
if [ -n "$secret_env" ]; then
    K create secret generic loki-keys --from-env-file="$secret_env" >/dev/null || { echo "exercise: the Secret could not be made from $secret_env" >&2; exit 1; }
    values+=(--set secrets.existingSecret=loki-keys)
fi
put() { # put <chart> [more helm arguments]: install or upgrade, and wait until the pods are ready
    local c="$1"
    shift
    H upgrade --install "$rel" "$c" ${values[@]+"${values[@]}"} "$@" --wait --timeout "${wait_s}s" 2>&1 | tail -3
    return "${PIPESTATUS[0]}"
}
api() { # api METHOD PATH [JSON]: the Hub, through a forwarded port; the token stays off the command line
    local token
    token="$(K get secret "$name-control-token" -o 'jsonpath={.data.LOKI_CONTROL_TOKEN}' | base64 -d)"
    printf 'header = "Authorization: Bearer %s"\n' "$token" | curl --silent --show-error --fail --max-time 20 --config - -X "$1" -H 'content-type: application/json' ${3:+--data "$3"} "http://127.0.0.1:$port$2"
}
connect() { # a new port-forward: the old one ends with the pod it was tied to
    [ -z "$forward" ] || kill "$forward" 2>/dev/null
    kubectl --context "$context" --namespace "$ns" port-forward "svc/$name-controlplane" "$port:47821" >/dev/null 2>&1 & # not through K: $! would be a shell and the forward would outlive the kill
    forward=$!
    local i
    for i in $(seq 1 30); do
        curl --silent --fail --max-time 2 "http://127.0.0.1:$port/ready" >/dev/null 2>&1 && return 0
        sleep 1
    done
    echo "exercise: the Hub did not answer on port $port" >&2
    return 1
}
field() { python3 -I -c 'import json, sys
v = json.load(sys.stdin)
for k in sys.argv[1].split("."):
    v = v.get(k) if isinstance(v, dict) else None
print("" if v is None else v)' "$1"; }
workers() { K get pods -l app.kubernetes.io/component=worker --field-selector=status.phase=Running --no-headers 2>/dev/null | grep -c .; }

# ---- install, with data written before an upgrade when an earlier chart was given ----
marker='{"source":"exercise","run_id":"before-upgrade","events":[{"v":1,"seq":0,"ts":"2026-01-01T00:00:00Z","run":"before-upgrade","type":"run.started","stage":null,"data":{"provider":"claude"}}]}'
# An earlier chart is installed with the Hub's volume on: chart 0.1.0 left it off, and such an install has no data to keep.
if why="$(if [ -n "$from" ]; then put "$from" --set persistence.controlDb.enabled=true; else put "$chart"; fi)"; then
    if test_out="$(H test "$rel" 2>&1)"; then
        seen="$(workers)"
        if [ -n "$from" ]; then pass "install: the earlier chart $from installs and its own test pod passed"
        elif [ "$seen" -ge 1 ]; then pass "install: the Hub is ready, its own test pod passed, and $seen worker pod(s) run with the default values"
        else fail "install: the Hub is ready and no worker pod runs"; fi
    else
        fail "install: the chart's test pod failed: $(tail -2 <<< "$test_out" | tr '\n' ' ')"
    fi
else
    fail "install: $why"
fi
if [ "$failed" = 0 ] && connect && api POST /v1/ingest "$marker" >/dev/null; then
    before="$(K get pod -l app.kubernetes.io/component=controlplane -o 'jsonpath={.items[0].metadata.uid}')"
    if why="$(put "$chart" --set-string "controlplane.podAnnotations.exercise=second")" && connect; then
        after="$(K get pod -l app.kubernetes.io/component=controlplane -o 'jsonpath={.items[0].metadata.uid}')"
        kept="$(api GET /v1/runs/exercise/before-upgrade 2>/dev/null | field run_id)"
        if [ "$kept" != before-upgrade ]; then fail "data: the run recorded before the upgrade is gone"
        elif [ "$before" = "$after" ]; then fail "data: the Hub's pod was not replaced, so this shows nothing"
        elif [ "$(workers)" -lt 1 ]; then fail "data: the record was kept and no worker pod runs after the upgrade"
        else pass "data: the Hub's pod was replaced by the upgrade${from:+ from $from} and the run recorded before it is still there"; fi
    else
        fail "data: the upgrade failed: $why"
    fi
else
    fail "data: no run could be recorded in the Hub"
fi

# ---- scaling ----
if ! kubectl --context "$context" get crd scaledobjects.keda.sh >/dev/null 2>&1; then
    skip "scaling: KEDA is not in this cluster"
elif [ "$failed" = 0 ] && why="$(put "$chart" --set keda.enabled=true --set keda.minReplicaCount=0 --set keda.maxReplicaCount=3 --set keda.pollingInterval=5 --set keda.cooldownPeriod=10 --set 'queue.command={sleep,3600}' --set worker.terminationGracePeriodSeconds=1)" && connect; then
    ids=()
    for i in 1 2 3; do ids+=("$(api POST /v1/queue/items "{\"kind\":\"start\",\"repo\":\"loki-exercise/none\",\"ref\":\"loki-exercise/none#$i\"}" | field item.id)"); done
    counts=""
    most=0
    watch_pods() { # watch_pods <want>: samples every 5 s until that many run, or the time is up
        local end=$((SECONDS + wait_s)) n
        while :; do
            n="$(workers)"
            counts="$counts $n"
            [ "$n" -le "$most" ] || most="$n"
            [ "$n" != "$1" ] || return 0
            [ "$SECONDS" -lt "$end" ] || return 1
            sleep "${LOKI_EXERCISE_STEP:-5}"
        done
    }
    if watch_pods 3; then
        for i in "${ids[@]}"; do api POST "/v1/queue/items/$i/cancel" '{}' >/dev/null; done
        watch_pods 0 && pass "scaling: worker pods went to $most with 3 items queued and to 0 with none (counts seen:$counts)" || fail "scaling: worker pods stayed after the queue was empty (counts seen:$counts)"
    else
        fail "scaling: 3 items were queued and the worker pods did not reach 3 (counts seen:$counts)"
    fi
else
    fail "scaling: the chart did not come up with KEDA on${why:+: $why}"
fi

# ---- a real run ----
if [ -z "$issue" ]; then
    skip "run: no --issue was given (it uses a model and costs money)"
elif [ "$failed" = 0 ] && why="$(put "$chart")" && connect; then
    id="$(api POST /v1/queue/items "{\"kind\":\"start\",\"repo\":\"${issue%#*}\",\"ref\":\"$issue\"}" | field item.id)"
    end=$((SECONDS + ${LOKI_EXERCISE_RUN_WAIT:-7200}))
    state=""
    while [ "$SECONDS" -lt "$end" ]; do
        state="$(api GET "/v1/queue/items/$id" 2>/dev/null | field item.state)"
        case "$state" in done|failed|cancelled) break ;; esac
        sleep "${LOKI_EXERCISE_STEP:-15}"
    done
    run="$(api GET '/v1/runs?limit=50' | python3 -I -c 'import json, sys
print(next((r["source_id"] + ":" + r["run_id"] for r in json.load(sys.stdin)["runs"] if r["run_id"] != "before-upgrade"), ""))')"
    detail="$([ -z "$run" ] || api GET "/v1/runs/$run")"
    receipt="$(field receipt.sha256 <<< "${detail:-null}" 2>/dev/null)"
    if [ "$state" = done ] && [ -n "$receipt" ]; then pass "run: a worker pod took $issue from the Hub; run $run ended $(field effective_verdict <<< "$detail") with receipt $receipt"
    else fail "run: the item ended ${state:-unfinished}, run ${run:-none}, receipt ${receipt:-none}"; fi
else
    fail "run: the chart did not come up${why:+: $why}"
fi
exit "$failed"
