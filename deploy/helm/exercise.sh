#!/usr/bin/env bash
# deploy/helm/exercise.sh - install the Loki chart on a real cluster, use it, and write down what was seen (#793).
# Rendering and linting a chart does not show that it installs. This makes one namespace of its own, never touches another, and removes it at the end.
#
# usage: deploy/helm/exercise.sh --context NAME [--chart DIR|FILE.tgz|URL] [--from DIR|FILE.tgz|URL] [--image REPO:TAG] [--issue OWNER/REPO#N --secret-env FILE] [--keep], or --render [--chart DIR], or --local-private, or --local-failover [--kind] [--jobs N] [--recovery-seconds N], or --local-enterprise [--full-suite] [--stand-alone [--report-dir PATH] | --post-release --report-dir PATH --release-package FILE --release-revision SHA --release-sha256 DIGEST --distribution-receipt FILE --distribution-receipt-sha256 DIGEST] [--jobs N] [--recovery-seconds N]
#   --context     the kubectl context to use. There is no default, so it never lands on whatever cluster happens to be current.
#   --chart       the chart to exercise (default: deploy/helm/autonomi beside this script; a release carries loki-mode-chart-X.Y.Z.tgz)
#   --from        an earlier chart: installed first, given data, then upgraded to --chart
#   --image       a container image other than the chart's own, for a cluster that cannot pull
#   --issue       a real issue a worker pod builds, with a model: this one costs money. Needs --secret-env, a file of KEY=value lines
#                 (a model key and a GitHub token) that becomes the chart's Secret. Its values are never printed.
#   --keep        leave the namespace for a look
#   --render      render only, no cluster and no --context: Hub storage, enterprise HA and external workers
#   --local-private      a kind cluster of its own: the enterprise values, private workers, network denial, a removed member and one team restored
#   --local-failover   run two bundled Hubs and a temporary PostgreSQL pair on loopback only
#                      with --kind: the Hub chart on two kind clusters of its own, a lost node, and a restore into the second
#   --local-enterprise   synthetic onboarding, verification, release gates, Redis cancellation and PostgreSQL recovery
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
if [ "${1:-}" = --local-private ]; then
    [ "$#" = 1 ] || usage
    exec python3 -I -B "$HERE/exercise-private.py"
