#!/usr/bin/env bash
# Every source a distribution copies must exist in the repository: each non-stage
# COPY in docker/Dockerfile and docker/Dockerfile.sandbox, and each path the
# release.yml "Create release artifacts" step copies into the Claude Code zip
# (the for-loop directories and the individual runtime files). A missing source
# fails the Docker build or aborts the release step (set -e) after the version is
# already burned; this catches it before the push. Also checks that .dockerignore
# does not exclude a top-level directory a COPY needs.
#
# Also: a Docker build stage that copies loki-ts/src must copy every loki-ts file src/ imports from
# outside src/ (v11.118.0's image build broke on ../../data/model-pricing.json).
#
# Also: the control-plane server bundles the way deploy/hub/Dockerfile builds it: a tree holding only
# packages/control-plane and loki-ts/src, loki-ts/data, schemas and autonomy/lib/secret-paths.json, each package with only the dependencies its own
# lock file installs, by the install line both Dockerfiles run (that line, and the two files it reads, must be in both). Skipped when bun or an install is unavailable.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. docker/Dockerfile: add `COPY --chown=loki:loki plantdir/ ./plantdir/`
#      (a directory that does not exist).
#   2. .github/workflows/release.yml: put `plantdir` in the `for d in ...` loop.
#   3. either Dockerfile: drop the loki-ts `bun install` line: its install leg fails. A server import of a package no lock file names:
#      the control-plane bundle leg fails with Could not resolve.
#   4. docker/docker-compose.yml: publish "57374:57374" again: the no-57374 leg fails.
#   5. docker/Dockerfile.sandbox: drop `ENV LOKI_IN_CONTAINER=1`: its EXPOSE/ENV leg fails.
#
# Also (lane E3): the install profiles. Static legs (stdlib only, always run) read values-enterprise.yaml,
# values-airgap.yaml, the default values.yaml, the compose override and the Control Plane UI source. Helm legs
# (helm lint and helm template; SKIP, said out loud, when helm is not installed) render each profile and assert on
# the manifests. The compose leg runs `docker compose config` (renders, starts nothing). Doctor legs run the
# bash `loki doctor --airgap --json` with and without the profile's environment. Plants used (each reverted):
#   6. values-enterprise.yaml: persistence.controlDb.enabled: false: the static leg and the render (preflight) fail.
#   7. values-enterprise.yaml: drop `- podSelector: {}` under ingressFrom: the static leg and the NetworkPolicy leg fail.
#   8. _helpers.tpl: delete the `set as a plain value` range: the plain-token leg fails (the render succeeds).
#   9. _helpers.tpl: delete the SQLite single-writer check in autonomi.controlplane.preflight: the replicas legs fail.
#   _helpers.tpl: drop the Secret test in autonomi.controlplane.preflight, or render LOKI_CONTROL_DB as a value: the --render row fails.
#  10. _helpers.tpl autonomi.image: drop the digest branch: the air-gapped image leg fails (image renders by tag).
#  11. templates/tests/test-controlplane-health.yaml: hard-code curlimages/curl again: the air-gapped image leg fails.
#  12. deployment-controlplane.yaml: use security.containerSecurityContext only: the read-only root leg fails.
#  13. packages/control-plane/ui/index.html: add a fonts.googleapis.com stylesheet link: the UI leg fails.
#  14. autonomy/loki _loki_airgap_profile_checks: always print ok for the token check: the doctor token leg fails.
#  15. docker-compose.enterprise.yml: drop read_only: the static and compose legs fail.
#  16. _helpers.tpl: delete the existing-Secret refusal: the "without an existing Secret" leg fails.
#  17. _helpers.tpl: delete the ingress refusal: the ingress.enabled=true leg fails.
#  18. deployment-controlplane.yaml: delete the LOKI_TENANCY block: the tenancy leg fails.
#  19. values-enterprise.yaml: readiness path /v1/runs: the probes leg fails.
#  20. _helpers.tpl: delete the image.repository registry-prefix check: the public image.repository leg fails.
#  21. configmap.yaml: drop CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: the ConfigMap switches leg fails.
#  22. autonomy/loki: clear the required-egress verdict when LOKI_AIRGAP=true: the doctor exit-code leg fails.
#  23. autonomy/loki: drop network_policy_enforcement from not_audited: the could-not-check leg fails.
#  24. values-enterprise.yaml: swap the backup for a copy of control.db: the backup leg fails.
#  25. configmap.yaml: read config.airgap as truthy again: the old-typed values leg fails.
#  26. _helpers.tpl: refuse only the control token key in env lists: 20 route-and-name legs fail.
#  27. docker-compose.enterprise.yml: DIR=/tmp for the backup: the backup leg fails.
#  28. values-enterprise.yaml: restore by mv onto control.db: the restore leg fails.
#  29. _helpers.tpl: skip the LoadBalancer refusal: its refuse-and-allow leg fails.
#  30. _helpers.tpl: skip the store-on-an-emptyDir refusal: its leg fails.
#  31. deployment-controlplane.yaml: hard-code automountServiceAccountToken: true: the no-API-token leg fails.
#  32. values-enterprise.yaml: accessMode ReadWriteOnce: the ReadWriteOncePod leg fails.
#  33. _helpers.tpl: skip the allowedHosts refusal: 5 air-gapped host legs fail.
#  34. _helpers.tpl: skip "airgap needs enterprise": its leg fails.
#  35. _helpers.tpl: match an allowed host as a bare suffix (no dot): the notexample.internal leg fails.
# The doctor tmpfs-store leg runs on Linux only (it reads /proc/self/mountinfo); it was not run or planted on macOS.
#
# Also (lane IMAGE): the Hub, the Control Plane alone (deploy/hub/Dockerfile, deploy/hub/Dockerfile.dockerignore,
# deploy/hub/compose.yaml, deploy/helm/control-plane). Static legs read the Dockerfile and its allowlist; the compose
# legs run `docker compose config` (no daemon needed, starts nothing); the chart legs run helm lint and helm template;
# the runtime legs start the bundled server laid out and configured from the Dockerfile's runtime stage (paths moved
# under the test dir, PORT 0, the token only where the leg says so): refused with exit 2 and no database on a 0.0.0.0 bind with no token, and on
# loopback with a token it answers /ready, reports the VERSION file in /health, serves ../ui/dist and guards /v1.
# The image itself is never built here (no daemon is assumed).
#  36. deploy/hub/Dockerfile: drop `USER loki`: the non-root leg fails.
#  37. deploy/hub/Dockerfile: HEALTHCHECK on /v1/runs: the health check leg fails.
#  38. deploy/hub/Dockerfile.dockerignore: drop `!schemas/`: the allowlist leg fails.
#  39. deploy/hub/Dockerfile: add `LOKI_CONTROL_ALLOW_INSECURE_BIND=1` to the runtime ENV: the no-insecure-bind leg and
#      the runtime refusal leg fail.
#  40. deploy/hub/Dockerfile: drop `COPY VERSION /app/VERSION`: the version leg fails.
#  41. deploy/hub/compose.yaml: `${LOKI_CONTROL_TOKEN:-}`: the compose no-token leg fails.
#  42. deploy/hub/compose.yaml: publish "47821:47821" (no address): the compose loopback leg fails.
#  43. deploy/helm/control-plane/templates/_helpers.tpl: drop the secretKeys range in lcp.noModelKeys: its leg fails.
#  44. deploy/helm/control-plane/templates/deployment.yaml: drop automountServiceAccountToken: false: its leg fails.
#  45. deploy/hub/Dockerfile: drop `COPY --from=build /src/loki-ts/data ./loki-ts/data`: the server exits 1 at load (ENOENT
#      finding-schema.json), so the refusal leg and the start leg fail. That was the state of the image before this lane.
#  46. deploy/hub/Dockerfile: drop the autonomy/lib/setup-requirements.json COPY: the same two legs fail (ENOENT at load).
#  47. autonomy/loki _LOKI_AIRGAP_EGRESS_ENV: drop the LOKI_SERVICENOW_URL row: the airgap registry guard names it unlisted
#      and the doctor leg does not name its host.
#  49. (#793, planted 2026-12-21, each alone, seen red, restored) values.yaml worker.mode back to job, or persistence.controlDb.enabled back to false: the
#      default-render legs fail. _helpers.tpl: drop the worker.spec refusal: its leg fails. job-worker.yaml: the fixed name back: the new-Job leg fails.
#      docker/Dockerfile: drop the .loki folders: the mount leg fails. release.yml: drop the chart package: its leg fails. keda-scaledobject.yaml: drop
#      selectPolicy: the scale-in leg fails. deploy/helm/exercise.sh: report the lost run as kept, or count no pods: its legs fail.
#  48. the airgap registry leg: drop packages/control-plane from AIRGAP_TREES: the fixture mutation under it stays green
#      and its leg fails.

# Also called by the enterprise exercise for its clean rebuild. Only local files
# are read. The caller owns the staging directory and cleans it on failure.
if [ "${1:-}" = --stage-offline-deps ]; then
    shift
    exec python3 -IB - "$@" <<'PYDEPS'
import json
import os
from pathlib import Path
import re
import shutil
import sys

source, candidate = (Path(arg).resolve(strict=True) for arg in sys.argv[1:3])
projects = sys.argv[3:]
allowed = {"loki-ts", "packages/control-plane", "packages/control-plane/ui", "packages/github-app"}
if not projects or not set(projects) <= allowed or len(projects) != len(set(projects)) or source == candidate:
    sys.exit("Give distinct source and staging roots and unique supported project paths.")

# The committed Bun text lock uses JSON with trailing commas. Do not strip
# commas inside string tokens.
def read_lock(text):
    return json.loads(re.sub(r'("(?:\\.|[^"\\])*")|,\s*(?=[}\]])',
                             lambda match: match[1] or "", text))

def lock_parts(key):
    parts = re.findall(r"(?:@[^/]+/)?[^/]+", key)
    if "/".join(parts) != key or any(part in (".", "..") for part in parts):
        raise ValueError("invalid lock package path: " + key)
    return parts

def module_path(modules, key):
    return modules / "/node_modules/".join(lock_parts(key))

for relative in projects:
    src, dest = source / relative, candidate / relative
    for name in ("bun.lock", "package.json"):
        if (src / name).read_bytes() != (dest / name).read_bytes():
            sys.exit(f"{relative}: staged {name} differs from the dependency source")
    manifest = json.loads((dest / "package.json").read_text())
    lock = read_lock((dest / "bun.lock").read_text())
    if lock["lockfileVersion"] != 1 or set(lock["workspaces"]) != {""}:
        sys.exit(f"{relative}: unsupported Bun lock layout")
    packages = lock["packages"]
    roots = lock["workspaces"][""]
    original = (src / "node_modules").resolve(strict=True)
    original.relative_to(src.resolve(strict=True))
    staged = dest / "node_modules"
    if staged.exists() or staged.is_symlink():
        sys.exit(f"{relative}: dependency destination must be empty")
    visited = set()

    def verify(key, optional=False):
        path = module_path(original, key)
        entry = packages[key]
        meta_file = path / "package.json"
        if not meta_file.is_file():
            if optional and not path.exists() and not path.is_symlink():
                return
            raise ValueError(f"{relative}: missing pinned dependency {key} ({entry[0]})")
        if key in visited:
            return
        meta_file.resolve(strict=True).relative_to(original)
        observed = json.loads(meta_file.read_text())
        actual = f"{observed['name']}@{observed['version']}"
        if actual != entry[0]:
            raise ValueError(f"{relative}: {key} is {actual}, expected {entry[0]}")
        visited.add(key)
        data = entry[2]
        children = {name: False for name in data.get("dependencies", {})}
        children.update({name: True for name in data.get("optionalDependencies", {})})
        for name in data.get("peerDependencies", {}):
            children.setdefault(name, name in data.get("optionalPeers", []))
        parents = lock_parts(key)
        for name, may_be_missing in children.items():
            # Resolve at the closest node_modules that contains a lock entry.
            choices = ["/".join(parents[:depth] + [name]) for depth in range(len(parents), -1, -1)]
            selected = next((choice for choice in choices if choice in packages), None)
            if selected is None:
                if may_be_missing:
                    continue
                raise ValueError(f"{relative}: {key} has no lock entry for {name}")
            for shadow in choices[:choices.index(selected)]:
                found = module_path(original, shadow)
                if found.exists() or found.is_symlink():
                    raise ValueError(f"{relative}: unlocked dependency shadows {selected}: {shadow}")
            verify(selected, may_be_missing)

    for kind in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
        if manifest.get(kind, {}) != roots.get(kind, {}):
            sys.exit(f"{relative}: package.json {kind} differs from Bun lock")
        for name in roots.get(kind, {}):
            verify(name, kind == "optionalDependencies")

    shutil.copytree(original, staged, symlinks=True)
    for folder, dirs, files in os.walk(staged, followlinks=False):
        for name in dirs + files:
            output = Path(folder) / name
            if output.is_symlink():
                link = (original / output.relative_to(staged)).resolve(strict=True)
                rebound = staged / link.relative_to(original)
                if not rebound.exists() and not rebound.is_symlink():
                    raise ValueError(f"{relative}: dependency link target missing from copy: {output.relative_to(staged)}")
                output.unlink()
                output.symlink_to(os.path.relpath(rebound, output.parent))
    print(f"OFFLINE_DEPENDENCIES {relative} {len(visited)} installed lock entries")
PYDEPS
fi

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need python3
cd "$ROOT" || exit 2

# Run the same offline assessor the Helm exercise uses. Successful isolated
# checks must not turn an unproven request into a successful lifecycle.
# It uses only its own folder, so it runs beside the other legs; its result is read before finish.
python3 -IB - "$T/enterprise-verdict" "$ROOT/deploy/helm/enterprise-verdict.py" "$ROOT/scripts/local-ci.sh" >"$T/verdict.log" 2>&1 <<'PYVERDICT' &
import hashlib
import json
import pathlib
import subprocess
import sys

root, report, local_ci = map(pathlib.Path, sys.argv[1:])
root.mkdir(exist_ok=True)

def save(path, text):
    (root / path).write_text(text + "\n")

rev = "b" * 40
empty = hashlib.sha256(b"").hexdigest()
app_bytes = b"local App bundle"
app_pin = hashlib.sha256(app_bytes).hexdigest()
app_tools = dict(bun=dict(version="1.3.13", sha256="3"*64), node=dict(version="v22.1.0", sha256="4"*64))
tools_pin = hashlib.sha256(json.dumps(app_tools, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
app_bundles = [root / folder / "packages/github-app/dist/server.js" for folder in ("primary", "rebuild")]
for path in app_bundles:
    path.parent.mkdir(parents=True)
    path.write_bytes(app_bytes)
snapshot = "\n".join([rev, f"{empty}  -", *[f"{part}={'a' * 64}" for part in ("cli", "hub", "ui", "app")],
                      "app_bundle=" + app_pin, "toolchain=" + tools_pin, empty])
for name in ("before", "after", "rebuilt"):
    save(name, snapshot)
suites = subprocess.check_output(["bash", str(local_ci), "--list"], text=True).splitlines()
save("expected", "\n".join(suites))
receipt = f"commit={rev}\ntime=1970-01-01T00:00:00Z\ndirty=no\nexit=0\ntests={len(suites)}\nsuites={' '.join(suites)}"
(root / "release-evidence/suite").mkdir(parents=True, exist_ok=True)
save("release-evidence/suite/result.txt", receipt)
for name in ("rebuild", "release-gates", "cancellation", "writer-recovery"):
    save(name + ".status", "0")
save("rebuild.log", "built fixture")
save("cancellation.log", "PASS cancellation")
def recovery_item(n, repo):
    region = "west" if repo in ("long", "order", "west") else "east"
    held = repo == "order"
    def event(i, actor, epoch):
        return dict(actor="service:" + actor + "@demo", action=n*3+i, epoch=epoch, role="worker")
    leases = [event(1, region, 1)]
    if repo == "short":
        leases.append(event(2, "peer", 2))
    return dict(item=f"q-00000000-0000-4000-8000-{n:012d}", org="demo", repo="demo/" + repo, region=region,
                leases=leases, completion=None if held else {**leases[-1], "action":n*3+3},
                state="queued" if held else "done", held_cause="unknown_act" if held else None)

audit = dict(schema="loki.writer-audit/1", canary=recovery_item(32, "short"),
             jobs=[recovery_item(i, repo) for i, repo in enumerate(["long", "short", "order"] + ["east"]*15 + ["west"]*14)])

def write_recovery(document, **changes):
    payload = (json.dumps(document, sort_keys=True, separators=(",", ":")) + "\n").encode()
    (root / "writer-audit.json").write_bytes(payload)
    details = dict(scope="authenticated_hub_http", west_jobs=16, east_jobs=16, leases=33, completions=31,
                   owner_dispatches=0, unknown_operation_holds=1, restored_region_refused=True,
                   revoked_lease_refused=True, revoked_state_unchanged=True, audit_sha256=hashlib.sha256(payload).hexdigest())
    save("writer-recovery.log", json.dumps(dict(
    scope="loopback", jobs=32, lost_jobs=0, duplicate_completions=0, team_restored=True, recovery_seconds=2,
    offboarding_canary=dict(revoked_writes=0, reassignments=1, completions=1), completed=31, held=1,
    restored=True, backup_restore_seconds=3, promoted_writer="single", logical_regions=2,
    regional_work={**details, **changes})))

write_recovery(audit)
inventory = [f"enterprise-{i:02}/repo-{j:03}" for i in range(1, 25) for j in range(1, 14 if i <= 12 else 13)]
digest = hashlib.sha256("\n".join(inventory).encode()).hexdigest()
base, head = "c" * 40, "d" * 40
decision = dict(base=base, head=head, merge_authorized=False, basis="insufficient_evidence", outcome="unproven")
hold = dict(exit_code=2, decision=dict(decision, basis="image", outcome="blocked"),
            reasons=["image unavailable locally"], verification_sha256="1" * 64)
hand = dict(company="Enterprise", organisation="enterprise-01", project="repo-001",
            repository=inventory[0], change=inventory[0] + "#7", origin=f"https://github.enterprise.test/{inventory[0]}.git",
            base=base, head=head, evidence="offline_synthetic_fixture", exit_code=4, verdict="NOT PROVEN",
            decision=decision, hold=hold, reasons=["insufficient evidence"], onboarding_sha256="2" * 64,
            verification_sha256="3" * 64)
orgs = sorted({repo.split("/")[0] for repo in inventory})
mapping = [[org, [repo for repo in inventory if repo.startswith(org + "/")]] for org in orgs]
portfolio = dict(schema="loki.enterprise-portfolio/1", scope="offline_simulation", organisations=24, repositories=300,
                 inventory_sha256=digest, organisation_mapping_sha256=hashlib.sha256(json.dumps(mapping, separators=(",", ":")).encode()).hexdigest(),
                 operator_org_reads=24, company_viewer_status=200, company_nonmember_status=404,
                 readiness=dict(repos=300, ready=0, not_yet=0, not_read=300, teams=48, incomplete_teams=48))
tenant = dict(inventory_sha256=digest, users=100, organisations=24, repositories=300, teams=48, cross_org_users=12,
              roles=["admin", "operator", "member", "viewer"], portfolio=portfolio,
              readiness_scope=dict(schema="loki.enterprise-readiness/1", scope="offline_simulation", inventory_sha256=digest,
                                   own_org_reads=24, own_org_empty=24, foreign_org_refusals=24,
                                   ungranted_operator_company_status=404, granted_operator_company_status=200, observed_rows=0),
              checks=dict(identity=112, list=112, detail=112, permission=224, isolated=172, revoked=13),
              access_controls=dict(same_person_foreign_refused=12, role_review=[400,200,403,200,200,400]))
app = dict(inventory_sha256=digest, host="github.enterprise.test", installations=24, repositories=300,
           initial_setup_prs=132, after_refresh_setup_prs=133,
           runtime=dict(before=app_pin, check=app_pin, first=app_pin, restart=app_pin, after=app_pin, tools=app_tools))

decision_fixtures = {
    "CONTROL_DECISIONS": dict(rc=0, fail_count=0, interrupted=False, stale_refused=True, unpinned_refused=True, fresh_accepted=True),
    "GOAL_PATH": dict(rc=0, fail_count=0, interrupted=False, restart_committed=True, roster_reviewed=True, held_output_reconciled=True),
    "SHIP_PROGRAM": dict(rc=0, fail_count=0, interrupted=False, revoked_approval_held=True, closed_window_held=True, workspace_delivery=True),
}
single_fixture = dict(rc=0,fail_count=0,interrupted=False,schema="loki.fixture.single-rehearsal/1",scope="offline_fixture",
    item_id="q-2f784087-8636-413e-a320-faad942ca063",request_ref="req-b24e4666-6cbc-44cb-b351-43031e9f8d84",
    repo="acme/api",host="github.enterprise.test:8443",program=hashlib.sha256(b"Restore successful order dispatch.").hexdigest()[:16],base="1"*40,head="2"*40,
    stages=[dict(environment=e,move=f"ship-20261230T135000Z-{i:06x}",head="2"*40,archive_sha256="3"*64)
            for i,e in enumerate(("preview","staging"),1)],recovery="operator_correction",history_reopened=True,scope_withdrawn=True,
    **dict(zip(("assignment_sha256","expectation_sha256","terminal_result_sha256","protected_sha256","installation_sha256",
                  "boundary_sha256","missed_sha256","recovered_sha256"),(ch*64 for ch in "456789ab"))))
postgres_fixture = dict(rc=0,fail_count=0,interrupted=False,complete=True,children=8,
                        scoped_ingest_sqlite=True,scoped_ingest_postgres=True,missing_tenancy_scoped_refusal=True,
                        missing_tenancy_owner_start=True,sqlite_only_omissions=["migration-991","migration-order"])
register_cases = {
    "RUNNER_MATRIX": ["roster", "finished", "unsupported_go", "unsupported_maven", "unsupported_gradle", "unsupported_dotnet"] +
        [f"{tool}_{case}" for tool in ["bun", "jest", "pytest", "vitest"]
         for case in ["blocked", "empty", "correct_base", "correct", "wrong_base", "wrong", "missing_base", "missing"]],
    "MERGE_WITHDRAWAL": ["j20", "reviews", "permission", "head", "target", "lost_reply"],
    "QUEUE_ADVICE": ["retired_revision"],
    "PAIRED_GOAL_PATH": ["worker_reopened", "owner_settled", "planning_closed", "cli_replay_guards", "operator_review", "requester_scope", "primary_review", "signed_recovery"],
    "RECEIVER_CLI_PLAN": ["receiver_sealed"],
    "QUEUE_RECOVERY": ["lost_enqueue", "signed_entry", "two_restarts", "unconfirmed_final", "withdrawn_both", "late_success", "signed_removal"],
    "SCHEMA_WRITE_AUTHORITY": ["prewrite_holds", "prefix_held", "single_use_move", "uncertain_commit_held", "direct_reversal_readback", "automatic_reversal_readback"],
    "SCHEMA_RETIREMENT": ["sealed_drain_reversal", "delayed_held", "missing_held", "retirement_applied", "old_reader_restored"],
    "ROLLOUT_OWNERSHIP": ["t6", "t8", "replica_scale", "sidecar_no_patch"],
    "GITOPS_MOVE": ["operator_confirmation", "late_authority", "interrupted_acceptance", "unknown_push", "controller_observation"],
    "GITOPS_RETRY": ["lost_reply", "branch_change", "reauthorized", "same_destination"],
    "HOSTED_PAYMENTS": ["p50", "p51", "swapped_two_failed", "expired_refused", "unsettled_held", "partial_unknown", "duplicate_outstanding"],
    "FEEDBACK": ["redacted_example", "approved_followup", "duplicate_redacted", "rejected_no_run", "approved_incident"],
    "SUPPLEMENTAL_SAFE_NETLOG": ("hosts",),
    "SUPPLEMENTAL_SAFE_WATCH": ("stop",),
    "SUPPLEMENTAL_SAFE_GRANTS": ("lift", "pr"),
    "SUPPLEMENTAL_SAFE_IDENTITY": ("revoked", "trailer"),
    "SUPPLEMENTAL_SAFE_TRUST": ("labels",),
    "SUPPLEMENTAL_RUNTIME_KEEP": ("starter", "chat"),
    "SUPPLEMENTAL_RUNTIME_HUB": ("refused", "operator"),
    "SUPPLEMENTAL_RUNTIME_STORE": ("file", "sqlite", "holder"),
    "SUPPLEMENTAL_RUNTIME_BOX": ("container", "proxy"),
    "SUPPLEMENTAL_RUNTIME_KUBE": ("sweep", "view"),
    "SUPPLEMENTAL_RUNTIME_STOP": ("lift",),
    "SUPPLEMENTAL_RUNTIME_LEDGER": ("unknown", "closed", "merged"),
    "SUPPLEMENTAL_RUNTIME2_SESSION": ("folder",),
    "SUPPLEMENTAL_RUNTIME2_CHECKPOINT": ("torn", "held"),
    "SUPPLEMENTAL_RUNTIME2_ENDINGS": ("reset",),
    "SUPPLEMENTAL_RUNTIME2_WORKER": ("login",),
    "SUPPLEMENTAL_RUNTIME2_LEDGER": ("unhold",),
    "SUPPLEMENTAL_RUNTIME2_CHECKS": ("events",),
    "SUPPLEMENTAL_STOP_DRILL": ("bytes", "boxes", "cancelled"),
}
for label, fields in register_cases.items():
    decision_fixtures[label] = dict(rc=0, fail_count=0, interrupted=False, complete=True, **dict.fromkeys(fields, True))
decision_fixtures["RUNNER_MATRIX"]["scope"] = "synthetic_sandbox"

hub_root = root / "rebuild/packages/control-plane"
(hub_root / "dist").mkdir(parents=True)
(hub_root / "ui/dist").mkdir(parents=True)
hub_hashes = {}
for binary in ("server.js", "pg-worker.js"):
    data = ("fixture " + binary).encode()
    (hub_root / "dist" / binary).write_bytes(data)
    hub_hashes[binary] = hashlib.sha256(data).hexdigest()
ui_bytes = b"fixture page"
(hub_root / "ui/dist/index.html").write_bytes(ui_bytes)
hub_hashes["ui"] = hashlib.sha256(b"packages/control-plane/ui/dist/index.html\0" + hashlib.sha256(ui_bytes).digest()).hexdigest()
hub_label = "ENTERPRISE_OFFLINE hub-candidate "
hub_marker = hub_label + json.dumps(dict(before=hub_hashes, after=hub_hashes))

runtime_omissions = ["SKIP  runtime: " + case + ": host-only capability outside this simulation" for case in
                     ("runtime-store-postgres", "runtime-box-isolation", "runtime-kube-isolation", "runtime-charts")]

def gate_log(handoff=hand, roster=suites):
    return "\n".join([
        *[f"PASS  {name}  4s" for name in roster],
        *runtime_omissions,
        f"local-ci: all {len(suites)} tests passed",
        "ENTERPRISE_OFFLINE hub-bundle", "ENTERPRISE_OFFLINE hub-runtime", hub_marker,
        *["ENTERPRISE_" + label + " " + json.dumps(row) for label, row in decision_fixtures.items()],
        "ENTERPRISE_SINGLE_REHEARSAL " + json.dumps(single_fixture),
        "ENTERPRISE_HUB_POSTGRES " + json.dumps(postgres_fixture),
        "ENTERPRISE_TENANCY " + json.dumps(tenant),
        "ENTERPRISE_GITHUB_APP " + json.dumps(app),
        "ENTERPRISE_FIRST_VERIFICATION " + json.dumps(handoff),
    ])

baseline = dict(source=True, roster=True, statuses=True, negative_control=True, inventory=True, bundle_and_runtime=True, app_runtime=True,
                control_decisions=True, goal_path=True, ship_program=True, single_rehearsal=True, paired_rehearsal=False, dependency_rehearsal=False, hub_postgres=True,
                group=False, cancellation=False, delivery=False, writer=True, mandatory_coverage=True, candidate_bound=False)
baseline.update({label.lower(): True for label in register_cases})

def run(case, blocked=None, clear=None, args=("--stand-alone",), mode="standalone", **checks):
    result = subprocess.run([sys.executable, "-IB", str(report), str(root), "32", "15", *args], capture_output=True, text=True)
    assert result.stdout, (case, result.returncode, result.stderr)
    row = json.loads(result.stdout)
    assert result.returncode != 0 and row["passed"] is False and row["lifecycle"]["verdict"] == "HOLD", (case, row)
    assert row["fixtures_passed"] is False, (case, row)
    lifecycle = row["lifecycle"]
    assert lifecycle["mode"] == mode and lifecycle["post_release_evidence"] is False, (case, lifecycle)
    reasons = row["lifecycle"]["blockers"]
    if checks.get("app_runtime", True):
        assert row["app_runtime"] == dict(scope="local_loopback_bundle", image_qualified=False,
            server_sha256=app_pin, toolchain_sha256=tools_pin, tools=app_tools), case
    if blocked:
        assert blocked in reasons, (case, reasons)
    if clear:
        assert clear not in reasons, (case, reasons)
    for key, expected in {**baseline, **checks}.items():
        assert row["checks"][key] is expected, (case, key, row["checks"])

log = gate_log()
save("handoff.json", json.dumps(hand))
save("release-gates.log", log)
run("matching untrusted manifests lack candidate provenance", blocked="candidate_bound")
for name in ("paired", "dependency"):
    for count in (1,2):
        line = f'ENTERPRISE_{name.upper()}_REHEARSAL ' + json.dumps(dict(rc=0,fail_count=0,interrupted=False,
            schema=f"loki.fixture.{name}-rehearsal/1",scope="offline_fixture",evidence_sha256="a"*64))
        save("release-gates.log", log + ("\n" + line)*count)
        run(f"a {name} marker needs its signed evidence exactly once",blocked=f"{name}_rehearsal")
save("release-gates.log", log)
for label, nominal, changes in (
        ("SINGLE_REHEARSAL",single_fixture,({"scope":"customer_qualified"},{"stages":single_fixture["stages"][:1]},
                                          {"recovered_sha256":single_fixture["missed_sha256"]})),
        ("HUB_POSTGRES",postgres_fixture,({"children":7},{"sqlite_only_omissions":["network"]},
                                         {"sqlite_only_omissions":["migration-991","missing-tenancy-owner-ingest","migration-order"]},
                                         {"sqlite_only_omissions":["migration-991","dropped-tenancy-tables","migration-order"]},
                                         {"sqlite_only_omissions":["ingest"]},{"fail_count":1},{"interrupted":True},
                                         {"missing_tenancy_scoped_refusal":False},{"missing_tenancy_owner_start":False},
                                         {"scoped_ingest_sqlite":False},{"scoped_ingest_postgres":1},
                                         {"sqlite_only_omissions":["migration-991","migration-991"]},{"rc":False}))):
    prefix = "ENTERPRISE_" + label + " "
    witness = prefix + json.dumps(nominal)
    for altered in ("", witness + "\n" + witness, *(prefix + json.dumps(dict(nominal,**c)) for c in changes)):
        save("release-gates.log", log.replace(witness, altered))
        run("incomplete or overstated offline " + label, blocked=label.lower(), **{label.lower():False})
    if label == "HUB_POSTGRES":
        for missing in ("scoped_ingest_sqlite","scoped_ingest_postgres","missing_tenancy_scoped_refusal","missing_tenancy_owner_start"):
            omitted = {k:v for k,v in nominal.items() if k != missing}
            save("release-gates.log", log.replace(witness, prefix + json.dumps(omitted)))
            run("missing " + missing, blocked="hub_postgres", hub_postgres=False)
save("release-gates.log", log)
for path in app_bundles:
    path.write_bytes(b"different App executable")
    run("claimed App bundle differs from disk", blocked="app_runtime", app_runtime=False)
    path.write_bytes(app_bytes)
for field in ("before", "check", "first", "restart", "after"):
    changed = {**app["runtime"], field: "e"*64}
    save("release-gates.log", log.replace(json.dumps(app), json.dumps(dict(app, runtime=changed))))
    run("App bundle changed at " + field, blocked="app_runtime", app_runtime=False)
for changed in ({k:v for k,v in app["runtime"].items() if k != "restart"},
                dict(app["runtime"], tools=dict(app_tools, bun=dict(app_tools["bun"], version="1.4.2"))),
                dict(app["runtime"], tools=dict(app_tools, node=dict(app_tools["node"], sha256="e"*64))),
                dict(app["runtime"], image_qualified=True)):
    save("release-gates.log", log.replace(json.dumps(app), json.dumps(dict(app, runtime=changed))))
    run("incomplete or overclaimed local App evidence", blocked="app_runtime", app_runtime=False)
save("release-gates.log", log)
for pin in (app_pin, tools_pin):
    save("after", snapshot.replace(pin, "d"*64))
    run("unmatched post-run App or toolchain", blocked="app_runtime", source=False, app_runtime=False)
save("after", snapshot)
run("post-release cannot omit the archive and independent receipt", args=("--post-release",), mode="post_release",
    blocked="release_archive", release_archive=False)
run("unsupported mode cannot default to standalone", args=("--unknown-mode",), mode="invalid",
    blocked="release_archive", release_archive=False)
run("missing mode cannot default to standalone", args=(), mode="invalid",
    blocked="release_archive", release_archive=False)
fake_archive = root / "untrusted.tgz"
fake_archive.write_bytes(b"untrusted archive")
fake_sha = hashlib.sha256(fake_archive.read_bytes()).hexdigest()
fake_receipt = root / "npm-live.json"
fake_receipt.write_text(json.dumps(dict(version="9.9.9", revision=rev, sha256=fake_sha, tags=["latest", "next"],
    files=1, mode_changes=[], stale_cached_aliases={})))
fake_receipt_sha = hashlib.sha256(fake_receipt.read_bytes()).hexdigest()
run("self-consistent untrusted artifact and receipt hashes cannot bind the candidate",
    args=("--post-release", str(fake_archive), rev, fake_sha, "--distribution-receipt", str(fake_receipt),
          "--distribution-receipt-sha256", fake_receipt_sha),
    mode="post_release", blocked="release_archive", release_archive=False)
run("missing linked artifacts attributed to intake", blocked="authorized_intake")
for change in [dict(organisation_mapping_sha256="0"*64), dict(company_nonmember_status=200),
               dict(operator_org_reads=23), dict(readiness=dict(portfolio["readiness"], ready=300, not_read=0))]:
    save("release-gates.log", log.replace(json.dumps(tenant), json.dumps(dict(tenant, portfolio=dict(portfolio, **change)))))
    run("portfolio mapping, scope or readiness inconsistent", blocked="inventory", inventory=False)
for change in [dict(inventory_sha256="0"*64), dict(own_org_reads=23), dict(foreign_org_refusals=0),
               dict(ungranted_operator_company_status=200), dict(granted_operator_company_status=404), dict(observed_rows=300)]:
    altered = dict(tenant, readiness_scope=dict(tenant["readiness_scope"], **change))
    save("release-gates.log", log.replace(json.dumps(tenant), json.dumps(altered)))
    run("permission-scoped readiness readback inconsistent", blocked="inventory", inventory=False)
for controls in (None, dict(tenant["access_controls"], same_person_foreign_refused=11), dict(tenant["access_controls"], role_review=[200]*6)):
    save("release-gates.log", log.replace(json.dumps(tenant), json.dumps(dict(tenant, access_controls=controls))))
    run("foreign or role access was not refused", blocked="inventory", inventory=False)
for label, decision_status in decision_fixtures.items():
    name = label.lower()
    marker = "ENTERPRISE_" + label + " " + json.dumps(decision_status)
    for malformed in ["", marker + "\n" + marker, *[
        "ENTERPRISE_" + label + " " + json.dumps({**decision_status, field: (not value if type(value) is bool else 1)})
        for field, value in decision_status.items()]]:
        save("release-gates.log", log.replace(marker, malformed))
        run("missing, duplicate or failed " + name, blocked=name, **{name: False})
    if label == "RUNNER_MATRIX":
        for scope in (None, "installed_toolchains"):
            partial = dict(decision_status)
            if scope is None: del partial["scope"]
            else: partial["scope"] = scope
            save("release-gates.log", log.replace(marker, "ENTERPRISE_" + label + " " + json.dumps(partial)))
            run("the synthetic matrix cannot claim real toolchains", blocked=name, **{name: False})
    if label in register_cases:
        partial = dict(decision_status)
        del partial[register_cases[label][-1]]
        save("release-gates.log", log.replace(marker, "ENTERPRISE_" + label + " " + json.dumps(partial)))
        run("exit zero and complete without every witness " + name, blocked=name, **{name: False})
save("release-gates.log", log)
legs = ("release-gates", "installation", "merge", "worker-readback", "cancellation", "outcome", "learning", "writer-recovery")
for i, name in enumerate(legs):
    save(name + ".started", f"{100 + 3*i} {100 + 3*i}")
    save(name + ".finished", f"{102 + 3*i} {102 + 3*i}")
run("ordered timing does not supply stage receipts", blocked="installation_not_completed", clear="missing_or_unordered_timing")
run("missing rebuild timing", blocked="missing_or_unordered_rebuild", suite_attempt=True)
save("rebuild.started", "90 90")
save("rebuild.finished", "101 99")
run("rebuild overlaps suite in UTC", blocked="missing_or_unordered_rebuild", suite_attempt=True)
save("rebuild.finished", "99 101")
run("rebuild overlaps suite in monotonic time", blocked="missing_or_unordered_rebuild", suite_attempt=True)
save("rebuild.finished", "99 99")
run("rebuild ends before suite", clear="missing_or_unordered_rebuild", suite_attempt=True)
save("rebuild.log", "    | FAIL: build")
run("rebuild failure despite zero exit", blocked="rebuild_log_unconfirmed")
save("rebuild.log", "built fixture")
save("release-gates.log", log + "\n    | SKIP: mandatory fixture")
run("indented skip is still an omission", blocked="mandatory_coverage", mandatory_coverage=False)
save("release-gates.log", log)
save("release-evidence/suite/result.txt", receipt.replace("00:00:00Z", "00:00:01Z"))
run("same-revision receipt outside current suite attempt", blocked="suite_attempt", suite_attempt=False)
save("release-evidence/suite/result.txt", receipt + "\nevidence without a field name")
run("malformed suite receipt with otherwise matching evidence", blocked="suite_attempt", suite_attempt=False, roster=False)
save("release-evidence/suite/result.txt", receipt)
save("merge.started", "106 104")
run("overlapping monotonic stamps", blocked="missing_or_unordered_timing")
save("merge.started", "106 106")
(root / "learning.finished").unlink()
run("omitted learning completion stamp", blocked="missing_or_unordered_timing")
save("learning.finished", "117 117")
(root / "release-evidence/suite/result.txt").unlink()
run("release log cannot replace omitted suite receipt", blocked="roster", roster=False)
save("release-evidence/suite/result.txt", receipt.replace("commit=" + rev, "commit=" + "d" * 40))
run("suite receipt names another revision", blocked="roster", roster=False)
save("release-evidence/suite/result.txt", receipt)

for leg in ("hub-bundle", "hub-runtime"):
    marker = "ENTERPRISE_OFFLINE " + leg
    save("release-gates.log", log.replace(marker, ""))
    run("missing mandatory " + leg, bundle_and_runtime=False)
    save("release-gates.log", log + "\n" + marker)
    run("duplicate mandatory " + leg, bundle_and_runtime=False)
for key in hub_hashes:
    changed = {**hub_hashes, key: "9" * 64}
    for before, after in ((changed, changed), (hub_hashes, changed), (changed, hub_hashes)):
        save("release-gates.log", log.replace(hub_marker, hub_label + json.dumps(dict(before=before, after=after))))
        run("wrong runtime bytes " + key, blocked="bundle_and_runtime", bundle_and_runtime=False)
for malformed in ("", hub_marker + "\n" + hub_marker, hub_label + '{}', hub_label + '{"before":{},"before":{}}'):
    save("release-gates.log", log.replace(hub_marker, malformed))
    run("missing or ambiguous runtime receipt", blocked="bundle_and_runtime", bundle_and_runtime=False)
save("release-gates.log", log)
(hub_root / "ui/dist/index.html").write_bytes(b"changed after runtime")
run("retained Hub UI changed", blocked="bundle_and_runtime", bundle_and_runtime=False)
(hub_root / "ui/dist/index.html").write_bytes(ui_bytes)
save("release-gates.status", "143")
run("interrupted suite", statuses=False)
save("release-gates.status", "0")
(root / "writer-recovery.status").unlink()
run("omitted status", statuses=False)
save("writer-recovery.status", "0")
for key in ("restored_region_refused", "revoked_lease_refused", "revoked_state_unchanged"):
    write_recovery(audit, **{key: False})
    run("unobserved worker safeguard " + key, writer=False)
for case in ("owner dispatch", "wrong region", "reused action", "duplicate item", "revoked completion", "held operation moved"):
    changed = json.loads(json.dumps(audit))
    rows = changed["jobs"]
    if case == "owner dispatch":
        rows[0]["leases"][0]["actor"] = rows[0]["completion"]["actor"] = "owner"
    elif case == "wrong region":
        rows[3]["region"] = "west"
    elif case == "reused action":
        rows[1]["leases"][0]["action"] = rows[0]["completion"]["action"]
    elif case == "duplicate item":
        changed["canary"]["item"] = rows[1]["item"]
    elif case == "revoked completion":
        changed["canary"]["completion"]["actor"] = changed["canary"]["leases"][1]["actor"] = "service:east@demo"
    else:
        rows[2]["state"] = "done"
    write_recovery(changed)
    run("consistent audit digest with " + case, blocked="writer", writer=False)
write_recovery(audit)
(root / "writer-audit.json").unlink()
run("restored counters with no worker audit", writer=False)
write_recovery(audit)
save("after", snapshot.replace(rev, "e" * 40, 1))
run("changed source", source=False)
save("after", snapshot)
save("rebuilt", snapshot.replace("cli=" + "a" * 64, "cli=" + "e" * 64, 1))
run("stale rebuild", source=False)
save("rebuilt", snapshot)
save("release-gates.log", gate_log(roster=suites[:-1]))
run("omitted suite", roster=False)
save("release-gates.log", gate_log(roster=suites + suites[:1]))
run("duplicate suite", roster=False)
save("release-gates.log", log + '\nENTERPRISE_SUPPLEMENTAL_SAFE_TRACE {"rc":0}')
run("already covered trace cannot count again as a supplement", blocked="supplemental_roster", supplemental_roster=False)
save("release-gates.log", log + "\nSKIP  verify-pr: image unavailable")
run("skipped check", mandatory_coverage=False)
save("release-gates.log", log.replace(runtime_omissions[0], ""))
run("host-only store omission hidden", blocked="mandatory_coverage", mandatory_coverage=False)
save("release-gates.log", log + "\nSKIP  runtime: runtime-store: local SQLite missing")
run("mandatory local store omitted", blocked="mandatory_coverage", mandatory_coverage=False)
optional = "SKIP  docker-and-zip-sources: linux-tmpfs-store: no /dev/shm"
save("release-gates.log", log + "\n" + optional)
run("optional host check remains disclosed")
save("release-gates.log", log + "\n" + "\n".join(
    "SKIP  stacks: " + tool + "-real-tool: registry unavailable" for tool in ("maven", "gradle", "dotnet")))
run("network-only stack profiles remain unqualified")
save("release-gates.log", log + "\nSKIP  stacks: persisted-profile: unavailable")
run("offline stack profile missing", blocked="mandatory_coverage", mandatory_coverage=False)
save("release-gates.log", log + "\n" + optional + "\n" + optional)
run("duplicate optional skip", mandatory_coverage=False)
save("release-gates.log", log + "\n" + optional.replace("docker-and-zip-sources", "verify-pr"))
run("misattributed optional skip", blocked="mandatory_coverage", mandatory_coverage=False)
save("release-gates.log", log + "\nSKIP  docker-and-zip-sources: unknown-capability: unverified")
run("unknown optional ID for a known suite", blocked="mandatory_coverage", mandatory_coverage=False)
save("release-gates.log", log.replace(digest, "f" * 64, 1))
run("mismatched inventory", inventory=False)
save("release-gates.log", log + "\nENTERPRISE_FIRST_VERIFICATION " + json.dumps(hand))
run("duplicate negative control", negative_control=False)
save("release-gates.log", log)
verified = dict(hand, verdict="VERIFIED", exit_code=0,
                decision=dict(decision, merge_authorized=True, basis="head_proof", outcome="verified"))
save("handoff.json", json.dumps(verified))
run("mismatched negative control", negative_control=False)
save("release-gates.log", gate_log(handoff=verified))
run("coherent VERIFIED substitution", negative_control=False)
# Exercise the actual validators directly. These fabricated receipts only
# reach structural checks here. They never serve as release or signature evidence.
import importlib.util
spec = importlib.util.spec_from_file_location("enterprise_assessor_fixture", report)
assessor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assessor)
assessor.root = root
assessor.handoff = hand

def retain_suite():
    original = (receipt + "\n").encode()
    fields = dict(line.split("=",1) for line in receipt.splitlines())
    row = dict(revision=rev, suite_receipt=fields, completed_suites=len(suites), suite_receipt_sha256=assessor.sha(original),
               checks=dict(roster=True, suite_attempt=True))
    assert assessor.retained_suite(row, original, rev) == dict(sha256=assessor.sha(original),fields=fields)
    assert assessor.retained_suite(row, original, "a"*40) is None
    assert assessor.retained_suite(row, original+b"\n", rev) is None
    assert assessor.retained_suite(dict(row,checks=dict(roster=True,suite_attempt=False)),original,rev) is None
    # The matching claim and matching bytes still need the runner's exact roster.
    changed = dict(fields,suites=" ".join(reversed(suites)))
    raw = "".join(f"{k}={v}\n" for k,v in changed.items()).encode()
    assert assessor.retained_suite(dict(row,suite_receipt=changed,suite_receipt_sha256=assessor.sha(raw)),raw,rev) is None
retain_suite()

def retain_results():
    names = ("rebuild", *legs)
    assert assessor.sequence == legs
    logs = {name: log.encode() if name == "release-gates" else ("PASS " + name).encode() for name in names}
    def read(name, data=None, code=b"0", start=None, end=None):
        tick = 100 + 3 * names.index(name)
        return assessor.leg_result(logs[name] if data is None else data, code,
            f"{tick} {tick}".encode() if start is None else start,
            f"{tick+2} {tick+2}".encode() if end is None else end)
    opened = {name:read(name) for name in names}
    skips, optional, mandatory, covered = assessor.gate_omissions(log)
    assert covered and len(optional) == len(runtime_omissions)
    def claim(results):
        return dict(results={k:results[k] for k in legs}, rebuild_result=results["rebuild"],
                    rebuild_timing=results["rebuild"]["timing"], checks=dict(mandatory_coverage=True),
                    lifecycle=dict(optional_host_checks_outstanding=sorted(optional)),
                    skipped_checks=skips, optional_skips=optional, mandatory_skips=mandatory)
    def retained(row, results):
        return assessor.retained_results(row, results, logs["release-gates"])
    original = claim(opened)
    assert retained(original, opened)
    assert not retained(dict(original, optional_skips={key:{} for key in optional}), opened)
    assert not retained(dict(original, lifecycle=dict(optional_host_checks_outstanding=[])), opened)
    for name in names:
        assert not retained(original, {k:v for k,v in opened.items() if k != name})
        for alteration in (dict(data=b"PASS changed"), dict(code=b"00"), dict(start=b"1 1"), dict(end=b"999 999")):
            assert not retained(original, {**opened, name:read(name, **alteration)})
        for failure in (dict(data=b""), dict(code=b""), dict(code=b"143"), dict(code=b"1"), dict(end=b""),
                        dict(data=logs[name]+b"\n    | FAIL: failed"), dict(data=logs[name]+b"\n    | SKIP: missed")):
            changed = {**opened, name:read(name, **failure)}
            assert not retained(original, changed)
            assert not retained(claim(changed), changed)
retain_results()

def retain_publication():
    package, receipt_pin = "e"*64, "f"*64
    executables = {k:assessor.sha(k.encode()) for k in ("cli","hub","ui","app","app_bundle","toolchain")}
    def snapshots_at(revision, built):
        return {s:dict(revision=revision,executables=dict(built)) for s in ("before","after","rebuilt")}
    sources = snapshots_at(rev, executables)
    archive = dict(requested=True,matched=True,publication_confirmed=False,scope="local_release_archive",
                   revision=rev,package_sha256=package,distribution_receipt_sha256=receipt_pin)
    checks = dict(candidate_bound=True,release_archive=True)
    row = dict(revision=rev,checks=checks,lifecycle=dict(archive=archive,post_release_evidence=True))
    def retain(record=row, ids=sources):
        return assessor.retained_distribution(record,ids,rev,package,receipt_pin)
    assert retain()
    for field in ("candidate_bound","release_archive"):
        assert not retain(dict(row, checks=dict(checks, **{field:1})))
    assert not retain(dict(row, lifecycle=dict(row["lifecycle"],post_release_evidence=False)))
    for edit in (dict(package_sha256=receipt_pin),dict(distribution_receipt_sha256=package),
                 dict(publication_confirmed=True),dict(requested=False),dict(matched=1),dict(scope="standalone")):
        assert not retain(dict(row,lifecycle=dict(row["lifecycle"],archive=dict(archive,**edit))))
    # Identical untrusted claims throughout the supplied assessment still
    # cannot change the launcher's independent revision or artifact pins.
    other = "c"*40
    changed = dict(row,revision=other,lifecycle=dict(row["lifecycle"],archive=dict(archive,revision=other)))
    assert not retain(changed,snapshots_at(other,executables))
    assert not retain(ids=snapshots_at(rev,{k:v for k,v in executables.items() if k!="ui"}))
    assert not retain(ids=snapshots_at(rev,dict(executables,app_bundle="0"*64)))
    for stage in sources:
        assert not retain(ids={**sources,stage:dict(revision=rev,executables=dict(executables,ui="a"*64))})
retain_publication()

def reject(reason, check, *args):
    try:
        check(*args)
    except assessor.LinkError as error:
        assert str(error) == reason, (reason, str(error))
    else:
        raise AssertionError("accepted invalid " + reason)

# Matching worker and readback fields must also agree with the signed receipt
# and last rerun. Synthetic records here exercise only the structural rule.
asks = [dict(line=f"[L{i}] {text}", status="met") for i, text in enumerate((
    "Use the expected payment amount even if the quote differs.",
    "Do not ship a cancelled order.", "Allow shipment of a ready order."), 1)]
proof_rows = [dict(row, checks=1) for row in asks]
engine_claim = dict(source="a"*16, lines=proof_rows, rerun_sequence=4,
                    base=[False]*3, head=[True]*3, integrated_head=[True]*3)
engine_receipt = dict(run_id="only-this-run", issue_acceptance=asks, issue_acceptance_source="issue",
                      issue_acceptance_judge="count of Loki-run checks", proof_rerun=dict(exit=0, failed=0, proved=3))
rerun = dict(run="only-this-run", seq=4, stage="implement", type="proof.rerun",
             data=dict(source="issue", exit=0, failed=0, proved=3, statuses=proof_rows))
events = assessor.encoded(rerun)
assert assessor.program_assertions(engine_receipt, engine_claim, engine_claim, events) == proof_rows
for edit in [dict(base=[True]*3), dict(head=[1]*3), dict(integrated_head=[True, False, True]),
             dict(lines=proof_rows[:2]), dict(rerun_sequence=5), dict(lines=list(reversed(proof_rows)))]:
    wrong = dict(engine_claim, **edit)
    for reported in (wrong, engine_claim):
        reject("missing or contradictory scoped order assertions", assessor.program_assertions,
               engine_receipt, wrong, reported, events)
for event in (dict(rerun, run="other"), dict(rerun, data=dict(rerun["data"], failed=1)),
              dict(rerun, data=dict(rerun["data"], statuses=[dict(row, checks=True) for row in proof_rows]))):
    reject("missing or contradictory scoped order assertions", assessor.program_assertions,
           engine_receipt, engine_claim, engine_claim, events + b"\n" + assessor.encoded(event))

def captured(path, row):
    save(path, json.dumps(row))
    return assessor.sha((root / path).read_bytes())

def mark(path, label, row):
    save(path, label + " " + json.dumps(row))

link = dict(host="github.enterprise.test", org="enterprise-01", project="checkout", repo="enterprise-01/repo-001",
            change="enterprise-01/repo-001#8", installation_id=12, repository_id=34, queue_item_id="item-8",
            invocation_id="request-8", trace_id="1"*32, request_sha256="2"*64, expectation_sha256="3"*64,
            inventory_sha256="4"*64, metric_sha256="5"*64, expectation={"goal_sha256":"6"*64})
work = root / "merge-work"
work.mkdir()
(work / "journal").mkdir()
(work / "journal/queue.pub").write_bytes(b"structural key")
(work / "journal/ship.jsonl").write_bytes(b"structural journal\n")
original, previous, replacement, rejected, accepted, base = (c*40 for c in "123456")
receiver_source = root / "tenancy-install/linked-installation/receiver-checkout"
receiver_copy = work / "receiver-checkout"
receiver_source.mkdir(parents=True)
receiver_repo, archive_path = "enterprise-01/repo-002", work / "receiver-contract.tar"
receiver_contract = assessor.encoded(dict(schema="loki.enterprise-receiver-contract/1", repository=receiver_repo,
    expected_amount=100, quoted_amount=97, cancelled_may_ship=False, ready_may_ship=True)) + b"\n"
def receiver_git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), "-c", "core.hooksPath=/dev/null",
        "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", *args],
        env=dict(PATH=assessor.os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
                 GIT_CONFIG_GLOBAL="/dev/null", GIT_ALLOW_PROTOCOL="file"), timeout=10)
receiver_git(receiver_source, "init", "-q", "-b", "main")
(receiver_source / "receiver-contract.json").write_bytes(receiver_contract)
receiver_git(receiver_source, "add", "--", "receiver-contract.json")
receiver_git(receiver_source, "commit", "-qm", "Fixture receiver contract")
receiver_origin = "https://" + link["host"] + "/" + receiver_repo + ".git"
receiver_git(receiver_source, "remote", "add", "origin", receiver_origin)
receiver_git(work, "clone", "-q", "--no-hardlinks", "--branch", "main", "--", str(receiver_source), str(receiver_copy))
receiver_git(receiver_copy, "remote", "set-url", "origin", receiver_origin)
receiver_head = receiver_git(receiver_source, "rev-parse", "HEAD").decode().strip()
receiver_tree = receiver_git(receiver_source, "rev-parse", "HEAD^{tree}").decode().strip()
receiver_hash = assessor.sha(assessor.encoded(["loki.goal.receiver/1", link["host"], receiver_repo, "refs/heads/main", receiver_head]))
receiver = dict(host=link["host"], org=link["org"], project=link["project"], repo=receiver_repo,
    installation_id=link["installation_id"], repository_id=35, base_ref="refs/heads/main",
    head=receiver_head, tree=receiver_tree, receiver_sha256=receiver_hash)
link.update(receiver=receiver, receiver_scope_id=48, receiver_sha256=receiver_hash)
admission_sha = captured("installation-link.json", link)
fake_signature = dict(alg="EdDSA", kid="fixture-kid", sig="structural-placeholder")
lease = dict({k:link[k] for k in ("org","repo","trace_id","invocation_id","change","request_sha256")},
             item_id=link["queue_item_id"], lease_epoch=1, signature=fake_signature,
             worker="offline-merge-worker", admission_sha256=admission_sha, receiver_sha256=receiver_hash)
claim = dict(lease, schema="loki.enterprise-worker-claim/1", scope="offline_local_worker")
claim_sha = captured("worker.json.claim.json", claim)
start = dict(assignment_sha256="5"*64,watch_id="rq-20260101000002-abcdef12",
             resume_watch_id="rq-20260101000006-abcdef13",hub_plan_sha256="6"*64)
output_run = dict(local_start=start,worker_claim_sha256=claim_sha,plan_revision="7"*64,integrated_head=accepted,
                  composite_sha256="9"*64,receiver_sha256=receiver_hash)
output = dict(assignment_sha256=start["assignment_sha256"],watch_id=start["resume_watch_id"],
              claim_sha256=claim_sha,plan_revision=output_run["plan_revision"],hub_plan_sha256=start["hub_plan_sha256"],
              integrated_head=output_run["integrated_head"],composite_sha256=output_run["composite_sha256"],
              receiver_sha256=receiver_hash)
archive_path.write_bytes(receiver_git(receiver_copy, "archive", "--format=tar", receiver_head))
receiver_artifact = dict(receiver, archive=str(archive_path), archive_sha256=assessor.sha(archive_path.read_bytes()),
    contract_entry="receiver-contract.json", contract_sha256=assessor.sha(receiver_contract))
ordered_heads = [dict(repo=link["repo"], head=accepted), dict(repo=receiver_repo, head=receiver_head)]
structural_program_sha = assessor.sha(assessor.encoded(output_run))
pair = dict(receiver=receiver_artifact, ordered_heads=ordered_heads, paired_sha256=assessor.sha(assessor.encoded(
    ["loki.enterprise-pair/1", link["request_sha256"], link["expectation_sha256"], structural_program_sha,
     ordered_heads, receiver_hash, receiver_artifact["archive_sha256"]])))
import sqlite3
receiver_store = receiver_source.parent / "control.db"
with sqlite3.connect(receiver_store) as db:
    db.executescript("create table actions(id,actor,org_id,target,kind,result,detail);create table project_repos(org_id,project_id,repo);")
    db.execute("insert into actions values (?,?,?,?,?,?,?)",
        (48, "owner", link["org"], link["queue_item_id"], "goal.receiver_scope", "bound", assessor.encoded(receiver).decode()))
    db.executemany("insert into project_repos values (?,?,?)", [(link["org"], link["project"], repo) for repo in (link["repo"], receiver_repo)])
def check_omission_matrix():
    # Comparison vector is smaller than the signed workspace. Mutate both
    # copies together so agreement alone never proves the expected experiment.
    import copy
    assertion = "Cancellation wins once, keeps the original actor and prevents shipping while other orders still ship once"
    repos = ["example/orders","example/store","example/fulfillment"]
    bases = dict(zip(repos,[c*40 for c in "123"]))
    tips = dict(zip(repos,[c*40 for c in "456"]))
    expanded = "7"*40
    participants = [dict(id=repo,key=alias,base=bases[repo],head=tips[repo])
                    for repo,alias in zip(repos,[".","store","fulfillment"])]
    participants[0]["expanded"] = expanded
    proof = dict(assertion=assertion,essential=repos,script_sha256="b"*64)
    observations = []
    def add(phase,commits,omitted=None):
        bad = phase in {"base","without"}
        lines = [("FAIL " if bad else "PASS ")+assertion+"\n",""]
        observation = dict(phase=phase,commits=commits,exit=1 if bad else 0,
            result="assertion" if bad else "pass",output_sha256=assessor.sha(assessor.encoded(lines)))
        if omitted: observation["without"] = omitted
        observations.append(observation)
    add("base",bases)
    add("expanded",{**tips,repos[0]:expanded})
    add("final",tips)
    for repo in repos:
        add("without",{**tips,repo:bases[repo]},repo)
    matrix = dict(members=participants,proof=proof,observations=observations)
    receipt = dict(commits=tips,proof_sha256=proof["script_sha256"],composite_sha256="c"*64,
        omission=dict(schema="loki.enterprise-omission/1",program_outcome="VERIFIED",integrity="VERIFIED",
                      composite_file_sha256="d"*64,signer_sha256="e"*64,**matrix))
    body = dict(schema="loki.v10.program-composite/1",verdict="VERIFIED",composite_sha256=receipt["composite_sha256"],
        run_id="prog-"+assessor.sha((assertion+tips[repos[2]]).encode())[:16],goal_sha256=assessor.sha(assertion.encode()),
        workspace=dict(matrix,goal_verdict="VERIFIED"))
    assert assessor.omission_matrix(receipt,body)
    assert not assessor.omission_proof(receipt)
    for change in (lambda w:w["observations"].pop(),
                   lambda w:w["observations"].__setitem__(4,w["observations"][3]),
                   lambda w:w["observations"][5].update(without=repos[1]),
                   lambda w:w["observations"][4]["commits"].update({repos[1]:tips[repos[1]]}),
                   lambda w:w["observations"][3].update(exit=0,result="pass",output_sha256=observations[2]["output_sha256"]),
                   lambda w:w["observations"][1].update(exit=False),
                   lambda w:w["members"][0].update(expanded=tips[repos[0]]),
                   lambda w:w["proof"]["essential"].reverse()):
        compact, signed = copy.deepcopy((receipt,body))
        change(signed["workspace"])
        assert not assessor.omission_matrix(compact,signed)
check_omission_matrix()

def check_payment_boundary():
    # Standalone P51 shape controls, never linked issue or customer evidence.
    def digest_value(value):
        return assessor.sha(assessor.encoded(value))
    def at(i):
        return "2026-01-01T12:00:%02d.000Z" % i
    def service(name):
        setup = assessor.sha(name.encode())
        boundary = digest_value(["loki.journey-report/1","a"*64,name,"staging",setup,name+"-deploy",
            "1"*40,at(0),[["total","c"*64]]])
        return dict(repository_sha256="a"*64,target=name,environment="staging",revision="1"*40,
            deployment=name+"-deploy",setup=setup,not_before=at(0),confirmation="c"*64,
            service_boundary_sha256=boundary,signed_record_sha256=digest_value([name]))
    left, right = map(service, ["orders","charges"])
    key = "a"*64
    wrong, wanted = (digest_value([assessor.sha(b"first"),"USD",amount]) for amount in (604,302))
    orders, outcomes = assessor.sha((key+"\n").encode()), assessor.sha((key+" "+wanted+"\n").encode())
    intake = digest_value(["loki-payments-v3",left["service_boundary_sha256"],right["service_boundary_sha256"],orders,outcomes])
    order = digest_value(["payment-order",intake,key])
    repair = digest_value(["adjust",intake,key,wrong,wanted])
    def payment(i,corrected=False):
        return dict(order=order,deployment=left["deployment"],intake=intake,record="p"+str(i),generation=i,
            observed_at=at(i),observed_through=at(i),sha256=digest_value([i]),outcome_sha256=wanted if corrected else wrong,
            state="observed_clear" if corrected else "outstanding")
    def stage(i,corrected=False):
        def site(x):
            return dict({k:x[k] for k in ("target","environment","revision","deployment","service_boundary_sha256")},
                record=x["target"]+str(i),ok=corrected or x is left,journey="total",observed_at=at(i+1),
                generation=i,sha256=digest_value([i,x["target"]]))
        return dict(incident="incident",payment=payment(i,corrected),services=list(map(site,[left,right])),
            **{k:left[k] for k in ("target","environment","revision","deployment")})
    failed = dict(stage(3),first_payment=payment(1))
    corrected = stage(6,True)
    row = dict(schema="loki.enterprise-payment-repair/1",installation_evidence="signed_fixture_installations",
        interruption_evidence="receiver_report_missing_then_resampled",installations=[left,right],failed=failed,corrected=corrected,
        order_ref=order,incident="incident",recovery_record="recovered",boundary_sha256=intake,repair=repair,
        expected_operations_sha256=orders,expected_outcomes_sha256=outcomes,
        failed_report_sha256=failed["payment"]["sha256"],settlement_report_sha256=corrected["payment"]["sha256"],
        interrupted_at=at(2),repaired_at=at(5),recovered_at=at(8),repair_action=dict(kind="compare_and_set_adjustment",
        ref=repair,at=at(5),order_ref=order,prior_outcome_sha256=wrong,corrected_outcome_sha256=wanted))
    assert assessor.payment_repair(row)
    for changed in (dict(installations=[right,left]),dict(expected_outcomes_sha256="c"*64),
                    dict(installations=[dict(left,not_before=at(1)),right]),dict(installations=[left,dict(right,setup="2"*64)]),
                    dict(corrected=dict(corrected,payment=dict(corrected["payment"],observed_at=at(3)))),
                    dict(installations=[dict(x,confirmation="e"*64) for x in (left,right)]),
                    dict(failed=dict(failed,services=[failed["services"][0],corrected["services"][1]]))):
        assert not assessor.payment_repair(dict(row,**changed))
check_payment_boundary()

def paired_intake_model():
    stamp = "2026-01-01T00:00:01.000Z"
    req = dict(link,actor="fixture-owner",approval=dict(id="41",approved_at=stamp),
        paired_intake=dict(reservation_id=44,unbound_poll_refused=True,ordinary_single_repo_leased=True))
    scope = dict(scope="offline_local_worker",host=req["host"],org=req["org"],repo=req["repo"],project=req["project"],
        requester=req["actor"],invocation=req["invocation_id"],change=req["change"],receiver_sha256=receiver_hash,approval_id="41")
    who = "user:fixture-owner@"+req["org"]
    return req, scope, who

def check_paired_intake():
    req, scope, who = paired_intake_model()
    stamp = req["approval"]["approved_at"]
    why = "paired request lacks an original queue reservation"
    with sqlite3.connect(":memory:") as db:
        db.execute("create table actions(id,ts,kind,actor,result,detail,org_id,target)")
        def event(code,kind,actor,result,detail):
            db.execute("insert into actions values(?,?,?,?,?,?,?,?)",
                (code,stamp,kind,actor,result,assessor.encoded(detail).decode(),req["org"],req["queue_item_id"]))
        event(43,"queue.enqueue",who,"ok",{})
        event(48,"goal.receiver_scope","owner","bound",receiver)
        reject(why,assessor.paired_intake_proof,db,req)
        event(44,"goal.paired_reserved",who,"reserved",scope)
        assert assessor.digest(assessor.paired_intake_proof(db,req))
        for bad in [dict(req,invocation_id="another"),dict(req,receiver_sha256="8"*64),
                    dict(req,paired_intake=dict(req["paired_intake"],unbound_poll_refused=1))]:
            reject(why,assessor.paired_intake_proof,db,bad)
        db.execute("update actions set id=49 where id=44")
        reject(why,assessor.paired_intake_proof,db,dict(req,paired_intake=dict(req["paired_intake"],reservation_id=49)))
        event(44,"goal.paired_reserved",who,"reserved",scope)
        reject(why,assessor.paired_intake_proof,db,req)
check_paired_intake()

# Independent dependency evidence: freshly keyed, minimal and self-consistent. One accepted case, then one change at a time.
def check_dependency_evidence():
    import base64, copy, datetime, sqlite3
    sha, encoded = assessor.sha, assessor.encoded
    signer = r"""
const c=require("node:crypto"), q=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const hash=s=>c.createHash("sha256").update(s), b64=s=>Buffer.from(s).toString("base64url");
const sorted=v=>Array.isArray(v)?"["+v.map(sorted).join(",")+"]":v&&typeof v==="object"?
  "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+sorted(v[k])).join(",")+"}":JSON.stringify(v??null);
if(q.mode==="keys") console.log(JSON.stringify(q.names.map(()=>{const k=c.generateKeyPairSync("ed25519");
  return {pem:k.privateKey.export({type:"pkcs8",format:"pem"}),pub:Buffer.from(k.publicKey.export({format:"jwk"}).x,"base64url").toString("hex")};})));
else { const key=c.createPrivateKey(q.pem), x=c.createPublicKey(key).export({format:"jwk"}).x;
  const kid=hash(JSON.stringify({crv:"Ed25519",kty:"OKP",x})).digest("base64url"), sig=m=>c.sign(null,Buffer.from(m),key);
  if(q.mode==="raw") console.log(JSON.stringify(sig(q.value).toString("hex")));
  else if(q.mode==="record") console.log(JSON.stringify({...q.value,signature:{alg:"EdDSA",kid,sig:sig(sorted(q.value)).toString("base64url")}}));
  else { const id=hash(sorted(q.value)).digest("hex");
    const head=b64(JSON.stringify({alg:"EdDSA",typ:"JWT",kid}))+"."+b64(JSON.stringify({run_id:q.value.run_id,job_id:q.value.run_id,receipt_sha256:id,iat:1}));
    console.log(JSON.stringify({...q.value,composite_sha256:id,verification:{kid,jwt:head+"."+sig(head).toString("base64url")}})); } }
"""
    def node(**q):
        return json.loads(subprocess.check_output(["node", "-e", signer], input=json.dumps(q).encode(), timeout=15))
    names = ("writer", "observer", "reader", "rogue")
    keys = dict(zip(names, node(mode="keys", names=names)))
    zero = datetime.datetime(2026, 12, 30, 12, tzinfo=datetime.timezone.utc)
    def at(seconds):
        return (zero + datetime.timedelta(seconds=seconds)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    org, project, repo, peer, who = "acme", "orders", "acme/api", "acme/fulfillment", "separate-reader"
    host, item, program = single_fixture["host"], single_fixture["item_id"], single_fixture["program"]
    head, base = single_fixture["head"], single_fixture["base"]
    assignment, protected = single_fixture["assignment_sha256"], single_fixture["protected_sha256"]
    installation, boundary = single_fixture["installation_sha256"], single_fixture["boundary_sha256"]
    invocation = "cb3db205-878f-4a80-a797-cce1752b106a"
    goal = sha(b"Restore successful order dispatch.")

    def build(recovery_start=64, window_key="observer", verdict="VERIFIED"):
        observer = dict(public_key=keys[window_key]["pub"], max_age_s=120, min_samples=2, target="orders", environment="staging")
        enrolled = dict(schema="loki.receiver-enrollment/1", org=org, project=project, host=host, repo=repo, requester="ada",
            scope_action=2, reader=who, reader_scope_action=4, receiver=peer, observer_sha256=sha(encoded(dict(observer,
            public_key=keys["observer"]["pub"]))), head="c"*40, base_ref="refs/heads/main", installation_sha256="d"*64,
            public_key=keys["reader"]["pub"])
        enrollment = encoded(enrolled).decode()
        pin = sha(enrollment.encode())
        receiver = sha(encoded(["loki.goal.receiver/1", host, peer, "refs/heads/main", "c"*40]))
        agreement = dict(goal_sha256=goal, request_ref="req-"+invocation, owner="ada", metric="order_errors", baseline=1,
                         direction="decrease", target=0, window_seconds=1)
        expectation = sha(encoded(dict(agreement, observer=observer)))
        intake = sha(encoded(["loki.goal.attested-dependency/1", pin, [[repo, 0], [peer, 0]], None, []]))
        asked = encoded(dict(brief="Restore successful order dispatch.", via="start", by="ada", local_goal=dict(project=project,
            agreement=agreement, invocation=invocation, checkout_binding_sha256="7"*64, dependency_sha256=intake))).decode()
        composite = node(mode="composite", pem=keys["writer"]["pem"], value=dict(schema="loki.v10.program-composite/1",
            run_id="prog-"+program, verdict=verdict, goal_sha256=goal, expectation_sha256=expectation))
        composite_text = encoded(composite).decode()
        output = dict(assignment_sha256=assignment, integrated_head=head, composite_sha256=sha(composite_text.encode()))
        result = encoded(output).decode()
        terminal = sha(result.encode())
        pins = dict(enrollment_sha256=pin, receiver_sha256=receiver, installation_sha256="d"*64, reader_scope_action=4)
        request = dict(pins, schema="loki.receiver-request/1", item=item, program=program, assignment_sha256=assignment,
            integrated_head=head, result_sha256=terminal, composite_sha256=composite["composite_sha256"], finished_at=at(20))
        whole = {k: v for k, v in request.items() if k != "schema"}
        def proof(start, body=whole, phase="joint", life=240, key="reader"):
            return encoded(node(mode="record", pem=keys[key]["pem"], value=dict(body, schema="loki.receiver-attestation/1",
                phase=phase, passed=True, observed_at=at(start), expires_at=at(start+life)))).decode()
        observations = [dict(stage="intake", report=proof(5, pins, "peer")), dict(stage="preview", report=proof(25))]
        observations += [dict(stage="preview" if i < 4 else "staging", report=proof(31+2*i)) for i in range(8)]
        stages, installations, approvals, lines = [], [], {}, []
        def line(ident, kind, when, environment, data, by="owner", commit=None):
            lines.append(node(mode="record", pem=keys["writer"]["pem"], value=dict(v=1, id=ident, kind=kind, at=at(when),
                target="orders", environment=environment, commit=commit, by=by, data=data)))
        for n, environment in enumerate(("preview", "staging")):
            move, placed = single_fixture["stages"][n]["move"], f"ship-20261230T135000Z-00000{'ab'[n]}"
            archive = b"fixture archive"
            approvals[environment] = dict(target="orders", environment=environment, assignment_sha256=assignment,
                scope_kind="single_repository", single_sha256="e"*64, composite_sha256=composite["composite_sha256"],
                protected_sha256=protected, review_sha256=("f" if n else "a")*64)
            stages.append(dict(environment=environment, move=move, head=head, archive_sha256=sha(archive)))
            installations.append(dict(environment=environment, commit=head, deployment=placed, receipt_sha256=protected,
                archive_sha256=sha(archive), archive_base64=base64.b64encode(archive).decode(),
                receipt=dict(approvals[environment], rehearsed=True, program=program, move_id=move)))
            line(placed, "deploy", 50+n, environment, {}, commit=head)
            line(move, "program", 52+n, environment, dict(ok=True))
        miss_id, repair_id, met_id = (f"ship-20261230T140000Z-00000{c}" for c in "cde")
        def window(generation, start):
            body = dict(schema="loki.outcome-window/1", boundary_sha256=boundary, generation=generation, started_at=at(start),
                ended_at=at(start+1), observed_at=at(start+1), samples=2, value=2-generation, complete=True)
            message = encoded(list(body.values())).decode()
            return dict(message=message, report=dict(body, signature=node(mode="raw", pem=keys[window_key]["pem"], value=message)))
        miss, recovery = window(1, 61), window(2, recovery_start)
        def kept(ident, when, seen, state):
            line(ident, "journey", when, "staging", dict(act="outcome_window", boundary_sha256=boundary, state=state,
                expectation_sha256=expectation, sha256=sha(seen["message"].encode()), report=seen["report"]), by=None)
        kept(miss_id, 62, miss, "missed")
        line(repair_id, "journey", 63, "staging", dict(act="outcome_repair", boundary_sha256=boundary, miss=miss_id,
            installation_sha256=installation, expectation_sha256=expectation))
        kept(met_id, recovery_start+1, recovery, "met")
        refusals = []
        for i, label in enumerate(["missing_report", "wrong_head", "expired_report", "unrelated_receipt"]*2):
            environment, when = "preview" if i < 4 else "staging", 30+2*i
            seen = (None if label == "missing_report" else
                    proof(when, dict(whole, integrated_head=base)) if label == "wrong_head" else
                    proof(when, life=0.001) if label == "expired_report" else
                    proof(when, dict(whole, result_sha256="9"*64)))
            refusals.append(dict(label=label, stage=environment, attestation=seen, status=409,
                request=dict(method="POST", path=f"/v1/programs/{program}/rehearse", body=approvals[environment]),
                body=dict(code="writer_rehearsal_unavailable", error="Refresh the original assignment.")))
        current = proof(70)
        for label in ("revoked_grant", "stale_grant"):
            for method, path, body in (("GET", f"/v1/programs/{program}/plan-delivery?target=orders&environment=staging&assignment={assignment}", None),
                                       ("POST", f"/v1/programs/{program}/rehearse", approvals["staging"])):
                refusals.append(dict(label=label, stage="staging", attestation=current, status=409,
                    request=dict(method=method, path=path, **({} if body is None else dict(body=body))),
                    body=dict(code="writer_rehearsal_unavailable", error="Refresh the original assignment.")))
        def action(ident, kind, target, result="ok", actor="user:bea@acme", detail=None):
            return dict(id=ident, ts=at(ident), actor=actor, org_id=org, kind=kind, target=target, result=result, detail=detail)
        # A hold that takes a repository away (a first hold too) records the Hub's withdrawal, then the admin's row.
        def held_to_less(ident, target):
            return [action(ident, "member.scope", target, actor="service:authority", detail="consent withdrawn: held to less"),
                    action(ident+1, "member.scope", target)]
        members = [*held_to_less(1, "ada"), *held_to_less(3, who), *held_to_less(5, who), *held_to_less(7, who)]
        def scope(user, subject):
            return dict(org_id=org, user_id=user, scope="repository", subject=subject, set_by="user:bea@acme", set_at=at(0))
        def shot(count, subject):
            return dict(actions=members[:count], scopes=[scope("ada", repo), scope(who, subject)])
        reserved = dict(id=item, org_id=org, repo=repo, kind="goal", state="queued", lease_epoch=0, request=asked, created_at=at(10))
        tables = dict(actions=members + [action(9, "goal.start", item), action(10, "goal.output", item),
                action(11, "queue.complete", item, "done"), action(12, "queue.finish_receipt", "1"*64, "2"*64)],
            queue_items=[dict(reserved, state="done", attempts=0, lease_epoch=1, result=result, finished_at=at(20))],
            queue_operation_keys=[dict(digest="3"*64, start_receipt=None)],
            member_scopes=[scope("ada", repo), scope(who, peer)],
            memberships=[dict(org_id=org, user_id="ada", role="operator"), dict(org_id=org, user_id=who, role="viewer")],
            project_repos=[dict(org_id=org, project_id=project, repo=r) for r in (repo, peer)])
        marker = dict(single_fixture, schema="loki.fixture.dependency-rehearsal/1", request_ref="req-"+invocation,
            stages=stages, expectation_sha256=expectation, terminal_result_sha256=terminal,
            missed_sha256=sha(miss["message"].encode()), recovered_sha256=sha(recovery["message"].encode()))
        subject = {k: v for k, v in marker.items() if k not in
                   ("schema", "rc", "fail_count", "interrupted", "recovery", "history_reopened", "scope_withdrawn")}
        data = dict(subject, schema="loki.fixture.dependency-evidence/1", writer_public_key=keys["writer"]["pub"],
            observer_public_key=observer["public_key"], reader_enrollment=enrollment, reader_enrollment_sha256=pin,
            reader_request=request, reservation=dict(grants=shot(4, peer), item=reserved),
            grants=dict(before=shot(4, peer), withdrawn=shot(6, repo), restored=shot(8, peer)),
            observations=observations, refusals=refusals, installations=installations,
            boundary=dict(boundary_sha256=boundary, installation_sha256=installation, expectation_sha256=expectation, deployed_at=at(60)),
            miss=miss, correction=dict(miss=miss_id, repair=dict(by="owner", record=repair_id, reported_at=at(63)),
            served_amount_file="302\n"), recovery=recovery,
            restart=dict(dispatches=1, finish_calls=1, readback=dict(request={}, status=200,
                body=dict(state="committed", result_sha256=terminal, output=output))),
            result_text=result, composite_text=composite_text,
            journal="".join(encoded(entry).decode()+"\n" for entry in lines),
            receipt=installations[1]["receipt"], recorded_at=at(200))
        return marker, copy.deepcopy(data), copy.deepcopy(tables)

    def assess(case, marker, data, tables):
        folder = root.resolve() / "dependency-controls" / case
        folder.mkdir(parents=True)
        store = folder / "dependency-reader.json.sqlite"
        db = sqlite3.connect(store)
        for table, rows in tables.items():
            db.execute(f"create table {table} ({','.join(rows[0])})")
            db.executemany(f"insert into {table} values ({','.join('?'*len(rows[0]))})", [list(r.values()) for r in rows])
        db.commit()
        db.close()
        raw = encoded(dict(data, store_sha256=sha(store.read_bytes()))) + b"\n"
        (folder / "dependency-reader.json").write_bytes(raw)
        for path in (store, folder / "dependency-reader.json"):
            path.chmod(0o600)
        return assessor.dependency_rehearsal_report(dict(marker, evidence_sha256=sha(raw)), folder)

    nominal = build()
    accepted = assess("accepted", *copy.deepcopy(nominal))
    assert accepted and accepted["refusals"] == 12, accepted

    def refused(case, change, built=None):
        marker, data, tables = copy.deepcopy(built or nominal)
        change(marker, data, tables)
        assert assess(case, marker, data, tables) is None, "accepted false dependency evidence: " + case
    def same(marker, data, tables):
        pass
    def lines_without(match):
        def change(marker, data, tables):
            kept = [l for l in data["journal"].splitlines() if not match(json.loads(l))]
            assert len(kept) < len(data["journal"].splitlines())
            data["journal"] = "".join(l+"\n" for l in kept)
        return change
    def both(field, value):
        def change(marker, data, tables):
            marker[field] = data[field] = value
            if field in data["boundary"]:
                data["boundary"][field] = value
        return change
    refused("swapped-keys", lambda m, d, t: d.update(writer_public_key=d["observer_public_key"],
                                                     observer_public_key=d["writer_public_key"]))
    def observer_signed(marker, data, tables):
        body = json.loads(data["observations"][2]["report"])
        del body["signature"]
        data["observations"][2]["report"] = encoded(node(mode="record", pem=keys["observer"]["pem"], value=body)).decode()
    refused("observer-signed-report", observer_signed)
    refused("unenrolled-observer", same, build(window_key="rogue"))
    refused("unproven-composite", same, build(verdict="NOT PROVEN"))
    refused("sql-disagrees", lambda m, d, t: t["queue_items"][0].update(result=t["queue_items"][0]["result"] + " "))
    refused("removed-refusal", lambda m, d, t: d["refusals"].pop(3))
    refused("valid-attestation", lambda m, d, t: d["refusals"][1].update(attestation=d["observations"][2]["report"]))
    refused("foreign-approval", lambda m, d, t: d["refusals"][0]["request"].update(body=dict(d["refusals"][0]["request"]["body"],
                                                                                           review_sha256="8"*64)))
    def original_grant(marker, data, tables):
        data["grants"]["restored"] = dict(data["grants"]["before"], actions=data["grants"]["withdrawn"]["actions"])
        tables["actions"] = [r for r in tables["actions"] if r["id"] not in (7, 8)]
    refused("restored-original-grant", original_grant)
    def whole_organisation(marker, data, tables):
        data["grants"]["withdrawn"]["scopes"] = data["grants"]["withdrawn"]["scopes"][:1]
    refused("widened-not-withdrawn", whole_organisation)
    def without_row(ident):
        def change(marker, data, tables):
            for shot_ in data["grants"].values():
                shot_["actions"] = [r for r in shot_["actions"] if r["id"] != ident]
            tables["actions"] = [r for r in tables["actions"] if r["id"] != ident]
        return change
    refused("missing-withdrawal-authority-row", without_row(5))
    refused("missing-restore-authority-row", without_row(7))
    refused("second-finish-receipt", lambda m, d, t: t["actions"].append(dict(t["actions"][-1], id=13, target="4"*64)))
    refused("second-start", lambda m, d, t: t["actions"].append(dict(t["actions"][8], id=13)))
    refused("unconfirmed-readback", lambda m, d, t: d["restart"]["readback"]["body"].update(state="reconcile"))
    refused("window-before-repair", same, build(recovery_start=62))
    refused("missing-deploy-line", lines_without(lambda l: l["kind"] == "deploy" and l["environment"] == "preview"))
    refused("missing-program-line", lines_without(lambda l: l["kind"] == "program" and l["environment"] == "preview"))
    refused("missing-repair-line", lines_without(lambda l: l["data"].get("act") == "outcome_repair"))
    refused("same-false-head", both("head", "5"*40))
    refused("same-false-expectation", both("expectation_sha256", "5"*64))
    refused("same-false-installation", both("installation_sha256", "5"*64))
check_dependency_evidence()

def standalone(number, commit):
    return dict(number=number, head=commit, verdict="VERIFIED",
                decision=dict(version=1,outcome="verified",basis="independent_check",follow_up="check_delivery_policy",
                              evidence_ref="sha256:" + assessor.sha(commit.encode()),merge_authorized=False,head=commit,base=base,target=base))
members = [dict(number=1, head=original), dict(number=2, head=replacement)]
def combined_receipt(kind):
    success = kind == "accepted"
    head = rejected if kind == "held" else accepted
    roster = [members[0],dict(number=2,head=previous)] if kind == "held" else members
    omitted = [dict(side=kind,revision=base if kind == "base" else accepted,
                    exit_code=1 if kind == "base" else 0)] if kind in ("base","rebuilt") else []
    reports = []
    verdict = "VERIFIED" if success else "NOT PROVEN"
    reasons = dict(held="check still fails on head (exit 1)",
                   base="the check ran on the base commit (exit 1) without a readable runner report",
                   rebuilt="the check ran on head (exit 0) without a readable runner report")
    for member in (roster if success else roster[:1]):
        number = member["number"]
        case = dict(check=1,example="a"*24,base="unknown" if kind == "base" else "fail",
                    head="unknown" if kind == "rebuilt" else "fail" if kind == "held" else "pass",merge="same_as_head")
        record = dict(label_definition_version=1,pr=dict(host=link["host"],repo=link["repo"],number=number),
            base=base,head=head,merge=dict(head=head,target=base,state="same"),verdict=verdict,source="issue",blocked=False,
            issue_examples=dict(rows=[case],truncated=False),reasons=[] if success else [reasons[kind]],
            proof=dict(stands=success),decision=dict(base=base,head=head,target=base,merge_authorized=False,
            outcome="verified" if success else "unproven",basis="independent_check" if success else "insufficient_evidence"))
        text = json.dumps(record,indent=2)+"\n"
        reports.append(dict(number=number,member_head=member["head"],record=text,
                            status=0 if success else 4,sha256=assessor.sha(text.encode())))
    evidence = dict(host=link["host"],repo=link["repo"],branch="main",base=base,head=head,
        members=[dict(m,evidence_sha256=r["sha256"]) for m,r in zip(roster,reports)]) if success else None
    return dict(head=head,exit=0 if success else 1,evidence=evidence,members=roster,
        decisions=[f'#{r["number"]} on {head}: {verdict}' for r in reports],
        receipt_count=1 if success else 0,reports=reports,report_omissions=omitted)
group = dict(schema="loki.enterprise-group/1",host=link["host"],repo=link["repo"],base=base,
    source="local_git_and_synthetic_sandbox",
    standalone=[standalone(1,original),standalone(2,previous),standalone(2,replacement)],
    held=combined_receipt("held"),rebuilt=combined_receipt("accepted"),
    missing_reports={side:combined_receipt(side) for side in ("base","rebuilt")}, **pair)
def check_combined(original_group):
    import copy
    def valid(value):return assessor.group_proof(value,link["repo"],link["host"])
    assert valid(original_group)
    raw = (json.dumps(original_group) + "\n").encode()
    pin = dict(scope="local_git_and_synthetic_sandbox",sha256=assessor.sha(raw))
    marker = "ENTERPRISE_GROUP_REPORT " + json.dumps(pin)
    assert assessor.standalone_group(raw,marker)==original_group
    for log in ("", marker+"\n"+marker, marker+"\nENTERPRISE_GROUP_REPORT",
                marker.replace(pin["scope"],"linked"),marker.replace(pin["sha256"],"1"*64)):
        assert not assessor.standalone_group(raw,log)
    assert not assessor.standalone_group(raw.rstrip(),marker)
    assert not assessor.standalone_group(raw+b" ",marker)
    def coherent_change(g, key, value):
        # Both copies of the evidence pin can agree about a different result.
        stage = g["rebuilt"]
        rec = stage["reports"][0]
        raw = json.loads(rec["record"])
        raw[key] = value
        rec["record"] = json.dumps(raw,indent=2)+"\n"
        rec["sha256"] = stage["evidence"]["members"][0]["evidence_sha256"] = assessor.sha(rec["record"].encode())
    for edit in (lambda g:g["held"].update(evidence=g["rebuilt"]["evidence"]),
                 lambda g:coherent_change(g,"head",original),
                 lambda g:coherent_change(g,"pr",dict(repo=link["repo"],host=link["host"],number=2)),
                 lambda g:coherent_change(g,"proof",dict(stands=False)),
                 lambda g:coherent_change(g,"issue_examples",dict(truncated=False,rows=[])),
                 lambda g:g.pop("missing_reports"),
                 lambda g:g["missing_reports"].update(base=g["missing_reports"]["rebuilt"]),
                 lambda g:g["missing_reports"]["base"].update(receipt_count=1),
                 lambda g:g["missing_reports"]["rebuilt"].update(evidence=g["rebuilt"]["evidence"]),
                 lambda g:g["missing_reports"]["rebuilt"]["report_omissions"][0].update(exit_code=False),
                 lambda g:g["held"]["reports"][0].update(record=g["rebuilt"]["reports"][0]["record"]),
                 lambda g:g["rebuilt"]["reports"].reverse(),
                 lambda g:g["held"].update(exit=True), lambda g:g["rebuilt"].update(exit=False),
                 lambda g:g["standalone"][0]["decision"].update(outcome="blocked"),
                 lambda g:g["standalone"][1]["decision"].update(target=accepted),
                 lambda g:g["standalone"][0].update(number=True),
                 lambda g:g["rebuilt"]["evidence"].update(branch="old"),
                 lambda g:g["rebuilt"]["evidence"]["members"][1].update(evidence_sha256="1"*64),
                 lambda g:g["rebuilt"]["evidence"]["members"].reverse()):
        changed=copy.deepcopy(original_group)
        edit(changed)
        assert not valid(changed)
check_combined(group)
group_sha = captured("merge-work/group-proof.json", group)
def release(stem, commit):
    save("merge-work/" + stem + ".tar", stem + " tar fixture")
    save("merge-work/" + stem + ".mjs", stem + " module fixture")
    return dict(commit=commit, tree="7"*40, policy_entry="customer/order-policy.mjs",
        archive=str(work / (stem + ".tar")), policy_path=str(work / (stem + ".mjs")),
        archive_sha256=assessor.sha((work / (stem + ".tar")).read_bytes()),
        policy_sha256=assessor.sha((work / (stem + ".mjs")).read_bytes()))
merged = dict({k:link[k] for k in ("host","repo","change","trace_id","inventory_sha256","request_sha256","metric_sha256","expectation_sha256")},
    schema="loki.enterprise-merge/1", scope="private_local_git_rehearsal", intake_queue_item=link["queue_item_id"],
    goal_sha256=link["expectation"]["goal_sha256"], admission_sha256=admission_sha,
    group_receipt=str(work / "group-proof.json"), group_receipt_sha256=group_sha, base=base,
    combined_head=accepted, merge_commit=accepted, merged_ref="refs/heads/rehearsal/main",
    members=[original,replacement], queue_entry="8"*40, proof_object="9"*40, merge_tree="7"*40,
    queue_signer_sha256=assessor.sha((work / "journal/queue.pub").read_bytes()),
    queue_journal_sha256=assessor.sha((work / "journal/ship.jsonl").read_bytes()),
    enqueue_count=1, merge_count=1, restart_observations=["pending_final","pending_final"],
    merge_observations=["merged","observed"], denied={k:"held" for k in
        ("stale_combined_head","replaced_queue_entry","withdrawn_local_approval","replaced_group_member")},
    program_sha256=structural_program_sha, **pair)
merged["artifact"] = release("merged-order-policy", accepted)
merged["baseline_artifact"] = release("baseline-order-policy", base)
merged["approval"] = dict({k:merged[k] for k in ("host","repo","base","members","group_receipt_sha256","request_sha256","admission_sha256")},
    id="merge-approval", actor="fixture-merge-owner", action="advance_verified_local_group",
    entry=merged["queue_entry"], object="a"*40, head=accepted, **pair)
def readback(row):
    sha = captured("merge.json", row)
    answer = dict({k:row[k] for k in ("repo","trace_id","request_sha256","admission_sha256","queue_entry","group_receipt_sha256","proof_object","members")},
                  schema="loki.enterprise-merge-readback/1", scope="private_local_git_readback",
                  queue_signer_sha256=row["queue_signer_sha256"], queue_journal_sha256=row["queue_journal_sha256"],
                  merge_report_sha256=sha, approval=row["approval"]["object"],
                  **{k:row[k] for k in pair})
    for k in ("artifact","baseline_artifact"):
        answer[k] = {field:row[k][field] for field in ("commit","tree","archive_sha256","policy_sha256","policy_entry")}
    save("merge.log", "ENTERPRISE_MERGE " + json.dumps(row) + "\nENTERPRISE_MERGE_READBACK " + json.dumps(answer))
    return sha

readback(merged)
assessor.merge_proof(link, merged)
swapped_signer = dict(merged, queue_signer_sha256="1"*64)
readback(swapped_signer)
reject("queue journal or signing identity changed", assessor.merge_proof, link, swapped_signer)
branch_swap = dict(merged, merged_ref="refs/heads/rehearsal/other")
readback(branch_swap)
reject("unproven change cannot authorize a merge", assessor.merge_proof, link, branch_swap)
swapped_heads = dict(merged, ordered_heads=list(reversed(ordered_heads)),
                     approval=dict(merged["approval"], ordered_heads=list(reversed(ordered_heads))))
readback(swapped_heads)
reject("receiver archive or approved ordered pair changed", assessor.merge_proof, link, swapped_heads)
readback(merged)
with sqlite3.connect(receiver_store) as db:
    db.execute("update actions set actor='other'")
reject("missing independently retained receiver scope", assessor.merge_proof, link, merged)
with sqlite3.connect(receiver_store) as db:
    db.execute("update actions set actor='owner'")
unavailable = work / "receiver-contract.unavailable"
archive_path.rename(unavailable)
reject("missing merge-work/receiver-contract.tar", assessor.merge_proof, link, merged)
unavailable.rename(archive_path)
assessor.merge_proof(link, merged)
(root / "tenancy-install").rename(root / "structural-receiver-intake")
merge_sha = readback(merged)
merged["worker_claim_sha256"] = claim_sha
merged["program"] = output_run
merge_sha = readback(merged)
worker = dict(lease, schema="loki.enterprise-worker/1", scope="offline_local_worker", state="done", claim_sha256=claim_sha,
              merge_sha256=merge_sha, merge_commit=accepted, artifact_sha256=merged["artifact"]["archive_sha256"],
              output_sha256=assessor.sha(assessor.encoded(output)),
              dispatches=1, lease_status=200, dispatch_heartbeat_status=200, lease_replay_status=409,
              finish_status=200, finish_replay_status=200, revoked_lease_status=401, revoked_finish_status=401)
result = {k:worker[k] for k in ("merge_sha256","artifact_sha256","merge_commit","claim_sha256","receiver_sha256","output_sha256")}
worker["completion_proof"] = dict(lease, schema="loki.linked-worker/1", scope="offline_simulation",
                                  result_sha256=assessor.sha(assessor.encoded(result)))
(root/"keys").mkdir()
for file, value in (("keys/worker.pub","public-worker"),("worker.json.pub.pem","public-worker"),
                    ("keys/observer.pub","public-observer"),("keys/journal.pub","public-journal")):
    save(file, value)
worker["signer_sha256"] = assessor.sha((root / "keys/worker.pub").read_bytes())
(root / "keys/worker.pin").write_text(worker["signer_sha256"])
mark("merge.log", "ENTERPRISE_WORKER", worker)
assessor.worker_proof(link, merged, worker)
# Start with the same structural worker facts as the committed readback.
# The independent copy never borrows the primary worker's finish receipt.
def check_preterminal_loss(committed, current, intent):
    from contextlib import closing
    org, item, name = current["org"], current["item_id"], current["worker"]
    assignment = start["assignment_sha256"]
    pack = lambda x: assessor.encoded(x).decode()
    H = lambda x: assessor.sha(assessor.encoded(x))
    stamp = lambda sec: f"2026-01-01T00:00:{sec:02}.000Z"
    req, scope, who = paired_intake_model()
    req["approval"]["actor"] = "fixture-admin"
    grantor = "user:fixture-admin@"+org
    req["receiver_authorization"] = dict(actor="second-reader",grant_id=42,granted_by="fixture-admin")
    actor = "worker:"+assessor.sha((org+":original").encode())
    service = "service:"+name+"@"+org
    with closing(sqlite3.connect(":memory:")) as primary, closing(sqlite3.connect(":memory:")) as before, \
            closing(sqlite3.connect(":memory:")) as after:
        primary.executescript("\n".join(committed.iterdump()))
        primary.executescript("create table queue_operation_keys(digest primary key,start_receipt);"
            "create table memberships(org_id,user_id,role);create table member_scopes(org_id,user_id,scope,subject,set_by);"
            "create table project_repos(org_id,project_id,repo);")
        shape = dict(kind="start",repo=req["repo"],ref=req["change"],request="refund once",trace_id=req["trace_id"],leased_at=stamp(1),
                     lease_token_sha256=None,lease_expires_at=None,held_cause=None)
        for field,value in shape.items():
            primary.execute(f"alter table queue_items add column {field} text")
            primary.execute(f"update queue_items set {field}=?",(value,))
        # Leave a distinct heartbeat between the inherited lease and worker claim.
        primary.execute("update actions set id=case when kind='queue.lease' then 100 else id+100 end")
        primary.execute("update actions set detail=? where kind='goal.resume'",(pack(dict(approval_action=115)),))
        def event(db,seq,sec,kind,by,status,detail,target=item):
            db.execute("insert into actions values (?,?,?,?,?,?,?,?)",
                       (seq,org,kind,target,stamp(sec),by,status,pack(detail)))
        for seat,user,role,repo,grant in (([org,req["actor"]],req["actor"],"operator",req["repo"],41),
                                         (["owner"],"second-reader","viewer",receiver["repo"],42)):
            primary.execute("insert into memberships values(?,?,?)",(org,user,role))
            primary.execute("insert into member_scopes values(?,?,'repository',?,?)",(org,user,repo,grantor))
            primary.execute("insert into project_repos values(?,?,?)",(org,req["project"],repo))
            key = "rq-ui-"+H([seat, req["invocation_id"]])
            primary.execute("insert into queue_operation_keys values (?,?)",
                            (assessor.sha(("hub-retry:"+H([None,key])).encode()),pack(dict(principal=seat))))
            event(primary,grant,1,"member.scope",grantor,"ok",{},user)
        event(primary,43,1,"queue.enqueue",who,"ok",{})
        event(primary,44,1,"goal.paired_reserved",who,"reserved",scope)
        event(primary,48,1,"goal.receiver_scope","owner","bound",receiver)
        event(primary,49,1,"learning.offline_admission","service:offline-rehearsal","bound",{})
        event(primary,101,1,"queue.stage",service,"offline goal claim",dict(owner=name,stage="offline goal claim",lease_epoch=1))
        event(primary,115,5,"goal.plan","owner","ok",dict(item=item),"program-"+req["expectation"]["goal_sha256"][:16])
        sealed = dict(intent_sha256=current["intent_sha256"],lease_epoch=1)
        event(primary,131,8,"goal.finish_intent",service,"sealed",sealed)
        paired_run = dict(output_run,signer_sha256="3"*64)
        escrow_key = H(["loki.paired.finish-intent/1",org,item,current["intent_sha256"]])
        evidence = dict(intent=(root/"worker.json.intent.json").read_text(),
                        worker_public_key=(root/"worker.json.pub.pem").read_text(),program_sha256=paired_run["signer_sha256"])
        primary.execute("insert into queue_operation_keys values (?,?)",(escrow_key,pack(evidence)))
        before.executescript("\n".join(primary.iterdump()))
        before.execute("update api_tokens set revoked_at=null")
        before.execute("delete from actions where kind in ('queue.finish_receipt','queue.complete','goal.worker_retired')")
        before.execute("update queue_items set state='leased',finished_at=null,result=null,lease_token_sha256=?,lease_expires_at=?",
                       ("7"*64,stamp(50)))
        after.executescript("\n".join(before.iterdump()))
        after.execute("update api_tokens set revoked_at=?", (stamp(12),))
        after.execute("update queue_items set state='done',finished_at=?,result=?,lease_token_sha256=null,lease_expires_at=null",
                      (stamp(13),pack(intent["result"])))
        event(after,132,12,"goal.worker_retired","owner","revoked",dict(worker=name,lease_epoch=1))
        event(after,133,12,"queue.hold","service:loki-hub","held",dict(cause="unknown_act",transition="expire",
              reason="Review the original goal assignment before dispatching any replacement."))
        result_pin = H(intent["result"])
        review_pin = H(["loki.offline-paired-settlement/1",org,item,req["repo"],req["trace_id"],actor,assignment,
                        current["intent_sha256"],result_pin,131,stamp(8),132,stamp(12),133,stamp(12)])
        pins = dict(assignment_sha256=assignment,review_sha256=review_pin,result_sha256=result_pin)
        event(after,134,13,"queue.paired_settled","owner","settled",dict(pins,**sealed))
        review = dict(state="review",item_id=item,assignment_sha256=assignment,review_sha256=review_pin)
        done = dict(settled=True,item_id=item,**pins)
        counts = dict(assessor.single_worker_counts(),completions=0,finish_receipts=0)
        loss = dict(schema="loki.enterprise-preterminal-loss/1",scope="offline_local_worker",org=org,item_id=item,
                    repo=req["repo"],assignment_sha256=assignment,intent_sha256=current["intent_sha256"],
                    intent_audit=dict(id=131,ts=stamp(8),sha256=H(sealed)),retirement_audit_id=132,revoked_at=stamp(12),
                    settlement_audit_id=134,held=dict(state="queued",held_cause="unknown_act",lease_epoch=1,result=None,finished_at=None),
                    review=review,settlement=done,readback=done,worker_keys_absent=True,
                    controls=dict(wrong_owner=403,owner_route="retained_intent",hub_reopened=True,escrow_sha256=H(evidence),
                                  retirement=dict(item_id=item,retired=True,lease_epoch=1,intent_sha256=current["intent_sha256"],
                                                  retired_at=stamp(12),action_id=132),
                                  replay_retirement=200,missing_retirement=409,denied_retire=403,stale_retire=409,wrong_epoch=409,
                                  missing_git_objects=[409,409,409],missing_settled_proof=409,
                                  missing_intent=409,wrong_program=409,wrong_worker=409,
                                  invalid_intent=409,missing_output=409,changed_receiver=409,unscoped=409,
                                  wrong_review=409,regranted_scope=409,withdrawn_receiver=409,duplicate=200,repeated_settle=200),
                    counts_before=dict(counts,settlements=0),counts_after=dict(counts,settlements=1))
        def snapshot(source,file):
            path = root/file
            with closing(sqlite3.connect(path)) as dest:
                path.chmod(0o600)
                dest.executescript("\n".join(source.iterdump()))
            return assessor.sha(path.read_bytes())
        loss["snapshot_before_sha256"] = snapshot(before,"worker.json.loss.before.sqlite")
        loss["snapshot_sha256"] = snapshot(after,"worker.json.loss.sqlite")
        expiry = dict(loss,retirement_audit_id=133,
                      expiry_first=dict(hold_action_id=132,hold_at=stamp(12),pre_retirement=dict(state="reconcile",item_id=item)))
        expiry_review = H(["loki.offline-paired-settlement/1",org,item,req["repo"],req["trace_id"],actor,assignment,
                           current["intent_sha256"],result_pin,131,stamp(8),133,stamp(12),132,stamp(12)])
        expiry_pins = dict(pins,review_sha256=expiry_review)
        expiry.update(review=dict(review,review_sha256=expiry_review),settlement=dict(done,review_sha256=expiry_review),
                      readback=dict(done,review_sha256=expiry_review),controls=dict(loss["controls"],
                          retirement=dict(loss["controls"]["retirement"],action_id=133)))
        with closing(sqlite3.connect(":memory:")) as expiry_db:
            expiry_db.executescript("\n".join(after.iterdump()))
            expiry_db.execute("update actions set id=999 where id=132")
            expiry_db.execute("update actions set id=132 where id=133")
            expiry_db.execute("update actions set id=133 where id=999")
            expiry_db.execute("update actions set detail=? where id=134",(pack(dict(expiry_pins,**sealed)),))
            expiry["snapshot_sha256"] = snapshot(expiry_db,"worker.json.loss.expiry.sqlite")
        expiry_pin = captured("worker.json.loss.expiry.json",expiry)
        def save_loss(value):
            pin = captured("worker.json.loss.json",value)
            mark("worker-readback.log","ENTERPRISE_PRETERMINAL_LOSS",dict(sha256=pin,expiry_first_sha256=expiry_pin))
            return pin
        original_log = (root/"worker-readback.log").read_bytes()
        args = (primary,current,paired_run,req)
        good = save_loss(loss)
        opened = assessor.preterminal_proof(*args)
        assert opened["preterminal_loss_sha256"] == good and opened["preterminal_unknown"] == "reconcile"
        assert opened["preterminal_expiry_sha256"] == expiry_pin
        forged = captured("worker.json.loss.expiry.json",dict(expiry,expiry_first=dict(expiry["expiry_first"],hold_action_id=133)))
        mark("worker-readback.log","ENTERPRISE_PRETERMINAL_LOSS",dict(sha256=good,expiry_first_sha256=forged))
        reject("pre-terminal receipt is missing a required refusal or exact owner settlement",assessor.preterminal_proof,*args)
        captured("worker.json.loss.expiry.json",expiry)
        for change in (dict(review=dict(review,review_sha256="2"*64)),
                       dict(settlement=dict(done,result_sha256="3"*64),readback=dict(done,result_sha256="3"*64)),
                       dict(counts_after=dict(counts,settlements=2)),dict(held=None),dict(worker_keys_absent=1),
                       dict(controls=dict(loss["controls"],owner_route="injected")),
                       dict(controls=dict(loss["controls"],retirement=dict(loss["controls"]["retirement"],action_id=134))),
                       dict(controls=dict(loss["controls"],wrong_epoch=200)),
                       dict(controls=dict(loss["controls"],hub_reopened=1)),
                       dict(controls=dict(loss["controls"],escrow_sha256="7"*64)),
                       dict(controls=dict(loss["controls"],missing_output=200))):
            save_loss(dict(loss,**change))
            reject("pre-terminal receipt is missing a required refusal or exact owner settlement",assessor.preterminal_proof,*args)
        save_loss(dict(loss,snapshot_sha256="a"*64))
        reject("unbound detached store",assessor.preterminal_proof,*args)
        # Agreeing receipt claims cannot override the independently read database.
        for db,sql,reason,*params in (
            (before,"delete from queue_operation_keys where digest=?","paired owner evidence differs from the signed worker intent",escrow_key),
            (after,"update queue_operation_keys set start_receipt=? where digest=?","paired owner evidence differs from the signed worker intent",
             pack(dict(evidence,program_sha256="8"*64)),escrow_key),
            (before,"delete from actions where kind='goal.finish_intent'","worker loss changed original approval or execution"),
            (before,"update queue_items set lease_epoch=2","pre-terminal branch does not match the admitted item and result"),
            (before,"insert into actions select 132,org_id,'queue.release',target,ts,actor,'ok',detail from actions where id=131",
             "owner settlement borrowed a worker finish"),
            (after,"insert into actions select 135,'enterprise-02','queue.finish_receipt',?,ts,actor,?,null "
                   "from actions where id=134","owner settlement borrowed a worker finish",
             intent["receipt_target"],intent["receipt_digest"]),
            (after,"update actions set actor='operator' where kind='queue.paired_settled'","owner settlement lacks prior retirement and hold"),
            (after,"insert into actions select * from actions where kind='goal.drive'","worker loss changed original approval or execution"),
            (before,"update api_tokens set user_id='requester'","lost or changed original worker credential"),
            (after,"insert into api_tokens select 'replacement',org_id,name,role,null,null from api_tokens",
             "lost or changed original worker credential"),
            (after,"update api_tokens set revoked_at=null","owner settlement lacks prior retirement and hold")):
            db.execute("savepoint changed")
            db.execute(sql,params)
            reject(reason,assessor.preterminal_rows,primary,before,after,current,paired_run,loss,intent)
            db.execute("rollback to changed")
            db.execute("release changed")
        for sql,reason in (("delete from actions where kind='goal.receiver_scope'","paired request lacks an original queue reservation"),
                           ("delete from member_scopes","pre-terminal admission changed"),
                           ("update member_scopes set set_by='other' where user_id='second-reader'","pre-terminal admission changed"),
                           ("delete from project_repos where repo in (select subject from member_scopes where user_id='second-reader')",
                            "pre-terminal admission changed"),
                           ("update project_repos set project_id='other'","pre-terminal admission changed"),
                           ("insert into actions select 132,org_id,'repo.scope_changed',subject,'2026-01-01T00:00:09.000Z',"
                            "'service:tenancy','recorded','{}' from member_scopes where user_id='second-reader'",
                            "pre-terminal admission changed"),
                           ("insert into actions select 132,org_id,kind,target,ts,actor,result,detail from actions where id=41",
                            "pre-terminal admission changed"),
                           ("insert into actions select 132,org_id,kind,target,ts,actor,result,detail from actions where id=42",
                            "pre-terminal admission changed"),
                           ("update actions set id=100 where kind='queue.stage'","pre-terminal loss lacks the original admission and plan"),
                           ("update actions set detail='{}' where kind='queue.stage'","pre-terminal loss lacks the original admission and plan"),
                           ("insert into actions select * from actions where kind='goal.plan'","pre-terminal loss lacks the original admission and plan"),
                           ("delete from queue_operation_keys","pre-terminal loss lacks the original admission and plan")):
            before.execute("savepoint changed")
            before.execute(sql)
            reject(reason,assessor.preterminal_authority,before,req,assignment)
            before.execute("rollback to changed")
            before.execute("release changed")
        for name in ("loss.before.sqlite","loss.sqlite","loss.json","loss.expiry.sqlite","loss.expiry.json"):
            (root/("worker.json."+name)).unlink()
        (root/"worker-readback.log").write_bytes(original_log)

# A signed finish intent survives a lost response. Only the exact committed
# result and its operation receipt qualify. The cryptographic check is separate.
def check_finish_intent():
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.executescript("create table queue_items(org_id text,id text,state text,attempts integer,lease_epoch integer,finished_at text,result text);"
                     "create table actions(id integer,org_id text,kind text,target text,ts text,actor text,result text,detail text);")
    program, consent = structural_program_sha, "d"*64
    proof = dict(worker["completion_proof"], program_sha256=program, consent_sha256=consent)
    actual = dict(worker, program_sha256=program, completion_proof=proof)
    controls = {k:actual[k] for k in ("lease_status","dispatch_heartbeat_status","lease_replay_status","revoked_lease_status")}
    read = dict(merge_report_sha256=merge_sha)
    intent = dict(schema="loki.enterprise-worker-finish-intent/1",scope="offline_local_worker",admission_sha256=admission_sha,
                  worker_signer_sha256=actual["signer_sha256"],receipt_target="a"*64,receipt_digest="b"*64,
                  program_sha256=program,consent_sha256=consent,result=result,readback=read,controls=controls)
    actual["intent_sha256"] = captured("worker.json.intent.json",intent)
    reason = "queue did not retain the exact committed finish"
    finished = "2026-01-01T00:00:09.000Z"
    service = "service:offline-merge-worker@" + link["org"]
    reject(reason,assessor.terminal_intent_proof,db,actual,read)
    db.execute("insert into queue_items values (?,?,'done',0,1,?,?)",
               (link["org"],link["queue_item_id"],finished,assessor.encoded(result).decode()))
    reject(reason,assessor.terminal_intent_proof,db,actual,read)
    db.execute("insert into actions (org_id,kind,target,ts,actor,result) values (?,'queue.finish_receipt',?,?,?,?)",
               (link["org"],intent["receipt_target"],finished,service,intent["receipt_digest"]))
    assert assessor.terminal_intent_proof(db,actual,read) == actual["intent_sha256"]
    no_output = {k:v for k,v in actual.items() if k != "output_sha256"}
    reject("missing paired worker output identity",assessor.terminal_intent_proof,db,no_output,read)
    legacy = {k:v for k,v in no_output.items() if k != "receiver_sha256"}
    unpaired_result = {k:result[k] for k in ("merge_sha256","artifact_sha256","merge_commit","claim_sha256")}
    assert assessor.committed_worker_result(legacy) == unpaired_result
    db.execute("savepoint unpaired_finish")
    try:
        unpaired_text = assessor.encoded(unpaired_result).decode()
        db.execute("update queue_items set result=?",(unpaired_text,))
        legacy["completion_proof"] = dict(proof,result_sha256=assessor.sha(unpaired_text.encode()))
        legacy["intent_sha256"] = captured("worker.json.intent.json",dict(intent,result=unpaired_result))
        assert assessor.terminal_intent_proof(db,legacy,read) == legacy["intent_sha256"]
    finally:
        db.execute("rollback to unpaired_finish")
        db.execute("release unpaired_finish")
        captured("worker.json.intent.json",intent)
    bad = "finish intent differs from the accepted work"
    reject(bad,assessor.terminal_intent_proof,db,dict(actual,terminal_reconciled=True),read)
    for changed in (dict(controls=dict(controls,lease_status=401)),dict(program_sha256="f"*64),dict(consent_sha256="a"*64),
                    dict(result=dict(result,output_sha256="e"*64))):
        other = captured("worker.json.intent.json",dict(intent,**changed))
        reject(bad,assessor.terminal_intent_proof,db,dict(actual,intent_sha256=other),read)
    captured("worker.json.intent.json",intent)

    def refuses_control(label, row=actual):
        try:
            assessor.worker_controls_proof(db,row)
        except assessor.LinkError:
            return
        raise AssertionError("accepted invalid worker controls: " + label)

    terminal = dict(receipt_target=intent["receipt_target"], receipt_digest=intent["receipt_digest"],
                    finished_at=finished, terminal_result_sha256=proof["result_sha256"])
    counts = dict(leases=1, claim=1, starts=1, resumes=1, drives=2, outputs=1, completions=1, finish_receipts=1)
    pending_counts = dict(counts, completions=0, finish_receipts=0)
    precommit = dict(hub_reopened=True, original_worker=True, intent_sha256=actual["intent_sha256"],
                     server_guard=dict(missing_status=409, missing_seal_status=409, changed_intent_status=409, replaced_receiver_status=409, preflight_calls=1),
                     preclaim_poll_refused=True, partial_expiry_retained=True, replacement_token_refused=True,
                     invalid_intent_refused=True, expired_without_intent=dict(held_cause="unknown_act", lease_epoch=1,
                      replacement_status=200, replacement_item=None, unhold_status=409),
                     writes_before=pending_counts, writes_after=pending_counts)
    paired = dict(reopened=True, item_id=actual["item_id"], receiver_sha256=receiver_hash, receiver_head=receiver_head,
                  integrated_head=output_run["integrated_head"], composite_sha256=output_run["composite_sha256"],
                  output_sha256=worker["output_sha256"], result_sha256=proof["result_sha256"],
                  missing_output_finish_status=409, missing_output_terminal_readback="reconcile",
                  missing_output_replay_status=409, changed_head_replay_status=409,
                  writes_before=counts, writes_after=counts)
    observed = dict(schema="loki.enterprise-worker-controls/1", scope="offline_local_worker", signature=fake_signature,
                    intent_sha256=actual["intent_sha256"], worker_signer_sha256=actual["signer_sha256"],
                    item_id=actual["item_id"], lease_epoch=1, **terminal,
                    finish=dict(status=200,item_id=actual["item_id"],state="done",result_sha256=proof["result_sha256"],response_sha256="1"*64),
                    replay=dict(status=200,replayed=True,response_sha256="2"*64),
                    no_work=dict(status=200,item=None,response_sha256="3"*64),
                    revoked=dict(status=401,response_sha256="4"*64),
                    lost_finish_readback=dict(terminal,finish_attempts_before_readback=1), paired_lost_finish=paired,
                    paired_precommit=precommit, detached_pending=dict(state="reconcile",item_id=actual["item_id"]))
    effect = dict(owner=actual["worker"],goal=dict(
        assignment_sha256=output["assignment_sha256"],watch_id=output["watch_id"],result_sha256=proof["result_sha256"],
        receipt_target=terminal["receipt_target"],receipt_digest=terminal["receipt_digest"]))
    event = "insert into actions (id,org_id,target,ts,actor,kind,result,detail) values (?,?,?,?,?,?,?,?)"
    def action(id, second, kind, status, detail, org=link["org"], item=link["queue_item_id"], actor=service):
        db.execute(event,(id,org,item,f"2026-01-01T00:00:{second:02}.000Z",actor,kind,status,assessor.encoded(detail).decode()))
    action(1,1,"queue.lease","ok",{})
    action(2,1,"goal.worker_claim","bound",{})
    action(9,2,"goal.start","ok",{},actor="owner")
    action(10,3,"goal.drive","ok",dict(accepted_action=9,watch_id=start["watch_id"],assignment_sha256=start["assignment_sha256"]))
    action(19,6,"goal.resume","ok",{},actor="owner")
    action(20,7,"goal.drive","ok",dict(accepted_action=19,watch_id=start["resume_watch_id"],assignment_sha256=start["assignment_sha256"]))
    action(30,8,"goal.output","recorded",output)
    action(45,9,"goal.output","recorded",output,org="enterprise-02")
    sidecar = "worker.json.controls.json"
    digest_observed = lambda value: assessor.sha((json.dumps(value) + "\n").encode())
    refuses_control("no sidecar despite identical worker status claims",dict(actual,controls_sha256=digest_observed(observed)))
    sealed = captured(sidecar,observed)
    reported = dict(actual,controls_sha256=sealed)
    refuses_control("no terminal queue.complete audit",reported)
    action(40,9,"queue.complete","done",effect)
    assert assessor.worker_controls_proof(db,reported) == sealed
    # Independent owner readback begins only after this worker loses its
    # credential. Matching marker and sidecar hashes do not establish a commit.
    db.execute("savepoint detached")
    leg_stamps = ["merge.started","merge.finished","worker-readback.started","worker-readback.finished"]
    original_stamps = {key:(root/key).read_bytes() if (root/key).exists() else None for key in leg_stamps}
    try:
        start_ns = int(assessor.recovery_instant(finished).timestamp()) * 10**9
        for i,key in enumerate(leg_stamps):
            save(key,f"{start_ns + (i*2 - 1)*10**9} {i+1}")
        db.execute("alter table queue_items add column lease_owner text")
        db.execute("alter table queue_items add column lease_actor text")
        db.execute("create table api_tokens(id text,org_id text,name text,role text,revoked_at text,user_id text)")
        org, item, name = actual["org"], actual["item_id"], actual["worker"]
        when = "2026-01-01T00:00:10.000Z"
        db.execute("insert into api_tokens values ('original',?,?,'worker',?,null)",(org,name,when))
        db.execute("update queue_items set lease_owner=?,lease_actor=?",(name,"worker:"+assessor.sha((org+":original").encode())))
        db.execute("update actions set id=41 where kind='queue.finish_receipt'")
        action(42,10,"goal.worker_retired","revoked",dict(worker=name,lease_epoch=1),actor="owner")
        committed = dict(state="committed",item_id=item,org=org,repo=actual["repo"],lease_epoch=1,finished_at=finished,
            intent_sha256=actual["intent_sha256"],result_sha256=proof["result_sha256"],receiver_sha256=receiver_hash,
            output_sha256=worker["output_sha256"],program_sha256=program,consent_sha256=consent,
            receipt_target=intent["receipt_target"],receipt_digest=intent["receipt_digest"],counts=counts)
        unknown = observed["detached_pending"]
        later = dict(schema="loki.enterprise-paired-detached/1",scope="offline_local_worker",item_id=item,org=org,repo=actual["repo"],
            worker_report_sha256=captured("worker.json",reported),worker_keys_absent=True,original_credential_revoked=True,
            retirement_audit_id=42,revoked_at=when,committed=committed,pending=unknown,missing_finish=unknown,
            unscoped_omitted=True,counts_after=counts)
        def keep_detached(value):
            sha = captured("worker.json.detached.json",value)
            mark("worker-readback.log","ENTERPRISE_DETACHED_READBACK",dict(sha256=sha,worker_keys_absent=True,counts_unchanged=True))
            return sha
        pin = keep_detached(later)
        assert assessor.detached_worker_proof(db,reported)==pin
        check_preterminal_loss(db,reported,intent)
        # Even agreeing audit, token and detached claims cannot move
        # retirement to after the original worker has already exited.
        db.execute("savepoint late_retirement")
        late = "2026-01-01T00:00:13.000Z"
        db.execute("update api_tokens set revoked_at=?", (late,))
        db.execute("update actions set ts=? where kind='goal.worker_retired'", (late,))
        keep_detached(dict(later,revoked_at=late))
        reject("worker retirement must precede detached readback in this run",assessor.detached_worker_proof,db,reported)
        db.execute("rollback to late_retirement")
        db.execute("release late_retirement")
        keep_detached(later)
        save("worker-readback.started",f"{start_ns + 3*10**9} 1")
        reject("worker retirement must precede detached readback in this run",assessor.detached_worker_proof,db,reported)
        save("worker-readback.started",f"{start_ns + 3*10**9} 3")
        for mutation in (dict(missing_finish=committed),dict(pending=committed),dict(worker_keys_absent=False),
                dict(counts_after=dict(counts,drives=3)),dict(unscoped_omitted=False),dict(retirement_audit_id=True),
                dict(committed=dict(committed,lease_epoch=True)),dict(committed=dict(committed,receiver_sha256="e"*64)),
                dict(committed=dict(committed,output_sha256="f"*64))):
            keep_detached(dict(later,**mutation))
            reject("detached owner readback differs from the retained work",assessor.detached_worker_proof,db,reported)
        keep_detached(later)
        for stmt in ("update api_tokens set id='same-name-replacement'", "update api_tokens set revoked_at=null",
                     "update api_tokens set user_id='requester'",
                     "insert into api_tokens select 'replacement',org_id,name,role,null,null from api_tokens",
                     "delete from actions where kind='queue.finish_receipt'",
                     "update actions set actor='other' where kind='goal.worker_retired'",
                     "update actions set id=40 where kind='goal.worker_retired'"):
            db.execute("savepoint changed_lease")
            db.execute(stmt)
            reject("original worker retirement or committed receipt not corroborated",assessor.detached_worker_proof,db,reported)
            db.execute("rollback to changed_lease")
            db.execute("release changed_lease")
        (root/"worker.json.detached.json").unlink()
        (root/"worker.json").unlink()
    finally:
        for key,raw in original_stamps.items():
            if raw is None: (root/key).unlink(missing_ok=True)
            else: (root/key).write_bytes(raw)
        db.execute("rollback to detached")
        db.execute("release detached")
    refuses_control("wrong sidecar pin",dict(reported,controls_sha256="e"*64))
    refuses_control("claimed status lacks matching HTTP observation",dict(reported,finish_status=401))
    for label, edit in (
        ("wrong owner intent",dict(intent_sha256="e"*64)),
        ("wrong worker key",dict(worker_signer_sha256="e"*64)),
        ("coherent but wrong receipt digest",dict(receipt_digest="e"*64,lost_finish_readback=dict(observed["lost_finish_readback"],receipt_digest="e"*64))),
        ("missing readback",dict(lost_finish_readback=None)),
        ("two readbacks",dict(lost_finish_readback=[observed["lost_finish_readback"]]*2)),
        ("two finish calls before readback",dict(lost_finish_readback=dict(observed["lost_finish_readback"],finish_attempts_before_readback=2))),
        ("boolean finish count",dict(lost_finish_readback=dict(observed["lost_finish_readback"],finish_attempts_before_readback=True))),
        ("missing precommit restart",dict(paired_precommit=None)),
        ("substituted intent",dict(paired_precommit=dict(precommit,intent_sha256="7"*64))),
        ("invalid intent accepted",dict(paired_precommit=dict(precommit,invalid_intent_refused=False))),
        ("unfenced preclaim poll",dict(paired_precommit=dict(precommit,preclaim_poll_refused=False))),
        ("unretained partial expiry",dict(paired_precommit=dict(precommit,partial_expiry_retained=False))),
        ("replacement took original assignment",dict(paired_precommit=dict(precommit,replacement_token_refused=False))),
        ("missing server preflight",dict(paired_precommit=dict(precommit,server_guard=None))),
        ("multiple server effects",dict(paired_precommit=dict(precommit,server_guard=dict(precommit["server_guard"],preflight_calls=2)))),
        ("server accepted missing seal",dict(paired_precommit=dict(precommit,server_guard=dict(precommit["server_guard"],missing_seal_status=200)))),
        ("server accepted stale receiver",dict(paired_precommit=dict(precommit,server_guard=dict(precommit["server_guard"],replaced_receiver_status=200)))),
        ("worker changed",dict(paired_precommit=dict(precommit,original_worker=False))),
        ("expired item dispatched",dict(paired_precommit=dict(precommit,expired_without_intent=dict(
            precommit["expired_without_intent"],replacement_item=actual["item_id"])))),
        ("identical premature completions",dict(paired_precommit=dict(precommit,writes_before=counts,writes_after=counts))),
        ("missing paired readback",dict(paired_lost_finish=None)),
        ("unconfirmed paired integrated head",dict(paired_lost_finish=dict(paired,integrated_head="e"*40))),
        ("missing changed-head refusal",dict(paired_lost_finish=dict(paired,changed_head_replay_status=200))),
        ("duplicated drive",dict(paired_lost_finish=dict(paired,writes_after=dict(counts,drives=3)))),
        ("wrong terminal result in first response",dict(finish=dict(observed["finish"],result_sha256="e"*64))),
        ("copied first response offered as replay",dict(replay=dict(observed["replay"],response_sha256=observed["finish"]["response_sha256"]))),
    ):
        altered = captured(sidecar,dict(observed,**edit))
        refuses_control(label,dict(actual,controls_sha256=altered))
    captured(sidecar,observed)
    db.execute("update actions set actor='owner' where kind='queue.complete'")
    refuses_control("another actor performed the terminal write",reported)
    db.execute("update actions set actor=? where kind='queue.complete'",(service,))
    action(41,9,"queue.complete","done",effect)
    refuses_control("two terminal effects",reported)
    db.execute("delete from actions where id=41")
    db.execute("savepoint missing_paired_output")
    db.execute("delete from actions where id=30")
    refuses_control("the signed control cannot replace its original output action",reported)
    db.execute("rollback to missing_paired_output")
    db.execute("release missing_paired_output")
    run = output_run
    assert assessor.worker_output_proof(db,reported,run) == assessor.sha(assessor.encoded(output))
    reject("worker and approved receiver disagree",assessor.worker_output_proof,db,reported,dict(run,receiver_sha256="0"*64))

    sequence_error = "missing or duplicate worker execution"
    output_error = "worker output differs from the approved program or committed result"
    for expected_error, statement in (
        (sequence_error,"delete from actions where id=30"),
        (sequence_error,"delete from actions where id=20"),
        (sequence_error,"insert into actions select * from actions where id=30"),
        (sequence_error,"update actions set id=15 where id=30"),
        (sequence_error,"update actions set actor='service:unrelated-worker@enterprise-01' where id=30"),
        (sequence_error,"update actions set org_id='enterprise-02' where id=30"),
        (sequence_error,"update actions set target='other-item' where id=30"),
        (output_error,"update actions set ts='2026-01-01T00:00:06.000Z' where id=30"),
        (output_error,"update actions set ts='2026-01-01T00:00:10.000Z' where id=40"),
    ):
        db.execute("savepoint changed_output")
        db.execute(statement)
        reject(expected_error,assessor.worker_output_proof,db,reported,run)
        db.execute("rollback to changed_output")
        db.execute("release changed_output")
    for field, value in (("integrated_head","a"*40),("composite_sha256","b"*64),("plan_revision","c"*64)):
        db.execute("update actions set detail=? where id=30",(assessor.encoded(dict(output,**{field:value})).decode(),))
        reject(output_error,assessor.worker_output_proof,db,reported,run)
    changed_head = ("b" if output["integrated_head"].startswith("a") else "a") + output["integrated_head"][1:]
    db.execute("update actions set detail=? where id=30",(assessor.encoded(dict(output,integrated_head=changed_head)).decode(),))
    reject(output_error,assessor.worker_output_proof,db,reported,run)
    reject("output differs from signed worker finish intent",assessor.worker_output_proof,db,reported,
           dict(run,integrated_head=changed_head))
    db.execute("update actions set detail=? where id=30",(json.dumps(output),))
    reject("output differs from signed worker finish intent",assessor.worker_output_proof,db,reported,run)
    db.execute("update actions set detail=? where id=30",(assessor.encoded(output).decode(),))
    assert assessor.worker_output_proof(db,reported,run) == worker["output_sha256"]
    forged_watch = "rq-20260101000006-ffffff12"
    forged_claim = "e"*64
    db.execute("update actions set detail=? where id=30",(assessor.encoded(dict(output,claim_sha256=forged_claim)).decode(),))
    reject(output_error,assessor.worker_output_proof,db,dict(reported,claim_sha256=forged_claim),run)
    reject(output_error,assessor.worker_output_proof,db,dict(reported,claim_sha256=forged_claim),
           dict(run,worker_claim_sha256=forged_claim))
    db.execute("update actions set detail=? where id=20",(assessor.encoded(
        dict(accepted_action=19,watch_id=forged_watch,assignment_sha256=start["assignment_sha256"])).decode(),))
    db.execute("update actions set detail=? where id=30",(assessor.encoded(dict(output,watch_id=forged_watch,claim_sha256=forged_claim)).decode(),))
    db.execute("update actions set detail=? where id=40",(assessor.encoded(dict(effect,goal=dict(effect["goal"],watch_id=forged_watch))).decode(),))
    reject(output_error,assessor.worker_output_proof,db,dict(reported,claim_sha256=forged_claim),run)
    db.execute("delete from actions where id is not null")
    db.execute("insert into actions select * from actions")
    reject(reason,assessor.terminal_intent_proof,db,actual,read)
    (root / sidecar).unlink()
    db.close()
check_finish_intent()

# Exercise the whole structural writer check with two signed-record shapes.
# Cryptographic verification is a separate check on the real fixture sidecar.
def check_writer_rehearsal():
    import base64, io, tarfile
    h = lambda value: assessor.sha(assessor.encoded(value))
    at = lambda second,ms=0: f"2026-01-01T00:00:{second:02}.{ms:03}Z"
    ship = lambda n: f"ship-20260101T000000Z-{n:06x}"
    repos = [(".", "writer-demo/api"), ("fulfillment", "writer-demo/fulfillment")]
    members = [dict(alias=a,host="github.com",repo=r,base_ref="refs/heads/main",base_sha=str(i)*40,start_sha=str(i)*40)
               for i,(a,r) in enumerate(repos,1)]
    heads = ["4"*40,"5"*40]
    scope = h(["loki.goal.writers/1",[list(m.values()) for m in members]])
    heads_pin = h(["loki.goal.writer-heads/1",[[a,r,c] for (a,r),c in zip(repos,heads)]])
    goal = assessor.sha(b"Restore successful order dispatch.")
    program, request = goal[:16], "req-cb3db205-878f-4a80-a797-cce1752b101a"
    item = "q-cb3db205-878f-4a80-a797-cce1752b101a"
    observer = dict(public_key="1"*64,max_age_s=120,min_samples=2,target="orders",environment="staging")
    requested = dict(goal_sha256=goal,request_ref=request,owner="ada",metric="order_errors",
                     baseline=1,direction="decrease",target=0,window_seconds=1)
    agreed = dict(requested,observer=observer)
    expectation = h(agreed)
    joint = b"synthetic integration assertion\n"
    workspace = dict(revision="2"*64,goal_verdict="VERIFIED",pull_requests=False,
        members=[dict(id=r,key=a,base=m["base_sha"],head=c) for (a,r),m,c in zip(repos,members,heads)],
        proof=dict(assertion="order and fulfillment ready",script_sha256=assessor.sha(joint),essential=[r for _,r in repos]),observations=[])
    for phase,without in [("base",None),("final",None),*(("without",r) for _,r in repos)]:
        red = phase != "final"
        body = dict(phase=phase,exit=1 if red else 0,result="assertion" if red else "pass",
                    commits={m["id"]:m["base"] if phase == "base" or m["id"] == without else m["head"] for m in workspace["members"]},
                    output_sha256=h([("FAIL" if red else "PASS")+" order and fulfillment ready\n",""]))
        if without:
            body["without"] = without
        workspace["observations"].append(body)
    order = [a for a,_ in repos]
    composite = dict(schema="loki.v10.program-composite/1",verdict="VERIFIED",run_id="prog-"+program,goal_sha256=goal,
        expectation_sha256=expectation,goal_context=dict(workspace_sha256=scope,approved_revision="a"*64,hub_plan_sha256="b"*64,
        workspace_approval=dict(revision=workspace["revision"],members=members)), workspace=workspace,
        steps=[dict(name=a,origin=r,head=c,base="main",branch="loki/prog-"+program,label="VERIFIED",
                    proofs=[dict(verdict="VERIFIED",phase=None,receipt_sha256="c"*64)]) for (a,r),c in zip(repos,heads)],
        rollback_order=order[::-1],composite_sha256="d"*64)
    composite_text = assessor.encoded(composite).decode()
    org, invocation, primary = "acme", request[4:], repos[0][1]
    brief, work_id, trace = "Restore successful order dispatch.", "chg-a1b2", "1"*32
    # The checkout the Hub bound at intake, at the lease and at both physical starts.
    checkout, workspace_checkout, physical = "3"*64, "4"*64, "8"*64
    intake_pin = h(["loki.goal.intake-checkout/1",org,primary,invocation,checkout,physical])
    request_text = assessor.encoded(dict(via="start",brief=brief,provider="claude",model="sonnet",
        local_goal=dict(project="orders",agreement=requested,invocation=invocation,checkout_binding_sha256=intake_pin,workspace_sha256=scope),by="ada")).decode()
    original = dict(org=org,repo=primary,project="orders",item=item,requester="ada",invocation=invocation,
        change="brief:"+assessor.sha((primary+"\n"+brief).encode())[:16],trace_id=trace,request_sha256=assessor.sha(request_text.encode()),
        goal_sha256=goal,expectation_sha256=expectation,lease_epoch=1)
    def start_receipt(principal, body):
        return dict(digest=assessor.sha(("hub-retry:"+h([None,"rq-ui-"+h([principal,invocation])])).encode()),
                    start_receipt=assessor.encoded(body).decode())
    operator_receipt = start_receipt([org,"ada"],dict(mode="queued",state="accepted",repo=primary,item_id=item,work_id=work_id))
    worker_actor, lease_actor, dedupe_key = "service:first@acme", "worker:"+"9"*64, "local-goal:"+"a"*64
    admission = h([original,operator_receipt["start_receipt"],dedupe_key,checkout,physical,"claude","sonnet"])
    heartbeat = dict(id=10,actor=worker_actor,ts=at(2),
        detail=assessor.encoded(dict(owner="first",stage="local goal claim",lease_epoch=1)).decode())
    claim_pin = h(["local_goal_worker",admission,heartbeat,lease_actor,at(2)])
    lease_key = h([lease_actor,h(["loki.local-goal/1","lease",primary,item])])
    lease = dict(
        issued=dict(id=9,ts=at(2),actor=worker_actor,org_id=org,kind="queue.lease_receipt",target=lease_key,result="leased",
                    detail=assessor.encoded(dict(item_id=item,lease_epoch=1)).decode()),
        stage=dict(heartbeat,org_id=org,kind="queue.stage",target=item,result="local goal claim"),
        checkout=dict(digest=h(["loki.goal.lease.checkout/1",lease_key]),start_receipt=assessor.encoded(dict(
            lease_receipt=lease_key,item_id=item,lease_epoch=1,checkout_sha256=checkout,checkout_identity_sha256=physical,
            workspace_checkout_sha256=workspace_checkout,request_sha256=original["request_sha256"])).decode()))
    original.update(worker_claim_sha256=claim_pin,workspace_sha256=scope)
    output = dict(assignment_sha256=h(original),watch_id="rq-20260101000006-abcdef13",claim_sha256=claim_pin,
                  plan_revision="a"*64,hub_plan_sha256="b"*64,integrated_head=heads[0],
                  composite_sha256=assessor.sha(composite_text.encode()),workspace_sha256=scope,heads_sha256=heads_pin)
    terminal_result = h(output)
    terminal_pin = {k:output[k] for k in ("assignment_sha256","workspace_sha256","heads_sha256","composite_sha256")}
    terminal = h(["loki.goal.writer-terminal/1",terminal_pin,item,terminal_result])
    row = dict(schema="loki.fixture.writer-rehearsal/1",scope="offline_fixture",goal_sha256=goal,program=program,target="orders",
               rc=0,fail_count=0,interrupted=False,
        terminal="owner_settled",request_ref=request,trace_id="1"*32,item_id=item,members=members,output=output,
        assignment_sha256=output["assignment_sha256"],workspace_sha256=scope,heads_sha256=heads_pin,expectation_sha256=expectation,
        terminal_result_sha256=terminal_result,writer_terminal_sha256=terminal,composite_sha256=composite["composite_sha256"],stages=[],
        holds=[dict(control="target_missing",environment="preview",status=200),dict(control="preview_missing",environment="staging",status=200)])
    setups = [[dict(name="orders",provider="rehearsal",health_path="/health",environments=["preview","staging","production"],
                    url={e:f"http://127.0.0.1:3111/{i}/{e}" for e in ("preview","staging","production")})] for i in range(2)]
    configuration = h(setups)
    approval = h(["loki.writer.local-approval/1","acme",item,program,"orders",row["assignment_sha256"],scope,heads_pin,
                  row["composite_sha256"],terminal,expectation,configuration])
    rules = {"payment":'{"schema":"loki.fixture.payment/1","refund":"settled_minor","maximum_refunds":1,"reconcile":"expected_minor"}',
             "fulfillment":'{"schema":"loki.fixture.fulfillment/1","on_cancel":"cancelled","on_paid":"shipped","maximum_shipments":1,"fence":"pending_cancellation"}'}
    def fixture_archive(head, name):
        data = io.BytesIO()
        with tarfile.open(fileobj=data,mode="w",format=tarfile.PAX_FORMAT,pax_headers={"comment":head}) as archive:
            file = tarfile.TarInfo(name)
            body = (rules["payment" if name == "order.txt" else "fulfillment"]+"\n").encode()
            file.size = len(body)
            archive.addfile(file,io.BytesIO(body))
            if name == "order.txt":
                proof = tarfile.TarInfo("joint.sh")
                proof.size = len(joint)
                archive.addfile(proof,io.BytesIO(joint))
        return data.getvalue()
    archive_payloads = [fixture_archive(head,name) for head,name in zip(heads,("order.txt","fulfillment.txt"))]
    for script_sha in (None, assessor.sha(b"another integration assertion")):
        assert not assessor.served_archive(base64.b64encode(archive_payloads[0]).decode(),
            assessor.sha(archive_payloads[0]),heads[0],"order.txt",(rules["payment"]+"\n").encode(),script_sha)
    approved = [dict(m,head=head,tree=str(6+i)*40,archive_sha256=assessor.sha(archive_payloads[i]))
                for i,(m,head) in enumerate(zip(members,heads))]
    protected = assessor.encoded(dict(schema="loki.protected-writers/1",
        **{k:row[k] for k in ("assignment_sha256","workspace_sha256","heads_sha256","writer_terminal_sha256","composite_sha256")},
        approval_sha256=approval,members=approved))
    row["protected_sha256"] = assessor.sha(protected)
    assignment = row["assignment_sha256"]
    first_watch = "rq-20260101000003-abcdef12"
    first = dict(assignment_sha256=assignment,request_ref=invocation,goal_sha256=goal,checkout_sha256=checkout,
        watch_id=first_watch,provider="claude",model="sonnet",workspace_checkout_sha256=workspace_checkout)
    decision = dict(request_ref=invocation,revision=output["plan_revision"],outcome_id=expectation,assignment_sha256=assignment)
    def accepted(action, watch):
        return dict(accepted_action=action,watch_id=watch,assignment_sha256=assignment)
    def intake_action(i,second,actor,kind,result,detail):
        return dict(id=i,ts=at(second),actor=actor,org_id=org,kind=kind,
            target="program-"+program if kind=="goal.plan" else item,result=result,detail=assessor.encoded(detail).decode())
    intake = dict(queue=dict(id=item,org_id=org,repo=primary,kind="goal",ref=original["change"],change_id=work_id,trace_id=trace,
        request=request_text,created_at=at(1),leased_at=at(2),finished_at=at(8),lease_owner="first",lease_epoch=1,
        attempts=0,state="done",result=assessor.encoded(output).decode(),lease_actor=lease_actor,dedupe_key=dedupe_key),
        operator_receipt=operator_receipt,lease=lease,
        owner_receipt=start_receipt(["owner"],dict(mode="local",state="accepted",goal_assignment=original,goal_expectation=agreed,
            goal_request=dict(request_ref=invocation,owner="owner",goal_sha256=goal,checkout_sha256=checkout,
                assignment=dict(owner="ada",request_ref=request,expectation_sha256=expectation,assignment_sha256=assignment,workspace_sha256=scope)))),
        actions=[
            intake_action(11,2,worker_actor,"goal.worker_claim","bound",dict(scope="local_goal_worker",**original,
                admission_sha256=admission,worker="first",checkout_sha256=checkout,provider="claude",model="sonnet",scope_revision=2)),
            intake_action(12,3,"owner","goal.start","ok",first),
            intake_action(13,3,worker_actor,"goal.drive","ok",accepted(12,first_watch)),
            intake_action(14,4,"owner","goal.plan","ok",dict(decision=decision,operator="ada",checkout_sha256=checkout,item=item,goal_sha256=goal)),
            intake_action(15,5,"owner","goal.resume","ok",dict(first,watch_id=output["watch_id"],approval_action=14,
                plan_revision=output["plan_revision"],hub_plan_sha256=output["hub_plan_sha256"])),
            intake_action(16,5,worker_actor,"goal.drive","ok",accepted(15,output["watch_id"])),
            intake_action(17,6,worker_actor,"goal.output","recorded",output),
            intake_action(18,7,"owner","queue.hold","held",dict(cause="unknown_act",transition="cancel")),
            intake_action(19,8,"owner","queue.goal_settled","settled",dict(assignment_sha256=assignment,review_sha256="6"*64,
                result_sha256=terminal_result,worker="first",lease_epoch=1,anchor=18)),
        ])
    operation_of = lambda stage: h(["loki.writer.rehearsal/1",org,item,assignment,"orders",stage])
    owner_sql = dict(schema="loki.fixture.writer-owner-sql/1",org=org,intake=intake,
        fence=dict(digest=h(["loki.writer.protected/1",org,item,assignment]),
                   start_receipt=assessor.encoded(dict(target="orders",preview=operation_of("preview"),
                       protected_sha256=row["protected_sha256"])).decode()),stages=[])
    planned_steps = [dict(service=repo,commit=head) for (_,repo),head in zip(repos,heads)]
    served = []
    log = {r:[] for _,r in repos}
    def entry(repo, number, time, kind, environment, data, commit=None, actor="owner"):
        stamp = at(time).replace(".000Z","Z") if kind == "deploy" else at(time)
        log[repo].append(dict(v=1,id=ship(number),at=stamp,kind=kind,target="orders",environment=environment,by=actor,commit=commit,data=data))
    main = repos[0][1]
    for v,e in enumerate(("preview","staging"),1):
        second,number = v*10,v*3-2
        operation = operation_of(e)
        stage_scope = dict(target="orders",environment=e,assignment_sha256=assignment,workspace_sha256=scope,
                           heads_sha256=heads_pin,composite_sha256=row["composite_sha256"],protected_sha256=row["protected_sha256"])
        binding = h([operation,stage_scope,output["composite_sha256"],terminal_result,configuration,planned_steps])
        review_key = h(["loki.writer.review/1",operation])
        review_record = dict(host="github.com",steps_sha256=h([e,planned_steps]))
        review = h(["loki.writer.review/1",operation,binding,review_record["host"],review_record["steps_sha256"]])
        retained_review = dict(digest=review_key,start_receipt=assessor.encoded(review_record).decode())
        stage = dict(environment=e,review_sha256=review,move_id=ship(number),protected_sha256=row["protected_sha256"],children=[],
                     reconciliation=dict(pending=200,owner_only=403,ordinary=409,wrong_move=409,stale_review=409,
                                         missing_group=409,reconciled=200,replayed=200,no_redeploy=True))
        pin = dict(program=program,writer_terminal_sha256=terminal,composite_sha256=row["composite_sha256"],
                   goal_sha256=goal,expectation_sha256=expectation,order=order,reverse=False,rehearsal=True,rolled_back=[],waits=None,
                   writer_protected_sha256=row["protected_sha256"],
                   writer_review_sha256=stage["review_sha256"],
                   writer_protected_members=[dict(step=m["alias"],tree=m["tree"],archive_sha256=m["archive_sha256"]) for m in approved])
        cohort, moved = [], []
        entry(main,number,second,"program",e,dict(pin,end="started",pid=1,ok=False,moved=[]))
        for i,((alias,repo),head) in enumerate(zip(repos,heads),1):
            child,setup = number+i,h(setups[i-1][0])
            stage["children"].append(dict(repo=repo,head=head,deploy_id=ship(child)))
            archive = dict(receipt_sha256=row["protected_sha256"],tree=approved[i-1]["tree"],archive_sha256=approved[i-1]["archive_sha256"])
            served.append(dict(repo=repo,deployment=ship(child),archive_base64=base64.b64encode(archive_payloads[i-1]).decode()))
            child_pin = dict(program_move=ship(number),rehearsal=True,target_sha256=setup,verified=True,
                             writer_protected=archive,
                             program_expectation={k:row[k] for k in ("goal_sha256","expectation_sha256","composite_sha256")})
            entry(repo,child,second+i,"deploy",e,dict(child_pin,end="started"),head)
            entry(repo,child,second+i,"deploy",e,dict(child_pin,end="accepted"),head)
            cohort.append(dict(name=alias,repository="github.com/"+repo,commit=head,deployment=ship(child),
                               installed_at=at(second+i).replace(".000Z","Z"),target_sha256=setup,writer_protected=archive))
            moved.append(dict(step=alias,ship=ship(child),end="accepted"))
            entry(main,number,second+i,"program",e,dict(pin,end="started",pid=1,ok=False,moved=moved[:]))
        entry(main,number,second+3,"program",e,dict(pin,ok=True,moved=moved))
        row["stages"].append(stage)
        stage_approval = dict(stage_scope,review_sha256=review)
        binding_fields = dict(binding=binding,review_sha256=review)
        def reservation(detail):
            return dict(digest=operation,start_receipt=assessor.encoded(detail).decode())
        def owner_action(i, when, kind, detail):
            return dict(id=100+v*10+i,ts=when,actor="owner",org_id=org,kind=kind,target=item,result=operation,
                        detail=assessor.encoded(detail).decode())
        reserved = owner_action(1,at(second-1),"goal.rehearsal_reserved",stage_approval)
        reconciled = owner_action(2,at(second+3,100),"goal.rehearsal_reconciled",dict(stage_approval,confirm_move=stage["move_id"]))
        completed = owner_action(3,at(second+3,100),"goal.rehearsal",dict(stage_approval,rehearsed=True,program=program,move_id=stage["move_id"]))
        owner_sql["stages"].append(dict(environment=e,
            pending=dict(reservation=reservation(binding_fields),review=retained_review,actions=[reserved]),
            committed=dict(reservation=reservation(dict(binding_fields,move_id=stage["move_id"],reconciled=True)),
                           review=retained_review,actions=[reserved,reconciled,completed])))
        row["holds"].extend(dict(control=name,environment=e,status=409) for name in
                           ("review_sha256_stale","heads_sha256_stale","composite_sha256_stale","protected_sha256_stale",
                            "member_target_removed","member_checkout_missing"))
    move, deployed = row["stages"][1]["move_id"], at(23)
    release = row["protected_sha256"]
    installation = h(["loki.installed-program/1",move,"orders","staging",cohort])
    site = dict(scope="rehearsal",repository="github.com/"+main,goal_sha256=goal,expectation_sha256=expectation,
                composite_sha256=row["composite_sha256"],release_sha256=release,installation_sha256=installation,
                move=move,target="orders",environment="staging",deployed_at=deployed,observer=observer["public_key"],max_age_s=120)
    boundary = h(["loki.outcome-boundary/1",*site.values()])
    observed = dict(scope="offline_fixture",metric="order_errors",window_seconds=1,target="orders",environment="staging",
        move_id=move,boundary_sha256=boundary,installation_sha256=installation,release_sha256=release,deployed_at=deployed,
        observer_sha256=h(observer),order_sha256=h(["loki.fixture.writer-order/1",request[4:],item]),
        order_b_sha256=h(["loki.fixture.writer-order-b/1",request[4:],item]),
        promotion=ship(10),effect=ship(11),
        controls=dict(wrong_actor=403,forged_actor=400,wrong_boundary=409,wrong_receipt=409,duplicate_window=200,delayed_window=409))
    sidecar = dict(schema="loki.fixture.writer-evidence/1",scope="offline_fixture",writer_public_key="2"*64,
                   observer_public_key=observer["public_key"],composite_text=composite_text,output_text=assessor.encoded(output).decode(),
                   protected_text=protected.decode(),served_archives=served,setups=setups,configuration_sha256=configuration,owner_sql=owner_sql)
    journal_pins = dict(scope="rehearsal",move=move,expectation_sha256=expectation,boundary_sha256=boundary,site=site)
    for generation,name,begin,n in [(1,"miss",24,7),(2,"recovery",27,9)]:
        value = 2-generation
        report = dict(schema="loki.outcome-window/1",boundary_sha256=boundary,generation=generation,started_at=at(begin),
            ended_at=at(begin+1),observed_at=at(begin+1),samples=2,value=value,complete=True)
        report_hash = h(list(report.values()))
        report["signature"] = "a"*128
        observed[name] = dict(record=ship(n),sha256=report_hash)
        sidecar[name] = dict(report=report,sha256=report_hash,samples_signature="b"*128,
            samples=[dict(at=at(begin,ms),healthy=True,generation=generation-1,
                          effect_sha256=None if value else effect_sha,
                          services=None if value else sidecar["service_ledger"]["reopened"]) for ms in (100,500)])
        effect = dict(journal_pins,act="outcome_window",sha256=report_hash,state="missed" if value else "met",
                      report=report,previous=None if value else ship(7))
        if not value:
            effect["repair_record"] = ship(8)
            effect["effect_record"] = ship(11)
        entry(main,n,begin+1,"journey","staging",effect,actor=None)
        if value:
            reference = "fixture-reset-order-dispatch"
            observed["repair"] = dict(record=ship(8),by="owner",reported_at=at(26),reference=reference)
            effect_identity = dict(order_sha256=observed["order_sha256"],protected_sha256=release,boundary_sha256=boundary,
                                   installation_sha256=installation,move_id=move)
            authorization = dict(miss=ship(7),miss_sha256=report_hash,record=ship(8),by="owner",reference=reference,reported_at=at(26))
            applied = at(26)
            e = dict(schema="loki.fixture.writer-order-effect/1",authority=authorization,applied_at=applied)
            effect_sha = h([e["schema"],*effect_identity.values(),*authorization.values(),applied])
            effect_base = dict(schema="loki.fixture.writer-order/1",**effect_identity)
            after = dict(effect_base,state="adjusted",generation=1,effect=e,effect_sha256=effect_sha)
            sidecar["order_effect"] = dict(before=dict(effect_base,state="held",generation=0,effect=None,effect_sha256=None),
                                          after=after,reopened=after)
            a,b = observed["order_sha256"],observed["order_b_sha256"]
            artifacts = [dict(role=role,repo=c["repo"],head=c["head"],archive_sha256=m["archive_sha256"],deploy_id=c["deploy_id"],contract=rules[role])
                         for role,c,m in zip(("payment","fulfillment"),row["stages"][1]["children"],approved)]
            scope_text = assessor.encoded([effect_base["schema"],*effect_identity.values(),
                                           dict(order_b_sha256=b,services=artifacts)]).decode()
            cancellation = h(["loki.fixture.writer-cancellation/1",scope_text])
            dispatches = [
                dict(order_sha256=a,attempt_sha256=h(["loki.fixture.dispatch/1",scope_text,a]),
                     result="refused",reason="pending_cancellation",occurrence=cancellation,acknowledged=0),
                dict(order_sha256=b,attempt_sha256=h(["loki.fixture.dispatch/1",scope_text,b]),
                     result="shipped",reason="paid",occurrence=None,acknowledged=None)]
            def pair(ack,correction,attempted=True):
                facts = [dict(schema="loki.fixture.writer-service/1",role=s["role"],**effect_identity,
                              order_b_sha256=b,artifact=s) for s in artifacts]
                pay = lambda ident,due,amount,count,refunded,adjustment,repair: dict(order_sha256=ident,
                    expected_minor=due,settled_minor=due,paid_minor=amount,refunds=count,refunded_minor=refunded,
                    adjustments=adjustment,repair_sha256=repair)
                facts[0]["rows"] = [pay(a,302,302 if correction else 301,1,302,correction,effect_sha if correction else None),
                                    pay(b,700,700,0,0,0,None)]
                facts[0]["cancellation"] = dict(id=cancellation,order_sha256=a,amount_minor=302,acknowledged=ack,attempts=1+ack)
                facts[1]["rows"] = [dict(order_sha256=a,status="cancelled" if ack else "ready",shipments=0),
                                    dict(order_sha256=b,status="shipped" if attempted else "ready",shipments=int(attempted))]
                facts[1]["dispatches"] = dispatches if attempted else []
                return facts
            actions = [dict(status=409,decision=dispatches[0]),dict(status=200,decision=dispatches[1])]
            sidecar["service_ledger"] = dict(interrupted=pair(0,0,False),pending=pair(0,0),before=pair(1,0),
                after=pair(1,1),reopened=pair(1,1),attempts=dict(pending=actions,resumed=actions,repaired=actions))
            for sample in sidecar["miss"]["samples"]:
                sample["services"] = sidecar["service_ledger"]["before"]
            subject = dict(activation=move,request_sha256=h(["loki.writer.request/1",request,goal,expectation]),
                           commit=heads[0],subject_sha256=a,serving_sha256=installation,
                           service_evidence_sha256=h(sidecar["miss"]["samples"]),
                           adjustment_sha256=h(["loki.writer.adjustment/1",a,301,302]))
            action = h(["loki.outcome-action/1",boundary,move,release,installation,ship(10),ship(7),report_hash,*subject.values()])
            act_scope = dict(scope="rehearsal",move=move,boundary_sha256=boundary)
            entry(main,10,25,"deliver","staging",dict(act="outcome_promotion",status="held",reason="missed",**act_scope,
                  release_sha256=release,installation_sha256=installation,miss_record=ship(7),miss_sha256=report_hash,
                  subject=subject,action_sha256=action),heads[0],None)
            entry(main,8,26,"journey","staging",dict(journal_pins,act="outcome_repair",owner="ada",miss=ship(7),
                  miss_sha256=report_hash,installation_sha256=installation,reference=reference,promotion=ship(10),
                  authority_id=reference,authority_at=at(25),action_sha256=action))
            entry(main,11,26,"journey","staging",dict(act="outcome_repair_effect",status="observed",**act_scope,
                  action_sha256=action,repair_record=ship(8)),heads[0])
            ledger = sidecar["service_ledger"]
            ledger["restart"] = {mode:dict(mode=mode,pid=i,exit=73 if mode == "cancel" else 0,occurrence=cancellation) for i,mode in enumerate(("cancel","replay"),1)}
            ledger["signature"] = "c"*128
            ledger["files"] = {}
            stores = ("effect","payment","fulfillment","interrupted_payment","interrupted_fulfillment","pending_payment","pending_fulfillment","before_payment","before_fulfillment")
            for service in stores:
                phase,_,role = service.rpartition("_")
                file = root/f"two-writers.json.{service}.sqlite"
                file.touch(mode=0o600,exist_ok=False)
                sql = sqlite3.connect(file)
                try:
                    if service == "effect":
                        sql.execute("create table writer_order(id integer,scope text,generation integer,effect text,effect_sha256 text)")
                        sql.execute("insert into writer_order values(1,?,1,?,?)",(scope_text,assessor.encoded(e).decode(),effect_sha))
                    else:
                        sql.execute("create table boundary(scope text)")
                        sql.execute("insert into boundary values(?)",(scope_text,))
                        actual = ledger[phase or "reopened"][0 if role == "payment" else 1]
                        def table(name,rows):
                            fields = ",".join(rows[0])
                            sql.execute(f"create table {name}({fields})")
                            sql.executemany(f"insert into {name} values("+",".join("?" for _ in rows[0])+")",
                                            [tuple(row.values()) for row in rows])
                        table("orders",actual["rows"])
                        if role == "payment":
                            table("cancellations",[actual["cancellation"]])
                        elif actual["dispatches"]:
                            table("dispatches",actual["dispatches"])
                        else:
                            sql.execute("create table dispatches(order_sha256,attempt_sha256,result,reason,occurrence,acknowledged)")
                    sql.commit()
                finally:
                    sql.close()
                ledger["files"][service] = assessor.sha(file.read_bytes())
    recovered_report = sidecar["recovery"]["report"]
    measurement = dict({k:site[k] for k in ("scope","move","target","environment","goal_sha256","expectation_sha256","composite_sha256","release_sha256","installation_sha256")},
        **{k:recovered_report[k] for k in ("generation","samples","value","started_at","ended_at","observed_at")},
        boundary_sha256=boundary,prior_misses=1,**observed["recovery"],
        incident=dict(state="target_restored",miss=ship(7),miss_sha256=observed["miss"]["sha256"],opened_at=at(25),
                      restored_by=ship(9),repair=observed["repair"],
                      effect=dict(state="applied",hold=ship(10),action_sha256=action,record=ship(11),observed_at=at(26))))
    sidecar["learning"] = dict(writer_evidence=dict(repo=main,item_id=item,result_sha256=terminal_result),
        receipt=dict(target="orders",environment="staging",assignment_sha256=row["assignment_sha256"],workspace_sha256=scope,
                     heads_sha256=heads_pin,composite_sha256=row["composite_sha256"],protected_sha256=release,
                     review_sha256=row["stages"][1]["review_sha256"],rehearsed=True,program=program,move_id=move),
        protected_members=approved,steps=[dict(service=c["repository"].split("/",1)[1],commit=c["commit"]) for c in cohort],
        observation=dict({k:site[k] for k in ("goal_sha256","expectation_sha256","release_sha256","installation_sha256","deployed_at")},
                         observation="met",next_generation=3,request_history=dict(state="confirmed"),observer_sha256=observed["observer_sha256"],boundary_sha256=boundary,measurement=measurement))
    # The retained owner offer, the one armed correction and what was observed after it.
    miss_sha, adjustment = observed["miss"]["sha256"], {k:subject[k] for k in ("subject_sha256","service_evidence_sha256","adjustment_sha256")}
    description = "Correct the recorded order amount from 301 to 302"
    enrollment = h(["loki.fixture.local-correction/1",program,"orders","staging",boundary,ship(7),miss_sha,reference,a])
    key = h(["loki.local-correction/1",org,item,assignment,boundary,ship(7)])
    review = h(["loki.local-correction-review/1",key,sidecar["learning"]["receipt"],miss_sha,enrollment,description,reference,adjustment])
    offered = dict(review_sha256=review,move=move,miss=ship(7),miss_sha256=miss_sha,boundary_sha256=boundary,
                   expectation_sha256=expectation,assignment_sha256=assignment,installation_sha256=installation,
                   reference=reference,enrollment_sha256=enrollment,description=description,adjustment=adjustment)
    armed = dict(review_sha256=review,repair=ship(8),hold=ship(10),action_sha256=action)
    owner_sql["correction"] = dict(
        reservation=dict(digest=key,start_receipt=assessor.encoded(offered).decode()),
        arm=dict(digest=h(["loki.local-correction-arm/1",key]),start_receipt=assessor.encoded(armed).decode()),
        actions=[dict(id=140+i,ts=at(when),actor="owner",org_id=org,target=item,kind="goal.correction_"+kind,result=key,
                      detail=assessor.encoded(detail).decode())
                 for i,(kind,when,detail) in enumerate((("reserved",25,offered),("armed",26,armed),
                     ("observed",26,dict(armed,record=ship(11),observed_at=at(26)))))])
    sidecar["journals"] = [dict(repo=r,lines="".join(assessor.encoded(l).decode()+"\n" for l in log[r])) for _,r in repos]
    row["observation"] = observed
    signatures = assessor.writer_rehearsal_signatures
    try:
        assert not assessor.writer_rehearsal(dict(row,evidence_sha256="a"*64))
        assessor.writer_rehearsal_signatures = lambda e,c,j,claims: len(claims) == 5
        pin = captured("two-writers.json",sidecar)
        assert assessor.writer_rehearsal(dict(row,evidence_sha256=pin))
        for change in (dict(rc=1), dict(rc=False), dict(fail_count=1), dict(interrupted=True)):
            assert not assessor.writer_rehearsal(dict(row, evidence_sha256=pin, **change))
        assert not assessor.writer_rehearsal(dict({k:v for k,v in row.items() if k != "rc"},evidence_sha256=pin))
        # Neither matching pins nor a claimed refusal prove an attempted shipment.
        # Delete only the raw refusal. Keep order A at zero shipments, and
        # recompute every untrusted file pin consumed by this isolated reader.
        pending_file = root/"two-writers.json.pending_fulfillment.sqlite"
        original = pending_file.read_bytes()
        try:
            sql = sqlite3.connect(pending_file)
            try:
                removed = sql.execute("delete from dispatches where order_sha256=? and result='refused'",(a,))
                assert removed.rowcount == 1
                sql.commit()
            finally:
                sql.close()
            repinned = dict(ledger["files"],pending_fulfillment=assessor.sha(pending_file.read_bytes()))
            without_attempt = dict(sidecar,service_ledger=dict(ledger,files=repinned))
            assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",without_attempt)))
        finally:
            pending_file.write_bytes(original)
            assert captured("two-writers.json",sidecar) == pin
        assert assessor.writer_rehearsal(dict(row,evidence_sha256=pin))
        for altered in (dict(row,writer_terminal_sha256="1"*64),dict(row,composite_sha256="2"*64),
                        dict(row,stages=[row["stages"][0],dict(row["stages"][1],reconciliation=dict(row["stages"][1]["reconciliation"],no_redeploy=False))]),
                        dict(row,observation=dict(observed,installation_sha256="3"*64)),
                        dict(row,observation=dict(observed,promotion=observed["effect"])),
                        dict(row,observation=dict(observed,controls=dict(observed["controls"],delayed_window=200)))):
            assert not assessor.writer_rehearsal(dict(altered,evidence_sha256=pin))
        wrong_rules = json.loads(json.dumps(sidecar))
        # Identical wrong rules in the samples and both service snapshots still
        # contradict the required original archive and accepted refund limit.
        for services in [*(wrong_rules["service_ledger"][stage] for stage in ("interrupted","pending","before","after","reopened")),
                         *(s["services"] for stage in ("miss","recovery") for s in wrong_rules[stage]["samples"])]:
            services[0]["artifact"]["contract"] = rules["payment"].replace('"maximum_refunds":1','"maximum_refunds":2')
        no_refusal = json.loads(json.dumps(sidecar))
        same_wrong_order = json.loads(json.dumps(sidecar))
        for response in no_refusal["service_ledger"]["attempts"].values():
            del response[0]
        for response in same_wrong_order["service_ledger"]["attempts"].values():
            response[0]["decision"]["order_sha256"] = b
        assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",
            {k:v for k,v in sidecar.items() if k != "owner_sql"})))
        # Without the owner's correction record, or with another actor on it, the hold stays.
        offer = owner_sql["correction"]
        for correction in (None,dict(offer,actions=offer["actions"][:2]),
                           dict(offer,actions=[*offer["actions"][:2],dict(offer["actions"][2],actor="worker")])):
            assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",
                dict(sidecar,owner_sql=dict(owner_sql,correction=correction)))))
        for damage in ("missing-start","different-operator-transport","other-request","worker-finish","late-settlement","changed-consent"):
            altered = json.loads(json.dumps(sidecar))
            history = altered["owner_sql"]["intake"]
            if damage == "missing-start":
                del history["owner_receipt"]
            elif damage == "different-operator-transport":
                history["operator_receipt"]["digest"] = history["owner_receipt"]["digest"]
            elif damage == "other-request":
                history["queue"]["request"] = history["queue"]["request"].replace("sonnet","another")
            elif damage == "worker-finish":
                history["actions"][-1]["actor"] = worker_actor
            elif damage == "late-settlement":
                history["actions"][-1]["ts"] = history["queue"]["finished_at"] = at(11)
            else:
                detail = json.loads(history["actions"][3]["detail"])
                detail["decision"]["revision"] = "8"*64
                history["actions"][3]["detail"] = assessor.encoded(detail).decode()
            assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",altered))), damage
        # Matching sidecar digests or claims alone cannot establish owner SQL
        # continuity. These variants leave signed parent evidence unchanged.
        for change in ("missing-action","duplicate-action","foreign-owner","out-of-order","wrong-fence","same-wrong-review",
                       "same-wrong-binding","missing-review-row","same-foreign-host","same-wrong-steps",
                       "staging-borrowed-preview","flag-only","bool-id"):
            altered = json.loads(json.dumps(sidecar))
            proof = altered["owner_sql"]
            staged = proof["stages"][1]
            pending, done = staged["pending"],staged["committed"]
            if change == "missing-action":
                del done["actions"][1]
            elif change == "duplicate-action":
                done["actions"].insert(2,done["actions"][1].copy())
            elif change == "foreign-owner":
                done["actions"][1]["actor"] = "user:ada@acme"
            elif change == "out-of-order":
                done["actions"][1]["ts"] = at(21)
            elif change == "wrong-fence":
                fence = json.loads(proof["fence"]["start_receipt"])
                proof["fence"]["start_receipt"] = assessor.encoded(dict(fence,preview=operation_of("staging"))).decode()
            elif change in ("same-wrong-review","same-wrong-binding"):
                name = "review_sha256" if change == "same-wrong-review" else "binding"
                for state in (pending,done):
                    value = json.loads(state["reservation"]["start_receipt"])
                    state["reservation"]["start_receipt"] = assessor.encoded(dict(value,**{name:"f"*64})).decode()
                    if name == "review_sha256":
                        for event in state["actions"]:
                            detail = json.loads(event["detail"])
                            event["detail"] = assessor.encoded(dict(detail,review_sha256="f"*64)).decode()
            elif change == "missing-review-row":
                del done["review"]
            elif change in ("same-foreign-host","same-wrong-steps"):
                for state in (pending,done):
                    value = json.loads(state["review"]["start_receipt"])
                    if change == "same-foreign-host":
                        value["host"] = "github.com:8443"
                    else:
                        value["steps_sha256"] = "f"*64
                    state["review"]["start_receipt"] = assessor.encoded(value).decode()
            elif change == "staging-borrowed-preview":
                proof["stages"][1] = dict(proof["stages"][0],environment="staging")
            elif change == "flag-only":
                done["actions"] = pending["actions"]
            else:
                pending["actions"][0]["id"] = done["actions"][0]["id"] = True
            assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",altered))), change
        for altered in (wrong_rules,no_refusal,same_wrong_order,dict(sidecar,recovery=None),
                        dict(sidecar,service_ledger=dict(ledger,pending=ledger["interrupted"])),
                        dict(sidecar,service_ledger=dict(ledger,pending=ledger["before"])),
                        dict(sidecar,service_ledger=dict(ledger,attempts=dict(ledger["attempts"],resumed=actions[:1]))),
                        dict(sidecar,service_ledger=dict(ledger,files=dict(ledger["files"],pending_fulfillment=ledger["files"]["before_fulfillment"]))),dict(sidecar,output_text=sidecar["output_text"]+"\n"),
                        dict(sidecar,served_archives=[*served[:3],dict(served[3],archive_base64=served[0]["archive_base64"])]),
                        dict(sidecar,learning=dict(sidecar["learning"],protected_members=list(reversed(approved)))),
                        dict(sidecar,service_ledger=dict(sidecar["service_ledger"],interrupted=sidecar["service_ledger"]["before"])),
                        dict(sidecar,service_ledger=dict(sidecar["service_ledger"],reopened=list(reversed(sidecar["service_ledger"]["after"])))),
                        dict(sidecar,service_ledger=dict(ledger,restart=dict(ledger["restart"],replay=dict(ledger["restart"]["replay"],pid=1)))),
                        dict(sidecar,service_ledger=dict(ledger,restart=dict(ledger["restart"],cancel=dict(ledger["restart"]["cancel"],exit=0)))),
                        dict(sidecar,service_ledger=dict(ledger,restart=dict(ledger["restart"],replay=dict(ledger["restart"]["replay"],exit=143)))),
                        dict(sidecar,service_ledger=dict(ledger,restart=dict(ledger["restart"],replay={k:v for k,v in ledger["restart"]["replay"].items() if k!="exit"}))),
                        dict(sidecar,service_ledger=dict(ledger,files=dict(ledger["files"],payment=ledger["files"]["fulfillment"]))),
                        dict(sidecar,service_ledger=dict(ledger,files=dict(ledger["files"],interrupted_payment=ledger["files"]["before_payment"]))),
                        dict(sidecar,service_ledger=dict(ledger,files={k:v for k,v in ledger["files"].items() if k != "before_fulfillment"})),
                        dict(sidecar,order_effect=dict(sidecar["order_effect"],reopened=sidecar["order_effect"]["before"])),
                        dict(sidecar,miss=dict(sidecar["miss"],report=dict(sidecar["miss"]["report"],value=True)))):
            assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",altered)))
        assessor.writer_rehearsal_signatures = signatures
        assert not assessor.writer_rehearsal(dict(row,evidence_sha256=captured("two-writers.json",sidecar)))
    finally:
        assessor.writer_rehearsal_signatures = signatures
        (root/"two-writers.json").unlink(missing_ok=True)
        for name in stores:
            (root/f"two-writers.json.{name}.sqlite").unlink(missing_ok=True)

check_writer_rehearsal()

# A valid lease and even a coherent pair of claims cannot replace the
# managed run. No synthetic program in this negative control earns credit.
reject("missing managed program", assessor.program_proof, link, {k:v for k,v in merged.items() if k != "program"}, worker)
route = dict(adapter="claude", model="sonnet", denied_model="opus", denied_dispatches=0, denied=True,
             policy_sha256=assessor.sha(assessor.encoded({"claude":{"build":["sonnet"]}})))
execution = dict({k:link[k] for k in ("org","repo","change","invocation_id","trace_id","request_sha256","expectation_sha256")},
    schema="loki.enterprise-program/1", scope="offline_managed_worktree", provider="local_cli_stand_in",
    item_id=link["queue_item_id"], worker_claim_sha256=claim_sha, goal_sha256=link["expectation"]["goal_sha256"],
    plan_sha256="a"*64, plan_revision="b"*64, frozen_sha256="c"*64,
    approval=dict(actor="owner", revision="b"*64, action="go", status=200), route=route,
    isolated=True, dispatches=1, verdict="VERIFIED", path="customer/order-policy.mjs",
    base=merged["base"], head=original, tree="d"*40, run_id="fixture")
for reason, changes in [
    ("program is for another request", [dict(item_id="item-7"), dict(trace_id="9"*32), dict(worker_claim_sha256="8"*64)]),
    ("program did not use the approved plan", [dict(plan_revision="d"*64), dict(approval=None)]),
    ("model selection or refusal missing", [dict(route=None), dict(route=dict(route, denied=False)),
                                            dict(route=dict(route, model="opus")), dict(route=dict(route, denied_dispatches=False))]),
    ("managed run did not produce the approved member", [dict(head=replacement), dict(head=accepted), dict(dispatches=True),
                                                        dict(isolated=False), dict(verdict="NOT PROVEN")]),
]:
    for change in changes:
        run_record = dict(execution, **change)
        matching_claim = assessor.sha(assessor.encoded(run_record))
        reject(reason, assessor.program_proof, link,
               dict(merged, program=run_record, program_sha256=matching_claim,
                    approval=dict(merged["approval"], program_sha256=matching_claim)),
               dict(worker, program_sha256=matching_claim))
bad_worker = dict(worker, completion_proof=dict(worker["completion_proof"], lease_epoch=True))
mark("merge.log", "ENTERPRISE_WORKER", bad_worker)
reject("worker lease changed", assessor.worker_proof, link, merged, bad_worker)
worker_sha = captured("worker.json", worker)
serving = dict({k:link[k] for k in ("host","org","repo","change","installation_id","repository_id","invocation_id","trace_id","request_sha256","expectation_sha256")},
    schema="loki.enterprise-serving/1", scope="offline_simulation", origin="http://127.0.0.1:30000",
    item_id=worker["item_id"], worker_sha256=worker_sha, merge_sha256=worker["merge_sha256"], **pair)
(root / "serving").mkdir()
(root / "serving/receiver-contract.json").write_bytes(receiver_contract)
for slot, key in (("active","artifact"),("baseline","baseline_artifact")):
    serving[slot] = {field:merged[key][field] for field in ("commit","tree","archive_sha256","policy_entry","policy_sha256")}
    (root / "serving" / (slot + ".mjs")).write_bytes(pathlib.Path(merged[key]["policy_path"]).read_bytes())
mark("cancellation.log", "ENTERPRISE_SERVING", serving)
assessor.serving_proof(link, merged, worker, serving)
swapped_receiver = dict(serving, receiver=dict(serving["receiver"], contract_sha256="a"*64))
mark("cancellation.log", "ENTERPRISE_SERVING", swapped_receiver)
reject("serving receiver differs from the read-only member of the approved pair", assessor.serving_proof, link, merged, worker, swapped_receiver)
mark("cancellation.log", "ENTERPRISE_SERVING", serving)
(root / "serving/receiver-contract.json").write_bytes(b"changed contract")
reject("serving receiver differs from the read-only member of the approved pair", assessor.serving_proof, link, merged, worker, serving)
(root / "serving/receiver-contract.json").write_bytes(receiver_contract)
swapped = dict(serving, active=serving["baseline"], baseline=serving["active"])
mark("cancellation.log", "ENTERPRISE_SERVING", swapped)
reject("service differs from approved release", assessor.serving_proof, link, merged, worker, swapped)
mark("cancellation.log", "ENTERPRISE_SERVING", serving)
reject("no staged serving readback", assessor.serving_proof, link, merged, worker, swapped)
(root / "serving/active.mjs").write_bytes((root / "serving/baseline.mjs").read_bytes())
reject("service differs from approved release", assessor.serving_proof, link, merged, worker, serving)
serving_sha = captured("serving/ready.json", serving)
(root / "outcome.json.journal").mkdir()
ts = lambda second: f"2026-01-01T00:00:{second:02}.000Z"
def check_plan_order():
    t = dict(intake_approved_at=ts(1),opened_at=ts(2),shown_at=ts(3),approved_at=ts(4),plan_until=None)
    refused = dict(expired_plan=409,wrong_authority=403,missing_assignment=409,wrong_lease=409,
                   wrong_request=409,wrong_assignment_operator=409,wrong_operator=409,missing_receipt=409)
    def inputs(timing, controls=refused):
        program = dict(timing=timing,refusals=controls)
        return (dict(approval=dict(approved_at=ts(1))), dict(approval=dict(approved_at=ts(5)),program=program),
                program,dict(goal_context=dict(opened_at=ts(2))),dict(program_timing=timing,program_refusals=controls))
    assessor.plan_authority_proof(*inputs(t))
    reject("unbound plan timing", assessor.plan_authority_proof, *inputs(dict(t,opened_at=ts(3))))
    for update in (dict(plan_until=ts(4)),dict(shown_at=ts(1)),dict(approved_at=ts(6))):
        reject("plan expired or approved out of order", assessor.plan_authority_proof, *inputs(dict(t,**update)))
    reject("missing expired plan or denied role control", assessor.plan_authority_proof, *inputs(t, dict(refused,wrong_authority=200)))
    for absent in refused:
        reject("missing expired plan or denied role control", assessor.plan_authority_proof,
               *inputs(t, {k:v for k,v in refused.items() if k != absent}))
check_plan_order()

def check_owner_start():
    import sqlite3
    from copy import deepcopy
    hashed = lambda value: assessor.sha(assessor.encoded(value))
    path = root / "merge-work/enterprise-group-AbCd12"
    goal_text, operator = "Restore correct order handling.", "fixture-request-operator"
    goal = assessor.sha(goal_text.encode())
    invocation = "abc00000-0000-4000-8000-000000000001"
    single = {name:value for name,value in link.items() if name not in ("receiver", "receiver_sha256", "receiver_scope_id")}
    original = dict(single, invocation_id=invocation, actor=operator, project="checkout", goal=goal_text)
    original["expectation"] = dict(goal_sha256=goal, request_ref="req-" + invocation, owner=operator, metric="order_errors",
                                   baseline=1, direction="decrease", target=0, window_seconds=1)
    outcome_id = original["expectation_sha256"] = hashed(original["expectation"])
    claim = "c"*64
    lease = dict(org=original["org"], repo=original["repo"], project=original["project"], item=original["queue_item_id"],
                 requester=operator, invocation=invocation, change=original["change"], trace_id=original["trace_id"],
                 request_sha256=original["request_sha256"], goal_sha256=goal, expectation_sha256=outcome_id,
                 lease_epoch=1, worker_claim_sha256=claim)
    binding = dict(owner=operator,request_ref="req-" + invocation,expectation_sha256=outcome_id,assignment_sha256=hashed(lease))
    request = dict(request_ref=invocation,owner="owner",goal_sha256=goal,checkout_sha256=assessor.sha(str(path).encode()),assignment=binding)
    plan_sha = hashed([{"parts":["Orders"]},{"orders":["Payment correction"]}])
    lines = [dict(id=f"L{i}",text=text,state="open") for i,text in enumerate(
        ("Correct the amount.", "Keep the refund.", "Never ship the cancelled order."), 1)]
    frozen_sha = hashed([[l["id"],l["text"]] for l in lines])
    shown = dict(at=ts(4),on="record",waits=True,until=None)
    ask = dict(id="Q1",kind="plan",at=ts(4))
    displayed = dict(text="Review this work order.\n",lines=lines)
    record_path = str(path / ".loki/milestones" / (goal[:16] + ".json"))
    revision = hashed([record_path,goal,plan_sha,shown,lines,displayed["text"],"absent",None,ask["id"],[],request])
    part = dict(id="orders",title="Payment correction",slice="Keep this exact order.",depends_on=[],repo=".",
                lines=["L1","L2","L3"],write_scope=["customer/order-policy.mjs"],inputs=[],hands_over=["customer/order-policy.mjs"])
    order_rows = [[part[k] for k in ("id","title","slice","depends_on","repo","lines","write_scope","inputs","hands_over")]]
    pin = hashed([invocation,"owner",goal,request["checkout_sha256"],operator,binding["request_ref"],outcome_id,
                  binding["assignment_sha256"],revision,outcome_id,plan_sha,shown,1,frozen_sha,ask["id"],ask["at"],2,order_rows])
    watch, resumed = "rq-20260101000002-a1b2c3d4", "rq-20260101000007-b2c3d4e5"
    local = dict(request_ref=invocation,owner="owner",operator=operator,checkout_sha256=request["checkout_sha256"],
                 goal_sha256=goal,watch_id=watch,resume_watch_id=resumed,accepted_at=ts(2),resumed_at=ts(7),start_status=200,
                 resume_status=200,receipt_state="accepted",receipt_mode="local",outcome_id=outcome_id,
                 assignment_sha256=binding["assignment_sha256"],hub_plan_sha256=pin)
    timing = dict(intake_approved_at=ts(1),opened_at=ts(3),shown_at=ts(4),approved_at=ts(5),plan_until=None)
    run = dict(local_start=local,timing=timing,worker_claim_sha256=claim,plan_sha256=plan_sha,plan_revision=revision,frozen_sha256=frozen_sha)
    plan = dict(local_start=local,displayed=displayed)
    readback = dict(program_local_start=local)
    record = dict(complete=True,hub_request=request,spec_sha256=goal,goal=goal_text,first_opened=ts(3),
                  plan=dict(sha256=plan_sha,shown=shown),frozen=dict(revision=1,sha256=frozen_sha),asks=[ask],acceptance=lines,
                  waves=[dict(n=1,parts={"orders":part})],answers=[dict(wave=2,text="go",applied=True,source="the owner in the Loki Hub",
                    outcome_action="attach",outcome_id=outcome_id,at=ts(5),plan_revision=revision,hub_plan_sha256=pin)])
    receipt = dict(mode="local",state="accepted",goal_request=request,goal_assignment=lease,goal_expectation=original["expectation"])
    key = assessor.sha(("hub-retry:" + hashed([None,"rq-ui-" + hashed([["owner"],invocation])])).encode())
    encoded = lambda row: assessor.encoded(row).decode()
    db = sqlite3.connect(":memory:")
    db.executescript("create table queue_operation_keys(digest text,start_receipt text);"
                     "create table actions(id integer, ts text, actor text, kind text, result text, detail text, org_id text, target text);")
    db.execute("insert into queue_operation_keys values (?,?)",(key,encoded(receipt)))
    org, item = original["org"], original["queue_item_id"]
    worker, admission_hash = "offline-merge-worker", hashed(original)
    service = "service:" + worker + "@" + org
    event = dict(assignment_sha256=binding["assignment_sha256"],request_ref=invocation,goal_sha256=goal,
                 checkout_sha256=request["checkout_sha256"],provider="claude",model="sonnet")
    approval = dict(decision=dict(request_ref=invocation,revision=revision,outcome_id=outcome_id,
                    assignment_sha256=binding["assignment_sha256"]),operator=operator,checkout_sha256=event["checkout_sha256"],
                    item=item,goal_sha256=goal)
    resume = dict(event,watch_id=resumed,approval_action=12,plan_revision=revision,hub_plan_sha256=pin)
    opening = dict(accepted_action=10,watch_id=watch,assignment_sha256=binding["assignment_sha256"])
    driving = dict(opening,accepted_action=13,watch_id=resumed)
    rows = [
        (8,ts(1),service,"queue.stage","offline goal claim",dict(owner=worker,stage="offline goal claim",lease_epoch=1),org,item),
        (9,ts(1),service,"goal.worker_claim","bound",dict(scope="offline_local_worker",**lease,admission_sha256=admission_hash,worker=worker),org,item),
        (10,ts(2),"owner","goal.start","ok",dict(event,watch_id=watch),org,item),
        (11,ts(2),service,"goal.drive","ok",opening,org,item),
        (12,ts(6),"owner","goal.plan","ok",approval,org,"program-" + goal[:16]),
        (13,ts(7),"owner","goal.resume","ok",resume,org,item),
        (14,ts(7),service,"goal.drive","ok",driving,org,item)]
    db.executemany("insert into actions values (?,?,?,?,?,?,?,?)",[
        (i,t,who,kind,result,encoded(detail),o,target) for i,t,who,kind,result,detail,o,target in rows])
    chain = [[i,t,who,kind,target,o,result,detail] for i,t,who,kind,result,detail,o,target in rows[1:]]
    def evidence(run=run, plan=plan, readback=readback, record=record):
        return (db,original,run,plan,readback,path,record,ts(8),admission_hash)
    def all_starts(update, absent=None):
        altered = dict(local,**update)
        if absent:
            del altered[absent]
        return evidence(run=dict(run,local_start=altered),plan=dict(plan,local_start=altered),readback=dict(program_local_start=altered))
    assert assessor.owner_start_proof(*evidence()) == dict(assignment_sha256=binding["assignment_sha256"],hub_plan_sha256=pin,
        owner_start_sha256=hashed(local),owner_accepted_at=ts(2),owner_resumed_at=ts(7),plan_shown_at=ts(4),plan_approved_at=ts(5),
        consent_sha256=hashed([hashed(run),claim,receipt,*chain]))
    reject("owner start readbacks differ", assessor.owner_start_proof, *evidence(readback=dict(program_local_start=dict(local,operator="foreign"))))
    for changed in (dict(operator="foreign"),dict(checkout_sha256="f"*64),dict(start_status=True),dict(resume_watch_id=watch),dict(watch_id="")):
        reject("different checkout, worker or initiating operator", assessor.owner_start_proof, *all_starts(changed))
    reject("different checkout, worker or initiating operator", assessor.owner_start_proof, *all_starts({},absent="request_ref"))
    reject("missing owner start or scoped resume", assessor.owner_start_proof,
           *all_starts(dict(resume_watch_id="rq-20260101000007-00000000")))
    for entry in (None, dict(receipt,state="refused"), dict(receipt,goal_assignment=dict(lease,lease_epoch=2)),
                  dict(receipt,goal_assignment=dict(lease,requester="foreign"))):
        db.execute("update queue_operation_keys set start_receipt=?",(encoded(entry) if entry else None,))
        reject("original owner acceptance missing", assessor.owner_start_proof, *evidence())
    db.execute("update queue_operation_keys set start_receipt=?",(encoded(receipt),))
    db.execute("update actions set actor='foreign' where id=10")
    reject("missing owner start or scoped resume", assessor.owner_start_proof, *evidence())
    db.execute("update actions set actor='owner' where id=10")
    for number,changes,reason in [
        (8,dict(lease_epoch=2),"worker claim or lease heartbeat does not identify this request"),
        (9,dict(worker_claim_sha256="a"*64),"worker claim or lease heartbeat does not identify this request"),
        (10,dict(model="opus"),"missing owner start or scoped resume"),
        (11,dict(accepted_action=13),"worker ran without its exact authorization"),
        (12,dict(decision=dict(approval["decision"],outcome_id="f"*64)),"Hub approval does not identify this plan"),
        (13,dict(approval_action=11),"missing owner start or scoped resume"),
        (13,dict(hub_plan_sha256="f"*64),"missing owner start or scoped resume"),
        (14,dict(watch_id=watch),"worker ran without its exact authorization")]:
        previous = rows[number-8][5]
        db.execute("update actions set detail=? where id=?",(encoded(dict(previous,**changes)),number))
        reject(reason, assessor.owner_start_proof, *evidence())
        db.execute("update actions set detail=? where id=?",(encoded(previous),number))
    db.execute("update actions set org_id='other' where id=12")
    reject("incomplete or duplicated owner and worker actions", assessor.owner_start_proof, *evidence())
    db.execute("update actions set org_id=? where id=12",(org,))
    db.execute("insert into actions select 15,ts,actor,kind,result,detail,org_id,target from actions where id=14")
    reject("incomplete or duplicated owner and worker actions", assessor.owner_start_proof, *evidence())
    db.execute("delete from actions where id=15")
    reject("owner start, decision and resume out of order", assessor.owner_start_proof, *evidence(run=dict(run,timing=dict(timing,opened_at=ts(1)))))
    reject("owner start, decision and resume out of order", assessor.owner_start_proof, *evidence(run=dict(run,timing=dict(timing,approved_at=ts(8)))))
    reject("different displayed plan revision", assessor.owner_start_proof,
        *evidence(plan=dict(plan,displayed=dict(displayed,text="Approve different words.\n"))))
    change = deepcopy(record)
    change["waves"][0]["parts"]["orders"]["write_scope"] = ["billing.py"]
    reject("engine consent differs from the approved work order", assessor.owner_start_proof, *evidence(record=change))
    change = deepcopy(record)
    change["answers"][0]["applied"] = False
    reject("unapplied owner decision", assessor.owner_start_proof, *evidence(record=change))
    db.close()
check_owner_start()

def check_pending_dispatch():
    order_ref,policy="1"*64,"2"*64
    recovery=dict(stream_id="100-1",attempts=[1,2],redis_before="3"*40,redis_after="4"*40,
                  worker_exit=73,pending_after_recovery=0)
    delivery=dict(stream_id="101-0",attempts=[1,2],worker_exit=73)
    refusal=dict(order_id="A",order_ref=order_ref,policy_sha256=policy,stream_id="100-2",
                 status="cancelled",decision="refused",reason="cancelled",shipments=0,refunds=1)
    pending=dict(stream_id=recovery["stream_id"],consumer="worker-0",attempts=1)
    claim=dict(refusal,cancellation_stream_id=recovery["stream_id"],attempts=[1],pending_after_attempt=1,worker_exit=0)
    def views(row=refusal,first=pending,last=None):
        return [dict(observation=dict(pending_refusal=dict(row,attempt=1),pending_cancellation=p)) for p in (first,last)]
    observed=dict(recovery=recovery,ordinary_delivery=delivery,pending_after_completion=0,pending_cancellation_dispatch=claim)
    broker=dict(pending_cancellation_dispatch=claim)
    def verify(obs=observed,witnesses=None,review=broker):
        return assessor.pending_dispatch_proof(obs,views() if witnesses is None else witnesses,review,order_ref,policy)
    assert verify()==assessor.sha(assessor.encoded(claim))
    assert assessor.replayed_deliveries(observed)
    for changed in (dict(attempts=[True,2]),dict(stream_id="101-0"),dict(redis_after="3"*40),dict(pending_after_recovery=False)):
        assert not assessor.replayed_deliveries(dict(observed,recovery=dict(recovery,**changed)))
    reason="missing or inconsistent pending cancellation dispatch"
    for bad_views in ([],views(dict(refusal,decision="shipped")),views(first=None),views(last=pending),
                      views(first=dict(pending,attempts=True)),views(first=dict(pending,consumer="worker-1"))):
        reject(reason,verify,observed,bad_views)
    reject(reason,verify,{k:v for k,v in observed.items() if k!="pending_cancellation_dispatch"})
    reject(reason,verify,observed,views(),{})
    # Matching claims in every mutable input cannot replace the approved
    # policy, subject, original stream ordering or an actual refusal.
    for changed in (dict(policy_sha256="3"*64),dict(order_ref="4"*64),dict(order_id="B"),dict(shipments=False),
                    dict(stream_id="100-1"),dict(stream_id="102-0"),dict(decision="dispatched")):
        wrong=dict(claim,**changed)
        reject(reason,verify,dict(observed,pending_cancellation_dispatch=wrong),views(dict(refusal,**changed)),
               dict(pending_cancellation_dispatch=wrong))
check_pending_dispatch()

def check_charge_identity():
    baseline = merged["baseline_artifact"]
    prior = dict(schema="loki.offline-prior-charge/1",order_ref="f"*64,request_sha256=link["request_sha256"],
                 head=merged["base"],policy_sha256=baseline["policy_sha256"],release_sha256=baseline["archive_sha256"],
                 committed_at=ts(2),expected=302,paid=604,commits=1)
    def inputs(record):
        marker = dict(prior_charge_sha256=assessor.sha(assessor.encoded(record)))
        return (link, merged, dict(order_ref=prior["order_ref"],prior_charge=record), dict(installation=marker),
                dict(at=ts(3),data=marker), ts(1))
    assert assessor.prior_charge_proof(*inputs(prior)) == assessor.sha(assessor.encoded(prior))
    for change in (dict(order_ref="1"*64), dict(paid=302), dict(commits=True), dict(head=merged["merge_commit"]),
                   dict(policy_sha256=merged["artifact"]["policy_sha256"]), dict(release_sha256=merged["artifact"]["archive_sha256"])):
        reject("prior charge does not belong to the approved baseline", assessor.prior_charge_proof, *inputs(dict(prior,**change)))
    for at in (ts(0),ts(4)):
        reject("prior charge outside pre-activation interval", assessor.prior_charge_proof, *inputs(dict(prior,committed_at=at)))
    # Matching claimed digests never replace the rows of the independently observed store.
    path = assessor.root / "linked-order.json.payment.sqlite"
    db = sqlite3.connect(path)
    try:
        db.executescript("""
        create table ledger(id text primary key,expected integer,paid integer,commits integer,repairs integer,recovery_action text);
        create table prior_charge(body text);
        create table installation(order_ref text,deployed_at text,activation text,release_sha256 text,serving_sha256 text);
        """)
        action = "4"*64
        installed = dict(installed_at=ts(4),authorization="ship-20260101T000003-aaaaaa",
                         release_sha256="3"*64,serving_sha256="5"*64,prior_charge_sha256=assessor.sha(assessor.encoded(prior)))
        db.execute("insert into ledger values('A',302,302,1,1,?)",(action,))
        db.execute("insert into prior_charge values(?)",(assessor.encoded(prior).decode(),))
        db.execute("insert into installation values(?,?,?,?,?)",(prior["order_ref"],ts(4),installed["authorization"],"3"*64,"5"*64))
        db.commit()
    finally:
        db.close()
    path.chmod(0o600)
    def store_claims(raw_hash):
        return (dict(order_ref=prior["order_ref"],prior_charge=prior,payment_store_sha256=raw_hash),
                dict(installation=installed,recovery=dict(action_sha256=action),service_windows=[
                    dict(observation={}),dict(observation=dict(payment_store_sha256=raw_hash))]))
    original = assessor.sha(path.read_bytes())
    assert assessor.payment_store_proof(*store_claims(original)) == original
    reject("payment store differs from the observed recovery",assessor.payment_store_proof,*store_claims("0"*64))
    for sql, reason in [
        ("update ledger set commits=2", "missing, duplicated or unauthorized payment correction"),
        ("update ledger set commits=1, recovery_action='other'", "missing, duplicated or unauthorized payment correction"),
        ("update installation set activation='another'", "payment store belongs to another installation or charge"),
    ]:
        db = sqlite3.connect(path)
        try:
            db.execute(sql)
            db.commit()
        finally:
            db.close()
        reject(reason,assessor.payment_store_proof,*store_claims(assessor.sha(path.read_bytes())))
    path.unlink()
    admitted = dict(approval=dict(approved_at=ts(1)))
    displayed = dict(owner_accepted_at=ts(2),program_opened_at=ts(3),plan_shown_at=ts(4),
                     plan_approved_at=ts(5).replace(".000Z",".025Z"),owner_resumed_at=ts(6))
    merge = dict(approval=dict(approved_at=ts(7)))
    timeline = [dict(at=ts(at),data=dict(scope="offline_simulation",act=act,**detail)) for at,act,detail in (
        (9,"offline_order_activation",{}),(10,"outcome_window",dict(state="missed")),
        (11,"outcome_promotion",dict(status="held")),(13,"outcome_repair",dict(authority_at=ts(12))),
        (14,"outcome_repair_effect",dict(status="observed")),(15,"outcome_window",dict(state="met")))]
    interval = assessor.simulation_intervals
    assert interval(admitted,displayed,merge,ts(8),timeline) == dict(
        intake_to_owner_accept_ms=1000,owner_accept_to_program_open_ms=1000,program_open_to_plan_shown_ms=1000,
        plan_shown_to_approval_ms=1025,plan_approval_to_owner_resume_ms=975,owner_resume_to_merge_approval_ms=1000,
        merge_approval_to_worker_finish_ms=1000,worker_finish_to_activation_ms=1000,activation_to_miss_ms=1000,
        miss_to_hold_ms=1000,hold_to_correction_ms=3000,hold_to_observed_restoration_ms=4000,
        intake_to_observed_restoration_ms=14000)
    # Optional timings may be unavailable. Never substitute run duration,
    # publish a provider cost or accept identical claims for a different request.
    spans = interval(admitted,displayed,merge,ts(8),timeline)
    ids = dict(trace_id="a"*32,request_sha256="b"*64,program_sha256="c"*64,engine_receipt_sha256="d"*64,boundary_sha256="e"*64)
    # The file digest includes serialization and verification fields. Only
    # the sealed event refers to the signed body digest.
    receipt = dict(run_id="r", receipt_sha256="7"*64)
    receipt_file = root / "merge-work/program-receipt.json"
    log_file = root / "merge-work/events.jsonl"
    receipt_file.write_text(json.dumps(receipt, indent=2) + "\n")
    file_pin = assessor.sha(receipt_file.read_bytes())
    def seal_time(pin, *, duplicate=False, change_receipt=False, change_run=False):
        start = dict(run="r", type="run.started", seq=1, ts=ts(3))
        seal = dict(run="other" if change_run else "r", type="receipt.sealed", seq=8, ts=ts(5),
                    data=dict(receipt_sha256=pin))
        log_file.write_bytes(b"".join(assessor.encoded(e) + b"\n" for e in ([start,seal,seal] if duplicate else [start,seal])))
        run = dict(run_id="r", events_sha256=assessor.sha(log_file.read_bytes()), receipt_sha256=file_pin)
        trace = dict(ids, program_sha256=assessor.sha(assessor.encoded(run)), engine_receipt_sha256=file_pin,
                     provider="offline", model_route="fixture")
        restored = dict(id="restored", at=ts(15), data=dict(sha256="f"*64, report=dict(started_at=ts(14),ended_at=ts(15))))
        if change_receipt: receipt_file.write_bytes(receipt_file.read_bytes() + b" ")
        result = assessor.scoped_timing(admitted,trace,run,[restored],dict(id="one",recorded_at=ts(17)))
        return result["timing"]["engine_start_to_receipt_seal_ms"]
    assert seal_time(receipt["receipt_sha256"]) == 2000
    assert seal_time(file_pin) is None and seal_time("8"*64) is None
    assert seal_time(receipt["receipt_sha256"], duplicate=True) is None
    assert seal_time(receipt["receipt_sha256"], change_run=True) is None
    assert seal_time(receipt["receipt_sha256"], change_receipt=True) is None
    receipt_file.unlink()
    log_file.unlink()
    def retained(change=None):
        measured = dict(intake_approval_to_restoration_admission_ms=14000,engine_start_to_receipt_seal_ms=None,
            positive_observer_window_ms=1000,observer_window_end_to_admission_ms=0,
            restoration_admission_to_learning_record_ms=2000,intake_approval_to_learning_record_ms=16000)
        result = dict(**ids,schema="loki.fixture.linked-outcome-timing/1",scope="offline_simulation",
            restoration_record="restored",restoration_sha256="f"*64,timing=measured,
            provider_cost=dict(usd=None,basis="unpriced",reason="local_cli_stand_in_no_provider_billing"))
        if change: change(result)
        trace = dict(**ids,correction=dict(record="restored",sha256="f"*64),intervals=spans,offline_outcome_timing=result)
        return assessor.retained_timing(dict(scope="linked_offline_simulation",trace=trace,
            metrics=dict(offline_outcome_timing=result)),ids,spans)
    bounds = dict(hub_restarted_before_commit=True,worker_credential_recovery="not_exercised",
        worker_exit_readback="owner_after_revocation",unknown_finish="reconcile",
        preterminal_worker_loss="isolated_owner_settlement",preterminal_unknown="reconcile",
        prior_charge_source="baseline_before_activation",group_package_checks="synthetic_stand_in",
        work_scope="offline_managed_worktree",provider="local_cli_stand_in")
    assert assessor.retained_coverage(dict(bounds,request_payload="private")) == bounds
    for key in bounds:
        assert assessor.retained_coverage({k:v for k,v in bounds.items() if k != key}) is None
        assert assessor.retained_coverage(dict(bounds,**{key:1 if key == "hub_restarted_before_commit" else "real"})) is None
    snapshot = retained()
    assert snapshot["intervals_ms"]["intake_approval_to_learning_record_ms"] == 16000
    assert snapshot["intervals_ms"]["engine_start_to_receipt_seal_ms"] is None and snapshot["provider_cost_usd"] is None
    for change in (lambda r:r.update(request_sha256="5"*64),lambda r:r.update(restoration_sha256="6"*64),
                   lambda r:r["timing"].update(intake_approval_to_learning_record_ms=15000),
                   lambda r:r["timing"].update(positive_observer_window_ms=True),lambda r:r["provider_cost"].update(usd=0)):
        assert retained(change) is None
    assert interval(admitted,dict(displayed,program_opened_at=ts(2)),merge,ts(8),timeline)["owner_accept_to_program_open_ms"] == 0
    reject("simulation timestamps out of order", interval, admitted,dict(displayed,owner_resumed_at=ts(4)),merge,ts(8),timeline)
    reject("simulation timestamps out of order", interval, admitted,displayed,merge,ts(10),timeline)
    reject("simulation timestamps out of order", interval, admitted,displayed,merge,ts(8),
           [*timeline[:4],dict(timeline[4],at=ts(12)),timeline[-1]])
    reject("invalid recovery timestamp", interval, admitted,displayed,merge,"2026-01-01T00:00:08Z",timeline)
    reject("invalid simulation timing evidence", interval, admitted,displayed,merge,ts(8),
           [*timeline[:-1],dict(timeline[-1],data=dict(timeline[-1]["data"],scope="production"))])
check_charge_identity()
ref = "a"*64
ship_id = lambda n: f"ship-20260101T0000{n:02}Z-{n:06x}"
activation_id, miss_id, hold_id, repair_id, effect_id, restored_id = map(ship_id, range(1,7))
refund = dict(id="A",status="cancelled",actor="Lee",shipments=0,refunds=1)
ordinary = dict(id="B",status="shipped",actor=None,shipments=1,refunds=0)
ready = dict(ordinary,status="ready",shipments=0)
failed = dict(expected=302,paid=604,commits=1,repairs=0)
repaired = dict(failed,paid=302,repairs=1)
settlement = dict(failed=failed,repaired=repaired,recovery_authorization=repair_id,recovery_effect=effect_id,repaired_at=ts(8))
order = dict(order_ref=ref,observed=dict(settlement=settlement,orders=[refund,ordinary]))
site = dict(scope="offline_simulation",move="offline-order-" + ref[:24], release_sha256=merged["artifact"]["archive_sha256"], max_age_s=300,
            installation_sha256="d"*64, expectation_sha256=link["expectation_sha256"], environment="staging",target="order-monitor")
boundary = dict(site, boundary_sha256="b"*64, expectation=dict(owner="requester"))
outcome = dict(installation=dict(serving_sha256=serving_sha,authorization=activation_id,installed_at=ts(2),request_sha256=link["request_sha256"]),
               promotion=dict(record=hold_id,status="held",miss_record=miss_id), recovery_authorization=repair_id,
               boundary=boundary,service_windows=[],records=[])
journal = [dict(id=activation_id,at=ts(1),by="operator",kind="yes",commit=merged["merge_commit"],target=site["target"],
    environment=site["environment"],data=dict(act="offline_order_activation",scope=site["scope"],
        subject_sha256=ref,release_sha256=site["release_sha256"],request_sha256=link["request_sha256"],serving_sha256=serving_sha))]
for i, (record, state, counts, orders) in enumerate(((miss_id,"missed",failed,[refund,ready]),(restored_id,"met",repaired,[refund,ordinary]))):
    at = ts(3 if i==0 else 10)
    window = dict(boundary_sha256=boundary["boundary_sha256"],samples=2,started_at=ts(2 if i==0 else 9),ended_at=at,observed_at=at)
    window_sha = str(i+1)*64
    row = dict(id=record,at=at,target=site["target"],environment=site["environment"],kind="journey",commit=None,by=None,
        data=dict(act="outcome_window",report=window,sha256=window_sha,state=state,previous=miss_id if i else None,
                  scope=site["scope"],move=site["move"],boundary_sha256=boundary["boundary_sha256"],
                  expectation_sha256=site["expectation_sha256"]))
    if i:
        row["data"].update(effect_record=effect_id,repair_record=repair_id)
    journal.append(row)
    outcome["records"].append(dict(signed=window,admitted=dict(record=record,admitted_at=at,sha256=window_sha)))
    outcome["service_windows"].append(dict(signature="c"*128,observation=dict(schema="loki.offline-order-window/1",
        boundary_sha256=window["boundary_sha256"],samples=2,order_ref=ref,generation=i+1,window_sha256=window_sha,
        sampled_at=[window["started_at"], window["started_at"].replace(".000Z",".950Z")], closing_sample_at=at,
        closing_counts=dict(payment=dict(counts),orders=[dict(o) for o in orders]),
        healthy_reads=dict.fromkeys(("payment","orders","billing","broker","serving"),2), counts=dict(payment=counts,orders=orders))))
hashed = lambda value: assessor.sha(assessor.encoded(value))
subject = dict(activation=activation_id,request_sha256=link["request_sha256"],commit=merged["merge_commit"],subject_sha256=ref,
    serving_sha256=serving_sha,service_evidence_sha256=hashed(outcome["service_windows"][0]),
    adjustment_sha256=hashed(["loki.amount-correction/1",ref,604,302,1,0]))
action = hashed(["loki.outcome-action/1",boundary["boundary_sha256"],site["move"],site["release_sha256"],site["installation_sha256"],
     hold_id,miss_id,"1"*64,*subject.values()])
authority_id, authority_at, actor = "hub-recovery-7", ts(5), "recovery-owner"
pin = dict(target=site["target"],environment=site["environment"])
journal[2:2] = [
    dict(pin, id=hold_id,at=ts(4),by=None,commit=subject["commit"],kind="deliver",
         data=dict(act="outcome_promotion",status="held",reason="missed",scope=site["scope"],move=site["move"],
            boundary_sha256=boundary["boundary_sha256"],release_sha256=site["release_sha256"],installation_sha256=site["installation_sha256"],
            miss_record=miss_id,miss_sha256="1"*64,subject=subject,action_sha256=action)),
    dict(pin,id=repair_id,at=ts(6),by=actor,kind="journey",commit=None,
         data=dict(act="outcome_repair",boundary_sha256=boundary["boundary_sha256"],scope=site["scope"],expectation_sha256=site["expectation_sha256"],
            move=site["move"],installation_sha256=site["installation_sha256"],owner="requester",reference=authority_id,miss=miss_id,miss_sha256="1"*64,
            site=site,promotion=hold_id,authority_id=authority_id,authority_at=authority_at,action_sha256=action)),
    dict(pin,id=effect_id,at=ts(7),by=actor,kind="journey",commit=subject["commit"],
        data=dict(act="outcome_repair_effect",status="observed",scope=site["scope"],move=site["move"],boundary_sha256=boundary["boundary_sha256"],
            action_sha256=action,repair_record=repair_id))]
settlement["recovery_action_sha256"] = action
outcome["recovery"] = dict(hold=hold_id,miss=miss_id,repair=repair_id,effect=effect_id,authority_id=authority_id,authority_at=authority_at,
    actor=actor,project="checkout",move=site["move"],release_sha256=site["release_sha256"],order_ref=ref,
    boundary_sha256=boundary["boundary_sha256"],installation_sha256=site["installation_sha256"],
    evidence_sha256=subject["service_evidence_sha256"],action_sha256=action)
def journal_rows(rows):
    save("outcome.json.journal/ship.jsonl", "\n".join(map(json.dumps,rows)))
journal_rows(journal)
assessor.observer_proof(order,outcome)
def check_receiver_observations():
    pins = dict(receiver_sha256=link["receiver_sha256"],receiver_contract_sha256=merged["receiver"]["contract_sha256"],
                paired_sha256=merged["paired_sha256"])
    def read(rows, service=serving):
        return assessor.receiver_observation_proof(link,merged,service,
            dict(installation=rows[0],service_windows=[dict(observation=rows[2]),dict(observation=rows[3])]),
            dict(data=rows[1]))
    rows = [pins.copy() for _ in range(4)]
    assert read(rows) == pins
    reason = "receiver differs between approval, activation and observed recovery"
    for key in pins:
        for row in rows:
            previous = row.pop(key)
            reject(reason,read,rows)
            row[key] = "0"*64
            reject(reason,read,rows)
            row[key] = previous
    # A matching claim on every side of an observation is still untrusted
    # until it agrees with the independently opened admission and merge.
    wrong = assessor.sha(b"other serving pair")
    reject(reason,read,[dict(r,paired_sha256=wrong) for r in rows],dict(serving,paired_sha256=wrong))
    reject(reason,read,[dict(r,receiver_sha256=wrong) for r in rows],
           dict(serving,receiver=dict(serving["receiver"],receiver_sha256=wrong)))
check_receiver_observations()
for field, value in (("observed_at",ts(4)),("ended_at","2025-12-31T23:55:03.000Z")):
    signed = outcome["records"][0]["signed"]
    signed[field] = value
    journal_rows(journal)
    reject("observation unavailable or stale at the decision", assessor.observer_proof, order, outcome)
    signed[field] = ts(3)
journal_rows([*journal[:3],dict(journal[3],at=ts(8)),*journal[4:]])
reject("recovery authorized out of order", assessor.observer_proof, order, outcome)
journal_rows(journal[:4]+journal[5:])
reject("incomplete or ambiguous recovery", assessor.observer_proof, order, outcome)
journal_rows([*journal[:2],dict(journal[2],data=dict(journal[2]["data"],action_sha256="f"*64)),*journal[3:]])
reject("repair was not fenced by the missed customer result", assessor.observer_proof, order, outcome)
journal_rows(journal)
sample = outcome["service_windows"][1]["observation"]
first_read, last_read = sample["sampled_at"]
for marks in (None, [], [first_read], [first_read,first_read], [last_read,first_read],
              [ts(8),last_read], [first_read,ts(10)], [first_read,ts(11)]):
    sample["sampled_at"] = marks
    reject("service readings must complete inside the signed window", assessor.observer_proof, order, outcome)
sample["sampled_at"] = [first_read,last_read]
for close_at in (last_read, ts(11)):
    sample["closing_sample_at"] = close_at
    reject("closing read must follow the window before attestation", assessor.observer_proof, order, outcome)
sample["closing_sample_at"] = ts(10)
closing = sample.pop("closing_counts")
reject("closing service state differs from signed readings", assessor.observer_proof, order, outcome)
sample["closing_counts"] = dict(closing, payment=failed)
reject("closing service state differs from signed readings", assessor.observer_proof, order, outcome)
sample["closing_counts"] = closing
sample["healthy_reads"]["serving"] = True
reject("service health unavailable during observation", assessor.observer_proof, order, outcome)
sample["healthy_reads"]["serving"] = 2
sample["counts"]["orders"][1] = dict(ordinary,shipments=True)
reject("independent order effects disagree", assessor.observer_proof, order, outcome)
sample["counts"]["orders"][1] = ordinary
saved_recovery = outcome["recovery"]
outcome["recovery"] = dict(saved_recovery,effect=hold_id)
reject("repair or retained effect differs from authenticated action", assessor.observer_proof, order, outcome)
outcome["recovery"] = saved_recovery

# Even coherent recovery reports are insufficient without the independent
# scoped Hub authority row and the terminal worker result in that store.
import sqlite3
scoped_link = dict(link,project="checkout",actor="requester",approval=dict(id="5",actor=actor,approved_at=ts(1)),
                   receiver_authorization=dict(actor="receiver-viewer",grant_id=4))
merged = dict(merged,approval=dict(merged["approval"],approved_at=ts(1)))
audit = dict(org=link["org"],repo=link["repo"],project="checkout",item=link["queue_item_id"],requester="requester",
             invocation=link["invocation_id"],change=link["change"],trace_id=link["trace_id"],request_sha256=link["request_sha256"],
             hold=hold_id,miss=miss_id,action_sha256=action)
store = root / "tenancy-install/linked-installation/control.db"
store.parent.mkdir(parents=True)
with sqlite3.connect(store) as db:
    db.executescript("create table actions(id integer,ts text,actor text,detail text,org_id text,target text,kind text,result text);"
        "create table queue_operation_keys(digest text,start_receipt text);"
        "create table queue_items(id text,org_id text,repo text,ref text,trace_id text,state text,kind text,finished_at text,result text,attempts integer,lease_epoch integer);")
    db.execute("insert into queue_items values (?,?,?,?,?,?,?,?,?,?,?)",
        (link["queue_item_id"],link["org"],link["repo"],link["change"],link["trace_id"],"done","start",ts(1),assessor.encoded(result).decode(),0,1))
    reject("retained Hub audit recovery decision differs", assessor.recovery_authority_proof, scoped_link, merged, worker, outcome, journal)
    db.execute("insert into actions values (?,?,?,?,?,?,?,?)",
        (7,authority_at,f"user:{actor}@{link['org']}",assessor.encoded(audit).decode(),link["org"],link["queue_item_id"],"ship.recovery.approve","ok"))
    db.execute("insert into actions values (?,?,?,?,?,?,?,?)",
        (5,ts(1),f"user:{actor}@{link['org']}",None,link["org"],"requester","member.scope","ok"))
    start_id = "rq-ui-" + hashed([[link["org"],"requester"],link["invocation_id"]])
    start_key = assessor.sha(("hub-retry:" + hashed([None,start_id])).encode())
    db.execute("insert into queue_operation_keys values (?,?)",
        (start_key,assessor.encoded(dict(state="accepted",mode="queued",item_id=link["queue_item_id"])).decode()))
assessor.recovery_authority_proof(scoped_link, merged, worker, outcome, journal)
for wrong_time in (ts(0), ts(2)):
    reject("Hub recovery was not authorized after this worker completion", assessor.recovery_authority_proof, scoped_link,
           dict(merged,approval=dict(merged["approval"],approved_at=wrong_time)), worker, outcome, journal)
with sqlite3.connect(store) as db:
    db.execute("update queue_items set finished_at=?", (ts(2),))
reject("Hub recovery was not authorized after this worker completion", assessor.recovery_authority_proof,
       scoped_link, merged, worker, outcome, journal)
with sqlite3.connect(store) as db:
    db.execute("update queue_items set finished_at=?", (ts(1),))
    db.execute("update actions set detail=?", (assessor.encoded(dict(audit,miss=restored_id)).decode(),))
reject("retained Hub audit recovery decision differs", assessor.recovery_authority_proof, scoped_link, merged, worker, outcome, journal)

# Matching screen and learning receipts must still have the original scoped
# intake, terminal worker proof and both stored parts of the observation.
def retained_learning():
    terminal = dict(worker["completion_proof"],program_sha256=structural_program_sha,consent_sha256="d"*64)
    observed_worker = dict(worker,completion_proof=terminal)
    item, org = scoped_link["queue_item_id"], scoped_link["org"]
    identity = {k: scoped_link[k] for k in ("host","org","repo","actor","invocation_id","trace_id","request_sha256","expectation_sha256")}
    identity["item_id"] = item
    admission = dict(identity, installation_id=link["installation_id"], repository_id=link["repository_id"],
                     approval_id=scoped_link["approval"]["id"], project="checkout", change=link["change"],
                     receiver_sha256=receiver_hash, receiver_scope_id=link["receiver_scope_id"],
                     receiver_actor="receiver-viewer", receiver_grant_id=4)
    details = dict(change=link["change"], order_ref=ref, boundary_sha256=boundary["boundary_sha256"],
                   retained_failure=dict(record=miss_id, sha256="1"*64), measurement=dict(record=restored_id, sha256="2"*64),
                   broker=dict(order_sha256=hashed(order)), credit=dict(issued=True, window="met", earlier_failure_retained=True))
    body = dict(identity, schema="loki.linked-learning/1", scope="offline_simulation", installation_id=link["installation_id"],
                repository_id=link["repository_id"], measurement_sha256="2"*64, retained_failure_sha256="1"*64,
                broker_sha256=hashed(details["broker"]), metric="order_errors", before_errors=1, after_errors=0,
                window_seconds=1, recovery=outcome["recovery"])
    credit = dict(body, evidence_sha256=hashed(dict(body=body, details=details)), signature=fake_signature)
    review = dict(details, learning_credit=credit, evidence_sha256=credit["evidence_sha256"])
    learning = dict(identity, schema="loki.enterprise-learning/1", scope="offline_simulation", recovery=outcome["recovery"],
                    credit_sha256=hashed(credit), evidence_sha256=credit["evidence_sha256"], attachment_before="pending",
                    consent_evidence=dict(program_sha256=terminal["program_sha256"],consent_sha256=terminal["consent_sha256"],
                                          missing_plan_held=True,changed_drive_held=True,restored=True),
                    recovery_evidence=dict(authority_rechecked=True, absent_authority_held=True),
                    checks=dict(pending=200, authorized=200, wrong_tenant=404, revoked=401, owner_write_refused=404, edited_credit_refused=True))
    mark("learning.log", "ENTERPRISE_LEARNING", learning)
    observed = dict(outcome, learning_credit=credit)
    reject("learning digest differs from reviewed evidence", assessor.learning_proof, scoped_link, observed,
           dict(review, measurement=dict(details["measurement"], record=miss_id)), learning, observed_worker)
    parts = [(6,"admission","bound",admission), (8,"worker","observed",terminal),
             (9,"rehearsal","observed",dict(credit,recovery=None)), (10,"recovery","observed",credit["recovery"])]
    with sqlite3.connect(store) as db:
        # Restore the earlier authority mutation before isolating learning failures.
        db.execute("update actions set detail=? where id=7", (assessor.encoded(audit).decode(),))
        db.execute("update actions set detail=null where id=5")
        db.executemany("insert into actions (id,ts,actor,detail,org_id,target,kind,result) values (?,?,?,?,?,?,?,?)",
            [(n,ts(1 if n==6 else n+3),"service:offline-rehearsal",assessor.encoded(data).decode(),org,item,"learning.offline_"+name,status)
             for n,name,status,data in parts])
    assessor.learning_proof(scoped_link, observed, review, learning, observed_worker)
    with sqlite3.connect(store) as db:
        for sql in ("delete from actions where id=10", "update actions set target='other' where id=6",
                    "update actions set detail='{}' where id=8", "update actions set actor='other' where id=9",
                    "update actions set result='held' where id=10", "insert into actions select * from actions where id=9",
                    "update actions set detail='{}' where id=10", "update actions set id=4 where id=6"):
            db.execute("savepoint learning_edit")
            db.execute(sql)
            reject("retained Hub learning records differ", assessor.retained_learning_proof, db, scoped_link, credit, observed_worker)
            db.execute("rollback to learning_edit")
            db.execute("release learning_edit")
        db.execute("insert into actions select 11,ts,actor,detail,org_id,target,kind,result from actions where kind='member.scope'")
        reject("learning grant was superseded", assessor.retained_learning_proof, db, scoped_link, credit, observed_worker)
        db.rollback()
retained_learning()

# Equal intake and tenancy claims must still agree with the retained Hub.
def retained_portfolio(db):
    company = "enterprise-portfolio"
    groups = [(f"enterprise-{n:02}", [f"enterprise-{n:02}/repo-{j:03}" for j in range(1, 14 if n <= 12 else 13)])
              for n in range(1, 25)]
    inventory = [name for _, names in groups for name in names]
    projects = [(org, "checkout", repo) for org, repos in groups for repo in repos]
    owner, removed = "enterprise-request-owner", "enterprise-revoked-operator"
    people = ["enterprise-scope-admin"] + [f"enterprise-user-{n:03}" for n in range(2, 101)]
    people[24], people[96] = owner, removed
    roles = ["admin"] * 24 + ["operator"] * 24 + ["member"] * 24 + ["viewer"] * 24 + ["operator"] + ["admin"] * 3
    initial = sorted((groups[i % 24][0], user, roles[i]) for i, user in enumerate(people))
    db.executescript("create table actions(id,actor,org_id,target,result,detail,kind,ts);"
        "create table run_trust(source_id,run_id,org_id,state,why,marked_by,marked_at);"
        "create table orgs(id,owner,company_id);create table project_repos(org_id,project_id,repo);"
        "create table teams(org_id,id,provisioned);create table team_repos(org_id,team_id,repo);"
        "create table runs(org_id,source_id,run_id,origin_repo);"
        "create table memberships(org_id,user_id,role);create table company_members(company_id,user_id,role);"
        "create table member_scopes(org_id,user_id,scope,subject,set_by);"
        "create table api_tokens(org_id,user_id,name,created_at,revoked_at);create table identities(org_id,user_id,active);"
        "create table org_ready(org_id,repo,state,commit_sha,scan_id,test_cmd,first_error);")
    db.execute("insert into orgs values ('main',1,null)")
    for org, repos in groups:
        db.execute("insert into orgs values (?,0,?)", (org, company))
        db.executemany("insert into runs values (?,?,?,?)", [(org,org+'-src',f'run-{i+1}',repo) for i,repo in enumerate(repos)])
        for team, names in (("core", repos[:6]), ("operations", repos[6:])):
            db.execute("insert into teams values (?,?,0)", (org, team))
            db.executemany("insert into team_repos values (?,?,?)", [(org, team, r) for r in names])
    db.executemany("insert into project_repos values (?,?,?)", projects)
    db.executemany("insert into memberships values (?,?,?)", [p for p in initial if p[1] != removed])
    db.execute("insert into company_members values (?,?,'viewer')", (company, people[25]))
    initial_scopes = []
    for i, (user, role) in enumerate(zip(people, roles)):
        tenant_id, repos = groups[i % 24]
        if role == "member":
            initial_scopes.append((tenant_id, user, "team", "operations" if i % 2 else "core", "owner"))
        elif role == "viewer":
            initial_scopes.append((tenant_id, user, "repository", repos[0], "owner"))
    initial_scopes.sort()
    db.executemany("insert into member_scopes values (?,?,?,?,?)", initial_scopes)
    # Removing membership leaves these inactive, even for a person still in another tenant.
    db.executemany("insert into member_scopes values (?,?,'team','operations','owner')",
                   [(groups[i+12][0],people[i]) for i in range(12)])
    boot, revoked, audit_time = (f"2026-12-29T10:00:0{i}.000Z" for i in range(3))
    access_history = []
    for i in range(12):
        primary_group, secondary_group, user = groups[i][0], groups[i+12][0], people[i]
        db.executemany("insert into api_tokens values (?,?,?,?,?)", [
            (primary_group,user,user,boot,None), (secondary_group,user,user+"-secondary",boot,revoked)])
        db.execute("insert into identities values (?,?,0)", (secondary_group,user))
        db.execute("insert into actions values (?,?,?,?,'ok',null,'member.remove',?)",
                   (i+1, f"user:{people[i+12]}@{secondary_group}", secondary_group, user, audit_time))
        access_history.append((primary_group, secondary_group, user, i+1, audit_time, revoked))
    individual_org, individual = groups[99 % 24][0], people[99]
    transition_org, transition_user = groups[2][0], people[26]
    foreign_org = groups[3][0]
    db.executemany("insert into api_tokens values (?,?,?,?,?)", [
        (foreign_org,people[27],people[27],boot,None),
        (individual_org,individual,individual,boot,revoked), (transition_org,transition_user,transition_user,boot,None)])
    transitions = [(i, audit_time, f"user:{people[2]}@{transition_org}",
                    assessor.encoded(dict(previous_role=previous, current_role=current)).decode())
                   for i, previous, current in [(15,"operator","viewer"), (17,"viewer","operator")]]
    for i, ts, actor, detail in transitions:
        db.execute("insert into actions values (?,?,?,?,'ok',?,'member.set',?)", (i,actor,transition_org,transition_user,detail,ts))
    decisions = []
    for i, person, caller, destination, role, status, code in (
            (14,26,transition_org,transition_org,"operator",200,None),
            (16,26,transition_org,transition_org,"viewer",403,"scope_missing"),
            (19,26,transition_org,transition_org,"operator",200,None),
            (20,26,transition_org,foreign_org,"operator",404,"run_not_found"),
            (21,27,foreign_org,transition_org,"operator",404,"run_not_found")):
        request = f"role-review-12345678-1234-4321-9234-{i:012d}"
        actor, target = f"user:{people[person]}@{caller}", destination + "-src/run-1"
        if status == 200:
            decisions.append((i-1, audit_time, actor, "run.distrust", caller, target, "ok", request))
        detail = dict(request=request, method="POST", action="run.distrust", scope="runs:write",
                      org=caller, role=role, status=status, code=code)
        decisions.append((i, audit_time, actor, "enterprise.role_request", "main", target,
                          "allowed" if status == 200 else "denied", assessor.encoded(detail).decode()))
    db.executemany("insert into actions(id,ts,actor,kind,org_id,target,result,detail) values (?,?,?,?,?,?,?,?)", decisions)
    trust = [(transition_org+"-src", "run-1", transition_org, "not_trusted", decisions[3][7], decisions[3][2], audit_time)]
    db.executemany("insert into run_trust values (?,?,?,?,?,?,?)", trust)
    role_digest = hashed([transitions, decisions, trust])
    lists = []
    for i, (user, role) in enumerate(zip(people, roles)):
        org_id, repos = groups[i % 24]
        visible = repos[:1] if role == "viewer" else repos if role != "member" else repos[6:] if i % 2 else repos[:6]
        lists.append([org_id, user, role, visible])
    lists.extend([org_id, people[i], "viewer", repos[6:]] for i, (org_id, repos) in enumerate(groups[12:]))
    details = [[repo, people[24+i], 200, people[24+(i+1)%24], 404] for i, (_, repos) in enumerate(groups) for repo in repos]
    observed_access = hashed([lists, details])
    marker = dict(marker="12345678-1234-4321-9234-123456789abc", company=company, org=groups[0][0], project="checkout",
                  repo=inventory[0], access_matrix_sha256=observed_access,
                  inventory_sha256=assessor.sha("\n".join(inventory).encode()),
                  organisation_mapping_sha256=hashed(groups), project_mapping_sha256=hashed(projects), roles_sha256=hashed(initial),
                  access_history_sha256=hashed([access_history, (individual_org,individual,revoked), transitions]),
                  role_requests_sha256=role_digest, initial_scopes=dict(count=len(initial_scopes), sha256=hashed(initial_scopes)))
    db.execute("insert into actions values (30,'fixture:enterprise-matrix',?,?,'ok',?,'enterprise.matrix',null)",
               (groups[0][0],inventory[0],assessor.encoded(marker).decode()))
    matrix = dict(marker, audit_id=30)
    org, primary, peer = groups[0][0], inventory[0], inventory[1]
    host, project, item = "github.enterprise.test", "checkout", "q-12345678-1234-4321-9234-123456789abc"
    directory = assessor.root / "tenancy-install/linked-installation"
    directory.mkdir(parents=True)
    def fixture_git(folder, repo, name, value):
        checkout = directory / folder
        checkout.mkdir()
        def git(*args):
            return assessor.subprocess.check_output(["git", "-C", str(checkout), "-c", "core.hooksPath=/dev/null",
                 "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", *args],
                 env=dict(PATH=assessor.os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
                          GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0"), timeout=5).decode().strip()
        git("init", "-q", "-b", "main")
        git("remote", "add", "origin", f"https://{host}/{repo}.git")
        (checkout / name).write_bytes(assessor.encoded(value))
        git("add", "--", name)
        git("commit", "-qm", "pin fixture")
        return git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")
    receiver_head, receiver_tree = fixture_git("receiver-checkout", peer, "receiver-contract.json",
        dict(schema="loki.enterprise-receiver-contract/1", repository=peer, expected_amount=100, quoted_amount=97,
             cancelled_may_ship=False, ready_may_ship=True))
    receiver_hash = hashed(["loki.goal.receiver/1", host, peer, "refs/heads/main", receiver_head])
    receiver = dict(host=host, org=org, project=project, repo=peer, installation_id=31, repository_id=102,
                    base_ref="refs/heads/main", head=receiver_head, tree=receiver_tree, receiver_sha256=receiver_hash)
    manifest = dict(private=True, scripts=dict(test="node --test"))
    revision, _ = fixture_git("readiness-checkout", primary, "package.json", manifest)
    scope = dict(repo=primary, org=org, project=project, host=host)
    checked = "ready_" + "a"*24
    probe = dict(schema="loki.enterprise-readiness-probe/1", scope="offline_static_manifest", **scope,
                 change=primary+"#8", revision=revision, source="package.json", manifest_sha256=hashed(manifest),
                 checks=[dict(kind="test", command="npm test", source="package.json")], executed=False)
    probe_raw = assessor.encoded(probe) + b"\n"
    (directory / "readiness-probe.json").write_bytes(probe_raw)
    inspection = dict(schema="loki.enterprise-readiness-inspection/1", scope="offline_simulation", **scope,
        change=primary+"#8", revision=revision, repository_id=101, installation_id=31, generation=checked,
        scope_audit_id=36, result_audit_id=37, grant_revision=35, probe_sha256=assessor.sha(probe_raw), command_hint="npm test",
        static_manifest_observed=1, static_manifest_unread=299, runnable_ready=0, runnable_unread=300,
        native_checks_executed=False, readback_state="not_read", foreign_read=404, foreign_start=403,
        revoked_read=401, revoked_start=401)
    receiver_viewer = people[72]
    grantor = f"user:{people[0]}@{org}"
    db.executemany("insert into member_scopes values (?,?,'repository',?,?)",
                   [(org,user,primary,grantor) for user in (owner,removed)])
    db.execute("update member_scopes set subject=?,set_by=? where user_id=? and org_id=?", (peer,grantor,receiver_viewer,org))
    active_scopes = db.execute("select org_id,user_id,scope,subject,set_by from member_scopes "
                               "where (org_id,user_id) in (select org_id,user_id from memberships) order by 1,2,3,4,5").fetchall()
    assert (len(initial_scopes),len(active_scopes)) == (48,49)
    scopes = dict(initial=marker["initial_scopes"], retained=dict(count=len(active_scopes), sha256=hashed(active_scopes)))
    db.execute("insert into org_ready values (?,?,?,?,?,?,?)", (org, primary, "not_read", revision,
        "repo:" + checked, "npm test", "Static inspection only. The build and tests were not run."))
    scope_audit = dict(scope, grant_revision=35)
    for action, actor, target, kind, result, detail in [
        (3, "user:enterprise-scope-admin@enterprise-01", receiver_viewer, "member.scope", "ok", {}),
        (4, "owner", item, "goal.receiver_scope", "bound", receiver),
        (5, "service:tenancy", primary, "repo.scope_changed", "recorded", {}),
        (6, "owner", checked, "org.scan_scope", "bound", scope_audit),
        (7, "owner", checked, "org.scan_result", "recorded", dict(scope_audit, commit=revision, state="not_read",
            inspection="static_manifest", inspection_sha256=assessor.sha(probe_raw))),
        (8, "service:offline-rehearsal", item, "learning.offline_admission", "bound", dict(receiver_scope_id=34, receiver_sha256=receiver_hash, receiver_actor=receiver_viewer, receiver_grant_id=33)),
    ]:
        db.execute("insert into actions values (?,?,?,?,?,?,?,null)",
                   (action+30, actor, org, target, result, assessor.encoded(detail).decode(), kind))
    intake = dict(matrix=matrix, active_scopes=scopes["retained"], approval=dict(id="32"), repository_names_sha256=marker["inventory_sha256"], **scope,
        change=primary+"#8", queue_item_id=item, repository_id=101, installation_id=31, receiver=receiver,
        receiver_sha256=receiver_hash, receiver_scope_id=34, readiness_inspection=inspection,
        receiver_authorization=dict(actor=receiver_viewer, role="viewer", grant_id=33, granted_by=people[0],
            scope="repository_read_only", read_status=200, start_status=403))
    tenant = dict(matrix=matrix, inventory_sha256=marker["inventory_sha256"],
        portfolio=dict(organisation_mapping_sha256=hashed(groups), readiness=dict(repos=300, ready=0, not_yet=0, not_read=300)),
        readiness_scope=dict(observed_rows=0), access_controls=dict(same_person_foreign_refused=12, role_review=[400,200,403,200,200,400]))
    retained = assessor.portfolio_proof(db, intake, tenant, inventory)
    static = dict(**scope, repository_id=101, installation_id=31, revision=inspection["revision"], probe_sha256=assessor.sha(probe_raw))
    paired = [
        dict(**scope, repository_id=101, installation_id=31, role="writer"),
        dict(**{k: receiver[k] for k in ("host","org","project","repo","repository_id","installation_id","head","tree")},
             role="read_only_receiver")]
    assert retained == dict(matrix_sha256=hashed(matrix), access_matrix_sha256=observed_access, users_at_intake=100, member_scopes=scopes,
        role_transitions_retained=2, role_http_evidence="retained_local_audit", role_requests_sha256=role_digest,
        active_memberships=99, organisations=24, repositories=300, teams=48,
        static_manifest_observed=1, static_manifest_unread=299, runnable_ready=0, runnable_unread=300,
        receiver_sha256=receiver_hash, readiness_probe_sha256=assessor.sha(probe_raw),
        static_manifest_identity=static, paired_repository_identities=paired)
    def coverage(trace=retained, complete=False, **checks):
        return assessor.repository_coverage(trace, checks, {}, {}, {}, complete, len(inventory))
    part = coverage(inventory=True)
    assert part["inventory"] == dict(expected=300, registered=300, users_at_intake=100,
        active_memberships=99, organisations=24, teams=48)
    assert part["permissions"] == dict(scope="simulated_hub_routes", scoped_lists=112, listed_repository_decisions=33600,
                                        member_scopes=scopes,
                                        role_review=dict(evidence="retained_local_audit", action="run.distrust",
                                            allowed_writes=2, downgraded_refusals=1, foreign_refusals=2, sha256=role_digest),
                                        operator_detail_reads=300, foreign_operator_refusals=300, sha256=observed_access)
    assert part["readiness"] == dict(static_manifest_observed=1, static_manifest_unread=299,
        runnable_ready=0, runnable_unread=300, manifest=static)
    assert all(path is None for path in part["paths"].values())
    assert part["independent_decisions"] == dict(status="unavailable", correct_eligible=None,
        incorrect_eligible=None, false_approvals=None, false_holds=None, undecided=None)
    for trace in ({}, dict(retained, static_manifest_observed=True), dict(retained, runnable_ready=300),
                  dict(retained, member_scopes=None), dict(retained, member_scopes=dict(scopes, retained=scopes["initial"])),
                  dict(retained, role_http_evidence="fixture_reported"), dict(retained, role_requests_sha256=None),
                  dict(retained, access_matrix_sha256=hashed([lists, details[:-1]]))):
        unavailable = coverage(trace=trace, inventory=True)
        assert unavailable["inventory"]["registered"] is None and unavailable["readiness"]["manifest"] is None
    assert coverage()["inventory"]["registered"] is None
    started = dict(retained, issue=intake["change"], item=item, request_sha256=hashed("request"),
        merged_commit="a"*40, group_sha256=hashed("group"), release_sha256=hashed("release"),
        boundary_sha256=hashed("boundary"), credit_sha256=hashed("credit"))
    assessment = coverage(trace=started, inventory=True, complete=True)
    assert assessment["paths"]["paired_issue"]["repositories"] == paired
    assert assessment["paths"]["two_writer"] is None
    unrelated = dict(item_id="q-cb3db205-878f-4a80-a797-cce1752b101a", program="a"*16,
        protected_sha256=hashed("local protected"), evidence_sha256=hashed("local writers"),
        members=[dict(host="github.com", repo=repo, base_sha="b"*40)
                 for repo in ("writer-demo/api","writer-demo/fulfillment")],
        stages=[dict(environment=e, move_id="ship-20261230T135000Z-" + str(i)*6,
                     children=[dict(repo=repo, head="d"*40, deploy_id="ship-20261230T135100Z-" + str(j)*6)
                               for j,repo in enumerate(("writer-demo/api","writer-demo/fulfillment"), 1)])
                 for i,e in enumerate(("preview","staging"), 1)])
    writer_only = assessor.repository_coverage(retained, dict(scoped_writer_rehearsal=True), {}, {}, unrelated, False, 300)
    assert writer_only["paths"]["paired_issue"] is None
    assert writer_only["inventory"]["registered"] is None
    assert [r["repo"] for r in writer_only["paths"]["two_writer"]["repositories"]] == ["writer-demo/api","writer-demo/fulfillment"]
    assert writer_only["independent_decisions"]["false_holds"] is None
    candidate = "f"*40
    row = dict(revision=candidate, checks=dict(inventory=True), repository_coverage=assessment,
        lifecycle=dict(mode="standalone", trace=started, blocked_link=None))
    link = dict(intake, request_sha256=started["request_sha256"])
    merge = dict(merge_commit=started["merged_commit"], group_receipt_sha256=started["group_sha256"],
        artifact=dict(archive_sha256=started["release_sha256"]))
    retained_evidence = {"tenancy-install/linked-installation/readiness-probe.json": assessor.sha(probe_raw)}
    def portable(case=row, binding=None, source=link, merged=merge, evidence=retained_evidence):
        return assessor.retained_repository_coverage(case, candidate, binding or {}, source, merged, {}, {}, {}, evidence,
            dict(boundary_sha256=started["boundary_sha256"]), dict(credit_sha256=started["credit_sha256"]))
    assert portable()["candidate"] == dict(revision=candidate, distribution=None)
    assert portable(source=dict(link, active_scopes=scopes["initial"])) is None
    assert portable(source=dict(link, active_scopes=None)) is None
    swapped = dict(started, role_requests_sha256=hashed("other role review"))
    assert portable(case=dict(row, lifecycle=dict(row["lifecycle"], trace=swapped),
                              repository_coverage=coverage(trace=swapped, complete=True, inventory=True))) is None
    # Matching omissions in the check and reconstructed coverage cannot certify a full lifecycle.
    for partial_checks in ({}, {"inventory": False}, {"inventory": 1}):
        partial = assessor.repository_coverage(started, partial_checks, {}, {}, {}, True, len(inventory))
        assert portable(case=dict(row, checks=partial_checks, repository_coverage=partial)) is None
    short = dict(started, paired_repository_identities=paired[:1])
    assert portable(case=dict(row, lifecycle=dict(row["lifecycle"], trace=short),
                              repository_coverage=coverage(trace=short, inventory=True, complete=True))) is None
    with_single = dict(row, checks=dict(row["checks"],single_rehearsal=True), single_rehearsal=single_fixture,
        repository_coverage=assessor.repository_coverage(started,dict(inventory=True,single_rehearsal=True),
            {},{},{},True,300,single_fixture))
    def portable_single(raw):
        return assessor.retained_repository_coverage(with_single,candidate,{},link,merge,{},{},{},retained_evidence,
            dict(boundary_sha256=started["boundary_sha256"]),dict(credit_sha256=started["credit_sha256"]),raw)
    retained_single = portable_single(single_fixture)
    assert retained_single["paths"]["single_rehearsal"]["evidence"] == "fixture_reported"
    assert retained_single["paths"]["single_rehearsal"]["endpoint_evidence"] == "fixture_reported"
    assert retained_single["paths"]["single_rehearsal"]["host"] == "github.enterprise.test:8443"
    assert retained_single["readiness"] == assessment["readiness"]
    assert portable_single(dict(single_fixture,missed_sha256="f"*64)) is None
    assert portable_single(dict(single_fixture,host="github.enterprise.test:9443")) is None
    assert portable_single(None) is None
    # Both views and even the supplied digest table may repeat the same
    # attractive claim. The independent reader still needs the original files.
    claimed = dict(scope="offline_fixture", item=link["queue_item_id"], outcome="missed_repaired_and_observed",
                   evidence_sha256=hashed("JSON"), order_file_sha256=hashed("SQLite"))
    apparent = dict(row["checks"],paired_rehearsal=True)
    alleged = dict(row, checks=apparent, paired_rehearsal=claimed, repository_coverage=assessor.repository_coverage(
        started, apparent, {}, {}, {}, True, 300, None, claimed))
    pins = {**retained_evidence, "paired-receiver.json":claimed["evidence_sha256"],
            "paired-receiver.json.sqlite":claimed["order_file_sha256"]}
    for supplied in (None, claimed, dict(claimed, evidence_sha256=hashed("other"))):
        assert assessor.retained_repository_coverage(alleged,candidate,{},link,merge,{},{},{},pins,
            dict(boundary_sha256=started["boundary_sha256"]),dict(credit_sha256=started["credit_sha256"]),
            None,supplied,assessor.root) is None
    assert alleged["repository_coverage"]["paths"]["paired_issue"] == assessment["paths"]["paired_issue"]
    assert alleged["repository_coverage"]["readiness"] == assessment["readiness"]
    assert portable(evidence={}) is None
    assert portable(source=dict(link, receiver=dict(receiver, repository_id=101))) is None
    assert portable(merged=dict(merge, merge_commit="b"*40)) is None
    forged = dict(assessment, independent_decisions=dict(assessment["independent_decisions"], false_approvals=0))
    assert portable(case=dict(row, repository_coverage=forged)) is None
    released = dict(row, lifecycle=dict(row["lifecycle"], mode="post_release"))
    receipt_pins = dict(revision=candidate, matched=True, package_sha256=hashed("package"),
        distribution_receipt_sha256=hashed("independent distribution"))
    assert portable(case=released, binding=receipt_pins)["candidate"]["distribution"] == {
        k:receipt_pins[k] for k in ("package_sha256","distribution_receipt_sha256")}
    assert portable(case=released, binding=dict(receipt_pins, revision="e"*40)) is None
    altered = dict(matrix, roles_sha256="0"*64)
    reject("permission matrix not retained through intake", assessor.portfolio_proof, db, intake, dict(tenant,matrix=altered), inventory)
    reject("matrix disagrees with the installed inventory", assessor.portfolio_proof, db,
           dict(intake,matrix=altered), dict(tenant,matrix=altered), inventory)
    # Identical claims in the two inputs cannot hide missing reads or substituted access.
    for altered_access in (hashed([lists, details[:-1]]), hashed([lists[::-1], details]),
                           hashed([lists, [details[0][:-1]+[200]] + details[1:]])):
        forged_access = dict(matrix, access_matrix_sha256=altered_access)
        reject("matrix disagrees with the installed inventory", assessor.portfolio_proof, db,
               dict(intake,matrix=forged_access), dict(tenant,matrix=forged_access), inventory)
        assert portable(source=dict(link, matrix=forged_access)) is None
    forged_history = dict(matrix, access_history_sha256="e"*64)
    reject("matrix disagrees with the installed inventory", assessor.portfolio_proof, db,
           dict(intake,matrix=forged_history), dict(tenant,matrix=forged_history), inventory)
    forged_initial = dict(matrix, initial_scopes=scopes["retained"])
    reject("matrix disagrees with the installed inventory", assessor.portfolio_proof, db,
           dict(intake,matrix=forged_initial), dict(tenant,matrix=forged_initial), inventory)
    reject("retained role, revocation or project scope differs", assessor.portfolio_proof, db,
           dict(intake,active_scopes=scopes["initial"]), tenant, inventory)
    reject("retained readiness scope or result audit differs", assessor.portfolio_proof, db,
           dict(intake, readiness_inspection=dict(inspection, probe_sha256="8"*64)), tenant, inventory)
    reject("retained receiver scope differs from the portfolio", assessor.portfolio_proof, db,
           dict(intake, receiver=dict(receiver, head="8"*40)), tenant, inventory)
    for sql, reason in (
        ("delete from actions where id=1", "retained secondary revocation or live primary token changed"),
        ("update api_tokens set revoked_at=null where org_id='enterprise-13' and name like '%-secondary'", "retained secondary revocation or live primary token changed"),
        ("delete from actions where id=15", "retained direct revocation or role transition changed"),
        ("update actions set detail=null where id=15", "retained membership transitions do not prove downgrade and restoration"),
        ("""update actions set detail='{"previous_role":"operator","current_role":"operator"}' where id=15""",
         "retained membership transitions do not prove downgrade and restoration"),
        ("update actions set detail=(select detail from actions where id=15) where id=17",
         "retained membership transitions do not prove downgrade and restoration"),
        ("delete from actions where id=13", "retained role requests or authorized writes differ"),
        ("update actions set actor='owner' where id=16", "retained role requests or authorized writes differ"),
        ("update actions set id=22 where id=16", "retained role requests or authorized writes differ"),
        ("update actions set detail=(select detail from actions where id=14) where id=19", "retained role requests or authorized writes differ"),
        ("update actions set target='enterprise-03-src/run-1' where id=20", "retained role requests or authorized writes differ"),
        ("update actions set org_id='enterprise-04' where id=21", "retained role requests or authorized writes differ"),
        ("update actions set detail=replace(detail,'scope_missing','run_not_found') where id=16", "retained role requests or authorized writes differ"),
        ("update actions set detail=replace(detail,'viewer','operator') where id=16", "retained role requests or authorized writes differ"),
        ("insert into api_tokens select org_id,user_id,'other',created_at,null from api_tokens where name='enterprise-user-027'",
         "retained role requests or authorized writes differ"),
        ("update actions set detail=replace(detail,'run.distrust','run.mark') where id=19", "retained role requests or authorized writes differ"),
        ("update actions set result='allowed' where id=21", "retained role requests or authorized writes differ"),
        ("insert into actions select * from actions where id=21", "retained role requests or authorized writes differ"),
        ("update run_trust set why=(select detail from actions where id=13)", "retained role requests or authorized writes differ"),
        ("delete from runs where origin_repo='enterprise-24/repo-012'", "linked installation lost an original repository run"),
        ("insert into memberships values ('enterprise-01','enterprise-revoked-operator','operator')", "retained role, revocation or project scope differs"),
        ("update member_scopes set subject='enterprise-01/repo-002'", "retained role, revocation or project scope differs"),
        ("delete from member_scopes where user_id='enterprise-user-072'", "retained role, revocation or project scope differs"),
        ("update member_scopes set subject='core' where user_id='enterprise-user-072'", "retained role, revocation or project scope differs"),
        ("update member_scopes set subject='enterprise-24/repo-002' where user_id='enterprise-user-096'", "retained role, revocation or project scope differs"),
        ("update member_scopes set set_by='other' where user_id='enterprise-user-096'", "retained role, revocation or project scope differs"),
        ("insert into member_scopes values ('enterprise-24','enterprise-user-048','team','core','owner')", "retained role, revocation or project scope differs"),
        ("update teams set provisioned=1 where org_id='enterprise-24' and id='operations'", "linked installation lost a team or repository"),
        ("delete from teams where org_id='enterprise-24' and id='operations'", "linked installation lost a team or repository"),
        ("update project_repos set project_id='other' where repo='enterprise-24/repo-012'", "linked installation lost a team or repository"),
        ("delete from actions where id=34", "missing exact owner receiver scope bound to intake"),
        ("update org_ready set state='ready'", "retained readiness row differs"),
        ("delete from actions where id=37", "retained readiness scope or result audit differs"),
        ("insert into actions select 39,actor,org_id,target,result,detail,kind,ts from actions where id=35", "retained readiness scope was superseded"),
        ("insert into actions select * from actions where kind='enterprise.matrix'", "missing or conflicting original permission audit")):
        db.execute("savepoint mutation")
        db.execute(sql)
        reject(reason, assessor.portfolio_proof, db, intake, tenant, inventory)
        db.execute("rollback to mutation")
        db.execute("release mutation")
portfolio_root = assessor.root
assessor.root = portfolio_root / "assessor-portfolio-source"
try:
    with sqlite3.connect(":memory:") as portfolio_db:
        retained_portfolio(portfolio_db)
finally:
    assessor.root = portfolio_root
PYVERDICT
verdict_pid=$!

echo "TEST: Docker COPY and release zip sources exist"

out="$(python3 -I - "$ROOT" 2>&1 <<'PY'
import fnmatch, os, re, shlex, subprocess, sys
root = sys.argv[1]
os.chdir(root)
tracked = subprocess.run(["git", "ls-files"], capture_output=True, text=True, check=True).stdout.split("\n")
tracked = [t for t in tracked if t]

# Built before the image build, never committed: the docker-build job in release.yml must build it.
_rel = open(".github/workflows/release.yml").read()
BUILT_BEFORE_IMAGE = {"loki-ts/dist"} if re.search(r"Build loki-ts dist[^\n]*\n\s+working-directory: loki-ts\n\s+run: \|[\s\S]*?bun run build", _rel) else set()

def exists(src):
    src = src.rstrip("/")
    if src in BUILT_BEFORE_IMAGE:
        return True
    if any(c in src for c in "*?["):
        return any(fnmatch.fnmatch(t, src) for t in tracked)
    return any(t == src or t.startswith(src + "/") for t in tracked)

def res(label, bad_list):
    print(("OK " if not bad_list else "NO ") + label + ((" :: " + " ".join(bad_list)) if bad_list else ""))

# --- Dockerfiles: COPY instructions without --from= -------------------------
ignore = [l.strip() for l in open(".dockerignore") if l.strip() and not l.startswith("#")]
ignored_top = {l.rstrip("/") for l in ignore if not l.startswith("!") and not any(c in l for c in "*?[/") or (l.endswith("/") and l.count("/") == 1)}
reincluded = {l[1:].split("/")[0].rstrip("/") for l in ignore if l.startswith("!")}
for df in ("docker/Dockerfile", "docker/Dockerfile.sandbox"):
    text = open(df).read().replace("\\\n", " ")
    missing, ignored = [], []
    n = 0
    for line in text.split("\n"):
        if not re.match(r"\s*COPY\s", line):
            continue
        toks = shlex.split(line)[1:]
        flags = [t for t in toks if t.startswith("--")]
        args = [t for t in toks if not t.startswith("--")]
        if any(f.startswith("--from") for f in flags):
            continue
        for src in args[:-1]:
            n += 1
            if not exists(src):
                missing.append(src)
            top = src.split("/")[0]
            if top in ignored_top and top not in reincluded and not src.startswith("tests/docker"):
                ignored.append(src)
    res("%s: %d COPY sources exist in git" % (df, n), missing)
    res("%s: copies all of loki-ts/dist, the chunks beside loki.js included" % df, [] if re.search(r"(?m)^COPY [^\n]*loki-ts/dist/ ", text) else ["loki-ts/dist/"])
    res("%s: .dockerignore keeps every COPY source" % df, ignored)
    if n < 10:
        res("%s: parsed too few COPY lines (%d)" % (df, n), ["parse"])

# --- release.yml: Claude Code zip copy ---------------------------------------
yml = open(".github/workflows/release.yml").read()
a = yml.index("name: Create release artifacts")
b = yml.index("name: Create Git Tag", a)
step = yml[a:b].replace("\\\n", " ")
srcs = []
for m in re.finditer(r"for\s+\w+\s+in\s+([^;]+?);\s*do", step):
    srcs += m.group(1).split()
for line in step.split("\n"):
    m = re.match(r"\s*cp\s+(.*)$", line)
    if not m:
        continue
    toks = [t for t in shlex.split(m.group(1), comments=True) if not t.startswith(("-", ">", "2>")) and t != "||" and t != "true"]
    srcs += toks[:-1]  # the last word is the destination; every word before it is a source
srcs = [s for s in srcs if not s.startswith(("release", "$"))]
missing = [s for s in dict.fromkeys(srcs) if not exists(s) and s != "LICENSE"]
res("release.yml zip step: %d copied sources exist in git" % len(set(srcs)), missing)
res("release.yml zip step: ships the script `loki export vibe-kanban` runs by path", [s for s in ("scripts/sync-to-vibe-kanban.sh",) if s not in srcs])
if len(set(srcs)) < 10:
    res("release.yml zip step: parsed too few sources (%d)" % len(set(srcs)), ["parse"])

# --- Build stages that copy loki-ts/src must also copy every loki-ts file it imports from outside src/ ---
import os, glob
IMPORT_RE = re.compile(r"""from\s+["'](\.\.[^"']+)["']""")
outside = set()
for f in glob.glob("loki-ts/src/**/*.ts", recursive=True):
    for m in IMPORT_RE.finditer(open(f, encoding="utf-8").read()):
        tgt = os.path.normpath(os.path.join(os.path.dirname(f), m.group(1)))
        if tgt.startswith("loki-ts/") and not tgt.startswith("loki-ts/src/"):
            outside.add(tgt)
for df in ("docker/Dockerfile", "deploy/hub/Dockerfile"):
    # per build stage: a stage that copies loki-ts/src and builds from it must copy what src/ imports
    for i, stage in enumerate(re.split(r"(?m)^FROM\s", open(df).read())[1:], 1):
        lines = [l for l in stage.split("\n") if re.match(r"\s*COPY\s", l) and "--from" not in l]
        copied = [a.rstrip("/") for l in lines for a in shlex.split(l)[1:-1] if not a.startswith("--")]
        if "loki-ts/src" not in copied:
            continue
        gaps = sorted(t for t in outside if not any(t == c or t.startswith(c + "/") for c in copied))
        res("%s stage %d: loki-ts files imported from outside src/ are copied (%d)" % (df, i, len(outside)), gaps)
# --- #658: a repo-root directory the engine loads by path at run time (not by import) must be in the runtime image ---
flags = open("loki-ts/src/providers/claude_flags.ts", encoding="utf-8").read()
needs = sorted({"/".join(m.group(1).replace('"', "").split(", ")[:-1]) for m in re.finditer(r'resolvePath\(moduleDir(?:, "\.\.")+, ((?:"[\w.-]+"(?:, )?)+)\)', flags)})
last = re.split(r"(?m)^FROM\s", open("docker/Dockerfile").read())[-1]
got = [a.rstrip("/") for l in last.split("\n") if re.match(r"\s*COPY\s", l) and "--from" not in l for a in shlex.split(l)[1:-1] if not a.startswith("--")]
res("docker/Dockerfile runtime stage copies every directory claude_flags.ts loads by path (%s)" % ", ".join(needs or ["none found"]),
    ["parse"] if not needs else [d for d in needs if not any(d == c or d.startswith(c + "/") for c in got)])
# --- rel-cpint: nothing listens on 57374 since the classic server's removal, so no image, compose, chart or wrapper exposes or publishes it,
# and both images expose the Control Plane port and say they are a container (the bind and token rule keys on LOKI_IN_CONTAINER) ---
PUBLISHERS = ("docker/Dockerfile", "docker/Dockerfile.sandbox", "docker/docker-compose.yml", "deploy/docker-compose/docker-compose.yml",
              "deploy/helm/autonomi/values.yaml", "deploy/helm/autonomi/values-production.yaml", "autonomy/docker-run.sh", "autonomy/sandbox.sh")
stale = ["%s:%d" % (f, i) for f in PUBLISHERS for i, l in enumerate(open(f).read().split("\n"), 1) if "57374" in l and not l.lstrip().startswith("#")]
res("no image, compose file, chart or container wrapper exposes or publishes 57374 (%d files)" % len(PUBLISHERS), stale)
for df in ("docker/Dockerfile", "docker/Dockerfile.sandbox"):
    text = open(df).read()
    res("%s exposes the Control Plane port 47821 and sets LOKI_IN_CONTAINER=1" % df,
        [m for m, ok_ in (("EXPOSE 47821", re.search(r"(?m)^EXPOSE\s+47821\s*$", text)), ("ENV LOKI_IN_CONTAINER=1", re.search(r"(?m)^ENV\s+LOKI_IN_CONTAINER=1\s*$", text))) if not ok_])
# --- lane IMAGE: the Hub image (deploy/hub/Dockerfile) ---
HUB = "deploy/hub/Dockerfile"
hub = open(HUB).read().replace("\\\n", " ")
hub_rt = re.split(r"(?m)^FROM\s", hub)[-1]
res("%s: multi-stage, the runtime stage runs as a non-root USER" % HUB,
    [m for m, ok_ in (("stages", len(re.findall(r"(?m)^FROM\s", hub)) >= 2), ("USER", re.search(r"(?m)^USER\s+(?!root\b|0\b)\S+\s*$", hub_rt))) if not ok_])
res("%s: the database lives on a VOLUME at /data" % HUB,
    [m for m, ok_ in (("VOLUME", re.search(r'(?m)^VOLUME\s+\[?"?/data"?\]?\s*$', hub_rt)), ("LOKI_CONTROL_DB", re.search(r"LOKI_CONTROL_DB=/data/", hub_rt))) if not ok_])
app_ts = open("packages/control-plane/src/server/app.ts").read()
hc = re.search(r"(?m)^HEALTHCHECK\b.*$", hub_rt)
res("%s: HEALTHCHECK calls /ready, a route app.ts serves" % HUB,
    [m for m, ok_ in (("healthcheck", hc), ("/ready", hc and "/ready'" in hc.group(0)), ("route", 'app.get("/ready"' in app_ts)) if not ok_])
envs = dict(re.findall(r"\b([A-Z][A-Z0-9_]*)=(\S+)", " ".join(l for l in hub_rt.split("\n") if re.match(r"\s*(ENV|ARG)\s", l))))
res("%s: binds 0.0.0.0 with no token and no insecure-bind switch baked in (the server's own refusal applies)" % HUB,
    [m for m, ok_ in (("host", envs.get("LOKI_CONTROL_HOST") == "0.0.0.0"), ("no token", "LOKI_CONTROL_TOKEN" not in envs), ("no insecure bind", "LOKI_CONTROL_ALLOW_INSECURE_BIND" not in envs)) if not ok_])
res("%s: copies the built UI and the VERSION file /health reads" % HUB,
    [m for m, ok_ in (("ui", re.search(r"(?m)^COPY --from=build \S+/ui/dist \S+/ui/dist\s*$", hub_rt)), ("VERSION", re.search(r"(?m)^COPY VERSION /app/VERSION\s*$", hub_rt)),
                      ("LOKI_VERSION_FILE", envs.get("LOKI_VERSION_FILE") == "/app/VERSION")) if not ok_])
# The build context is the allowlist deploy/hub/Dockerfile.dockerignore (BuildKit reads it in place of the root file): every tracked file under
# every context COPY source must be let in, and host-built trees (node_modules, dist) must stay out.
def _rx(pat):
    out, i = "", 0
    while i < len(pat):
        if pat.startswith("**/", i):
            out += "(?:.*/)?"; i += 3
        elif pat.startswith("**", i):
            out += ".*"; i += 2
        elif pat[i] == "*": out += "[^/]*"; i += 1
        elif pat[i] == "?": out += "[^/]"; i += 1
        else: out += re.escape(pat[i]); i += 1
    return re.compile("^" + out + "$")
rules = []
for l in open("deploy/hub/Dockerfile.dockerignore"):
    l = l.strip()
    if not l or l.startswith("#"): continue
    neg = l.startswith("!")
    rules.append((neg, _rx(l.lstrip("!").strip("/"))))
def kept(path):
    parts = path.split("/")
    keep = True
    for neg, rx in rules:
        if any(rx.match("/".join(parts[:i])) for i in range(1, len(parts) + 1)):
            keep = neg
    return keep
srcs, dropped = [], []
for line in hub.split("\n"):
    if re.match(r"\s*COPY\s", line) and "--from" not in line:
        srcs += [a for a in shlex.split(line)[1:-1] if not a.startswith("--")]
for src in srcs:
    files = [t for t in tracked if t == src.rstrip("/") or t.startswith(src.rstrip("/") + "/")]
    if not files: dropped.append(src + " (not in git)")
    dropped += [f for f in files if not kept(f)][:3]
res("%s: its %d context COPY sources exist in git and Dockerfile.dockerignore keeps every tracked file under them" % (HUB, len(srcs)), dropped if len(srcs) >= 5 else ["parsed too few COPY sources"])
res("deploy/hub/Dockerfile.dockerignore: keeps host node_modules and dist out of the context",
    [p for p in ("packages/control-plane/node_modules/x", "packages/control-plane/ui/node_modules/x", "packages/control-plane/ui/dist/index.html", ".git/HEAD", ".env", "autonomy/loki") if kept(p)])
PY
)"
printf '%s\n' "$out" > "$T/res.txt"
while IFS= read -r l; do
    case "$l" in
        "OK "*) ok "${l#OK }" ;;
        "NO "*) bad "${l#NO }" ;;
        *) [ -n "$l" ] && bad "unexpected output: $l" ;;
    esac
done < "$T/res.txt"

# --- The control-plane server bundles as the build stages of docker/Dockerfile and deploy/hub/Dockerfile do: loki-ts gets its own packages first ---
runtime_failures="$_min_fail"
LTS_INSTALL="bun install --frozen-lockfile --ignore-scripts --cwd"
for df in docker/Dockerfile deploy/hub/Dockerfile; do
    c="$(grep -nE '^COPY loki-ts/package\.json loki-ts/bun\.lock /src/loki-ts/$' "$ROOT/$df" | head -1 | cut -d: -f1)"
    i="$(grep -nE "^RUN $LTS_INSTALL /src/loki-ts\$" "$ROOT/$df" | head -1 | cut -d: -f1)"
    b="$(grep -nE '^RUN bun run build:all$' "$ROOT/$df" | head -1 | cut -d: -f1)"
    if [ -n "$c" ] && [ -n "$i" ] && [ -n "$b" ] && [ "$c" -lt "$i" ] && [ "$i" -lt "$b" ]; then ok "$df: installs loki-ts's packages before it builds the Hub"; else bad "$df: does not install loki-ts's packages before it builds the Hub (copy line ${c:-none}, install line ${i:-none}, build line ${b:-none})"; fi
done
if command -v bun >/dev/null 2>&1; then
    CP="$T/cp-build"; mkdir -p "$CP/packages/control-plane" "$CP/loki-ts" "$CP/autonomy/lib"
    if cp -R "$ROOT/packages/control-plane/src" "$ROOT/packages/control-plane/drizzle" "$ROOT/packages/control-plane/package.json" "$ROOT/packages/control-plane/bun.lock" "$CP/packages/control-plane/" &&
        cp -R "$ROOT/loki-ts/src" "$ROOT/loki-ts/data" "$ROOT/loki-ts/package.json" "$ROOT/loki-ts/bun.lock" "$CP/loki-ts/" &&
        cp -R "$ROOT/schemas" "$CP/schemas" &&
        cp "$ROOT/autonomy/lib/secret-paths.json" "$CP/autonomy/lib/" &&
        bash "$ROOT/tests/min/docker-and-zip-sources.sh" --stage-offline-deps "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-$ROOT}" "$CP" loki-ts packages/control-plane >"$T/cp-deps.log" 2>&1; then
        cat "$T/cp-deps.log"
        if (cd "$CP/packages/control-plane" && BUN_INSTALL_AUTO=disable timeout 300 bun --no-install --no-env-file run build:server >"$T/cp-build.log" 2>&1); then
            ok "control-plane server bundles with the existing packages pinned by both Docker build-stage locks"
            [ "${LOKI_ENTERPRISE_SIMULATION:-0}" != 1 ] || printf '%s\n' 'ENTERPRISE_OFFLINE hub-bundle'
        else
            bad "control-plane server does not bundle with the pinned offline packages: $(head -c 600 "$T/cp-build.log")"
        fi
    else
        bad "control-plane bundle requires matching offline dependencies: $(tail -c 650 "$T/cp-deps.log" 2>/dev/null)"
    fi
else
    bad "control-plane bundle requires bun"
fi

# --- lane IMAGE: the bundled server started the way the Hub image starts it. The layout and the ENV are read from the runtime stage of
# deploy/hub/Dockerfile (its COPY lines and ENV), not restated here: /app maps to the test dir, the /data volume to volume/, PORT to 0
# (any free port). Only standalone suite runs substitute a probe page for ui/dist. ---
if [ -n "${CP:-}" ] && [ -f "$CP/packages/control-plane/dist/server.js" ]; then
    HA="$T/hubapp"; mkdir -p "$HA/volume"
    hub_build="$CP"
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
        # The independent Docker build check above still has to pass. The
        # runtime must use the detached candidate selected by exercise.sh.
        if [ "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" != "$ROOT" ]; then
            bad "Hub layout: the candidate must be this clean staged checkout"
            exit 1
        fi
        hub_build="$ROOT"
    fi
    python3 -I - "$ROOT/deploy/hub/Dockerfile" "$HA" "$hub_build" "$ROOT" > "$T/hub-layout.txt" <<'PY'
import re, shlex, sys
df, ha, cp, root = sys.argv[1:5]
rt = re.split(r"(?m)^FROM\s", open(df).read().replace("\\\n", " "))[-1]
wd = "/"
def to_ha(p):
    p = p if p.startswith("/") else wd.rstrip("/") + "/" + p.lstrip("./")
    if p == "/data" or p.startswith("/data/"): return ha + "/volume" + p[len("/data"):]
    if p == "/app" or p.startswith("/app/"): return ha + p[len("/app"):]
    return None
for l in rt.split("\n"):
    m = re.match(r"\s*WORKDIR\s+(\S+)", l)
    if m: wd = m.group(1)
    if re.match(r"\s*COPY\s", l):
        toks = shlex.split(l)[1:]
        frm = [t for t in toks if t.startswith("--from=")]
        args = [t for t in toks if not t.startswith("--")]
        for src in args[:-1]:
            s = (cp + "/" + src[len("/src/"):]) if frm and src.startswith("/src/") else (root + "/" + src) if not frm else None
            d = to_ha(args[-1])
            print("COPY\t%s\t%s" % (s or "UNMAPPED:" + src, d or "UNMAPPED:" + args[-1]))
    if re.match(r"\s*ENV\s", l):
        for k, v in re.findall(r"\b([A-Z][A-Z0-9_]*)=(\S+)", l):
            print("ENV\t%s=%s" % (k, "0" if k == "PORT" else (to_ha(v) or v) if v.startswith("/") else v))
    m = re.match(r"\s*CMD\s+\[\s*\"bun\"\s*,\s*\"([^\"]+)\"\s*\]\s*$", l)
    if m: print("CMD\t%s\t" % (to_ha(m.group(1)) or "UNMAPPED:" + m.group(1)))
PY
    HENV=(); layout_bad=""; HUB_MAIN=""
    while IFS=$'\t' read -r kind a b; do
        case "$kind" in
            ENV) HENV+=("$a") ;;
            CMD) HUB_MAIN="$a"; case "$a" in UNMAPPED:*) layout_bad="$layout_bad $a" ;; esac ;;
            COPY)
                case "$a$b" in *UNMAPPED:*) layout_bad="$layout_bad $a->$b"; continue ;; esac
                mkdir -p "$(dirname "$b")"
                if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" != 1 ] && [ "${b%/ui/dist}" != "$b" ]; then mkdir -p "$b"; printf '<!doctype html><title>hub-layout-probe</title>\n' > "$b/index.html"
                elif [ -e "$a" ]; then cp -R "$a" "$b" || layout_bad="$layout_bad copy:$a"
                else layout_bad="$layout_bad missing:$a"; fi ;;
        esac
    done < "$T/hub-layout.txt"
    if [ -z "$layout_bad" ] && [ "${#HENV[@]}" -ge 3 ] && [ -f "$HUB_MAIN" ]; then ok "Hub layout: the runtime stage's COPY lines, ENV and CMD map onto the bundle tree (${#HENV[@]} ENV)"; else bad "Hub layout: could not lay out the runtime stage:$layout_bad (ENV ${#HENV[@]}, CMD ${HUB_MAIN:-none})"; fi
    hub_candidate_identity() {
        python3 -IB - "$ROOT" "$HA" "$HUB_MAIN" "${1:-}" <<'PY'
import hashlib, http.client, json, re, sys
from pathlib import Path
from urllib.parse import quote

source, staged, entry = map(Path, sys.argv[1:4])
server = Path("packages/control-plane/dist")
ui = Path("packages/control-plane/ui/dist")
if entry != staged / server / "server.js":
    sys.exit("Hub CMD does not select the candidate server")

def read(root, name):
    file = root / name
    if file.resolve(strict=True) != file or not file.is_file():
        sys.exit(f"Hub candidate file is missing or linked: {name}")
    return file.read_bytes()

def confirmed(name):
    original = read(source, name)
    if read(staged, name) != original:
        sys.exit(f"Hub runtime differs from the candidate: {name}")
    return original

hashes = {name: hashlib.sha256(confirmed(server / name)).hexdigest() for name in ("server.js", "pg-worker.js")}
def inventory(root):
    return sorted(p.relative_to(root) for p in (root / ui).rglob("*") if p.is_file() or p.is_symlink())
files = inventory(source)
if files != inventory(staged) or ui / "index.html" not in files or not any(p.suffix == ".js" and p.parent == ui / "assets" for p in files):
    sys.exit("Hub runtime UI inventory is incomplete or changed")
connection = None
if sys.argv[4]:
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", sys.argv[4])
    if not match or int(match[1]) > 65535:
        sys.exit("Hub runtime requires a loopback URL")
    # No proxies or redirects. A fallback page returned for an asset fails the byte comparison.
    connection = http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=5)
digest = hashlib.sha256()
for name in files:
    data = confirmed(name)
    if connection:
        path = "/" if name == ui / "index.html" else "/" + quote(name.relative_to(ui).as_posix())
        connection.request("GET", path, headers={"Accept-Encoding": "identity"})
        response = connection.getresponse()
        if response.status != 200 or response.read(len(data) + 1) != data:
            sys.exit(f"Hub runtime did not serve the candidate bytes: {name}")
    # Same checkout-relative identities and ordering as enterprise-verdict.build_identity.
    digest.update(str(name).encode() + b"\0" + hashlib.sha256(data).digest())
if connection:
    connection.close()
hashes["ui"] = digest.hexdigest()
print(json.dumps(hashes, separators=(",", ":")))
PY
    }
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
        if [ "$_min_fail" != "$runtime_failures" ] || ! hub_before="$(hub_candidate_identity)"; then
            bad "Hub layout: missing or changed candidate before launch"
            exit 1
        fi
    fi
    # Restore the offline controls explicitly because both launches use env -i.
    HENV+=(LOKI_NO_UPDATE_CHECK=1 LOKI_TELEMETRY_DISABLED=true DO_NOT_TRACK=1 BUN_INSTALL_AUTO=disable)
    hub_launch=(bun --no-install --no-env-file "$HUB_MAIN")
    (cd "$HA" && exec env -i PATH="$PATH" HOME="$T/home" LOKI_CONTROL=0 "${HENV[@]}" timeout 15 "${hub_launch[@]}") > "$T/hub-refuse.out" 2> "$T/hub-refuse.err"; rc=$?
    if [ "$rc" -eq 2 ] && grep -q "refusing to listen on 0.0.0.0 without LOKI_CONTROL_TOKEN" "$T/hub-refuse.err" && [ ! -e "$HA/volume/control.db" ]; then
        ok "Hub image ENV with no token: the server refuses (exit 2, names LOKI_CONTROL_TOKEN) before it creates the database"
    else
        bad "Hub image ENV with no token was not refused as expected (rc=$rc, db exists: $([ -e "$HA/volume/control.db" ] && echo yes || echo no)): $(head -c 200 "$T/hub-refuse.err")"
    fi
    # Replace the background shell with the server so $! stays the owned PID.
    (cd "$HA" && exec env -i PATH="$PATH" HOME="$T/home" LOKI_CONTROL=0 "${HENV[@]}" LOKI_CONTROL_HOST=127.0.0.1 LOKI_CONTROL_TOKEN=hub-probe-token "${hub_launch[@]}") > "$T/hub-run.log" 2>&1 &
    hub_pid=$!
    url=""
    for _ in $(seq 1 150); do
        url="$(sed -n 's/^loki-control listening on \(http:[^ ]*\)$/\1/p' "$T/hub-run.log")"; url="${url%/}"
        [ -n "$url" ] && break
        kill -0 "$hub_pid" 2>/dev/null || break
        sleep 0.2
    done
    if [[ "$url" =~ ^http://127\.0\.0\.1:[1-9][0-9]{0,4}$ ]]; then
        ready="$(curl -s -m 5 "$url/ready")"
        has "Hub layout: /ready answers ready once the database is open" "$ready" '"ready":true'
        health="$(curl -s -m 5 "$url/health")"
        has "Hub layout: /health reports the VERSION file the image copies" "$health" "\"version\":\"$(tr -d '[:space:]' < "$ROOT/VERSION")\""
        if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
            if served="$(hub_candidate_identity "$url")" && [ "$served" = "$hub_before" ]; then
                ok "Hub layout: the candidate server serves the exact UI and all its assets"
            else
                bad "Hub layout: the served UI or executable identity differs from the candidate"
            fi
        else
            has "Hub layout: / serves the UI from ../ui/dist" "$(curl -s -m 5 "$url/")" "hub-layout-probe"
        fi
        c1="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url/v1/runs")"
        c2="$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer hub-probe-token' "$url/v1/runs")"
        if [ "$c1" = 401 ] && [ "$c2" = 200 ]; then ok "Hub layout: /v1/runs needs the token (401 without, 200 with)"; else bad "Hub layout: /v1/runs answered $c1 without the token and $c2 with it"; fi
    else
        bad "Hub layout: the server did not start with a token: $(head -c 300 "$T/hub-run.log")"
    fi
    kill "$hub_pid" 2>/dev/null; wait "$hub_pid" 2>/dev/null
    if kill -0 "$hub_pid" 2>/dev/null; then bad "Hub layout: the test server (pid $hub_pid) outlived its kill"; kill -9 "$hub_pid" 2>/dev/null; fi
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] && [ "$_min_fail" = "$runtime_failures" ]; then
        if hub_after="$(hub_candidate_identity)" && [ "$hub_after" = "$hub_before" ]; then
            printf '%s\n' 'ENTERPRISE_OFFLINE hub-runtime'
            printf 'ENTERPRISE_OFFLINE hub-candidate {"before":%s,"after":%s}\n' "$hub_before" "$hub_after"
        else
            bad "Hub layout: executable or UI changed during the runtime probes"
        fi
    fi
else
    bad "Hub runtime requires the control-plane bundle built above"
fi

# --- Lane E3: install profiles -------------------------------------------------------------------------------------
H="$ROOT/deploy/helm/autonomi"
e3res() { while IFS= read -r l; do case "$l" in "OK "*) ok "${l#OK }" ;; "NO "*) bad "${l#NO }" ;; *) [ -n "$l" ] && bad "unexpected output: $l" ;; esac; done; }
python3 -I - "$ROOT" > "$T/e3-static.res" 2>&1 <<'PY'
import os, re, sys
root = sys.argv[1]
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
def need(text, pats):
    return [p for p in pats if not re.search(p, text, re.M)]
ent = open(os.path.join(root, "deploy/helm/autonomi/values-enterprise.yaml")).read()
res("values-enterprise.yaml: profile on, persistence on, 1 replica, token from an existing Secret, no Ingress, namespace-only ingress, read-only root",
    need(ent, [r"^profile:\n  enterprise: true$", r"^  controlDb:\n    enabled: true$", r"^  replicas: 1$",
               r"^  controlTokenFromExistingSecret: true$", r"^ingress:\n  enabled: false$", r"^    ingressFrom:\n      - podSelector: \{\}$",
               r"^    readOnlyRootFilesystem: true$", r"^  tenancy: false$", r"^worker:\n  enabled: false$"])
    + re.findall(r"(?m)^\s*controlToken:\s*\S+", ent))
air = open(os.path.join(root, "deploy/helm/autonomi/values-airgap.yaml")).read()
res("values-airgap.yaml: air-gapped profile and every nonessential-traffic switch on, no init clone",
    need(air, [r"^profile:\n  airgap: true$", r"^config:\n(  #.*\n)*  airgap: true$", r"^  initClone:\n    enabled: false$"]))
dv = open(os.path.join(root, "deploy/helm/autonomi/values.yaml")).read()
res("values.yaml: every profile switch is off by default and the test image is the one hard-coded before",
    need(dv, [r"^profile:\n  enterprise: false\n  airgap: false$", r"^  enabled: true\n  # Seconds Kubernetes waits", r'^  image: "curlimages/curl:8\.11\.1"$',
              r'^  digest: ""$', r"^  tenancy: false$", r"^  airgap: false$", r"^    ingressFrom: \[\]$", r"^    workerEgress: \[\]$"]))
co = open(os.path.join(root, "deploy/docker-compose/docker-compose.enterprise.yml")).read()
res("docker-compose.enterprise.yml: read-only root, tmpfs, no capabilities, tenancy passthrough, no token value",
    need(co, [r"^    read_only: true$", r"^      - /tmp$", r"^      - ALL$", r"^      - LOKI_TENANCY=\$\{LOKI_TENANCY:-\}$", r"^      - LOKI_AIRGAP=true$"])
    + re.findall(r"LOKI_CONTROL_TOKEN=\S+", co))
rst = []
for rel, text, stop in (("values-enterprise.yaml", ent, "--replicas=0"), ("docker-compose.enterprise.yml", co, "stop autonomi")):
    i = text.find("RESTORE")
    body = text[i:] if i >= 0 else ""
    swap = re.search(r"(?m)^#.*\b(mv|cp) \S.*control\.db", body)
    if not (body and stop in body and "loki control restore" in text and "control restore" in body and not swap and body.index(stop) < body.rindex("control restore")):
        rst.append(rel)
base = open(os.path.join(root, "deploy/docker-compose/docker-compose.yml")).read()
res("docker-compose.yml: keys handed to the Hub are on a named volume", need(base, [r"^      - hubhome:/home/loki/\.loki$", r"^  hubhome:$"]))
res("both enterprise files document a restore that stops the server first and runs loki control restore", rst)
res("values-enterprise.yaml: the restore pod carries the image pull secrets", need(ent, [r"^#     imagePullSecrets: \$PULL$"]))
bound = []
for rel in ("deploy/helm/README.md", "docs/air-gapped.md", "deploy/docker-compose/README.md", "wiki/Enterprise-Setup.md"):
    t = re.sub(r"\s+", " ", open(os.path.join(root, rel)).read())
    if "one Control Plane on a SQLite file" not in t or "control-plane-container.md" not in t:
        bound.append(rel)
res("install docs say these profiles run one Control Plane on a file, and where several on a database are set up (4 files)", bound)
# Both files back up with the Hub's own command, so the copy carries the sha256 file that restore checks. Compose writes it
# to the projects volume (the tmpfs /tmp counts against mem_limit); neither file copies the live database by hand.
cobad = []
for rel, text in (("values-enterprise.yaml", ent), ("docker-compose.enterprise.yml", co)):
    if "loki control backup $DIR/$F" not in text or ".sha256" not in text or "sqlite3" in text:
        cobad.append(rel)
if "DIR=/workspace/.loki/backups" not in co:
    cobad.append("compose: no copy on the projects volume")
res("both enterprise files back up with loki control backup (compose onto the projects volume)", cobad)
res("values-enterprise.yaml: the disk-backed /tmp emptyDir keeps its size limit", need(ent, [r"^  writableDirSizeLimit: \d+Gi$"]))
# The dashboard loads nothing from another host (fonts, scripts, styles): an air-gapped browser would wait on it.
# A link a person may click (href on a or Button) loads nothing; only <link href> does.
ext = re.compile(r"""(?:src|<link\b[^>]*\bhref)\s*=\s*["'](?:https?:)?//|@import\s+(?:url\()?["']?(?:https?:)?//|url\(\s*["']?(?:https?:)?//""", re.I)
hits = []
ui = os.path.join(root, "packages/control-plane/ui")
files = [os.path.join(ui, "index.html")] + [os.path.join(d, f) for d, _, fs in os.walk(os.path.join(ui, "src")) for f in fs if f.endswith((".ts", ".tsx", ".css", ".html"))]
for f in files:
    for i, line in enumerate(open(f, encoding="utf-8"), 1):
        if ext.search(line):
            hits.append("%s:%d" % (os.path.relpath(f, root), i))
res("Control Plane UI loads no font, script or style from another host (%d files)" % len(files), hits if len(files) > 3 else ["parse"])
PY
e3res < "$T/e3-static.res"

if command -v helm >/dev/null 2>&1; then
    E=(-f "$H/values-enterprise.yaml" --set secrets.existingSecret=loki-control)
    D64="$(printf '%064d' 0 | tr 0 a)"
    REG="registry.example.internal/loki"
    A=("${E[@]}" -f "$H/values-airgap.yaml" --set "airgap.registry=$REG" --set "image.repository=$REG/loki-mode" --set "image.digest=sha256:$D64" --set "tests.image=$REG/curl@sha256:$D64")
    check "helm lint: default values" helm lint "$H"
    check "helm lint: enterprise profile" helm lint "$H" "${E[@]}"
    check "helm lint: air-gapped profile" helm lint "$H" "${A[@]}"
    # Values that were valid before the profiles existed still lint and switch nothing on (keys of another type are ignored).
    printf 'profile: prod\nairgap: true\nconfig:\n  airgap: "yes"\nworker:\n  enabled: "true"\ncontrolplane:\n  tenancy: "yes"\n' > "$T/old-values.yaml"
    check "helm lint: a values file valid before the profiles (profile: prod, airgap: true, string switches)" helm lint "$H" -f "$T/old-values.yaml"
    t="$(helm template rel "$H" -f "$T/old-values.yaml" --set-string config.airgap=true --set-string image.digest=latest 2>&1)"
    case "$t" in *LOKI_AIRGAP*|*LOKI_TENANCY*|*@latest*|*"Error"*) bad "old-typed values switched a profile setting on or failed to render" ;; *) ok "old-typed values switch no profile setting on (string config.airgap, tenancy, malformed digest ignored)" ;; esac
    t="$(helm template rel "$H" --set config.maxWorkers=4 --set config.logLevel=INFO --set config.dashboardAllowedHosts=a.example -s templates/configmap.yaml 2>&1)"
    case "$t" in *LOKI_MAX_WORKERS*|*LOKI_LOG_LEVEL*|*LOKI_DASHBOARD_HOST*|*LOKI_DASHBOARD_ALLOWED_HOSTS*|*Error*) bad "an old values file fails to render or still sets an unread name" ;; *) ok "an old values file renders and the ConfigMap sets no unread name" ;; esac
    if helm template rel "$H" --set secrets.controlToken=E3PINNED > "$T/def.yaml" 2>"$T/def.err"; then
        d="$(cat "$T/def.yaml")"
        case "$d" in *writable-*|*LOKI_TENANCY*|*LOKI_AIRGAP*|*"from:"*|*"@sha256:"*) bad "default render carries a profile setting" ;; *) ok "default render carries no profile setting (writable dirs, tenancy, air-gap switches, ingress from, digest; seccomp RuntimeDefault is the default since #828)" ;; esac
        has "default render still has the chart-made token Secret" "$d" "name: rel-autonomi-control-token"
        has "default render has the worker pods" "$d" "name: rel-autonomi-worker"
        has "default render still mounts the service account token in the Control Plane pod" "$d" "automountServiceAccountToken: true"
    else
        bad "default render failed: $(head -c 200 "$T/def.err")"
    fi
    # GAP-PODS / #828: worker.hubQueue (on by default) is the deployment and serverless work source: the Hub queue env on the Hub, the worker
    # and the ScaledJob run `loki queue work`, the token from the named secret, and a metrics-api trigger on GET /v1/queue/stats with its
    # TriggerAuthentication (statsTokenSecret when set). Off with no queue.command, the render fails.
    if helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=serverless --set worker.hubQueue.tokenSecret.name=hub-owner --set worker.hubQueue.tokenSecret.key=TOKEN --set worker.runtimeClassName=gvisor > "$T/hubq.yaml" 2>"$T/hubq.err"; then
        hq="$(cat "$T/hubq.yaml")"
        has "hub queue: the ScaledJob runs loki queue work --once" "$hq" "- loki
              - queue
              - work
              - --once"
        has "hub queue: the ScaledJob does not count a pod disruption as a failure" "$hq" "type: DisruptionTarget"
        has "hub queue: the ScaledJob work folder is an emptyDir, not a claim" "$hq" "emptyDir: {}"
        has "worker: runtimeClassName reaches the pod" "$hq" 'runtimeClassName: "gvisor"'
        has "worker: seccomp RuntimeDefault (Pod Security restricted)" "$hq" "type: RuntimeDefault"
        case "$hq" in *LOKI_RUN_ID*|*rel-autonomi-checkpoints*) bad "hub queue: a removed setting or the workspace claim still renders" ;; *) ok "hub queue: no LOKI_RUN_ID, old consumer or workspace claim" ;; esac
        has "hub queue: the worker serves any repository" "$hq" "name: LOKI_QUEUE_ANY_REPO"
        has "hub queue: KEDA scales on the Hub's count of items queued or being built" "$hq" "valueLocation: workers_wanted"
        has "hub queue: KEDA reads /v1/queue/stats on the in-cluster Hub" "$hq" "url: http://rel-autonomi-controlplane:47821/v1/queue/stats"
        has "hub queue: a TriggerAuthentication hands KEDA the owner token" "$hq" "kind: TriggerAuthentication"
        has "hub queue: the token comes from the named secret" "$hq" "name: hub-owner"
    else
        bad "hub queue render failed: $(head -c 200 "$T/hubq.err")"
    fi
    if helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=serverless --set worker.hubQueue.statsTokenSecret.name=hub-stats --set worker.hubQueue.statsTokenSecret.key=STATS > "$T/hubqs.yaml" 2>/dev/null; then
        has "hub queue: KEDA reads queue stats with the stats token secret" "$(cat "$T/hubqs.yaml")" 'name: hub-stats
      key: "STATS"'
    else
        bad "serverless render with a stats token failed"
    fi
    if helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=serverless --set worker.hubQueue.enabled=false --set 'queue.command={my-consumer}' > "$T/hubq0.yaml" 2>/dev/null; then
        case "$(cat "$T/hubq0.yaml")" in *LOKI_QUEUE_ANY_REPO*|*TriggerAuthentication*|*workers_wanted*) bad "hub queue off still renders Hub queue settings" ;; *) ok "hub queue off with an own queue.command renders no Hub queue settings" ;; esac
    else
        bad "serverless render with an own queue.command failed"
    fi
    if helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=serverless --set worker.hubQueue.enabled=false > /dev/null 2>&1; then
        bad "serverless with neither the Hub queue nor queue.command rendered"
    else
        ok "serverless with neither the Hub queue nor queue.command refuses to render"
    fi
    for jobonly in workspace.initClone.enabled=true persistence.checkpoints.existingClaim=x; do
        if helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=serverless --set "$jobonly" > /dev/null 2>&1; then
            bad "serverless with the job-only $jobonly rendered (it would do nothing)"
        else
            ok "serverless with the job-only $jobonly refuses to render"
        fi
    done
    if helm template rel "$H" "${E[@]}" > "$T/ent.yaml" 2>"$T/ent.err"; then
        python3 -I - "$T/ent.yaml" > "$T/ent.res" 2>&1 <<'PY'
import re, sys
t = open(sys.argv[1]).read()
docs = t.split("\n---\n")
def doc(kind, name=None):
    return [x for x in docs if re.search(r"(?m)^kind: %s$" % kind, x) and (name is None or re.search(r"(?m)^  name: %s$" % re.escape(name), x))]
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
dep = doc("Deployment", "rel-autonomi-controlplane")
dep = dep[0] if dep else ""
res("enterprise: PVC for the store, mounted at the store directory", [m for m, ok in (("pvc", doc("PersistentVolumeClaim", "rel-autonomi-control-db")), ("mount", "mountPath: /home/loki/.loki/control" in dep)) if not ok])
pvc = doc("PersistentVolumeClaim", "rel-autonomi-control-db")
res("enterprise: the store claim is ReadWriteOncePod, the runtime single-writer guard", [] if pvc and "- ReadWriteOncePod" in pvc[0] else ["access mode"])
res("enterprise: 1 replica, Recreate", [m for m, ok in (("replicas", re.search(r"(?m)^  replicas: 1$", dep)), ("recreate", re.search(r"(?m)^    type: Recreate$", dep))) if not ok])
res("enterprise: token from the existing Secret, no Secret rendered, no token data anywhere",
    [m for m, ok in (("secretKeyRef", re.search(r"- name: LOKI_CONTROL_TOKEN\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: loki-control\n", dep)),
                     ("no Secret", not doc("Secret")), ("no data", "LOKI_CONTROL_TOKEN:" not in t)) if not ok])
res("enterprise: no Ingress", ["ingress"] if doc("Ingress") else [])
npol = doc("NetworkPolicy", "rel-autonomi-controlplane")
npol = npol[0] if npol else ""
res("enterprise: NetworkPolicy admits only this namespace and limits egress to DNS and this namespace",
    [m for m, ok in (("policy", npol), ("from", re.search(r"(?m)^      from:\n        - podSelector: \{\}$", npol)), ("no allow-all egress", not re.search(r"(?m)^    - \{\}$", npol)), ("cluster DNS pods only", "k8s-app: kube-dns" in npol)) if not ok])
res("enterprise: Control Plane runs non-root with a read-only root filesystem and writable /tmp and /home/loki",
    [m for m, ok in (("readOnlyRoot", "readOnlyRootFilesystem: true" in dep), ("runAsNonRoot", "runAsNonRoot: true" in dep), ("drop ALL", "- ALL" in dep),
                     ("/tmp", "mountPath: /tmp" in dep), ("/home/loki", "mountPath: /home/loki\n" in dep)) if not ok])
res("enterprise: resources and probes on /ready and /live",
    [m for m, ok in (("limits", "limits:" in dep), ("requests", "requests:" in dep), ("ready", re.search(r"readinessProbe:\n\s+httpGet:\n\s+path: /ready", dep)),
                     ("live", re.search(r"livenessProbe:\n\s+httpGet:\n\s+path: /live", dep))) if not ok])
tmpvol = re.search(r"- name: writable-0\n\s+emptyDir:\n\s+sizeLimit: \d+Gi\n", dep)
res("enterprise: the /tmp emptyDir has a sizeLimit", [] if tmpvol and "mountPath: /tmp" in dep else ["no sizeLimit"])
res("enterprise: no Kubernetes API token in the Control Plane pod and no Role",
    [m for m, ok in (("automount false", "automountServiceAccountToken: false" in dep), ("no Role", not doc("Role")), ("no RoleBinding", not doc("RoleBinding"))) if not ok])
res("enterprise: no worker, no tenancy unless set", [m for m, ok in (("no Job", not doc("Job")), ("no tenancy", "LOKI_TENANCY" not in t)) if not ok])
PY
        e3res < "$T/ent.res"
    else
        bad "enterprise render failed: $(head -c 300 "$T/ent.err")"
    fi
    # Each guarantee with a recorded exception: refused as set, rendered with its profile.allow override.
    while IFS='|' read -r setv allow; do
        t="$(helm template rel "$H" "${E[@]}" --set "$setv" 2>&1)"; rc=$?
        if [ "$rc" -ne 0 ] && case "$t" in *"$allow"*) true ;; *) false ;; esac; then
            if helm template rel "$H" "${E[@]}" --set "$setv" --set "$allow=true" >/dev/null 2>&1; then ok "enterprise refuses $setv and names $allow, which allows it"; else bad "enterprise with $setv and $allow=true still refused"; fi
        else
            bad "enterprise rendered $setv, or did not name $allow (rc=$rc)"
        fi
    done <<'ALLOW'
security.networkPolicy.enabled=false|profile.allow.networkPolicyOff
controlplane.containerSecurityContext.readOnlyRootFilesystem=false|profile.allow.writableRootFilesystem
security.podSecurityContext.runAsNonRoot=false|profile.allow.runAsRoot
controlplane.containerSecurityContext.runAsNonRoot=false|profile.allow.runAsRoot
service.type=LoadBalancer|profile.allow.loadBalancer
service.type=NodePort|profile.allow.nodePort
ALLOW
    t="$(helm template rel "$H" "${E[@]}" --set config.controlDb=/tmp/control.db 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"There is no override"*) true ;; *) false ;; esac; then ok "enterprise refuses a store directory that is also an emptyDir (config.controlDb=/tmp/control.db)"; else bad "enterprise rendered the store on an emptyDir (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" --set controlplane.tenancy=true 2>&1)"
    has "enterprise: controlplane.tenancy=true sets LOKI_TENANCY=1" "$t" $'- name: LOKI_TENANCY\n              value: "1"'
    t="$(helm template rel "$H" -f "$H/values-enterprise.yaml" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"must come from an existing Secret"*) true ;; *) false ;; esac; then ok "enterprise without an existing Secret refuses to render"; else bad "enterprise without an existing Secret rendered or gave another message (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" --set secrets.controlToken=E3PLANTEDTOKEN 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *E3PLANTEDTOKEN*) false ;; *"set as a plain value"*) true ;; *) false ;; esac; then ok "enterprise refuses a plain token value and never prints it"; else bad "enterprise accepted or echoed a plain token value (rc=$rc)"; fi
    # Every env list the chart renders: a literal credential is refused, and the planted literal appears nowhere in the output.
    for route in controlplane.extraEnv worker.extraEnv queue.extraEnv workspace.initClone.extraEnv; do
        for nm in LOKI_CONTROL_TOKEN GITHUB_TOKEN OPENAI_API_KEY WEBHOOK_SECRET DB_PASSWORD SIGNING_KEY; do
            t="$(helm template rel "$H" "${E[@]}" --set worker.enabled=true --set "$route[0].name=$nm" --set "$route[0].value=E3PLANTLITERAL" 2>&1)"; rc=$?
            case "$t" in *E3PLANTLITERAL*) bad "enterprise: $route $nm literal appears in the output (rc=$rc)"; continue ;; esac
            [ "$rc" -ne 0 ] || bad "enterprise: $route $nm with a literal value rendered"
        done
    done
    t="$(helm template rel "$H" "${E[@]}" --set 'controlplane.extraEnv[0].name=LOKI_CONTROL_TOKEN' --set 'controlplane.extraEnv[0].valueFrom.secretKeyRef.name=other' --set 'controlplane.extraEnv[0].valueFrom.secretKeyRef.key=k' 2>&1)"; rc=$?
    if [ "$rc" -eq 0 ]; then ok "enterprise: env lists refuse every literal credential (4 routes x 6 names, literal never printed) and allow valueFrom"; else bad "enterprise: a valueFrom entry was refused (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" --set secrets.anthropicApiKey=E3PLANTEDKEY 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *E3PLANTEDKEY*) false ;; *"set as a plain value"*) true ;; *) false ;; esac; then ok "enterprise refuses a plain provider key value"; else bad "enterprise accepted a plain provider key (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" --set controlplane.replicas=2 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"single writer"*) true ;; *) false ;; esac; then ok "enterprise with replicas=2 refuses to render with the single-writer message"; else bad "enterprise with replicas=2 rendered or gave another message (rc=$rc)"; fi
    t="$(helm template rel "$H" --set persistence.controlDb.enabled=true --set controlplane.replicas=2 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"single writer"*) true ;; *) false ;; esac; then ok "default values with persistence on and replicas=2 refuse to render with the single-writer message"; else bad "persistence on with replicas=2 rendered or gave another message (rc=$rc)"; fi
    # #835: no volume setting lets a second Hub replica render (each would open its own SQLite store behind one Service).
    t="$(helm template rel "$H" --set persistence.controlDb.enabled=false --set persistence.auditLogs.enabled=false --set controlplane.replicas=2 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"single writer"*) true ;; *) false ;; esac; then ok "persistence off and no audit volume with replicas=2 still refuses to render"; else bad "replicas=2 with persistence and the audit volume off rendered (rc=$rc)"; fi
    t="$(bash "$ROOT/deploy/helm/exercise.sh" --render 2>&1)"; rc=$?
    if [ "$rc" -eq 0 ] && [ "$(grep -c '^PASS  render: ' <<< "$t")" = 3 ]; then ok "chart: replicated Hub and PostgreSQL writer settings render"; else bad "exercise --render rc $rc: $(head -c 400 <<< "$t")"; fi
    ha=("${E[@]}" -f "$H/values-enterprise-ha.yaml" --set controlplane.database.existingSecret=hub-db --set persistence.hubFiles.existingClaim=hub-files)
    # A4-1: a named claim for received files is mounted on every Hub.
    t="$(helm template rel "$H" "${ha[@]}" --show-only templates/deployment-controlplane.yaml 2>&1)"
    if grep -q 'claimName: "hub-files"$' <<< "$t" && grep -q 'mountPath: /home/loki/.loki/control/seen$' <<< "$t"; then ok "chart: every Hub mounts the shared claim where received files are kept"; else bad "chart: the shared claim is not mounted on the Hubs"; fi
    # A4-2: keys handed to the Hub are kept on a volume, with a database (the shared claim) and without (the SQLite claim).
    if grep -A1 'name: LOKI_SECRET_HOME$' <<< "$t" | grep -q 'value: "/home/loki/.loki/control/seen/.secret-home"$' &&
        helm template rel "$H" --show-only templates/deployment-controlplane.yaml 2>&1 | grep -A1 'name: LOKI_SECRET_HOME$' | grep -q 'value: "/home/loki/.loki/control/secret-home"$'; then
        ok "chart: keys handed to the Hub are kept on its volume"
    else
        bad "chart: keys handed to the Hub are not on a volume"
    fi
    # A config.controlDb outside ~/.loki keeps the keys under the denied folder, served by the same claim.
    t="$(helm template rel "$H" --set config.controlDb=/data/control.db --show-only templates/deployment-controlplane.yaml 2>&1)"
    if grep -A1 'name: LOKI_SECRET_HOME$' <<< "$t" | grep -q 'value: "/home/loki/.loki/control/secret-home"$' && grep -q 'subPath: secret-home$' <<< "$t"; then
        ok "chart: keys stay under the denied control folder with the database elsewhere"
    else
        bad "chart: keys left the denied control folder with config.controlDb=/data/control.db"
    fi
    for setting in controlplane.replicas=1 controlplane.database.existingSecret=loki-control worker.enabled=true controlplane.tenancy=false \
        controlplane.probes.readiness.path=/live controlplane.probes.readiness.path=/health controlplane.probes.liveness.path=/ready \
        controlplane.probes.readiness.port=9191 controlplane.probes.liveness.port=other \
        pdb.enabled=false,pdb.multiHub=false pdb.minAvailable=0 pdb.minAvailable=4 pdb.maxUnavailable=3 pdb.maxUnavailable=67% \
        'controlplane.extraEnv[0].name=LOKI_CONTROL_REQUIRE_POSTGRES' 'controlplane.extraEnv[0].name=LOKI_QUEUE' security.networkPolicy.egress=null; do
        if helm template rel "$H" "${ha[@]}" --set "$setting" >/dev/null 2>&1; then bad "enterprise HA accepted $setting"; else ok "enterprise HA refused $setting"; fi
    done
    # Changing the actual bind port is fine. The HA Hub must never import the whole owner Secret.
    if t="$(helm template rel "$H" "${ha[@]}" --show-only templates/deployment-controlplane.yaml \
        --set config.controlPort=9191,controlplane.probes.readiness.port=9191,controlplane.probes.liveness.port=http \
        --set pdb.maxUnavailable=33%,secrets.controlTokenKey=OWNER 2>&1)" &&
        grep -A4 'name: LOKI_CONTROL_TOKEN$' <<< "$t" | grep -q 'key: "OWNER"$' &&
        grep -q 'key: LOKI_CONTROL_DB$' <<< "$t" && ! grep -q 'secretRef:' <<< "$t"; then
        ok "enterprise HA probes track the Hub port and only named Secret keys reach the Hub"
    else
        bad "enterprise HA lost a named key, imported the owner Secret or refused valid probe and budget settings"
    fi
    pool=(-f "$H/values-worker-only.yaml" --set worker.hubQueue.externalUrl=https://hub.example.internal \
        --set worker.hubQueue.tokenSecret.name=worker-auth,worker.hubQueue.tokenSecret.key=WORKER \
        --set worker.hubQueue.statsTokenSecret.name=scale-auth,worker.hubQueue.statsTokenSecret.key=STATS \
        --set-json 'security.networkPolicy.workerEgress=[{"to":[{"ipBlock":{"cidr":"192.0.2.1/32"}}],"ports":[{"port":443}]}]')
    for setting in worker.replicas=0 worker.autoscaling.enabled=true,worker.autoscaling.minReplicas=0 \
        worker.autoscaling.enabled=true,worker.autoscaling.minReplicas=2,worker.autoscaling.maxReplicas=1 \
        keda.enabled=true,keda.minReplicaCount=2,keda.maxReplicaCount=1; do
        if helm template rel "$H" "${pool[@]}" --set "$setting" >/dev/null 2>&1; then bad "worker-only accepted $setting"; else ok "worker-only refused $setting"; fi
    done
    for setting in worker.replicas=1 worker.autoscaling.enabled=true,worker.autoscaling.minReplicas=1 keda.enabled=true,keda.minReplicaCount=0,worker.replicas=0; do
        if t="$(helm template rel "$H" "${pool[@]}" --set "$setting" 2>&1)" && grep -q ' - work$' <<< "$t" && ! grep -q 'work-pinned' <<< "$t"; then
            ok "worker-only keeps the ordinary worker for $setting"
        else
            bad "worker-only changed or refused ordinary work for $setting"
        fi
    done
    enrollment='worker.hubQueue.identity.org=enterprise-01,worker.hubQueue.identity.region=us-east,worker.hubQueue.identity.tokenId=aaaaaaaaaa01'
    for mode in deployment serverless; do
        if t="$(helm template rel "$H" "${pool[@]}" --set-string "$enrollment" --set "worker.mode=$mode,keda.enabled=true" 2>&1)" &&
            [ "$(grep -c ' - work-pinned$' <<< "$t")" = 1 ] && ! grep -q ' - work$' <<< "$t" &&
            grep -Fq 'url: https://hub.example.internal/v1/queue/stats?org=enterprise-01&region=us-east&worker=aaaaaaaaaa01' <<< "$t" &&
            grep -q 'valueLocation: regional_workers_wanted$' <<< "$t" && ! grep -q 'valueLocation: workers_wanted$' <<< "$t" &&
            grep -A1 'name: scale-auth' <<< "$t" | grep -q 'key: "STATS"$' &&
            [ "$(grep -A6 ' - work-pinned$' <<< "$t" | awk '{print $2}' | paste -sd ' ' -)" = 'work-pinned --expect-token-id "aaaaaaaaaa01" --expect-org "enterprise-01" --expect-region "us-east"' ] &&
            { [ "$mode" = deployment ] || grep -q ' - --once$' <<< "$t"; }; then
            ok "worker-only $mode checks the complete expected identity in its lease process"
        else
            bad "worker-only $mode omitted, duplicated or changed the worker identity"
        fi
    done
    for setting in worker.hubQueue.identity.org=enterprise-01 "$enrollment,worker.hubQueue.identity.region=" \
        "$enrollment,worker.hubQueue.identity.tokenId=INVALID" "$enrollment,worker.hubQueue.identity.extra=x"; do
        if helm template rel "$H" "${pool[@]}" --set-string "$setting" >/dev/null 2>&1; then bad "worker-only accepted invalid identity $setting"; else ok "worker-only refused invalid identity $setting"; fi
    done
    if helm template rel "$H" --set secrets.controlToken=E3PINNED --set-string "$enrollment" >/dev/null 2>&1; then
        bad "ordinary install silently ignored worker-only identity"
    else
        ok "worker identity pins require a separate worker-only release"
    fi
    t="$(helm template rel "$H" --set controlplane.replicas=2 --set controlplane.database.existingSecret=hub-db --set worker.enabled=false --set persistence.hubFiles.existingClaim=hub-files 2>&1)"
    [ "$(grep -c '^kind: PodDisruptionBudget$' <<< "$t")" = 1 ] && ok "multiple Hubs get a disruption budget without workers" || bad "missing or extra Hub budget"
    # Plant: drop (?i) or \s* from the config.controlDb test of autonomi.controlplane.preflight (the Hub trims the address and reads it in any case).
    r=""
    for u in postgres://u:DBPLANTED@h/d ' postgres://u:DBPLANTED@h/d' PostgreSQL://u:DBPLANTED@h/d; do
        t="$(helm template rel "$H" --set-string "config.controlDb=$u" 2>&1)"; rc=$?
        if [ "$rc" -eq 0 ] || case "$t" in *DBPLANTED*) true ;; *"as a plain value"*) false ;; *) true ;; esac; then r="$r [$u: rc $rc]"; fi
    done
    if [ -z "$r" ]; then ok "chart: a database address as a plain value is refused in every spelling the Hub reads, and never printed"; else bad "chart: plain database address:$r"; fi
    if helm template rel "$H" "${A[@]}" > "$T/air.yaml" 2>"$T/air.err"; then
        imgs="$(grep -E '^[[:space:]]+image:' "$T/air.yaml" | sed 's/^[[:space:]]*image:[[:space:]]*//; s/"//g')"
        n="$(printf '%s\n' "$imgs" | grep -c .)"
        stray="$(printf '%s\n' "$imgs" | grep -v -E "^$REG/[^[:space:]]+@sha256:[a-f0-9]{64}$" || true)"
        if [ "$n" -ge 2 ] && [ -z "$stray" ]; then ok "air-gapped: every image ($n) is under the private registry and pinned by digest"; else bad "air-gapped images not all pinned under $REG (n=$n): $stray"; fi
        has "air-gapped: nonessential-traffic switches in the ConfigMap" "$(cat "$T/air.yaml")" 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"'
    else
        bad "air-gapped render failed: $(head -c 300 "$T/air.err")"
    fi
    # The air-gapped profile is more than images: it needs the enterprise file and config.airgap, and every outbound
    # host the chart passes on must be listed in airgap.allowedHosts (or allowed as a recorded exception).
    t="$(helm template rel "$H" -f "$H/values-airgap.yaml" --set secrets.existingSecret=loki-control 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"needs profile.enterprise"*) true ;; *) false ;; esac; then ok "air-gapped without the enterprise file refuses to render"; else bad "air-gapped rendered without the enterprise file (rc=$rc)"; fi
    while IFS='|' read -r setv want allow; do
        read -r -a sv <<< "$setv"
        t="$(helm template rel "$H" "${A[@]}" "${sv[@]}" 2>&1)"; rc=$?
        if [ "$rc" -ne 0 ] && case "$t" in *"$want"*) true ;; *) false ;; esac; then
            if helm template rel "$H" "${A[@]}" "${sv[@]}" --set "$allow=true" >/dev/null 2>&1; then ok "air-gapped refuses [$setv] and $allow allows it"; else bad "air-gapped [$setv] still refused with $allow=true"; fi
        else
            bad "air-gapped rendered [$setv] or gave another message (rc=$rc)"
        fi
    done <<'AIR'
--set config.airgap=false|config.airgap must be true|profile.allow.nonessentialTraffic
--set security.networkPolicy.enabled=false|networkPolicy.enabled must be true|profile.allow.networkPolicyOff
--set config.otelEndpoint=https://otel.public.example.com:4318|"otel.public.example.com", which is not in airgap.allowedHosts|profile.allow.unlistedHosts
--set config.otelEndpoint=https://user@otel.evil.example.com/x --set airgap.allowedHosts[0]=example.internal|"otel.evil.example.com"|profile.allow.unlistedHosts
--set config.otelEndpoint=http://notexample.internal:4318 --set airgap.allowedHosts[0]=example.internal|"notexample.internal"|profile.allow.unlistedHosts
--set workspace.initClone.enabled=true --set workspace.initClone.repo=https://github.example.com/o/r.git --set workspace.initClone.image=registry.example.internal/loki/git@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|workspace.initClone.repo points at|profile.allow.unlistedHosts
AIR
    if helm template rel "$H" "${A[@]}" --set config.otelEndpoint=http://otel.obs.example.internal:4318 --set 'airgap.allowedHosts[0]=example.internal' >/dev/null 2>&1; then ok "air-gapped renders an OTEL endpoint below an allowed host"; else bad "air-gapped refused an OTEL endpoint below an allowed host"; fi
    t="$(helm template rel "$H" "${E[@]}" -f "$H/values-airgap.yaml" --set "airgap.registry=$REG" --set "image.repository=$REG/loki-mode" --set "tests.image=$REG/curl@sha256:$D64" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"image.digest must be"*) true ;; *) false ;; esac; then ok "air-gapped without an image digest refuses to render"; else bad "air-gapped rendered without an image digest (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" -f "$H/values-airgap.yaml" --set "airgap.registry=$REG" --set "image.repository=$REG/loki-mode" --set "image.digest=sha256:$D64" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *curlimages*) true ;; *) false ;; esac; then ok "air-gapped with the public helm test image refuses to render"; else bad "air-gapped rendered the public test image (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" -f "$H/values-airgap.yaml" --set "airgap.registry=$REG" --set "image.digest=sha256:$D64" --set "tests.image=$REG/curl@sha256:$D64" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"is not under airgap.registry"*asklokesh*|*asklokesh*"is not under airgap.registry"*) true ;; *) false ;; esac; then ok "air-gapped with the public image.repository refuses to render"; else bad "air-gapped rendered the public image.repository (rc=$rc)"; fi
    t="$(helm template rel "$H" "${E[@]}" --set ingress.enabled=true 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"ingress.enabled must be false"*) true ;; *) false ;; esac; then ok "enterprise with ingress.enabled=true refuses to render"; else bad "enterprise rendered an Ingress (rc=$rc)"; fi
    # Cluster DNS: with every values file that ships, a rule that opens port 53 names the cluster's DNS pods and nothing wider.
    # Plants: networkpolicy.yaml, boxes-networkpolicy.yaml or values-airgap.yaml write a port 53 rule of their own in place of the DNS rule.
    dns_rules() { # one line for each rendered egress rule that opens port 53 or 5353: its to, as written
        awk '/^  egress:/{e=1} /^(---|  ingress:|  podSelector:|  policyTypes:)/{if(r!="")print r; r=""; e=0} e && /^    - /{if(r!="")print r; r=""} e && /^  /{gsub(/^ +/,""); r=r $0 ";"} END{if(r!="")print r}' | grep -E 'port: (53|5353)([,};]|$)'
    }
    DNS_TO='to:;- namespaceSelector:;matchLabels:;kubernetes.io/metadata.name: kube-system;podSelector:;matchLabels:;k8s-app: kube-dns;ports:;'
    everything=(--set secrets.controlToken=E3PINNED --set security.networkPolicy.enabled=true --set controlplane.tenancy=true --set receiver.enabled=true
        --set receiver.tokenSecret.name=rt --set receiver.webhookSecret.name=wh --set boxes.enabled=true --set boxes.allowContainerLevel=true)
    worker_only=(-f "$H/values-worker-only.yaml" --set worker.hubQueue.externalUrl=https://hub.example.internal --set worker.hubQueue.tokenSecret.name=t
        --set worker.hubQueue.tokenSecret.key=K --set-json 'security.networkPolicy.workerEgress=[{"clusterDNS":true},{"to":[{"ipBlock":{"cidr":"192.0.2.1/32"}}],"ports":[{"port":443}]}]')
    for profile in enterprise airgap ha worker-only values-ha values-production everything; do
        case "$profile" in
            enterprise) args=("${E[@]}") ;;
            airgap) args=("${A[@]}") ;;
            ha) args=("${E[@]}" -f "$H/values-enterprise-ha.yaml" --set controlplane.database.existingSecret=hub-db --set persistence.hubFiles.existingClaim=hub-files) ;;
            worker-only) args=("${worker_only[@]}") ;;
            values-ha) args=(-f "$H/values-ha.yaml" --set secrets.controlToken=E3PINNED) ;;
            values-production) args=(-f "$H/values-production.yaml" --set secrets.controlToken=E3PINNED) ;;
            everything) args=("${everything[@]}") ;;
        esac
        t="$(helm template rel "$H" "${args[@]}" 2>"$T/dns.err" | dns_rules)"
        if [ -n "$t" ] && ! grep -qvF -e "$DNS_TO" <<< "$t"; then ok "cluster DNS: $profile opens port 53 to the cluster's DNS pods only"; else bad "cluster DNS: $profile :: ${t:-no port 53 rule} $(tail -1 "$T/dns.err")"; fi
    done
    t="$(helm template rel "$H" "${everything[@]}" 2>&1 | dns_rules | grep -c .)"
    [ "$t" = 3 ] && ok "cluster DNS: the gate, the worker and the receiver each ask the cluster's DNS" || bad "cluster DNS: expected 3 rules, got $t"
    t="$(helm template rel "$H" "${everything[@]}" --set-json 'security.networkPolicy.dns={"to":[{"ipBlock":{"cidr":"169.254.20.10/32"}}],"port":5353}' 2>&1 | dns_rules)"
    { [ "$(grep -c 'cidr: 169.254.20.10/32;ports:;- {port: 5353, protocol: UDP};- {port: 5353, protocol: TCP};' <<< "$t")" = 3 ] && ! grep -q kube-dns <<< "$t"; } &&
        ok "cluster DNS: security.networkPolicy.dns names another place and port in every rule" || bad "cluster DNS: the named place did not replace the default: $t"
    t="$(helm template rel "$H" "${E[@]}" --set-json 'security.networkPolicy.egress=[{"clusterDNS":false}]' 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && grep -q 'clusterDNS: true and nothing else' <<< "$t"; then ok "cluster DNS: clusterDNS: false in an egress list refuses to render"; else bad "cluster DNS: clusterDNS: false rendered (rc=$rc)"; fi
else
    echo "  SKIP: helm-install-profiles: helm is not installed (the static legs above still ran)"
fi

un=""
for n in $(sed -nE 's/^ +(- )?(LOKI_[A-Z0-9_]+)[:=].*/\2/p' "$ROOT/deploy/helm/autonomi/templates/configmap.yaml" "$ROOT/deploy/docker-compose/docker-compose.yml"); do
    grep -rqw --exclude-dir=node_modules "$n" "$ROOT/loki-ts/src" "$ROOT/packages/control-plane/src" "$ROOT/autonomy" "$ROOT/bin" || un="$un $n"
done
[ -z "$un" ] && ok "every LOKI_ name the ConfigMap and the compose file set is named by the code" || bad "set in a container and named by no code:$un"

# --- lane IMAGE: the Hub chart (deploy/helm/control-plane) ---
if command -v helm >/dev/null 2>&1; then
    HC="$ROOT/deploy/helm/control-plane"
    check "Hub chart: helm lint with the token Secret named" helm lint "$HC" --set controlToken.existingSecret=hub-token
    t="$(helm template rel "$HC" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && case "$t" in *"controlToken.existingSecret is required"*) true ;; *) false ;; esac; then ok "Hub chart: refuses to render without the token Secret"; else bad "Hub chart rendered without the token Secret (rc=$rc)"; fi
    if helm template rel "$HC" --set controlToken.existingSecret=hub-token > "$T/hub-chart.yaml" 2>"$T/hub-chart.err"; then
        python3 -I - "$T/hub-chart.yaml" > "$T/hub-chart.res" 2>&1 <<'PY'
import re, sys
t = open(sys.argv[1]).read()
docs = t.split("\n---\n")
def doc(kind):
    return [x for x in docs if re.search(r"(?m)^kind: %s$" % kind, x)]
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
dep = (doc("Deployment") or [""])[0]
res("Hub chart: a PersistentVolumeClaim mounted at /data", [m for m, ok in (("pvc", doc("PersistentVolumeClaim")), ("claim", "persistentVolumeClaim:" in dep), ("mount", "mountPath: /data" in dep)) if not ok])
res("Hub chart: the token comes from the named Secret only, no Secret rendered",
    [m for m, ok in (("secretKeyRef", re.search(r"- name: LOKI_CONTROL_TOKEN\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: hub-token\n", dep)), ("no Secret", not doc("Secret")),
                     ("no insecure bind", "LOKI_CONTROL_ALLOW_INSECURE_BIND" not in t)) if not ok])
res("Hub chart: readiness probe on /ready", [] if re.search(r"readinessProbe:\n\s+httpGet:\n\s+path: /ready", dep) else ["readiness"])
res("Hub chart: no Kubernetes API token in the pod", [] if "automountServiceAccountToken: false" in dep else ["automount"])
res("Hub chart: no model key and no tenancy or queue switch by default",
    [m for m in ("ANTHROPIC", "OPENAI", "OPENROUTER", "CLAUDE_CODE_OAUTH_TOKEN", "LOKI_TENANCY", "LOKI_QUEUE") if m in t])
res("Hub chart: non-root, read-only root filesystem, 1 replica", [m for m, ok in (("nonroot", "runAsNonRoot: true" in dep), ("ro", "readOnlyRootFilesystem: true" in dep), ("replicas", re.search(r"(?m)^  replicas: 1$", dep))) if not ok])
PY
        e3res < "$T/hub-chart.res"
    else
        bad "Hub chart render failed: $(head -c 300 "$T/hub-chart.err")"
    fi
    has "Hub chart: the pod names a seccomp profile, which a restricted namespace asks for" "$(cat "$T/hub-chart.yaml")" 'type: RuntimeDefault'
    t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set persistence.retainOnUninstall=null 2>&1)"
    has "Hub chart: an unset retainOnUninstall keeps the claim" "$t" 'helm.sh/resource-policy: keep'
    # helm install asks a cluster even with --dry-run=client, and helm template prints no notes: a copy of the chart includes them in a template of its own.
    # The copy carries the notes as a block of comment lines, so they render line by line with Helm 3 and Helm 4 and no cluster.
    cp -R "$HC" "$T/hub-notes" && printf '{{ include (print $.Template.BasePath "/NOTES.txt") . | trim | replace "\\n" "\\n# " | printf "# %%s" }}\n' > "$T/hub-notes/templates/zz-notes.yaml"
    hub_notes() { helm template rel "$T/hub-notes" --show-only templates/zz-notes.yaml "$@" 2>&1; }
    t="$(hub_notes --set controlToken.existingSecret=hub-token --set tls.existingSecret=cert)"
    has "Hub chart: with TLS the printed address is https" "$t" 'LOKI_CONTROL_URL=https://127.0.0.1:'
    for nm in ANTHROPIC_API_KEY OPENAI_API_KEY OPENROUTER_API_KEY CLAUDE_CODE_OAUTH_TOKEN; do
        t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set existingSecret=keys --set "secretKeys={$nm}" 2>&1)"; rc=$?
        if [ "$rc" -ne 0 ] && case "$t" in *"secretKeys names $nm, a model provider key"*) true ;; *) false ;; esac; then ok "Hub chart: refuses $nm in secretKeys"; else bad "Hub chart rendered $nm from secretKeys (rc=$rc)"; fi
        t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set "extraEnv[0].name=$nm" --set "extraEnv[0].value=HUBPLANTLITERAL" 2>&1)"; rc=$?
        if [ "$rc" -ne 0 ] && case "$t" in *HUBPLANTLITERAL*) false ;; *"extraEnv names $nm"*) true ;; *) false ;; esac; then ok "Hub chart: refuses $nm in extraEnv and never prints its value"; else bad "Hub chart rendered or echoed $nm from extraEnv (rc=$rc)"; fi
    done
    t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set existingSecret=keys --set 'secretKeys={SLACK_WEBHOOK_URL}' 2>&1)"
    has "Hub chart: a non-model key in secretKeys still renders" "$t" "- name: SLACK_WEBHOOK_URL"
    t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set queue=true --set tenancy=true 2>&1)"
    has "Hub chart: queue=true sets LOKI_QUEUE=control" "$t" $'- name: LOKI_QUEUE\n              value: control'
    has "Hub chart: tenancy=true sets LOKI_TENANCY=1" "$t" $'- name: LOKI_TENANCY\n              value: "1"'
    t="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set replicas=2 2>&1)"; rc=$?
    t2="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set replicas=2 --set database.existingSecret=hub-db 2>&1)"
    has "Hub chart: require PostgreSQL at runtime" "$t2" $'name: LOKI_CONTROL_REQUIRE_POSTGRES\n              value: "1"'
    for setting in 'extraEnv[0].name=LOKI_CONTROL_DB' 'secretKeys[0]=LOKI_CONTROL_REQUIRE_POSTGRES'; do
        t3="$(helm template rel "$HC" --set controlToken.existingSecret=hub-token --set "$setting" 2>&1)"; rc3=$?
        [ "$rc3" -ne 0 ] && grep -q 'Hub manages its store' <<< "$t3" && ok "Hub refused $setting" || bad "Hub accepted or misreported $setting"
    done
    [ "$rc" -ne 0 ] && grep -q "needs a Postgres store" <<< "$t" && grep -q "type: RollingUpdate" <<< "$t2" && grep -q "name: hub-db" <<< "$t2" && ! grep -qE "/data/control.db|claimName" <<< "$t2" \
        && ok "Hub chart: two replicas need the Postgres store, which comes from a Secret, and mount no claim that one node holds" || bad "Hub chart: replicas=2 without a database rc $rc: $(head -c 200 <<< "$t")"
else
    echo "  SKIP: helm-hub-chart: helm is not installed"
fi

# --- #793: what an install with the default values is, what an upgrade keeps, and the exercise script ---
mounts="$(sed -n '/^RUN mkdir -p \/work/,/[^\\]$/p' "$ROOT/docker/Dockerfile")"
case "$mounts" in *" /home/loki/.loki/control /home/loki/.loki/dashboard/audit "*"chown -R loki:loki"*"/home/loki"*) ok "the image has the folders the chart mounts volumes on, owned by the user it runs as (the runtime would make them owned by root)" ;; *) bad "docker/Dockerfile does not make the chart's mount folders before the chown: $mounts" ;; esac
rel="$ROOT/.github/workflows/release.yml"
if grep -q 'helm package deploy/helm/autonomi --version "${V}" --app-version "${V}" --destination release$' "$rel" && grep -q '^            "release/loki-mode-chart-${V}.tgz" ' "$rel"; then ok "release.yml packages the chart under the release's version and attaches it"; else bad "release.yml does not package and attach the chart"; fi
if command -v helm >/dev/null 2>&1; then
    doc() { python3 -I -c 'import sys
for d in open(sys.argv[1]).read().split("\n---\n"):
    if "\nkind: " + sys.argv[2] + "\n" in "\n" + d and "\n  name: " + sys.argv[3] + "\n" in d: print(d)' "$@"; }
    helm template rel "$H" --set secrets.controlToken=E3PINNED > "$T/d793.yaml" 2>&1
    w="$(doc "$T/d793.yaml" Deployment rel-autonomi-worker)"; c="$(doc "$T/d793.yaml" Deployment rel-autonomi-controlplane)"
    case "$w" in *"- loki
            - queue
            - work
"*"name: LOKI_QUEUE
              value: \"control\""*) [ -z "$(grep '^kind: Job' "$T/d793.yaml")" ] && ok "default values: worker pods take work from the Hub's queue, and there is no one-build Job" || bad "default values still render a Job" ;; *) bad "default values: the worker does not run loki queue work on the Hub's queue: $(head -c 300 <<< "$w")" ;; esac
    has "default values: the Hub puts started work on that queue" "$c" 'name: LOKI_QUEUE'
    wt="$(grep -A4 'name: LOKI_CONTROL_TOKEN$' <<< "$w" | tr -d ' ')"; ct="$(grep -A4 'name: LOKI_CONTROL_TOKEN$' <<< "$c" | tr -d ' ')"
    [ -n "$wt" ] && [ "$wt" = "$ct" ] && ok "default values: the worker and the Hub read the same token Secret" || bad "default values: token sources differ: $wt | $ct"
    pvc="$(doc "$T/d793.yaml" PersistentVolumeClaim rel-autonomi-control-db)"; dbdir="$(sed -n '/name: LOKI_CONTROL_DB$/{n;s/.*value: "\(.*\)\/[^/]*"$/\1/p;}' <<< "$c")"
    [ -n "$dbdir" ] && grep -q "mountPath: $dbdir$" <<< "$c" && grep -q 'helm.sh/resource-policy: keep' <<< "$pvc" && grep -q 'type: Recreate' <<< "$c" && ok "default values: the Hub's database is on a volume of its own that an upgrade and an uninstall keep" || bad "default values: the Hub's database ($dbdir) is not on a kept volume"
    ns="$(helm template rel "$H" --set secrets.controlToken=E3PINNED --set createNamespace=true -n own 2>&1)"
    grep -q 'helm.sh/resource-policy: keep' <<< "$(doc <(printf '%s' "$ns") Namespace own)" && ok "createNamespace: an uninstall leaves the namespace, so the kept claim survives" || bad "createNamespace: an uninstall deletes the namespace and the Hub's record with it"
    helm template rel "$ROOT/deploy/helm/control-plane" --set controlToken.existingSecret=t > "$T/hub.yaml" 2>&1
    hn="$(hub_notes --set controlToken.existingSecret=t --set replicas=2 --set database.existingSecret=d)"; h1="$(hub_notes --set controlToken.existingSecret=t)"
    grep -q 'Each pod makes its own secrets key' <<< "$hn" && ! grep -q 'own secrets key' <<< "$h1" && grep -q 'Before an upgrade, copy what the Hub keeps' <<< "$h1" && grep -q 'helm uninstall keeps the claim rel-loki-control-plane' <<< "$h1" \
        && ok "Hub chart: the install notes say to copy before an upgrade, what an uninstall keeps, and warn of one secrets key per pod" || bad "Hub chart: install notes: $(tail -8 <<< "$hn")"
    hp="$(hub_notes --set controlToken.existingSecret=t --set persistence.enabled=false)"; hr="$(hub_notes --set controlToken.existingSecret=t --set-string persistence.retainOnUninstall=false)"
    grep -q 'do not scale it to 0' <<< "$hp" && ! grep -q 'Scale the Deployment to 0' <<< "$hp" && ! grep -q 'do not scale it to 0' <<< "$h1" && ! grep -q 'keeps the claim' <<< "$hr" && grep -q 'Before an upgrade' <<< "$hr" \
        && ok "Hub chart: the notes never say to scale a Hub with no claim to 0, nor that a claim the uninstall deletes is kept" || bad "Hub chart: install notes without a claim: $(tail -8 <<< "$hp")"
    grep -q 'helm.sh/resource-policy: keep' <<< "$(doc "$T/hub.yaml" PersistentVolumeClaim rel-loki-control-plane)" && ok "Hub chart: an uninstall keeps the Hub's record" || bad "Hub chart: an uninstall deletes the Hub's record"
    t="$(helm template rel "$H" --set worker.spec=acme/shop#1 2>&1)"; rc=$?
    [ "$rc" != 0 ] && grep -q 'Set worker.mode=job' <<< "$t" && ok "worker.spec without job mode is refused, naming the setting (0.1.0 ran it by default)" || bad "worker.spec in deployment mode rendered: rc $rc"
    jn() { helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=job "$@" | sed -n '/^kind: Job/,/^spec:/s/^  name: //p'; }
    j1="$(jn)"; j2="$(jn)"; j3="$(jn --set image.tag=99.0.0)"
    [ -n "$j1" ] && [ "$j1" = "$j2" ] && [ "$j1" != "$j3" ] && ok "job mode: the same values keep the Job, and a new image makes a new one (Kubernetes refuses a changed pod in the same Job)" || bad "job mode names: '$j1' '$j2' '$j3'"
    [ -n "$j1" ] && [ "$j1" = "$(jn --set worker.activeDeadlineSeconds=86400)" ] && ok "removing the legacy default keeps the same Job against its workspace" || bad "removing the 24-hour default replaces the Job"
    for mode in job serverless; do
        if [ "$mode" = job ]; then target=job-worker; indent="  "; else target=keda-scaledjob; indent="    "; fi
        render=(helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode="$mode" --show-only "templates/$target.yaml")
        for seconds in default 0 1 86400 1209600; do
            option=()
            if [ "$seconds" != default ]; then option=(--set worker.activeDeadlineSeconds="$seconds"); fi
            if ! t="$("${render[@]}" "${option[@]}" 2>&1)" || ! grep -q 'name: LOKI_DURABLE_STATE$' <<< "$t"; then
                bad "$mode deadline $seconds lost the durable worker: $(head -c 150 <<< "$t")"
                continue
            fi
            if [ "$seconds" = default ] || [ "$seconds" = 0 ]; then
                ! grep -q 'activeDeadlineSeconds:' <<< "$t" && ok "$mode deadline $seconds lets a healthy build continue" || bad "$mode deadline $seconds still caps builds"
                if [ "$mode" = job ]; then has "batch worker keeps its workspace with deadline $seconds" "$t" "claimName: rel-autonomi-checkpoints"; fi
            else
                [ "$(grep 'activeDeadlineSeconds:' <<< "$t")" = "${indent}activeDeadlineSeconds: $seconds" ] && ok "$mode honors activeDeadlineSeconds=$seconds" || bad "$mode dropped or changed its $seconds second limit"
            fi
        done
        for invalid in -1 0.5 9223372036854775808; do
            t="$(printf 'worker:\n  activeDeadlineSeconds: %s\n' "$invalid" | "${render[@]}" -f - 2>&1)"; rc=$?
            [ "$rc" -ne 0 ] && grep -q 'activeDeadlineSeconds' <<< "$t" && ok "$mode refused deadline $invalid" || bad "$mode did not reject deadline $invalid at the setting"
        done
    done
    t="$(helm template rel "$H" --set secrets.controlToken=E3PINNED --set keda.enabled=true 2>&1)"; t2="$(helm template rel "$H" --set secrets.controlToken=E3PINNED --set keda.enabled=true --set keda.minReplicaCount=1 2>&1)"
    grep -q 'selectPolicy: Disabled' <<< "$t" && ! grep -q 'selectPolicy: Disabled' <<< "$t2" && ok "queue scaling: with minReplicaCount 0 no single pod is removed while others build; with 1 or more it can scale in" || bad "queue scaling: scale-in rules are wrong"
    k1="$(helm template rel "$H" --set secrets.controlToken=E3ONE | grep 'checksum/token')"; k2="$(helm template rel "$H" --set secrets.controlToken=E3TWO | grep 'checksum/token')"
    [ "$(grep -c . <<< "$k1")" = 2 ] && [ "$k1" != "$k2" ] && ! helm template rel "$H" | grep -q 'checksum/token' && ok "a new secrets.controlToken restarts the Hub and the workers; a generated one is not hashed" || bad "token checksum: '$k1' '$k2'"
    t="$(helm template rel "$H" --set persistence.controlDb.enabled=false 2>&1)"
    has "a Hub with only the audit claim is replaced, not rolled beside itself" "$t" 'type: Recreate'
    t="$(helm template rel "$H" --show-only templates/tests/test-controlplane-health.yaml --set security.containerSecurityContext.readOnlyRootFilesystem=true 2>&1)"
    has "helm test: the probe can write its body with a read-only root filesystem" "$t" 'mountPath: /tmp'
    for f in production ha; do check "helm lint: values-$f.yaml" helm lint "$H" -f "$H/values-$f.yaml"; done
    if helm package "$H" --version 9.8.7 --app-version 9.8.7 --destination "$T" >/dev/null 2>&1 && helm template rel "$T/autonomi-9.8.7.tgz" --set secrets.controlToken=E3PINNED > "$T/pk.yaml" 2>&1; then
        [ "$(grep -c 'image: asklokesh/loki-mode:9.8.7$' "$T/pk.yaml")" = 2 ] && ok "the packaged chart renders with the image of its own release" || bad "the packaged chart does not use its release's image: $(grep 'image:' "$T/pk.yaml" | tr '\n' ' ')"
    else bad "the chart does not package or the package does not render"; fi
else
    echo "  SKIP: helm-default-install: helm is not installed"
fi

# The exercise script against a real Hub (tests/min/fixtures/chart-exercise.ts) with a stand-in kubectl and helm: the stand-ins answer for the cluster,
# so these legs show that the script asks the right things, and says FAIL when the cluster misbehaves. They do not show that the chart installs.
if [ -d "$ROOT/packages/control-plane/node_modules" ]; then
    EX="$T/ex"; mkdir -p "$EX/bin" "$EX/hub"
    cat > "$EX/bin/kubectl" <<'SH'
#!/bin/bash
echo "kubectl $*" >> "$EX_LOG"
case "$*" in
  *"get secret"*) printf 'exercise-token' | base64 ;;
  *port-forward*) exec sleep 600 ;;
  *"component=controlplane"*) [ "$EX_BAD" = uid ] && [ "$(cat "$EX_DIR/uid")" = uid-1 ] && exit 1; cat "$EX_DIR/uid" ;;
  *"component=worker"*) if [ -f "$EX_DIR/keda" ]; then [ "$EX_BAD" = scale ] && exit 0; printf 'header = "Authorization: Bearer exercise-token"\n' | curl -s --config - "$EX_URL/v1/queue/stats" | python3 -I -c 'import json, sys
n = min(3, json.load(sys.stdin)["workers_wanted"])
if not n and sys.argv[1] == "blind": sys.exit(1)  # the cluster stops answering instead of saying none
for i in range(n): print("pod-%d" % i)' "$EX_BAD"
    else echo pod-0; fi ;;
  *"get crd"*) [ "$EX_BAD" != nokeda ] ;;
  *"delete namespace"*) [ "$EX_BAD" != leftover ] ;;
esac
SH
    cat > "$EX/bin/helm" <<'SH'
#!/bin/bash
echo "helm $*" >> "$EX_LOG"
case "$*" in *" test "*) [ "$EX_BAD" != test ] || { echo "pod failed"; exit 1; } ;; *" upgrade "*)
  [ "$EX_BAD" != install ] || { echo "Error: context deadline exceeded"; exit 1; }
  rm -f "$EX_DIR/keda"; case "$*" in *keda.enabled=true*) touch "$EX_DIR/keda" ;; esac
  case "$*" in *podAnnotations*) [ "$EX_BAD" = same ] || echo uid-2 > "$EX_DIR/uid"
    [ "$EX_BAD" != lose ] || printf 'header = "Authorization: Bearer exercise-token"\n' | curl -s --config - "$EX_URL/forget" >/dev/null ;; esac ;;
esac
exit 0
SH
    chmod +x "$EX/bin/kubectl" "$EX/bin/helm"
    printf 'ANTHROPIC_API_KEY=made-up-value-for-this-test\n' > "$EX/keys.env"
    ex() { # ex <what misbehaves> [arguments]: a fresh Hub and one run of the script; prints its lines, rc last
        local how="$1" hp port="" i rc; shift
        rm -rf "${EX:?}/hub" "$EX/keda"; mkdir -p "$EX/hub"; echo uid-1 > "$EX/uid"; : > "$EX/log"
        bun --no-env-file "$ROOT/tests/min/fixtures/chart-exercise.ts" "$ROOT" "$EX/hub" > "$EX/hub.out" 2>&1 & hp=$!
        for i in $(seq 1 100); do port="$(sed -n 's/^port //p' "$EX/hub.out")"; [ -z "$port" ] || break; sleep 0.1; done
        env PATH="$EX/bin:$PATH" EX_LOG="$EX/log" EX_DIR="$EX" EX_BAD="$how" EX_URL="http://127.0.0.1:$port" LOKI_EXERCISE_PORT="$port" LOKI_EXERCISE_WAIT=3 LOKI_EXERCISE_RUN_WAIT=6 LOKI_EXERCISE_STEP=0.2 \
            bash "$ROOT/deploy/helm/exercise.sh" --context stand-in "$@" 2>&1; rc=$?
        kill "$hp" 2>/dev/null; wait "$hp" 2>/dev/null
        echo "rc=$rc"
    }
    r="$(ex "" --from old.tgz --issue acme/shop#7 --secret-env "$EX/keys.env")"
    [ "$(grep -c '^PASS  ' <<< "$r")" = 4 ] && grep -qx 'rc=0' <<< "$r" && grep -q 'went to 3 with 3 items queued and to 0 with none (counts seen: .*3.* 0)' <<< "$r" && grep -q 'ended .* with receipt abab' <<< "$r" && ok "exercise: install, upgrade with the Hub's data kept, scaling counts and a run with a receipt are each seen and said" || bad "exercise, all well: $r"
    grep -q ' old.tgz ' "$EX/log" && grep -q '^kubectl --context stand-in delete namespace loki-exercise-' "$EX/log" && ! grep -vE -- '--(kube-)?context stand-in( |$)' "$EX/log" | grep -q . && ok "exercise: it starts from the earlier chart, names the cluster in every call and removes only its own namespace" || bad "exercise calls: $(cut -c1-120 "$EX/log" | head -20 | tr '\n' '|')"
    { cat "$EX/log"; printf '%s\n' "$r"; } | grep -c 'made-up-value-for-this-test\|exercise-token' > "$EX/leaks"; [ "$(cat "$EX/leaks")" != 0 ] && bad "exercise: a credential is on a command line or in its output" || ok "exercise: no key or token is printed or put on a command line"
    r="$(ex nokeda)"; [ "$(grep -c '^SKIP  ' <<< "$r")" = 2 ] && [ "$(grep -c '^PASS  ' <<< "$r")" = 2 ] && grep -qx 'rc=0' <<< "$r" && ok "exercise: with no KEDA and no issue, both steps are said to be skipped" || bad "exercise without KEDA: $r"
    for how in "install:install" "test:install" "lose:data" "same:data" "scale:scaling" "blind:scaling" "uid:data"; do
        r="$(ex "${how%%:*}")"; grep -q "^FAIL  ${how#*:}: " <<< "$r" && grep -qx 'rc=1' <<< "$r" && ok "exercise: ${how%%:*} going wrong is a FAIL of the ${how#*:} step" || bad "exercise ${how%%:*}: $r"
    done
    r="$(ex leftover)"; grep -q '^exercise: namespace loki-exercise-.* was not deleted: ' <<< "$r" && ok "exercise: a namespace that could not be removed is named" || bad "exercise leftover: $r"
    bash "$ROOT/deploy/helm/exercise.sh" >/dev/null 2>&1; [ "$?" = 2 ] && ok "exercise: no cluster is assumed; without --context it does nothing" || bad "exercise without --context did not stop"
else
    bad "chart exercise requires the Control Plane's installed dependencies"
fi

# The workspace seed of job mode, run as written in the chart against a local repository: a retry after a failed checkout must not skip.
SEED="$T/seed"; mkdir -p "$SEED/ws"
git init -q "$SEED/src" && echo base > "$SEED/src/file" && git -C "$SEED/src" add file && git -C "$SEED/src" -c user.name=t -c user.email=t@example.invalid commit -qm base && git -C "$SEED/src" tag good
awk '/# Idempotent seed:/ { on = 1 } on && /^  volumeMounts:/ { exit } on' "$ROOT/deploy/helm/autonomi/templates/_helpers.tpl" | sed "s|^      ||; s|/workspace|$SEED/ws|g" > "$SEED/seed.sh"
seed() { LOKI_CLONE_REPO="$SEED/src" LOKI_CLONE_REF="$1" LOKI_CLONE_TOKEN="" LOKI_CLONE_SPEC_PATH="" sh -e "$SEED/seed.sh" >/dev/null 2>&1; }
! seed nosuch && ! seed nosuch && seed good && [ "$(cat "$SEED/ws/file")" = base ] && [ ! -e "$SEED/ws/.git/loki-seeding" ] && [ ! -e "$SEED/ws/.loki-seed" ] \
    && ok "workspace seed: a failed checkout fails again on retry, and a good ref then completes it" || bad "workspace seed: a half-done seed was taken as done"

# cluster.py check, with kubectl and helm answered in process.
r="$(python3 - "$ROOT/deploy/helm" 2>&1 <<'PY'
import contextlib, hashlib, io, json, os, subprocess, sys, tempfile, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster

def answer(args, **kw):
    if "namespace" in args:
        return subprocess.CompletedProcess(args, 1, "", "Error from server (Forbidden): namespaces is forbidden")
    out = "{}"
    if "list" in args:
        out = "[]"
    elif "version" in args:
        out = json.dumps({"serverVersion": {"gitVersion": "v1.31.0"}})
    elif "create" in args:
        out = ""
    elif "storageclass" in args:
        out = '{"items": []}'
    return subprocess.CompletedProcess(args, 0, out, "")

tried = []
cluster.run, cluster.try_objects = answer, lambda *args: tried.append(1)
a = types.SimpleNamespace(context="c", namespace="n", release="r", chart="x", values=[], set=[], copy=None)
out = io.StringIO()
with contextlib.redirect_stdout(out):
    cluster.cmd_check(a)
print("refused-read", bool(tried) and "does not exist" not in out.getvalue())

hub = {"kind": "Deployment", "metadata": {"name": "h"}, "spec": {"template": {"spec": {"containers": [{"name": "controlplane"}]}}}}
report = cluster.Report()
with contextlib.redirect_stdout(out):
    cluster.check_upgrade(report, a, [], {"status": "deployed"}, {}, [], lambda text, name: ([hub], []))
print("hub-removed", report.blocked == 1)

# The copy named with --copy, against the .sha256 beside it: good passes, altered and missing are each a STOP.
with tempfile.TemporaryDirectory() as tmp:
    a.copy = os.path.join(tmp, "copy")
    def copy_case(name, data, checksum, mark):
        with open(a.copy, "wb") as f:
            f.write(data)
        if checksum is None:
            os.remove(a.copy + ".sha256")
        else:
            with open(a.copy + ".sha256", "w") as f:
                f.write(checksum)
        report, said = cluster.Report(), io.StringIO()
        with contextlib.redirect_stdout(said):
            cluster.check_upgrade(report, a, [], {"status": "deployed"}, {}, [], lambda text, name: ([], []))
        print(name, report.blocked == (0 if mark.startswith("OK") else 1) and mark in said.getvalue())
    good = hashlib.sha256(b"store").hexdigest()
    copy_case("copy-good", b"store", good, "OK          copy")
    copy_case("copy-altered", b"store, changed", good, "does not match")
    copy_case("copy-unsummed", b"store", None, "cannot be read")
PY
)"
[ "$r" = $'refused-read True\nhub-removed True\ncopy-good True\ncopy-altered True\ncopy-unsummed True' ] && ok "cluster check: a refused namespace read still tries the objects, removing a Hub whose record is in its pod is a STOP, and a --copy that is altered or has no .sha256 is a STOP" || bad "cluster check: $r"

# cluster.py check on the cluster's DNS: the policies are the chart's shape, the cluster is answered in process.
# Plants: cluster.py reaches() returns True; dns_places() drops the node-local-dns or the node configz read; a refused read counted as reached.
r="$(python3 - "$ROOT/deploy/helm" 2>&1 <<'PY'
import contextlib, io, json, subprocess, sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster

def rule(to, port=53):
    return {"to": to, "ports": [{"port": port, "protocol": p} for p in ("UDP", "TCP")]}
def peer(namespace, labels):
    return {"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": namespace}}, "podSelector": {"matchLabels": labels}}
KUBE = rule([peer("kube-system", {"k8s-app": "kube-dns"})])
OPENSHIFT = rule([peer("openshift-dns", {"dns.operator.openshift.io/daemonset-dns": "default"})], 5353)

def cluster_with(cache=False, openshift=False, refused=False, given="10.96.0.10", closed=False):
    where, name = ("openshift-dns", "dns-default") if openshift else ("kube-system", "kube-dns")
    label = {"dns.operator.openshift.io/daemonset-dns": "default"} if openshift else {"k8s-app": "kube-dns"}
    def answer(args, **kw):
        kind = args[args.index("get") + 1]
        def said(o):
            return subprocess.CompletedProcess(args, 0, json.dumps(o), "")
        if refused:
            return subprocess.CompletedProcess(args, 1, "", "Error from server (Forbidden)")
        if kind == "nodes":
            return said({"items": [{"metadata": {"name": "node-1"}}]})
        if kind == "--raw":
            return subprocess.CompletedProcess(args, 1, "", "Error from server (Forbidden)") if closed else said({"kubeletconfig": {"clusterDNS": [given]}})
        if kind == "service" and args[args.index("get") + 2] == name:
            return said({"spec": {"clusterIP": "10.96.0.10", "selector": label, "ports": [{"port": 53, "targetPort": "dns" if openshift else 53}]}})
        if kind == "pods":
            return said({"items": [{"metadata": {"name": "d", "labels": label}, "status": {"podIP": "10.244.0.2"},
                                    "spec": {"containers": [{"ports": [{"name": "dns", "containerPort": 5353}]}]}}]})
        if kind == "namespace":
            return said({"metadata": {}})
        if kind == "daemonset" and cache:
            return said({"spec": {"template": {"spec": {"containers": [{"args": ["-localip", "169.254.20.10,10.96.0.10", "-conf", "x"]}]}}}})
        return subprocess.CompletedProcess(args, 1, "", "Error from server (NotFound)")
    return answer

def case(label, rules, want, values=None, **kind):
    cluster.run = cluster_with(**kind)
    report, out = cluster.Report(), io.StringIO()
    policy = {"kind": "NetworkPolicy", "metadata": {"name": "rel-worker"}, "spec": {"egress": rules}}
    with contextlib.redirect_stdout(out):
        cluster.check_dns(report, types.SimpleNamespace(namespace="n"), [], [policy], values or {})
    said = out.getvalue()
    print(label, said.startswith(want) and bool(report.blocked) == (want == "STOP") and (want != "STOP" or "security.networkPolicy.dns" in said) and (want != "NOT CHECKED" or "\nOK" not in said))

case("kube-dns", [KUBE], "OK")
case("openshift-default", [KUBE], "STOP", openshift=True)
case("openshift-port-left", [dict(OPENSHIFT, ports=KUBE["ports"])], "STOP", openshift=True)
case("openshift-named", [OPENSHIFT], "OK", {"security": {"networkPolicy": {"dns": {"port": 5353}}}}, openshift=True)
case("cache-missed", [KUBE], "STOP", cache=True)
CACHE = [{"ipBlock": {"cidr": "169.254.20.10/32"}}, {"ipBlock": {"cidr": "10.96.0.10/32"}}]
case("cache-half-named", [rule(KUBE["to"] + CACHE[:1])], "STOP", cache=True)
case("cache-named", [rule(KUBE["to"] + CACHE)], "OK", cache=True)
case("node-address", [KUBE], "STOP", given="169.254.169.254")
case("node-address-named", [rule(KUBE["to"] + [{"ipBlock": {"cidr": "169.254.169.254/32"}}])], "OK", given="169.254.169.254")
case("nodes-unread", [KUBE], "NOT CHECKED", closed=True)
case("any-destination", [{"ports": KUBE["ports"]}], "OK")
case("refused", [KUBE], "NOT CHECKED", refused=True)
PY
)"
[ "$r" = "$(printf '%s True\n' kube-dns openshift-default openshift-port-left openshift-named cache-missed cache-half-named cache-named node-address node-address-named nodes-unread any-destination refused)" ] &&
    ok "cluster check: STOP names security.networkPolicy.dns when the cluster's DNS is where no rule reaches, and a refused read is NOT CHECKED" || bad "cluster check on the cluster's DNS: $r"

# cluster.py bundle and load, with docker and helm answered in process: what is refused, and what load writes.
# Plants: compare the platform by prefix again; drop the empty-folder, checksum or --values-out check; write digest for the Hub chart.
mkdir -p "$T/mirror"
r="$(python3 -I - "$ROOT/deploy/helm" "$T/mirror" 2>&1 <<'PY'
import contextlib, io, os, shutil, subprocess, sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster
helm_dir, out_dir = sys.argv[1], sys.argv[2]
A, B = "a" * 64, "b" * 64
calls, st = [], {"chart": "loki-control-plane", "arch": "linux/amd64", "gone": False}

def answer(args, **kw):
    calls.append(args)
    out = ""
    if args[1] == "show":
        out = "name: " + st["chart"]
    elif args[1] == "template":
        probe = next((s.split("=", 1)[1] for s in args if s.startswith("tests.image=")), "curlimages/curl:8.11.1")
        out = f"        image: asklokesh/loki@sha256:{A}\n"
        if st["chart"] == "autonomi":
            out += f'      image: "{probe}"\n'
    elif args[1] == "package":
        open(os.path.join(args[-1], "c-1.tgz"), "w").close()
    elif args[1] == "save":
        with open(args[3], "w") as f:
            f.write("images")
    elif args[1] == "pull" and st["gone"]:
        return subprocess.CompletedProcess(args, 1, "", "no such image")
    elif args[1:3] == ["image", "inspect"]:
        if st["gone"]:
            return subprocess.CompletedProcess(args, 1, "", "no such image")
        out = args[-1].rsplit(":", 1)[0] + "@sha256:" + B if "RepoDigests" in args[4] else st["arch"]
    return subprocess.CompletedProcess(args, 0, out, "")

cluster.run = answer

def bundle(folder, platform="linux/amd64", chart=os.path.join(helm_dir, "control-plane")):
    a = types.SimpleNamespace(dir=folder, platform=platform, chart=chart, values=[], set=[])
    try:
        return cluster.cmd_bundle(a)
    except cluster.Stop as why:
        return str(why)

def load(folder, values_out):
    a = types.SimpleNamespace(dir=folder, registry="reg.test/loki", values_out=values_out)
    del calls[:]
    try:
        return cluster.cmd_load(a)
    except cluster.Stop as why:
        return str(why)

def docker_loaded():
    return any(c[1] == "load" for c in calls)

with contextlib.redirect_stdout(io.StringIO()):
    full = os.path.join(out_dir, "full")
    os.mkdir(full)
    open(os.path.join(full, "keep"), "w").close()
    nonempty = "not an empty folder" in str(bundle(full)) and os.listdir(full) == ["keep"]
    none = os.path.join(out_dir, "none")
    st["gone"] = True
    missing = bundle(none) == 1 and not os.path.exists(none)
    st["gone"] = False
    st["arch"] = "linux/arm"
    wrong = bundle(none, "linux/arm64") == 1 and not os.path.exists(none)
    st["arch"] = "linux/amd64"
    hub = os.path.join(out_dir, "hub")
    del calls[:]
    pinned = bundle(hub) == 0 and ["docker", "tag", f"asklokesh/loki@sha256:{A}", "asklokesh/loki:bundle-" + A[:12]] in calls
    values = os.path.join(out_dir, "hub-values.yaml")
    loaded = load(hub, values) == 0 and docker_loaded()
    with open(values) as f:
        lines = [l for l in f.read().splitlines() if not l.startswith("#")]
    hub_only = lines == ["image:", "  repository: reg.test/loki/loki", '  tag: "bundle-' + A[:12] + '"']
    with open(values, "w") as f:
        f.write("mine\n")
    kept = "--values-out" in str(load(hub, values)) and not docker_loaded() and open(values).read() == "mine\n"
    bad = os.path.join(out_dir, "bad")
    shutil.copytree(hub, bad)
    with open(os.path.join(bad, "images.tar"), "a") as f:
        f.write("x")
    altered = "does not match" in str(load(bad, values + ".2")) and not docker_loaded()
    os.remove(os.path.join(bad, "images.tar"))
    gone = "is not there" in str(load(bad, values + ".2")) and not docker_loaded()
    st["chart"] = "autonomi"
    main = os.path.join(out_dir, "main")
    wrote = bundle(main, chart=os.path.join(helm_dir, "autonomi")) == 0 and load(main, os.path.join(out_dir, "mirror-values.yaml")) == 0
for name, good in (("nonempty", nonempty), ("missing", missing), ("platform", wrong), ("pinned", pinned), ("loaded", loaded),
                   ("hub-only", hub_only), ("kept", kept), ("altered", altered), ("gone", gone), ("wrote", wrote)):
    if not good:
        print(name, end=" ")
print("done")
PY
)"
[ "$r" = done ] && ok "cluster bundle and load: refusals come before any change, a pinned image gets a bundle- tag, and a Hub chart bundle writes repository and tag only" || bad "cluster bundle and load: $r"
# The chart itself, when helm is installed: the images each profile lists, and the file load wrote above layered on the air-gapped profile. Without helm, the
# helm-install-profiles SKIP above already says the chart legs did not run.
if command -v helm >/dev/null 2>&1; then
    V="$(sed -n 's/^appVersion: *"\{0,1\}\([^" ]*\)"\{0,1\} *$/\1/p' "$H/Chart.yaml")"
    HUBV="$(sed -n 's/^appVersion: *"\{0,1\}\([^" ]*\)"\{0,1\} *$/\1/p' "$ROOT/deploy/helm/control-plane/Chart.yaml")"
    main="asklokesh/loki-mode:$V" probe="curlimages/curl:8.11.1"
    lists() { # label, wanted lines, cluster.py images arguments
        local label="$1" want="$2" got; shift 2
        got="$(python3 -I "$ROOT/deploy/helm/cluster.py" images "$@" 2>&1 | sort)"
        [ "$got" = "$(sort <<< "$want")" ] && ok "cluster images: $label" || bad "cluster images: $label: $got"
    }
    lists "default values list the Hub and the helm test image" "$main"$'\n'"$probe" --chart "$H"
    lists "the enterprise profile lists the Hub and the helm test image" "$main"$'\n'"$probe" --chart "$H" -f "$H/values-enterprise.yaml" --set secrets.existingSecret=loki-control
    lists "the init clone adds its image" "$main"$'\n'"$probe"$'\n'"alpine/git:latest" --chart "$H" --set worker.mode=job \
        --set workspace.initClone.enabled=true --set workspace.initClone.repo=https://github.example.com/o/r.git
    printf 'security:\n  networkPolicy:\n    workerEgress:\n      - to: [{ipBlock: {cidr: 192.0.2.1/32}}]\n        ports: [{port: 443}]\n' > "$T/mirror/egress.yaml"
    lists "a worker-only pool lists its one image" "$main" --chart "$H" -f "$H/values-worker-only.yaml" -f "$T/mirror/egress.yaml" \
        --set worker.hubQueue.externalUrl=https://hub.example.internal --set worker.hubQueue.tokenSecret.name=worker-auth,worker.hubQueue.tokenSecret.key=WORKER \
        --set worker.hubQueue.statsTokenSecret.name=scale-auth,worker.hubQueue.statsTokenSecret.key=STATS
    lists "the Hub chart lists its image" "asklokesh/loki-control-plane:$HUBV" --chart "$ROOT/deploy/helm/control-plane" --set controlToken.existingSecret=loki-control
    check "cluster load: mirror-values.yaml layered on the enterprise and air-gapped profiles renders" \
        helm template rel "$H" -f "$H/values-enterprise.yaml" -f "$H/values-airgap.yaml" -f "$T/mirror/mirror-values.yaml" --set secrets.existingSecret=loki-control
fi

# cluster.py check end to end against a stand-in cluster: one line per thing it must say, and every call it makes is read-only or a dry run.
r="$(python3 - "$ROOT/deploy/helm" 2>&1 <<'PY'
import base64, contextlib, io, json, subprocess, sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster

calls = []

def obj(kind, name, api="v1", ns=None, keep=False, **rest):
    meta = {"name": name}
    if ns: meta["namespace"] = ns
    if keep: meta["annotations"] = {"helm.sh/resource-policy": "keep"}
    return dict(apiVersion=api, kind=kind, metadata=meta, **rest)

def text_of(objects):
    return "".join("---\nkind: %s\nmetadata:\n  name: %s\n%s" % (o["kind"], o["metadata"]["name"],
                   "  namespace: %s\n" % o["metadata"]["namespace"] if "namespace" in o["metadata"] else "") for o in objects)

def hub(store):
    c, volumes = {"name": "controlplane", "env": []}, []
    if store == "database":
        c["env"] = [{"name": "LOKI_CONTROL_DB", "valueFrom": {"secretKeyRef": {"name": "db", "key": "url"}}}]
    else:
        c["env"] = [{"name": "LOKI_CONTROL_DB", "value": "/data/control.db"}]
        if store == "claim":
            c["volumeMounts"] = [{"name": "d", "mountPath": "/data"}]
            volumes = [{"name": "d", "persistentVolumeClaim": {"claimName": "record"}}]
    return obj("Deployment", "hub", "apps/v1", spec={"template": {"spec": {"containers": [c], "volumes": volumes}}})

def check(new, old=None, version="v1.31.0", own="n", ns="", denied="", secrets={}, unknown="", tried="", values={}, config={}, apps=("1.0.0", "1.0.0"), sets=()):
    made = list(new)
    def answer(args, **kw):
        calls.append(args)
        rc, out, err = 0, "", ""
        if "version" in args: out = json.dumps({"serverVersion": {"gitVersion": version}})
        elif "namespace" in args and "get" in args:
            if ns: rc, err = 1, ns
        elif "list" in args: out = json.dumps([] if old is None else [{"status": "deployed", "app_version": apps[0], "chart": "autonomi-0"}])
        elif "install" in args or "upgrade" in args:
            # A lookup answers only under a server dry run; any other render makes a new token.
            made[:] = new if "--dry-run=server" in args else [dict(o, data={"LOKI_CONTROL_TOKEN": "bmV3"}) if o["kind"] == "Secret" else o for o in new]
            # The manifest carries the objects' data as a chart's would, so a printed value would show.
            out = json.dumps({"manifest": text_of(made) + "".join("# %s\n" % json.dumps(o.get("data")) for o in made), "chart": {"metadata": {"appVersion": apps[1]}}, "config": config})
        elif "manifest" in args: out = text_of(old)
        elif "values" in args: out = json.dumps(values)
        elif "config" in args: out = own
        elif "--dry-run=client" in args:
            path = args[args.index("-f") + 1]
            items = json.loads(json.dumps(old if "current-manifest" in path else made))
            for o in items: o["metadata"].setdefault("namespace", own)
            out = json.dumps({"kind": "List", "items": items})
            if unknown and "new-manifest" in path: rc, err = 1, unknown
        elif "can-i" in args: out = "no" if args[args.index("can-i") + 2] == denied else "yes"
        elif "secret" in args and "get" in args:
            got = secrets.get(args[args.index("secret") + 1])
            if got is None: rc, err = 1, "Error from server (NotFound): secrets not found"
            elif got == "forbidden": rc, err = 1, "Error from server (Forbidden): secrets is forbidden"
            else: out = got
        elif "pvc" in args: rc, err = 1, "Error from server (NotFound)"
        elif "storageclass" in args: out = '{"items": []}'
        elif "patch" in args or "--dry-run=server" in args:
            if tried: rc, err = 1, tried
        return subprocess.CompletedProcess(args, rc, out, err)
    cluster.run = answer
    a = types.SimpleNamespace(context="c", namespace="n", release="r", chart="x", values=[], set=list(sets), copy=None)
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        rc = cluster.cmd_check(a)
    return rc, said.getvalue()

def said(name, got, rc, *want, never=()):
    wrong = [w for w in want if w not in got[1]] + ["said " + w for w in never if w in got[1]]
    print(name, "ok" if got[0] == rc and not wrong else "rc=%s %s" % (got[0], wrong))

env = [{"name": k, "valueFrom": {"secretKeyRef": {"name": s, "key": k}}} for s, k in (("gone", "a"), ("short", "b"), ("locked", "c"))]
pod = obj("Deployment", "w", "apps/v1", spec={"template": {"spec": {"containers": [{"name": "w", "env": env}]}}})
claim = obj("PersistentVolumeClaim", "data", spec={"accessModes": ["ReadWriteOncePod"], "storageClassName": "fast"})
said("install", check([pod, claim], version="v1.28.0", ns='Error from server (NotFound): namespaces "n" not found', denied="persistentvolumeclaim",
     secrets={"short": "other\n", "locked": "forbidden"}, unknown='error: no matches for kind "ScaledJob" in version "keda.sh/v1alpha1"'), 1,
     "STOP        Secret gone is not in namespace n (needs keys: a)", "STOP        Secret short has no key b", "NOT CHECKED Secret locked:",
     "STOP        storage class fast for claim data does not exist", "STOP        claim data asks for ReadWriteOncePod",
     "STOP        the cluster does not know ScaledJob (keda.sh/v1alpha1)", "STOP        your account may not create persistentvolumeclaim in n",
     "WARN        namespace n does not exist")
said("boxes", check([obj("Namespace", "loki-boxes"), obj("ConfigMap", "c", ns="loki-boxes")],
     tried='Error from server (NotFound): error when creating "f": namespaces "loki-boxes" not found'), 0,
     "NOT CHECKED an object of a namespace the chart makes", never=("STOP",))

before = len(calls)
check([obj("ConfigMap", "c"), obj("Role", "r", "rbac.authorization.k8s.io/v1", ns="loki-boxes")], own="loki-boxes")
asked = sorted((x[x.index("can-i") + 2], x[-1]) for x in calls[before:] if "can-i" in x)
print("context", "ok" if asked == [("configmap", "n"), ("role.rbac.authorization.k8s.io", "loki-boxes")] else asked)

lost = [obj("Secret", "s"), obj("PersistentVolumeClaim", "lost"), obj("PersistentVolumeClaim", "kept", keep=True)]
said("upgrade", check([hub("database")], old=[hub("claim")] + lost, apps=("2.0.0", "1.0.0"), secrets={"db": "url\n"}), 1,
     "STOP        1.0.0 is older than 2.0.0", "STOP        the upgrade deletes Secret s", "STOP        the upgrade deletes PersistentVolumeClaim lost",
     "OK          PersistentVolumeClaim kept is no longer in the chart and is kept", "WARN        the database starts empty",
     never=("deletes PersistentVolumeClaim kept",))
said("database-to-file", check([hub("claim")], old=[hub("database")]), 1, "STOP        the running Hub keeps its record in a database")
said("pod-record", check([hub("claim")], old=[hub("pod")]), 1, "STOP        the Hub's record is inside the running pod")

job = obj("Job", "j", "batch/v1", spec={"template": {"spec": {"containers": [{"name": "w"}]}}})
said("immutable", check([job], old=[job], tried='The Job "j" is invalid: spec.template: Invalid value: "w": field is immutable'), 1,
     'STOP        the cluster would refuse: The Job "j" is invalid')
said("leftover", check([obj("ConfigMap", "c")], tried='Error from server (AlreadyExists): error when creating "f": configmaps "c" already exists'), 0,
     "WARN        already in the cluster", "Nothing seen in the way", never=("STOP",))

token = obj("Secret", "t", data={"LOKI_CONTROL_TOKEN": base64.b64encode(b"old-token-value").decode()})
old_values = {"a": 1, "b": {"c": "old-release-value"}}
said("reuse", check([token], old=[token], values=old_values, config=old_values), 0, never=("go back to the chart's own", "token changes"))
said("partial", check([token], old=[token], values=old_values, config={"a": 1}), 0,
     "go back to the chart's own: b.c\n", never=("old-release-value", "token changes"))
other = obj("Secret", "t", data={"LOKI_CONTROL_TOKEN": base64.b64encode(b"new-token-value").decode()})
said("quiet", check([other], old=[token], sets=("secrets.apiKey=set-value-typed",)), 0, "the Hub's token changes", "No command is printed",
     never=("set-value-typed", "old-token-value", "new-token-value", token["data"]["LOKI_CONTROL_TOKEN"], other["data"]["LOKI_CONTROL_TOKEN"]))

def reads(x):
    if x[0] == "helm":
        return "list" in x or "get" in x or (("install" in x or "upgrade" in x) and "--dry-run=server" in x)
    return x[3] in ("version", "get", "config", "auth") or (x[3] in ("create", "patch") and any(v.startswith("--dry-run=") for v in x))
wrote = [x for x in calls if not reads(x)]
print("reads", "ok" if calls and not wrote else wrote)
PY
)"
for leg in "install:a missing Secret, key, storage class, ReadWriteOncePod, KEDA, permission and namespace are each said" \
    "boxes:objects of a namespace the chart makes are not checked, not refused" "context:an object that writes its namespace is not moved, whatever the context's own is" \
    "upgrade:an older version and a deleted claim or Secret stop, kept ones pass, file to database warns" "database-to-file:database to file stops" \
    "pod-record:a record inside the pod stops" "immutable:an immutable field is a STOP from the server dry run" "leftover:a kept leftover already in the cluster is a warning" \
    "reuse:an upgrade with no -f changes no value and keeps the token" "partial:a partial -f lists the value paths that go back" \
    "quiet:no --set or token value is printed" "reads:every call reads or is a dry run"; do
    grep -qx "${leg%%:*} ok" <<<"$r" && ok "cluster check: ${leg#*:}" || bad "cluster check ${leg%%:*}: $(grep "^${leg%%:*} " <<<"$r" || tail -3 <<<"$r")"
done

# cluster.py check over whole installs and upgrades: the real cmd_check and try_objects, each kubectl and helm call answered in process.
r="$(python3 - "$ROOT/deploy/helm" 2>&1 <<'PY'
import contextlib, io, json, subprocess, sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster

def check(new, old=None, sets=(), values=(), chart="x"):
    calls = []
    def answer(args, **kw):
        calls.append(args)
        out = ""
        if args[0] == "helm":
            verb = args[5:7]
            if verb[0] == "list":
                out = json.dumps([] if old is None else [{"status": "deployed", "app_version": "9.0.0", "chart": "autonomi-9.0.0"}])
            elif verb == ["get", "manifest"]:
                out = json.dumps({"kind": "List", "items": old})
            elif verb == ["get", "values"]:
                out = "null"
            else:
                out = json.dumps({"manifest": json.dumps({"kind": "List", "items": new}), "chart": {"metadata": {"appVersion": "9.1.0"}}, "config": {}})
        elif args[3] == "version":
            out = json.dumps({"serverVersion": {"gitVersion": "v1.31.0"}})
        elif args[3] == "auth":
            out = "yes"
        elif args[3] == "create" and "--dry-run=client" in args:
            with open(args[args.index("-f") + 1]) as f:
                out = f.read()
        elif "storageclass" in args:
            out = json.dumps({"items": []})
        elif "secret" in args:
            out = "k\nk2\n"
        return subprocess.CompletedProcess(args, 0, out, "")
    cluster.run = answer
    a = types.SimpleNamespace(context="c", namespace="n", release="r", chart=chart, values=list(values), set=list(sets), copy=None)
    text = io.StringIO()
    with contextlib.redirect_stdout(text):
        rc = cluster.cmd_check(a)
    return rc, text.getvalue(), calls

def obj(kind, name, **more):
    return dict({"apiVersion": "apps/v1" if kind == "Deployment" else "batch/v1" if kind == "Job" else "v1", "kind": kind, "metadata": {"name": name}}, **more)

def hub(image="hub:9.0.0", env=None, mount="/d", volume=True):
    env = env or {"value": mount + "/control.db"}
    spec = {"containers": [{"name": "controlplane", "image": image, "env": [dict({"name": "LOKI_CONTROL_DB"}, **env)],
                            "volumeMounts": [{"name": "db", "mountPath": mount}] if volume else None}],
            "volumes": [{"name": "db", "persistentVolumeClaim": {"claimName": "db"}}] if volume else None}
    return obj("Deployment", "h", spec={"template": {"spec": spec}})

def lines(out, start):
    return [line for line in out.splitlines() if line.startswith(start)]

rc, out, calls = check([hub()], sets=["a=1,b=2", "secrets.anthropicApiKey=sk-made-up-value"], values=["my values.yaml"])
passed = any(c[0] == "helm" and "a=1,b=2" in c and "secrets.anthropicApiKey=sk-made-up-value" in c for c in calls)
print("set-hidden", rc == 0 and passed and not lines(out, "  helm ") and "a=1" not in out and "made-up" not in out)
rc, out, _ = check([hub()], values=["my values.yaml"], chart="my chart")
print("quoted", rc == 0 and out.splitlines()[-1] == "  helm install r 'my chart' --kube-context c -n n -f 'my values.yaml'")

plain = [obj("Secret", "r-autonomi", data=None), hub()]
rc, out, _ = check(plain, old=plain)
print("data-null", rc == 0 and "the Hub keeps its record where it is" in out)

job = obj("Job", "w", spec={"template": {"spec": {"containers": [{"name": "worker", "volumeMounts": None}], "volumes": None}}})
bare = [hub(mount="/home/loki/.loki/control", volume=False), job]
rc, out, _ = check(bare)
again, after, _ = check(bare, old=bare)
print("empty-volumes", rc == 0 and again == 1 and len(lines(after, "STOP")) == 1 and "inside the running pod" in lines(after, "STOP")[0])

rc, out, _ = check([hub("hub:8.0.0")], old=[hub()])
print("older-tag", rc == 1 and any("is older than the running hub:9.0.0" in line for line in lines(out, "STOP")))
rc, out, _ = check([hub("mirror/hub@sha256:" + "a" * 64)], old=[hub()])
print("older-digest", rc == 0 and any("whether the Hub image gets older" in line for line in lines(out, "NOT CHECKED")))
rc, out, _ = check([hub()], old=[hub()])
print("same-image", rc == 0 and "Hub image" not in out)

def database(name, key):
    return hub(env={"valueFrom": {"secretKeyRef": {"name": name, "key": key}}})

for label, to in (("secret-name", ("s2", "k")), ("secret-key", ("s", "k2"))):
    rc, out, _ = check([database(*to)], old=[database("s", "k")])
    print(label, rc == 0 and any("the database address is read from Secret s key k now" in line for line in lines(out, "WARN")))
rc, out, _ = check([hub(env={"value": "/d/hub.db"})], old=[hub()])
print("renamed-file", rc == 1 and any("is the file control.db on claim db" in line and "opens hub.db there" in line for line in lines(out, "STOP")))
rc, out, _ = check([hub(mount="/moved")], old=[hub()])
print("moved-mount", rc == 0 and "the Hub keeps its record where it is" in out)
PY
)"
[ "$r" = "$(printf '%s True\n' set-hidden quoted data-null empty-volumes older-tag older-digest same-image secret-name secret-key renamed-file moved-mount)" ] \
    && ok "cluster check: no command or value after --set and a quoted command without it, empty Secret data and volumes read, an older Hub image and a renamed database file stop, another database Secret or key warns" || bad "cluster check installs and upgrades: $r"

# The upgrade trial (cluster.try_objects) against a stand-in API server that holds the live objects and applies the patch file it is handed.
r="$(python3 - "$ROOT/deploy/helm" 2>&1 <<'PY'
import contextlib, copy, io, json, subprocess, sys, tempfile, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import cluster

def merged(live, patch, by_name):
    if not isinstance(patch, dict):
        if by_name and isinstance(patch, list) and isinstance(live, list):  # a strategic patch keeps the fields of a same-named entry
            old = {e.get("name"): e for e in live if isinstance(e, dict)}
            return [merged(old.get(e.get("name"), {}), e, by_name) for e in patch]
        return patch
    out = dict(live) if isinstance(live, dict) else {}
    for k, v in patch.items():
        if v is None:
            out.pop(k, None)
        else:
            out[k] = merged(out.get(k), v, by_name)
    return out

def trial(new, old, live, refuse=lambda was, now: "", method=None, helm_version="v4.0.0"):
    sent, created = [], []
    def server(args, **kw):
        if args[0] == "helm":
            said = json.dumps({"applyMethod": method} if method else {}) if "metadata" in args else helm_version
            return subprocess.CompletedProcess(args, 0, said, "")
        if "patch" in args:
            name = args[args.index("patch") + 2]
            if name not in live:
                return subprocess.CompletedProcess(args, 1, "", f'Error from server (NotFound): jobs.batch "{name}" not found')
            with open(args[args.index("--patch-file") + 1]) as f:
                patch = json.load(f)
            sent.append((args, patch))
            why = refuse(live[name], merged(copy.deepcopy(live[name]), patch, "--type=merge" not in args))
            return subprocess.CompletedProcess(args, 1 if why else 0, "", why)
        with open(args[args.index("-f") + 1]) as f:
            created.extend(o["metadata"]["name"] for o in json.load(f)["items"])
        return subprocess.CompletedProcess(args, 0, "", "")
    cluster.run, report, out = server, cluster.Report(), io.StringIO()
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(out):
        cluster.try_objects(report, types.SimpleNamespace(namespace="n", release="r"), ["kubectl"], new, old, tmp, ["helm"])
    return report.blocked, out.getvalue(), sent, created

def obj(kind, name, api, **more):
    return dict(apiVersion=api, kind=kind, metadata={"name": name}, **more)

def hub(name, env, **spec):
    return obj("Deployment", name, "apps/v1", spec=dict(spec, template={"spec": {"containers": [{"name": "controlplane", "env": env}]}}))

def env_of(d):
    return d["spec"]["template"]["spec"]["containers"][0]["env"]

file_env = [{"name": "LOKI_CONTROL_DB", "value": "/data/control.db"}]
db_env = [{"name": "LOKI_CONTROL_DB", "valueFrom": {"secretKeyRef": {"name": "db", "key": "LOKI_CONTROL_DB"}}}]
both = lambda was, now: "env: may not be specified when `value` is not empty" if any("value" in e and "valueFrom" in e for e in env_of(now)) else ""
blocked, out, sent, _ = trial([hub("h", db_env)], [hub("h", file_env)], {"h": hub("h", file_env)}, both)
print("file-to-database", blocked == 0 and len(sent) == 1)

rolling = {"type": "RollingUpdate", "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1}}
old = [hub("unset", []), hub("set", [], strategy=rolling)]  # the first chart render named no strategy: the server filled it in
live = {"unset": hub("unset", [], strategy={"type": "RollingUpdate", "rollingUpdate": {"maxUnavailable": "25%", "maxSurge": "25%"}}), "set": old[1]}
new = [hub(n, [], strategy={"type": "Recreate"}) for n in ("unset", "set")]
left = lambda was, now: "spec.strategy.rollingUpdate: Forbidden" if "rollingUpdate" in now["spec"]["strategy"] else ""
blocked, out, sent, _ = trial(new, old, live, left)
print("to-recreate", blocked == 0 and len(sent) == 2 and "unset moves to Recreate" in out and "Deployment set moves" not in out)
blocked, out, _, _ = trial(new, old, live, left, method="ssa")
print("to-recreate-server-side", blocked == 1 and "STOP        Deployment unset moves to Recreate, which helm refuses" in out and "Deployment set moves" not in out)
print("to-recreate-helm3", trial(new, old, live, left, method="ssa", helm_version="v3.16.4+gabc")[0] == 0)

pvc = lambda size: obj("PersistentVolumeClaim", "db", "v1", spec={"resources": {"requests": {"storage": size}}})
size = lambda o: int(o["spec"]["resources"]["requests"]["storage"][:-2])
shrink = lambda was, now: "spec.resources.requests.storage: Forbidden: field can not be less than previous value" if size(now) < size(was) else ""
blocked, out, _, _ = trial([pvc("10Gi")], [pvc("10Gi")], {"db": pvc("20Gi")}, shrink)
print("claim-grown-by-hand", blocked == 1 and "less than previous value" in out)

job = lambda name, image: obj("Job", name, "batch/v1", spec={"template": {"spec": {"containers": [{"name": "w", "image": image}]}}})
dep = lambda app: obj("Deployment", "d", "apps/v1", spec={"selector": {"matchLabels": {app: "x"}}})
fixed = lambda key: lambda was, now: f"spec.{key}: Invalid value: field is immutable" if was["spec"].get(key) != now["spec"].get(key) else ""
refuse = lambda was, now: fixed("template" if was["kind"] == "Job" else "selector")(was, now)
blocked, out, _, created = trial([job("j", "b:2"), dep("new"), job("gone", "b:2")], [job("j", "b:1"), dep("old"), job("gone", "b:1")],
                                 {"j": job("j", "b:1"), "d": dep("old")}, refuse)
print("immutable-and-deleted", blocked == 2 and out.count("field is immutable") == 2 and created == ["gone"])

secret = lambda data: obj("Secret", "s", "v1", data=data)
blocked, out, sent, _ = trial([secret(None)], [secret({"ANTHROPIC_API_KEY": "eA=="})], {"s": secret({"ANTHROPIC_API_KEY": "eA=="})})
print("data-to-null", blocked == 0 and sent[0][1].get("data", "absent") is None)

scaled = lambda n: dict(obj("ScaledJob", "w", "keda.sh/v1alpha1", spec={"maxReplicaCount": n}), metadata={"name": "w", "namespace": "other"})
blocked, out, sent, _ = trial([scaled(2)], [scaled(1)], {"w": scaled(1)}, lambda was, now: "denied by the webhook")
args = sent[0][0]
print("custom-resource", args[args.index("patch") + 1:args.index("patch") + 5] == ["scaledjob.v1alpha1.keda.sh", "w", "-n", "other"]
      and "--type=merge" in args and "--dry-run=server" in args and blocked == 1 and "STOP        the cluster would refuse: denied by the webhook" in out)
PY
)"
[ "$r" = $'file-to-database True\nto-recreate True\nto-recreate-server-side True\nto-recreate-helm3 True\nclaim-grown-by-hand True\nimmutable-and-deleted True\ndata-to-null True\ncustom-resource True' ] && ok "cluster check: the upgrade trial covers a move to a database, Recreate, a claim grown by hand, immutable and deleted objects, an emptied Secret and a ScaledJob" || bad "cluster check trial: $r"

# A helm that applies on the server side can later drop only the fields it set, so a rolling Deployment states them at one replica too.
if command -v helm >/dev/null 2>&1; then
    r="$(for set in "control-plane --set controlToken.existingSecret=t --set database.existingSecret=d --set persistence.enabled=false" \
        "autonomi --set controlplane.database.existingSecret=d --set worker.enabled=false --set persistence.hubFiles.existingClaim=h --set persistence.controlDb.enabled=false --set persistence.auditLogs.enabled=false"; do
        read -r chart args <<<"$set"
        # shellcheck disable=SC2086
        helm template r "$ROOT/deploy/helm/$chart" $args 2>&1 | grep -A4 '^  strategy:' | tr -d ' ' | tr '\n' ' '; echo
    done)"
    want='strategy: type:RollingUpdate rollingUpdate: maxUnavailable:25% maxSurge:25% '
    [ "$r" = "$want"$'\n'"$want" ] && ok "charts: a rolling control plane states its rolling settings at one replica" || bad "charts rolling settings: $r"
    # kubectl checks a List against its own schema, where a condition's status is required: without it `check` stops a Job the cluster takes.
    n="$(for m in job serverless; do helm template r "$ROOT/deploy/helm/autonomi" --set worker.mode="$m" --set worker.spec= --set keda.redis.address=r:6379 --set controlplane.queue.redisUrl=redis://r:6379 2>&1 \
        | grep -A1 -- '- type: DisruptionTarget' | grep -c 'status: "True"'; done | tr '\n' ' ')"
    [ "$n" = "1 1 " ] && ok "charts: the Job's disruption rule states its status" || bad "charts disruption rule status: $n"
else
    echo "  SKIP: helm-rolling-settings: helm is not installed"
fi

# The throwaway HOME hides a plugin installed under ~/.docker/cli-plugins; a standalone docker-compose still works.
DC=()
if docker compose version >/dev/null 2>&1; then DC=(docker compose); elif docker-compose version >/dev/null 2>&1; then DC=(docker-compose); fi
if [ "${#DC[@]}" -gt 0 ]; then
    C="$ROOT/deploy/docker-compose"
    if t="$(LOKI_CONTROL_TOKEN=e3-not-a-secret "${DC[@]}" -f "$C/docker-compose.yml" -f "$C/docker-compose.enterprise.yml" config 2>&1)"; then
        case "$t" in
            *"read_only: true"*) case "$t" in *LOKI_TENANCY*) ok "compose: the enterprise override merges (read-only root, tenancy passthrough)" ;; *) bad "compose override lost LOKI_TENANCY" ;; esac ;;
            *) bad "compose override lost read_only" ;;
        esac
    else
        bad "compose: docker compose config failed with the override: ${t:0:200}"
    fi
    HUBC="$ROOT/deploy/hub/compose.yaml"
    if t="$(env -u LOKI_CONTROL_TOKEN -u LOKI_HUB_BIND "${DC[@]}" -f "$HUBC" config 2>&1)"; then
        bad "Hub compose: config rendered with LOKI_CONTROL_TOKEN unset"
    else
        has "Hub compose: refuses to render with LOKI_CONTROL_TOKEN unset" "$t" "LOKI_CONTROL_TOKEN"
    fi
    if t="$(env -u LOKI_HUB_BIND -u LOKI_TENANCY -u LOKI_QUEUE LOKI_CONTROL_TOKEN=hub-not-a-secret "${DC[@]}" -f "$HUBC" config --format json 2>&1)"; then
        printf '%s' "$t" > "$T/hub-compose.json"
        python3 -I - "$T/hub-compose.json" > "$T/hub-compose.res" 2>&1 <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
h = c["services"]["hub"]
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
ports = h.get("ports", [])
res("Hub compose: publishes 47821 on 127.0.0.1 only by default", [] if ports and all(p.get("host_ip") == "127.0.0.1" and str(p.get("target")) == "47821" for p in ports) else [json.dumps(ports)])
res("Hub compose: builds deploy/hub/Dockerfile and keeps /data on a named volume",
    [m for m, ok in (("dockerfile", h.get("build", {}).get("dockerfile") == "deploy/hub/Dockerfile"), ("volume", any(v.get("type") == "volume" and v.get("target") == "/data" for v in h.get("volumes", [])))) if not ok])
env = h.get("environment", {})
res("Hub compose: read-only root, no capabilities, non-root, no insecure bind, no model key, tenancy and queue off",
    [m for m, ok in (("read_only", h.get("read_only") is True), ("cap_drop", "ALL" in h.get("cap_drop", [])), ("user", str(h.get("user", "")).split(":")[0] not in ("", "0", "root")),
                     ("insecure", "LOKI_CONTROL_ALLOW_INSECURE_BIND" not in env), ("model key", not any(k.endswith("_API_KEY") or k in ("ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN") for k in env)),
                     ("tenancy off", not env.get("LOKI_TENANCY")), ("queue off", not env.get("LOKI_QUEUE"))) if not ok])
PY
        e3res < "$T/hub-compose.res"
    else
        bad "Hub compose: config failed with a token set: ${t:0:200}"
    fi
else
    echo "  SKIP: compose-override: docker compose is not installed"
fi

# loki doctor --airgap: the profile's checks are reported and change neither airgap_ready nor the exit code.
mkdir -p "$T/store"
dj() { (cd "$T" && env "$@" bash "$ROOT/autonomy/loki" doctor --airgap --json 2>/dev/null); }
dj HOME="$T/home" > "$T/dj-plain.json"; rc_plain=$?
dj HOME="$T/home" LOKI_AIRGAP=true LOKI_NO_UPDATE_CHECK=1 LOKI_TELEMETRY=off CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
    LOKI_CONTROL_HOST=0.0.0.0 LOKI_CONTROL_DB="$T/store/control.db" > "$T/dj-prof.json"; rc_prof=$?
python3 -I - "$T/dj-plain.json" "$T/dj-prof.json" > "$T/dj.res" 2>&1 <<'PY'
import json, sys
a, b = (json.load(open(f)) for f in sys.argv[1:3])
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
c = {x["name"]: x["ok"] for x in b["install_profile"]["checks"]}
res("doctor --airgap --json: install_profile checks the switches the profile sets",
    [k for k in ("LOKI_AIRGAP=true", "LOKI_NO_UPDATE_CHECK=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC set", "Claude Code auto-update off", "telemetry off") if not c.get(k)])
res("doctor --airgap --json: a non-loopback bind with no token is reported as not ok", [] if c.get("Control Plane token") is False else ["token check passed or missing"])
res("doctor --airgap --json: says what it could not check",
    [k for k in ("image_registry_and_digests", "network_policy_enforcement", "store_survives_pod_deletion", "model_gateway_location", "outbound_reachability") if k not in [n["name"] for n in b["not_audited"]]])
res("doctor --airgap --json: airgap_ready is unchanged by the profile checks", [] if a["airgap_ready"] == b["airgap_ready"] else ["changed"])
PY
e3res < "$T/dj.res"
if [ "$rc_plain" = "$rc_prof" ]; then ok "doctor --airgap: exit code unchanged by the profile checks ($rc_plain)"; else bad "doctor --airgap exit code changed: $rc_plain vs $rc_prof"; fi
tok="$(dj HOME="$T/home" LOKI_CONTROL_HOST=0.0.0.0 LOKI_CONTROL_TOKEN=E3PLANTEDTOKEN)"
case "$tok" in
    *E3PLANTEDTOKEN*) bad "doctor --airgap printed the token" ;;
    *'"name": "Control Plane token"'*) ok "doctor --airgap never prints the token" ;;
    *) bad "doctor --airgap token check missing" ;;
esac
# A store on tmpfs (an emptyDir with medium Memory, or the profile's /home/loki emptyDir on a tmpfs node) is not a
# volume. Linux only: it reads /proc/self/mountinfo and uses /dev/shm as the tmpfs.
if [ -r /proc/self/mountinfo ] && [ -d /dev/shm ] && [ -w /dev/shm ]; then
    shm="$(mktemp -d /dev/shm/loki-e3.XXXXXX)"
    tj="$(dj HOME="$T/home" LOKI_CONTROL_DB="$shm/control.db")"
    rm -rf -- "$shm"
    case "$tj" in
        *'is on tmpfs'*) ok "doctor --airgap reports a store on tmpfs as not a volume" ;;
        *) bad "doctor --airgap passed or missed a store on tmpfs" ;;
    esac
else
    echo "  SKIP: linux-tmpfs-store: needs Linux /proc/self/mountinfo and a writable /dev/shm"
fi

# Air-gap registry (FC-EGRESS-AUDIT-HAND-LISTED, #325): every LOKI_*_(URL|HOST|ENDPOINT|WEBHOOK|ISSUER) or DATABASE_URL name read
# under the shipped trees is in autonomy/loki's egress registry or its non-egress list, and `loki doctor --airgap` names the host
# of a registry variable that is set (host only, never the path) with its disable step.
LOKI_SH="$ROOT/autonomy/loki"
AIRGAP_TREES=(autonomy loki-ts/src providers dashboard packages/control-plane)
ag_registry="$(awk '/^_LOKI_AIRGAP_EGRESS_ENV=\(/{f=1;next} f&&/^\)/{f=0} f{gsub(/^ *"|\|.*$/,"");print}' "$LOKI_SH")"
ag_not="$(awk '/^_LOKI_AIRGAP_EGRESS_NOT=\(/{f=1;next} f&&/^\)/{f=0} f{gsub(/^ *"|\|.*$/,"");print}' "$LOKI_SH")"
ag_unlisted() {
    local n
    for n in $(cd "$1" && grep -rhoIE 'LOKI_[A-Z_]*(URL|HOST|ENDPOINT|WEBHOOK|ISSUER)[A-Z_]*|DATABASE_URL' --exclude='*.md' --exclude-dir=node_modules --exclude-dir=dist "${AIRGAP_TREES[@]}" 2>/dev/null | sort -u); do
        grep -qx "$n" <<<"$ag_registry"$'\n'"$ag_not" || printf '%s ' "$n" # here-string: no writer to kill under pipefail
    done
}
[ -n "$ag_registry" ] && [ -n "$ag_not" ] || bad "airgap registry: _LOKI_AIRGAP_EGRESS_ENV or _LOKI_AIRGAP_EGRESS_NOT is empty or unreadable"
ag_left="$(ag_unlisted "$ROOT")"
[ -z "$ag_left" ] && ok "airgap registry: every egress-looking env reader in ${AIRGAP_TREES[*]} is registered or marked non-egress" || bad "airgap registry: unlisted egress-looking names: $ag_left"
mkdir -p "$T/agfx/loki-ts/src" "$T/agfx/packages/control-plane/src"
printf 'const u = process.env.LOKI_FOO_URL;\n' > "$T/agfx/loki-ts/src/foo.ts"
printf 'const h = process.env.LOKI_BAR_HOST;\n' > "$T/agfx/packages/control-plane/src/bar.ts"
[ "$(ag_unlisted "$T/agfx")" = "LOKI_BAR_HOST LOKI_FOO_URL " ] && ok "airgap registry mutation: a new reader under loki-ts/src and under packages/control-plane goes red" || bad "airgap registry mutation: the guard missed a new reader: $(ag_unlisted "$T/agfx")"
# Binary files are skipped (grep -I): a compiled .pyc that python leaves beside a module (git ignores it) holds the names its source reads, and must not turn
# the guard red on a tree that has one. The text reader beside it must still turn it red. Plant: drop -I from the grep above (this leg reads LOKI_PYC_URL).
mkdir -p "$T/agfx/autonomy/__pycache__"
printf '\x00\x00\x00LOKI_PYC_URL\x00' > "$T/agfx/autonomy/__pycache__/reader.cpython-312.pyc"
printf 'import os\nu = os.environ.get("LOKI_TXT_URL")\n' > "$T/agfx/autonomy/reader.py"
[ "$(ag_unlisted "$T/agfx")" = "LOKI_BAR_HOST LOKI_FOO_URL LOKI_TXT_URL " ] && ok "airgap registry: a binary .pyc holding an unlisted name is skipped, while the same kind of name in a text file beside it still goes red" || bad "airgap registry binary skip: gave '$(ag_unlisted "$T/agfx")', want the three text readers only"
ag_out="$(cd "$T" && env -i PATH="$PATH" HOME="$T/home" LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 LOKI_MIROFISH_URL=https://mirofish.example.invalid/secret-path \
    LOKI_SERVICENOW_URL=https://acme.example.invalid/secret-path bash "$LOKI_SH" doctor --airgap 2>&1 || true)"
case "$ag_out" in
    *secret-path*) bad "doctor --airgap printed a URL path, not only the host" ;;
    *mirofish.example.invalid*"unset LOKI_MIROFISH_URL"*) case "$ag_out" in
        *acme.example.invalid*"unset LOKI_SERVICENOW_URL"*) ok "doctor --airgap names the LOKI_MIROFISH_URL and LOKI_SERVICENOW_URL hosts with their disable steps" ;;
        *) bad "doctor --airgap does not name the LOKI_SERVICENOW_URL host" ;; esac ;;
    *) bad "doctor --airgap does not name the LOKI_MIROFISH_URL host" ;;
esac

# Fixed hosts: every literal outside host under loki-ts/src (comment lines aside) is a row of _AIRGAP_FIXED or of the not-called
# list, a host named in a fetch is a fixed row, and so is every registry a container session may reach. The audit prints the rows, shows
# the update check off under LOKI_AIRGAP=true, and the two public hole lookups are not tried there. Plants (each seen red, restored): drop
# the api.osv.dev row; add fetch("https://new.host.io") under loki-ts/src; make upd_state read only LOKI_NO_UPDATE_CHECK again.
fh_check() {
    python3 -I - "$1" "$LOKI_SH" <<'PY'
import os, re, sys
src, loki = sys.argv[1], open(sys.argv[2], encoding="utf-8").read()
def rows(name):
    m = re.search(r"^%s=\(\n(.*?)^\)" % name, loki, re.M | re.S)
    return {h for r in re.findall(r'^\s*"([^|"]*)\|', m.group(1), re.M) for h in r.split(",")} if m else set()
fixed, quiet = rows("_AIRGAP_FIXED"), rows("_AIRGAP_UNCALLED")
left = set() if fixed and quiet else {"a-host-list-is-empty"}
for d, dirs, files in os.walk(src):
    dirs[:] = [x for x in dirs if x not in ("node_modules", "dist")]
    for f in files:
        if not f.endswith((".ts", ".tsx", ".js", ".mjs")) or ".test." in f:
            continue
        for line in open(os.path.join(d, f), encoding="utf-8", errors="replace"):
            if line.lstrip().startswith(("//", "*", "/*")):
                continue
            code = re.sub(r"(^|\s)//\s.*$", "", line)
            for m in re.finditer(r"""(\bfetch\w*\(\s*["'`])?(?:https?|wss?)://([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)""", code):
                h = m.group(2).lower()
                if not h.startswith("127.") and h not in fixed and (m.group(1) or h not in quiet):
                    left.add(h)
net = os.path.join(src, "runner/container_network.ts")
if os.path.exists(net):
    m = re.search(r"REGISTRY_HOSTS\b[^=]*=[^\[]*\[(.*?)\]", open(net, encoding="utf-8").read(), re.S)
    left |= set(re.findall(r'"([^"]+)"', m.group(1))) - fixed if m else {"REGISTRY_HOSTS-not-found"}
print(" ".join(sorted(left)))
PY
}
fh_left="$(fh_check "$ROOT/loki-ts/src")"
[ -z "$fh_left" ] && ok "airgap fixed hosts: every literal outside host under loki-ts/src has a row" || bad "airgap fixed hosts: no row for: $fh_left"
mkdir -p "$T/fhfx"
printf 'const U = "https://const.planted.io/x";\nawait fetch("https://fetched.planted.io");\nawait fetch("https://bun.sh/x");\nawait fetch("https://standin.test/demo/x"); // https://comment.planted.io\n' > "$T/fhfx/a.ts"
fh_left="$(fh_check "$T/fhfx")"
[ "$fh_left" = "bun.sh const.planted.io fetched.planted.io standin.test" ] && ok "airgap fixed hosts mutation: a new host, and a fetch of a not-called host, go red" || bad "airgap fixed hosts mutation: got '$fh_left'"
fa() { (cd "$T" && env -i PATH="$PATH" HOME="$T/home" LOKI_TELEMETRY_DISABLED=true "$@" bash "$LOKI_SH" doctor --airgap --json 2>/dev/null) || true; }
fa LOKI_AIRGAP=true > "$T/fa-air.json"; fa > "$T/fa-plain.json"
python3 -I - "$T/fa-air.json" "$T/fa-plain.json" > "$T/fa.res" 2>&1 <<'PY'
import json, sys
a, p = (json.load(open(f)) for f in sys.argv[1:3])
def res(label, ok):
    print(("OK " if ok else "NO ") + label)
row = lambda d, n: {r["host"]: r for r in d["fixed_hosts"]}.get(n, {})
upd = lambda d: [e["enabled"] for e in d["egress"] if e["name"] == "update_check"]
res("doctor --airgap: the update check is off under LOKI_AIRGAP=true and on without it", upd(a) == [False] and upd(p) == [True])
res("doctor --airgap: api.osv.dev and www.cisa.gov are listed, off under LOKI_AIRGAP=true and on without it",
    all(row(a, h).get("enabled") is False and row(p, h).get("enabled") is True for h in ("api.osv.dev", "www.cisa.gov")))
res("doctor --airgap: the code host is listed and not switched off by LOKI_AIRGAP", row(a, "github.com").get("enabled") is True)
PY
e3res < "$T/fa.res"
if command -v bun >/dev/null 2>&1; then
    fs="$(cd "$ROOT/loki-ts" && LOKI_AIRGAP=true HOME="$T/home" bun --no-env-file -e '
const { holeScanner } = await import("./src/supply/scanner.ts"), { exploitedList } = await import("./src/supply/exploited.ts");
const tried = [], f = async (u) => { tried.push(new URL(u).host); return new Response("{}", { status: 503 }); };
const pkg = { ecosystem: "npm", name: "lodash", version: "4.17.20", file: "package-lock.json", origin: "public" };
const ask = { head: { files: [], packages: [pkg], reads: [] }, base: null, versions: [] }, priv = { isPrivate: () => false };
for (const env of [{ LOKI_AIRGAP: "true" }, { LOKI_AIRGAP: "true", LOKI_OSV_URL: "https://osv.mirror.test", LOKI_EXPLOITED_URL: "https://kev.mirror.test/k.json" }]) {
  for (const r of [await holeScanner("osv", { fetch: f }).scan(ask, priv, env), await exploitedList("cisa-kev", { fetch: f }).fetch(env)])
    console.log(r.ok, r.ok ? "" : r.reason.startsWith("could not run, no outside network"), r.ok ? "" : r.retryable);
  console.log(`tried=${tried.join(",")}`);
}' 2>&1)"
    mc="$(cd "$ROOT/loki-ts" && HOME="$T/home" bun --no-env-file -e '
const { fetchModelCapabilities } = await import("./src/commands/doctor.ts"), { readTracker } = await import("./src/knowledge/connect_tracker.ts");
const tried = []; globalThis.fetch = async (u) => { tried.push(new URL(u).host); return new Response("{}", { status: 503 }); };
for (const [air, base] of [["true", ""], ["true", "https://gw.site.test/"], ["", ""]]) { process.env.LOKI_AIRGAP = air; process.env.ANTHROPIC_BASE_URL = base; await fetchModelCapabilities("m", "k"); tried.push("|"); }
await readTracker("linear:TEAM", globalThis.fetch, { LINEAR_API_KEY: "k", LOKI_LINEAR_URL: "https://linear.site.test/graphql" }).catch(() => {});
console.log(tried.join(" "));' 2>&1)"
    [ "$mc" = "| gw.site.test | api.anthropic.com | linear.site.test" ] && ok "a site's own model and Linear addresses are the ones asked, and the model check asks nobody outside under LOKI_AIRGAP=true" || bad "own addresses: $mc"
    if mc_check="$(cd "$ROOT/loki-ts" && HOME="$T/home" LOKI_AIRGAP=true LOKI_MODEL_CATALOG="$T/doctor-catalog.json" bun --no-install --no-env-file -e '
import assert from "node:assert/strict";
globalThis.fetch = async () => { throw new Error("unexpected fetch"); };
const { checkModelCapabilities, parseModelCapabilities } = await import("./src/commands/doctor.ts");
const env = { LOKI_MODEL_CATALOG: process.env.LOKI_MODEL_CATALOG, ANTHROPIC_API_KEY: "stub-only" };
const catalog = models => Bun.write(env.LOKI_MODEL_CATALOG, JSON.stringify({ providers: { claude: { models } } }));
const check = retrieve => checkModelCapabilities(env, retrieve);
const match = { effort: ["low"], thinking: ["adaptive"] };
await catalog(["a", "b"].map(id => ({ id, effort: { levels: ["low"] }, thinking: { types: ["adaptive"] } })));
const offline = await check(async id => { if (id === "a") throw new Error("offline"); return null; });
assert.equal(offline.status, "warn");
assert.match(offline.detail, /Compared 0 of 2 models.*unavailable for 2/);
const partial = await check(async id => id === "a" ? match : null);
assert.equal(partial.status, "warn");
assert.match(partial.detail, /Compared 1 of 2 models.*unavailable for 1/);
const mixed = await check(async id => id === "a" ? { ...match, effort: ["high"] } : null);
assert.equal(mixed.status, "warn");
assert.match(mixed.detail, /unavailable for 1.*mismatch on 1/);
assert.deepEqual(mixed.mismatches.map(m => m.id), ["a"]);
assert.equal((await check(async () => match)).status, "pass");
assert.equal(parseModelCapabilities({ capabilities: {} }), null);
assert.deepEqual(parseModelCapabilities({ capabilities: { effort: { supported: false }, thinking: { supported: false } } }), { effort: [], thinking: [] });
await catalog([]);
assert.equal((await check(async () => match)).status, "warn");
' 2>&1)"; then
        ok "doctor reports missing and partial model comparisons, retains mismatches and passes only complete matches"
    else
        bad "doctor model comparisons: $mc_check"
    fi
    [ "$fs" = 'false true false
false true false
tried=
false false true
false false true
tried=osv.mirror.test,kev.mirror.test' ] && ok "LOKI_AIRGAP=true: the public hole lookups fail as could-not-run without a request; a named mirror is still asked" || bad "hole lookups under LOKI_AIRGAP: $fs"
else
    bad "air-gap hole lookup requires bun"
fi

# CONTAINER TIER (#828, fleet lane 7): selection and honesty. --isolation container (alone or with worktree) is parsed into two separate choices,
# kept by a nested run, and the run refuses at start, never a weaker tier, when no runtime answers, the image is missing or from another Loki
# version, no login can reach a container, or the OS sandbox is also forced on. An opencode run needs the tier without asking for it (#897). Probes are replaced; nothing runs docker.
if command -v bun >/dev/null 2>&1 && [ -d "$ROOT/loki-ts/node_modules" ]; then
    mkdir -p "$T/ctrhome"
    ctr="$(cd "$ROOT/loki-ts" && HOME="$T/ctrhome" env -u LOKI_ISOLATION -u LOKI_OS_SANDBOX -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CONFIG_DIR -u LOKI_SANDBOX_IMAGE bun -e '
const p = await import("./src/runner/providers.ts"), s = await import("./src/engine10/supervisor.ts"), v = (await import("./src/version.ts")).getVersion();
const up = () => ({ ok: true, runtime: "docker 29.1.0", imageVersion: v }), old = () => ({ ok: true, runtime: "docker 29.1.0", imageVersion: "1.0.0" });
const down = () => ({ ok: false, why: "Docker is installed but its daemon is not running (docker info failed)" }), gone = () => ({ ok: false, why: "the image loki-mode:sandbox is not on this machine", imageMissing: true });
const no = () => ({ ok: false, why: "x" }), key = { LOKI_ISOLATION: "container", ANTHROPIC_API_KEY: "x" };
const r = (env, ctr, prov = "claude") => p.isolationTier(prov, env, no, ctr), b = (env, ctr) => p.isolationTier("claude", env, no, ctr, "container"); // b: the container as the default
console.log([
  `parse=${["container", "docker", "worktree,container", "container+worktree", "worktree", "worktree,host", "checkout", "none"].map((x) => { const i = p.parseIsolation(x); return [i.worktree, i.container, i.host].map(Number).join(""); }).join(" ")}`,
  `parse:bad=${["sandbox", "none,container", "host,container", "worktree,checkout"].map((x) => "error" in p.parseIsolation(x)).join(":")}`,
  `mode:default=${JSON.stringify(s.isolationMode(null, {}))}`,
  `mode:setting=${JSON.stringify(s.isolationMode("worktree", { LOKI_ISOLATION: "worktree,host" }))}`,
  `mode:flag=${JSON.stringify(s.isolationMode("worktree,container", {}))}`,
  `mode:nested=${JSON.stringify(s.isolationMode(null, { LOKI_ISOLATED_WORKTREE: "/w", LOKI_ISOLATION: "container" }))}`,
  `mode:unit=${JSON.stringify(s.isolationMode(null, { LOKI_UNIT_ID: "u1", LOKI_ISOLATION: "worktree,container" }))}`,
  `mode:bad=${"error" in s.isolationMode("sandbox", {})}`,
  `ready=${r(key, up).line}`,
  `ready:refuse=${r(key, up).refuse === undefined}`,
  `down=${/^--isolation container runs each session in a container, but Docker is installed but its daemon is not running .*start Docker and run again.*Nothing was run\.$/.test(r(key, down).refuse ?? "")}`,
  `gone=${(r(key, gone).refuse ?? "").includes("loki sandbox build")}`,
  `old=${(r(key, old).refuse ?? "").includes("built for Loki 1.0.0")}`,
  `nologin=${(r({ LOKI_ISOLATION: "container" }, up).refuse ?? "").includes("claude setup-token")}`,
  `oauth=${r({ LOKI_ISOLATION: "container", CLAUDE_CODE_OAUTH_TOKEN: "x" }, up).refuse === undefined}`,
  `opencode=${r({ HOME: process.env.HOME, OPENROUTER_API_KEY: "x", LOKI_OPENCODE_MODEL: "openrouter/a/b" }, up, "opencode").line}`,
  `opencode:down=${r({ HOME: process.env.HOME, OPENROUTER_API_KEY: "x", LOKI_OPENCODE_MODEL: "openrouter/a/b" }, down, "opencode").refuse}`,
  `opencode:nomodel=${(r({ HOME: process.env.HOME }, up, "opencode").refuse ?? "").includes("no model is named")}`,
  `opencode:nokey=${(r({ HOME: process.env.HOME, LOKI_OPENCODE_MODEL: "openrouter/a/b" }, up, "opencode").refuse ?? "").includes("export OPENROUTER_API_KEY")}`,
  `ossb:on=${(r({ ...key, LOKI_OS_SANDBOX: "on" }, up).refuse ?? "").includes("LOKI_OS_SANDBOX=off")}`,
  `ossb:auto=${r({ ...key, LOKI_OS_SANDBOX: "auto" }, up).refuse === undefined}`,
  `nosandbox=${p.osSandboxSettings({ ...key, LOKI_OS_SANDBOX: "on" }, undefined, undefined, () => ({ ok: true })) === undefined}`,
  `default=${r({ ANTHROPIC_API_KEY: "x" }, up).line}:${p.sessionBoundary({ ANTHROPIC_API_KEY: "x" }, up).container}`,
  `boxed=${b({ ANTHROPIC_API_KEY: "x" }, up).line}`,
  `boxed:down=${b({ ANTHROPIC_API_KEY: "x" }, down).line}`,
  `boxed:nologin=${b({}, up).refuse === undefined}:${/^isolation: process, no sandbox \(the container was not used: no Claude login reaches a container/.test(b({}, up).line)}`,
  `boxed:gone=${b({ ANTHROPIC_API_KEY: "x" }, gone).build}:${b({}, gone).build}`,
  `host=${r({ LOKI_ISOLATION: "worktree,host", ANTHROPIC_API_KEY: "x" }, up).line}`,
  `host:why=${r({ LOKI_ISOLATION: "none", LOKI_ISOLATION_REASON: "a reason", ANTHROPIC_API_KEY: "x" }, up).line}`,
].join("\n"));' 2>&1)"
    want_ctr='parse=010 010 110 110 100 101 000 001
parse:bad=true:true:true:true
mode:default={"mode":"worktree","container":null,"named":false}
mode:setting={"mode":"worktree","container":false,"named":true}
mode:flag={"mode":"worktree","container":true,"named":true}
mode:nested={"mode":"none","container":true,"named":true}
mode:unit={"mode":"none","container":true,"named":true}
mode:bad=true
ready=isolation: container (docker 29.1.0 loki-mode:sandbox); sessions and checks in containers; network: api.anthropic.com:443 and the package registries only; model login: held outside the session by the proxy
ready:refuse=true
down=true
gone=true
old=true
nologin=true
oauth=true
opencode=isolation: container (docker 29.1.0 loki-mode:sandbox); sessions and checks in containers; network: openrouter.ai:443 and the package registries only; model login: held outside the session by the proxy
opencode:down=opencode sessions run only in a container, but Docker is installed but its daemon is not running (docker info failed); start Docker and run again, or use --provider claude. Nothing was run.
opencode:nomodel=true
opencode:nokey=true
ossb:on=true
ossb:auto=true
nosandbox=true
default=isolation: process, no sandbox:false
boxed=isolation: container (docker 29.1.0 loki-mode:sandbox); sessions and checks in containers; network: api.anthropic.com:443 and the package registries only; model login: held outside the session by the proxy
boxed:down=isolation: process, no sandbox (the container was not used: Docker is installed but its daemon is not running (docker info failed); start Docker and run again, or use --isolation worktree,host)
boxed:nologin=true:true
boxed:gone=true:undefined
host=isolation: process, no sandbox
host:why=isolation: process, no sandbox (the container was not used: a reason)'
    [ "$ctr" = "$want_ctr" ] && ok "container tier: --isolation container parses alone or with worktree, survives nesting, is not used by Claude Code unasked (as the default it would say why where the machine cannot give one), and refuses (never a weaker tier) on no runtime, a missing or stale image, no login or a forced OS sandbox; opencode needs it unasked and refuses without a runtime, a model or a key" \
        || { bad "container tier selection or refusal"; diff <(printf '%s\n' "$want_ctr") <(printf '%s\n' "$ctr") | sed 's/^/    | /'; }
else
    bad "container tier checks require bun and loki-ts/node_modules"
fi

# CONTAINER EXECUTOR (#828): the hardening flags have one source (autonomy/sandbox.sh _sandbox_hardening_args, used by `loki sandbox start` and
# printed by `sandbox.sh hardening-flags`); the docker run argv for one session (session.ts containerRunArgv, pure) carries them, a read-only root,
# the person's uid, no tty, every value off argv, only the allowlisted names, no home mount and no Docker socket; containerMounts lays the git
# pieces host git would execute read-only over a writable common dir. A missing seccomp profile is refused, never dropped.
hf="$(bash "$ROOT/autonomy/sandbox.sh" hardening-flags 2>/dev/null)"
for f in --cap-drop=ALL --security-opt=no-new-privileges:true --pids-limit=256 --memory=4g --memory-swap=4g --cpus=2 "seccomp=$ROOT/autonomy/seccomp-sandbox.json"; do
    grep -qxF -- "$f" <<<"$hf" || bad "sandbox.sh hardening-flags misses $f"
done
grep -q '"${hardening\[@\]}"' "$ROOT/autonomy/sandbox.sh" && ! grep -q '^        "--cap-drop=ALL"$' "$ROOT/autonomy/sandbox.sh" \
    && ok "loki sandbox start and the container session tier take their hardening flags from one list (_sandbox_hardening_args)" || bad "sandbox.sh start_sandbox keeps its own copy of the hardening flags"
if command -v bun >/dev/null 2>&1 && [ -d "$ROOT/loki-ts/node_modules" ]; then
    cx="$(cd "$ROOT/loki-ts" && HOME="$T/ctrhome" bun -e '
const s = await import("./src/engine10/session.ts"), p = await import("./src/runner/providers.ts");
const hard = ["--cpus=2", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--pids-limit=256", "--memory=4g", "--security-opt", "seccomp=/x.json"];
const wt = "/w/repo-wt", env = { ANTHROPIC_API_KEY: "x", LOKI_ISOLATION: "container", LOKI_E10_BRIEF_FILE: "/w/repo-wt/.loki/b", LOKI_RUN_TMP: "/var/x", LOKI_CLAUDE_CLI: "/w/repo-wt/stub", JAVA_HOME: "/opt/j", PATH: "/host/bin", HOME: "/Users/me", NPM_TOKEN: "x", GIT_AUTHOR_NAME: "a" };
const git = (a) => a.includes("--git-common-dir") ? "/w/repo/.git" : "/w/repo/.git/worktrees/repo-wt";
const mounts = s.containerMounts(wt, env, git, (q) => !/modules$/.test(q));
const plan = s.containerRunArgv({ image: "img:t", name: "n1", cwd: wt, uid: 501, gid: 20, hardening: hard, mounts, env });
const a = plan.argv, has = (x) => a.includes(x), seq = (...xs) => a.some((_, i) => xs.every((x, j) => a[i + j] === x));
console.log([
  `mounts=${mounts.map((m) => `${m.dst}${m.ro ? ":ro" : ""}`).join(" ")}`,
  `fixed=${["--rm", "--init", "--read-only"].every(has) && !has("--tty") && !has("-t") && !has("-i") && seq("--user", "501:20") && seq("--name", "n1") && seq("--workdir", wt)}`,
  `hardening=${hard.every(has)}`,
  `tmpfs=${seq("--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777") && seq("--env", "HOME=/tmp") && seq("--env", "TMPDIR=/tmp")}`,
  `names=${plan.names.join(",")}`,
  `dropped=${plan.dropped.join(",")}`,
  `novalue=${!a.some((x) => x.includes("ANTHROPIC_API_KEY=")) && plan.clientEnv.ANTHROPIC_API_KEY === "x" && plan.clientEnv.PATH === process.env.PATH}`,
  `nohome=${!a.some((x) => x.includes("/Users/me") || x.includes("docker.sock"))}`,
  `tail=${a.slice(a.indexOf("--entrypoint")).join(" ")}`,
  `refuse=${typeof p.sandboxHardeningFlags(() => ({ status: 0, out: "--cpus=2\n--memory=4g\n--pids-limit=256\n--cap-drop=ALL\n--security-opt=no-new-privileges:true\n" }))}`,
  `executor=${s.sessionExecutor({ LOKI_ISOLATION: "worktree,container" })}:${s.sessionExecutor({ LOKI_ISOLATION: "worktree,host" })}`,
  `network=${seq("--network", "none")}`,
].join("\n"));' 2>&1)"
    want_cx='mounts=/w/repo-wt /w/repo/.git /w/repo/.git/config:ro /w/repo/.git/hooks:ro /w/repo/.git/info:ro /w/repo/.git/worktrees:ro /w/repo/.git/worktrees/repo-wt /w/repo/.git/worktrees/repo-wt/commondir:ro /w/repo/.git/worktrees/repo-wt/gitdir:ro /w/repo/.git/worktrees/repo-wt/config.worktree:ro /w/repo-wt/.git:ro
fixed=true
hardening=true
tmpfs=true
names=ANTHROPIC_API_KEY,GIT_AUTHOR_NAME,LOKI_E10_BRIEF_FILE,LOKI_ISOLATION
dropped=LOKI_RUN_TMP,LOKI_CLAUDE_CLI
novalue=true
nohome=true
tail=--entrypoint bun img:t --no-env-file --config=/dev/null /opt/loki-mode/loki-ts/dist/loki.js engine10 session
refuse=string
executor=container:process
network=true'
    [ "$cx" = "$want_cx" ] && ok "container session argv: shared hardening, read-only root with a /tmp tmpfs, the person's uid, no tty, values off argv, strict name allowlist (no PATH, HOME, toolchain or registry token), host-only LOKI_ paths dropped, git config/hooks/pointers read-only over a writable common dir, the image's own Loki as the command, and a missing seccomp line refused" \
        || { bad "container session argv"; diff <(printf '%s\n' "$want_cx") <(printf '%s\n' "$cx") | sed 's/^/    | /'; }
else
    bad "container executor checks require bun and loki-ts/node_modules"
fi

# Exercise the real retained-report handoff without starting the enterprise launcher.
# Only the cleanup boundary is simulated, inside a separate shell for each exit.
if python3 -IB - "$ROOT" "$T" <<'PYHANDOFF'
import hashlib, json, os, pathlib, subprocess, sys
root, temp = map(pathlib.Path, sys.argv[1:])
temp = temp.resolve()
source = (root / "deploy/helm/exercise.sh").read_text()
begin = source.index("    review_copy() {")
functions = source[begin:source.index("    trap 'finish_enterprise", begin)]
paths = ("deploy/helm/exercise.sh", "deploy/helm/enterprise-verdict.py", "scripts/local-ci.sh",
         "scripts/release_evidence.py", "tests/min/fixtures/verify-pr-group.ts")
checkout = temp / "handoff-checkout"
checkout.mkdir(mode=0o700)
git_env = dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1")
def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(checkout), "-c", "core.hooksPath=" + os.devnull,
                                    "-c", "user.name=Handoff Fixture", "-c", "user.email=fixture@example.test",
                                    "-c", "commit.gpgsign=false", *args], env=git_env).strip()
git("init", "-q", "--template=", "--object-format=sha1")
for name in paths:
    path = checkout / name
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_bytes((root / name).read_bytes())
git("add", "--", *paths)
git("commit", "-qm", "Retained handoff inputs")
revision = git("rev-parse", "HEAD").decode()
hash_of_review = hashlib.sha256()
for name in paths:
    blob = subprocess.check_output(["git", "--no-replace-objects", "-C", str(checkout),
                                    "cat-file", "blob", revision + ":" + name], env=git_env)
    assert blob == (checkout / name).read_bytes()
    hash_of_review.update(name.encode() + b"\0" + hashlib.sha256(blob).digest())
review = dict(revision=revision, sha256=hash_of_review.hexdigest())
# Identical edits in both source trees, or a copied digest for another
# candidate, cannot replace the initial contract when the report is sealed.
import runpy
identity = temp / "handoff-identity"
for role in ("reviewer", "rebuild"):
    for name in paths:
        path = identity / role / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes((checkout / name).read_bytes())
readers = runpy.run_path(str(identity / "reviewer" / paths[1]))
match = readers["review_identity"]
seal = revision + ":" + review["sha256"]
assert match(checkout, identity, revision, seal) == review
assert match(identity / "rebuild", identity, revision, seal) is None
assert match(checkout, identity, "e" * 40, seal) is None
assert match(checkout, identity, revision, revision + ":" + "e" * 64) is None
for name in paths:
    original, rebuilt = checkout / name, identity / "rebuild" / name
    saved = original.read_bytes()
    try:
        original.write_bytes(saved + b"\n")
        assert match(checkout, identity, revision, seal) is None
        rebuilt.write_bytes(original.read_bytes())
        assert match(checkout, identity, revision, seal) is None
        original.write_bytes(saved)
        assert match(checkout, identity, revision, seal) is None
    finally:
        original.write_bytes(saved)
        rebuilt.write_bytes(saved)
# Deliver a termination to this fixture's own shell after the final
# replacement, while it is waiting for the report writer to return.
driver = functions.replace("    export_report() {", "    fixture_report() {", 1) + r'''
launcher_pid=$$
export_report() {
    fixture_report "$@" || return 1
    if { [ "$scenario" = interrupted_final ] && [ "$1" = final-1 ]; } ||
       { [ "$scenario" = interrupted_cleanup ] && [ "$1" = cleanup-1 ]; }; then
        kill -s TERM "$launcher_pid" || return 1
    fi
}
ROOT="$1" scratch="$2/scratch" report_dir="$2/report" mode=--post-release report_open=1
scenario="$3"
review_seal="$(review_copy stage)" || exit 2
readonly review_seal
export_report init || exit 2
reviewer="$scratch/reviewer/deploy/helm/enterprise-verdict.py"
case "$scenario" in
    changed_original) printf '\nraise SystemExit("edited after launch")\n' >> "$ROOT/deploy/helm/enterprise-verdict.py" ;;
    changed_reviewer) chmod 600 "$reviewer"; printf '\n' >> "$reviewer"; chmod 400 "$reviewer" ;;
    missing_reviewer) rm "$reviewer" ;;
esac
loki_run_tmp_cleanup() {
    [ "$scenario" != cleanup ] && [ "$scenario" != interrupted_cleanup ] || return 1
    mv "$scratch" "$scratch.closed" || return 1
    case "$scenario" in
        changed) printf '\n' >> "$report_dir/report.json" ;;
        altered_scope) mode=--stand-alone ;;
    esac
}
assessment_output='{"passed":false,"verdict":"HOLD"}'
if [ "$scenario" = downgrade ] || [ "$scenario" = interrupt ] || [ "$scenario" = terminate ]; then
    assessment_output='{"passed":true,"verdict":"SIMULATION_PASSED"}'
    printf '%s\n' "$assessment_output" > "$scratch/assessment.json"
    case "$scenario" in
        interrupt) finish_enterprise 130 ;;
        terminate) finish_enterprise 143 ;;
    esac
    finish_enterprise 0
fi
finish_enterprise 1
'''
for name in ("clean", "downgrade", "changed", "cleanup", "interrupt", "terminate",
             "changed_reviewer", "missing_reviewer", "altered_scope", "interrupted_final", "interrupted_cleanup", "changed_original"):
    case = temp / ("handoff-" + name)
    case.mkdir(mode=0o700)
    (case / "scratch").mkdir(mode=0o700)
    result = subprocess.run(["bash", "-c", driver, "handoff", checkout, case, name], capture_output=True, text=True)
    rc = {"interrupt":130,"terminate":143}.get(name,1)
    assert result.returncode == rc, (name, result.stderr)
    output = json.loads(result.stdout)
    raw = (case / "report/report.json").read_bytes()
    saved = json.loads(raw)
    assert saved["review"] == review and saved["mode"] == "post_release", (name, saved)
    if name in ("changed_reviewer", "missing_reviewer"):
        assert output["passed"] is False and output["verdict"] == "HOLD" and output["retention_failed"] is True
        assert saved["phase"] == "running" and saved["verdict"] is None
        assert (case / "scratch.closed").is_dir() and "Retained report SHA256 " not in result.stderr
        continue
    assert output["passed"] is False and output["verdict"] == saved["verdict"] == "HOLD" and saved["exit"] == rc
    assert saved["retention_blocker"] == ("retained_assessment_unconfirmed" if name == "downgrade" or rc != 1 else "missing_assessment")
    if rc != 1:
        assert output["interrupted"] is True and "SIMULATION_PASSED" not in result.stdout
        assert saved["phase"] == "interrupted" and "pending_completion" not in saved
        assert "Retained report SHA256 " + hashlib.sha256(raw).hexdigest() in result.stderr
        continue
    assert output.get("retention_failed", False) is (name in ("downgrade", "changed", "altered_scope"))
    assert output.get("cleanup_failed", False) is saved.get("cleanup_failed", False) is (name in ("cleanup", "interrupted_cleanup"))
    if name == "downgrade":
        assert "incomplete retained assessment" in result.stderr and "SIMULATION_PASSED" not in result.stdout
    if name in ("interrupted_final", "interrupted_cleanup"):
        assert saved["phase"] == "interrupted" and "pending_completion" not in saved
        assert output["interrupted"] is True and "Retained report SHA256 " + hashlib.sha256(raw).hexdigest() in result.stderr
        continue
    if name == "changed":
        assert "retained report changed during cleanup" in result.stderr
        assert saved["phase"] == "cleanup_pending" and saved["pending_completion"]["verdict"] == "HOLD"
    elif name == "altered_scope":
        assert "invalid retained report" in result.stderr and "Retained report SHA256 " not in result.stderr
        assert saved["phase"] == "cleanup_pending" and saved["pending_completion"]["verdict"] == "HOLD"
    else:
        assert saved["phase"] == "finished" and "pending_completion" not in saved
        if name != "cleanup":
            assert "Retained report SHA256 " + hashlib.sha256(raw).hexdigest() in result.stderr
PYHANDOFF
then
    ok "retained handoff pins the launch review and keeps HOLD on rejected success, changed evidence, scope and cleanup failure"
else
    bad "retained report disagrees with the final exit or accepts changed pending bytes"
fi

# --- the images hold what the engine loads by path, run as loki, and the deploy files hand it what they promise ---
dep_out="$(cd "$ROOT" && python3 - <<'PY'
import json, re, shlex
def res(name, bad): print("OK " + name if not bad else "NO %s: %s" % (name, " ".join(bad)))
def final(df): return re.split(r"(?m)^FROM\s", open(df).read())[-1]
def copied(df): return [a for l in final(df).split("\n") if re.match(r"\s*COPY\s", l) and "--from" not in l for a in shlex.split(l)[1:-1] if not a.startswith("--")]
need = ["src/policies/", "src/audit/", "schemas/*.json", "scripts/usage-governor.py", "scripts/vpr-pytest-boot/", "scripts/verify-pr-sandbox.sh", "scripts/sync-to-vibe-kanban.sh", "tests/detect-*.sh"]
for df in ("docker/Dockerfile", "docker/Dockerfile.sandbox"):
    res("%s copies what is loaded by path" % df, [n for n in need if n not in copied(df)])
d = final("docker/Dockerfile")
made = " ".join(re.findall(r"mkdir -p (/work [^&\n]*)", d)).split()
res("docker/Dockerfile makes the folders the compose files mount", [f for f in ("/work", "/workspace/.loki/control", "/workspace/.loki/state", "/workspace/.loki/audit") if f not in made])
res("the claude CLI is installed where the loki user can run it", [] if "/root/.local" not in d and re.search(r"(?ms)^USER loki$.*^RUN HOME=/tmp claude --version", d) else ["/root"])
env = open("deploy/docker-compose/docker-compose.yml").read()
res("the compose stack passes the Jira email and the OpenRouter key", [k for k in ("LOKI_JIRA_EMAIL", "OPENROUTER_API_KEY") if "- %s=${%s:-}" % (k, k) not in env])
bad = [f for f in ("deploy/ecs/loki-watch-task.json", "deploy/ecs/control-plane-task.json") for t in [json.load(open(f))] if any("secrets" in c for c in t["containerDefinitions"]) and "executionRoleArn" not in t]
res("an ECS task with secrets names an execution role", bad)
res("docker/.env.example names the .env the compose file loads", [] if "cp docker/.env.example .env" in open("docker/.env.example").read() else ["text"])
res("the Hub image carries the outside-tool catalog", [] if "providers/tools" in copied("deploy/hub/Dockerfile") else ["providers/tools"])
box = open("docker/Dockerfile.sandbox").read().replace("\\\n", " ")
oc = r'''$(node -p 'require.resolve("opencode-linux-"+process.arch+"/bin/opencode",{paths:["/usr/lib/node_modules/opencode-ai"]})')"'''
res("the sandbox image runs no opencode script and asks the checksum-held program itself, at build and at its link",
    [m for m, ok_ in (("install", "opencode-ai@${OPENCODE_VERSION} --ignore-scripts" in box and "npm rebuild" not in box), ("version", oc + " --version" in box), ("link", "ln -sf \"" + oc + " /usr/bin/opencode" in box)) if not ok_])
res("the Hub compose runner can be given an https Hub address, never from the shell's LOKI_CONTROL_URL", [] if "LOKI_CONTROL_URL: ${LOKI_HUB_RUNNER_URL:-http://hub:47821}" in open("deploy/hub/compose.yaml").read() else ["fixed http address"])
sb = open("autonomy/sandbox.sh").read()
res("loki sandbox prints a dashboard address only if its image holds a Control Plane",
    [] if "packages/control-plane" in box or ("Dashboard: http" not in sb and "Dashboard: none" in sb and "LOKI_DASHBOARD=true" not in sb) else ["dead URL"])
res("no page says loki sandbox has a dashboard port", [f for f, say in (("docs/DOCKER.md", "(`loki sandbox`, compose)"), ("wiki/Environment-Variables.md", "`loki sandbox` and `loki docker` use"), ("wiki/Sandbox-Mode.md", "sandbox's host dashboard port")) if say in open(f).read()])
tf = lambda p: open("deploy/terraform/modules/" + p).read()
tfvar = lambda p, v: re.search(r'(?ms)^variable "%s" \{.*?^\}' % v, tf(p)).group(0)
res("terraform: the default EKS version is left to EKS", [] if re.search(r"(?m)^\s*default\s*=\s*null\s*$", tfvar("aws/variables.tf", "cluster_version")) else ["pinned version"])
res("terraform: the default AKS version is left to AKS", [] if re.search(r"(?m)^\s*default\s*=\s*null\s*$", tfvar("azure/variables.tf", "kubernetes_version")) else ["pinned version"])
res("terraform: with no domain dashboard_url names a port-forward, not an address no service has",
    [m for m in ("aws", "azure", "gcp") if "kubectl port-forward -n ${var.helm_namespace} svc/autonomi-controlplane" not in tf(m + "/outputs.tf") or ":47821\"" in tf(m + "/outputs.tf")])
res("terraform: vpc_id, vnet_id and network_name say what they take",
    [v for p, v, say in (("aws", "vpc_id", "create_cluster = false"), ("azure", "vnet_id", "existing subnet"), ("gcp", "network_name", "create_cluster = false")) if say not in tfvar(p + "/variables.tf", v)])
PY
)"
[ "$(grep -c '^OK ' <<< "$dep_out")" = 16 ] || bad "image and deploy checks did not all pass: $dep_out"
while IFS= read -r l; do case "$l" in "OK "*) ok "${l#OK }" ;; "NO "*) bad "${l#NO }" ;; esac; done <<< "$dep_out"

if wait "$verdict_pid"; then ok "enterprise verdict holds an unproven request, interruptions, skips, mismatches and stale evidence"
else bad "enterprise lifecycle verdict did not preserve the hold: $(tail -c 1500 "$T/verdict.log")"; fi

finish