fi
if [ "${1:-}" = --local-enterprise ]; then
    shift
    jobs=32 recovery=15 report_dir="" mode=""
    archive="" release_rev="" release_hash="" distribution="" distribution_hash=""
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --full-suite) shift ;; # All modes now stage the full set of offline suite dependencies.
            --stand-alone|--post-release) [ -z "$mode" ] || usage; mode="$1"; shift ;;
            --distribution-receipt) [ -z "$distribution" ] && [[ "${2:-}" = /* ]] || usage; distribution="$2"; shift 2 ;;
            --distribution-receipt-sha256) [ -z "$distribution_hash" ] && [[ "${2:-}" =~ ^[0-9a-f]{64}$ ]] || usage; distribution_hash="$2"; shift 2 ;;
            --release-package) [ -z "$archive" ] && [[ "${2:-}" = /* ]] || usage; archive="$2"; shift 2 ;;
            --release-revision) [ -z "$release_rev" ] && [[ "${2:-}" =~ ^[0-9a-f]{40}$ ]] || usage; release_rev="$2"; shift 2 ;;
            --release-sha256) [ -z "$release_hash" ] && [[ "${2:-}" =~ ^[0-9a-f]{64}$ ]] || usage; release_hash="$2"; shift 2 ;;
            --report-dir) [ -z "$report_dir" ] && [[ "${2:-}" = /* ]] || usage; report_dir="$2"; shift 2 ;;
            --jobs|--recovery-seconds)
                [[ "${2:-}" =~ ^[1-9][0-9]{0,2}$ ]] || usage
                if [ "$1" = --jobs ]; then jobs="$2"; else recovery="$2"; fi
                shift 2 ;;
            *) usage ;;
        esac
    done
    if [ "$mode" = --post-release ]; then
        [ -n "$report_dir" ] && [ -n "$archive" ] && [ -n "$release_rev" ] && [ -n "$release_hash" ] &&
            [ -n "$distribution" ] && [ -n "$distribution_hash" ] || usage
        distribution_args=(--distribution-receipt "$distribution" --distribution-receipt-sha256 "$distribution_hash")
    else
        [ -z "$archive$release_rev$release_hash$distribution$distribution_hash" ] || usage
        mode=--stand-alone
        distribution_args=()
    fi
    # Interpret caller-relative tool paths before moving into the source checkout.
    browser="${LOKI_UI_BROWSER:-}"
    vitest_root="${RV_PREINSTALLED_ROOT:-}"
    case "$browser" in ""|/*) ;; *) browser="$PWD/$browser" ;; esac
    case "$vitest_root" in ""|/*) ;; *) vitest_root="$PWD/$vitest_root" ;; esac
    [ "$jobs" -ge 5 ] && [ "$jobs" -le 500 ] && [ "$recovery" -le 120 ] || usage
    ROOT="$(cd "$HERE/../.." && pwd -P)" || exit 2
    cd "$ROOT" || exit 2
    # Use the repository's validated temp helpers.
    . <(sed -n '/^<!-- BEGIN LOKI_RUN_TMP_HELPERS -->$/,/^<!-- END LOKI_RUN_TMP_HELPERS -->$/p' CLAUDE.md | sed '1,2d; /^```/,$d')
    loki_run_tmp_create || exit 2
    scratch="$LOKI_RUN_TMP"
    report_open=0
    # Keep the judge separate from both editable trees. The parent retains a
    # digest of the launch commit's exact sources throughout the run.
    review_copy() {
        python3 -IB - "$ROOT" "$scratch/reviewer" "$1" "${review_seal:-}" <<'REVIEW'
import hashlib, os, pathlib, re, stat, subprocess, sys
checkout, copy = map(pathlib.Path, sys.argv[1:3])
stage = sys.argv[3] == "stage"
env = dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
           GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file")
def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", "--no-optional-locks",
        "-C", str(checkout), *args], env=env, timeout=30)
revision = git("rev-parse", "--verify", "HEAD^{commit}").decode().strip() if stage else sys.argv[4].partition(":")[0]
if not re.fullmatch("[a-f0-9]{40}", revision):
    raise SystemExit("missing review revision")
if stage:
    copy.mkdir(mode=0o700)
seen = hashlib.sha256()
for name in ("deploy/helm/exercise.sh", "deploy/helm/enterprise-verdict.py", "scripts/local-ci.sh",
             "scripts/release_evidence.py", "tests/min/fixtures/verify-pr-group.ts"):
    path = copy / name
    if stage:
        data = git("cat-file", "blob", revision + ":" + name)
        original = checkout / name
        if original.resolve(strict=True) != original or original.read_bytes() != data:
            raise SystemExit("review source differs from launch revision: " + name)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as f:
            f.write(data)
        path.chmod(0o400)
    info = path.lstat()
    if (path.resolve(strict=True) != path or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o400 or not 0 < info.st_size <= 8_000_000):
        raise SystemExit("invalid review input")
    seen.update(name.encode() + b"\0" + hashlib.sha256(path.read_bytes()).digest())
seal = revision + ":" + seen.hexdigest()
if stage:
    print(seal)
elif sys.argv[3] != "check" or seal != sys.argv[4]:
    raise SystemExit("launch review inputs changed")
REVIEW
    }
    export_report() {
        [ -n "$report_dir" ] || return 0
        # Final rewrites only need the sealed record. Scratch is already gone.
        case "$1" in final-*|signal-*|cleanup-*) ;; *) review_copy check || return 1 ;; esac
        LOKI_EXERCISE_REVIEW="$review_seal" \
        LOKI_EXERCISE_BUN_EXE="${bun_exe:-}" LOKI_EXERCISE_BUN_VERSION="${bun_version:-}" \
        LOKI_EXERCISE_NODE_EXE="${node_exe:-}" LOKI_EXERCISE_NODE_VERSION="${node_version:-}" \
        python3 -IB - "$report_dir" "$scratch" "$ROOT" "$1" "$mode" "${2:-}" \
            "${release_rev:-}" "${release_hash:-}" "${distribution_hash:-}" "${archive:-}" "${distribution:-}" <<'REPORT'
import hashlib, json, math, os, pathlib, re, runpy, secrets, stat, sys, time
dest, scratch, checkout = map(pathlib.Path, sys.argv[1:4])
phase = sys.argv[4]
mode = "post_release" if sys.argv[5] == "--post-release" else "standalone"
requested_revision, package_pin, receipt_pin, package_path, receipt_path = sys.argv[7:]
parent = dest.parent
if str(dest) != sys.argv[1] or parent.resolve(strict=True) != parent or dest.resolve().is_relative_to(checkout):
    raise SystemExit("report directory must be canonical and outside the checkout")
if phase == "init":
    info = parent.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise SystemExit("report parent must be owned by this user and protected from other writers")
    dest.mkdir(mode=0o700)
    (scratch / "report.started").write_text(str(time.time_ns()))
fd = os.open(dest, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
info = os.fstat(fd)
if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
    raise SystemExit("report directory is no longer private")

review_rev, sep, review_sha = os.environ.get("LOKI_EXERCISE_REVIEW", "").partition(":")
if not sep or not re.fullmatch(r"[a-f0-9]{40}", review_rev) or not re.fullmatch(r"[a-f0-9]{64}", review_sha):
    raise SystemExit("invalid launch review")
review = dict(revision=review_rev, sha256=review_sha)

def save_report(record):
    tmp = ".report-" + secrets.token_hex(8)
    try:
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd), "w") as f:
            rendered = json.dumps(record, sort_keys=True, allow_nan=False) + "\n"
            if len(rendered) > 512_000:
                raise SystemExit("retained report too large")
            f.write(rendered)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, "report.json", src_dir_fd=fd, dst_dir_fd=fd)
        if phase.startswith(("seal-", "final-", "cleanup-", "signal-")):
            print(hashlib.sha256(rendered.encode()).hexdigest())
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass
        os.close(fd)

if phase.startswith(("final-", "signal-", "cleanup-")):
    with os.fdopen(os.open("report.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
        sealed = f.read(512_001)
        opened = os.fstat(f.fileno())
    if (not stat.S_ISREG(opened.st_mode) or opened.st_uid != os.getuid() or opened.st_nlink != 1 or
            stat.S_IMODE(opened.st_mode) != 0o600 or len(sealed) > 512_000 or hashlib.sha256(sealed).hexdigest() != sys.argv[6]):
        raise SystemExit("retained report changed during cleanup")
    # No source is reopened after cleanup. This is the exact canonical
    # object serialized by save_report, bound to the parent-held digest.
    record = json.loads(sealed)
    if (type(record) is not dict or sealed != (json.dumps(record, sort_keys=True, allow_nan=False) + "\n").encode() or
            record.get("review") != review):
        raise SystemExit("invalid sealed review identity")
    if (record.get("schema") != "loki.enterprise-retained-report/1" or record.get("mode") != mode or
            (not phase.startswith("signal-final-") and
             (record.get("phase") != "cleanup_pending" or record.get("verdict") != "HOLD"))):
        raise SystemExit("invalid retained report")
    previous = record.pop("pending_completion", None)
    update = phase.split("-")
    if update[:2] == ["signal", "final"]:
        # A signal received during the atomic rewrite must also downgrade
        # the exact published receipt. No new source or log is read here.
        if previous is not None or record.get("phase") not in ("finished", "interrupted") or len(update) != 3:
            raise SystemExit("not a finalized report")
        update = ["signal", update[2]]
    if update[0] == "final":
        if not previous or previous.get("exit") != int(update[1]):
            raise SystemExit("retained report has no matching pending completion")
        record.update(phase=previous["phase"], exit=previous["exit"], verdict=previous["verdict"], updated_utc_ns=time.time_ns())
        if record.get("assessor") and previous.get("assessor"):
            record["assessor"].update(previous["assessor"])
    cleanup_failed = update[0] == "cleanup"
    interrupted = update[0] == "signal" or (len(update) > 2 and update[2] == "signal")
    if update[0] != "final":
        record.update(phase="interrupted" if interrupted else "finished", exit=int(update[1]), verdict="HOLD", updated_utc_ns=time.time_ns())
    if cleanup_failed:
        record["cleanup_failed"] = True
    for stage in record["legs"].values():
        if interrupted and stage["state"] in ("incomplete", "running"):
            stage["state"] = "interrupted"
    if update[0] != "final" and record.get("assessor"):
        record["assessor"].update(passed=False, verdict="HOLD", release_verdict="HOLD", post_release_evidence=False)
        if cleanup_failed and "cleanup_failed" not in record["assessor"]["blockers"]:
            record["assessor"]["blockers"].append("cleanup_failed")
    save_report(record)
    sys.exit(0)

def read(name, limit, private=False):
    try:
        path = scratch / name
        if path.resolve(strict=True) != path:
            return b""
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            opened = os.fstat(f.fileno())
            if stat.S_ISREG(opened.st_mode) and (not private or
                    (stat.S_IMODE(opened.st_mode) == 0o600 and opened.st_uid == os.getuid() and opened.st_nlink == 1)):
                data = f.read(limit + 1)
                final = os.fstat(f.fileno())
                if len(data) <= limit and (not private or
                        (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) ==
                        (final.st_dev, final.st_ino, len(data), final.st_mtime_ns, final.st_ctime_ns)):
                    return data
    except FileNotFoundError:
        pass
    return b""

def number(data):
    return int(data) if re.fullmatch(rb"[0-9]{1,20}", data.strip()) else None

def timestamp(raw):
    parts = raw.split()
    return number(parts[0]) if len(parts) == 2 else None

sealing = phase.startswith("seal-")
done = phase.isdecimal() or sealing
rc = int(phase.split("-")[-1]) if done else None
interrupted = rc in (130, 143)
legs = {}
reopened = {}
decision_markers = {}
original_writer, original_paired, original_dependency = {}, {}, {}
original_single, original_postgres = {}, {}
assessor = runpy.run_path(str(scratch / "reviewer/deploy/helm/enterprise-verdict.py"))
marker_fields = {
    "ENTERPRISE_CONTROL_DECISIONS": ("stale_refused", "unpinned_refused", "fresh_accepted"),
    "ENTERPRISE_GOAL_PATH": ("restart_committed", "roster_reviewed", "held_output_reconciled"),
    "ENTERPRISE_WRITER_REHEARSAL": (),
    "ENTERPRISE_PAIRED_REHEARSAL": (),
    "ENTERPRISE_DEPENDENCY_REHEARSAL": (),
    "ENTERPRISE_SINGLE_REHEARSAL": ("history_reopened", "scope_withdrawn"),
    "ENTERPRISE_HUB_POSTGRES": ("complete",),
    "ENTERPRISE_SHIP_PROGRAM": ("revoked_approval_held", "closed_window_held", "workspace_delivery"),
    # The assessor owns the required witness list. Only copy the named
    # booleans, never an arbitrary field supplied by a fixture.
    **{"ENTERPRISE_" + name: ("complete", *fields) for name, fields in assessor["REGISTER_CASES"].items()},
}
for name in ("rebuild", *assessor["sequence"]):
    started, finished = (read(name + suffix, 96) for suffix in (".started", ".finished"))
    start, finish = timestamp(started), timestamp(finished)
    log = read(name + ".log", 16_000_000)
    result = assessor["leg_result"](log, read(name + ".status", 12), started, finished)
    reopened[name] = result
    if name == "release-gates":
        gate_log = log
    status = result["exit"]
    fail_count = result["fail_lines"] if log else None
    skip_count = result["skip_lines"] if log else None
    legs[name] = dict(started_utc_ns=start, finished_utc_ns=finish, exit=status, fail_count=fail_count, skip_count=skip_count,
                      sha256=result["sha256"] if log else None, controls_sha256=result["controls_sha256"],
                      state="interrupted" if status in (130, 143) else
                      "finished" if status is not None else "not_started" if start is None else
                      "interrupted" if interrupted else "incomplete" if done else "running")
    if name == "release-gates" and log:
        for marker, fields in marker_fields.items():
            prefix = marker.encode() + b" "
            rows = [line.lstrip()[len(prefix):] for line in log.splitlines() if line.lstrip().startswith(prefix)]
            item = dict(count=len(rows))
            if len(rows) == 1 and len(rows[0]) <= (131072 if marker == "ENTERPRISE_WRITER_REHEARSAL" else 4096 if marker in ("ENTERPRISE_PAIRED_REHEARSAL", "ENTERPRISE_DEPENDENCY_REHEARSAL") else 2048):
                item["sha256"] = hashlib.sha256(rows[0]).hexdigest()
                try:
                    result = assessor["report"](rows[0])
                    for field in ("rc", "fail_count"):
                        value = result.get(field)
                        if type(value) is int and 0 <= value <= 100000:
                            item[field] = value
                    for field in ("interrupted", *fields):
                        value = result.get(field)
                        if type(value) is bool:
                            item[field] = value
                    if marker == "ENTERPRISE_RUNNER_MATRIX" and result.get("scope") == "synthetic_sandbox":
                        item["scope"] = "synthetic_sandbox"
                    if marker in ("ENTERPRISE_WRITER_REHEARSAL", "ENTERPRISE_PAIRED_REHEARSAL", "ENTERPRISE_DEPENDENCY_REHEARSAL"):
                        if marker == "ENTERPRISE_WRITER_REHEARSAL":
                            original_writer = result
                        elif marker == "ENTERPRISE_DEPENDENCY_REHEARSAL":
                            original_dependency = result
                        else:
                            original_paired = result
                        pin = result.get("evidence_sha256")
                        if isinstance(pin, str) and re.fullmatch("[0-9a-f]{64}", pin):
                            item["evidence_sha256"] = pin
                    if marker == "ENTERPRISE_SINGLE_REHEARSAL":
                        original_single = result
                    if marker == "ENTERPRISE_HUB_POSTGRES":
                        original_postgres = result
                except (ValueError, AttributeError):
                    pass
            decision_markers[marker] = item
sources, snapshots = {}, {}
for name in ("before", "after", "rebuilt"):
    lines = read(name, 1024).decode("ascii", errors="replace").splitlines()
    snapshots[name] = lines
    if len(lines) == 9 and re.fullmatch("[0-9a-f]{40}", lines[0]):
        ids = [line for line in lines[2:8] if re.fullmatch("(cli|hub|ui|app|app_bundle|toolchain)=[a-f0-9]{64}", line)]
        sources[name] = dict(revision=lines[0], executables=dict(line.split("=", 1) for line in ids))
evidence = {}
for name in ("handoff.json", "installation.json", "installation-link.json", "merge.json", "worker.json", "writer-audit.json",
             "linked-order.json", "linked-order.json.payment.sqlite", "outcome.json", "recheck.json", "learning.json", "cancellation.json", "serving/ready.json",
             "worker.json.claim.json", "worker.json.intent.json", "worker.json.controls.json", "worker.json.detached.json", "learning-ui.json",
             "merge-work/program-plan.json", "merge-work/program-receipt.json",
             "merge-work/program-composite/composite.json", "merge-work/program-proof.sh", "merge-work/program-outcome.json",
             "merge-work/journal/ship.jsonl", "outcome.json.journal/ship.jsonl", "merge-work/events.jsonl",
             "tenancy-install/linked-installation/readiness-probe.json"):
    raw = read(name, 64_000_000 if name.endswith(".jsonl") else 2_000_000)
    if raw:
        evidence[name] = hashlib.sha256(raw).hexdigest()
for name, limit in (("worker.json.loss.json", 64 * 1024), ("worker.json.loss.before.sqlite", 32 * 1024 * 1024),
                    ("worker.json.loss.sqlite", 32 * 1024 * 1024), ("worker.json.loss.expiry.json", 64 * 1024),
                    ("worker.json.loss.expiry.sqlite", 32 * 1024 * 1024)):
    raw = read(name, limit, private=True)
    if raw:
        evidence[name] = hashlib.sha256(raw).hexdigest()
group_raw = read("group.json", 128 * 1024, private=True)
standalone_group = assessor["standalone_group"](group_raw, read("release-gates.log", 16_000_000).decode(errors="replace"))
if group_raw:
    evidence["group.json"] = hashlib.sha256(group_raw).hexdigest()
writer_files = {"two-writers.json": read("two-writers.json", 512 * 1024, private=True)}
writer_ledger_keys = ("effect", "payment", "fulfillment", "interrupted_payment", "interrupted_fulfillment", "pending_payment", "pending_fulfillment", "before_payment", "before_fulfillment")
writer_files.update({f"two-writers.json.{role}.sqlite": read(f"two-writers.json.{role}.sqlite", 1024 * 1024, private=True)
                     for role in writer_ledger_keys})
evidence.update({name: hashlib.sha256(raw).hexdigest() for name, raw in writer_files.items() if raw})
for file, limit in (("paired-receiver.json", 512 * 1024), ("paired-receiver.json.sqlite", 1024 * 1024),
                    ("dependency-reader.json", 512 * 1024), ("dependency-reader.json.sqlite", 1024 * 1024)):
    paired_raw = read(file, limit, private=True)
    if paired_raw:
        evidence[file] = hashlib.sha256(paired_raw).hexdigest()
writer_evidence_ok = False
try:
    marker = decision_markers.get("ENTERPRISE_WRITER_REHEARSAL", {})
    files = json.loads(writer_files["two-writers.json"])["service_ledger"]["files"]
    writer_evidence_ok = (marker.get("count") == 1 and evidence["two-writers.json"] == marker["evidence_sha256"] and
                          set(files) == set(writer_ledger_keys) and
                          all(evidence[f"two-writers.json.{role}.sqlite"] == pin for role, pin in files.items()))
except (KeyError, TypeError, ValueError):
    pass
summary = None
raw = read("assessment.json", 2_000_000)
if raw:
    try:
        row = assessor["report"](raw)
        lifecycle = row["lifecycle"]
        suite_files = list((scratch / "release-evidence/suite").glob("*.txt"))
        suite_bytes = read(suite_files[0].relative_to(scratch), 16384) if len(suite_files) == 1 else b""
        suite = assessor["retained_suite"](row, suite_bytes, sources.get("before", {}).get("revision"))
        trace = lifecycle.get("trace") or {}
        trace_ids = {}
        identities = (("trace_id", 32), ("merged_commit", 40), ("request_sha256", 64), ("expectation_sha256", 64), ("matrix_sha256", 64),
                          ("access_matrix_sha256", 64),
                          ("paired_intake_sha256", 64), ("owner_start_sha256", 64), ("assignment_sha256", 64), ("hub_plan_sha256", 64), ("consent_sha256", 64),
                          ("program_sha256", 64), ("plan_sha256", 64), ("plan_revision", 64), ("plan_record_sha256", 64),
                          ("engine_receipt_sha256", 64), ("member_head", 40), ("program_composite_sha256", 64),
                          ("worker_claim_sha256", 64), ("worker_intent_sha256", 64), ("worker_controls_sha256", 64), ("detached_worker_sha256", 64),
                          ("preterminal_loss_sha256", 64), ("preterminal_before_sha256", 64), ("preterminal_after_sha256", 64),
                          ("preterminal_expiry_sha256", 64), ("preterminal_expiry_after_sha256", 64),
                          ("worker_output_sha256", 64), ("worker_result_sha256", 64), ("group_sha256", 64),
                          ("readiness_probe_sha256", 64), ("receiver_sha256", 64), ("receiver_contract_sha256", 64),
                          ("paired_sha256", 64), ("program_workspace_revision", 64), ("program_workspace_sha256", 64),
                          ("release_sha256", 64), ("serving_sha256", 64), ("prior_charge_sha256", 64), ("payment_store_sha256", 64), ("order_ref", 64),
                          ("pending_refusal_sha256", 64), ("boundary_sha256", 64), ("credit_sha256", 64))
        for key, size in identities:
            value = trace.get(key)
            if isinstance(value, str) and value != "0"*size and re.fullmatch("[a-f0-9]{%d}" % size, value):
                trace_ids[key] = value
        counts = {k: trace[k] for k in ("users_at_intake", "active_memberships", "organisations", "repositories", "teams",
                    "static_manifest_observed", "static_manifest_unread", "runnable_ready", "runnable_unread")
                  if type(trace.get(k)) is int and 0 <= trace[k] <= 300}
        # Preserve links to the scoped decision without retaining actors, request bodies or keys.
        recovery = trace.get("authenticated_recovery") or {}
        approved = {}
        for key in ("action_sha256", "evidence_sha256", "boundary_sha256", "installation_sha256", "release_sha256",
                    "order_ref", "miss", "hold", "repair", "effect", "authority_id"):
            pattern = (r"hub-recovery-[1-9][0-9]{0,18}" if key == "authority_id" else
                       r"ship-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{6}" if key in ("miss", "hold", "repair", "effect") else r"[a-f0-9]{64}")
            if isinstance(recovery.get(key), str) and re.fullmatch(pattern, recovery[key]):
                approved[key] = recovery[key]
        optional_ids = {"helm-install-profiles", "helm-hub-chart", "helm-default-install", "compose-override",
                        "runtime-store-postgres", "runtime-box-isolation", "runtime-kube-isolation", "runtime-charts",
                        "linux-tmpfs-store", "upstream-oracle-noop", "real-changesets-cli", "real-towncrier-cli",
                        "zoekt-conformance", "macos-sandbox-env-overlay", "python-venv-host", "maven-real-tool",
                        "gradle-real-tool", "dotnet-real-tool"}
        # Only the original launcher inputs can qualify a post-release handoff.
        # Reopen them while the candidate and both sets of source records exist.
        archive = dict(requested=mode == "post_release", matched=False, publication_confirmed=False)
        build_reopened = (sealing and assessor["exact"](row.get("review"), review) and
                          assessor["exact"](assessor["review_identity"](checkout, scratch, review_rev,
                                             os.environ["LOKI_EXERCISE_REVIEW"]), review) and
                          row.get("revision") == review_rev == sources.get("before", {}).get("revision") and
                          snapshots["before"] == snapshots["after"] == snapshots["rebuilt"] ==
                          row.get("source_before") == row.get("source_after") == row.get("rebuilt") and
                          assessor["candidate_build"](checkout, scratch, snapshots["before"]))
        if (build_reopened and archive["requested"] and
                assessor["retained_distribution"](row, sources, requested_revision, package_pin, receipt_pin) and
                assessor["distribution_match"](checkout, requested_revision, [
                    package_path, requested_revision, package_pin, "--distribution-receipt", receipt_path,
                    "--distribution-receipt-sha256", receipt_pin])):
            archive.update(matched=True, revision=requested_revision, package_sha256=package_pin,
                           distribution_receipt_sha256=receipt_pin)
        metrics = lifecycle.get("metrics") or {}
        elapsed = {name: metrics[name] for name in ("simulation_elapsed_ms", "admission_to_learning_ms")
                   if type(metrics.get(name)) is int and metrics[name] >= 0}
        durations = ("intake_to_owner_accept_ms", "owner_accept_to_program_open_ms", "program_open_to_plan_shown_ms",
                     "plan_shown_to_approval_ms", "plan_approval_to_owner_resume_ms", "owner_resume_to_merge_approval_ms",
                     "merge_approval_to_worker_finish_ms", "worker_finish_to_activation_ms", "activation_to_miss_ms",
                     "miss_to_hold_ms", "hold_to_correction_ms", "hold_to_observed_restoration_ms",
                     "intake_to_observed_restoration_ms")
        intervals = metrics.get("intervals") or {}
        accepted_times = {k:intervals[k] for k in durations if type(intervals.get(k)) is int and intervals[k] >= 0}
        runtime = row.get("hub_runtime") or {}
        hub_bytes = {key: runtime[key] for key in ("server.js", "pg-worker.js", "ui") if
                     isinstance(runtime.get(key), str) and re.fullmatch("[a-f0-9]{64}", runtime[key])}
        rebuilt_ui = sources.get("rebuilt", {}).get("executables", {}).get("ui")
        app = row.get("app_runtime") or {}
        tools = app.get("tools") or {}
        app_receipt = None
        if (set(tools) == {"bun", "node"} and all(
                set(tool) == {"version", "sha256"} and re.fullmatch("[a-f0-9]{64}", tool["sha256"]) and
                re.fullmatch(r"v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9a-zA-Z.+-]{1,48})?", tool["version"])
                for tool in tools.values())):
            fingerprint = hashlib.sha256(json.dumps(tools, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            server = app.get("server_sha256")
            if (app.get("scope") == "local_loopback_bundle" and app.get("image_qualified") is False and
                    app.get("toolchain_sha256") == fingerprint and re.fullmatch("[a-f0-9]{64}", server) and
                    all(sources[s]["executables"]["app_bundle"] == server and
                        sources[s]["executables"]["toolchain"] == fingerprint for s in ("before", "rebuilt", "after"))):
                app_receipt = dict(scope="local_loopback_bundle", image_qualified=False, tools=tools,
                                   server_sha256=server, toolchain_sha256=fingerprint)
        # Carry bounded totals and the digest of the exact audit that the
        # assessor read. Never retain raw worker identities or request bodies.
        writer = row.get("recovery") or {}
        regional = writer.get("regional_work") or {}
        totals = {k:regional[k] for k in ("east_jobs", "west_jobs", "leases", "completions",
                  "owner_dispatches", "unknown_operation_holds") if type(regional.get(k)) is int and 0 <= regional[k] <= 501}
        timings = {k:writer[k] for k in ("recovery_seconds", "backup_restore_seconds")
                   if type(writer.get(k)) in (int, float) and math.isfinite(writer[k]) and writer[k] >= 0}
        audit = evidence.get("writer-audit.json")
        regional_ok = (row["checks"].get("writer") is True and audit is not None and regional.get("audit_sha256") == audit and
                       len(totals) == 6 and len(timings) == 2 and regional.get("revoked_lease_refused") is True and
                       regional.get("revoked_state_unchanged") is True and regional.get("restored_region_refused") is True)
        controls_ok = decision_markers.get("ENTERPRISE_RUNNER_MATRIX", {}).get("scope") == "synthetic_sandbox" and all(
            decision_markers.get(key, {}).get("count") == 1 and decision_markers[key].get("rc") == 0 and
            decision_markers[key].get("fail_count") == 0 and decision_markers[key].get("interrupted") is False and
            all(decision_markers[key].get(field) is True for field in fields)
            for key, fields in marker_fields.items())
        group_ok = (row["checks"].get("group") is True and bool(standalone_group) and
                    row.get("standalone_group_sha256") == evidence.get("group.json") and
                    assessor["exact"](row.get("group"), standalone_group) and
                    assessor["group_proof"](standalone_group, "enterprise-01/repo-001", "github.enterprise.test"))
        expected = "SIMULATION_PASSED" if mode == "post_release" else "REHEARSAL_PASSED"
        coverage = assessor["retained_coverage"](trace)
        postgres_coverage = assessor["hub_postgres_report"](original_postgres)
        single_ok = (assessor["single_rehearsal_report"](original_single) is not None and
                     assessor["exact"](row.get("single_rehearsal"), original_single))
        postgres_ok = (postgres_coverage is not None and assessor["exact"](row.get("hub_postgres"), original_postgres))
        def reopen_coverage_input(name):
            opened = read(name, 2_000_000)
            return assessor["report"](opened) if opened and hashlib.sha256(opened).hexdigest() == evidence.get(name) else {}
        repository_coverage = assessor["retained_repository_coverage"](
            row, sources.get("before", {}).get("revision"), archive,
            reopen_coverage_input("installation-link.json"), reopen_coverage_input("merge.json"),
            reopen_coverage_input("handoff.json"), standalone_group if group_ok else {},
            original_writer if writer_evidence_ok else {}, evidence,
            reopen_coverage_input("recheck.json"), reopen_coverage_input("learning.json"),
            original_single if single_ok else None, original_paired, scratch, original_dependency) if build_reopened else None
        paired_ok = (repository_coverage is not None and row["checks"].get("paired_rehearsal") is True and
                     repository_coverage["paths"].get("paired_rehearsal") is not None)
        dependency_ok = (repository_coverage is not None and row["checks"].get("dependency_rehearsal") is True and
                         repository_coverage["paths"].get("dependency_rehearsal") is not None)
        results_ok = assessor["retained_results"](row, reopened, gate_log)
        collector_ok = (results_ok and build_reopened and coverage is not None and repository_coverage is not None and row.get("passed") is True and row.get("fixtures_passed") is True and
                  suite is not None and regional_ok and controls_ok and group_ok and single_ok and paired_ok and dependency_ok and postgres_ok and all(row["checks"].get(k.removeprefix("ENTERPRISE_").lower()) is True
                      for k in marker_fields if k != "ENTERPRISE_WRITER_REHEARSAL") and
                  row["checks"].get("supplemental_roster") is True and
                  row["checks"].get("bundle_and_runtime") is True and row["checks"].get("candidate_bound") is True and
                  row["checks"].get("inventory") is True and
                  row["checks"].get("scoped_writer_rehearsal") is True and writer_evidence_ok and
                  len(hub_bytes) == 3 and hub_bytes["ui"] == rebuilt_ui and
                  row["checks"].get("app_runtime") is True and app_receipt is not None and
                  lifecycle.get("scope") == "linked_offline_simulation" and lifecycle.get("mode") == mode and
                  lifecycle.get("verdict") == expected and lifecycle.get("release_verdict") == "HOLD" and
                  lifecycle.get("production_qualified") is False and lifecycle.get("blockers") == [] and
                  lifecycle.get("blocked_link") is None and len(trace_ids) == len(identities) and
                  trace.get("lost_finish_readback") is True and
                  trace_ids["worker_controls_sha256"] == evidence.get("worker.json.controls.json") and
                  trace_ids["detached_worker_sha256"] == evidence.get("worker.json.detached.json") and
                  trace_ids["preterminal_loss_sha256"] == evidence.get("worker.json.loss.json") and
                  trace_ids["preterminal_before_sha256"] == evidence.get("worker.json.loss.before.sqlite") and
                  trace_ids["preterminal_after_sha256"] == evidence.get("worker.json.loss.sqlite") and
                  trace_ids["preterminal_expiry_sha256"] == evidence.get("worker.json.loss.expiry.json") and
                  trace_ids["preterminal_expiry_after_sha256"] == evidence.get("worker.json.loss.expiry.sqlite") and
                  len({trace_ids["preterminal_before_sha256"], trace_ids["preterminal_after_sha256"],
                       trace_ids["preterminal_expiry_after_sha256"]}) == 3 and
                  trace_ids["preterminal_loss_sha256"] != trace_ids["preterminal_expiry_sha256"] and
                  trace_ids["worker_intent_sha256"] == evidence.get("worker.json.intent.json") and
                  counts == dict(users_at_intake=100, active_memberships=99, organisations=24, repositories=300, teams=48,
                                 static_manifest_observed=1, static_manifest_unread=299, runnable_ready=0, runnable_unread=300) and
                  len(approved) == 11 and len(elapsed) == 2 and len(accepted_times) == len(durations) and
                  accepted_times["hold_to_correction_ms"] <= accepted_times["hold_to_observed_restoration_ms"] and
                  sum(accepted_times[k] for k in durations[:10]) + accepted_times["hold_to_observed_restoration_ms"] ==
                  accepted_times["intake_to_observed_restoration_ms"] and
                  (mode != "post_release" or archive["matched"]))
        passed = rc == 0 and collector_ok
        blockers = [k for k in lifecycle["blockers"][:64]
                    if isinstance(k,str) and re.fullmatch("[a-z_][a-z0-9_-]{0,63}", k)]
        if sealing and row["checks"].get("candidate_bound") is True and not build_reopened:
            blockers.append("candidate_build_changed")
        if row.get("passed") is True and not results_ok:
            blockers.append("retained_results_unconfirmed")
        if archive["requested"] and lifecycle.get("post_release_evidence") is True and not archive["matched"]:
            blockers.append("distribution_unconfirmed")
        if row["checks"].get("scoped_writer_rehearsal") is True and not writer_evidence_ok:
            blockers.append("writer_evidence_unconfirmed")
        if row["checks"].get("paired_rehearsal") is True and not paired_ok:
            blockers.append("paired_evidence_unconfirmed")
        if row["checks"].get("dependency_rehearsal") is True and not dependency_ok:
            blockers.append("dependency_evidence_unconfirmed")
        if row["checks"].get("group") is True and not group_ok:
            blockers.append("group_evidence_unconfirmed")
        if not collector_ok and (row.get("passed") is True or not blockers):
            blockers.append("retained_assessment_unconfirmed")
        if done and rc != 0 and collector_ok:
            blockers.append("nonzero_enterprise_exit")
        failure = lifecycle.get("blocked_link")
        stage = failure.get("stage") if isinstance(failure, dict) else None
        allowed_stages = {
            "authorized_intake","retained_permission_matrix","verified_group_merge","authorized_worker",
            "committed_worker_finish","lost_finish_readback","retired_worker_readback","preterminal_worker_loss","approved_program_execution","committed_program_output",
            "serving_readback","customer_observation","pre_repair_hold","receiver_continuity","authenticated_trace",
            "hub_recovery_authority","prior_charge","retained_payment_correction","scoped_learning","hub_screen","simulation_timing",
        }
        summary = dict(scope="offline_simulation", trace=trace_ids, portfolio=counts, authenticated_recovery=approved,
            suite_receipt=suite, coverage=coverage, repository_coverage=repository_coverage, collector_confirmed=collector_ok,
            hub_postgres=postgres_coverage if postgres_ok else None,
            build_reopened=build_reopened, standalone_group_sha256=evidence["group.json"] if group_ok else None,
            blocked_stage=stage if isinstance(stage,str) and stage in allowed_stages else None,
            observation_timing=assessor["retained_timing"](lifecycle, trace_ids, accepted_times),
            writer=dict(scope="loopback", audit_sha256=audit, corroborated=regional_ok, **totals, **timings),
            hub_runtime=hub_bytes, hub_runtime_scope="loopback_sqlite_with_served_ui_and_pg_worker_file_identity",
            app_runtime=app_receipt,
            lost_finish_readback=trace.get("lost_finish_readback") is True,
            archive=archive, simulation_timing=elapsed, simulation_intervals_ms=accepted_times, optional_host_checks_outstanding=sorted(
                           set(lifecycle.get("optional_host_checks_outstanding", [])) & optional_ids),
            sha256=hashlib.sha256(raw).hexdigest(),
            verdict=expected if passed else "HOLD", release_verdict="HOLD", mode=mode,
            post_release_evidence=passed and mode == "post_release", production_qualified=False,
            passed=passed, fixtures_passed=row.get("fixtures_passed") is True,
            completed_suites=row["completed_suites"] if type(row.get("completed_suites")) is int else None,
            checks={k:v for k,v in row["checks"].items() if re.fullmatch("[a-z_][a-z0-9_]{0,47}", k) and type(v) is bool},
            blockers=blockers)
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
record = dict(schema="loki.enterprise-retained-report/1", review=review, mode=mode, verdict=summary["verdict"] if summary else "HOLD" if done else None, phase="interrupted" if interrupted else "finished" if done else "running",
              exit=rc, started_utc_ns=number(read("report.started", 32)), updated_utc_ns=time.time_ns(),
              legs=legs, sources=sources, evidence_sha256=evidence, assessor=summary, decision_markers=decision_markers,
              missing_vitest=[pin.decode("ascii") for pin in read("missing-vitest", 128).split()
                              if pin in (b"4.0.16", b"2.1.9", b"5.1.0")])
if done and summary is None:
    record["retention_blocker"] = "retained_assessment_unconfirmed" if raw else "missing_assessment"
if sealing:
    if rc == 0 and (not summary or not summary["passed"]):
        raise SystemExit("incomplete retained assessment")
    # Publish a conservative record before removing the source logs. A failed final rewrite cannot leave success.
    record["pending_completion"] = dict(phase=record["phase"], exit=rc, verdict=record["verdict"],
        assessor={k: summary[k] for k in ("verdict", "release_verdict", "passed", "post_release_evidence")} if summary else None)
    record.update(phase="cleanup_pending", exit=rc or 1, verdict="HOLD")
    if summary:
        summary.update(passed=False, verdict="HOLD", release_verdict="HOLD", post_release_evidence=False)
save_report(record)
REPORT
    }
    finish_enterprise() {
        local rc="$1" late_signal=0 interrupted=0 cleanup_failed=0 report_failed=0 rejected=0 update sealed="" finalized=""
        case "$rc" in 130|143) interrupted=1 ;; esac
        trap 'late_signal=130' INT
        trap 'late_signal=143' TERM
        if [ "$report_open" = 1 ]; then
            if ! sealed="$(export_report "seal-$rc")"; then
                rejected=1
                echo "FAIL local enterprise: could not stage retained report" >&2
                [ "$rc" != 0 ] || rc=1
                sealed="$(export_report "seal-$rc")" || report_failed=1
            fi
        fi
        if ! loki_run_tmp_cleanup; then
            cleanup_failed=1
            [ "$rc" != 0 ] || rc=1
            echo "FAIL local enterprise: run-owned scratch cleanup failed" >&2
        fi
        if [ "$late_signal" != 0 ]; then
            interrupted=1
            [ "$rc" != 0 ] || rc="$late_signal"
        fi
        if [ "$report_open" = 1 ] && [ "$report_failed" = 0 ]; then
            if [ "$cleanup_failed" = 1 ]; then
                update="cleanup-$rc"
                [ "$interrupted" = 0 ] || update="$update-signal"
                if ! finalized="$(export_report "$update" "$sealed")"; then
                    echo "FAIL local enterprise: could not mark retained report cleanup failure" >&2
                    report_failed=1
                fi
            elif [ "$late_signal" != 0 ]; then
                if ! finalized="$(export_report "signal-$rc" "$sealed")"; then
                    echo "FAIL local enterprise: could not mark retained report interrupted" >&2
                    report_failed=1
                fi
            elif ! finalized="$(trap '' INT TERM; export_report "final-$rc" "$sealed")"; then
                echo "FAIL local enterprise: could not complete retained report" >&2
                report_failed=1
                [ "$rc" != 0 ] || rc=1
            fi
        fi
        # Settle any signal the shell deferred while the final file was
        # replaced. No further work is interruptible past this commit point.
        trap '' INT TERM
        if [ "$late_signal" != 0 ]; then
            interrupted=1
            [ "$rc" != 0 ] || rc="$late_signal"
            if [ -n "$finalized" ]; then
                if ! finalized="$(export_report "signal-final-$rc" "$finalized")"; then
                    echo "FAIL local enterprise: could not mark the finalized receipt interrupted" >&2
                    report_failed=1
                fi
            fi
        fi
        if [ -n "$finalized" ] && [ "$report_failed" = 0 ]; then
            echo "Retained report SHA256 $finalized" >&2
        fi
        if [ "$interrupted" = 1 ] || [ "$cleanup_failed" = 1 ] || [ "$late_signal" != 0 ] || [ "$report_failed" = 1 ] || [ "$rejected" = 1 ]; then
            printf '{"verdict":"HOLD","passed":false,"interrupted":%s,"cleanup_failed":%s,"retention_failed":%s}\n' \
                "$( [ "$interrupted$late_signal" = 00 ] && printf false || printf true )" \
                "$( [ "$cleanup_failed" = 1 ] && printf true || printf false )" \
                "$( [ "$rejected$report_failed" = 00 ] && printf false || printf true )"
        elif [ -n "${assessment_output:-}" ]; then
            printf '%s\n' "$assessment_output"
        fi
        exit "$rc"
    }
    trap 'finish_enterprise "$?"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    review_seal="$(review_copy stage)" || exit 2
    readonly review_seal
    readonly revision="${review_seal%%:*}"
    readonly reviewer="$scratch/reviewer/deploy/helm/enterprise-verdict.py"
    export_report init || exit 2
    [ -z "$report_dir" ] || report_open=1
    mkdir -m 700 "$scratch"/{bin,home,tmp} || exit 2
    # Report all missing prerequisites together. Do not install anything or
    # infer a database endpoint from the caller's environment.
    missing=()
    . "$ROOT/tests/min/lib.sh" --postgres-resolver-only || exit 2
    if postgres_bin="$(_min_postgres_bin enterprise)"; then
        export PATH="$postgres_bin:$PATH"
    else
        missing+=("complete PostgreSQL installation (postgres, initdb, pg_ctl, psql, pg_basebackup, pg_dump, pg_restore)")
    fi
    for exe in bun node npm python3 git curl redis-server redis-cli \
        tar jq openssl perl ruby go cargo shasum; do
        type -P "$exe" >/dev/null 2>&1 || missing+=("$exe")
    done
    if [ "${#missing[@]}" -ne 0 ]; then
        printf 'FAIL local enterprise: missing prerequisite: %s\n' "${missing[@]}" >&2
        exit 2
    fi
    for path in loki-ts/dist/loki.js loki-ts/node_modules packages/control-plane/node_modules \
        packages/control-plane/ui/node_modules packages/control-plane/dist/server.js packages/control-plane/dist/pg-worker.js packages/control-plane/ui/dist/index.html packages/github-app/src/server.ts; do
        [ -e "$path" ] || { echo "FAIL local enterprise: missing $path" >&2; exit 2; }
    done
    if [ ! -d packages/github-app/node_modules ]; then
        echo "FAIL local enterprise: missing packages/github-app/node_modules" >&2
        exit 2
    fi
    if [ -n "$(find loki-ts/src loki-ts/scripts loki-ts/data VERSION -type f -newer loki-ts/dist/loki.js -print -quit)" ]; then
        echo "FAIL local enterprise: build loki-ts/dist for this checkout before rehearsing" >&2
        exit 2
    fi
    for exe in gh kubectl docker docker-compose podman wget claude codex gemini opencode; do
        printf '%s\n' '#!/bin/sh' 'exit 125' > "$scratch/bin/$exe" || exit 2
    done
    for exe in bun npm; do
        real="$(type -P "$exe")"
        {
            printf '%s\n' '#!/usr/bin/env bash' 'case "${1:-}" in install|i|add|ci|update|upgrade|exec|x) exit 125 ;; esac'
            printf 'exec %q "$@"\n' "$real"
        } > "$scratch/bin/$exe" || exit 2
    done
    {
        printf '%s\n' '#!/usr/bin/env bash' 'local_url=0' 'for arg in "$@"; do' \
            '  if [[ "$arg" =~ ^http://(127\.0\.0\.1|localhost):[0-9]{1,5}(/[^[:space:]]*)?$ ]]; then local_url=1' \
            '  elif [[ "$arg" = *://* ]]; then exit 125; fi' \
            'done' '[ "$local_url" = 1 ] || exit 125'
        printf 'exec %q "$@"\n' "$(type -P curl)"
    } > "$scratch/bin/curl" || exit 2
    chmod 700 "$scratch/bin/"* || exit 2
    clean=(env -i PATH="$scratch/bin:$PATH" HOME="$scratch/home" TMPDIR="$scratch/tmp" LC_ALL=C \
        CI=true GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file BUN_INSTALL_AUTO=disable npm_config_offline=true PIP_NO_INDEX=1 \
        LOKI_TELEMETRY_DISABLED=true DO_NOT_TRACK=1 LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 LOKI_DASHBOARD=false \
        HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 \
        NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1)
    # Record the executables behind any shims. The npm packer and the App
    # Dockerfile pin different Bun releases. Neither is inferred from this host.
    bun_exe="$("${clean[@]}" bun --no-install --no-env-file -e 'console.log(process.execPath)')" &&
        node_exe="$("${clean[@]}" node -p process.execPath)" || exit 2
    [[ "$bun_exe" = /* && "$node_exe" = /* ]] || exit 2
    bun_version="$("${clean[@]}" "$bun_exe" --version)" && node_version="$("${clean[@]}" "$node_exe" --version)" || exit 2
    clean+=(LOKI_EXERCISE_BUN_EXE="$bun_exe" LOKI_EXERCISE_BUN_VERSION="$bun_version"
            LOKI_EXERCISE_NODE_EXE="$node_exe" LOKI_EXERCISE_NODE_VERSION="$node_version")
    mkdir -m 700 "$scratch/real-vitest" || exit 2
    : > "$scratch/missing-vitest" || exit 2
    for pin in 4.0.16 2.1.9 5.1.0; do
        mkdir -m 700 "$scratch/real-vitest/$pin" || exit 2
        # Match the compiler profile that scope-and-fix will actually use.
        compiler=()
        if [ "$pin" = 5.1.0 ]; then compiler=("$ROOT/loki-ts/node_modules/typescript"); fi
        if [ -z "$vitest_root" ] ||
            ! "${clean[@]}" RV_PREINSTALLED_ROOT="$vitest_root" bash tests/min/run-safety.sh --stage-fixture-node-modules \
                "$pin" "$scratch/real-vitest/$pin/node_modules" vitest "$pin" vitest ${compiler[@]+"${compiler[@]}"} > "$scratch/vitest-$pin.log" 2>&1; then
            printf '%s\n' "$pin" >> "$scratch/missing-vitest" || exit 2
            printf 'FAIL local enterprise: missing or unusable preinstalled Vitest %s in RV_PREINSTALLED_ROOT\n' "$pin" >&2
            if [ "$pin" = 5.1.0 ]; then echo "  This profile also requires the checkout's TypeScript 5.9.3." >&2; fi
        fi
    done
    [ ! -s "$scratch/missing-vitest" ] || exit 2
    "${clean[@]}" python3 -IB -c 'import pytest' >/dev/null 2>&1 ||
        { echo "FAIL local enterprise: isolated python3 requires preinstalled pytest" >&2; exit 2; }
    clean+=(RV_PREINSTALLED_ROOT="$scratch/real-vitest")
    if [ -z "$browser" ]; then
        for candidate in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser; do
            if [ -x "$candidate" ]; then browser="$candidate"; break; fi
        done
    fi
    [ -n "$browser" ] && [ -f "$browser" ] && [ -x "$browser" ] ||
        { echo "FAIL local enterprise: set LOKI_UI_BROWSER to an existing executable Chromium browser" >&2; exit 2; }
    browser="$(cd "$(dirname "$browser")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$browser")")" || exit 2
    browser_version="$("${clean[@]}" "$browser" --version 2>/dev/null)" ||
        { echo "FAIL local enterprise: Chromium browser version could not be read" >&2; exit 2; }
    [[ "$browser_version" =~ (Chrome|Chromium)[[:space:]][0-9] ]] ||
        { echo "FAIL local enterprise: LOKI_UI_BROWSER did not identify a Chromium browser" >&2; exit 2; }
    clean+=(LOKI_UI_BROWSER="$browser")
    bundle_app() {
        local out="$1/packages/github-app/dist/server.js"
        mkdir -p "$(dirname "$out")" && [ ! -e "$out" ] && [ ! -L "$out" ] &&
            (cd packages/github-app && "${clean[@]}" "$bun_exe" build src/server.ts --target=bun --outfile "$out" --no-env-file) &&
            [ -s "$out" ]
    }
    snapshot() {
        review_copy check &&
        "${clean[@]}" git --no-replace-objects rev-parse HEAD &&
        "${clean[@]}" git diff --no-ext-diff --binary HEAD | shasum -a 256 &&
        "${clean[@]}" python3 -IB "$reviewer" --build-identity "$1" &&
        "${clean[@]}" git ls-files --others --exclude-standard -z |
            python3 -IB -c 'import hashlib,os,sys; paths=sys.stdin.buffer.read().split(b"\0"); print(hashlib.sha256(b"\0".join(p+b"="+(os.readlink(p) if os.path.islink(p) else hashlib.sha256(open(p,"rb").read()).digest()) for p in paths if p)).hexdigest())'
    }
    [ "$("${clean[@]}" git --no-replace-objects rev-parse HEAD)" = "$revision" ] || exit 2
    if [ -n "$archive" ]; then
        review_copy check || exit 2
        "${clean[@]}" python3 -IB "$reviewer" --compare-package \
            "$revision" "$archive" "$release_rev" "$release_hash" "${distribution_args[@]}" || exit 2
    fi
    rebuild() {
        local checkout="$scratch/rebuild" dirty
        dirty="$("${clean[@]}" git status --porcelain --untracked-files=all)" || return 1
        [ -z "$dirty" ] || {
            echo "Clean executable provenance needs an unchanged tracked checkout."
            return 1
        }
        # The primary checkout stays untouched, including any pre-existing dist.
        bundle_app "$scratch/primary" && snapshot "$scratch/primary" > "$scratch/before" &&
            [ "$(head -1 "$scratch/before")" = "$revision" ] || return 1
        "${clean[@]}" git -c core.hooksPath=/dev/null clone --quiet --local --no-hardlinks --no-checkout -- "$ROOT" "$checkout" &&
            "${clean[@]}" git -C "$checkout" -c core.hooksPath=/dev/null checkout --quiet --detach "$revision" || return 1
        "${clean[@]}" bash "$checkout/tests/min/docker-and-zip-sources.sh" --stage-offline-deps "$ROOT" "$checkout" \
            loki-ts packages/control-plane packages/control-plane/ui packages/github-app || return 1
        (cd "$checkout/loki-ts" && "${clean[@]}" bun --no-install --no-env-file run build) &&
            (cd "$checkout/packages/control-plane" && "${clean[@]}" bun --no-install --no-env-file run build:server) &&
            (cd "$checkout/packages/control-plane/ui" && "${clean[@]}" bun --no-install --no-env-file run build) &&
            (cd "$checkout" && bundle_app "$checkout") &&
            (cd "$checkout" && snapshot "$checkout") > "$scratch/rebuilt.partial" || return 1
        mv "$scratch/rebuilt.partial" "$scratch/rebuilt"
    }
    stamp() { "${clean[@]}" python3 -IB -c 'import time; print(time.time_ns(), time.monotonic_ns())'; }
    stamp > "$scratch/rebuild.started" || exit 2
    export_report progress || exit 2
    rebuild_status=0
    rebuild > "$scratch/rebuild.log" 2>&1 || rebuild_status=$?
    stamp > "$scratch/rebuild.finished" || exit 2
    printf '%s\n' "$rebuild_status" > "$scratch/rebuild.status" || exit 2
    export_report progress || exit 2
    if [ "$rebuild_status" != 0 ] || ! cmp -s "$scratch/before" "$scratch/rebuilt"; then
        echo "FAIL local enterprise: clean rebuild did not reproduce the candidate executable identity"
        cat "$scratch/rebuild.log"
        if [ -f "$scratch/rebuilt" ]; then diff -u "$scratch/before" "$scratch/rebuilt" || true; fi
        exit 1
    fi
    # Every linked leg runs in the same detached checkout. Never let a
    # later installation or observation fall back to a package manager.
    clean+=(LOKI_OFFLINE_DEPENDENCIES_ROOT="$scratch/rebuild")
    "${clean[@]}" bash scripts/local-ci.sh --list > "$scratch/expected" || exit 2
    printf 'Local enterprise rehearsal | revision %s | jobs %s | recovery budget %ss\n' "$revision" "$jobs" "$recovery"
    # Each leg has its own exit record. A downstream stage only starts if its
    # prerequisite actually finished. The assessor still reports absent legs.
    run_leg() {
        local name="$1" rc=0
        local -a statuses
        shift
        stamp > "$scratch/$name.started" || exit 2
        export_report progress || exit 2
        printf 'START %s %s\n' "$name" "$(date -u +%FT%TZ)"
        (cd "$scratch/rebuild" && "${clean[@]}" "$@") 2>&1 | tee "$scratch/$name.log"
        statuses=("${PIPESTATUS[@]}")
        rc="${statuses[0]}"
        [ "${statuses[1]}" = 0 ] || rc=125
        stamp > "$scratch/$name.finished" || exit 2
        printf '%s\n' "$rc" > "$scratch/$name.status" || exit 2
        export_report progress || exit 2
        if [ "$rc" = 0 ]; then printf 'PASS %s\n' "$name"; else printf 'FAIL %s (exit %s)\n' "$name" "$rc"; fi
        return "$rc"
    }
    # The permission matrix creates the Hub that serves the linked request.
    mkdir -m 700 "$scratch/tenancy-install" || exit 2
    portfolio="$scratch/tenancy-install/linked-installation"
    run_leg release-gates env LOKI_ENTERPRISE_SIMULATION=1 LOCAL_CI_REPORT_SKIPS=1 LOKI_RELEASE_EVIDENCE_DIR="$scratch/release-evidence" \
        LOKI_ENTERPRISE_PORTFOLIO_DIR="$portfolio" LOKI_ENTERPRISE_WRITER_EVIDENCE="$scratch/two-writers.json" \
        LOKI_ENTERPRISE_PAIRED_EVIDENCE="$scratch/paired-receiver.json" \
        LOKI_ENTERPRISE_DEPENDENCY_EVIDENCE="$scratch/dependency-reader.json" \
        LOKI_ENTERPRISE_INSTALLATION_REPORT="$scratch/installation.json" LOKI_ENTERPRISE_GROUP_REPORT="$scratch/group.json" \
        LOKI_ENTERPRISE_LINK_REPORT="$scratch/handoff.json" bash scripts/local-ci.sh --enterprise-supplement
    gate_rc=$?
    admitted="$scratch/installation-link.json"
    # Dedicated, one-run synthetic trust anchors. Never inherit customer keys.
    mkdir -m 700 "$scratch/keys" || exit 2
    make_pins() {
        "${clean[@]}" node - "$scratch/keys" "$@" <<'KEYS' || exit 2
const {generateKeyPairSync,createHash}=require("node:crypto");
const {writeFileSync}=require("node:fs");
const save=(name,data)=>writeFileSync(process.argv[2]+"/"+name,data,{flag:"wx",mode:0o600});
for(const name of process.argv.slice(3)) {
    const {privateKey,publicKey}=generateKeyPairSync("ed25519");
    save(name+".pem",privateKey.export({type:"pkcs8",format:"pem"}));
    const pem=publicKey.export({type:"spki",format:"pem"});
    save(name+".pub",pem);
    save(name+".pin",name!=="observer" ? createHash("sha256").update(pem).digest("hex")
      : Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("hex"));
}
KEYS
    }
    # Freeze the public observation policy before intake. The worker only
    # receives its public identifier. The observer key is used in its own leg.
    make_pins worker program observer
    worker_pin="$(cat "$scratch/keys/worker.pin")" || exit 2
    program_pin="$(cat "$scratch/keys/program.pin")" || exit 2
    observer_pin="$(cat "$scratch/keys/observer.pin")" || exit 2
    trusted_pins=""
    worker_env=(LOKI_ENTERPRISE_WORKER_REPORT="$scratch/worker.json" LOKI_ENTERPRISE_WORKER_TRUST_SHA256="$worker_pin")
    if [ "$gate_rc" = 0 ] && run_leg installation env LOKI_ENTERPRISE_SIMULATION=1 \
        LOKI_ENTERPRISE_OBSERVER_PIN="$observer_pin" LOKI_ENTERPRISE_PORTFOLIO_DIR="$portfolio" \
        LOKI_ENTERPRISE_INSTALLATION_INPUT="$scratch/installation.json" LOKI_ENTERPRISE_INSTALLATION_LINK="$admitted" \
        bun --no-install --no-env-file tests/min/fixtures/control-tenancy.ts "$scratch/rebuild" "$scratch/tenancy-install" &&
        run_leg merge env "${worker_env[@]}" LOKI_ENTERPRISE_SIMULATION=1 LOKI_ENTERPRISE_WORKER_KEY_FILE="$scratch/keys/worker.pem" \
            LOKI_ENTERPRISE_PROGRAM_KEY_FILE="$scratch/keys/program.pem" LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256="$program_pin" \
            LOKI_ENTERPRISE_INSTALLATION_INPUT="$admitted" LOKI_ENTERPRISE_MERGE_REPORT="$scratch/merge.json" LOKI_ENTERPRISE_MERGE_WORK="$scratch/merge-work" \
            bun --no-install --no-env-file tests/min/fixtures/control-tenancy.ts "$scratch/rebuild" "$scratch/tenancy-install" &&
        # The worker has exited. The owner can observe the existing commit
        # from the same Hub store without the worker or program signing keys.
        rm -f -- "$scratch/keys/worker.pem" "$scratch/keys/program.pem" &&
        mkdir -m 700 "$scratch/retired-worker-home" &&
        run_leg worker-readback env "${worker_env[@]}" LOKI_ENTERPRISE_SIMULATION=1 HOME="$scratch/retired-worker-home" \
            LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256="$program_pin" LOKI_ENTERPRISE_INSTALLATION_INPUT="$admitted" \
            bun --no-install --no-env-file tests/min/fixtures/control-tenancy.ts "$scratch/rebuild" "$scratch/tenancy-install" \
                --reopen-detached-pair committed; then
        make_pins journal
        journal_pin="$(cat "$scratch/keys/journal.pin")" || exit 2
        trusted_pins="$worker_pin:$journal_pin:$observer_pin:$program_pin"
        linked_env=(LOKI_ENTERPRISE_SIMULATION=1 LOKI_ENTERPRISE_INSTALLATION_INPUT="$admitted" LOKI_ENTERPRISE_MERGE_INPUT="$scratch/merge.json"
            LOKI_ENTERPRISE_LINKED_ORDER_REPORT="$scratch/linked-order.json" LOKI_ENTERPRISE_OUTCOME_REPORT="$scratch/outcome.json"
            LOKI_ENTERPRISE_TRUST_SHA256="$journal_pin" LOKI_ENTERPRISE_OBSERVER_PIN="$observer_pin"
            LOKI_ENTERPRISE_SERVING_INPUT="$scratch/serving/ready.json" LOKI_ENTERPRISE_WORKER_TRUST_SHA256="$worker_pin"
            LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256="$program_pin"
            LOKI_ENTERPRISE_RECHECK_REPORT="$scratch/recheck.json")
        # Fixed paths, no eval or shell variables derived from an evidence file.
        if run_leg cancellation env "${linked_env[@]}" LOKI_ENTERPRISE_CANCELLATION_REPORT="$scratch/cancellation.json" \
            LOKI_ENTERPRISE_JOURNAL_KEY_FILE="$scratch/keys/journal.pem" LOKI_ENTERPRISE_OBSERVER_KEY_FILE="$scratch/keys/observer.pem" \
            python3 -IB - "$scratch" <<'ORDER'
import hashlib, json, os, pathlib, signal, subprocess, sys, time
root = pathlib.Path(sys.argv[1])
admission = json.loads((root / "installation-link.json").read_bytes())
merge = json.loads((root / "merge.json").read_bytes())
for field in ("request_sha256", "trace_id", "invocation_id"):
    os.environ["LOKI_ENTERPRISE_" + field.upper()] = admission[field]
for name, prefix, stem in (("baseline_artifact", "BASE_", "baseline-order-policy"), ("artifact", "", "merged-order-policy")):
    item = merge[name]
    for suffix, key, sha in ((".tar", "archive", "archive_sha256"), (".mjs", "policy_path", "policy_sha256")):
        path = root / "merge-work" / (stem + suffix)
        if item[key] != str(path) or path.resolve(strict=True) != path or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != item[sha]:
            raise ValueError("order artifact changed")
    for variable, key in (("POLICY", "policy_path"), ("SHA256", "policy_sha256"), ("HEAD", "commit")):
        os.environ["LOKI_ENTERPRISE_CUSTOMER_" + prefix + variable] = item[key]
# Own the exact foreground child until both windows have been measured.
# The serving process never receives observer or journal key locations.
service_env = {k:v for k,v in os.environ.items() if not k.startswith("LOKI_ENTERPRISE_")}
service_env.update(LOKI_ENTERPRISE_SIMULATION="1", LOKI_ENTERPRISE_WORKER_TRUST_SHA256=os.environ["LOKI_ENTERPRISE_WORKER_TRUST_SHA256"])
service_env["LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256"] = os.environ["LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256"]
def interrupted(signum, frame):
    raise SystemExit(128+signum)
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
def finish(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
server = subprocess.Popen(["bun", "--no-install", "--no-env-file", "tests/min/fixtures/verify-pr-group.ts",
                           "--serve-linked", str(root)], env=service_env, stdin=subprocess.DEVNULL)
try:
    deadline = time.monotonic() + 45
    while not (root / "serving/ready.json").is_file():
        if server.poll() is not None or time.monotonic() >= deadline:
            raise SystemExit("FAIL serving identity unavailable")
        time.sleep(0.05)
    job = subprocess.Popen(["bash", "tests/min/workspace.sh", "--cancellation", "--broker"], stdin=subprocess.DEVNULL)
    try:
        rc = job.wait()
    finally:
        finish(job)
    if server.poll() is not None:
        raise SystemExit("FAIL serving stopped before customer readback")
finally:
    finish(server)
if server.returncode != 0:
    raise SystemExit("FAIL serving did not close cleanly")
sys.exit(rc if rc >= 0 else 128-rc)
ORDER
        then
            rm -f -- "$scratch/keys/journal.pem" "$scratch/keys/observer.pem" || exit 2
            if run_leg outcome env "${linked_env[@]}" bash tests/min/workspace.sh --reopen-linked; then
                run_leg learning env "${linked_env[@]}" "${worker_env[@]}" \
                    LOKI_ENTERPRISE_LEARNING_UI_REPORT="$scratch/learning-ui.json" LOKI_UI_DIST="$scratch/rebuild/packages/control-plane/ui/dist" \
                    LOKI_ENTERPRISE_LEARNING_REPORT="$scratch/learning.json" LOKI_ENTERPRISE_LEARNING_PUBLIC_KEY="$scratch/keys/journal.pub" \
                    bun --no-install --no-env-file tests/min/fixtures/control-tenancy.ts "$scratch/rebuild" "$scratch/tenancy-install"
            fi
        fi
    else
        # Preserve independent diagnostics even when no request can be admitted.
        run_leg cancellation env LOKI_ENTERPRISE_CANCELLATION_REPORT="$scratch/cancellation.json" bash tests/min/workspace.sh --cancellation --broker
    fi
    run_leg writer-recovery python3 -IB deploy/helm/exercise-postgres.py --jobs "$jobs" --recovery-seconds "$recovery" \
        --audit-file "$scratch/writer-audit.json"
    snapshot "$scratch/primary" > "$scratch/after" || exit 2
    set -- "$scratch" "$jobs" "$recovery" "$mode"
    if [ -n "$archive" ]; then set -- "$@" "$archive" "$release_rev" "$release_hash" "${distribution_args[@]}"; fi
    review_copy check || exit 2
    "${clean[@]}" LOKI_EXERCISE_PINS="$trusted_pins" LOKI_EXERCISE_REVIEW="$review_seal" \
        python3 -IB "$reviewer" "$@" > "$scratch/assessment.json"
    verdict_rc=$?
    review_copy check || exit 2
    assessment_output="$(cat "$scratch/assessment.json")" || exit 2
    exit "$verdict_rc"
fi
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
    if [ "$keep" = 1 ]; then echo "left in place: namespace $ns (kubectl --context $context delete namespace $ns)"; else kubectl --context "$context" delete namespace "$ns" --wait=false >/dev/null || echo "exercise: namespace $ns was not deleted: kubectl --context $context delete namespace $ns" >&2; fi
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
workers() { # "?" when the cluster did not answer: not knowing is not none
    local out
    out="$(K get pods -l app.kubernetes.io/component=worker --field-selector=status.phase=Running --no-headers 2>/dev/null)" || { echo '?'; return 1; }
    grep -c . <<< "$out"
}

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
        elif [ -z "$before" ] || [ -z "$after" ] || [ "$before" = "$after" ]; then fail "data: the Hub's pod was not shown to be replaced, so this shows nothing"
        elif ! [ "$(workers)" -ge 1 ] 2>/dev/null; then fail "data: the record was kept and no worker pod runs after the upgrade"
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
            [ "$n" = "?" ] || [ "$n" -le "$most" ] || most="$n"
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
