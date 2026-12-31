"""Assess offline receipts separately from their producers. No external operations."""
import datetime, hashlib, json, math, os, pathlib, re, sqlite3, stat, subprocess, sys
from contextlib import contextmanager

def tree_identity(checkout, folder, extra=()):
    directory = checkout / folder
    entries = list(directory.rglob("*"))
    if directory.is_symlink() or any(path.is_symlink() for path in entries):
        raise ValueError("linked build artifact")
    paths = sorted(path for path in entries if path.is_file())
    if not paths:
        raise ValueError("missing executable files")
    paths.extend(extra)
    digest = hashlib.sha256()
    for path in paths:
        relative = path.relative_to(checkout)
        if path.resolve(strict=True) != checkout.resolve(strict=True) / relative:
            raise ValueError("unexpected linked artifact")
        digest.update(str(relative).encode() + b"\0" + hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def local_toolchain():
    # The clean launcher resolves both executables before adding its offline
    # wrappers. Hash the binary, not the wrapper, without retaining host paths.
    tools = {}
    for name in ("bun", "node"):
        key = "LOKI_EXERCISE_" + name.upper()
        path = pathlib.Path(os.environ.get(key + "_EXE", ""))
        version = os.environ.get(key + "_VERSION", "")
        if (not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK)
                or not re.fullmatch(r"v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9a-zA-Z.+-]{1,48})?", version)):
            raise ValueError("unidentified local build tool")
        identity = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                identity.update(chunk)
        tools[name] = dict(version=version, sha256=identity.hexdigest())
    return tools


def app_bundle_identity(root):
    path = root / "packages/github-app/dist/server.js"
    if path.resolve(strict=True) != path or not path.is_file() or not path.stat().st_size:
        raise ValueError("missing or linked App bundle")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def toolchain_digest(tools):
    return hashlib.sha256(json.dumps(tools, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def build_identity(checkout, bundle_root=None):
    # Keep App source, manifest and lock independently of the local bundle.
    groups = {"cli": "loki-ts/dist", "hub": "packages/control-plane/dist",
              "ui": "packages/control-plane/ui/dist", "app": "packages/github-app/src"}
    for name, folder in groups.items():
        extra = [checkout / "packages/github-app" / file for file in ("package.json", "bun.lock")] if name == "app" else ()
        yield name + "=" + tree_identity(checkout, folder, extra)
    if bundle_root is not None:
        yield "app_bundle=" + app_bundle_identity(bundle_root)
        yield "toolchain=" + toolchain_digest(local_toolchain())


if __name__ == "__main__" and sys.argv[1:2] == ["--build-identity"] and len(sys.argv) in (2, 3):
    print(*build_identity(pathlib.Path.cwd(), pathlib.Path(sys.argv[2]) if len(sys.argv) == 3 else None), sep="\n")
    sys.exit(0)


def content(path):
    try:
        return path.read_bytes() if path.is_file() and not path.is_symlink() else b""
    except OSError:
        return b""


def lines(path):
    return content(path).decode(errors="replace").splitlines()


def unique(fields):
    row = dict(fields)
    if len(fields) != len(row):
        raise ValueError("duplicate receipt key")
    return row


def finite(value):
    n = float(value)
    if not math.isfinite(n):
        raise ValueError("nonfinite number in receipt")
    return n


def report(raw):
    try:
        value = json.loads(raw, object_pairs_hook=unique, parse_float=finite, parse_constant=finite)
        return value if isinstance(value, dict) else {}
    except (ValueError, RecursionError):
        return {}


def digest(value, size=64):
    return isinstance(value, str) and bool(re.fullmatch("[0-9a-f]{%d}" % size, value)) and value != "0" * size


def app_runtime_proof(root, app, before, rebuilt, after):
    """Bind both loopback starts to the checked bundle and local tools."""
    try:
        runtime = app["runtime"]
        tools = runtime["tools"]
        if set(tools) != {"bun", "node"} or any(set(t) != {"version", "sha256"} or not digest(t["sha256"]) or
                not re.fullmatch(r"v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9a-zA-Z.+-]{1,48})?", t["version"])
                for t in tools.values()):
            return None
        bundle = app_bundle_identity(root / "rebuild")
        pin = toolchain_digest(tools)
        expected = dict(before=bundle, check=bundle, first=bundle, restart=bundle, after=bundle, tools=tools)
        if (app_bundle_identity(root / "primary") != bundle or runtime != expected or
                any(rows[6:8] != ["app_bundle=" + bundle, "toolchain=" + pin] for rows in (before, rebuilt, after))):
            return None
        return dict(scope="local_loopback_bundle", image_qualified=False, server_sha256=bundle,
                    toolchain_sha256=pin, tools=tools)
    except (OSError, ValueError, RuntimeError, TypeError, AttributeError, KeyError):
        return None


def hub_runtime_proof(checkout, log):
    """Reopen the actual clean build. Matching claims alone carry no credit."""
    marks = [line for line in log.splitlines() if line.lstrip().startswith("ENTERPRISE_OFFLINE")]
    prefix = "ENTERPRISE_OFFLINE hub-candidate "
    if len(marks) != 3 or marks[:2] != ["ENTERPRISE_OFFLINE hub-bundle", "ENTERPRISE_OFFLINE hub-runtime"] or \
            not marks[2].startswith(prefix):
        return None
    try:
        expected = {}
        for name in ("server.js", "pg-worker.js"):
            rel = pathlib.Path("packages/control-plane/dist") / name
            path = checkout / rel
            data = content(path)
            if not data or path.resolve(strict=True) != checkout.resolve(strict=True) / rel:
                return None
            expected[name] = hashlib.sha256(data).hexdigest()
        if not content(checkout / "packages/control-plane/ui/dist/index.html"):
            return None
        expected["ui"] = tree_identity(checkout, "packages/control-plane/ui/dist")
        claim = report(marks[2][len(prefix):])
        return expected if claim == {"before": expected, "after": expected} else None
    except (OSError, ValueError, RuntimeError):
        return None


# These fixture witnesses supplement the separate group, queue, payment and
# cancellation readbacks. A passing suite or a held PR cannot replace one.
REGISTER_CASES = {
    "RUNNER_MATRIX": ("roster", "finished", "unsupported_go", "unsupported_maven", "unsupported_gradle", "unsupported_dotnet",
                      *(runner + "_" + case for runner in ("bun", "jest", "pytest", "vitest")
                        for case in ("blocked", "empty", "correct_base", "correct", "wrong_base", "wrong", "missing_base", "missing"))),
    "MERGE_WITHDRAWAL": ("j20", "reviews", "permission", "head", "target", "lost_reply"),
    "QUEUE_ADVICE": ("retired_revision",),
    "PAIRED_GOAL_PATH": ("worker_reopened", "owner_settled", "planning_closed", "cli_replay_guards", "operator_review", "requester_scope", "primary_review", "signed_recovery"),
    "RECEIVER_CLI_PLAN": ("receiver_sealed",),
    "QUEUE_RECOVERY": ("lost_enqueue", "signed_entry", "two_restarts", "unconfirmed_final", "withdrawn_both", "late_success", "signed_removal"),
    "SCHEMA_WRITE_AUTHORITY": ("prewrite_holds", "prefix_held", "single_use_move", "uncertain_commit_held", "direct_reversal_readback", "automatic_reversal_readback"),
    "SCHEMA_RETIREMENT": ("sealed_drain_reversal", "delayed_held", "missing_held", "retirement_applied", "old_reader_restored"),
    "ROLLOUT_OWNERSHIP": ("t6", "t8", "replica_scale", "sidecar_no_patch"),
    "GITOPS_MOVE": ("operator_confirmation", "late_authority", "interrupted_acceptance", "unknown_push", "controller_observation"),
    "GITOPS_RETRY": ("lost_reply", "branch_change", "reauthorized", "same_destination"),
    "HOSTED_PAYMENTS": ("p50", "p51", "swapped_two_failed", "expired_refused", "unsettled_held", "partial_unknown", "duplicate_outstanding"),
    "FEEDBACK": ("redacted_example", "approved_followup", "duplicate_redacted", "rejected_no_run", "approved_incident"),
    # Individually attributed local fixtures beyond the historical suite roster.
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


def group_reports(g, repo, host, pins):
    """Read the exact records the product judge supplied for this synthetic group."""
    rejected, rebuilt, missing = g["held"], g["rebuilt"], g["missing_reports"]
    if set(missing) != {"base", "rebuilt"}:
        return False
    used = {m["decision"]["evidence_ref"][7:] for m in g["standalone"]}
    if len(used) != 3:
        return False
    # Product readback checks pinnedSummary. Independently bind the recorded
    # example and receipt to each member, including the two omission controls.
    example = None
    for kind, stage in (("held",rejected), ("accepted",rebuilt), *missing.items()):
        accept = kind == "accepted"
        reports = stage["reports"]
        if not isinstance(reports,list) or not exact([stage["exit"],stage["receipt_count"],len(reports)],
                                                     [0,1,2] if accept else [1,0,1]):
            return False
        dropped = []
        if kind in ("base","rebuilt"):
            if stage["head"] != rebuilt["head"] or not exact(stage["members"],rebuilt["members"]):
                return False
            dropped.append(dict(side=kind,revision=g["base"] if kind == "base" else stage["head"],
                                exit_code=1 if kind == "base" else 0))
        if not exact(stage["report_omissions"],dropped) or (not accept and stage["evidence"] is not None):
            return False
        expected = "VERIFIED" if accept else "NOT PROVEN"
        if stage["decisions"] != [f'#{n+1} on {stage["head"]}: {expected}' for n in range(len(reports))]:
            return False
        for i,record in enumerate(reports):
            text = record["record"]
            if not isinstance(text,str) or not text.endswith("\n") or len(text.encode()) > 12288:
                return False
            pin = sha(text.encode())
            if (pin in used or (accept and pin != pins[i]) or not exact(record,dict(number=i+1,
                    member_head=stage["members"][i]["head"],status=0 if accept else 4,sha256=pin,record=text))):
                return False
            used.add(pin)
            raw = report(text)
            decision = raw["decision"]
            if (not exact(raw["pr"],dict(repo=repo,number=i+1,host=host)) or
                    not exact(raw["label_definition_version"],1) or raw["source"] != "issue" or
                    raw["base"] != g["base"] or raw["head"] != stage["head"] or raw["verdict"] != expected or
                    not exact(raw["merge"],dict(state="same",head=stage["head"],target=g["base"])) or
                    raw["blocked"] is not False or raw.get("noProof") or "limit" in raw or "voided" in raw or
                    decision["merge_authorized"] is not False or decision["head"] != stage["head"] or
                    decision["base"] != g["base"] or decision["target"] != g["base"]):
                return False
            cases = raw["issue_examples"]
            if cases["truncated"] is not False or len(cases["rows"]) != 1:
                return False
            case = cases["rows"][0]
            if example is None:
                example = case["example"]
            before = "unknown" if kind == "base" else "fail"
            after = "unknown" if kind == "rebuilt" else "fail" if kind == "held" else "pass"
            if not digest(example,24) or not exact(case,dict(check=1,example=example,base=before,head=after,merge="same_as_head")):
                return False
            if accept:
                if (raw.get("failed") or raw.get("protected") or raw.get("suiteUnjudged") or
                        raw["proof"]["stands"] is not True or decision["outcome"] != "verified" or
                        decision["basis"] != "independent_check"):
                    return False
            else:
                reason = {"held":"check still fails on head",
                          "base":"on the base commit (exit 1) without a readable runner report",
                          "rebuilt":"on head (exit 0) without a readable runner report"}[kind]
                if (decision["outcome"] == "verified" or not isinstance(raw["reasons"],list) or
                        not any(isinstance(r,str) and reason in r for r in raw["reasons"])):
                    return False
    return True


def standalone_group(raw, gate_log):
    """Only the exact, unique receipt emitted by the standalone queue suite qualifies."""
    if not raw or len(raw) > 128 * 1024:
        return {}
    rows = [line.lstrip() for line in gate_log.splitlines()
            if re.match(r"^ENTERPRISE_GROUP_REPORT(?:\s|$)", line.lstrip())]
    if len(rows) != 1 or not rows[0].startswith("ENTERPRISE_GROUP_REPORT "):
        return {}
    pin = report(rows[0][len("ENTERPRISE_GROUP_REPORT "):])
    if not exact(pin, dict(scope="local_git_and_synthetic_sandbox", sha256=sha(raw))):
        return {}
    return report(raw)


def group_proof(g, repo, host):
    try:
        original, other, replacement = g["standalone"]
        held, revised = g["held"], g["rebuilt"]
        if g["schema"] != "loki.enterprise-group/1" or (g["host"], g["repo"]) != (host, repo):
            return False
        if g["source"] != "local_git_and_synthetic_sandbox":
            return False
        commits = [g["base"], held["head"], revised["head"]]
        for member, number in ((original, 1), (other, 2), (replacement, 2)):
            commits.append(member["head"])
            decision = member["decision"]
            reference = decision["evidence_ref"]
            if (not exact([member["number"], member["verdict"]], [number, "VERIFIED"]) or
                    not isinstance(reference, str) or not reference.startswith("sha256:") or not digest(reference[7:]) or
                    not exact(decision, dict(version=1, head=member["head"], base=g["base"], target=g["base"],
                        evidence_ref=reference, outcome="verified", basis="independent_check",
                        follow_up="check_delivery_policy", merge_authorized=False))):
                return False
        if not all(digest(h, 40) for h in commits) or len(set(commits)) != len(commits):
            return False
        for item, second in ((held, other), (revised, replacement)):
            if not exact(item["members"], [dict(number=1, head=original["head"]), dict(number=2, head=second["head"])]):
                return False
        # The rejected group's evidence must be absent. The fresh receipt
        # must identify both members on this candidate and default branch.
        proof = revised["evidence"]
        pins = [item["evidence_sha256"] for item in proof["members"]]
        if (held["evidence"] is not None or len(pins) != 2 or not all(digest(p) for p in pins) or pins[0] == pins[1] or
                not exact(proof, dict(host=host, repo=repo, branch="main", base=g["base"], head=revised["head"],
                    members=[dict(m, evidence_sha256=pin) for m,pin in zip(revised["members"],pins)]))):
            return False
        return group_reports(g, repo, host, pins)
    except (AttributeError, IndexError, KeyError, TypeError, ValueError, RecursionError):
        return False


def stream_position(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{0,19}-(?:0|[1-9][0-9]{0,19})", value):
        return None
    return tuple(map(int, value.split("-")))


def replayed_deliveries(observed):
    cancelled, paid = observed["recovery"], observed["ordinary_delivery"]
    first, second = (stream_position(row["stream_id"]) for row in (cancelled, paid))
    return bool(first and second and first < second and
                all(digest(cancelled["redis_" + phase], 40) for phase in ("before", "after")) and
                cancelled["redis_before"] != cancelled["redis_after"] and
                all(exact([row["attempts"], row["worker_exit"]], [[1, 2], 73]) for row in (cancelled, paid)) and
                exact([cancelled["pending_after_recovery"], observed["pending_after_completion"]], [0, 0]))


def order_proof(row):
    try:
        first, second = row["orders"]
        return (row["schema"] == "loki.enterprise-cancellation/1" and row["broker"] == "redis_streams" and
                row["evidence"] == "standalone_offline_fixture" and digest(row["proof_sha256"]) and digest(row["composite_sha256"]) and
                set(row["commits"]) == {"example/orders", "example/store", "example/fulfillment"} and
                all(digest(h, 40) for h in row["commits"].values()) and
                exact(first,dict(id="A",status="cancelled",actor="Lee",shipments=0,refunds=1)) and
                exact(second,dict(id="B",status="shipped",actor=None,shipments=1,refunds=0)) and
                replayed_deliveries(row) and omission_proof(row))
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def omission_matrix(row, body):
    """Reconstruct each required comparison from the three pinned histories."""
    try:
        compact, workspace = row["omission"], body["workspace"]
        goal = "Cancellation wins once, keeps the original actor and prevents shipping while other orders still ship once"
        ids = ["example/orders", "example/store", "example/fulfillment"]
        members = workspace["members"]
        expanded = members[0]["expanded"]
        bases = {m["id"]: m["base"] for m in members}
        heads = row["commits"]
        pins = [*bases.values(), *heads.values(), expanded]
        if (len(set(pins)) != 7 or not all(digest(h, 40) for h in pins) or
                set(heads) != set(ids) or not exact(members, [
                    dict(id=repo, key=key, base=bases[repo], head=heads[repo], **({"expanded": expanded} if i == 0 else {}))
                    for i, (repo, key) in enumerate(zip(ids, (".", "store", "fulfillment")))]) or
                body["schema"] != "loki.v10.program-composite/1" or body["goal_sha256"] != sha(goal.encode()) or
                body["run_id"] != "prog-" + sha((goal + heads[ids[2]]).encode())[:16] or
                body["verdict"] != "VERIFIED" or workspace["goal_verdict"] != "VERIFIED" or
                body["composite_sha256"] != row["composite_sha256"] or
                not all(digest(v) for v in (row["proof_sha256"], row["composite_sha256"],
                                           compact["composite_file_sha256"], compact["signer_sha256"]))):
            return False
        proof = dict(assertion=goal, script_sha256=row["proof_sha256"], essential=ids)
        observations = []
        for phase, omitted in [("base", None), ("expanded", None), ("final", None), *(("without", repo) for repo in ids)]:
            commits = dict(bases if phase == "base" else heads)
            if phase == "expanded":
                commits[ids[0]] = expanded
            if omitted:
                commits[omitted] = bases[omitted]
            red = phase in ("base", "without")
            marker = ("FAIL " if red else "PASS ") + goal + "\n"
            observations.append(dict(phase=phase, commits=commits, exit=1 if red else 0,
                                      result="assertion" if red else "pass", output_sha256=sha(encoded([marker, ""])),
                                      **({"without": omitted} if omitted else {})))
        return (exact(workspace["proof"], proof) and exact(workspace["observations"][:6], observations) and
                exact(compact, dict(schema="loki.enterprise-omission/1", integrity="VERIFIED", program_outcome="VERIFIED",
                                    signer_sha256=compact["signer_sha256"], composite_file_sha256=compact["composite_file_sha256"],
                                    members=members, proof=proof, observations=observations)))
    except (KeyError, TypeError, ValueError, IndexError, AttributeError, RecursionError):
        return False


def omission_proof(row):
    """Read the fixture's original signed workspace. No submitted program or script is run."""
    import base64
    try:
        folder = root / "cancellation-workspace"
        def read(name, limit=65536):
            path = folder / name
            info = path.lstat()
            expect(info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600, "unsafe workspace evidence")
            return distribution_receipt_bytes(path, limit)

        raw, public = read("composite.json"), read("signer.pub", 256)
        body, compact = report(raw), row["omission"]
        order = report(distribution_receipt_bytes(root / "linked-order.json", 2_000_000))
        if (not omission_matrix(row, body) or order["schema"] != "loki.linked-order-operation/1" or
                order["scope"] != "isolated_offline_customer_operation" or not exact(order["workspace_revisions"], row["commits"]) or
                order["workspace_composite_sha256"] != row["composite_sha256"] or
                not sha(raw) == compact["composite_file_sha256"] == order["workspace_composite_file_sha256"] or
                not sha(public) == compact["signer_sha256"] == order["workspace_signer_sha256"] or
                sha(read("cancel.sh", 262144)) != row["proof_sha256"]):
            return False
        workspace = body["workspace"]
        orders, store, worker = workspace["members"]
        steps = [(orders, ".", "expand", orders["base"], orders["expanded"]),
                 (store, "store", None, store["base"], store["head"]),
                 (worker, "fulfillment", "migrate", worker["base"], worker["head"]),
                 (orders, "home~contract", "contract", orders["expanded"], orders["head"])]
        names = [s[1] for s in steps]
        compat = workspace["compatibility"]
        goal = workspace["proof"]["assertion"]
        ordinary = "An ordinary order ships once and a cancelled order stays cancelled"
        if (set(workspace) != {"name", "revision", "members", "observations", "proof", "compatibility", "goal_verdict"} or
                workspace["name"] != "checkout" or not digest(workspace["revision"]) or
                not exact(body["label_definition_version"], 1) or
                len(body["steps"]) != 4 or body["rollback_order"] != names[::-1] or
                not exact(body["interface_tests"], [dict(line=goal, needs=names[:3], passed=True)]) or
                not exact(body["calls"], [{"from":"fulfillment", "to":".", "kind":"package", "name":"orders", "path":"worker.go", "line":3}]) or
                not digest(compat["script_sha256"]) or compat["path_sha256"] != sha(b"compat.sh") or
                compat["order"] != names or compat["assertion"] != ordinary):
            return False
        # Each local test went red on its own predecessor and green on its
        # exact successor. A generated service test is not a model run.
        states = [{m["id"]: m["base"] for m in workspace["members"]}]
        for step, (member, name, phase, before, after) in zip(body["steps"], steps):
            part = member["id"].split("/")[1] + ("-" + phase if phase else "")
            receipt = part + "-" + after + ".json"
            raw = read(receipt)
            child = report(raw)
            test = "retire.mjs" if phase == "contract" else "test.mjs"
            test_hash = child["before"]["sha256"]
            proof = child["proof"]
            candidate = dict(id=test, reading="old-test", author="old", before="assertion", standin="not needed",
                             after="pass", statement=None, rests_on=None, kept_lines_ran=None)
            if (not digest(test_hash) or set(proof) != {"stands", "by", "why", "candidates"} or
                    proof["stands"] is not True or proof["by"] != test or not isinstance(proof["why"], str) or
                    not exact(proof["candidates"], [candidate]) or
                    not exact(child, dict(fixture="local service test", verdict="VERIFIED", proof=proof,
                        before=dict(commit=before, file=test, sha256=test_hash, outcome="FAIL"),
                        after=dict(commit=after, file=test, sha256=test_hash, outcome="PASS"))) or
                    not exact(step, dict(name=name, title=member["id"], origin=None, branch="main", owners=[],
                        base=before, head=after, label="VERIFIED", proofs=[dict(part=part, phase=phase, verdict="VERIFIED",
                        proof=proof, receipt=receipt, receipt_sha256=sha(raw))]))):
                return False
            states.append({**states[-1], member["id"]: after})
        passed = dict(exit=0, result="pass", output_sha256=sha(encoded(["PASS " + ordinary + "\n", ""])))
        walk = [dict(phase="forward", commits=states[0], **passed)]
        walk.extend(dict(phase="forward", step=n, commits=s, **passed) for n,s in zip(names, states[1:]))
        walk.extend(dict(phase="reverse", step=n, commits=s, **passed) for n,s in zip(names[::-1], states[-2::-1]))
        if not exact(workspace["observations"][6:], walk):
            return False
        # Reuse the canonical Ed25519 composite reader. The public key here
        # belongs to this fixture only. It conveys no worker or observer grant.
        der = base64.b64decode(public.splitlines()[1], validate=True)
        if (len(der) != 44 or der[:12] != bytes.fromhex("302a300506032b6570032100") or
                public != b"-----BEGIN PUBLIC KEY-----\n" + base64.b64encode(der) + b"\n-----END PUBLIC KEY-----\n"):
            return False
        return writer_rehearsal_signatures(dict(writer_public_key=der[12:].hex(),
            observer_public_key=distribution_receipt_bytes(root / "keys/observer.pin", 64).decode()), body, [], [])
    except (KeyError, TypeError, ValueError, IndexError, AttributeError, OSError, RuntimeError, subprocess.SubprocessError):
        return False


def pending_dispatch_proof(observed, service_windows, broker, order_ref, policy_sha256):
    """The cancelled order must actually reach fulfillment before the pending message is acknowledged."""
    held=observed.get("pending_cancellation_dispatch")
    message="missing or inconsistent pending cancellation dispatch"
    expect(isinstance(held,dict) and digest(order_ref) and digest(policy_sha256), message)
    cancellation=observed["recovery"]["stream_id"]
    attempt=stream_position(held.get("stream_id"))
    first, last=stream_position(cancellation), stream_position(observed["ordinary_delivery"]["stream_id"])
    expect(first and attempt and last and first < attempt < last, message)
    decision=dict(order_id="A", order_ref=order_ref, policy_sha256=policy_sha256, stream_id=held["stream_id"],
                  status="cancelled", decision="refused", reason="cancelled", shipments=0, refunds=1)
    expect(exact(held, dict(decision,cancellation_stream_id=cancellation, attempts=[1],pending_after_attempt=1,worker_exit=0)) and
           exact(broker.get("pending_cancellation_dispatch"),held) and len(service_windows)==2 and
           all(exact(w["observation"].get("pending_refusal"),dict(decision,attempt=1)) for w in service_windows), message)
    expect(exact(service_windows[0]["observation"].get("pending_cancellation"),
                 dict(stream_id=cancellation,consumer="worker-0",attempts=1)) and
           service_windows[1]["observation"].get("pending_cancellation","absent") is None, message)
    return sha(encoded(held))


def payment_repair(row):
    """Require continuity within P51 only. P50 and the queue have separate intakes."""
    def instant(value):
        stamp = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if stamp.utcoffset() is None:
            raise ValueError("missing time zone")
        return stamp

    def required(value):
        return isinstance(value, str) and bool(value.strip())

    try:
        if row["schema"] != "loki.enterprise-payment-repair/1" or row["installation_evidence"] != "signed_fixture_installations" or row["interruption_evidence"] != "receiver_report_missing_then_resampled":
            return False
        left, right = row["installations"]
        if [left["target"], right["target"]] != ["orders", "charges"] or left["deployment"] == right["deployment"]:
            return False
        if (not digest(left["repository_sha256"]) or not digest(left["confirmation"]) or
                any(left[k] != right[k] for k in ("repository_sha256","revision","confirmation")) or
                left["signed_record_sha256"] == right["signed_record_sha256"]):
            return False
        identity = ("target", "environment", "revision", "deployment")
        for install in (left, right):
            if not required(install["deployment"]) or not digest(install["revision"], 40) or install["environment"] != "staging" or not digest(install["signed_record_sha256"]):
                return False
            binding = ["loki.journey-report/1", install["repository_sha256"], install["target"], install["environment"],
                       install["setup"], install["deployment"], install["revision"], install["not_before"], [["total",install["confirmation"]]]]
            if install["setup"] != sha(install["target"].encode()) or sha(encoded(binding)) != install["service_boundary_sha256"]:
                return False
        # These are the approved synthetic intake values in P51. Opening and closing
        # reports agreeing with each other cannot redefine the expected charge.
        order, event = "a" * 64, sha(b"first")
        wanted, wrong = (sha(encoded([event, "USD", v])) for v in (302, 604))
        orders = sha((order + "\n").encode())
        outcomes = sha((order + " " + wanted + "\n").encode())
        intake = sha(encoded(["loki-payments-v3",left["service_boundary_sha256"],right["service_boundary_sha256"],orders,outcomes]))
        if (row["expected_operations_sha256"] != orders or row["expected_outcomes_sha256"] != outcomes or
                row["boundary_sha256"] != intake or row["order_ref"] != sha(encoded(["payment-order",intake,order])) or
                row["repair"] != sha(encoded(["adjust",intake,order,wrong,wanted]))):
            return False
        failed, corrected = row["failed"], row["corrected"]
        first, failure, settlement = failed["first_payment"], failed["payment"], corrected["payment"]
        if [item["state"] for item in (first, failure, settlement)] != ["outstanding", "outstanding", "observed_clear"]:
            return False
        if not required(row["order_ref"]) or not required(row["incident"]):
            return False
        records = [row["recovery_record"]]
        for item in (first, failure, settlement):
            if (item["order"], item["deployment"], item["intake"]) != (row["order_ref"], left["deployment"], row["boundary_sha256"]):
                return False
            if not digest(item["sha256"]) or not digest(item["outcome_sha256"]) or type(item["generation"]) is not int:
                return False
            records.append(item["record"])
        if (not 0 < first["generation"] < failure["generation"] < settlement["generation"] or
                len({first["sha256"],failure["sha256"],settlement["sha256"]}) != 3 or
                not max(instant(i["not_before"]) for i in (left,right)) <= instant(first["observed_at"]) or
                not instant(first["observed_at"]) <= instant(first["observed_through"]) <= instant(row["interrupted_at"]) or
                not instant(first["observed_through"]) < instant(failure["observed_at"]) or
                not instant(failure["observed_through"]) < instant(settlement["observed_at"])):
            return False
        if failure["sha256"] != row["failed_report_sha256"] or settlement["sha256"] != row["settlement_report_sha256"]:
            return False
        action = row["repair_action"]
        if action["kind"] != "compare_and_set_adjustment" or action["ref"] != row["repair"] or action["at"] != row["repaired_at"] or action["order_ref"] != row["order_ref"]:
            return False
        if [i["outcome_sha256"] for i in (first,failure,settlement)] != [wrong,wrong,wanted]:
            return False
        if (action["prior_outcome_sha256"], action["corrected_outcome_sha256"]) != (failure["outcome_sha256"], settlement["outcome_sha256"]):
            return False
        times = [first["observed_at"], row["interrupted_at"], failure["observed_at"], failure["observed_through"],
                 row["repaired_at"], settlement["observed_at"], settlement["observed_through"], row["recovered_at"]]
        if list(map(instant, times)) != sorted(map(instant, times)):
            return False
        for stage, result in ((failed, (True, False)), (corrected, (True, True))):
            if stage["incident"] != row["incident"] or any(stage[k] != left[k] for k in identity) or len(stage["services"]) != 2:
                return False
            for observation, install, ok in zip(stage["services"], (left, right), result):
                if (observation["ok"] is not ok or observation["journey"] != "total" or not digest(observation["sha256"]) or
                        type(observation["generation"]) is not int or observation["generation"] < stage["payment"]["generation"]):
                    return False
                if any(observation[k] != install[k] for k in (*identity, "service_boundary_sha256")):
                    return False
                records.append(observation["record"])
                start = stage["payment"]["observed_through"]
                end = row["recovered_at"] if stage is corrected else row["repaired_at"]
                if not instant(start) <= instant(observation["observed_at"]) <= instant(end):
                    return False
        return all(map(required, records)) and len(set(records)) == len(records)
    except (KeyError, IndexError, TypeError, ValueError, AttributeError, OverflowError):
        return False


def encoded(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def candidate_checkout(checkout, revision, *, detached=False):
    if not digest(revision, 40) or checkout.is_symlink() or not (checkout / ".git").exists():
        return False

    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)

    def git(*args):
        return subprocess.check_output(["git", "--no-replace-objects", "--no-optional-locks", "-C", str(checkout),
                                        "-c", "core.fsmonitor=false", "-c", "core.filemode=true", *args],
                                       stderr=subprocess.DEVNULL, timeout=30, env=env)

    try:
        return (pathlib.Path(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve() == checkout.resolve() and
                (not detached or git("rev-parse", "--abbrev-ref", "HEAD").strip() == b"HEAD") and
                git("rev-parse", "--verify", "HEAD^{commit}").strip() == revision.encode("ascii") and
                all(entry.startswith(b"H ") for entry in git("ls-files", "-v", "-z").split(b"\0") if entry) and
                not git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return False


def review_identity(checkout, scratch, revision, seal):
    """Match the launch copy to the reviewed primary and detached source files."""
    try:
        primary = checkout.resolve(strict=True)
        rebuilt = (scratch / "rebuild").resolve(strict=True)
        reviewer = scratch / "reviewer"
        if (not digest(revision, 40) or not isinstance(seal, str) or
                reviewer.resolve(strict=True) != reviewer or rebuilt != scratch / "rebuild" or
                len({primary, rebuilt, reviewer}) != 3 or
                pathlib.Path(__file__).resolve() != reviewer / "deploy/helm/enterprise-verdict.py"):
            return None
        seen = hashlib.sha256()
        for name in ("deploy/helm/exercise.sh", "deploy/helm/enterprise-verdict.py", "scripts/local-ci.sh",
                     "scripts/release_evidence.py", "tests/min/fixtures/verify-pr-group.ts"):
            raw = content(reviewer / name)
            if not raw or any((tree / name).resolve(strict=True) != tree / name or content(tree / name) != raw
                              for tree in (primary, rebuilt, reviewer)):
                return None
            seen.update(name.encode() + b"\0" + hashlib.sha256(raw).digest())
        if seal == revision + ":" + seen.hexdigest():
            return dict(revision=revision, sha256=seen.hexdigest())
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def candidate_build(checkout, scratch, snapshot):
    """Reopen both trees while the detached build still exists, including at report sealing."""
    try:
        if (checkout.resolve(strict=True) == (scratch / "rebuild").resolve(strict=True) or
                len(snapshot) != 9 or snapshot[1].split() != [sha(b""), "-"] or snapshot[8] != sha(b"")):
            return False
        revision = snapshot[0]
        for tree, bundle, detached in ((checkout, scratch / "primary", False),
                                       (scratch / "rebuild", scratch / "rebuild", True)):
            if (not candidate_checkout(tree, revision, detached=detached) or
                    list(build_identity(tree, bundle)) != snapshot[2:8]):
                return False
        return True
    except (OSError, ValueError, TypeError, RuntimeError, subprocess.SubprocessError):
        return False


def distribution_receipt_bytes(path, limit=65536):
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError("distribution receipt needs an exact file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        opened = os.fstat(f.fileno())
        if not stat.S_ISREG(opened.st_mode) or not 0 < opened.st_size <= limit:
            raise ValueError("invalid distribution receipt")
        raw = f.read(limit + 1)
        current = path.stat(follow_symlinks=False)
        if (len(raw) != opened.st_size or not os.path.samestat(opened, current) or
                (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) !=
                (current.st_size, current.st_mtime_ns, current.st_ctime_ns)):
            raise ValueError("distribution receipt changed")
        return raw


def package_match(checkout, revision, package, expected_head, expected_sha):
    """Bind the release workflow's stamped archive to this local checkout.
    A supplied digest alone cannot authenticate a registry or public release."""
    if revision != expected_head or not digest(expected_sha) or not candidate_checkout(checkout, revision):
        return False
    try:
        import runpy
        path = pathlib.Path(package)
        if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_file():
            return False
        version = content(checkout / "VERSION").decode("ascii").strip()
        manifest = report(content(checkout / "package.json"))
        if not version or manifest.get("name") != "loki-mode" or manifest.get("version") != version:
            return False
        # Use the assessor's own release reader, never code from the submitted archive.
        reader = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "release_evidence.py"
        compare = runpy.run_path(str(reader))["package_identity"]
        actual, error = compare(path, version, manifest, checkout, revision, require_head=True)
        return error is None and actual == expected_sha and candidate_checkout(checkout, revision)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError):
        return False


def distribution_record(checkout, revision, package, expected_sha, folder):
    """Compare retained npm responses against a separately supplied workflow digest.
    No requests, package installation or action on a tag is performed here.
    """
    import base64, runpy
    if (not digest(revision, 40) or not digest(expected_sha) or not folder.is_absolute() or
            folder.resolve(strict=True) != folder or not folder.is_dir()):
        raise ValueError("invalid custody inputs")
    version = content(checkout / "VERSION").decode("ascii").strip()
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version):
        raise ValueError("expected a stable version")
    url = f"https://registry.npmjs.org/loki-mode/-/loki-mode-{version}.tgz"
    # The capture must identify the actual publisher attempt. A later pack
    # of an existing version cannot supply this record on its own.
    publisher_raw = distribution_receipt_bytes(folder / "publisher.json", 4096)
    publisher = report(publisher_raw)
    ids = {k:publisher.get(k) for k in ("run_id","pack_attempt","publish_attempt")}
    if (not all(isinstance(v,str) and re.fullmatch("[1-9][0-9]{0,19}",v) for v in ids.values()) or
            int(ids["pack_attempt"]) > int(ids["publish_attempt"]) or
            not exact(publisher,dict(schema="loki.npm-publisher/1",package="loki-mode",version=version,
                                     revision=revision,sha256=expected_sha,result="published",**ids))):
        raise ValueError("missing or inconsistent original publication attempt")
    archive = distribution_receipt_bytes(pathlib.Path(package), 128 * 1024 * 1024)
    if sha(archive) != expected_sha:
        raise ValueError("archive differs from the original publication digest")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii")
    del archive
    pins = {}
    for name in ("version", "latest", "next"):
        raw = distribution_receipt_bytes(folder / (name + ".json"), 2 * 1024 * 1024)
        metadata = report(raw)
        dist = metadata.get("dist")
        if (metadata.get("name") != "loki-mode" or metadata.get("version") != version or
                metadata.get("gitHead") != revision or not isinstance(dist, dict) or
                dist.get("tarball") != url or dist.get("integrity") != integrity):
            raise ValueError("missing, stale or conflicting registry metadata for " + name)
        pins[name] = sha(raw)
    if not package_match(checkout, revision, package, revision, expected_sha):
        raise ValueError("the stamped package does not match the clean candidate")
    manifest = report(content(checkout / "package.json"))
    reader = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "release_evidence.py"
    inventory = runpy.run_path(str(reader))["inventory"]
    return dict(schema="loki.npm-distribution/2", package="loki-mode", version=version, revision=revision,
                publisher=dict(**ids,record_sha256=sha(publisher_raw)),
                sha256=expected_sha, integrity=integrity, tarball=url, tags=["latest","next"],
                files=len(inventory(checkout, manifest["files"])), metadata_sha256=pins)


def distribution_match(checkout, revision, args):
    """Offline agreement cannot authenticate the publisher or the custodian."""
    if len(args) != 7 or args[3] != "--distribution-receipt" or args[5] != "--distribution-receipt-sha256":
        return False
    package, expected_head, expected_sha, _, receipt, _, pin = args
    try:
        if expected_head != revision or not digest(pin):
            return False
        path = pathlib.Path(receipt)
        raw = distribution_receipt_bytes(path)
        if sha(raw) != pin:
            return False
        expected = distribution_record(checkout, revision, package, expected_sha, path.parent)
        row = report(raw)
        return (exact(row,expected) and distribution_receipt_bytes(path) == raw and
                sha(distribution_receipt_bytes(path.parent / "publisher.json",4096)) == expected["publisher"]["record_sha256"] and
                all(sha(distribution_receipt_bytes(path.parent / (name + ".json"), 2 * 1024 * 1024)) == value
                    for name, value in expected["metadata_sha256"].items()))
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, OverflowError):
        return False


def retained_distribution(row, sources, revision, package_sha, receipt_sha):
    """Compare the assessment against the launcher's pins, independent of supplied hashes in the report."""
    try:
        if not (digest(revision, 40) and digest(package_sha) and digest(receipt_sha)):
            return False
        lifecycle, checks = row["lifecycle"], row["checks"]
        archive = lifecycle["archive"]
        executables = sources["before"]["executables"]
        return (set(executables) == {"cli", "hub", "ui", "app", "app_bundle", "toolchain"} and
                all(digest(value) for value in executables.values()) and
                all(sources[name]["revision"] == revision and sources[name]["executables"] == executables
                    for name in ("before", "rebuilt", "after")) and
                checks["candidate_bound"] is True and checks["release_archive"] is True and
                lifecycle["post_release_evidence"] is True and archive["scope"] == "local_release_archive" and
                archive["requested"] is True and archive["matched"] is True and archive["publication_confirmed"] is False and
                row["revision"] == archive["revision"] == revision and archive["package_sha256"] == package_sha and
                archive["distribution_receipt_sha256"] == receipt_sha)
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def exact(actual, wanted):
    """Require equality including JSON types. In particular True is not a count of 1."""
    return json.dumps(actual, sort_keys=True, allow_nan=False) == json.dumps(wanted, sort_keys=True, allow_nan=False)


def suite_names():
    # The runner owns the roster. The submitted receipt cannot select it.
    runner = pathlib.Path(__file__).resolve().parents[2] / "scripts/local-ci.sh"
    roster = re.search(r"(?m)^TESTS=\(([^)]+)\)", content(runner).decode(errors="replace"))
    return roster[1].split() if roster else []


def retained_coverage(trace):
    """Preserve only recognized execution boundaries from the linked observation."""
    limits = dict(hub_restarted_before_commit=True, worker_credential_recovery="not_exercised",
                  worker_exit_readback="owner_after_revocation", unknown_finish="reconcile",
                  preterminal_worker_loss="isolated_owner_settlement", preterminal_unknown="reconcile",
                  prior_charge_source="baseline_before_activation", group_package_checks="synthetic_stand_in",
                  work_scope="offline_managed_worktree", provider="local_cli_stand_in")
    if not isinstance(trace, dict):
        return None
    return limits if all(type(trace.get(k)) is type(v) and trace[k] == v for k, v in limits.items()) else None


def single_rehearsal_report(row):
    """Check the bounded fixture marker. No independent journal is retained here."""
    try:
        pins = ("assignment_sha256","expectation_sha256","terminal_result_sha256","protected_sha256",
                "installation_sha256","boundary_sha256","missed_sha256","recovered_sha256")
        if (set(row) != {"rc","fail_count","interrupted","schema","scope","item_id","request_ref","repo","host","program",
                         "base","head","stages","recovery","history_reopened","scope_withdrawn",*pins} or
                not exact([row["rc"],row["fail_count"],row["interrupted"],row["history_reopened"],row["scope_withdrawn"]],
                          [0,0,False,True,True]) or
                row["schema"] != "loki.fixture.single-rehearsal/1" or row["scope"] != "offline_fixture" or
                row["recovery"] != "operator_correction" or row["repo"] != "acme/api" or
                row["host"] != "github.enterprise.test:8443" or
                row["request_ref"] != "req-b24e4666-6cbc-44cb-b351-43031e9f8d84" or
                row["program"] != sha(b"Restore successful order dispatch.")[:16] or
                not re.fullmatch(r"q-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", row["item_id"]) or
                not all(digest(row[k],40) and row[k] != "0"*40 for k in ("base","head")) or row["base"] == row["head"] or
                not all(digest(row[k]) and row[k] != "0"*64 for k in pins) or row["missed_sha256"] == row["recovered_sha256"]):
            return None
        stages = row["stages"]
        if (not isinstance(stages,list) or len(stages) != 2 or
                any(set(s) != {"environment","move","head","archive_sha256"} or s["environment"] != e or
                    s["head"] != row["head"] or not digest(s["archive_sha256"]) or s["archive_sha256"] == "0"*64 or
                    not re.fullmatch(r"ship-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{6}",s["move"])
                    for s,e in zip(stages,("preview","staging"))) or stages[0]["move"] == stages[1]["move"] or
                stages[0]["archive_sha256"] != stages[1]["archive_sha256"]):
            return None
        return dict(scope="offline_fixture", evidence="fixture_reported", repo=row["repo"], item=row["item_id"],
                    host=row["host"], endpoint_evidence="fixture_reported",
                    program=row["program"], base=row["base"], head=row["head"], stages=stages,
                    **{k:row[k] for k in pins}, outcome="reported_miss_correction_and_recovery")
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return None


def hub_postgres_report(row):
    """Both stores must prove the scoped refusal and the fresh owner-only start."""
    coverage = dict(children=8, scoped_ingest_sqlite=True, scoped_ingest_postgres=True, missing_tenancy_scoped_refusal=True,
                    missing_tenancy_owner_start=True, sqlite_only_omissions=["migration-991", "migration-order"])
    try:
        if exact(row, dict(rc=0, fail_count=0, interrupted=False, complete=True, **coverage)):
            return dict(scope="offline_fixture", evidence="fixture_reported", **coverage)
    except (TypeError, ValueError):
        return None
    return None


def enterprise_mapping():
    return [(f"enterprise-{i:02}", [f"enterprise-{i:02}/repo-{j:03}" for j in range(1, 14 if i <= 12 else 13)])
            for i in range(1, 25)]


def matrix_user(i):
    actors = {0: "enterprise-scope-admin", 24: "enterprise-request-owner", 96: "enterprise-revoked-operator"}
    return actors.get(i, f"enterprise-user-{i+1:03}")


def matrix_role(i):
    return "operator" if i == 96 else ("admin", "operator", "member", "viewer")[(i // 24) % 4]


def matrix_restrictions():
    """Only the request owner and receiver viewer gain different active scopes."""
    groups = enterprise_mapping()
    initial = []
    for i, (org, repos) in enumerate(groups):
        initial.append((org, matrix_user(48+i), "team", "operations" if i % 2 else "core", "owner"))
        initial.append((org, matrix_user(72+i), "repository", repos[0], "owner"))
    org, repos = groups[0]
    grantor = f"user:{matrix_user(0)}@{org}"
    retained = [row for row in initial if row[1] != matrix_user(72)]
    retained.extend([(org, matrix_user(24), "repository", repos[0], grantor),
                     (org, matrix_user(72), "repository", repos[1], grantor)])
    return sorted(initial), sorted(retained)


def scope_evidence(rows):
    return dict(count=len(rows), sha256=sha(encoded(rows)))


def access_matrix_digest():
    """Reconstruct the grants independently of the two fixture reports."""
    groups = enterprise_mapping()
    visible, detail = [], []
    for i in range(100):
        org, repos = groups[i % 24]
        role = matrix_role(i)
        if role == "member":
            repos = repos[6:] if i % 2 else repos[:6]
        elif role == "viewer":
            repos = repos[:1]
        visible.append((org, matrix_user(i), role, repos))
    for i, (org, repos) in enumerate(groups):
        if i >= 12:
            visible.append((org, matrix_user(i - 12), "viewer", repos[6:]))
        for repo in repos:
            detail.append((repo, matrix_user(24 + i), 200, matrix_user(24 + (i + 1) % 24), 404))
    return sha(encoded([visible, detail]))


def repository_coverage(trace, checks, handoff, group, writers, linked_complete, inventory_size, single=None, paired=None, dependency=None):
    """Summarize corroborated paths without deriving qualification from inventory."""
    base = dict(status="unavailable", correct_eligible=None, incorrect_eligible=None,
                false_approvals=None, false_holds=None, undecided=None)
    result = dict(schema="loki.enterprise-repository-coverage/1", scope="offline_simulation",
                  inventory=dict(expected=inventory_size, registered=None, users_at_intake=None,
                                 active_memberships=None, organisations=None, teams=None),
                  permissions=None, readiness=dict(static_manifest_observed=None, static_manifest_unread=None,
                                 runnable_ready=None, runnable_unread=None, manifest=None),
                  paths=dict(first_verification=None, rebuilt_group=None, paired_issue=None, two_writer=None, single_rehearsal=None, paired_rehearsal=None,
                             dependency_rehearsal=None),
                  independent_decisions=base)
    keys = ("users_at_intake", "active_memberships", "organisations", "repositories", "teams")
    manifest = trace.get("static_manifest_identity")
    initial, retained = matrix_restrictions()
    scopes = dict(initial=scope_evidence(initial), retained=scope_evidence(retained))
    if (checks.get("inventory") is True and isinstance(manifest, dict) and
            digest(trace.get("matrix_sha256")) and digest(trace.get("readiness_probe_sha256")) and
            exact(trace.get("member_scopes"), scopes) and
            trace.get("role_http_evidence") == "retained_local_audit" and digest(trace.get("role_requests_sha256")) and
            exact(trace.get("role_transitions_retained"), 2) and
            inventory_size == 300 and trace.get("access_matrix_sha256") == access_matrix_digest() and
            exact([trace.get(k) for k in keys], [100, 99, 24, inventory_size, 48]) and
            exact([trace.get(k) for k in ("static_manifest_observed", "static_manifest_unread", "runnable_ready", "runnable_unread")],
                  [1, inventory_size - 1, 0, inventory_size])):
        result["permissions"] = dict(scope="simulated_hub_routes", scoped_lists=112, listed_repository_decisions=112 * inventory_size,
                                     member_scopes=scopes,
                                     operator_detail_reads=inventory_size, foreign_operator_refusals=inventory_size,
                                     role_review=dict(evidence=trace["role_http_evidence"], action="run.distrust",
                                         allowed_writes=2, downgraded_refusals=1, foreign_refusals=2,
                                         sha256=trace["role_requests_sha256"]),
                                     sha256=trace["access_matrix_sha256"])
        result["inventory"].update({k: trace[k] for k in keys if k != "repositories"}, registered=trace["repositories"])
        result["readiness"].update({k: trace[k] for k in (
            "static_manifest_observed", "static_manifest_unread", "runnable_ready", "runnable_unread")}, manifest=manifest)
    paths = result["paths"]
    if checks.get("negative_control") is True:
        paths["first_verification"] = dict(scope="synthetic_sandbox", repo=handoff["repository"], issue=handoff["change"],
                                           base=handoff["base"], head=handoff["head"], outcome="held_image_unavailable")
    if checks.get("group") is True:
        paths["rebuilt_group"] = dict(scope=group["source"], repo=group["repo"], host=group["host"], base=group["base"],
                                     held_head=group["held"]["head"], rebuilt_head=group["rebuilt"]["head"],
                                     outcome="held_then_verified")
    if (linked_complete is True and result["readiness"]["manifest"] is not None and
            isinstance(trace.get("paired_repository_identities"), list) and len(trace["paired_repository_identities"]) == 2):
        paths["paired_issue"] = dict(scope="offline_managed_worktree", issue=trace["issue"], item=trace["item"],
            request_sha256=trace["request_sha256"], repositories=trace["paired_repository_identities"],
            merged_commit=trace["merged_commit"], group_sha256=trace["group_sha256"],
            release_sha256=trace["release_sha256"], boundary_sha256=trace["boundary_sha256"],
            credit_sha256=trace["credit_sha256"], outcome="held_repaired_observed_and_learned")
    if checks.get("scoped_writer_rehearsal") is True:
        paths["two_writer"] = dict(scope="offline_fixture", item=writers["item_id"], program=writers["program"],
            protected_sha256=writers["protected_sha256"], evidence_sha256=writers["evidence_sha256"],
            repositories=[dict(host=m["host"], repo=m["repo"], role="writer", base=m["base_sha"])
                          for m in writers["members"]],
            stages=[dict(environment=s["environment"], move=s["move_id"], repositories=[
                dict(repo=c["repo"], head=c["head"], deployment=c["deploy_id"]) for c in s["children"]]) for s in writers["stages"]],
            outcome="held_repaired_and_observed")
    if checks.get("single_rehearsal") is True:
        paths["single_rehearsal"] = single_rehearsal_report(single)
    if checks.get("paired_rehearsal") is True:
        paths["paired_rehearsal"] = paired
    if checks.get("dependency_rehearsal") is True:
        paths["dependency_rehearsal"] = dependency
    return result


def retained_repository_coverage(row, revision, archive, link, merge, handoff, group, writers, evidence, recheck, learning, single=None, paired_marker=None, folder=None, dependency_marker=None):
    """Match the bounded assessment to original retained identities. The
    launcher has independently reopened the candidate and distribution inputs."""
    try:
        lifecycle, checks = row["lifecycle"], row["checks"]
        trace = lifecycle["trace"]
        if not digest(revision, 40) or row["revision"] != revision or lifecycle["mode"] not in ("standalone", "post_release"):
            return None
        if checks.get("single_rehearsal") is True and (single_rehearsal_report(single) is None or
                not exact(row.get("single_rehearsal"),single)):
            return None
        # A caller cannot substitute the same invented summary on both sides.
        # Reopen the original SQL, archive and signed records in this process.
        paired_proof = paired_rehearsal_report(paired_marker, folder) if folder is not None else None
        if checks.get("paired_rehearsal") is True and (not isinstance(paired_proof, dict) or
                paired_proof["evidence_sha256"] != evidence.get("paired-receiver.json") or
                paired_proof["order_file_sha256"] != evidence.get("paired-receiver.json.sqlite") or
                not exact(row.get("paired_rehearsal"), paired_proof)):
            return None
        dependency_proof = dependency_rehearsal_report(dependency_marker, folder) if folder is not None else None
        if checks.get("dependency_rehearsal") is True and (not isinstance(dependency_proof, dict) or
                dependency_proof["evidence_sha256"] != evidence.get("dependency-reader.json") or
                dependency_proof["store_file_sha256"] != evidence.get("dependency-reader.json.sqlite") or
                not exact(row.get("dependency_rehearsal"), dependency_proof)):
            return None
        computed = repository_coverage(trace, checks, handoff, group, writers, lifecycle["blocked_link"] is None, 300, single, paired_proof, dependency_proof)
        if lifecycle["blocked_link"] is None and (checks.get("inventory") is not True or
                not computed["permissions"] or not computed["paths"]["paired_issue"]):
            return None
        if not exact(row["repository_coverage"], computed):
            return None
        def queue_id(value):
            return isinstance(value, str) and re.fullmatch(r"q-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", value)
        def move_id(value):
            return isinstance(value, str) and re.fullmatch(r"ship-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{6}", value)
        def name(value):
            return isinstance(value, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,79}/[a-z0-9][a-z0-9._-]{0,79}", value)
        def in_scope(entry, source):
            keys = ("host", "org", "project", "repo", "repository_id", "installation_id")
            return (exact([entry[k] for k in keys], [source[k] for k in keys]) and
                    entry["host"] == "github.enterprise.test" and name(entry["repo"]) and
                    entry["org"] == entry["repo"].split("/")[0] and entry["project"] == "checkout" and
                    all(type(entry[k]) is int and 0 < entry[k] < 2**53 for k in ("repository_id", "installation_id")))
        manifest = computed["readiness"]["manifest"]
        if checks.get("inventory") is True and (not manifest or trace.get("matrix_sha256") != sha(encoded(link["matrix"])) or
                not exact(link["matrix"].get("initial_scopes"), computed["permissions"]["member_scopes"]["initial"]) or
                not exact(link.get("active_scopes"), computed["permissions"]["member_scopes"]["retained"]) or
                link["matrix"].get("role_requests_sha256") != computed["permissions"]["role_review"]["sha256"] or
                link["matrix"].get("access_matrix_sha256") != computed["permissions"]["sha256"]):
            return None
        if manifest and (set(manifest) != {"host", "org", "project", "repo", "repository_id", "installation_id", "revision", "probe_sha256"} or
                not in_scope(manifest, link) or not digest(manifest["revision"], 40) or
                manifest["revision"] != link["readiness_inspection"]["revision"] or
                manifest["probe_sha256"] != evidence.get("tenancy-install/linked-installation/readiness-probe.json") or
                manifest["probe_sha256"] != trace["readiness_probe_sha256"]):
            return None
        paths = computed["paths"]
        negative = paths["first_verification"]
        if negative and (negative["issue"] != "enterprise-01/repo-001#7" or negative["repo"] != "enterprise-01/repo-001" or
                not all(digest(negative[k], 40) for k in ("head", "base")) or not evidence.get("handoff.json")):
            return None
        rebuilt = paths["rebuilt_group"]
        if rebuilt and (rebuilt["scope"] != "local_git_and_synthetic_sandbox" or rebuilt["host"] != "github.enterprise.test" or
                rebuilt["repo"] != "enterprise-01/repo-001" or not evidence.get("group.json") or
                not all(digest(rebuilt[k], 40) for k in ("base", "held_head", "rebuilt_head"))):
            return None
        paired = paths["paired_issue"]
        if paired:
            primary, peer = paired["repositories"]
            if (set(primary) != {"host", "org", "project", "repo", "repository_id", "installation_id", "role"} or
                    set(peer) != set(primary) | {"head", "tree"} or not in_scope(primary, link) or not in_scope(peer, link["receiver"]) or
                    primary["role"] != "writer" or peer["role"] != "read_only_receiver" or
                    primary["installation_id"] != peer["installation_id"] or primary["repository_id"] == peer["repository_id"] or
                    (primary["repo"], peer["repo"]) != ("enterprise-01/repo-001", "enterprise-01/repo-002") or
                    peer["head"] != link["receiver"]["head"] or peer["tree"] != link["receiver"]["tree"] or
                    not all(digest(peer[k], 40) for k in ("head", "tree")) or
                    not queue_id(paired["item"]) or paired["item"] != link["queue_item_id"] or
                    paired["issue"] != link["change"] or paired["issue"] != primary["repo"] + "#8" or
                    paired["request_sha256"] != link["request_sha256"] or paired["merged_commit"] != merge["merge_commit"] or
                    paired["group_sha256"] != merge["group_receipt_sha256"] or paired["release_sha256"] != merge["artifact"]["archive_sha256"] or
                    paired["boundary_sha256"] != recheck["boundary_sha256"] or paired["credit_sha256"] != learning["credit_sha256"] or
                    not digest(paired["merged_commit"], 40) or
                    not all(digest(paired[k]) for k in ("request_sha256", "group_sha256", "release_sha256", "boundary_sha256", "credit_sha256"))):
                return None
        two = paths["two_writer"]
        if two:
            repos = ["writer-demo/api", "writer-demo/fulfillment"]
            if (not queue_id(two["item"]) or not digest(two["program"], 16) or
                    not digest(two["protected_sha256"]) or two["evidence_sha256"] != evidence.get("two-writers.json") or
                    [m["repo"] for m in two["repositories"]] != repos or
                    not all(m["host"] == "github.com" and digest(m["base"], 40) for m in two["repositories"]) or
                    [s["environment"] for s in two["stages"]] != ["preview", "staging"] or
                    not all(move_id(s["move"]) and [c["repo"] for c in s["repositories"]] == repos and
                            all(digest(c["head"], 40) and move_id(c["deployment"]) for c in s["repositories"]) for s in two["stages"])):
                return None
        candidate = dict(revision=revision, distribution=None)
        if lifecycle["mode"] == "post_release" and archive.get("matched") is True:
            if (archive.get("revision") != revision or not digest(archive.get("package_sha256")) or
                    not digest(archive.get("distribution_receipt_sha256"))):
                return None
            candidate["distribution"] = {k: archive[k] for k in ("package_sha256", "distribution_receipt_sha256")}
        # Preserve retrieval of the precise detailed assessor record by digest.
        # Portable summaries carry only fixture repository IDs and opaque pins.
        return dict(computed, candidate=candidate)
    except (AttributeError, KeyError, IndexError, TypeError, ValueError, OverflowError):
        return None


def retained_suite(row, raw, revision):
    """Bind the runner's original six fields before its private directory is removed."""
    try:
        receipt = row["suite_receipt"]
        names = suite_names()
        if (not names or not digest(revision, 40) or row["revision"] != revision or
                row["checks"]["roster"] is not True or row["checks"]["suite_attempt"] is not True or
                not exact(row["completed_suites"], len(names)) or
                row["suite_receipt_sha256"] != sha(raw) or not isinstance(receipt["time"], str)):
            return None
        when = datetime.datetime.strptime(receipt["time"], "%Y-%m-%dT%H:%M:%SZ")
        expected = dict(commit=revision, time=when.strftime("%Y-%m-%dT%H:%M:%SZ"), dirty="no",
                        exit="0", tests=str(len(names)), suites=" ".join(names))
        if not exact(receipt, expected) or raw != "".join(f"{k}={v}\n" for k, v in expected.items()).encode():
            return None
        return dict(sha256=sha(raw), fields=expected)
    except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
        return None


def writer_rehearsal_signatures(evidence, composite, journals, claims, reader=None, reports=()):
    """The generated fixture keys establish synthetic role separation only."""
    writer, observer = evidence["writer_public_key"], evidence["observer_public_key"]
    expect(digest(writer) and digest(observer) and writer != observer, "writer and observer must be distinct fixture keys")
    checked = subprocess.run(["node","-e", r"""
const {createHash,createPublicKey,verify}=require("node:crypto");
const {writer,observer,composite,journals,claims,reader,reports}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const hash=s=>createHash("sha256").update(s);
const key=x=>createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(x,"hex").toString("base64url")},format:"jwk"});
const w=key(writer), o=key(observer), x=w.export({format:"jwk"}).x;
const thumb=x=>hash(JSON.stringify({crv:"Ed25519",kty:"OKP",x})).digest("base64url"), kid=thumb(x);
function sorted(v) {
  if(Array.isArray(v))return "["+v.map(sorted).join(",")+"]";
  if(v&&typeof v==="object")return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+sorted(v[k])).join(",")+"}";
  return JSON.stringify(v??null);
}
const canonical=v=>sorted(v).replace(/[\u0080-\uffff]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
const {verification,composite_sha256,...body}=composite;
const parts=verification?.jwt?.split(".");
if(hash(canonical(body)).digest("hex")!==composite_sha256||verification?.kid!==kid||parts?.length!==3||
   !parts.every(p=>/^[A-Za-z0-9_-]+$/.test(p))||!/^[-_a-zA-Z0-9]{86}$/.test(parts[2]))process.exit(1);
const [header,payload]=parts.slice(0,2).map(p=>JSON.parse(Buffer.from(p,"base64url")));
if(header.alg!=="EdDSA"||header.typ!=="JWT"||header.kid!==kid||
   payload.run_id!==body.run_id||payload.job_id!==body.run_id||payload.receipt_sha256!==composite_sha256||
   !Number.isSafeInteger(payload.iat)||!verify(null,Buffer.from(parts.slice(0,2).join(".")),w,Buffer.from(parts[2],"base64url")))
  process.exit(1);
const signed=(rows,by,id)=>{ for(const {signature,...record} of rows)
  if(signature?.alg!=="EdDSA"||signature.kid!==id||!/^[-_a-zA-Z0-9]{86}$/.test(signature.sig)||
     !verify(null,Buffer.from(canonical(record)),by,Buffer.from(signature.sig,"base64url")))process.exit(1); };
signed(journals.flat(),w,kid);
if(reader)signed(reports,key(reader),thumb(key(reader).export({format:"jwk"}).x));
else if(reports.length)process.exit(1);
for(const [message,signature] of claims)
  if(!/^[0-9a-f]{128}$/.test(signature)||!verify(null,Buffer.from(message),o,Buffer.from(signature,"hex")))process.exit(1);
"""], input=encoded(dict(writer=writer, observer=observer, composite=composite, journals=journals, claims=claims, reader=reader, reports=list(reports))),
       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    return checked.returncode == 0


def private_input(path, limit):
    st = path.lstat()
    expect(path.resolve(strict=True) == path and stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and
           stat.S_IMODE(st.st_mode) == 0o600 and st.st_nlink == 1 and 0 < st.st_size <= limit,
           "rehearsal input missing or changed")
    data = content(path)
    expect(len(data) == st.st_size, "rehearsal input length changed")
    return data


def dependency_rehearsal_report(marker, folder):
    """Reopen one writer and its separately signed, read-only dependency. Cannot fill a gap in issue 8 or the two-writer path."""
    try:
        request_ref = "req-cb3db205-878f-4a80-a797-cce1752b106a"
        if (marker["schema"] != "loki.fixture.dependency-rehearsal/1" or marker["request_ref"] != request_ref or
                not digest(marker["evidence_sha256"])):
            return None
        # The common fields obey the single-repository contract. Only the request and the evidence differ.
        common = {k: v for k, v in marker.items() if k != "evidence_sha256"}
        if single_rehearsal_report(dict(common, schema="loki.fixture.single-rehearsal/1",
                                        request_ref="req-b24e4666-6cbc-44cb-b351-43031e9f8d84")) is None:
            return None
        path, store = folder / "dependency-reader.json", folder / "dependency-reader.json.sqlite"
        raw, sql = private_input(path, 512*1024), private_input(store, 1024*1024)
        data = report(raw)
        subject = {k: v for k, v in common.items() if k not in
                   ("schema", "rc", "fail_count", "interrupted", "recovery", "history_reopened", "scope_withdrawn")}
        if (sha(raw) != marker["evidence_sha256"] or data["schema"] != "loki.fixture.dependency-evidence/1" or
                sha(sql) != data["store_sha256"] or any(not exact(data[k], v) for k, v in subject.items()) or
                any(os.path.lexists(str(store)+s) for s in ("-wal","-shm","-journal")) or
                set(data) != {*subject, "schema", "writer_public_key", "observer_public_key", "reader_enrollment",
                              "reader_enrollment_sha256", "reader_request", "reservation", "grants", "observations", "refusals",
                              "installations", "boundary", "miss", "correction", "recovery", "restart", "result_text",
                              "composite_text", "journal", "receipt", "store_sha256", "recorded_at"}):
            return None
        rows = dependency_rows(store)
        reports = dependency_reader(data, rows)
        composite, journal = report(data["composite_text"]), [report(line) for line in data["journal"].splitlines()]
        claims = dependency_outcome(data, rows, journal)
        if (not rows or not reports or not claims or not data["journal"].endswith("\n") or not journal or len(journal) > 80 or
                not dependency_grants(data, rows) or not dependency_refusals(data) or
                not writer_rehearsal_signatures(data, composite, [journal], claims, report(data["reader_enrollment"])["public_key"], reports) or
                private_input(path, 512*1024) != raw or private_input(store, 1024*1024) != sql):
            return None
        enrolled = report(data["reader_enrollment"])
        return dict(scope="offline_fixture", item=data["item_id"], request_ref=request_ref, program=data["program"],
                    assignment_sha256=data["assignment_sha256"], terminal_result_sha256=data["terminal_result_sha256"],
                    installation_sha256=data["installation_sha256"], boundary_sha256=data["boundary_sha256"],
                    evidence_sha256=marker["evidence_sha256"], store_file_sha256=data["store_sha256"],
                    repositories=[dict(host=data["host"], repo=data["repo"], role="writer", head=data["head"]),
                                  dict(host=enrolled["host"], repo=enrolled["receiver"], role="read_only_dependency", head=enrolled["head"])],
                    refusals=len(data["refusals"]), outcome="missed_repaired_and_observed", access_denial="fixture_reported")
    except (KeyError,TypeError,IndexError,ValueError,AttributeError,OverflowError,OSError,sqlite3.Error,
            subprocess.SubprocessError,RuntimeError):
        return None


def dependency_rows(store):
    columns = dict(actions="id,ts,actor,org_id,kind,target,result,detail",
                   queue_items="id,org_id,repo,kind,state,attempts,lease_epoch,request,result,created_at,finished_at",
                   queue_operation_keys="digest,start_receipt", member_scopes="org_id,user_id,scope,subject,set_by,set_at",
                   memberships="org_id,user_id,role", project_repos="org_id,project_id,repo")
    db = sqlite3.connect(store.as_uri()+"?mode=ro&immutable=1", uri=True, timeout=2)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        if (sorted(db.execute("SELECT type,name FROM sqlite_schema").fetchmany(7)) != sorted(("table", n) for n in columns) or
                db.execute("PRAGMA quick_check").fetchmany(2) != [("ok",)]):
            return None
        kept = {name: [dict(zip(cols.split(","), r)) for r in db.execute(f"SELECT {cols} FROM {name}").fetchmany(2001)]
                for name, cols in columns.items()}
        return None if any(not v or len(v) > 2000 for v in kept.values()) else kept
    finally:
        db.close()


def dependency_reader(data, rows):
    """Match every signed report to one enrollment and the exact finished output. Returns the reports for signature checks."""
    enrolled, request = report(data["reader_enrollment"]), data["reader_request"]
    pin = sha(data["reader_enrollment"].encode())
    receiver = sha(encoded(["loki.goal.receiver/1", enrolled["host"], enrolled["receiver"], enrolled["base_ref"], enrolled["head"]]))
    keys = [enrolled["public_key"], data["writer_public_key"], data["observer_public_key"]]
    item = [r for r in rows["queue_items"] if r["id"] == data["item_id"]]
    if (pin != data["reader_enrollment_sha256"] or enrolled["schema"] != "loki.receiver-enrollment/1" or len(enrolled) != 15 or
            len(set(keys)) != 3 or not all(digest(k) for k in keys) or enrolled["requester"] == enrolled["reader"] or
            enrolled["receiver"] == data["repo"] or [enrolled["repo"], enrolled["host"]] != [data["repo"], data["host"]] or
            len(rows["queue_items"]) != 1 or len(item) != 1):
        return None
    item, composite = item[0], report(data["composite_text"])
    output = report(data["result_text"])
    # The window signer must be the observer the reader enrolled, under the terms the request was accepted with.
    terms = report(item["request"])["local_goal"]["agreement"]
    observer = dict(public_key=data["observer_public_key"], max_age_s=120, min_samples=2, target="orders", environment="staging")
    if (sha(encoded(observer)) != enrolled["observer_sha256"] or terms["request_ref"] != data["request_ref"] or
            sha(encoded(dict(terms, observer=observer))) != data["expectation_sha256"] or composite["verdict"] != "VERIFIED" or
            composite["expectation_sha256"] != data["expectation_sha256"]):
        return None
    if (item["org_id"] != enrolled["org"] or item["repo"] != data["repo"] or item["state"] != "done" or
            not exact(item["attempts"], 0) or item["result"] != data["result_text"] or
            sha(data["result_text"].encode()) != data["terminal_result_sha256"] or
            output["composite_sha256"] != sha(data["composite_text"].encode()) or output["integrated_head"] != data["head"] or
            output["assignment_sha256"] != data["assignment_sha256"] or
            not exact(request, dict(schema="loki.receiver-request/1", enrollment_sha256=pin, receiver_sha256=receiver,
                installation_sha256=enrolled["installation_sha256"], reader_scope_action=enrolled["reader_scope_action"],
                item=data["item_id"], program=data["program"], assignment_sha256=data["assignment_sha256"],
                integrated_head=data["head"], result_sha256=data["terminal_result_sha256"],
                composite_sha256=composite["composite_sha256"], finished_at=item["finished_at"]))):
        return None
    pins = {k: request[k] for k in ("enrollment_sha256", "receiver_sha256", "installation_sha256", "reader_scope_action")}
    signed, last = [], None
    if [o["stage"] for o in data["observations"]] != ["intake", "preview", *["preview"]*4, *["staging"]*4]:
        return None
    for i, seen in enumerate(data["observations"]):
        value = report(seen["report"])
        body = {k: v for k, v in request.items() if k != "schema"} if i else pins
        start, end = recovery_instant(value["observed_at"]), recovery_instant(value["expires_at"])
        if (not exact(value, dict(body, schema="loki.receiver-attestation/1", phase="joint" if i else "peer", passed=True,
                                  observed_at=value["observed_at"], expires_at=value["expires_at"], signature=value["signature"])) or
                not datetime.timedelta(0) < end-start <= datetime.timedelta(seconds=300) or (last and start < last) or
                i and start <= recovery_instant(item["finished_at"]) or
                not i and start > recovery_instant(item["created_at"])):
            return None
        last = start
        signed.append(value)
    for refused in data["refusals"]:
        if refused["attestation"] is not None:
            signed.append(report(refused["attestation"]))
    return signed


def dependency_grants(data, rows):
    """Original consent, its withdrawal and the restored role must be three different rows of the Hub's own history."""
    enrolled = report(data["reader_enrollment"])
    org, reader, operator, peer = (enrolled[k] for k in ("org", "reader", "requester", "receiver"))
    kinds = ("member.scope", "member.set", "member.remove")
    stored = [r for r in rows["actions"] if r["kind"] in kinds and r["org_id"] == org and r["target"] in (reader, operator)]
    stored.sort(key=lambda r: r["id"])
    shots = [data["reservation"]["grants"], *(data["grants"][k] for k in ("before", "withdrawn", "restored"))]
    history = [s["actions"] for s in shots]
    newest = lambda actions, who: [r for r in actions if r["target"] == who and r["result"] == "ok"][-1]["id"]
    held = lambda shot: [[r["scope"], r["subject"]] for r in shot["scopes"] if r["user_id"] == reader and r["org_id"] == org]
    def taken_away(before, after):
        # Both reader changes drop a repository: the Hub records its withdrawal, then the admin's row, and nothing else.
        added = after[len(before):]
        return ([(r["kind"], r["target"], r["result"]) for r in added] == [("member.scope", reader, "ok")]*2 and
                added[0]["actor"] == "service:authority" and added[0]["detail"] == "consent withdrawn: held to less" and
                added[1]["actor"] != "service:authority")
    if (set(data["grants"]) != {"before", "withdrawn", "restored"} or not exact(history[-1], stored) or
            any(not exact(a, b[:len(a)]) for a, b in zip(history, history[1:])) or
            not all(taken_away(a, b) for a, b in zip(history[1:], history[2:])) or
            any(newest(h, operator) != enrolled["scope_action"] for h in history) or
            any(newest(h, reader) != enrolled["reader_scope_action"] for h in history[:2]) or
            not enrolled["reader_scope_action"] < newest(history[2], reader) < newest(history[3], reader) or
            [held(s) == [["repository", peer]] for s in shots] != [True, True, False, True] or not held(shots[2]) or
            not exact([r for r in shots[3]["scopes"] if r["user_id"] == reader],
                      [r for r in rows["member_scopes"] if r["user_id"] == reader])):
        return False
    roles = {r["user_id"]: r["role"] for r in rows["memberships"] if r["org_id"] == org}
    if roles.get(reader) != "viewer" or roles.get(operator) != "operator":
        return False
    rights = []
    for repo in (data["repo"], peer):
        if not any(exact(r, dict(org_id=org, project_id=enrolled["project"], repo=repo)) for r in rows["project_repos"]):
            return False
        rights.append([repo, max((r["id"] for r in rows["actions"] if r["kind"] == "repo.scope_changed" and
                                  r["target"] == repo and r["result"] == "recorded"), default=0)])
    # The accepted request pins the enrollment and both repository rights. This leg enrolls no worker region.
    intake = sha(encoded(["loki.goal.attested-dependency/1", data["reader_enrollment_sha256"], rights, None, []]))
    reserved = data["reservation"]["item"]
    final = rows["queue_items"][0]
    return (report(reserved["request"])["local_goal"]["dependency_sha256"] == intake and reserved["state"] == "queued" and
            exact(final["lease_epoch"], reserved["lease_epoch"]+1) and
            all(exact(reserved[k], final[k]) for k in ("id", "org_id", "repo", "kind", "request", "created_at")))


def dependency_refusals(data):
    """Each refusal keeps the request, the reply and the report that caused it. A constant cannot stand in for one."""
    request, enrolled = data["reader_request"], report(data["reader_enrollment"])
    whole = {k: v for k, v in request.items() if k != "schema"}
    labels = ["missing_report", "wrong_head", "expired_report", "unrelated_receipt"]
    wanted = [(s, l) for s in ("preview", "staging") for l in labels] + [("staging", l) for l in ("revoked_grant",)*2 + ("stale_grant",)*2]
    route = "/v1/programs/" + data["program"]
    approvals = {p["environment"]: {k: v for k, v in p["receipt"].items() if k not in ("rehearsed", "program", "move_id")}
                 for p in data["installations"]}
    if [(r["stage"], r["label"]) for r in data["refusals"]] != wanted:
        return False
    for i, row in enumerate(data["refusals"]):
        body, asked = row["body"], row["request"]
        if (set(row) != {"label", "stage", "attestation", "request", "status", "body"} or not exact(row["status"], 409) or
                any(k in body for k in ("receipt", "observation", "dependency", "move_id")) or
                enrolled["public_key"] in json.dumps(body) or
                asked["method"] != ("GET" if i > 7 and i % 2 == 0 else "POST") or
                body.get("code") != "writer_rehearsal_unavailable" or
                asked["method"] == "POST" and (asked["path"] != route+"/rehearse" or not exact(asked["body"], approvals[row["stage"]])) or
                asked["method"] == "GET" and (not asked["path"].startswith(route+"/plan-delivery?") or
                                              "environment=staging" not in asked["path"])):
            return False
        if row["label"] == "missing_report":
            if row["attestation"] is not None:
                return False
            continue
        value = report(row["attestation"])
        fields = {k: v for k, v in value.items() if k not in ("schema", "phase", "passed", "observed_at", "expires_at", "signature")}
        life = recovery_instant(value["expires_at"]) - recovery_instant(value["observed_at"])
        changed = {k for k in whole if not exact(fields.get(k), whole[k])}
        expected = dict(wrong_head={"integrated_head"}, unrelated_receipt={"result_sha256"}).get(row["label"], set())
        if (set(fields) != set(whole) or changed != expected or value["phase"] != "joint" or value["passed"] is not True or
                row["label"] == "wrong_head" and fields["integrated_head"] != data["base"] or
                (life <= datetime.timedelta(milliseconds=5)) != (row["label"] == "expired_report")):
            return False
    return True


def dependency_outcome(data, rows, journal):
    """One dispatch, the installed bytes, the retained miss and a full window after the repair."""
    import base64
    finishes = [r for r in rows["actions"] if r["kind"] == "queue.finish_receipt"]
    outputs = [r for r in rows["actions"] if r["kind"] == "goal.output" and r["target"] == data["item_id"]]
    restart, stages = data["restart"], data["stages"]
    if (len(finishes) != 1 or len(outputs) != 1 or not exact([restart["dispatches"], restart["finish_calls"]], [1, 1]) or
            not exact(restart["readback"]["status"], 200) or len(data["installations"]) != 2):
        return None
    readback = restart["readback"]["body"]
    if (readback["state"] != "committed" or readback["result_sha256"] != data["terminal_result_sha256"] or
            not exact(readback["output"], report(data["result_text"])) or
            any(sum(r["kind"] == kind and r["target"] == data["item_id"] for r in rows["actions"]) != 1
                for kind in ("goal.start", "queue.complete"))):
        return None
    for placed, stage in zip(data["installations"], stages):
        archive = base64.b64decode(placed["archive_base64"], validate=True)
        if (placed["environment"] != stage["environment"] or placed["commit"] != data["head"] or
                sha(archive) != stage["archive_sha256"] or placed["archive_sha256"] != stage["archive_sha256"] or
                placed["receipt_sha256"] != data["protected_sha256"] or placed["receipt"]["move_id"] != stage["move"] or
                any(placed["receipt"][k] != data[k] for k in ("assignment_sha256", "protected_sha256")) or
                placed["receipt"]["environment"] != stage["environment"] or
                sum(l["id"] == stage["move"] and l["kind"] == "program" and l["environment"] == stage["environment"] and
                    l["data"].get("ok") is True and l["data"].get("end") is None for l in journal) != 1 or
                not any(l["id"] == placed["deployment"] and l["kind"] == "deploy" and l["commit"] == data["head"] and
                        l["environment"] == stage["environment"] for l in journal)):
            return None
    boundary = data["boundary"]
    if (not exact(data["receipt"], data["installations"][1]["receipt"]) or
            any(boundary[k] != data[k] for k in ("boundary_sha256", "installation_sha256", "expectation_sha256"))):
        return None
    repair = data["correction"]["repair"]
    noted = [l for l in journal if l["id"] == repair["record"]]
    if (repair["by"] != "owner" or len(noted) != 1 or noted[0]["by"] != "owner" or noted[0]["data"].get("act") != "outcome_repair" or
            noted[0]["data"]["miss"] != data["correction"]["miss"] or
            noted[0]["data"].get("boundary_sha256") != data["boundary_sha256"] or
            noted[0]["data"].get("installation_sha256") != data["installation_sha256"]):
        return None
    keys = ("schema","boundary_sha256","generation","started_at","ended_at","observed_at","samples","value","complete")
    claims, lines = [], []
    for generation, (window, pin, since) in enumerate(((data["miss"], "missed_sha256", boundary["deployed_at"]),
                                                       (data["recovery"], "recovered_sha256", repair["reported_at"])), 1):
        value = window["report"]
        message = encoded([value[k] for k in keys])
        kept = [l for l in journal if l["data"].get("act") == "outcome_window" and l["data"].get("sha256") == data[pin]]
        if (set(value) != {*keys, "signature"} or value["schema"] != "loki.outcome-window/1" or value["complete"] is not True or
                value["boundary_sha256"] != data["boundary_sha256"] or not exact(value["generation"], generation) or
                (value["value"] == 0) != (generation == 2) or not re.fullmatch("[a-f0-9]{128}", value["signature"]) or
                window["message"].encode() != message or sha(message) != data[pin] or len(kept) != 1 or
                not exact(kept[0]["data"]["report"], value) or
                kept[0]["data"].get("expectation_sha256") != data["expectation_sha256"] or kept[0]["data"]["state"] != ("missed" if generation == 1 else "met") or
                not recovery_instant(since) <= recovery_instant(value["started_at"]) < recovery_instant(value["ended_at"]) <=
                    recovery_instant(value["observed_at"]) <= recovery_instant(kept[0]["at"]) <= recovery_instant(data["recorded_at"])):
            return None
        lines.append(journal.index(kept[0]))
        claims.append((message.decode(), value["signature"]))
    return claims if journal[lines[0]]["id"] == data["correction"]["miss"] and lines[0] < journal.index(noted[0]) < lines[1] else None


def paired_rehearsal_report(marker, folder):
    """Reconstruct a standalone Hub preview. This cannot fill a gap in issue 8."""
    try:
        ids = ("scope", "program", "item_id", "request_ref", "assignment_sha256", "goal_sha256",
               "expectation_sha256", "receiver_sha256", "boundary_sha256", "order_sha256", "move_id",
               "miss", "repair", "effect", "recovery", "example_sha256")
        ship_id = lambda value: isinstance(value, str) and bool(re.fullmatch(r"ship-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}", value))
        if (not isinstance(marker,dict) or set(marker) != {*ids,"rc","fail_count","interrupted","schema","evidence_sha256"} or
                not exact([marker["rc"],marker["fail_count"],marker["interrupted"]], [0,0,False]) or
                marker["schema"] != "loki.fixture.paired-rehearsal/1" or marker["scope"] != "offline_fixture" or
                marker["request_ref"] != "req-cb3db205-878f-4a80-a797-cce1752b105a" or
                marker["goal_sha256"] != sha(b"Restore successful order dispatch.") or marker["program"] != marker["goal_sha256"][:16] or
                not re.fullmatch(r"q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",marker["item_id"]) or
                not all(digest(marker[k]) for k in marker if k.endswith("_sha256")) or
                not all(ship_id(marker[k]) for k in ("move_id","miss","repair","effect","recovery"))):
            return None
        def retained(name, limit):
            return private_input(folder / name, limit)
        raw = retained("paired-receiver.json", 512*1024)
        data = report(raw)
        if (sha(raw) != marker["evidence_sha256"] or data["schema"] != "loki.fixture.paired-evidence/1" or
                any(not exact(data[k],marker[k]) for k in ids) or data["operator"] != "ada" or
                set(data) != {*ids,"schema","writer_public_key","observer_public_key","order_file_sha256","journals",
                              "receipt","output_text","composite_text","protected_text","archive_base64","setups",
                              "configuration_sha256","operator","expected_amount","recorded_at","order","before","after",
                              "reopened","windows","example","requester","owner_sql"}):
            return None
        db_file = folder / "paired-receiver.json.sqlite"
        sql = retained(db_file.name,1024*1024)
        if sha(sql) != data["order_file_sha256"] or any(os.path.lexists(str(db_file)+s) for s in ("-wal","-shm","-journal")):
            return None
        out, composite = report(data["output_text"]), report(data["composite_text"])
        row = dict(marker, output=out, target="orders", trace_id=data["owner_sql"]["intake"]["queue"]["trace_id"],
                   terminal_result_sha256=sha(data["output_text"].encode()), composite_sha256=composite["composite_sha256"],
                   protected_sha256=sha(data["protected_text"].encode()))
        repos = [(".", "acme/api"), ("fulfillment", "acme/fulfillment")]
        approved = paired_rehearsal_build(row, data, composite, repos)
        if not approved:
            return None
        journals = rehearsal_journals(row,data,repos,ship_id)
        if not journals:
            return None
        primary, peer = journals.values()
        if not paired_owner_history(row,data,primary,composite):
            return None
        pins = paired_installation(row,data,approved,primary,peer)
        if not pins:
            return None
        site, order = pins
        claims = paired_order_history(row,data,primary,site,order,sql,db_file)
        withdrawal = paired_withdrawal(row,data,composite)
        if (not claims or len(claims) != 2 or not withdrawal or
                not writer_rehearsal_signatures(data,composite,[primary,peer],[*claims,withdrawal]) or
                recovery_instant(data["recorded_at"]) < recovery_instant(data["example"]["recorded_at"]) or
                retained(db_file.name,1024*1024) != sql or retained("paired-receiver.json",512*1024) != raw):
            return None
        return dict(scope="offline_fixture", item=row["item_id"], request_ref=row["request_ref"], program=row["program"],
                    assignment_sha256=row["assignment_sha256"], move=row["move_id"], terminal_result_sha256=row["terminal_result_sha256"],
                    protected_sha256=row["protected_sha256"], installation_sha256=site["installation_sha256"],
                    boundary_sha256=row["boundary_sha256"], order_sha256=row["order_sha256"], example_sha256=row["example_sha256"],
                    evidence_sha256=row["evidence_sha256"], order_file_sha256=data["order_file_sha256"],
                    repositories=[dict(host=m["host"],repo=m["repo"],role="writer" if i==0 else "read_only_receiver",
                                       head=m["head"]) for i,m in enumerate(approved)],
                    outcome="missed_repaired_and_observed", receiver_authority="withdrawal_reopened",
                    access_denial="fixture_reported")
    except (KeyError,TypeError,IndexError,ValueError,AttributeError,OverflowError,OSError,sqlite3.Error,
            subprocess.SubprocessError,RuntimeError):
        return None


def paired_rehearsal_build(row, data, composite, repos):
    """Bind the worker's raw output and the signed composite to the sole writable tree."""
    out, head = row["output"], row["output"]["integrated_head"]
    context = composite["goal_context"]
    approval = context["workspace_approval"]
    members = approval["members"]
    if (not digest(row["trace_id"],32) or encoded(out) != data["output_text"].encode() or
            set(out) != {"assignment_sha256","watch_id","claim_sha256","plan_revision","hub_plan_sha256",
                         "integrated_head","composite_sha256","receiver_sha256"} or
            not digest(head,40) or not re.fullmatch(r"rq-[0-9]{14}-[a-f0-9]{8}",out["watch_id"]) or
            not all(digest(out[k]) for k in ("claim_sha256","plan_revision","hub_plan_sha256","composite_sha256")) or
            out["assignment_sha256"] != row["assignment_sha256"] or out["receiver_sha256"] != row["receiver_sha256"] or
            sha(data["composite_text"].encode()) != out["composite_sha256"] or
            composite["schema"] != "loki.v10.program-composite/1" or composite["run_id"] != "prog-"+row["program"] or
            composite["verdict"] != "VERIFIED" or any(composite[k] != row[k] for k in ("goal_sha256","expectation_sha256")) or
            not exact(composite["rollback_order"], ["."]) or context["receiver_sha256"] != row["receiver_sha256"] or
            "workspace_sha256" in context or context["approved_revision"] != out["plan_revision"] or
            context["hub_plan_sha256"] != out["hub_plan_sha256"] or not digest(approval["revision"]) or
            set(approval) != {"revision","members"} or not isinstance(members,list) or len(members) != 2):
        return
    expected = [dict(alias=alias,host="github.com",repo=repo,base_ref="refs/heads/main",base_sha=m["base_sha"],start_sha=m["base_sha"])
                for (alias,repo),m in zip(repos,members)]
    if (not exact(members,expected) or not all(digest(m["base_sha"],40) for m in members) or head == members[0]["base_sha"]):
        return
    checked = [dict(m,head=m["base_sha"] if i else head) for i,m in enumerate(expected)]
    if not approved_workspace(row,composite,[dict(id=m["repo"],key=m["alias"],base=m["base_sha"],head=m["head"]) for m in checked]):
        return
    single = sha(encoded(["loki.goal.single-repository/1",list(expected[0].values()),head]))
    pin = dict(assignment_sha256=row["assignment_sha256"],scope_kind="paired_receiver",single_sha256=single,
               receiver_sha256=row["receiver_sha256"],composite_sha256=out["composite_sha256"])
    terminal = sha(encoded(["loki.goal.writer-terminal/1",pin,row["item_id"],row["terminal_result_sha256"]]))
    row.update(single_sha256=single,writer_terminal_sha256=terminal)
    setups = data["setups"]
    urls = set()
    if not isinstance(setups,list) or len(setups)!=2 or not all(isolated_targets(t,row["target"],urls) for t in setups):
        return
    approval_pin = sha(encoded(["loki.paired-receiver.local-approval/1","acme",row["item_id"],row["program"],row["target"],
                      row["assignment_sha256"],single,row["receiver_sha256"],row["composite_sha256"],terminal,
                      row["expectation_sha256"],sha(encoded(setups))]))
    protected = report(data["protected_text"])
    archive = protected["members"][0]
    if (encoded(protected).decode() != data["protected_text"] or not digest(archive["tree"],40) or
            not exact(protected,dict(dict(pin,schema="loki.protected-writers/1"),writer_terminal_sha256=terminal,
                         composite_sha256=row["composite_sha256"],approval_sha256=approval_pin,
                         members=[dict(checked[0],tree=archive["tree"],archive_sha256=archive["archive_sha256"])])) or
            not served_archive(data["archive_base64"],archive["archive_sha256"],head,"order.txt",b"ready\n",
                               composite["workspace"]["proof"]["script_sha256"])):
        return
    return [archive,checked[1]]


def paired_installation(row, data, approved, primary, peer):
    """One preview write, preceded by independent peer installations in preview and staging."""
    writer, receiver = approved
    move = row["move_id"]
    expectation = {key: row[key] for key in ("goal_sha256","expectation_sha256","composite_sha256")}
    archive = dict(receipt_sha256=row["protected_sha256"],tree=writer["tree"],archive_sha256=writer["archive_sha256"])
    parents = [l for l in primary if l["kind"] == "program"]
    if (any(l["environment"] != "preview" for l in primary) or
            any(l["kind"] != "deploy" for l in peer) or
            [l["environment"] for l in peer] != ["preview","preview","staging","staging"] or
            [l["kind"] for l in primary] != ["program","deploy","deploy","program","program",
                "journey","deliver","journey","journey","journey"] or
            [l["data"]["act"] for l in primary[5:]] != ["outcome_window","outcome_promotion","outcome_repair",
                                                        "outcome_repair_effect","outcome_window"] or
            any(l["data"]["move"] != move for l in primary[5:])):
        return
    start, saved, end = parents
    if (start["data"]["moved"] or type(start["data"]["pid"]) is not int or
            saved["data"]["pid"] != start["data"]["pid"] or "end" in end["data"] or
            any(l["data"].get("end") != "started" or l["data"]["ok"] is not False for l in parents[:-1])):
        return
    deployments = {move,row["miss"],primary[6]["id"],row["repair"],row["effect"],row["recovery"]}
    if len(deployments) != 6:
        return
    cohort = []
    for i, (member, journal, stage) in enumerate(((writer,primary,"preview"),(receiver,peer,"preview"),(receiver,peer,"staging"))):
        first,last = [l for l in journal if l["kind"] == "deploy" and l["environment"] == stage]
        target = data["setups"][0 if i == 0 else 1][0]
        setup, url = sha(encoded(target)), target["url"][stage]
        health, serving = last["data"]["checks"]["health"], last["data"]["now"]
        if (health["status"] != "healthy" or health["url"] != url.rstrip("/")+"/health" or not exact(health["http"],200) or
                last["data"]["decision"]["action"] != "accept" or serving["url"] != url or serving["state"] != "live" or
                serving["commit"] != member["head"] or serving["healthy"] is not True or last["data"].get("rolled_back") is not None):
            return
        if (last["id"] in deployments or first["id"] != last["id"] or first["data"]["end"] != "started" or
                type(first["data"]["pid"]) is not int or last["data"]["end"] != "accepted" or
                any(l["commit"] != member["head"] or l["data"]["target_sha256"] != setup or
                    l["by"] is not None or l["data"].get("asked_by") != ("owner" if i else None) or
                    l["data"]["rehearsal"] is not True or l["data"].get("data") is not None or
                    l["data"].get("program_move") != (None if i else move) or
                    not exact(l["data"].get("program_expectation"),None if i else expectation) or
                    not exact(l["data"].get("writer_protected"),None if i else archive) for l in (first,last))):
            return
        if i == 0 and (last["data"]["verified"] is not True or journal_clock(first)[1] < journal_clock(start)[0] or
                       journal_clock(last)[0] > journal_clock(saved)[1]):
            return
        if i and journal_clock(last)[0] > journal_clock(start)[0]:
            return
        deployments.add(last["id"])
        if stage == "preview":
            installed = dict(name=member["alias"],repository=member["host"]+"/"+member["repo"],commit=member["head"],
                             deployment=last["id"],installed_at=last["at"],target_sha256=setup)
            if not i:
                installed["writer_protected"] = archive
            cohort.append(installed)
    for l in parents:
        p = l["data"]
        if (l["commit"] is not None or p["program"] != row["program"] or p["rehearsal"] is not True or
                any(p[k] != v for k,v in expectation.items()) or not exact(p["receiver_pins"],cohort[1:]) or
                not exact(p["writer_protected_members"],[dict(step=".",tree=writer["tree"],archive_sha256=writer["archive_sha256"])]) or
                not exact(p["order"],["."]) or p["reverse"] is not False or p["rolled_back"] or p["waits"] is not None or
                any(p.get(k) is not None for k in ("release_sha256","outcome_predecessor","outcome_gate")) or
                not exact(p["moved"],[] if l is start else [dict(step=".",ship=cohort[0]["deployment"],end="accepted")])):
            return
    installation = sha(encoded(["loki.installed-program/1",move,row["target"],"preview",cohort]))
    observer = dict(public_key=data["observer_public_key"],max_age_s=120,min_samples=2,target="orders",environment="preview")
    agreement = dict(goal_sha256=row["goal_sha256"],request_ref=row["request_ref"],owner="ada",metric="order_errors",
                     baseline=1,direction="decrease",target=0,window_seconds=1,observer=observer)
    site = dict(scope="rehearsal",repository=cohort[0]["repository"],**expectation,release_sha256=row["protected_sha256"],
                installation_sha256=installation,move=move,target=row["target"],environment="preview",
                deployed_at=end["at"],observer=observer["public_key"],max_age_s=120)
    if sha(encoded(agreement)) != row["expectation_sha256"] or sha(encoded(["loki.outcome-boundary/1",*site.values()])) != row["boundary_sha256"]:
        return
    order = dict(schema="loki.fixture.paired-order/1",org="acme",project="orders",item_id=row["item_id"],
        request_ref=row["request_ref"],goal_sha256=row["goal_sha256"],expectation_sha256=row["expectation_sha256"],
        assignment_sha256=row["assignment_sha256"],receiver_sha256=row["receiver_sha256"],boundary_sha256=row["boundary_sha256"],
        installation_sha256=installation,primary=dict(deployment=cohort[0]["deployment"],head=writer["head"],
        archive_sha256=writer["archive_sha256"]),peer_sha256=sha(encoded(end["data"]["receiver_pins"][0])))
    return site,order


def writer_rehearsal(row):
    """Independent local control only. It never supplies a missing event for the enterprise order."""
    try:
        if (not exact([row["rc"], row["fail_count"], row["interrupted"]], [0, 0, False]) or
                row["schema"] != "loki.fixture.writer-rehearsal/1" or row["scope"] != "offline_fixture" or
                row["goal_sha256"] != sha(b"Restore successful order dispatch.") or row["program"] != row["goal_sha256"][:16] or
                row["target"] != "orders" or row["terminal"] != "owner_settled" or
                row["request_ref"] != "req-cb3db205-878f-4a80-a797-cce1752b101a" or not digest(row["trace_id"],32) or
                not re.fullmatch(r"q-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", row["item_id"]) or
                not all(digest(row[k]) for k in ("assignment_sha256","workspace_sha256","heads_sha256","expectation_sha256",
                                                 "terminal_result_sha256","writer_terminal_sha256","composite_sha256","evidence_sha256",
                                                 "protected_sha256"))):
            return False
        if (root / "two-writers.json").stat().st_size > 512 * 1024:
            return False
        raw = artifact("two-writers.json")
        if len(raw) > 512 * 1024 or sha(raw) != row["evidence_sha256"]:
            return False
        evidence = report(raw)
        if (set(evidence) != {"schema","scope","writer_public_key","observer_public_key","composite_text","output_text",
                             "journals","miss","recovery","protected_text","served_archives","setups","configuration_sha256",
                             "learning","order_effect","service_ledger","owner_sql"} or evidence["schema"] != "loki.fixture.writer-evidence/1" or
                evidence["scope"] != "offline_fixture"):
            return False
        repos = [(".", "writer-demo/api"), ("fulfillment", "writer-demo/fulfillment")]
        members, out = row["members"], row["output"]
        if not isinstance(members,list) or len(members) != 2:
            return False
        git = lambda value: digest(value,40) or digest(value)
        bases = [m["base_sha"] for m in members]
        expected = [dict(alias=key, host="github.com", repo=repo, base_ref="refs/heads/main", base_sha=base, start_sha=base)
                    for (key,repo),base in zip(repos,bases)]
        if (not all(git(b) for b in bases) or not exact(members,expected) or
                sha(encoded(["loki.goal.writers/1",[list(m.values()) for m in expected]])) != row["workspace_sha256"] or
                encoded(out).decode() != evidence["output_text"] or sha(encoded(out)) != row["terminal_result_sha256"] or
                set(out) != {"assignment_sha256","workspace_sha256","heads_sha256","claim_sha256","plan_revision",
                             "hub_plan_sha256","composite_sha256","integrated_head","watch_id"} or
                any(out[k] != row[k] for k in ("assignment_sha256","workspace_sha256","heads_sha256")) or
                not all(digest(out[k]) for k in ("claim_sha256","plan_revision","hub_plan_sha256","composite_sha256")) or
                not re.fullmatch(r"rq-[0-9]{14}-[a-f0-9]{8}",out["watch_id"])):
            return False
        terminal_pin = {k:out[k] for k in ("assignment_sha256","workspace_sha256","heads_sha256","composite_sha256")}
        if sha(encoded(["loki.goal.writer-terminal/1",terminal_pin,row["item_id"],row["terminal_result_sha256"]])) != row["writer_terminal_sha256"]:
            return False
        composite = report(evidence["composite_text"])
        context = composite["goal_context"]
        approval = context["workspace_approval"]
        if (sha(evidence["composite_text"].encode()) != out["composite_sha256"] or
                composite["composite_sha256"] != row["composite_sha256"] or
                composite["schema"] != "loki.v10.program-composite/1" or composite["verdict"] != "VERIFIED" or
                composite["run_id"] != "prog-" + row["program"] or
                any(composite[k] != row[k] for k in ("goal_sha256","expectation_sha256")) or
                context["workspace_sha256"] != row["workspace_sha256"] or "receiver_sha256" in context or
                context["approved_revision"] != out["plan_revision"] or context["hub_plan_sha256"] != out["hub_plan_sha256"] or
                not exact(approval,dict(revision=approval["revision"],members=expected)) or not digest(approval["revision"])):
            return False
        stages = row["stages"]
        if not isinstance(stages,list) or len(stages) != 2:
            return False
        holds = [dict(control="target_missing", environment="preview", status=200),
                 dict(control="preview_missing", environment="staging", status=200)]
        ids, reviews = set(), set()
        signed_steps = composite["steps"]
        if not isinstance(signed_steps,list) or len(signed_steps) != 2:
            return False
        order = [step["name"] for step in signed_steps]
        if sorted(order) != [k for k,_ in repos] or composite["rollback_order"] != list(reversed(order)):
            return False
        stage_heads = []
        for stage,environment in zip(stages,("preview","staging")):
            children = stage["children"]
            if (stage["environment"] != environment or not digest(stage["review_sha256"]) or stage["protected_sha256"] != row["protected_sha256"] or
                    not isinstance(children,list) or len(children) != 2 or
                    not exact(stage["reconciliation"],dict(pending=200,owner_only=403,ordinary=409,wrong_move=409,
                        stale_review=409,missing_group=409,reconciled=200,replayed=200,no_redeploy=True))):
                return False
            reviews.add(stage["review_sha256"])
            ids.add(stage["move_id"])
            revisions = []
            for (key,repo),base,child in zip(repos,bases,children):
                if child["repo"] != repo or not git(child["head"]) or child["head"] == base:
                    return False
                ids.add(child["deploy_id"])
                revisions.append([key,repo,child["head"]])
            if (out["integrated_head"] != children[0]["head"] or
                    sha(encoded(["loki.goal.writer-heads/1",revisions])) != row["heads_sha256"]):
                return False
            stage_heads.append([child["head"] for child in children])
            holds.extend(dict(control=name,environment=environment,status=409) for name in (
                "review_sha256_stale","heads_sha256_stale","composite_sha256_stale","protected_sha256_stale",
                "member_target_removed","member_checkout_missing"))
        ship_id = lambda value: isinstance(value,str) and bool(re.fullmatch(r"ship-\d{8}T\d{6}Z-[0-9a-f]{6}", value))
        if (len(reviews) != 2 or len(ids) != 6 or not all(map(ship_id,ids)) or not exact(row["holds"],holds) or
                not exact(stage_heads[0],stage_heads[1])):
            return False
        expected_members = [dict(id=repo,key=alias,base=base,head=head)
                            for (alias,repo),base,head in zip(repos,bases,stage_heads[1])]
        if not approved_workspace(row, composite, expected_members):
            return False
        group = writer_protected_evidence(row,evidence,expected,stage_heads[1],composite["workspace"]["proof"]["script_sha256"])
        return bool(group) and writer_rehearsal_outcome(row,evidence,composite,repos,order,ids,ship_id,group)
    except (KeyError, TypeError, IndexError, ValueError, AttributeError, UnicodeError, LinkError, OSError, sqlite3.Error, subprocess.SubprocessError, RecursionError):
        return False


def approved_workspace(row, composite, expected_members):
    """An unchanged receiver belongs in the proof but cannot receive a write."""
    approval = composite["goal_context"]["workspace_approval"]
    members_seen, signed_steps = composite["workspace"]["members"], composite["steps"]
    if sorted(s["name"] for s in signed_steps) != sorted(m["key"] for m in expected_members if m["head"] != m["base"]):
        return False
    if not exact(sorted(members_seen,key=lambda m:m["key"]),expected_members):
        return False
    by_name = {m["key"]:m for m in expected_members}
    for step in signed_steps:
        member = by_name[step["name"]]
        if (step["origin"] != member["id"] or step["head"] != member["head"] or step["base"] != "main" or
                step["branch"] != "loki/prog-" + row["program"] or step["label"] != "VERIFIED" or
                not step["proofs"] or any(p["verdict"] != "VERIFIED" or p["phase"] == "contract" or
                                          not digest(p["receipt_sha256"]) for p in step["proofs"])):
            return False
    workspace = composite["workspace"]
    proof = workspace["proof"]
    if (workspace["revision"] != approval["revision"] or workspace["goal_verdict"] != "VERIFIED" or
            workspace["pull_requests"] is not False or workspace.get("held") is not None or
            not digest(proof["script_sha256"]) or proof["assertion"] != "order and fulfillment ready" or
            sorted(proof["essential"]) != sorted(m["id"] for m in expected_members if m["head"] != m["base"])):
        return False
    observations = []
    for phase, without in [("base",None),("final",None),*(("without",repo) for repo in proof["essential"])]:
        red = phase != "final"
        marker = ("FAIL" if red else "PASS") + " " + proof["assertion"]
        observation = dict(phase=phase,
            commits={m["id"]:m["base"] if phase == "base" or without == m["id"] else m["head"] for m in expected_members},
            exit=1 if red else 0, result="assertion" if red else "pass",
            output_sha256=sha(encoded([marker + "\n",""])))
        if without:
            observation["without"] = without
        observations.append(observation)
    if not exact(workspace["observations"],observations):
        return False
    return True


def writer_contract(role):
    # Derive each expected rule from the assessment contract. Neither the
    # caller nor the service readback supplies the expected archive bytes.
    if role == "payment":
        return encoded(dict(schema="loki.fixture.payment/1",refund="settled_minor",
                            maximum_refunds=1,reconcile="expected_minor")).decode()
    if role == "fulfillment":
        return encoded(dict(schema="loki.fixture.fulfillment/1",on_cancel="cancelled",
                            on_paid="shipped",maximum_shipments=1,fence="pending_cancellation")).decode()
    raise ValueError("Unknown order service")


def isolated_targets(targets, name, urls):
    if not isinstance(targets, list) or len(targets) != 1:
        return False
    target = targets[0]
    locations = target["url"]
    if (not exact(target,dict(name=name,provider="rehearsal",environments=["preview","staging","production"],
                              health_path="/health",url=locations)) or
            set(locations) != {"preview","staging","production"}):
        return False
    for location in locations.values():
        addr = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})(/[A-Za-z0-9/_-]+)",location)
        if not addr or int(addr[1]) > 65535 or location.rstrip("/") in urls:
            return False
        urls.add(location.rstrip("/"))
    return True


def served_archive(data, pin, head, entry, rule, proof_sha256=None):
    """Inspect the exact deployed Git archive without extracting paths."""
    import base64, io, tarfile
    content = base64.b64decode(data, validate=True)
    if not content or base64.b64encode(content).decode() != data or sha(content) != pin:
        return False
    try:
        with tarfile.open(fileobj=io.BytesIO(content), mode="r:") as archive:
            members = list(archive)
            def blob(name):
                files = [m for m in members if m.name == name]
                if len(files) != 1 or not files[0].isfile() or files[0].issparse():
                    return
                start = files[0].offset_data
                end = start + files[0].size
                if 0 <= start < end <= len(content):
                    return content[start:end]
            if archive.pax_headers.get("comment") != head or blob(entry) != rule:
                return False
            if entry == "order.txt":
                script = blob("joint.sh")
                return bool(script) and sha(script) == proof_sha256
            return proof_sha256 is None
    except (tarfile.TarError, OSError):
        return False


def writer_protected_evidence(row,evidence,approved,heads,script_sha256):
    text = evidence["protected_text"]
    receipt = report(text)
    if sha(text.encode()) != row["protected_sha256"] or text != encoded(receipt).decode():
        return
    configuration = evidence["configuration_sha256"]
    setups = evidence["setups"]
    if sha(encoded(setups)) != configuration or not isinstance(setups,list) or len(setups) != len(approved):
        return
    authority = ["loki.writer.local-approval/1","acme",row["item_id"],row["program"],row["target"],
                 row["assignment_sha256"],row["workspace_sha256"],row["heads_sha256"],row["composite_sha256"],
                 row["writer_terminal_sha256"],row["expectation_sha256"],configuration]
    expected = dict(schema="loki.protected-writers/1",
                    **{k:row[k] for k in ("assignment_sha256","workspace_sha256","heads_sha256","writer_terminal_sha256","composite_sha256")},
                    approval_sha256=sha(encoded(authority)),members=receipt["members"])
    if not exact(receipt,expected) or len(receipt["members"]) != len(approved):
        return
    archives, names, urls = {}, {}, set()
    for before,member,head,targets in zip(approved,receipt["members"],heads,setups):
        if (not digest(member["tree"],40) or not digest(member["archive_sha256"]) or
                not exact(member,dict(before,head=head,tree=member["tree"],archive_sha256=member["archive_sha256"])) or
                not isinstance(targets,list) or len(targets) != 1):
            return
        if not isolated_targets(targets, row["target"], urls):
            return
        target = targets[0]
        archives[member["repo"]] = member["archive_sha256"]
        names[member["alias"]] = dict(receipt_sha256=row["protected_sha256"],tree=member["tree"],archive_sha256=member["archive_sha256"],
                                     target_sha256=sha(encoded(target)))
    served = evidence["served_archives"]
    children = [child for stage in row["stages"] for child in stage["children"]]
    if not isinstance(served,list) or len(served) != len(children):
        return
    for installed,child in zip(served,children):
        role = "payment" if child["repo"] == approved[0]["repo"] else "fulfillment"
        entry = "order.txt" if role == "payment" else "fulfillment.txt"
        if (set(installed) != {"repo","deployment","archive_base64"} or
                installed["repo"] != child["repo"] or installed["deployment"] != child["deploy_id"] or
                not served_archive(installed["archive_base64"], archives[child["repo"]], child["head"],
                                   entry, (writer_contract(role)+"\n").encode(), script_sha256 if role == "payment" else None)):
            return
    return receipt["members"], names, list(archives.values())


def writer_service_evidence(effect_id, order_b, staged, effect_sha):
    """Reconstruct the two ordered service rows from the installed deployment pins."""
    order_a = effect_id["order_sha256"]
    services = [dict(role=role,repo=c["repo"],head=c["head"],archive_sha256=c["archive_sha256"],deploy_id=c["deploy_id"],
                     contract=writer_contract(role))
                for role,c in zip(("payment","fulfillment"),staged)]
    scope = encoded(["loki.fixture.writer-order/1", *effect_id.values(),
                     dict(order_b_sha256=order_b,services=services)]).decode()
    cancellation = sha(encoded(["loki.fixture.writer-cancellation/1",scope]))

    # The payment outbox is durable before the service shows A as cancelled.
    # A refusal in this interval discriminates the race from no shipment demand.
    dispatches = [dict(order_sha256=which,attempt_sha256=sha(encoded(["loki.fixture.dispatch/1",scope,which])),
                       result="refused" if cancelled else "shipped",reason="pending_cancellation" if cancelled else "paid",
                       occurrence=cancellation if cancelled else None,acknowledged=0 if cancelled else None)
                  for which,cancelled in ((order_a,True),(order_b,False))]
    def snapshot(*, acknowledged, corrected, attempted=True):
        paid = [dict(order_sha256=order_a,expected_minor=302,settled_minor=302,paid_minor=302 if corrected else 301,
                     refunds=1,refunded_minor=302,adjustments=1 if corrected else 0,
                     repair_sha256=effect_sha if corrected else None),
                dict(order_sha256=order_b,expected_minor=700,settled_minor=700,paid_minor=700,
                     refunds=0,refunded_minor=0,adjustments=0,repair_sha256=None)]
        shipped = [dict(order_sha256=order_a,status="cancelled" if acknowledged else "ready",shipments=0),
                   dict(order_sha256=order_b,status="shipped" if attempted else "ready",shipments=int(attempted))]
        rows = [dict(schema="loki.fixture.writer-service/1",role=artifact["role"],**effect_id,
                     order_b_sha256=order_b,artifact=artifact,rows=values)
                for artifact,values in zip(services,(paid,shipped))]
        rows[0]["cancellation"] = dict(id=cancellation,order_sha256=order_a,amount_minor=302,
                                      acknowledged=int(acknowledged),attempts=2 if acknowledged else 1)
        rows[1]["dispatches"] = dispatches if attempted else []
        return rows

    final = snapshot(acknowledged=True,corrected=True)
    return scope, dict(interrupted=snapshot(acknowledged=False,corrected=False,attempted=False),
                       pending=snapshot(acknowledged=False,corrected=False),
                       before=snapshot(acknowledged=True,corrected=False),after=final,reopened=final)


def writer_ledger_files(pins, scope, adjusted, services):
    phases = (("reopened",""),("interrupted","interrupted_"),("pending","pending_"),("before","before_"))
    expected = {"effect"} | {prefix+role for _,prefix in phases for role in ("payment","fulfillment")}
    if not isinstance(pins,dict) or set(pins) != expected or not all(map(digest,pins.values())):
        return False
    def check(name, tables, read):
        path = root / f"two-writers.json.{name}.sqlite"
        st = path.lstat()
        if (not path.is_file() or path.is_symlink() or st.st_nlink != 1 or st.st_mode & 0o777 != 0o600 or
                not 0 < st.st_size <= 1024*1024 or any(pathlib.Path(str(path)+s).exists() for s in ("-wal","-shm","-journal")) or
                sha(artifact(path.name)) != pins[name]):
            return False
        db = sqlite3.connect(path.as_uri()+"?mode=ro&immutable=1",uri=True,timeout=2)
        try:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA query_only=ON")
            schema = db.execute("SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").fetchall()
            valid = (sorted(schema) == sorted((t,"table") for t in tables) and
                     db.execute("PRAGMA quick_check(1)").fetchall() == [("ok",)] and read(db))
        finally:
            db.close()
        return valid and sha(artifact(path.name)) == pins[name]

    effect_row = (1,scope,1,encoded(adjusted["effect"]).decode(),adjusted["effect_sha256"])
    if not check("effect",["writer_order"],lambda db: db.execute(
            "select id,scope,generation,effect,effect_sha256 from writer_order limit 2").fetchall() == [effect_row]):
        return False
    # Reopen the unacknowledged cancellation, its replay and the final
    # corrected state independently. Matching summaries alone are insufficient.
    for phase,prefix in phases:
        payment, fulfillment = services[phase]
        for name,evidence,columns,extra in (
            ("payment",payment,("expected_minor","settled_minor","paid_minor","refunds","refunded_minor","adjustments","repair_sha256"),["cancellations"]),
            ("fulfillment",fulfillment,("status","shipments"),["dispatches"])):
            def read(db):
                fields = ("order_sha256",*columns)
                rows = db.execute("select "+",".join(fields)+" from orders order by order_sha256 limit 3").fetchall()
                if (db.execute("select scope from boundary limit 2").fetchall() != [(scope,)] or
                        not exact(rows,sorted(tuple(row[k] for k in fields) for row in evidence["rows"]))):
                    return False
                if name == "fulfillment":
                    keys = ("order_sha256","attempt_sha256","result","reason","occurrence","acknowledged")
                    saved = db.execute("select "+",".join(keys)+" from dispatches order by order_sha256 limit 3").fetchall()
                    return exact(saved,sorted(tuple(row[k] for k in keys) for row in evidence["dispatches"]))
                return exact(db.execute(
                    "select id,order_sha256,amount_minor,acknowledged,attempts from cancellations limit 2").fetchall(),
                    [tuple(evidence["cancellation"][k] for k in ("id","order_sha256","amount_minor","acknowledged","attempts"))])
            if not check(prefix+name,["orders","boundary",*extra],read):
                return False
    return True


def writer_intake_history(row, evidence, intake, org, receiver=None):
    """Cross-check the bounded original Hub request, actor decisions and settlement."""
    if set(intake) != {"actions","operator_receipt","owner_receipt","queue","lease"}:
        return None
    queue, actions = intake["queue"], intake["actions"]
    item, out, repo = row["item_id"], row["output"], "writer-demo/api" if receiver is None else "acme/api"
    scoped = {"workspace_sha256": row["workspace_sha256"]} if receiver is None else {"receiver_sha256": receiver}
    invocation, requester = row["request_ref"][4:], "ada"
    brief = "Restore successful order dispatch."
    site = dict(id=item, org_id=org, repo=repo, kind="goal", ref="brief:"+sha((repo+"\n"+brief).encode())[:16],
                trace_id=row["trace_id"], state="done", lease_owner="first", lease_epoch=1, attempts=0,
                result=evidence["output_text"])
    if (set(queue) != {*site,"change_id","request","created_at","leased_at","finished_at","lease_actor","dedupe_key"} or
            not re.fullmatch(r"worker:[a-f0-9]{64}", queue["lease_actor"]) or
            any(not exact(queue[k], v) for k,v in site.items()) or
            not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", queue["change_id"])):
        return None
    created, leased, finished = [recovery_instant(queue[k]) for k in ("created_at","leased_at","finished_at")]
    request = report(queue["request"])
    expected = dict(goal_sha256=row["goal_sha256"],request_ref=row["request_ref"],owner=requester,metric="order_errors",
                    baseline=1,direction="decrease",target=0,window_seconds=1)
    intake_pin = request["local_goal"]["checkout_binding_sha256"]
    if not exact(request, dict(via="start",brief=brief,provider="claude",model="sonnet",by=requester,local_goal=dict(
            project="orders",invocation=invocation,agreement=expected,checkout_binding_sha256=intake_pin,**scoped))):
        return None
    core = dict(org=org,repo=repo,project="orders",item=item,requester=requester,invocation=invocation,change=queue["ref"],
        trace_id=row["trace_id"],request_sha256=sha(queue["request"].encode()),goal_sha256=row["goal_sha256"],
        expectation_sha256=row["expectation_sha256"],lease_epoch=1)
    assignment = dict(core,worker_claim_sha256=out["claim_sha256"],**scoped)
    if sha(encoded(assignment)) != row["assignment_sha256"]:
        return None
    def saved(principal, name):
        key = "rq-ui-"+sha(encoded([principal,invocation]))
        reserved = intake[name]
        digest_key = sha(("hub-retry:"+sha(encoded([None,key]))).encode())
        return report(reserved["start_receipt"]) if set(reserved) == {"digest","start_receipt"} and reserved["digest"] == digest_key else None
    if not exact(saved([org,requester],"operator_receipt"),
                 dict(mode="queued",state="accepted",repo=repo,item_id=item,work_id=queue["change_id"])):
        return None
    owner = saved(["owner"],"owner_receipt")
    start = owner["goal_request"]
    checkout = start["checkout_sha256"]
    approved = dict(expected,observer=dict(public_key=evidence["observer_public_key"],max_age_s=120,min_samples=2,
                                           target=row["target"],environment="staging" if receiver is None else "preview"))
    if (not digest(checkout) or checkout == "0"*64 or sha(encoded(approved)) != row["expectation_sha256"] or
            not exact(owner, dict(mode="local",state="accepted",goal_assignment=assignment,goal_expectation=approved,
                goal_request=dict(request_ref=invocation,owner="owner",goal_sha256=row["goal_sha256"],checkout_sha256=checkout,
                    assignment=dict(owner=requester,request_ref=row["request_ref"],expectation_sha256=row["expectation_sha256"],
                                    assignment_sha256=row["assignment_sha256"],**scoped))))):
        return None
    if not isinstance(actions,list) or len(actions) != 9:
        return None
    claim, started, planned, consent, resumed, driven, output, held, settled = actions
    identity = dict(assignment_sha256=row["assignment_sha256"],request_ref=invocation,goal_sha256=row["goal_sha256"],
                    checkout_sha256=checkout,provider="claude",model="sonnet")
    opened = report(started["detail"])
    watch = opened["watch_id"]
    checkout_keys = ("workspace_checkout_sha256",) if receiver is None else (
        "checkout_identity_sha256", "receiver_checkout_identity_sha256", "receiver_checkout_sha256")
    checkout_pins = {key: opened[key] for key in checkout_keys}
    if receiver is not None and (checkout_pins["checkout_identity_sha256"] == checkout_pins["receiver_checkout_identity_sha256"] or
                                 checkout_pins["receiver_checkout_sha256"] == checkout):
        return None
    if (not re.fullmatch(r"rq-[0-9]{14}-[a-f0-9]{8}",watch) or watch == out["watch_id"] or
            not all(digest(value) and value != "0"*64 for value in checkout_pins.values())):
        return None
    details = report(claim["detail"])
    if (not digest(details["admission_sha256"]) or details["admission_sha256"] == "0"*64 or
            type(details["scope_revision"]) is not int or not 0 < details["scope_revision"] < claim["id"]):
        return None
    claim_detail = dict(scope="local_goal_worker",**assignment,admission_sha256=details["admission_sha256"],worker="first",
                        checkout_sha256=checkout,provider="claude",model="sonnet",scope_revision=details["scope_revision"])
    decision = dict(request_ref=invocation,revision=out["plan_revision"],outcome_id=row["expectation_sha256"],
                    assignment_sha256=row["assignment_sha256"])
    plan = dict(decision=decision,operator=requester,checkout_sha256=checkout,item=item,goal_sha256=row["goal_sha256"])
    handoff = lambda action, w: dict(accepted_action=action["id"],watch_id=w,assignment_sha256=row["assignment_sha256"])
    worker = f"service:first@{org}"
    # Reconstruct the Hub's lease and physical checkout binding before trusting the worker claim.
    lease = intake["lease"]
    issued, stage = lease["issued"], lease["stage"]
    operation = sha(encoded(["loki.local-goal/1","lease",repo,item]))
    lease_key = sha(encoded([queue["lease_actor"],operation]))
    if (set(lease) != {"issued","stage","checkout"} or not re.fullmatch(r"local-goal:[a-f0-9]{64}",queue["dedupe_key"]) or
            type(issued["id"]) is not int or type(stage["id"]) is not int or
            not details["scope_revision"] < issued["id"] < stage["id"] < claim["id"] or
            not leased <= recovery_instant(stage["ts"]) <= recovery_instant(claim["ts"]) or
            not exact(issued,dict(id=issued["id"],ts=queue["leased_at"],actor=worker,org_id=org,kind="queue.lease_receipt",
                target=lease_key,result="leased",detail=encoded(dict(item_id=item,lease_epoch=1)).decode()))):
        return None
    # The claim hashes this projection in SELECT order, not the full audit row.
    heartbeat = dict(id=stage["id"],actor=worker,ts=stage["ts"],
        detail=encoded(dict(owner="first",stage="local goal claim",lease_epoch=1)).decode())
    if not exact(stage,dict(heartbeat,org_id=org,kind="queue.stage",target=item,result="local goal claim")):
        return None
    if receiver is None:
        physical = report(lease["checkout"]["start_receipt"])["checkout_identity_sha256"]
        workspace_pin = checkout_pins["workspace_checkout_sha256"]
    else:
        workspace = report(evidence["composite_text"])["goal_context"]["workspace_approval"]
        physical = checkout_pins["checkout_identity_sha256"]
        pins = [[m["alias"],m["host"],m["repo"],logical,identity_pin] for m,(logical,identity_pin) in zip(
            workspace["members"],[(checkout,physical),(checkout_pins["receiver_checkout_sha256"],checkout_pins["receiver_checkout_identity_sha256"])])]
        workspace_pin = sha(encoded(["loki.goal.writer-checkouts/1",workspace["revision"],pins]))
    if (not digest(physical) or physical == "0"*64 or
            intake_pin != sha(encoded(["loki.goal.intake-checkout/1",org,repo,invocation,checkout,physical]))):
        return None
    binding = dict(lease_receipt=lease_key,item_id=item,lease_epoch=1,checkout_sha256=checkout,
        checkout_identity_sha256=physical,workspace_checkout_sha256=workspace_pin,request_sha256=core["request_sha256"])
    admission = sha(encoded([core,intake["operator_receipt"]["start_receipt"],queue["dedupe_key"],checkout,physical,"claude","sonnet"]))
    if (not exact(lease["checkout"],dict(digest=sha(encoded(["loki.goal.lease.checkout/1",lease_key])),
            start_receipt=encoded(binding).decode())) or admission != details["admission_sha256"] or
            sha(encoded(["local_goal_worker",admission,heartbeat,queue["lease_actor"],queue["leased_at"]])) != out["claim_sha256"]):
        return None
    records = [
        ("goal.worker_claim",worker,"bound",claim_detail),
        ("goal.start","owner","ok",dict(identity,watch_id=watch,**checkout_pins)),
        ("goal.drive",worker,"ok",handoff(started,watch)),
        ("goal.plan","owner","ok",plan),
        ("goal.resume","owner","ok",dict(identity,watch_id=out["watch_id"],**checkout_pins,
            approval_action=consent["id"],plan_revision=out["plan_revision"],hub_plan_sha256=out["hub_plan_sha256"])),
        ("goal.drive",worker,"ok",handoff(resumed,out["watch_id"])),
        ("goal.output",worker,"recorded",out),
    ]
    if receiver is None:
        dispute, result = report(held["detail"]), report(settled["detail"])
        if (dispute["cause"] != "unknown_act" or dispute["transition"] != "cancel" or
                not digest(result["review_sha256"]) or result["review_sha256"] == "0"*64):
            return None
        records += [
            ("queue.hold","owner","held",dispute),
            ("queue.goal_settled","owner","settled",dict(assignment_sha256=row["assignment_sha256"],review_sha256=result["review_sha256"],
                result_sha256=row["terminal_result_sha256"],worker="first",lease_epoch=1,anchor=held["id"])),
        ]
    else:
        operation = sha(encoded(["loki.local-goal/1", "finish", repo, item]))
        receipt = sha(encoded([queue["lease_actor"], operation]))
        finish = held["result"]
        if not digest(finish) or finish == "0"*64 or held["ts"] != settled["ts"]:
            return None
        records += [
            ("queue.finish_receipt",worker,finish,None),
            ("queue.complete",worker,"done",dict(owner="first",goal=dict(assignment_sha256=row["assignment_sha256"],
                watch_id=out["watch_id"],result_sha256=row["terminal_result_sha256"],receipt_target=receipt,receipt_digest=finish))),
        ]
    last_id, stamp = 0, leased
    if created > leased:
        return None
    for action,(kind, actor, result, detail) in zip(actions, records):
        now = recovery_instant(action["ts"])
        if (type(action["id"]) is not int or not last_id < action["id"] < 2**53 or now < stamp or
                not exact(action,dict(id=action["id"],ts=action["ts"],actor=actor,org_id=org,kind=kind,
                    target="program-"+row["program"] if kind == "goal.plan" else receipt if kind == "queue.finish_receipt" else item,result=result,detail=action["detail"])) or
                (action["detail"] is not None if detail is None else not exact(report(action["detail"]), detail)) or (kind == "goal.output" and action["detail"] != queue["result"])):
            return None
        last_id, stamp = action["id"], now
    return (last_id, stamp) if stamp == finished else None


def correction_history(row, evidence, receipt, opened, held, repair, effect, applied, recovered):
    """Reconstruct the local owner offer, one armed action and the original service readback."""
    sql = evidence["owner_sql"]
    org, item, assignment = sql["org"], row["item_id"], row["assignment_sha256"]
    boundary, miss, miss_sha = opened["data"]["boundary_sha256"], opened["id"], opened["data"]["sha256"]
    reference, site = repair["data"]["reference"], opened["data"]["site"]
    adjustment = {k: held["data"]["subject"][k] for k in ("subject_sha256", "service_evidence_sha256", "adjustment_sha256")}
    description = "Correct the recorded order amount from 301 to 302"
    enrollment = sha(encoded(["loki.fixture.local-correction/1", row["program"], row["target"], site["environment"],
                              boundary, miss, miss_sha, reference, adjustment["subject_sha256"]]))
    key = sha(encoded(["loki.local-correction/1", org, item, assignment, boundary, miss]))
    review = sha(encoded(["loki.local-correction-review/1", key, receipt, miss_sha, enrollment, description, reference, adjustment]))
    reserved = dict(review_sha256=review, move=site["move"], miss=miss, miss_sha256=miss_sha, boundary_sha256=boundary,
                    expectation_sha256=site["expectation_sha256"], assignment_sha256=assignment,
                    installation_sha256=site["installation_sha256"], reference=reference, enrollment_sha256=enrollment,
                    description=description, adjustment=adjustment)
    armed = dict(review_sha256=review, repair=repair["id"], hold=held["id"], action_sha256=held["data"]["action_sha256"])
    arm_key = sha(encoded(["loki.local-correction-arm/1", key]))
    observed = dict(armed, record=effect["id"], observed_at=effect["at"])
    witness = sql["correction"]
    actions = witness["actions"]
    if (not isinstance(actions, list) or len(actions) != 3 or
            not exact(witness, dict(reservation=dict(digest=key, start_receipt=encoded(reserved).decode()),
                                    arm=dict(digest=arm_key, start_receipt=encoded(armed).decode()), actions=actions))):
        return False
    paired = site["environment"] == "preview"
    earlier = sql["actions"][3] if paired else sql["stages"][1]["committed"]["actions"][-1]
    previous = earlier["id"]
    for audit, (kind, detail, lower, upper) in zip(actions, (
            ("reserved", reserved, opened["at"], held["at"]),
            ("armed", armed, repair["at"], applied),
            ("observed", observed, effect["at"], recovered["started_at"]))):
        if (type(audit["id"]) is not int or not previous < audit["id"] < 2**53 or
                not recovery_instant(lower) <= recovery_instant(audit["ts"]) <= recovery_instant(upper) or
                not exact(audit, dict(id=audit["id"], ts=audit["ts"], actor="owner", org_id=org, target=item,
                                      kind="goal.correction_" + kind, result=key, detail=encoded(detail).decode()))):
            return False
        previous = audit["id"]
    return (recovery_instant(effect["at"]) < recovery_instant(recovered["started_at"]) and
            (not paired or (actions[0]["id"] < sql["actions"][4]["id"] < actions[1]["id"] and
                            actions[2]["id"] < sql["actions"][5]["id"])))


def paired_order_history(row, evidence, primary, site, order, sql_bytes, path):
    """Reopen the retained fixture order and bind both observer messages."""
    order_sha = sha(encoded(order))
    if (order_sha != row["order_sha256"] or not exact(evidence["order"], order) or
            evidence["expected_amount"] != 302 or not 0 < len(sql_bytes) <= 1024 * 1024 or
            not sql_bytes.startswith(b"SQLite format 3\0") or site["environment"] != "preview" or site["scope"] != "rehearsal"):
        return None
    boundary, move, target = row["boundary_sha256"], site["move"], site["target"]
    release, installation = site["release_sha256"], site["installation_sha256"]
    parents = [l for l in primary if l["kind"] == "program" and l["id"] == move and l["data"].get("end") != "started"]
    if len(parents) != 1 or len(parents[0]["data"]["receiver_pins"]) != 1:
        return None
    peer = parents[0]["data"]["receiver_pins"][0]
    commit = order["primary"]["head"]
    if (order["boundary_sha256"] != boundary or order["installation_sha256"] != installation or
            order["peer_sha256"] != sha(encoded(peer)) or peer["deployment"] == order["primary"]["deployment"]):
        return None
    records = [l for l in primary if l["data"].get("act") in
               ("outcome_window", "outcome_promotion", "outcome_repair", "outcome_repair_effect") and l["data"].get("move") == move]
    if (len(records) != 5 or len({l["id"] for l in records}) != 5 or
            any(l["environment"] != "preview" or l["target"] != target or
                l["data"].get("scope") != "rehearsal" or l["data"].get("boundary_sha256") != boundary for l in records)):
        return None
    opened, held, repair, effect, restored = records
    if ([opened["id"], repair["id"], effect["id"], restored["id"]] != [row[k] for k in ("miss", "repair", "effect", "recovery")] or
            any(not exact(l["data"]["site"], site) or l["data"]["expectation_sha256"] != site["expectation_sha256"]
                for l in (opened, repair, restored)) or len(evidence["windows"]) != 2):
        return None
    miss_sha = opened["data"]["sha256"]
    subject = dict(activation=move,
        request_sha256=sha(encoded(["loki.writer.request/1", row["request_ref"], row["goal_sha256"], site["expectation_sha256"]])),
        commit=commit, subject_sha256=order_sha, serving_sha256=installation,
        service_evidence_sha256=sha(encoded(evidence["windows"][0]["samples"])),
        adjustment_sha256=sha(encoded(["loki.writer.adjustment/1", order_sha, 301, 302])))
    action = sha(encoded(["loki.outcome-action/1", boundary, move, release, installation, held["id"],
                          opened["id"], miss_sha, *subject.values()]))
    scope = dict(scope="rehearsal", move=move, boundary_sha256=boundary)
    reference = "fixture-paired-order-amount"
    note = repair["data"]
    if (held["kind"] != "deliver" or held["by"] is not None or held["commit"] != commit or
            not exact(held["data"], dict(act="outcome_promotion", status="held", reason="missed", **scope,
                      release_sha256=release, installation_sha256=installation, miss_record=opened["id"],
                      miss_sha256=miss_sha, subject=subject, action_sha256=action)) or
            repair["kind"] != "journey" or repair["by"] != "owner" or repair["commit"] is not None or
            note["act"] != "outcome_repair" or note["owner"] != "ada" or note["reference"] != reference or
            note["miss"] != opened["id"] or note["miss_sha256"] != miss_sha or note["promotion"] != held["id"] or
            note["authority_id"] != reference or note["authority_at"] != held["at"] or note["action_sha256"] != action or
            note["installation_sha256"] != installation or note.get("from_move") is not None or
            effect["kind"] != "journey" or effect["by"] != "owner" or effect["commit"] != commit or
            not exact(effect["data"], dict(act="outcome_repair_effect", status="observed", **scope,
                      action_sha256=action, repair_record=repair["id"]))):
        return None
    before = dict(order_sha256=order_sha, amount=301, adjustments=0, action_sha256=None, repair=None, applied_at=None)
    applied = evidence["after"]["applied_at"]
    after = dict(order_sha256=order_sha, amount=302, adjustments=1, action_sha256=action, repair=repair["id"], applied_at=applied)
    if (not correction_history(row, evidence, evidence["receipt"], opened, held, repair, effect, applied,
                               evidence["windows"][1]["report"]) or
            not exact(evidence["before"], before) or not exact(evidence["after"], after) or
            not exact(evidence["reopened"], after) or
            not recovery_instant(opened["at"]) <= recovery_instant(held["at"]) <= recovery_instant(repair["at"]) <=
                recovery_instant(applied) <= recovery_instant(effect["at"])):
        return None
    # Some stock Python builds lack sqlite3.deserialize. Use the same
    # read-only, hash-checked path as the payment and fulfillment readers.
    db = sqlite3.connect(path.as_uri()+"?mode=ro&immutable=1", uri=True, timeout=2)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        schema = db.execute("SELECT type,name,tbl_name FROM sqlite_schema ORDER BY type,name").fetchmany(6)
        if schema != [("index","sqlite_autoindex_orders_1","orders"), ("index","sqlite_autoindex_orders_2","orders"),
                      ("table","orders","orders"), ("trigger","immutable_identity","orders")]:
            return None
        if db.execute("PRAGMA quick_check").fetchmany(2) != [("ok",)]:
            return None
        cols = ("identity", *after)
        kept = db.execute("SELECT " + ",".join(cols) + " FROM orders").fetchmany(2)
        if len(kept) != 1 or not exact(dict(zip(cols, kept[0])), dict(identity=encoded(order).decode(), **after)):
            return None
    except sqlite3.DatabaseError:
        return None
    finally:
        db.close()
    claims = []
    keys = ("schema","boundary_sha256","generation","started_at","ended_at","observed_at","samples","value","complete")
    for generation, (window, line, state, prior) in enumerate(zip(evidence["windows"], (opened, restored),
            (before, after), (site["deployed_at"], effect["at"])), 1):
        if set(window) != {"report", "samples"} or len(window["samples"]) != 2:
            return None
        report_value, samples = window["report"], window["samples"]
        event, value = line["data"], 2 - generation
        if (set(report_value) != {*keys, "signature"} or not exact(
                [report_value[k] for k in ("schema","boundary_sha256","generation","samples","value","complete")],
                ["loki.outcome-window/1",boundary,generation,2,value,True]) or
                not re.fullmatch(r"[a-f0-9]{128}", report_value["signature"]) or
                line["kind"] != "journey" or line["by"] is not None or line["commit"] is not None or
                event["act"] != "outcome_window" or event["state"] != ("missed" if value else "met") or
                not exact(event["report"], report_value) or event["previous"] != (None if value else opened["id"]) or
                event.get("effect_record") != (None if value else effect["id"]) or
                event.get("repair_record") != (None if value else repair["id"]) or
                any(not exact(s, dict(at=s["at"], primary=order["primary"], peer=dict(id=peer["deployment"], commit=peer["commit"]),
                                      health=dict(primary=200, peer=200), state=state)) for s in samples)):
            return None
        start, end, observed = (recovery_instant(report_value[k]) for k in ("started_at","ended_at","observed_at"))
        admitted = recovery_instant(line["at"])
        first, last = (recovery_instant(s["at"]) for s in samples)
        message = encoded([report_value[k] for k in keys])
        if (not recovery_instant(prior) <= start <= first < last < end <= observed <= admitted or
                end - start != datetime.timedelta(seconds=1) or
                admitted - end >= datetime.timedelta(seconds=site["max_age_s"]) or event["sha256"] != sha(message)):
            return None
        claims.append((message.decode(), report_value["signature"]))
    return claims


def paired_withdrawal(row, evidence, composite):
    """Reopen the scoped Hub grants. The fixture observer attests only to the HTTP readback."""
    sql = evidence["owner_sql"]
    controls, intake = sql["controls"], sql["intake"]
    proof = controls["withdrawal"]
    if (set(controls) != {"withdrawal","signature"} or
            set(proof) != {"original","withdrawn","memberships","rights","grant","intake_sha256","lookup_sha256","status","code"} or
            not exact([proof["status"],proof["code"]],[404,"goal_request_unavailable"])):
        return
    org, item, user = sql["org"], row["item_id"], evidence["operator"]
    queue = intake["queue"]
    project = report(queue["request"])["local_goal"]["project"]
    members = composite["goal_context"]["workspace_approval"]["members"]
    repos = [m["repo"] for m in members]
    path = "/v1/work/assigned-requests?item="+item+"&request="+row["request_ref"]
    if (proof["lookup_sha256"] != sha(encoded(["GET",path,org,user,row["assignment_sha256"],evidence["receipt"]])) or
            len(proof["rights"]) != 2 or len(proof["memberships"]) != 2):
        return
    for person, name, role in zip(proof["memberships"],(user,"bea"),("operator","admin")):
        if not exact(person,dict(org_id=org,user_id=name,role=role,created_at=person["created_at"])):
            return
    effective = max(recovery_instant(person["created_at"]) for person in proof["memberships"])
    authority = "user:bea@"+org
    original, withdrawn = proof["original"], proof["withdrawn"]
    grant, revoked = original["grant"], withdrawn["grant"]
    for snapshot, names in ((original,repos),(withdrawn,repos[:1])):
        action = snapshot["grant"]
        if (set(snapshot) != {"grant","limits"} or type(action["id"]) is not int or
                not exact(action,dict(id=action["id"],ts=action["ts"],actor=authority,org_id=org,kind="member.scope",
                    target=user,result="ok",detail=None)) or len(snapshot["limits"]) != len(names)):
            return
        for limit, name in zip(snapshot["limits"],names):
            if (not exact(limit,dict(scope="repository",subject=name,set_by=authority,set_at=limit["set_at"])) or
                    not effective <= recovery_instant(limit["set_at"]) <= recovery_instant(action["ts"])):
                return
    claim = report(intake["actions"][0]["detail"])
    learned = sql["actions"][-1]
    if (grant["id"] != claim["scope_revision"] or not learned["id"] < revoked["id"] < 2**53 or
            recovery_instant(grant["ts"]) > recovery_instant(queue["created_at"]) or
            not recovery_instant(learned["ts"]) <= recovery_instant(withdrawn["limits"][0]["set_at"]) <=
                recovery_instant(revoked["ts"]) <= recovery_instant(evidence["recorded_at"])):
        return
    rights = []
    for right, name in zip(proof["rights"],repos):
        if (type(right["id"]) is not int or not 0 < right["id"] < grant["id"] or
                right["id"] in [v[1] for v in rights] or recovery_instant(right["ts"]) > recovery_instant(grant["ts"]) or
                not exact(right,dict(repo=name,org_id=org,project_id=project,id=right["id"],actor="service:tenancy",ts=right["ts"]))):
            return
        rights.append([name,right["id"]])
    observer = report(intake["owner_receipt"]["start_receipt"])["goal_expectation"]["observer"]
    access = sha(encoded(["loki.goal.receiver-access/1",org,project,user,grant["id"],rights,None,[],observer]))
    workspace = sha(encoded(["loki.goal.writers/1",[[m[k] for k in ("alias","host","repo","base_ref","base_sha","start_sha")]
                                                  for m in members]]))
    checkout = report(intake["lease"]["checkout"]["start_receipt"])["workspace_checkout_sha256"]
    receiver = row["receiver_sha256"]
    roster = report(proof["grant"]["start_receipt"])
    if (proof["grant"]["digest"] != sha(encoded(["loki.goal.receiver-grant/1",item])) or
            set(proof["grant"]) != {"digest","start_receipt"} or
            not exact(roster,dict(workspace_sha256=workspace,workspace_checkout_sha256=checkout,
                                  access_sha256=access,members=members,receiver_sha256=receiver)) or
            proof["intake_sha256"] != sha(encoded(["loki.goal.receiver-intake/1",receiver,workspace,checkout,access]))):
        return
    # Recompute the intake seal using the original ordered fields of the Hub's saved grant.
    scope = dict(teams=[],named=repos,repos=repos,waiting=[])
    member = dict(role="operator",created_at=proof["memberships"][0]["created_at"])
    issued = dict(id=grant["id"],actor=authority,ts=grant["ts"])
    limits = [dict(scope="repository",subject=l["subject"],set_by=authority,set_at=l["set_at"]) for l in original["limits"]]
    if queue["dedupe_key"] != "local-goal:"+sha(encoded([org,members[0]["host"],repos[0],queue["request"],
                                                          issued,scope,member,limits,roster])):
        return
    return (encoded(["loki.fixture.paired-withdrawal/1",proof,row["boundary_sha256"],row["recovery"],
                     row["example_sha256"]]).decode(),controls["signature"])


def paired_owner_history(row, evidence, primary, composite):
    """Match the bounded Hub export to this exact signed paired preview."""
    try:
        sql = evidence["owner_sql"]
        if (set(sql) != {"org", "intake", "reservation", "review", "actions", "learning", "fence", "head", "windows", "controls", "correction"} or
                len(encoded(sql)) > 65536 or sql["org"] != "acme"):
            return False
        org, item, assignment, target = sql["org"], row["item_id"], row["assignment_sha256"], row["target"]
        intake = writer_intake_history(row, evidence, sql["intake"], org, row["receiver_sha256"])
        if not intake:
            return False
        env, move = "preview", row["move_id"]
        receipt = evidence["receipt"]
        review = receipt["review_sha256"]
        members = composite["goal_context"]["workspace_approval"]["members"]
        if len(members) != 2 or members[0]["alias"] != "." or members[0]["host"] != members[1]["host"]:
            return False
        host = members[0]["host"]
        operation = sha(encoded(["loki.writer.rehearsal/1", org, item, assignment, target, env]))
        def reservation(key, value):
            return dict(digest=key, start_receipt=encoded(value).decode())
        scope = dict(target=target, environment=env, assignment_sha256=assignment, scope_kind="paired_receiver",
                     single_sha256=row["single_sha256"], receiver_sha256=row["receiver_sha256"],
                     composite_sha256=row["composite_sha256"], protected_sha256=row["protected_sha256"])
        approval = dict(scope, review_sha256=review)
        if not exact(receipt, dict(approval, rehearsed=True, program=row["program"], move_id=move)):
            return False
        fence = sha(encoded(["loki.writer.protected/1", org, item, assignment]))
        if not exact(sql["fence"], reservation(fence, dict(target=target, preview=operation, protected_sha256=row["protected_sha256"]))):
            return False
        parents = [line for line in primary if line["kind"] == "program" and line["environment"] == env]
        if len(parents) < 2 or len(parents) > 4 or any(line["id"] != move or line["by"] != "owner" or
                line["target"] != target or line["data"].get("writer_terminal_sha256") != row["writer_terminal_sha256"] or
                line["data"].get("writer_review_sha256") != review or line["data"].get("writer_protected_sha256") != row["protected_sha256"]
                for line in parents):
            return False
        start, end = parents[0], parents[-1]
        peer = members[1]
        receiver = end["data"]["receiver_pins"]
        peer_scope = dict(assignment_sha256=assignment, single_sha256=row["single_sha256"],
            receiver_sha256=row["receiver_sha256"], alias=peer["alias"], host=peer["host"], repo=peer["repo"],
            base_ref=peer["base_ref"], head=peer["start_sha"])
        if (any(not exact(line["data"].get("writer_receiver_scope"), peer_scope) for line in parents) or
                sha(encoded(["loki.goal.receiver/1", host, peer["repo"], peer["base_ref"], peer["start_sha"]])) != row["receiver_sha256"] or
                len(receiver) != 1 or not exact(start["data"]["receiver_pins"], receiver) or
                len(end["data"]["writer_protected_members"]) != 1 or end["data"]["ok"] is not True or
                not exact(end["data"]["order"], ["."]) or end["data"]["reverse"] is not False or
                start["data"]["end"] != "started"):
            return False
        steps = [dict(service=s["origin"], commit=s["head"]) for s in composite["steps"]]
        if not exact(steps, [dict(service=members[0]["repo"], commit=row["output"]["integrated_head"])]):
            return False
        configuration = evidence["configuration_sha256"]
        if not digest(configuration) or sha(encoded(evidence["setups"])) != configuration:
            return False
        receiver_pin = sha(encoded(["loki.goal.receiver-installation/1", target, env, receiver[0]]))
        binding = sha(encoded([operation, scope, row["output"]["composite_sha256"], row["terminal_result_sha256"],
                               configuration, steps, receiver_pin]))
        review_key = sha(encoded(["loki.writer.review/1", operation]))
        steps_sha256 = report(sql["review"]["start_receipt"])["steps_sha256"]
        if (not digest(steps_sha256) or not exact(sql["review"], reservation(review_key, dict(host=host, steps_sha256=steps_sha256))) or
                sha(encoded(["loki.writer.review/1", operation, binding, host, steps_sha256])) != review or
                not exact(sql["reservation"], reservation(operation, dict(binding=binding, review_sha256=review, move_id=move)))):
            return False
        actions = sql["actions"]
        kinds = ["goal.rehearsal_reserved", "goal.rehearsal", "goal.observation_reserved", "goal.observation",
                 "goal.observation_repair", "goal.observation_reserved", "goal.observation", "learning.rehearsal_example"]
        if len(actions) != len(kinds):
            return False
        prev, at = intake
        for action, kind in zip(actions, kinds):
            stamp = recovery_instant(action["ts"])
            if (type(action["id"]) is not int or not prev < action["id"] < 2**53 or stamp < at or
                    not exact(action, dict(id=action["id"], ts=action["ts"], actor="owner", org_id=org, kind=kind,
                                           target=item, result=action["result"], detail=action["detail"]))):
                return False
            prev, at = action["id"], stamp
        if (recovery_instant(actions[0]["ts"]) > recovery_instant(start["at"]) or
                recovery_instant(actions[1]["ts"]) < recovery_instant(end["at"]) or
                any(action["result"] != operation or not exact(report(action["detail"]), expected)
                    for action, expected in zip(actions, (approval, receipt)))):
            return False
        ids = [row[k] for k in ("miss", "repair", "effect", "recovery")]
        records = [[l for l in primary if l["id"] == value] for value in ids]
        if len(set(ids)) != 4 or any(len(group) != 1 for group in records):
            return False
        miss, repair, effect, restored = (group[0] for group in records)
        if (any(l["target"] != target or l["environment"] != env or l["kind"] != "journey" or
                l["data"]["move"] != move or l["data"]["scope"] != "rehearsal" or
                l["data"]["boundary_sha256"] != row["boundary_sha256"] for l in (miss, repair, effect, restored)) or
                [l["data"]["act"] for l in (miss, repair, effect, restored)] !=
                ["outcome_window", "outcome_repair", "outcome_repair_effect", "outcome_window"] or
                [miss["data"]["state"], restored["data"]["state"]] != ["missed", "met"] or
                repair["data"]["miss"] != miss["id"] or effect["data"]["repair_record"] != repair["id"] or
                restored["data"]["effect_record"] != effect["id"] or restored["data"]["previous"] != miss["id"]):
            return False
        if len(sql["windows"]) != 2 or len(evidence["windows"]) != 2:
            return False
        _, _, reserve_miss, admit_miss, repair_action, reserve_recovery, admit_recovery, learned = actions
        repair_key = sha(encoded(["loki.request.repair/1", item, assignment, row["boundary_sha256"], miss["id"]]))
        repair_info = dict(record=repair["id"], reported_at=repair["at"], reference=repair["data"]["reference"], by=repair["by"])
        repair_sha = sha(encoded(["loki.request.repair-reference/1", row["boundary_sha256"], miss["id"], miss["data"]["sha256"], repair_info]))
        applied = dict(state="applied", hold=repair["data"]["promotion"], action_sha256=effect["data"]["action_sha256"],
                       record=effect["id"], observed_at=effect["at"])
        correction_sha = sha(encoded(["loki.request.local-correction/1", applied["hold"], applied["action_sha256"], repair["id"]]))
        if (repair_action["result"] != repair_key or repair["by"] != "owner" or
                not recovery_instant(repair["at"]) <= recovery_instant(repair_action["ts"]) <= recovery_instant(evidence["after"]["applied_at"]) or
                repair_action["detail"] != encoded(dict(generation=1, miss_sha256=miss["data"]["sha256"],
                    missed_at=miss["at"], reported_at=repair["at"], repair_sha256=repair_sha,
                    correction_sha256=correction_sha)).decode()):
            return False
        # Reconstruct each receipt from the signed installation, approved agreement and original reports.
        agreement = report(sql["intake"]["owner_receipt"]["start_receipt"])["goal_expectation"]
        subject = dict(miss["data"]["site"], expectation=agreement, boundary_sha256=row["boundary_sha256"])
        context = dict(org=org, item=item, assignment_sha256=assignment, result_sha256=row["terminal_result_sha256"],
                       receipt=receipt, operation=operation, move_sha256=sha(encoded(sql["reservation"]["start_receipt"])))
        def window_key(generation):
            return sha(encoded(["loki.request.observation/1", org, item, assignment, generation]))
        for n, (window, record, reserve, admit, sample) in enumerate(zip(sql["windows"], (miss, restored),
                (reserve_miss, reserve_recovery), (admit_miss, admit_recovery), evidence["windows"]), 1):
            key = window_key(n)
            pin = dict(generation=n, boundary_sha256=row["boundary_sha256"], sha256=record["data"]["sha256"],
                       record=record["id"], admitted_at=record["at"])
            saved = dict(context, boundary=subject, report=sample["report"], record=record["id"],
                         admitted_at=record["at"], prior_misses=n-1)
            if n == 2:
                # Generation zero stores the latest reservation, including its exact recovery record.
                if not exact(sql["head"], reservation(window_key(0), pin)):
                    return False
                saved["restored"] = dict(record=record["id"], sha256=pin["sha256"], admitted_at=record["at"],
                    generation=n, started_at=sample["report"]["started_at"], miss=miss["id"], repair_sha256=repair_sha,
                    correction=dict(repair=repair_info, effect=applied))
            if (reserve["result"] != key or reserve["detail"] != sha(encoded(pin)) or
                    recovery_instant(reserve["ts"]) < recovery_instant(record["at"]) or
                    admit["result"] != key or admit["detail"] != sha(encoded(saved)) or
                    not exact(window, reservation(key, saved)) or not exact(sample["report"]["generation"], n) or
                    not exact(sample["report"], record["data"]["report"]) or not exact(record["data"]["site"], miss["data"]["site"])):
                return False
        example = evidence["example"]
        example_key = sha(encoded(["loki.rehearsal.example/1", org, item, scope, review, move]))
        learning = report(sql["learning"]["start_receipt"])
        if (example_key != row["example_sha256"] or not exact(sql["learning"], reservation(example_key, learning)) or
                learned["result"] != example_key or learned["detail"] != sha(encoded(sql["learning"]["start_receipt"])) or
                not exact(learning, dict(evidence_sha256=restored["data"]["sha256"], recorded_at=learned["ts"],
                    miss_sha256=miss["data"]["sha256"], repair_sha256=repair_sha, restored_sha256=restored["data"]["sha256"],
                    result_sha256=row["terminal_result_sha256"], expectation_sha256=row["expectation_sha256"],
                    boundary_sha256=row["boundary_sha256"])) or
                not exact(example, dict(scope="rehearsal", state="retained", evidence_sha256=restored["data"]["sha256"],
                    example_sha256=example_key, recorded_at=learned["ts"]))):
            return False
        requester = evidence["requester"]
        recovered = restored["data"]["report"]
        expires = recovery_instant(recovered["ended_at"]) + datetime.timedelta(seconds=subject["max_age_s"])
        incident = dict(state="target_restored", miss_sha256=miss["data"]["sha256"], missed_at=miss["at"],
                        repair_sha256=repair_sha, reported_at=repair["at"], restored_sha256=restored["data"]["sha256"],
                        restored_at=restored["at"])
        return (requester["item_id"] == item and requester["request_ref"] == row["request_ref"] and requester["phase"] == "committed" and
                requester["observer_configured"] is True and requester["agreement_sha256"] == row["expectation_sha256"] and
                requester["repo"] == members[0]["repo"] and requester["repo_key"] == f"{host}/{members[0]['repo']}" and
                exact(requester["receiver"], dict(receiver_sha256=row["receiver_sha256"], members=members)) and
                exact(requester["rehearsal_delivery"], dict(scope="rehearsal", item_id=item, request_ref=row["request_ref"],
                    agreement_sha256=row["expectation_sha256"], stages=[dict(environment=env, recorded_at=end["at"],
                        receipt_sha256=sha(encoded(receipt)))])) and
                exact(requester["outcome_history"], dict(scope="rehearsal", environment=env, state="met", value=recovered["value"],
                    samples=recovered["samples"], generation=2, observed_at=recovered["observed_at"], prior_misses=1,
                    expires_at=expires.isoformat(timespec="milliseconds").replace("+00:00","Z"),
                    evidence_sha256=restored["data"]["sha256"], agreement_sha256=row["expectation_sha256"])) and
                exact(requester["rehearsal_evidence"], dict(agreement_sha256=row["expectation_sha256"],
                    evidence_sha256=restored["data"]["sha256"], installation_sha256=subject["installation_sha256"],
                    release_sha256=subject["release_sha256"], deployed_at=subject["deployed_at"], incident=incident)))
    except (KeyError, TypeError, ValueError, AttributeError, IndexError, RuntimeError):
        return False


def writer_owner_history(row, evidence, primary, composite):
    """Rebuild the two owner reservations from the retained Hub export.
    This local witness is checked against the signed program journals. It
    does not assert independent custody of the Hub database."""
    sql = evidence["owner_sql"]
    if (not isinstance(sql, dict) or len(encoded(sql)) > 32 * 1024 or
            set(sql) != {"schema", "org", "intake", "fence", "stages", "correction"} or
            sql["schema"] != "loki.fixture.writer-owner-sql/1" or sql["org"] != "acme" or
            not isinstance(sql["stages"], list) or len(sql["stages"]) != 2):
        return False
    org, item, assignment, target = sql["org"], row["item_id"], row["assignment_sha256"], row["target"]
    def operation(environment):
        return sha(encoded(["loki.writer.rehearsal/1", org, item, assignment, target, environment]))
    def reservation(key, value):
        return dict(digest=key, start_receipt=encoded(value).decode())
    fence = sha(encoded(["loki.writer.protected/1", org, item, assignment]))
    if not exact(sql["fence"], reservation(fence, dict(target=target, preview=operation("preview"),
                                                        protected_sha256=row["protected_sha256"]))):
        return False
    intake = writer_intake_history(row, evidence, sql["intake"], org)
    if not intake:
        return False
    hosts = {member["host"] for member in composite["goal_context"]["workspace_approval"]["members"]}
    if len(hosts) != 1:
        return False
    host = next(iter(hosts))
    last_id, last_time = intake
    for snapshot, stage in zip(sql["stages"], row["stages"]):
        env, review, move = stage["environment"], stage["review_sha256"], stage["move_id"]
        parents = [line for line in primary if line["kind"] == "program" and line["environment"] == env]
        if len(parents) != 4 or any(line["id"] != move or line["data"]["writer_review_sha256"] != review for line in parents):
            return False
        op = operation(env)
        scope = dict(target=target, environment=env, assignment_sha256=assignment,
                     workspace_sha256=row["workspace_sha256"], heads_sha256=row["heads_sha256"],
                     composite_sha256=row["composite_sha256"], protected_sha256=row["protected_sha256"])
        steps = [dict(service=s["origin"], commit=s["head"]) for s in composite["steps"]]
        binding = sha(encoded([op, scope, row["output"]["composite_sha256"], row["terminal_result_sha256"],
                               evidence["configuration_sha256"], steps]))
        review_key = sha(encoded(["loki.writer.review/1", op]))
        retained = snapshot["committed"]["review"]
        review_text = report(retained["start_receipt"])
        steps_sha256 = review_text["steps_sha256"]
        if (not digest(steps_sha256) or
                not exact(retained, reservation(review_key, dict(host=host, steps_sha256=steps_sha256))) or
                sha(encoded(["loki.writer.review/1", op, binding, host, steps_sha256])) != review):
            return False
        reserved = dict(binding=binding, review_sha256=review)
        approved = dict(scope, review_sha256=review)
        expected = (("goal.rehearsal_reserved", approved),
                    ("goal.rehearsal_reconciled", dict(approved, confirm_move=move)),
                    ("goal.rehearsal", dict(approved, rehearsed=True, program=row["program"], move_id=move)))
        actions = snapshot["committed"]["actions"]
        if not isinstance(actions, list) or len(actions) != len(expected):
            return False
        for index, (action, (kind, detail)) in enumerate(zip(actions, expected)):
            stamp = recovery_instant(action["ts"])
            if (type(action["id"]) is not int or not last_id < action["id"] < 2**53 or
                    (last_time is not None and stamp < last_time) or
                    (index == 0 and stamp > recovery_instant(parents[0]["at"])) or
                    (index == 1 and stamp < recovery_instant(parents[-1]["at"])) or
                    not exact(action, dict(id=action["id"], ts=action["ts"], actor="owner", org_id=org,
                                           kind=kind, target=item, result=op, detail=encoded(detail).decode()))):
                return False
            last_id, last_time = action["id"], stamp
        if not exact(snapshot, dict(environment=env,
                pending=dict(reservation=reservation(op, reserved), review=retained, actions=actions[:1]),
                committed=dict(reservation=reservation(op, dict(reserved, move_id=move, reconciled=True)),
                               review=retained, actions=actions))):
            return False
    return True


def journal_clock(line):
    raw = line["at"]
    coarse = line["kind"] == "deploy" and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z",raw)
    start = recovery_instant(raw[:-1]+".000Z" if coarse else raw)
    return start, start + datetime.timedelta(milliseconds=999 if coarse else 0)


def rehearsal_journals(row, evidence, repos, ship_id):
    journal_readback = evidence["journals"]
    if not isinstance(journal_readback,list) or len(journal_readback) != 2:
        return None
    journal_by_repo = {}
    for (_,repo),entry in zip(repos,journal_readback):
        lines = entry["lines"]
        if set(entry) != {"repo","lines"} or entry["repo"] != repo or not lines.endswith("\n"):
            return None
        journal = [report(line) for line in lines.splitlines()]
        if not journal or len(journal) > 80 or any(not exact(l["v"],1) or not ship_id(l["id"]) or
                l["target"] != row["target"] or l["environment"] not in ("preview","staging") or
                l["kind"] not in ("deploy","program","journey","deliver") for l in journal):
            return None
        lower = journal_clock(journal[0])[0]
        for line in journal:
            start,end = journal_clock(line)
            lower = max(lower,start)
            if lower > end:
                return None
        journal_by_repo[repo] = journal
    return journal_by_repo


def writer_rehearsal_outcome(row,evidence,composite,repos,order,ids,ship_id,group):
    """Join only the retained local writer journals and observer reports."""
    asked = row["observation"]
    protected_members, protected_for, archive_vector = group
    repair, miss, recovery = (asked[k] for k in ("repair","miss","recovery"))
    stages = row["stages"]
    want_ids = [miss["record"],asked["promotion"],repair["record"],asked["effect"],recovery["record"]]
    if (len(set(want_ids) | ids) != 11 or not all(map(ship_id,want_ids)) or
            asked["scope"] != "offline_fixture" or asked["metric"] != "order_errors" or
            not exact(asked["window_seconds"],1) or asked["target"] != row["target"] or
            asked["environment"] != "staging" or asked["move_id"] != stages[1]["move_id"] or
            not exact(asked["controls"],dict(wrong_actor=403,forged_actor=400,wrong_boundary=409,
                       wrong_receipt=409,duplicate_window=200,delayed_window=409))):
        return False
    clock = journal_clock
    journal_by_repo = rehearsal_journals(row, evidence, repos, ship_id)
    if not journal_by_repo:
        return False
    primary = journal_by_repo[repos[0][1]]
    if not writer_owner_history(row, evidence, primary, composite):
        return False
    moved = []
    parent_end = None
    for stage in stages:
        environment, move = stage["environment"], stage["move_id"]
        parents = [l for l in primary if l["kind"] == "program" and l["environment"] == environment]
        if len(parents) != 4 or any(l["id"] != move or l["by"] != "owner" or l["commit"] is not None for l in parents):
            return False
        *pending, parent = (l["data"] for l in parents)
        begin = pending[0]
        pin = dict(program=row["program"], writer_terminal_sha256=row["writer_terminal_sha256"],
                   composite_sha256=row["composite_sha256"], goal_sha256=row["goal_sha256"],
                   expectation_sha256=row["expectation_sha256"], order=order, reverse=False, rehearsal=True,
                   writer_protected_sha256=row["protected_sha256"],
                   writer_review_sha256=stage["review_sha256"],
                   writer_protected_members=[dict(step=name,tree=protected_for[name]["tree"],
                       archive_sha256=protected_for[name]["archive_sha256"]) for name in order])
        if (any(any(not exact(l.get(k),v) for k,v in pin.items()) for l in [*pending,parent]) or
                any(l.get("release_sha256") is not None or l.get("outcome_predecessor") is not None or
                    l.get("receiver_pins") is not None for l in [*pending,parent]) or
                any(l.get("end") != "started" or l["ok"] is not False or
                    not exact(l["pid"],begin["pid"]) or not exact(l["moved"],parent["moved"][:i]) for i,l in enumerate(pending)) or
                type(begin["pid"]) is not int or parent.get("end") is not None or parent["ok"] is not True or
                any(l["rolled_back"] or l["waits"] is not None for l in [*pending,parent])):
            return False
        children = dict(zip((alias for alias,_ in repos),stage["children"]))
        cohort = []
        for name in order:
            child = children[name]
            place = protected_for[name]
            archive = {k:place[k] for k in ("receipt_sha256","tree","archive_sha256")}
            records = [l for l in journal_by_repo[child["repo"]] if l["kind"] == "deploy" and l["environment"] == environment]
            if len(records) != 2 or any(l["id"] != child["deploy_id"] or l["commit"] != child["head"] or
                    l["data"]["program_move"] != move or l["data"]["rehearsal"] is not True or
                    not exact(l["data"]["writer_protected"],archive) or
                    not exact(l["data"]["program_expectation"],{
                        k:row[k] for k in ("goal_sha256","expectation_sha256","composite_sha256")}) for l in records):
                return False
            first, last = records
            setup = last["data"]["target_sha256"]
            if (first["data"]["end"] != "started" or last["data"]["end"] != "accepted" or
                    setup != place["target_sha256"] or first["data"]["target_sha256"] != setup or last["data"]["verified"] is not True or
                    clock(first)[1] < clock(parents[0])[0] or clock(first)[0] > clock(last)[1] or
                    clock(last)[0] > clock(parents[-1])[1]):
                return False
            cohort.append(dict(name=name,repository="github.com/"+child["repo"],commit=child["head"],
                               deployment=child["deploy_id"],installed_at=last["at"],target_sha256=setup,writer_protected=archive))
        if not exact(parent["moved"],[dict(step=c["name"],ship=c["deployment"],end="accepted") for c in cohort]):
            return False
        if parent_end and parent_end > parents[0]["at"]:
            return False
        parent_end = parents[-1]["at"]
        moved.extend(cohort)
    if len(moved) != 4:
        return False
    cohort = moved[2:]
    installed_times = [clock(dict(at=c["installed_at"],kind="deploy"))[0] for c in cohort]
    if recovery_instant(asked["deployed_at"]) != max(recovery_instant(parent_end),*installed_times):
        return False
    release = row["protected_sha256"]
    installation = sha(encoded(["loki.installed-program/1",asked["move_id"],row["target"],"staging",cohort]))
    observer = dict(public_key=evidence["observer_public_key"],max_age_s=120,min_samples=2,target="orders",environment="staging")
    agreement = dict(goal_sha256=row["goal_sha256"],request_ref=row["request_ref"],owner="ada",metric="order_errors",
                     baseline=1,direction="decrease",target=0,window_seconds=1,observer=observer)
    expected = sha(encoded(agreement))
    site = dict(scope="rehearsal",repository="github.com/"+repos[0][1],goal_sha256=row["goal_sha256"],
                expectation_sha256=expected,composite_sha256=row["composite_sha256"],release_sha256=release,
                installation_sha256=installation,move=asked["move_id"],target="orders",environment="staging",
                deployed_at=asked["deployed_at"],observer=observer["public_key"],max_age_s=120)
    boundary = sha(encoded(["loki.outcome-boundary/1",*site.values()]))
    order_sha = sha(encoded(["loki.fixture.writer-order/1",row["request_ref"][4:],row["item_id"]]))
    order_b = sha(encoded(["loki.fixture.writer-order-b/1",row["request_ref"][4:],row["item_id"]]))
    if (row["expectation_sha256"] != expected or asked["observer_sha256"] != sha(encoded(observer)) or
            asked["boundary_sha256"] != boundary or asked["release_sha256"] != release or
            asked["installation_sha256"] != installation or asked["order_sha256"] != order_sha or
            asked["order_b_sha256"] != order_b or order_sha == order_b):
        return False
    records = [l for l in primary if l["kind"] in ("journey","deliver")]
    if ([l["id"] for l in records] != want_ids or any(l["kind"] != "deploy" for l in journal_by_repo[repos[1][1]]) or
            any(l["environment"] != "staging" or l["data"]["scope"] != "rehearsal" or
                l["data"]["move"] != asked["move_id"] or l["data"]["boundary_sha256"] != boundary for l in records)):
        return False
    opened, held, noted, repaired, restored = records
    if any(l["kind"] != "journey" or l["data"]["expectation_sha256"] != expected or not exact(l["data"]["site"],site)
           for l in (opened,noted,restored)):
        return False
    commit = next(m["head"] for m in protected_members if m["alias"] == ".")
    subject = dict(activation=asked["move_id"],
        request_sha256=sha(encoded(["loki.writer.request/1",row["request_ref"],row["goal_sha256"],expected])),
        commit=commit,subject_sha256=order_sha,serving_sha256=installation,
        service_evidence_sha256=sha(encoded(evidence["miss"]["samples"])),
        adjustment_sha256=sha(encoded(["loki.writer.adjustment/1",order_sha,301,302])))
    action = sha(encoded(["loki.outcome-action/1",boundary,site["move"],release,installation,held["id"],
                          miss["record"],miss["sha256"],*subject.values()]))
    act_scope = dict(scope="rehearsal",move=site["move"],boundary_sha256=boundary)
    if (held["kind"] != "deliver" or held["by"] is not None or held["commit"] != commit or
            not exact(held["data"],dict(act="outcome_promotion",status="held",reason="missed",**act_scope,
                release_sha256=release,installation_sha256=installation,miss_record=miss["record"],miss_sha256=miss["sha256"],
                subject=subject,action_sha256=action)) or
            repaired["kind"] != "journey" or repaired["commit"] != commit or repaired["by"] != "owner" or
            not exact(repaired["data"],dict(act="outcome_repair_effect",status="observed",**act_scope,
                                          action_sha256=action,repair_record=repair["record"]))):
        return False
    note = noted["data"]
    if (noted["by"] != "owner" or note["act"] != "outcome_repair" or note["owner"] != "ada" or
            note["miss"] != miss["record"] or note["miss_sha256"] != miss["sha256"] or note["installation_sha256"] != installation or
            note["promotion"] != held["id"] or note["action_sha256"] != action or
            note["authority_id"] != repair["reference"] or note["authority_at"] != held["at"] or
            note["reference"] != "fixture-reset-order-dispatch" or
            not exact(repair,dict(record=noted["id"],by="owner",reported_at=noted["at"],reference=note["reference"]))):
        return False
    effect_id = dict(order_sha256=order_sha,protected_sha256=release,boundary_sha256=boundary,
                     installation_sha256=installation,move_id=asked["move_id"])
    effects = evidence["order_effect"]
    order_schema, effect_schema = "loki.fixture.writer-order/1", "loki.fixture.writer-order-effect/1"
    authorized = dict(miss=miss["record"],miss_sha256=miss["sha256"],record=repair["record"],by=repair["by"],
                      reference=repair["reference"],reported_at=repair["reported_at"])
    after = effects["after"]
    applied_at = after["effect"]["applied_at"]
    order_sha256 = sha(encoded([effect_schema,*effect_id.values(),*authorized.values(),applied_at]))
    effect = dict(schema=effect_schema,authority=authorized,applied_at=applied_at)
    adjusted = dict(schema=order_schema,**effect_id,state="adjusted",generation=1,effect=effect,effect_sha256=order_sha256)
    if (not exact(effects,dict(before=dict(schema=order_schema,**effect_id,state="held",generation=0,effect=None,effect_sha256=None),
                               after=adjusted,reopened=adjusted)) or
            not recovery_instant(held["at"]) <= recovery_instant(repair["reported_at"]) <= recovery_instant(applied_at) <= recovery_instant(repaired["at"])):
        return False
    staged = [dict(c,archive_sha256=d) for c,d in zip(stages[1]["children"],archive_vector)]
    scope,services = writer_service_evidence(effect_id,order_b,staged,order_sha256)
    ledger = evidence["service_ledger"]
    restart = ledger["restart"]
    occurrence = services["before"][0]["cancellation"]["id"]
    expected_dispatch = [dict(status=code,decision=decision)
                         for code,decision in zip((409,200),services["pending"][1]["dispatches"])]
    if (set(ledger) != {*services,"restart","attempts","files","signature"} or
            not exact(ledger["attempts"],dict(pending=expected_dispatch,resumed=expected_dispatch,repaired=expected_dispatch)) or
            any(not exact(ledger[k],v) for k,v in services.items()) or set(restart) != {"cancel","replay"} or
            any(not exact(restart[mode],dict(mode=mode,pid=restart[mode]["pid"],exit=73 if mode == "cancel" else 0,occurrence=occurrence)) or
                type(restart[mode]["pid"]) is not int or restart[mode]["pid"] <= 0 for mode in ("cancel","replay")) or
            restart["cancel"]["pid"] == restart["replay"]["pid"] or
            not writer_ledger_files(ledger["files"],scope,adjusted,services)):
        return False
    claims = [(encoded(["loki.fixture.writer-ledgers/3",boundary,order_sha,order_b,restart,ledger["attempts"],
                        *[ledger[k] for k in ("interrupted","pending","before","after","reopened","files")]]).decode(),ledger["signature"])]
    prior = recovery_instant(asked["deployed_at"])
    heads = [child["head"] for child in stages[1]["children"]]
    for generation,(kind,actual,summary,service_rows) in enumerate([
            ("miss",opened,miss,services["before"]),("recovery",restored,recovery,services["reopened"])],1):
        window = evidence[kind]
        r, samples, event = window["report"],window["samples"],actual["data"]
        value = 2 - generation
        expected_keys = ("schema","boundary_sha256","generation","started_at","ended_at","observed_at","samples","value","complete")
        if (set(window) != {"report","samples","sha256","samples_signature"} or set(r) != {*expected_keys,"signature"} or
                not exact([r["schema"],r["generation"],r["samples"],r["value"],r["complete"]],
                          ["loki.outcome-window/1",generation,2,value,True]) or r["boundary_sha256"] != boundary or
                not isinstance(samples,list) or len(samples) != 2 or
                any(not exact(s,dict(at=s["at"],healthy=True,generation=generation-1,
                                     effect_sha256=None if value else order_sha256,services=service_rows)) for s in samples) or
                event["act"] != "outcome_window" or actual["by"] is not None or
                event["state"] != ("missed" if value else "met") or not exact(event["report"],r) or
                event["previous"] != (None if value else miss["record"]) or
                event.get("effect_record") != (None if value else repaired["id"]) or
                event.get("repair_record") != (None if value else repair["record"])):
            return False
        start,end,observed = [recovery_instant(r[k]) for k in ("started_at","ended_at","observed_at")]
        admitted = recovery_instant(actual["at"])
        first_sample,last_sample = [recovery_instant(s["at"]) for s in samples]
        if (not prior <= start <= first_sample < last_sample < end <= observed <= admitted or
                end-start != datetime.timedelta(seconds=1) or admitted-end >= datetime.timedelta(seconds=120)):
            return False
        prior = recovery_instant(repaired["at"])
        if generation == 1 and recovery_instant(held["at"]) < admitted:
            return False
        message = encoded([r[k] for k in expected_keys])
        if (not exact(summary,dict(record=actual["id"],sha256=sha(message))) or
                window["sha256"] != summary["sha256"] or event["sha256"] != summary["sha256"]):
            return False
        claims.extend([(message.decode(),r["signature"]),
                       (encoded(["loki.fixture.writer-samples/3",boundary,generation,order_sha,order_b,heads,archive_vector,samples,summary["sha256"]]).decode(),
                        window["samples_signature"])])
    learning = evidence["learning"]
    learn = learning["observation"]
    receipt = dict(target=row["target"],environment="staging",assignment_sha256=row["assignment_sha256"],
                   workspace_sha256=row["workspace_sha256"],heads_sha256=row["heads_sha256"],composite_sha256=row["composite_sha256"],
                   protected_sha256=release,review_sha256=stages[1]["review_sha256"],rehearsed=True,
                   program=row["program"],move_id=asked["move_id"])
    if (not exact(learning["writer_evidence"],dict(repo=repos[0][1],item_id=row["item_id"],result_sha256=row["terminal_result_sha256"])) or
            not exact(learning["receipt"],receipt) or not exact(learning["protected_members"],protected_members) or
            not exact(learn.get("request_history"), dict(state="confirmed")) or
            not exact(learning["steps"],[dict(service=c["repository"].split("/",1)[1],commit=c["commit"]) for c in cohort]) or
            not exact([learn["observation"],learn["next_generation"],learn["observer_sha256"]],
                      ["met",3,asked["observer_sha256"]]) or learn.get("replacement") is not None or
            any(learn[k] != site[k] for k in ("goal_sha256","expectation_sha256","release_sha256","installation_sha256","deployed_at")) or
            learn["boundary_sha256"] != boundary):
        return False
    reading = learn["measurement"]
    incident = reading["incident"]
    report = evidence["recovery"]["report"]
    if (not correction_history(row, evidence, receipt, opened, held, noted, repaired, applied_at, report) or
            not exact(incident.get("effect"), dict(state="applied", hold=held["id"], action_sha256=action,
                                                 record=repaired["id"], observed_at=repaired["at"])) or
            any(reading[k] != site[k] for k in ("scope","move","target","environment","goal_sha256","expectation_sha256","composite_sha256","release_sha256","installation_sha256")) or
            reading["boundary_sha256"] != boundary or reading["record"] != recovery["record"] or reading["sha256"] != recovery["sha256"] or
            not exact(reading["prior_misses"],1) or any(not exact(reading[k],report[k]) for k in
            ("generation","samples","value","started_at","ended_at","observed_at")) or
            not exact([incident["state"],incident["miss"],incident["miss_sha256"],incident["opened_at"],incident["restored_by"],incident["repair"]],
                      ["target_restored",miss["record"],miss["sha256"],opened["at"],recovery["record"],repair])):
        return False
    return writer_rehearsal_signatures(evidence,composite,list(journal_by_repo.values()),claims)


def writer_recovered(row, raw, jobs, budget):
    """Reconcile the two logical regions against each retained worker action."""
    if not 5 <= jobs <= 500 or not 1 <= budget <= 120 or not raw or len(raw) > 1_000_000:
        return False
    try:
        audit = report(raw.decode("utf-8"))
        if set(audit) != {"schema", "jobs", "canary"} or audit["schema"] != "loki.writer-audit/1" or \
                not isinstance(audit["jobs"], list) or len(audit["jobs"]) != jobs or \
                raw != (json.dumps(audit, sort_keys=True, separators=(",", ":")) + "\n").encode():
            return False
        counts = {"demo/long": 1, "demo/short": 1, "demo/order": 1,
                  "demo/west": (jobs - 3) // 2, "demo/east": (jobs - 2) // 2}
        identities, actions = set(), set()
        previous_id = ""
        for i, item in enumerate([*audit["jobs"], audit["canary"]]):
            key, repo, canary = item["item"], item["repo"], i == jobs
            if not re.fullmatch(r"q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", key) or key in identities:
                return False
            identities.add(key)
            if canary:
                if repo != "demo/short":
                    return False
            else:
                if key <= previous_id or counts.get(repo, 0) <= 0:
                    return False
                previous_id = key
                counts[repo] -= 1
            region = "east" if repo in ("demo/east", "demo/short") else "west"
            leases, completed = item["leases"], item["completion"]
            held = repo == "demo/order"
            if not isinstance(leases, list) or len(leases) != (2 if repo == "demo/short" else 1) or \
                    not exact(item, dict(item=key, org="demo", repo=repo, region=region, leases=leases,
                        completion=None if held else completed, state="queued" if held else "done",
                        held_cause="unknown_act" if held else None)):
                return False
            last = 0
            for step, event in enumerate(leases + ([] if held else [completed]), 1):
                epoch = min(step, len(leases))
                actor = event["actor"]
                allowed = {"service:" + region + "@demo"}
                if epoch == 2:
                    allowed = {"service:peer@demo"} if canary else {"service:peer@demo", "service:east@demo"}
                action = event["action"]
                if actor not in allowed or type(action) is not int or action <= last or action in actions or \
                        not exact(event, dict(action=action, epoch=epoch, actor=actor, role="worker")) or \
                        (step > len(leases) and actor != leases[-1]["actor"]):
                    return False
                actions.add(action)
                last = action
        expected = dict(scope="authenticated_hub_http", west_jobs=2 + (jobs - 3) // 2,
                        east_jobs=1 + (jobs - 2) // 2, leases=jobs + 1, completions=jobs - 1,
                        owner_dispatches=0, unknown_operation_holds=1, restored_region_refused=True,
                        revoked_lease_refused=True, revoked_state_unchanged=True, audit_sha256=sha(raw))
        fields = dict(scope="loopback", jobs=jobs, completed=jobs-1, held=1, lost_jobs=0,
                      duplicate_completions=0, team_restored=True, restored=True, promoted_writer="single",
                      logical_regions=2, regional_work=expected,
                      offboarding_canary=dict(revoked_writes=0, reassignments=1, completions=1))
        return not any(counts.values()) and exact({k: row.get(k) for k in fields}, fields) and \
            type(row.get("recovery_seconds")) in (int, float) and 0 <= row["recovery_seconds"] <= budget and \
            type(row.get("backup_restore_seconds")) in (int, float) and row["backup_restore_seconds"] >= 0
    except (KeyError, AttributeError, ValueError, IndexError, TypeError, OverflowError, RecursionError):
        return False


class LinkError(ValueError):
    pass


def expect(condition, reason):
    if not condition:
        raise LinkError(reason)


def leg_marker(name, label):
    prefix = label + " "
    rows = [report(line.lstrip()[len(prefix):]) for line in lines(root / (name + ".log")) if line.lstrip().startswith(prefix)]
    expect(len(rows) == 1 and rows[0], "missing or ambiguous " + label)
    return rows[0]


def artifact(name):
    path = root / name
    raw = content(path) if path.resolve() == path else b""
    expect(raw, "missing " + name)
    return raw


def capture(name):
    row = report(artifact(name))
    expect(row, "unreadable " + name)
    return row


def admission_proof(app, link):
    expect(app["schema"] == "loki.enterprise-installation/1" and app["evidence"] == "offline_synthetic_app_fixture" and
           app["host"] == app_expected["host"] and link["schema"] == "loki.enterprise-installation-link/1" and
           link["scope"] == "linked_local_onboarding_intake", "wrong installation source")
    expect(exact(link, leg_marker("installation", "ENTERPRISE_INSTALLATION_LINK")), "intake disagrees with Hub log")
    rows = app["repositories"]
    expect([r["repository"] for r in rows] == inventory and
           len({r["repository_id"] for r in rows}) == len(inventory) and
           len({r["installation_id"] for r in rows}) == len({r["owner_id"] for r in rows}) == 24 and
           len({(r["owner"], r["owner_id"], r["installation_id"]) for r in rows}) == 24, "incomplete installation inventory")
    expect(all(r["owner"] == r["repository"].split("/")[0] and r["installation_state"] == "active" and
               r["state"] in ("active", "archived", "disabled", "fork") and
               all(type(r[k]) is int and r[k] > 0 for k in ("installation_id", "owner_id", "repository_id")) for r in rows),
           "invalid organization mapping")
    expect(sha(artifact("installation.json")) == link["installation_sha256"] and
           sha(encoded(rows)) == app["inventory_sha256"] == link["inventory_sha256"] and
           app["repository_names_sha256"] == link["repository_names_sha256"] == inventory_sha256, "installation digest mismatch")
    anchor = rows[0]
    event = app["signed_delivery"]
    payload = dict(action="created", installation=dict(id=anchor["installation_id"], repository_selection="selected"),
                   repositories=[dict(id=anchor["repository_id"], full_name=inventory[0])])
    expect(anchor["state"] == "active" and exact({k: event[k] for k in anchor}, anchor) and
           event["delivery_id"] == link["delivery_id"] and re.fullmatch(r"enterprise-link-[0-9a-f]{24}", link["delivery_id"]) and
           (event["event"], event["status"], event["invalid_signature_status"], event["payload_sha256"]) ==
           ("installation.created", 202, 401, sha(encoded(payload))), "installation event mismatch")
    expect(link["installation_owner_id"] == anchor["owner_id"] and link["host"] == app["host"] and
           link["installation_id"] == anchor["installation_id"] and link["repository_id"] == anchor["repository_id"] and
           link["org"] == anchor["owner"] and link["repo"] == inventory[0] and link["change"] == inventory[0] + "#8" and link["change"] != handoff.get("change") and
           link["project"] == "checkout" and link["queue_item_id"] and digest(link["trace_id"], 32),
           "intake belongs to a different project")
    receiver = link["receiver"]
    peer = rows[1]
    receiver_hash = sha(encoded(["loki.goal.receiver/1", app["host"], peer["repository"], "refs/heads/main", receiver["head"]]))
    expect(peer["repository"] == "enterprise-01/repo-002" and peer["state"] == "active" and
           (peer["owner"], peer["owner_id"], peer["installation_id"]) ==
           (anchor["owner"], anchor["owner_id"], anchor["installation_id"]) and
           digest(receiver["head"], 40) and digest(receiver["tree"], 40) and
           exact(receiver, dict(host=link["host"], org=link["org"], project=link["project"], repo=peer["repository"],
             installation_id=anchor["installation_id"], repository_id=peer["repository_id"], base_ref="refs/heads/main",
             head=receiver["head"], tree=receiver["tree"], receiver_sha256=receiver_hash)) and
           link["receiver_sha256"] == receiver_hash and type(link["receiver_scope_id"]) is int and
           link["receiver_scope_id"] > int(link["approval"]["id"]), "receiver is not the approved member of the same installation")
    expect(exact(link["authorization"], dict(owner="enterprise-request-owner", role="operator", scope="work:start",
           repository=inventory[0], granted_by="enterprise-scope-admin", revoked_control="enterprise-revoked-operator")) and
           link["approval"]["actor"] == link["authorization"]["granted_by"] and link["approval"]["action"] == "member.scope" and
           link["approval"]["id"] and link["actor"] == link["authorization"]["owner"], "missing scoped approval")
    expect(exact(link["checks"], dict(grant=200, owner_read=200, foreign_read=404, before_revocation=200, revoke=200,
           after_revocation_read=401, after_revocation_start=401, authorized_start=200, owner_receipt=200,
           other_actor_receipt=404, revoked_receipt=401)), "authority or revocation control failed")
    expect(re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", link["invocation_id"]) and
           link["request_ref"] == "req-" + link["invocation_id"], "invalid request reference")
    goal = "Restore correct order handling after an interruption, with one refund and no shipment for the cancelled order."
    metric = dict(metric="order_errors", baseline=1, direction="decrease", target=0, window_seconds=1)
    observer = artifact("keys/observer.pin").decode()
    pins = os.environ.get("LOKI_EXERCISE_PINS", "").split(":")
    expect(len(pins) == 4 and digest(observer) and pins[2] == observer, "observation policy missing at intake")
    agreed = dict(goal_sha256=sha(goal.encode()), request_ref=link["request_ref"], owner=link["actor"], **metric,
                  observer=dict(public_key=observer, max_age_s=300, min_samples=2, target="order-monitor", environment="staging"))
    request = dict(invocation_id=link["invocation_id"], request_ref=link["request_ref"], owner=link["actor"],
                   org=link["org"], project=link["project"], host=link["host"], installation_id=anchor["installation_id"],
                   repository_id=anchor["repository_id"], repo=inventory[0], change=link["change"], trace_id=link["trace_id"],
                   expectation_sha256=sha(encoded(agreed)))
    expect(link["goal"] == goal and exact(link["expectation"], agreed) and link["metric_sha256"] == sha(encoded(metric)) and
           link["expectation_sha256"] == request["expectation_sha256"] and exact(link["request"], request) and
           link["request_sha256"] == sha(encoded(request)), "request or metric changed")


def merge_proof(link, merge):
    import io, tarfile
    readback = leg_marker("merge", "ENTERPRISE_MERGE_READBACK")
    expect(merge["schema"] == "loki.enterprise-merge/1" and merge["scope"] == "private_local_git_rehearsal" and
           exact(merge, leg_marker("merge", "ENTERPRISE_MERGE")) and readback["schema"] == "loki.enterprise-merge-readback/1" and
           readback["scope"] == "private_local_git_readback" and readback["merge_report_sha256"] == sha(artifact("merge.json")),
           "missing Git readback")
    expect(all(exact(merge[k], link[k]) for k in ("host", "repo", "change", "trace_id", "inventory_sha256", "request_sha256",
           "metric_sha256", "expectation_sha256")) and merge["intake_queue_item"] == link["queue_item_id"] and
           merge["goal_sha256"] == link["expectation"]["goal_sha256"] and
           merge["admission_sha256"] == sha(artifact("installation-link.json")), "merge not tied to intake")
    work = root / "merge-work"
    proof = artifact("merge-work/group-proof.json")
    group = report(proof)
    expect(merge["group_receipt"] == str(work / "group-proof.json") and merge["group_receipt_sha256"] == sha(proof) and
           group_proof(group, link["repo"], link["host"]), "missing combined evidence")
    accepted = group["rebuilt"]
    head = accepted["head"]
    members = [item["head"] for item in accepted["members"]]
    expect(merge["base"] == group["base"] and merge["combined_head"] == merge["merge_commit"] == head and
           merge["merged_ref"] == "refs/heads/rehearsal/main" and merge["members"] == members and
           handoff.get("head") not in [head, *members] and group["held"]["head"] != head, "unproven change cannot authorize a merge")
    approval = merge["approval"]
    expect(approval["id"] and approval["actor"] == "fixture-merge-owner" and approval["action"] == "advance_verified_local_group" and
           approval["entry"] == merge["queue_entry"] and approval["object"] == readback["approval"] and
           approval["head"] == head and all(approval[k] == merge[k] for k in
           ("host", "repo", "base", "members", "group_receipt_sha256", "request_sha256", "admission_sha256")),
           "unbound merge approval")
    for field, name in (("queue_journal_sha256", "ship.jsonl"), ("queue_signer_sha256", "queue.pub")):
        expect(readback[field] == merge[field] == sha(artifact("merge-work/journal/" + name)),
               "queue journal or signing identity changed")
    expect(all(readback[k] == merge[k] for k in ("repo", "trace_id", "request_sha256", "admission_sha256",
           "queue_entry", "group_receipt_sha256", "proof_object", "members")) and all(digest(x, 40) for x in
           (merge["queue_entry"], merge["proof_object"], approval["object"])), "queue evidence changed")
    expect(exact([merge["enqueue_count"], merge["merge_count"]], [1, 1]) and
           merge["restart_observations"] == ["pending_final", "pending_final"] and merge["merge_observations"] == ["merged", "observed"] and
           merge["denied"] == {k: "held" for k in ("stale_combined_head", "replaced_queue_entry", "withdrawn_local_approval", "replaced_group_member")},
           "revocation or queue recovery failed")
    for key, stem, commit in (("baseline_artifact", "baseline-order-policy", group["base"]), ("artifact", "merged-order-policy", head)):
        item = merge[key]
        expect(item["commit"] == commit and digest(item["tree"], 40) and item["policy_entry"] == "customer/order-policy.mjs" and
               item["archive"] == str(work / (stem + ".tar")) and item["policy_path"] == str(work / (stem + ".mjs")) and
               sha(artifact("merge-work/" + stem + ".tar")) == item["archive_sha256"] and
               sha(artifact("merge-work/" + stem + ".mjs")) == item["policy_sha256"] and
               exact(readback[key], {k: item[k] for k in ("commit", "tree", "archive_sha256", "policy_sha256", "policy_entry")}),
               "release archive or policy changed")
    expect(merge["artifact"]["tree"] == merge["merge_tree"] and
           merge["artifact"]["policy_sha256"] != merge["baseline_artifact"]["policy_sha256"], "missing repair change")
    receiver = link["receiver"]
    fields = ("host", "org", "project", "repo", "installation_id", "repository_id", "base_ref", "head", "tree", "receiver_sha256")
    expect(set(receiver) == set(fields) and all(exact(receiver[k], link[k]) for k in ("host", "org", "project", "installation_id")) and
           receiver["repo"] == "enterprise-01/repo-002" and receiver["repo"] != link["repo"] and
           type(receiver["repository_id"]) is int and receiver["repository_id"] > 0 and receiver["repository_id"] != link["repository_id"] and
           receiver["base_ref"] == "refs/heads/main" and digest(receiver["head"], 40) and digest(receiver["tree"], 40),
           "invalid separately scoped receiver repository")
    receiver_sha = sha(encoded(["loki.goal.receiver/1", receiver["host"], receiver["repo"], receiver["base_ref"], receiver["head"]]))
    expect(receiver_sha == receiver["receiver_sha256"] == link["receiver_sha256"], "receiver admission pin changed")
    with retained_hub() as db:
        grant = db.execute("select id,actor,org_id,result,detail from actions where kind='goal.receiver_scope' and target=?",
                           (link["queue_item_id"],)).fetchall()
        expect(len(grant) == 1 and exact(list(grant[0][:4]), [link["receiver_scope_id"], "owner", link["org"], "bound"]) and
               exact(report(grant[0][4]), receiver), "missing independently retained receiver scope")
        expect(not db.execute("select 1 from actions where kind='repo.scope_changed' and result='recorded' and target in (?,?) "
                              "and id>? limit 1", (link["repo"], receiver["repo"], grant[0][0])).fetchone(),
               "the approved repository pair was superseded")
        for repo in (link["repo"], receiver["repo"]):
            current = db.execute("select org_id,project_id from project_repos where lower(repo)=?", (repo,)).fetchall()
            expect(current == [(link["org"], link["project"])], "receiver and primary are outside the same admitted project")
    receiver_archive = artifact("merge-work/receiver-contract.tar")
    try:
        with tarfile.open(fileobj=io.BytesIO(receiver_archive), mode="r:") as bundle:
            entries = bundle.getmembers()
            expect(len(entries) == 1 and entries[0].name == "receiver-contract.json" and entries[0].isfile() and
                   0 < entries[0].size <= 4096 and bundle.pax_headers.get("comment") == receiver["head"],
                   "receiver archive does not name one committed contract")
            receiver_bytes = bundle.extractfile(entries[0]).read(4097)
    except tarfile.TarError as err:
        raise ValueError("invalid receiver archive") from err
    expect(exact(report(receiver_bytes), dict(schema="loki.enterprise-receiver-contract/1", repository=receiver["repo"],
                 expected_amount=100, quoted_amount=97, cancelled_may_ship=False, ready_may_ship=True)),
           "receiver contract changed")
    descriptor = dict(receiver, archive=str(work / "receiver-contract.tar"), archive_sha256=sha(receiver_archive),
                      contract_entry="receiver-contract.json", contract_sha256=sha(receiver_bytes))
    heads = [dict(repo=link["repo"], head=head), dict(repo=receiver["repo"], head=receiver["head"])]
    paired = sha(encoded(["loki.enterprise-pair/1", link["request_sha256"], link["expectation_sha256"],
                          merge["program_sha256"], heads, receiver_sha, descriptor["archive_sha256"]]))
    for source in (merge, group, approval, readback):
        expect(exact(source["receiver"], descriptor) and exact(source["ordered_heads"], heads) and source["paired_sha256"] == paired,
               "receiver archive or approved ordered pair changed")
    for path in (work / "receiver-checkout", root / "tenancy-install/linked-installation/receiver-checkout"):
        expect(path.resolve(strict=True) == path and (path / ".git").is_dir() and not (path / ".git").is_symlink(),
               "receiver checkout is unavailable")
        def git_receiver(*args):
            return subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True, timeout=15,
                                  env=dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
                                           GIT_CONFIG_GLOBAL="/dev/null", GIT_ALLOW_PROTOCOL="file")).stdout
        expect(git_receiver("symbolic-ref", "HEAD").decode().strip() == receiver["base_ref"] and
               git_receiver("rev-parse", receiver["base_ref"]).decode().strip() == receiver["head"] and
               git_receiver("rev-parse", receiver["head"] + "^{tree}").decode().strip() == receiver["tree"] and
               git_receiver("config", "--get-all", "remote.origin.url").decode().strip() == "https://" + receiver["host"] + "/" + receiver["repo"] + ".git" and
               git_receiver("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none") == b"" and
               git_receiver("archive", "--format=tar", receiver["head"]) == receiver_archive and
               git_receiver("show", receiver["head"] + ":receiver-contract.json") == receiver_bytes,
               "retained receiver checkout disagrees with approved archive")


def committed_worker_result(worker):
    result = {k:worker[k] for k in ("merge_sha256", "artifact_sha256", "merge_commit", "claim_sha256")}
    if "receiver_sha256" in worker:
        result["receiver_sha256"] = worker["receiver_sha256"]
        expect(digest(worker.get("output_sha256")), "missing paired worker output identity")
        result["output_sha256"] = worker["output_sha256"]
    return result


def terminal_intent_proof(db, worker, readback):
    """Reopen the original queue operation. The signed intent alone proves no effect."""
    raw = artifact("worker.json.intent.json")
    intent, final = report(raw), worker["completion_proof"]
    result = committed_worker_result(worker)
    controls = {k:worker[k] for k in ("lease_status","dispatch_heartbeat_status","lease_replay_status","revoked_lease_status")}
    expect(worker.get("terminal_reconciled") is None and worker["intent_sha256"] == sha(raw) and
           intent["schema"] == "loki.enterprise-worker-finish-intent/1" and intent["scope"] == "offline_local_worker" and
           intent["admission_sha256"] == worker["admission_sha256"] and intent["worker_signer_sha256"] == worker["signer_sha256"] and
           intent["program_sha256"] == final["program_sha256"] == worker["program_sha256"] and
           intent["consent_sha256"] == final["consent_sha256"] and exact(intent["controls"], controls) and
           exact(intent["readback"],readback) and intent["readback"]["merge_report_sha256"] == result["merge_sha256"] and
           exact(intent["result"],result) and digest(intent["receipt_target"]) and digest(intent["receipt_digest"]),
           "finish intent differs from the accepted work")
    terminal = db.execute("select finished_at,result from queue_items where org_id=? and id=? and state='done' "
                          "and lease_epoch=1 and attempts=0", (worker["org"], worker["item_id"])).fetchone()
    receipts = db.execute("select ts,actor,result from actions where org_id=? and kind='queue.finish_receipt' and target=?",
                          (worker["org"],intent["receipt_target"])).fetchall()
    expect(terminal and terminal[1] == encoded(result).decode() and sha(terminal[1].encode()) == final["result_sha256"] and
           receipts == [(terminal[0],"service:offline-merge-worker@"+worker["org"],intent["receipt_digest"])],
           "queue did not retain the exact committed finish")
    return sha(raw)


def single_worker_counts():
    return dict(leases=1, claim=1, starts=1, resumes=1, drives=2, outputs=1, completions=1, finish_receipts=1)


def worker_controls_proof(db, worker):
    """A committed result cannot stand in for the original HTTP observations."""
    raw = artifact("worker.json.controls.json")
    controls = report(raw)
    intent_raw = artifact("worker.json.intent.json")
    intent = report(intent_raw)
    org, item = worker["org"], worker["item_id"]
    terminal = db.execute("select finished_at,result from queue_items where org_id=? and id=? and state='done' "
                          "and lease_epoch=1 and attempts=0", (org,item)).fetchone()
    effects = db.execute("select ts,actor from actions where org_id=? and target=? and kind='queue.complete' and result='done'",
                         (org,item)).fetchall()
    expect(terminal and terminal[0] and isinstance(terminal[1],str) and
           effects == [(terminal[0],"service:offline-merge-worker@"+org)], "expected one committed worker effect")
    pin = dict(receipt_target=intent["receipt_target"], receipt_digest=intent["receipt_digest"],
               finished_at=terminal[0], terminal_result_sha256=sha(terminal[1].encode()))
    expect(worker.get("terminal_reconciled") is None and controls.get("schema") == "loki.enterprise-worker-controls/1" and
           controls["scope"] == "offline_local_worker" and controls["item_id"] == item and exact(controls["lease_epoch"],1) and
           sha(raw) == worker["controls_sha256"] and controls["intent_sha256"] == worker["intent_sha256"] == sha(intent_raw) and
           controls["worker_signer_sha256"] == worker["signer_sha256"] and
           pin["terminal_result_sha256"] == worker["completion_proof"]["result_sha256"] and
           all(exact(controls[k],v) for k,v in pin.items()) and
           exact(controls["lost_finish_readback"], dict(pin,finish_attempts_before_readback=1)),
           "missing original worker control observations or lost finish readback")
    merge = capture("merge.json")
    run = merge["program"]
    counts = single_worker_counts()
    kinds = dict(leases="queue.lease", claim="goal.worker_claim", starts="goal.start", resumes="goal.resume",
                 drives="goal.drive", outputs="goal.output", completions="queue.complete", finish_receipts="queue.finish_receipt")
    for field, kind in kinds.items():
        target = intent["receipt_target"] if field == "finish_receipts" else item
        retained = db.execute("select count(*) from actions where org_id=? and target=? and kind=?", (org,target,kind)).fetchone()
        expect(retained and retained[0] == counts[field], "unexpected original worker effect count for "+field)
    # A restart before commit is distinct from replay of a committed effect.
    # This control retains the live worker credential in memory, never on disk.
    pending = dict(counts, completions=0, finish_receipts=0)
    expect(exact(controls["paired_precommit"], dict(hub_reopened=True, original_worker=True, intent_sha256=sha(intent_raw),
           server_guard=dict(missing_status=409, missing_seal_status=409, changed_intent_status=409, replaced_receiver_status=409, preflight_calls=1),
           preclaim_poll_refused=True, partial_expiry_retained=True, replacement_token_refused=True,
           invalid_intent_refused=True, expired_without_intent=dict(held_cause="unknown_act", lease_epoch=1,
             replacement_status=200, replacement_item=None, unhold_status=409), writes_before=pending, writes_after=pending)),
           "missing original worker after Hub restart, already committed effect or unfenced expired claim")
    expect(exact(controls["paired_lost_finish"], dict(reopened=True, item_id=item, receiver_sha256=worker["receiver_sha256"],
           receiver_head=merge["receiver"]["head"], integrated_head=run["integrated_head"], composite_sha256=run["composite_sha256"],
           output_sha256=worker["output_sha256"], result_sha256=pin["terminal_result_sha256"],
           missing_output_finish_status=409, missing_output_terminal_readback="reconcile", missing_output_replay_status=409,
           changed_head_replay_status=409, writes_before=counts, writes_after=counts)),
           "paired readback lacks the original output, unchanged effects or negative controls")
    finish, replay, empty, revoked = (controls[name] for name in ("finish","replay","no_work","revoked"))
    responses = [row["response_sha256"] for row in (finish,replay,empty,revoked)]
    expect(all(digest(d) for d in responses) and len(set(responses)) == 4 and
           exact([finish["status"],finish["item_id"],finish["state"],finish["result_sha256"],
                  replay["status"],replay["replayed"],empty["status"],empty["item"],revoked["status"]],
                 [200,item,"done",pin["terminal_result_sha256"],200,True,200,None,401]) and
           exact([worker["finish_status"],worker["finish_replay_status"],worker["revoked_finish_status"]],[200,200,401]),
           "worker responses do not corroborate a single completion and revocation")
    return sha(raw)


def retained_worker_token(db, org, name, actor):
    # Resolve the service identity before checking the lease. Filtering by
    # the old lease first would conceal an ambiguous same-name replacement.
    rows = db.execute("select id,revoked_at from api_tokens where org_id=? and name=? and role='worker' "
                      "and user_id is null limit 2", (org,name)).fetchall()
    if len(rows)==1 and isinstance(rows[0][0],str) and rows[0][0] and "worker:"+sha((org+":"+rows[0][0]).encode()) == actor:
        return rows[0]


def detached_worker_proof(db, worker):
    """Read-only owner reconciliation after the original process and signing keys are gone."""
    item, org = worker["item_id"], worker["org"]
    wbytes = artifact("worker.json")
    intent_raw = artifact("worker.json.intent.json")
    controls_raw = artifact("worker.json.controls.json")
    raw = artifact("worker.json.detached.json")
    intent, controls = report(intent_raw), report(controls_raw)
    refusal = dict(state="reconcile",item_id=item)
    marker = leg_marker("worker-readback","ENTERPRISE_DETACHED_READBACK")
    expect(exact(worker,report(wbytes)) and sha(intent_raw) == worker["intent_sha256"] and
           sha(controls_raw) == worker["controls_sha256"] and exact(controls.get("detached_pending"),refusal) and
           exact(marker,dict(sha256=sha(raw),worker_keys_absent=True,counts_unchanged=True)) and
           not any(os.path.lexists(root / "keys" / name) for name in ("worker.pem","program.pem")),
           "detached observation is missing its original intent or still has signing authority")
    # No token or token identifier is written into the exported report.
    jobs = db.execute("select lease_owner,lease_actor,finished_at,result from queue_items "
                      "where org_id=? and id=? and state='done' and attempts=0 and lease_epoch=1", (org,item)).fetchall()
    expect(len(jobs)==1 and jobs[0][0]==worker["worker"]=="offline-merge-worker" and isinstance(jobs[0][3],str),
           "missing original terminal worker binding")
    owner, actor, ended, result = jobs[0]
    credential = retained_worker_token(db, org, owner, actor)
    revoked = credential and credential[1]
    audits = db.execute("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind='goal.worker_retired'",
                        (org,item)).fetchall()
    finishes = db.execute("select id,ts,actor,result from actions where org_id=? and target=? and kind='queue.finish_receipt'",
                          (org,intent["receipt_target"])).fetchall()
    expect(len(audits)==len(finishes)==1 and revoked and revoked==audits[0][1] and
           audits[0][2:4]==("owner","revoked") and exact(report(audits[0][4]),dict(worker=owner,lease_epoch=1)) and
           type(finishes[0][0]) is int and type(audits[0][0]) is int and finishes[0][0] < audits[0][0] and
           finishes[0][1:] == (ended,"service:"+owner+"@"+org,intent["receipt_digest"]) and
           recovery_instant(ended) <= recovery_instant(revoked), "original worker retirement or committed receipt not corroborated")
    # JS writes ISO timestamps to milliseconds. Floor the lower wall-clock
    # bound to the same precision. Check leg order on the monotonic clock too.
    merge, readback = elapsed("merge"), elapsed("worker-readback")
    epoch = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
    finished_ms, retired_ms = ((recovery_instant(t) - epoch) // datetime.timedelta(milliseconds=1)
                               for t in (ended, revoked))
    expect(merge and readback and merge["end"] <= readback["begin"] and
           int(merge["start_utc_ns"]) // 1_000_000 <= finished_ms <= retired_ms and
           retired_ms * 1_000_000 <= int(merge["finish_utc_ns"]) <= int(readback["start_utc_ns"]),
           "worker retirement must precede detached readback in this run")
    counts = single_worker_counts()
    proof = worker["completion_proof"]
    committed = dict(state="committed",item_id=item,org=org,repo=worker["repo"],lease_epoch=1,finished_at=ended,
        intent_sha256=sha(intent_raw),result_sha256=sha(result.encode()),receiver_sha256=worker["receiver_sha256"],
        output_sha256=worker["output_sha256"],program_sha256=worker["program_sha256"],consent_sha256=proof["consent_sha256"],
        receipt_target=intent["receipt_target"],receipt_digest=intent["receipt_digest"],counts=counts)
    expect(committed["result_sha256"]==proof["result_sha256"] and exact(report(raw),dict(
        schema="loki.enterprise-paired-detached/1",scope="offline_local_worker",item_id=item,org=org,repo=worker["repo"],
        worker_report_sha256=sha(wbytes),worker_keys_absent=True,original_credential_revoked=True,
        retirement_audit_id=audits[0][0],revoked_at=revoked,committed=committed,pending=refusal,missing_finish=refusal,
        unscoped_omitted=True,counts_after=counts)), "detached owner readback differs from the retained work")
    return sha(raw)


@contextmanager
def preterminal_store(name, pin):
    """Open the exact, self-contained fork. Scratch databases are never part of the exported summary."""
    path = root / name
    def pinned():
        st = path.lstat()
        return (stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o600 and
                st.st_nlink == 1 and 0 < st.st_size <= 32 * 1024 * 1024 and
                not any(os.path.lexists(str(path) + extra) for extra in ("-wal","-shm","-journal")) and
                digest(pin) and sha(artifact(name)) == pin)
    expect(pinned(), "unbound detached store")
    db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1",uri=True,timeout=2)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        tables = ("actions","api_tokens","member_scopes","memberships","project_repos","queue_items","queue_operation_keys")
        expect(all(db.execute("select type from sqlite_schema where name=?", (t,)).fetchall() == [("table",)] for t in tables) and
               db.execute("PRAGMA quick_check(1)").fetchall() == [("ok",)], "invalid detached store")
        yield db
        expect(pinned(), "detached store changed during assessment")
    finally:
        db.close()


def retained_start(db, principal, invocation):
    key = "rq-ui-" + sha(encoded([principal, invocation]))
    digest_key = sha(("hub-retry:" + sha(encoded([None, key]))).encode())
    rows = db.execute("select start_receipt from queue_operation_keys where digest=?", (digest_key,)).fetchmany(2)
    return rows[0] if len(rows) == 1 else None


def retained_authorizations(db, org, item, plan_id, invocation, assignment):
    return db.execute("select id,ts,actor,kind,target,org_id,result,detail from actions where org_id=? and "
                      "((target=? and kind in ('goal.worker_claim','goal.start','goal.drive','goal.resume')) or "
                      "(target=? and kind='goal.plan' and result='ok' and (case when json_valid(detail) then "
                      "coalesce(json_extract(detail,'$.item'),'') in ('',?) or "
                      "coalesce(json_extract(detail,'$.decision.request_ref'),'') in ('',?) or "
                      "coalesce(json_extract(detail,'$.decision.assignment_sha256'),'') in ('',?) else 1 end))) order by id",
                      (org,item,"program-"+plan_id,item,invocation,assignment)).fetchmany(7)


def preterminal_authority(db, link, assignment):
    """The fork cannot acquire different consent or borrow the main history's intake."""
    org, operator, item = link["org"], link["actor"], link["queue_item_id"]
    invocation = link["invocation_id"]
    start = retained_start(db, [org,operator], invocation.lower())
    owner = retained_start(db, ["owner"], invocation)
    grants = []
    viewer = link["receiver_authorization"]
    grantor = "user:" + link["approval"]["actor"] + "@" + org
    expect(viewer["granted_by"] == link["approval"]["actor"] and viewer["actor"] != operator and
           type(viewer["grant_id"]) is int and
           int(link["approval"]["id"]) < viewer["grant_id"] < link["paired_intake"]["reservation_id"] and
           not db.execute("select 1 from actions where kind='repo.scope_changed' and result='recorded' "
                          "and target in (?,?) and id>? limit 1",
                          (link["repo"],link["receiver"]["repo"],link["receiver_scope_id"])).fetchone(),
           "pre-terminal admission changed")
    for user, role, repo, grant_id in ((operator,"operator",link["repo"],int(link["approval"]["id"])),
                                      (viewer["actor"],"viewer",link["receiver"]["repo"],viewer["grant_id"])):
        grant = db.execute("select id,ts,actor,kind,detail from actions where org_id=? and target=? and result='ok' "
                           "and kind in ('member.scope','member.set','member.remove') order by id desc limit 1",
                           (org,user)).fetchone()
        expect(grant and grant[0]==grant_id and grant[2:4]==(grantor,"member.scope") and
               db.execute("select role from memberships where org_id=? and user_id=?", (org,user)).fetchmany(2)==[(role,)] and
               db.execute("select scope,subject,set_by from member_scopes where org_id=? and user_id=?",
                          (org,user)).fetchmany(2)==[("repository",repo,grantor)] and
               db.execute("select org_id,project_id,repo from project_repos where lower(repo)=lower(?)",
                          (repo,)).fetchmany(2)==[(org,link["project"],repo)], "pre-terminal admission changed")
        grants.append(grant)
    admission = db.execute("select id,ts,actor,result,detail from actions where org_id=? and target=? "
                           "and kind='learning.offline_admission'", (org,item)).fetchmany(2)
    lease = db.execute("select id,ts,actor from actions where org_id=? and target=? and kind='queue.lease' and result='ok'",
                       (org,item)).fetchmany(2)
    claim_stage = db.execute("select id,ts,actor,detail from actions where org_id=? and target=? and kind='queue.stage' "
                             "and result='offline goal claim' order by id", (org,item)).fetchmany(2)
    chain = retained_authorizations(db,org,item,link["expectation"]["goal_sha256"][:16],invocation,assignment)
    expect(start and start[0] and owner and owner[0] and len(admission)==len(lease)==len(claim_stage)==1 and
           [r[3] for r in chain] == ["goal.worker_claim","goal.start","goal.drive","goal.plan","goal.resume","goal.drive"] and
           admission[0][0] < lease[0][0] < claim_stage[0][0] < chain[0][0] and
           lease[0][2] == claim_stage[0][2] == chain[0][2] == "service:offline-merge-worker@"+org and
           exact(report(claim_stage[0][3]),dict(owner="offline-merge-worker",stage="offline goal claim",lease_epoch=1)),
           "pre-terminal loss lacks the original admission and plan")
    return (paired_intake_proof(db,link), start, owner, grants, admission, claim_stage, chain)


def preterminal_proof(primary, worker, run, link):
    """A second history must fork from the signed pre-finish state of this item.
    Owner settlement on the isolated copy never supplies the worker completion for delivery."""
    raw, intent_raw = artifact("worker.json.loss.json"), artifact("worker.json.intent.json")
    expiry_raw = artifact("worker.json.loss.expiry.json")
    loss, intent = report(raw), report(intent_raw)
    expiry = report(expiry_raw)
    expect(max(len(raw),len(expiry_raw)) <= 64 * 1024 and exact(leg_marker("worker-readback","ENTERPRISE_PRETERMINAL_LOSS"),
           dict(sha256=sha(raw),expiry_first_sha256=sha(expiry_raw))) and worker["intent_sha256"] == sha(intent_raw) and
           exact(intent["result"], committed_worker_result(worker)), "missing pre-terminal worker loss receipt")
    original, final = loss["snapshot_before_sha256"], loss["snapshot_sha256"]
    expiry_final = expiry["snapshot_sha256"]
    expect(len({original,final,expiry_final}) == 3 and expiry["snapshot_before_sha256"] == original,
           "settlement requires distinct observations from the original snapshot")
    with preterminal_store("worker.json.loss.before.sqlite",original) as before, \
            preterminal_store("worker.json.loss.sqlite",final) as after, \
            preterminal_store("worker.json.loss.expiry.sqlite",expiry_final) as expired:
        assignment = run["local_start"]["assignment_sha256"]
        authority = preterminal_authority(primary,link,assignment)
        expect(all(preterminal_authority(db,link,assignment) == authority for db in (before,after,expired)),
               "pre-terminal fork changed the original authority")
        preterminal_rows(primary, before, after, worker, run, loss, intent)
        preterminal_rows(primary, before, expired, worker, run, expiry, intent, expiry_first=True)
    return dict(preterminal_loss_sha256=sha(raw), preterminal_before_sha256=original, preterminal_after_sha256=final,
                preterminal_expiry_sha256=sha(expiry_raw), preterminal_expiry_after_sha256=expiry_final,
                preterminal_worker_loss="isolated_owner_settlement", preterminal_unknown="reconcile")


def preterminal_rows(primary, before, after, worker, run, loss, intent, *, expiry_first=False):
    org, item, repo = worker["org"], worker["item_id"], worker["repo"]
    worker_name = worker["worker"]
    identity = (org, item)
    result = encoded(intent["result"]).decode()
    result_pin, intent_pin = sha(result.encode()), worker["intent_sha256"]
    assignment = run["local_start"]["assignment_sha256"]
    # The owner reopens the same sealed bytes held by the original Hub. A
    # callback or two agreeing claims from a detached fixture cannot qualify.
    signed, public = artifact("worker.json.intent.json"), artifact("worker.json.pub.pem")
    escrow_key = sha(encoded(["loki.paired.finish-intent/1", org, item, intent_pin]))
    expect(sha(signed) == intent_pin and exact(report(signed), intent) and
           sha(public) == worker["signer_sha256"] == intent["worker_signer_sha256"] and
           digest(run["signer_sha256"]) and run["signer_sha256"] != worker["signer_sha256"],
           "paired owner trust differs from the original worker or program")
    retained = encoded(dict(intent=signed.decode(),worker_public_key=public.decode(),program_sha256=run["signer_sha256"]))
    for source in (primary, before, after):
        evidence = source.execute("select start_receipt from queue_operation_keys where digest=? limit 2",(escrow_key,)).fetchall()
        expect(len(evidence) == 1 and evidence[0][0] == retained.decode(),
               "paired owner evidence differs from the signed worker intent")
    def job(db):
        rows = db.execute("select repo,ref,request,trace_id,lease_actor,lease_owner,leased_at,lease_epoch,attempts,"
                          "state,finished_at,result,lease_token_sha256,lease_expires_at,held_cause "
                          "from queue_items where org_id=? and id=? and kind='start'",identity).fetchall()
        expect(len(rows) == 1, "missing original pre-terminal item")
        return rows[0]
    live, start, end = map(job,(primary,before,after))
    expect(live[:9] == start[:9] == end[:9] and live[0] == repo and live[5] == worker_name and live[7:9] == (1,0) and
           live[9] == "done" and live[11] == result == end[11] and result_pin == worker["completion_proof"]["result_sha256"] and
           start[9:12] == ("leased",None,None) and digest(start[12]) and start[13] and start[14] is None and
           end[9] == "done" and end[10] and end[12:] == (None,None,None),
           "pre-terminal branch does not match the admitted item and result")
    def events(db, kind, target=item):
        return db.execute("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind=? order by id limit 3",
                          (org,target,kind)).fetchall()
    def one(db, kind, target=item):
        rows = events(db,kind,target)
        expect(len(rows)==1, "missing or duplicate action on the pre-terminal branch")
        return rows[0]
    # Read the source events again, including the owner decision on the program,
    # before accepting matching identifiers in the fork or the summary.
    for kind in ("queue.lease","goal.worker_claim","goal.start","goal.drive","goal.resume","goal.output","goal.finish_intent"):
        rows = events(primary,kind)
        expect(len(rows) == (2 if kind=="goal.drive" else 1) and rows == events(before,kind) == events(after,kind),
               "worker loss changed original approval or execution")
    plan_id = report(one(primary,"goal.resume")[4])["approval_action"]
    def approval(db):
        return db.execute("select ts,actor,target,result,detail from actions where id=? and org_id=? and kind='goal.plan'",
                          (plan_id,org)).fetchall()
    approved = approval(primary)
    expect(type(plan_id) is int and len(approved)==1 and approved[0][1] == "owner" and approved==approval(before)==approval(after),
           "worker loss changed original plan decision")
    seal = one(primary,"goal.finish_intent")
    output = one(primary,"goal.output")
    expect(output[0] < seal[0] < one(primary,"queue.complete")[0] and sha(output[4].encode()) == worker["output_sha256"] and
           seal[2:4] == ("service:"+worker_name+"@"+org,"sealed") and
           exact(report(seal[4]),dict(intent_sha256=intent_pin,lease_epoch=1)), "missing original signed intent before worker loss")
    for db in (before,after):
        expect(not any(events(db,kind) for kind in ("queue.complete","queue.fail","queue.cancel","queue.release","queue.goal_settled")) and
               not db.execute("select 1 from actions where kind='queue.finish_receipt' and target=? limit 1",
                              (intent["receipt_target"],)).fetchone(), "owner settlement borrowed a worker finish")
    expect(not events(primary,"queue.paired_settled") and not any(events(before,k) for k in
           ("goal.worker_retired","queue.hold","queue.paired_settled")), "pre-terminal branch was already settled")
    retired, held, settled = (one(after,k) for k in ("goal.worker_retired","queue.hold","queue.paired_settled"))
    def credential(db):
        token = retained_worker_token(db,org,worker_name,live[4])
        expect(token, "lost or changed original worker credential")
        return token
    old = credential(before)
    expect(old[1] is None and credential(after) == (old[0],retired[1]) and retired[2:4] == ("owner","revoked") and
           exact(report(retired[4]),dict(worker=worker_name,lease_epoch=1)) and held[2:4] == ("service:loki-hub","held") and
           (seal[0] < held[0] < retired[0] < settled[0] if expiry_first else
            seal[0] < retired[0] < held[0] < settled[0] and held[1] == retired[1]) and
           exact(report(held[4]),dict(cause="unknown_act",transition="expire",
               reason="Review the original goal assignment before dispatching any replacement.")) and
           settled[1:4] == (end[10],"owner","settled"),
           "owner settlement lacks prior retirement and hold")
    ordered = (held,retired) if expiry_first else (retired,held)
    times = [recovery_instant(row[1]) for row in (output,seal,*ordered,settled)]
    readback = elapsed("worker-readback")
    epoch = datetime.datetime(1970,1,1,tzinfo=datetime.timezone.utc)
    def ms(t):
        return (t-epoch) // datetime.timedelta(milliseconds=1)
    expect(times == sorted(times) and times[1] <= recovery_instant(live[10]) and
           readback and int(readback["start_utc_ns"])//1_000_000 <= ms(times[2]) and
           ms(times[-1])*1_000_000 <= int(readback["finish_utc_ns"]), "owner settlement outside the detached period")
    review_pin = sha(encoded(["loki.offline-paired-settlement/1",org,item,repo,live[3],live[4],assignment,
                              intent_pin,result_pin,seal[0],seal[1],retired[0],retired[1],held[0],held[1]]))
    pins = dict(assignment_sha256=assignment,review_sha256=review_pin,result_sha256=result_pin)
    expect(exact(report(settled[4]),dict(**pins,intent_sha256=intent_pin,lease_epoch=1)),
           "owner settlement changed review or result")
    counts = dict(single_worker_counts(),completions=0,finish_receipts=0)
    review = dict(state="review",item_id=item,assignment_sha256=assignment,review_sha256=review_pin)
    done = dict(settled=True,item_id=item,**pins)
    expiry_control = dict(expiry_first=dict(hold_action_id=held[0],hold_at=held[1],
                                          pre_retirement=dict(state="reconcile",item_id=item))) if expiry_first else {}
    expect(exact(loss,dict(schema="loki.enterprise-preterminal-loss/1",scope="offline_local_worker",
        item_id=item,org=org,repo=repo,assignment_sha256=assignment,intent_sha256=intent_pin,
        intent_audit=dict(id=seal[0],ts=seal[1],sha256=sha(seal[4].encode())),
        snapshot_before_sha256=loss["snapshot_before_sha256"],snapshot_sha256=loss["snapshot_sha256"],
        retirement_audit_id=retired[0],settlement_audit_id=settled[0],revoked_at=retired[1],
        held=dict(state="queued",held_cause="unknown_act",lease_epoch=1,result=None,finished_at=None),
        review=review,settlement=done,readback=done,worker_keys_absent=True,
        controls=dict(wrong_owner=403,owner_route="retained_intent",hub_reopened=True,escrow_sha256=sha(retained),
                      retirement=dict(item_id=item,retired=True,lease_epoch=1,intent_sha256=intent_pin,
                                      retired_at=retired[1],action_id=retired[0]),
                      replay_retirement=200,missing_retirement=409,denied_retire=403,stale_retire=409,wrong_epoch=409,
                      missing_git_objects=[409,409,409],missing_settled_proof=409,
                      missing_intent=409,wrong_program=409,wrong_worker=409,
                      invalid_intent=409,missing_output=409,changed_receiver=409,unscoped=409,
                      wrong_review=409,regranted_scope=409,withdrawn_receiver=409,duplicate=200,repeated_settle=200),
        counts_before=dict(counts,settlements=0),counts_after=dict(counts,settlements=1),**expiry_control)),
        "pre-terminal receipt is missing a required refusal or exact owner settlement")


def worker_output_proof(db, worker, run):
    """Reconstruct the program result from the actual two drives and observed completion."""
    org, item = worker["org"], worker["item_id"]
    service = "service:" + worker["worker"] + "@" + org
    rows = db.execute("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? "
                      "and kind in ('goal.drive','goal.output','queue.complete') order by id limit 5",(org,item)).fetchall()
    expect([r[3] for r in rows] == ["goal.drive","goal.drive","goal.output","queue.complete"] and
           [r[4] for r in rows] == ["ok","ok","recorded","done"] and all(r[2] == service for r in rows),
           "missing or duplicate worker execution")
    planning, delivery, output, terminal = rows
    intent, controls = capture("worker.json.intent.json"), capture("worker.json.controls.json")
    start = run["local_start"]
    expected = dict(assignment_sha256=start["assignment_sha256"], watch_id=start["resume_watch_id"],
                    claim_sha256=worker["claim_sha256"], plan_revision=run["plan_revision"],
                    hub_plan_sha256=start["hub_plan_sha256"], integrated_head=run["integrated_head"],
                    composite_sha256=run["composite_sha256"])
    if "receiver_sha256" in worker or "receiver_sha256" in run:
        expect(digest(worker.get("receiver_sha256")) and run.get("receiver_sha256") == worker["receiver_sha256"],
               "worker and approved receiver disagree")
        expected.update(receiver_sha256=worker["receiver_sha256"])
    pin = dict(assignment_sha256=expected["assignment_sha256"], watch_id=expected["watch_id"],
               result_sha256=worker["completion_proof"]["result_sha256"],
               receipt_target=intent["receipt_target"], receipt_digest=intent["receipt_digest"])
    expect(run["worker_claim_sha256"] == expected["claim_sha256"] == sha(artifact("worker.json.claim.json")) and
           report(planning[5]).get("watch_id") == start["watch_id"] != expected["watch_id"] and
           report(planning[5]).get("assignment_sha256") == expected["assignment_sha256"] ==
           report(delivery[5]).get("assignment_sha256") and
           report(delivery[5]).get("watch_id") == expected["watch_id"] and exact(report(output[5]),expected) and
           exact(report(terminal[5]),dict(owner=worker["worker"],goal=pin)) and
           terminal[1] == controls["finished_at"] and all(recovery_instant(a[1]) <= recovery_instant(b[1])
                                                        for a,b in zip(rows,rows[1:])),
           "worker output differs from the approved program or committed result")
    expect(sha(output[5].encode()) == worker["output_sha256"], "output differs from signed worker finish intent")
    return worker["output_sha256"]


def worker_proof(link, merge, worker):
    expect(exact(worker, leg_marker("merge","ENTERPRISE_WORKER")) and
           worker["schema"] == "loki.enterprise-worker/1" and worker["scope"] == "offline_local_worker" and
           worker["worker"] == "offline-merge-worker" and worker["state"] == "done", "missing worker completion")
    claim = capture("worker.json.claim.json")
    final = worker["completion_proof"]
    if any("receiver_sha256" in row for row in (link, worker, claim)) or "receiver" in merge:
        expect(digest(link.get("receiver_sha256")) and link["receiver_sha256"] == claim.get("receiver_sha256") ==
               worker.get("receiver_sha256") == merge.get("receiver", {}).get("receiver_sha256"),
               "receiver differs from approved worker claim")
    expect(claim["schema"] == "loki.enterprise-worker-claim/1" and final["schema"] == "loki.linked-worker/1" and
           final["scope"] == "offline_simulation" and claim["scope"] == worker["scope"] and
           claim["worker"] == worker["worker"] and worker["change"] == claim["change"] == link["change"] and
           worker["admission_sha256"] == claim["admission_sha256"] == merge["admission_sha256"] and
           worker["request_sha256"] == claim["request_sha256"] == link["request_sha256"] and
           worker["claim_sha256"] == sha(artifact("worker.json.claim.json")) == merge["worker_claim_sha256"],
           "dispatch is not bound to intake")
    pub = artifact("keys/worker.pub")
    expect(pub == artifact("worker.json.pub.pem") and sha(pub) == worker["signer_sha256"] == artifact("keys/worker.pin").decode() and
           pub not in (artifact("keys/observer.pub"), artifact("keys/journal.pub")), "worker identity mismatch")
    for row in (worker, claim, final):
        expect(all(row[k] == link[k] for k in ("org","repo","trace_id","invocation_id")) and row["item_id"] == link["queue_item_id"] and
               exact(row["lease_epoch"],1) and row["signature"]["alg"] == "EdDSA" and row["signature"]["kid"] == worker["signature"]["kid"] and
               row["signature"]["sig"], "worker lease changed")
    expect(worker["artifact_sha256"] == merge["artifact"]["archive_sha256"] and
           worker["merge_sha256"] == sha(artifact("merge.json")) and worker["merge_commit"] == merge["merge_commit"] and
           final["result_sha256"] == sha(encoded(committed_worker_result(worker))),
           "worker result differs from approved archive")
    expect(exact([worker[k] for k in ("dispatches","lease_status","dispatch_heartbeat_status","lease_replay_status",
           "finish_status","finish_replay_status","revoked_lease_status","revoked_finish_status")],
           [1,200,200,409,200,200,401,401]), "missing worker recovery or revocation control")


def program_assertions(receipt, claims, reopened, events):
    """Check the signed rerun and the independently reopened policy revisions."""
    asks = ("Use the expected payment amount even if the quote differs.",
            "Do not ship a cancelled order.", "Allow shipment of a ready order.")
    expected = [dict(line=f"[L{i}] {ask}", status="met") for i, ask in enumerate(asks, 1)]
    reason = "missing or contradictory scoped order assertions"
    expect(isinstance(claims, dict) and exact(claims, reopened) and digest(claims.get("source"), 16) and
           exact(claims.get("base"), [False] * 3) and exact(claims.get("head"), [True] * 3) and
           exact(claims.get("integrated_head"), [True] * 3), reason)
    rows, proof = receipt.get("issue_acceptance"), receipt.get("proof_rerun")
    expect(isinstance(rows, list) and len(rows) == len(expected) and
           all(isinstance(row, dict) and all(row.get(k) == v for k, v in wanted.items())
               for row, wanted in zip(rows, expected)) and
           receipt.get("issue_acceptance_source") == "issue" and receipt.get("issue_acceptance_judge") == "count of Loki-run checks" and
           isinstance(proof, dict) and exact([proof.get("exit"), proof.get("failed")], [0, 0]) and
           type(proof.get("proved")) is int and proof["proved"] >= len(expected), reason)
    latest = None
    for raw in events.splitlines():
        row = report(raw)
        expect(row, reason)
        if row.get("type") == "proof.rerun" and row.get("stage") == "implement":
            latest = row
    expect(latest and latest.get("run") == receipt.get("run_id") and type(latest.get("seq")) is int and
           exact(latest["seq"], claims.get("rerun_sequence")), reason)
    event = latest.get("data")
    expect(isinstance(event, dict) and event.get("source") == "issue" and exact([event.get("exit"), event.get("failed"), event.get("proved")],
                                            [0, 0, proof["proved"]]), reason)
    checks = event.get("statuses")
    expect(isinstance(checks, list) and len(checks) == len(expected), reason)
    for item, wanted in zip(checks, expected):
        expect(isinstance(item, dict) and type(item.get("checks")) is int and item["checks"] > 0 and
               all(item.get(k) == v for k, v in wanted.items()), reason)
        wanted["checks"] = item["checks"]
    expect(exact(claims.get("lines"), expected), reason)
    return expected


def plan_authority_proof(link, merge, plan, body, readback):
    run = merge["program"]
    timing = run.get("timing")
    expect(isinstance(timing, dict) and set(timing) == {"intake_approved_at","opened_at","shown_at","approved_at","plan_until"}
           and exact(timing, plan.get("timing")) and exact(timing, readback.get("program_timing")) and
           timing["intake_approved_at"] == link["approval"]["approved_at"] and
           timing["opened_at"] == body["goal_context"]["opened_at"], "unbound plan timing")
    times = [recovery_instant(timing[key]) for key in ("intake_approved_at","opened_at","shown_at","approved_at")]
    times.append(recovery_instant(merge["approval"]["approved_at"]))
    expect(times == sorted(times) and times[-1] <= datetime.datetime.now(datetime.timezone.utc) and
           (timing["plan_until"] is None or times[-2] < recovery_instant(timing["plan_until"])),
           "plan expired or approved out of order")
    refused = dict(expired_plan=409, wrong_authority=403, missing_assignment=409, wrong_lease=409,
                   wrong_request=409, wrong_assignment_operator=409, wrong_operator=409, missing_receipt=409)
    if any("receiver_sha256" in source or "workspace_approval" in source
           for source in (link, run, plan.get("displayed", {}), body["goal_context"])):
        refused["wrong_receiver"] = 409
    expect(all(exact(value, refused) for value in (run.get("refusals"), plan.get("refusals"), readback.get("program_refusals"))),
           "missing expired plan or denied role control")


def owner_start_proof(db, link, run, plan, readback, checkout, record, merged_at, admission_hash):
    """Reconstruct the two distinct seats. An owner may approve a leased
    task, but the original operator and their business agreement never change."""
    start, timing = run.get("local_start"), run["timing"]
    expect(isinstance(start, dict) and exact(start, plan.get("local_start")) and
           exact(start, readback.get("program_local_start")), "owner start readbacks differ")
    invocation, operator, goal = link["invocation_id"], link["actor"], link["expectation"]["goal_sha256"]
    scoped = any("receiver_sha256" in source or "receiver" in source or "workspace_approval" in source
                 for source in (link, run, plan["displayed"], record))
    receiver_pin, scope = [], []
    if scoped:
        peer = link["receiver"]
        receiver = sha(encoded(["loki.goal.receiver/1", link["host"], peer["repo"], "refs/heads/main", peer["head"]]))
        expect(receiver == peer["receiver_sha256"] == link["receiver_sha256"] == run["receiver_sha256"] and
               exact(run["receiver"], peer), "different owner receiver authorization")
        receiver_pin = [receiver]
    assignment = dict(org=link["org"], repo=link["repo"], project=link["project"], item=link["queue_item_id"],
                      requester=operator, invocation=invocation, change=link["change"], trace_id=link["trace_id"],
                      request_sha256=link["request_sha256"], goal_sha256=goal, expectation_sha256=link["expectation_sha256"],
                      lease_epoch=1, worker_claim_sha256=run["worker_claim_sha256"])
    if scoped:
        assignment["receiver_sha256"] = receiver
    binding = dict(owner=operator, request_ref="req-" + invocation, expectation_sha256=link["expectation_sha256"],
                   assignment_sha256=sha(encoded(assignment)))
    if scoped:
        binding["receiver_sha256"] = receiver
    request = dict(request_ref=invocation, owner="owner", goal_sha256=goal,
                   checkout_sha256=sha(str(checkout).encode()), assignment=binding)
    expect(operator != "owner" and digest(start.get("hub_plan_sha256")) and
           all(re.fullmatch(r"rq-[0-9]{14}-[a-f0-9]{8}", start[k]) for k in ("watch_id", "resume_watch_id")) and
           start["watch_id"] != start["resume_watch_id"] and exact(start, dict(
               request_ref=invocation, owner="owner", operator=operator, checkout_sha256=request["checkout_sha256"],
               goal_sha256=goal, watch_id=start["watch_id"], resume_watch_id=start["resume_watch_id"],
               accepted_at=start["accepted_at"], resumed_at=start["resumed_at"], start_status=200, resume_status=200,
               receipt_state="accepted", receipt_mode="local", outcome_id=link["expectation_sha256"],
               assignment_sha256=binding["assignment_sha256"], hub_plan_sha256=start["hub_plan_sha256"])),
           "different checkout, worker or initiating operator")
    receipt = retained_start(db,["owner"],invocation)
    expect(receipt and receipt[0] and exact(report(receipt[0]), dict(mode="local", state="accepted", goal_request=request,
           goal_assignment=assignment, goal_expectation=link["expectation"])), "original owner acceptance missing")
    item, org, plan_id = assignment["item"], link["org"], goal[:16]
    worker = "offline-merge-worker"
    service = "service:" + worker + "@" + org
    # Rebuild the authority chain from the scoped Hub, independently of the
    # program's copy. Keep row identifiers and original detail key order for
    # comparison with the terminal worker's signed consent digest.
    rows = retained_authorizations(db,org,item,plan_id,invocation,binding["assignment_sha256"])
    expect([row[3] for row in rows] == ["goal.worker_claim","goal.start","goal.drive","goal.plan","goal.resume","goal.drive"],
           "incomplete or duplicated owner and worker actions")
    chain = [[*row[:7],report(row[7])] for row in rows]
    claim, began, planning, approved, resumed, building = chain
    stage = db.execute("select id,ts,actor,detail from actions where org_id=? and target=? and kind='queue.stage' "
                       "and result='offline goal claim' order by id", (org,item)).fetchall()
    expect(len(stage) == 1 and stage[0][0] < claim[0] and stage[0][2] == service and
           exact(report(stage[0][3]), dict(owner=worker,stage="offline goal claim",lease_epoch=1)) and
           claim[2] == service and claim[6] == "bound" and digest(admission_hash) and
           exact(claim[7],dict(scope="offline_local_worker", **assignment, admission_sha256=admission_hash,worker=worker)),
           "worker claim or lease heartbeat does not identify this request")
    decision = dict(request_ref=invocation, revision=run["plan_revision"], outcome_id=link["expectation_sha256"],
                    assignment_sha256=binding["assignment_sha256"])
    expect(approved[2] == "owner" and exact(approved[7], dict(decision=decision,operator=operator,
           checkout_sha256=request["checkout_sha256"],item=item,goal_sha256=goal)), "Hub approval does not identify this plan")
    # Physical identities are reopened by the fixed Git reader in program_proof.
    # Compare both owner actions to that live readback and the two exact paths.
    physical = {}
    if scoped:
        physical = readback.get("program_checkouts")
        expect(isinstance(physical, dict) and set(physical) == {"checkout_identity_sha256", "receiver_checkout_identity_sha256",
               "receiver_checkout_sha256"} and all(digest(value) for value in physical.values()) and
               physical["checkout_identity_sha256"] != physical["receiver_checkout_identity_sha256"] and
               physical["receiver_checkout_sha256"] == sha(str(checkout.parent / "receiver-checkout").encode()),
               "working checkout identities unavailable")
    for accepted,drive,at,watch,extra in (
        (began, planning, start["accepted_at"], start["watch_id"], {}),
        (resumed, building, start["resumed_at"], start["resume_watch_id"],
         dict(approval_action=approved[0],plan_revision=run["plan_revision"],hub_plan_sha256=start["hub_plan_sha256"]))):
        expect(accepted[1:3] == [at, "owner"] and accepted[6] == "ok" and exact(accepted[7],
               dict(assignment_sha256=binding["assignment_sha256"], request_ref=invocation, goal_sha256=goal,
                    checkout_sha256=request["checkout_sha256"], watch_id=watch, provider="claude", model="sonnet", **physical, **extra)),
               "missing owner start or scoped resume")
        expect(drive[2] == service and drive[6] == "ok" and exact(drive[7],dict(accepted_action=accepted[0],
               watch_id=watch, assignment_sha256=binding["assignment_sha256"])), "worker ran without its exact authorization")
    scope_times = []
    if scoped:
        grants = db.execute("select id,ts,actor,org_id,result,detail from actions where target=? and kind='goal.receiver_scope'",
                            (item,)).fetchall()
        expect(len(grants) == 1 and grants[0][0] == link["receiver_scope_id"] < stage[0][0] and
               grants[0][2:5] == ("owner", org, "bound") and exact(report(grants[0][5]), peer),
               "receiver scope was not retained before the original worker claim")
        scope_times = [grants[0][1]]
    times = [timing["intake_approved_at"],*scope_times,stage[0][1],claim[1],began[1],planning[1],timing["opened_at"],timing["shown_at"],
             timing["approved_at"],approved[1],resumed[1],building[1],merged_at]
    expect(timing["plan_until"] is None and list(map(recovery_instant, times)) == sorted(map(recovery_instant, times)),
           "owner start, decision and resume out of order")
    expect(record["complete"] is True and exact(record["hub_request"], request) and record["spec_sha256"] == goal and
           record["goal"] == link["goal"] and record["first_opened"] == timing["opened_at"] and
           record["plan"]["sha256"] == run["plan_sha256"] and record["frozen"]["sha256"] == run["frozen_sha256"],
           "goal record does not belong to the accepted request")
    shown = record["plan"]["shown"]
    asks = [a for a in record["asks"] if a["kind"] == "plan"]
    displayed = plan["displayed"]
    lines = [dict(id=line["id"], text=line["text"], state="open") for line in record["acceptance"] if not line.get("part")]
    expect(len(asks) == 1 and len(lines) == 3 and shown["at"] == timing["shown_at"] and shown["waits"] is True and
           shown.get("until") is None and exact(displayed["lines"], lines) and displayed["text"].strip() and
           sha(encoded([[line["id"],line["text"]] for line in lines])) == run["frozen_sha256"],
           "accepted lines or shown plan changed")
    path = str(checkout / ".loki/milestones" / (plan_id + ".json"))
    if scoped:
        # Rebuild workspaceOf's revision from the retained configuration, checkout paths and original origins.
        config = checkout / "loki.yaml"
        source = dict(path=str(config), sha256=sha(artifact(str(config.relative_to(root)))))
        inputs = [[source, link["host"], "orders", link["repo"]]]
        members = []
        for alias, repo, directory, base in ((".", link["repo"], checkout, run["base"]),
                                             ("repo-002", peer["repo"], checkout.parent / "receiver-checkout", peer["head"])):
            inputs.extend([[repo, str(directory)], ["https://" + link["host"] + "/" + repo + ".git", alias]])
            members.append(dict(alias=alias, host=link["host"], repo=repo, base_ref="refs/heads/main", base_sha=base, start_sha=base))
        roster = dict(revision=sha(b"".join(map(encoded, inputs))), members=members)
        expect(exact(roster, displayed.get("workspace_approval")) and exact(roster, record.get("workspace_approval")) and
               record["workspace"]["name"] == "orders" and record["workspace"]["revision"] == roster["revision"] and
               record["workspace"]["home"] == link["repo"] and exact(record["workspace"]["members"], {"repo-002": peer["repo"]}) and
               record["workspace"].get("initial_home", run["base"]) == run["base"] and
               record["branch"] == "loki/prog-" + plan_id and record["base_branch"] == "main",
               "displayed workspace differs from the authorized checkouts")
        expect(exact(record["workspace_heads"], {".": run["integrated_head"], "repo-002": peer["head"]}) and
               exact(record["workspace_advances"], [dict(alias=".", before=run["base"], after=run["integrated_head"])]) and
               not record.get("repos") and not record.get("repo_folders") and
               all(p.get("repo") in (None, ".") and p.get("phase") != "contract"
                   for w in record["waves"] for p in w["parts"].values()) and
               all(alias == "." for line in record["acceptance"] for alias in line.get("needs", [])) and
               list(record["waves"][0]["parts"]) == ["policy"] and
               exact(record["waves"][0]["parts"]["policy"]["write_scope"], [run["path"]]),
               "receiver was assigned work or the primary advanced outside its approved order")
        scope = [roster]
    revision = sha(encoded([path, goal, run["plan_sha256"], shown, lines, displayed["text"], "absent", None, asks[0]["id"], [], request, *scope]))
    expect(revision == run["plan_revision"] and len(record["answers"]) == 1, "different displayed plan revision")
    answer = record["answers"][0]
    wave = answer["wave"]
    expect(type(wave) is int and wave == 2 and record["waves"][0]["n"] == 1 and
           answer["text"] == "go" and answer["applied"] is True and answer["source"] == "the owner in the Loki Hub" and
           answer["outcome_action"] == "attach" and answer["outcome_id"] == link["expectation_sha256"] and
           answer["at"] == timing["approved_at"] and answer["plan_revision"] == revision, "unapplied owner decision")
    keys = ("id","title","slice","depends_on","repo","lines","write_scope","inputs","hands_over") + (("phase",) if scoped else ())
    orders = [[p.get(k) for k in keys]
              for p in record["waves"][0]["parts"].values()]
    pin = sha(encoded([invocation,"owner",goal,request["checkout_sha256"],operator,binding["request_ref"],
                       binding["expectation_sha256"],binding["assignment_sha256"],*receiver_pin,revision,link["expectation_sha256"],
                       run["plan_sha256"],shown,record["frozen"]["revision"],run["frozen_sha256"],asks[0]["id"],asks[0]["at"],wave,orders,*scope]))
    expect(pin == answer["hub_plan_sha256"] == start["hub_plan_sha256"], "engine consent differs from the approved work order")
    consent_hash = sha(encoded([sha(encoded(run)), run["worker_claim_sha256"], report(receipt[0]), *chain]))
    return dict(assignment_sha256=binding["assignment_sha256"], hub_plan_sha256=pin, consent_sha256=consent_hash,
                plan_shown_at=timing["shown_at"], plan_approved_at=timing["approved_at"],
                owner_start_sha256=sha(encoded(start)), owner_accepted_at=start["accepted_at"], owner_resumed_at=start["resumed_at"])


def program_proof(link, merge, worker):
    """Recover the actual first member, using the leased job and issuer as anchors."""
    run = merge.get("program")
    expect(isinstance(run, dict) and run.get("schema") == "loki.enterprise-program/1" and
           run.get("scope") == "offline_managed_worktree" and run.get("provider") == "local_cli_stand_in",
           "missing managed program")
    expect(all(run[k] == link[k] for k in ("org","repo","change","invocation_id","trace_id","request_sha256","expectation_sha256"))
           and run["item_id"] == link["queue_item_id"] and run["worker_claim_sha256"] == worker["claim_sha256"]
           and run["goal_sha256"] == link["expectation"]["goal_sha256"], "program is for another request")
    expect(all(digest(run[k]) for k in ("plan_sha256","plan_revision","frozen_sha256")) and
           exact(run["approval"], dict(actor="owner", revision=run["plan_revision"], action="go", status=200)),
           "program did not use the approved plan")
    policy = sha(encoded({"claude":{"build":["sonnet"]}}))
    expect(exact(run.get("route"), dict(adapter="claude", model="sonnet", policy_sha256=policy, denied_model="opus",
                                       denied_dispatches=0, denied=True)), "model selection or refusal missing")
    expect(run["isolated"] is True and exact(run["dispatches"], 1) and run["verdict"] == "VERIFIED" and
           run["path"] == "customer/order-policy.mjs" and run["base"] == merge["base"] and
           run["head"] == merge["members"][0] and run["base"] != run["head"] and
           digest(run["tree"], 40) and run["run_id"], "managed run did not produce the approved member")
    peer = link.get("receiver")
    expect(isinstance(peer, dict) and digest(link.get("receiver_sha256")) and
           exact(run.get("receiver"), peer) and peer["receiver_sha256"] == link["receiver_sha256"] ==
           run.get("receiver_sha256") == worker.get("receiver_sha256") and
           all(exact(merge["receiver"].get(key), value) for key, value in peer.items()) and
           digest(run.get("integrated_head"), 40) and run["integrated_head"] != run["base"],
           "managed program lacks the separately authorized receiver")
    # The engine proves the primary integration commit. Group verification later replaces only that head.
    heads = [dict(repo=link["repo"], head=run["integrated_head"]), dict(repo=peer["repo"], head=peer["head"])]
    expect(exact(run.get("ordered_heads"), heads) and
           exact(merge["ordered_heads"], [dict(repo=link["repo"], head=merge["merge_commit"]), heads[1]]),
           "engine and merged repository order or receiver differ")
    identity = sha(encoded(run))
    readback = leg_marker("merge", "ENTERPRISE_MERGE_READBACK")
    expect(identity == merge["program_sha256"] == merge["approval"]["program_sha256"] ==
           worker["program_sha256"] == readback["program_sha256"], "unbound program identity")
    plan_bytes = artifact("merge-work/program-plan.json")
    plan = report(plan_bytes)
    expect(sha(plan_bytes) == run["plan_record_sha256"] and plan["program_id"] == run["goal_sha256"][:16] and
           plan["outcome_id"] == link["expectation_sha256"] and
           plan["run_id"] == run["run_id"] and plan["frozen"]["sha256"] == run["frozen_sha256"] and
           plan["revision"] == plan["approval_revision"] == run["plan_revision"] and
           plan["approved_by"] == "the owner in the Loki Hub" and
           exact([plan["stale_status"],plan["approval_status"]], [409,200]) and
           sha(encoded([plan["product"],plan["technical"]])) == run["plan_sha256"], "approved plan changed")
    agreement = artifact("merge-work/program-outcome.json")
    composite = artifact("merge-work/program-composite/composite.json")
    body = report(composite)
    expect(sha(agreement) == run["outcome_sha256"] and
           exact(report(agreement), dict(id=link["expectation_sha256"], expectation=link["expectation"])) and
           sha(composite) == run["composite_sha256"] and body["schema"] == "loki.v10.program-composite/1" and
           body["goal_sha256"] == run["goal_sha256"] and body["expectation_sha256"] == link["expectation_sha256"] and
           body["run_id"] == "prog-" + plan["program_id"] and body["verdict"] == "VERIFIED" and
           body["goal_context"]["plan_sha256"] == run["plan_sha256"] and
           body["goal_context"]["approved_revision"] == run["plan_revision"] and
           body["goal_context"]["hub_plan_sha256"] == run["local_start"]["hub_plan_sha256"] and
           body["goal_context"]["frozen_sha256"] == run["frozen_sha256"], "sealed program or outcome changed")
    plan_authority_proof(link, merge, plan, body, readback)
    checkouts = [p for p in (root / "merge-work").iterdir() if re.fullmatch("enterprise-group-[A-Za-z0-9]{6}", p.name)]
    expect(len(checkouts) == 1 and checkouts[0].resolve() == checkouts[0] and (checkouts[0] / ".git").is_dir() and
           merge["approval"]["worker_claim_sha256"] == worker["claim_sha256"], "worker checkout or merge approval changed")
    checkout = checkouts[0]
    record = capture(str(checkout.relative_to(root) / ".loki/milestones" / (plan["program_id"] + ".json")))
    roster = plan["displayed"]["workspace_approval"]
    expect(exact(body["goal_context"], dict(opened_at=run["timing"]["opened_at"], plan_sha256=run["plan_sha256"],
           frozen_sha256=run["frozen_sha256"], approved_revision=run["plan_revision"],
           hub_plan_sha256=run["local_start"]["hub_plan_sha256"], workspace_approval=roster,
           receiver_sha256=peer["receiver_sha256"])), "signed program lost its approved workspace")
    assertion = "receiver accepts the correct amount and cancellation rules"
    script = artifact(str(checkout.relative_to(root) / "check-receiver.sh"))
    observations = []
    for phase in ("base", "final", "without"):
        passed = phase == "final"
        marker = ("PASS " if passed else "FAIL ") + assertion + "\n"
        commits = {link["repo"]: run["integrated_head"] if passed else run["base"], peer["repo"]: peer["head"]}
        observation = dict(phase=phase, commits=commits, exit=0 if passed else 1, result="pass" if passed else "assertion",
                           output_sha256=sha(encoded([marker, ""])))
        if phase == "without":
            observation["without"] = link["repo"]
        observations.append(observation)
    workspace = dict(name="orders", revision=roster["revision"], pull_requests=False, goal_verdict="VERIFIED",
                     members=[dict(id=link["repo"], key=".", base=run["base"], head=run["integrated_head"]),
                              dict(id=peer["repo"], key="repo-002", base=peer["head"], head=peer["head"])],
                     proof=dict(script_sha256=sha(script), assertion=assertion, essential=[link["repo"]]),
                     observations=observations)
    expect(exact(body.get("workspace"), workspace) and exact(record.get("workspace_result"), workspace) and
           exact(body["rollback_order"], ["."]) and record["label_on"]["base"] == run["base"] and
           record["label_on"]["tree"] == run["integrated_head"], "signed joint observations differ from the approved heads")
    part = record["waves"][0]["parts"]["policy"]
    expect(part["run_id"] == run["run_id"] and part["state"] == "done" and part["merge"]["state"] == "merged" and
           part["result"]["head_sha"] == run["head"] and exact(part["touched"], [run["path"]]) and
           [p["id"] for w in record["waves"] for p in w["parts"].values() if not p.get("closing")] == ["policy"],
           "retained work differs from the managed member")
    with retained_hub() as db:
        consent = owner_start_proof(db, link, run, plan, readback, checkout, record, merge["approval"]["approved_at"],
                                    worker["admission_sha256"])
        final = worker["completion_proof"]
        expect(final["program_sha256"] == identity and final["consent_sha256"] == consent["consent_sha256"],
               "worker signed a different program or approval history")
    step, = body["steps"]
    proof, = step["proofs"]
    expect(step["name"] == "." and digest(run["integrated_head"],40) and step["head"] == run["integrated_head"] and
           proof["receipt"] == "receipts/policy.json" and proof["receipt_sha256"] == run["receipt_sha256"] ==
           sha(artifact("merge-work/program-composite/receipts/policy.json")), "member was not sealed by this program")
    public = artifact("keys/program.pub")
    pins = os.environ.get("LOKI_EXERCISE_PINS", "").split(":")
    expect(len(pins) == 4 and digest(pins[3]) and pins[3] == run["signer_sha256"] and
           public == artifact("merge-work/program.pub") and
           sha(public) == run["signer_sha256"] == artifact("keys/program.pin").decode() and
           run["signer_sha256"] != merge["queue_signer_sha256"], "program signer differs or roles overlap")
    for field, path in (("receipt_sha256","program-receipt.json"),("events_sha256","events.jsonl"),("proof_sha256","program-proof.sh")):
        expect(run[field] == sha(artifact("merge-work/" + path)), "missing or changed program evidence")
    receipt = capture("merge-work/program-receipt.json")
    expect(receipt["schema"] == "loki.v10.receipt/1" and receipt["verdict"] == "VERIFIED" and
           receipt["proof"]["stands"] is True and receipt["provider"] == "claude" and
           (receipt["run_id"], receipt["base_sha"], receipt["head_sha"], receipt["tree"]) ==
           (run["run_id"], run["base"], run["head"], run["tree"]) and receipt["verification"]["jwt"] and
           all(receipt["model_policy"][k] == v for k,v in
               dict(source="file", adapter="claude", build=["sonnet"], sha256=policy).items()),
           "program evidence contradicts the signed worker")
    assertions = program_assertions(receipt, run.get("assertions"), readback.get("program_assertions"),
                                    artifact("merge-work/events.jsonl"))
    # The reader imports the engine. Resolve those imports only in the
    # original detached candidate, never in a submitted proof directory.
    rebuilt = root / "rebuild"
    expect(candidate_bound and candidate_checkout(rebuilt, revision, detached=True) and
           exact(review_identity(primary, root, revision, review_seal), review),
           "review source or detached reader changed")
    reader = rebuilt / "tests/min/fixtures/verify-pr-group.ts"
    opened = subprocess.run(["bun", "--no-install", "--no-env-file", "--config=/dev/null", str(reader),
                             "--readback", str(root / "merge-work")], cwd=rebuilt,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45,
                            env=dict({key:os.environ[key] for key in ("PATH","HOME","TMPDIR") if key in os.environ},
                                     LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256=pins[3]))
    prefix = b"ENTERPRISE_MERGE_READBACK "
    expect(opened.returncode == 0 and opened.stdout.startswith(prefix) and
           exact(report(opened.stdout[len(prefix):]), readback), "program or Git readback did not agree")
    return dict(**consent, program_sha256=identity, plan_sha256=run["plan_sha256"], plan_record_sha256=run["plan_record_sha256"],
                plan_revision=run["plan_revision"], program_ordered_heads=heads, program_workspace_revision=roster["revision"],
                program_workspace_sha256=sha(encoded(body["workspace"])),
                program_composite_sha256=run["composite_sha256"], program_opened_at=body["goal_context"]["opened_at"],
                engine_receipt_sha256=run["receipt_sha256"], member_head=run["head"],
                model_route=run["route"], work_scope=run["scope"], provider=run["provider"],
                order_assertions=assertions, group_package_checks="synthetic_stand_in")


def observed_proof(link, merge, order, outcome, check):
    expected_identity = ("trace_id", "invocation_id", "request_sha256")
    order_ref = sha(encoded([link["invocation_id"], link["request_sha256"], "A"]))
    expect(order["schema"] == "loki.linked-order-operation/1" and order["scope"] == "isolated_offline_customer_operation" and
           outcome["schema"] == "loki.enterprise-outcome/1" and outcome["scope"] == "offline_simulation" and
           outcome["deployment_evidence"] == "isolated_fixture_activation", "unsupported customer operation")
    expect(all(row["order_ref"] == order_ref and row["admission_sha256"] == merge["admission_sha256"] and
               row["merge_sha256"] == sha(artifact("merge.json")) and all(row[k] == link[k] for k in expected_identity)
               for row in (order, outcome)), "different order or authorization")
    expect(check["schema"] == "loki.linked-learning-review/1" and check["scope"] == "offline_simulation" and
           check["outcome_sha256"] == sha(artifact("outcome.json")) and exact(leg_marker("outcome", "ENTERPRISE_RECHECK"),
           dict(outcome_sha256=check["outcome_sha256"], evidence_sha256=check["evidence_sha256"])), "missing outcome readback")
    for k, field in (("baseline", "baseline_artifact"), ("merged", "artifact")):
        expect(exact(order[k], dict(head=merge[field]["commit"], policy_sha256=merge[field]["policy_sha256"])), "policy identity changed")
    observed = order["observed"]
    expect(exact(observed["orders"], [dict(id="A", status="cancelled", actor="Lee", shipments=0, refunds=1),
           dict(id="B", status="shipped", actor=None, shipments=1, refunds=0)]), "incorrect customer effects")
    recovery, ordinary = observed["recovery"], observed["ordinary_delivery"]
    expect(replayed_deliveries(observed), "missing interruption or replay evidence")
    dispatch_digest = pending_dispatch_proof(observed, outcome["service_windows"], check["broker"], order_ref,
                                             merge["artifact"]["policy_sha256"])
    settlement = observed["settlement"]
    failed, repaired = settlement["failed"], settlement["repaired"]
    expect(settlement["observer"] == "independent_read_only_sqlite" and settlement["interrupted"] == recovery["stream_id"] and
           failed["id"] == repaired["id"] == "A" and failed["paid"] == 604 and failed["expected"] == repaired["paid"] == repaired["expected"] == 302 and
           all(type(row[key]) is int for row in (failed, repaired) for key in ("paid", "expected")) and
           exact([failed["commits"], repaired["commits"], failed["repairs"], repaired["repairs"]], [1, 1, 0, 1]),
           "settlement or duplicate correction mismatch")
    install, boundary = outcome["installation"], outcome["boundary"]
    trusted_key = artifact("keys/journal.pub")
    expect(trusted_key == artifact("outcome.json.pub.pem") == outcome["machine_public_key"].encode() and
           sha(trusted_key) == artifact("keys/journal.pin").decode() == check["machine_public_key_sha256"] and
           artifact("keys/observer.pin").decode() == install["observer"] == boundary["observer"] and
           digest(boundary["observer"]) and
           outcome["journal"] == str(root / "outcome.json.journal") and
           sha(artifact("outcome.json.journal/ship.jsonl")) == outcome["journal_sha256"] == check["outcome_journal_sha256"],
           "untrusted observer or changed journal")
    expect(install["authorization"] and install["authorization"] == settlement["authorization"] and
           install["request_sha256"] == link["request_sha256"] and install["repository"] == merge["repo"] and
           install["workspace"] == order["workspace_revisions"] == cancellation["commits"] and
           install["admission_sha256"] == merge["admission_sha256"] and install["merge_sha256"] == order["merge_sha256"] and
           install["deployment_policy_sha256"] == merge["artifact"]["policy_sha256"] and digest(install["observer_source_sha256"]),
           "activation or service revision mismatch")
    site = ["offline_simulation", link["repo"], link["expectation"]["goal_sha256"], link["expectation_sha256"],
            merge["group_receipt_sha256"], merge["artifact"]["archive_sha256"], sha(encoded(install)),
            "offline-order-" + order_ref[:24], "order-monitor", "staging", settlement["installation_started_at"], install["observer"], 300]
    keys = ("scope","repository","goal_sha256","expectation_sha256","composite_sha256","release_sha256","installation_sha256",
            "move","target","environment","deployed_at","observer","max_age_s")
    expect(exact([boundary[k] for k in keys], site) and exact(boundary["expectation"], link["expectation"]) and
           install["release_sha256"] == site[5] and install["move"] == site[7] and install["installed_at"] == site[10] and
           sha(encoded(["loki.outcome-boundary/1", *site])) == boundary["boundary_sha256"] == check["boundary_sha256"],
           "different observation boundary")
    records = outcome["records"]
    expect(len(records) == len(settlement["windows"]) == 2, "missing measurement window")
    for index, (entry, window) in enumerate(zip(records, settlement["windows"])):
        signed, observed_row = entry["signed"], entry["admitted"]
        expect(exact(observed_row["report"], signed) and digest(signed["signature"], 128) and
               signed["boundary_sha256"] == boundary["boundary_sha256"] and signed["schema"] == "loki.outcome-window/1" and
               signed["complete"] is True and type(signed["samples"]) is int and signed["samples"] >= 2 and
               exact([signed["generation"], signed["value"], observed_row["state"]], [index+1, 1-index, ("missed","met")[index]]) and
               exact(window, {k:signed[k] for k in ("started_at","ended_at","observed_at","samples","value")}),
               "measurement inconsistent with settlement")
        message = [signed[k] for k in ("schema","boundary_sha256","generation","started_at","ended_at","observed_at","samples","value","complete")]
        record = check[("retained_failure","measurement")[index]]
        expect(record["record"] and record["record"] == observed_row["record"] and
               record["sha256"] == observed_row["sha256"] == sha(encoded(message)), "measurement reference mismatch")
    negative, corrected = (r["signed"] for r in records)
    instant = lambda s: datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=datetime.timezone.utc)
    times = [site[10], negative["started_at"], negative["ended_at"], negative["observed_at"], settlement["repaired_at"],
             corrected["started_at"], corrected["ended_at"], corrected["observed_at"]]
    expect(list(map(instant, times)) == sorted(map(instant, times)) and
           all((instant(row["ended_at"])-instant(row["started_at"])).total_seconds() == link["expectation"]["window_seconds"] for row in (negative,corrected)) and
           check["retained_failure"]["record"] != check["measurement"]["record"], "repair needs fresh independent measurement")
    expect(check["broker"]["order_sha256"] == sha(artifact("linked-order.json")) and
           exact(check["broker"]["recovery"], recovery) and exact(check["broker"]["ordinary_delivery"], ordinary) and
           check["order_ref"] == order_ref and check["change"] == link["change"] and
           exact(check["credit"], dict(issued=True, window="met", earlier_failure_retained=True)), "missing linked learning decision")
    return dispatch_digest


def retained_learning_proof(db, link, credit, worker):
    """Reopen the actual intake, worker seal and both audit pieces used by the Hub screen."""
    org, item, approval = link["org"], link["queue_item_id"], link["approval"]
    grant = db.execute("select id from actions where org_id=? and target=? and kind='member.scope' and result='ok' order by id desc limit 1",
                       (org, link["actor"])).fetchone()
    expect(grant == (int(approval["id"]),), "learning grant was superseded")
    admission = {k: link[k] for k in ("host", "org", "repo", "actor", "installation_id", "repository_id", "invocation_id",
                                       "trace_id", "request_sha256", "expectation_sha256")}
    admission.update(item_id=item, approval_id=approval["id"], project=link["project"], change=link["change"])
    if "receiver_sha256" in link:
        viewer = link["receiver_authorization"]
        admission.update(receiver_sha256=link["receiver_sha256"], receiver_scope_id=link["receiver_scope_id"],
                         receiver_actor=viewer["actor"], receiver_grant_id=viewer["grant_id"])
    parts = [("learning.offline_admission", "bound", admission),
             ("learning.offline_worker", "observed", worker["completion_proof"]),
             ("learning.offline_rehearsal", "observed", dict(credit, recovery=None)),
             ("learning.offline_recovery", "observed", credit["recovery"])]
    rows = db.execute("select id, kind, result, actor, detail, ts from actions where org_id=? and target=? "
                      "and kind in (?,?,?,?) order by id", (org, item, *(kind for kind, _, _ in parts))).fetchall()
    authority = int(credit["recovery"]["authority_id"][len("hub-recovery-"):])
    expect(len(rows) == 4 and grant[0] < rows[0][0] < authority < rows[1][0] < rows[2][0] < rows[3][0] and
           all((kind, result, actor) == (name, status, "service:offline-rehearsal") and
               isinstance(detail, str) and exact(report(detail), expected)
               for (_, kind, result, actor, detail, _), (name, status, expected) in zip(rows, parts)),
           "retained Hub learning records differ")
    return {"id": rows[-1][0], "recorded_at": rows[-1][-1]}


def learning_proof(link, outcome, check, learning, worker):
    credit = outcome["learning_credit"]
    expect(exact(credit,check["learning_credit"]) and credit["schema"] == "loki.linked-learning/1" and
           learning["schema"] == "loki.enterprise-learning/1" and learning["scope"] == credit["scope"] == "offline_simulation" and
           credit["evidence_sha256"] == check["evidence_sha256"] == learning["evidence_sha256"] and
           learning["credit_sha256"] == sha(encoded(credit)) and exact(learning, leg_marker("learning", "ENTERPRISE_LEARNING")),
           "Hub did not return this credit")
    expect(all(credit[k] == link[k] == learning[k] for k in ("host","org","repo","actor","invocation_id","trace_id","request_sha256","expectation_sha256")) and
           learning["item_id"] == credit["item_id"] == link["queue_item_id"] and
           all(credit[k] == link[k] for k in ("repository_id","installation_id")) and
           credit["measurement_sha256"] == check["measurement"]["sha256"] and
           credit["retained_failure_sha256"] == check["retained_failure"]["sha256"] and credit["broker_sha256"] == sha(encoded(check["broker"])) and
           exact([credit[k] for k in ("metric","before_errors","after_errors","window_seconds")], ["order_errors",1,0,1]),
           "credit scope or timing changed")
    terminal = worker["completion_proof"]
    expect(exact(learning.get("consent_evidence"), dict(program_sha256=terminal["program_sha256"],
           consent_sha256=terminal["consent_sha256"],missing_plan_held=True,changed_drive_held=True,restored=True)),
           "learning did not recheck the original plan and worker authorization")
    status_code = learning["checks"]["owner_write_refused"]
    expect(learning["attachment_before"] in ("pending","observed_exact") and
           type(status_code) is int and 400 <= status_code < 500 and
           exact(learning["checks"], dict(pending=200, authorized=200, wrong_tenant=404, revoked=401,
           owner_write_refused=status_code, edited_credit_refused=True)), "missing scoped Hub controls")
    expect(exact(learning["recovery"], credit["recovery"]) and exact(credit["recovery"], outcome["recovery"]) and
           exact(learning["recovery_evidence"], dict(authority_rechecked=True, absent_authority_held=True)),
           "Hub did not recheck retained recovery authority")
    body = {k: v for k, v in credit.items() if k not in ("signature", "evidence_sha256")}
    details = {k: check[k] for k in ("change", "order_ref", "boundary_sha256", "retained_failure", "measurement", "broker", "credit")}
    expect(credit["evidence_sha256"] == sha(encoded(dict(body=body, details=details))),
           "learning digest differs from reviewed evidence")
    with retained_hub() as db:
        return retained_learning_proof(db, link, credit, worker)



def serving_proof(link, merge, worker, serving):
    expect(serving["schema"] == "loki.enterprise-serving/1" and serving["scope"] == "offline_simulation" and
           exact(serving, leg_marker("cancellation", "ENTERPRISE_SERVING")), "no staged serving readback")
    expect(all(exact(serving[k], link[k]) for k in ("host","org","repo","change","installation_id","repository_id",
           "invocation_id","trace_id","request_sha256","expectation_sha256")) and
           serving["item_id"] == worker["item_id"] and serving["worker_sha256"] == sha(artifact("worker.json")) and
           serving["merge_sha256"] == worker["merge_sha256"], "serving path is not the leased worker result")
    origin = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", serving["origin"])
    expect(origin and int(origin[1]) <= 65535, "expected isolated loopback serving")
    for slot, k in (("active","artifact"), ("baseline","baseline_artifact")):
        expected = {field:merge[k][field] for field in ("commit","tree","archive_sha256","policy_entry","policy_sha256")}
        expect(exact(serving[slot], expected) and sha(artifact("serving/" + slot + ".mjs")) == expected["policy_sha256"],
               "service differs from approved release")
    expect(exact(serving["receiver"], merge["receiver"]) and exact(serving["ordered_heads"], merge["ordered_heads"]) and
           serving["paired_sha256"] == merge["paired_sha256"] and
           serving["receiver"]["receiver_sha256"] == worker["receiver_sha256"] == link["receiver_sha256"] and
           sha(artifact("serving/receiver-contract.json")) == merge["receiver"]["contract_sha256"],
           "serving receiver differs from the read-only member of the approved pair")


def recovery_instant(value):
    expect(isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value),
           "invalid recovery timestamp")
    return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=datetime.timezone.utc)


def prior_charge_proof(link, merge, order, outcome, activation, finished):
    baseline = merge["baseline_artifact"]
    prior = order.get("prior_charge")
    expect(isinstance(prior, dict) and exact(prior, dict(schema="loki.offline-prior-charge/1",
           order_ref=order["order_ref"], request_sha256=link["request_sha256"], head=merge["base"],
           policy_sha256=baseline["policy_sha256"], release_sha256=baseline["archive_sha256"],
           committed_at=prior.get("committed_at"), expected=302, paid=604, commits=1)) and
           sha(encoded(prior)) == activation["data"]["prior_charge_sha256"] == outcome["installation"]["prior_charge_sha256"],
           "prior charge does not belong to the approved baseline")
    expect(recovery_instant(finished) <= recovery_instant(prior["committed_at"]) <= recovery_instant(activation["at"]),
           "prior charge outside pre-activation interval")
    return sha(encoded(prior))


def payment_store_proof(order, outcome):
    """Corroborate one corrected order in the store seen by the independent observer."""
    path = root / "linked-order.json.payment.sqlite"
    def snapshot():
        expect(path.resolve() == path and path.is_file() and not path.is_symlink() and
               path.stat().st_nlink == 1 and path.stat().st_mode & 0o777 == 0o600 and
               path.stat().st_uid == os.getuid() and 0 < path.stat().st_size <= 1048576 and
               all(not os.path.lexists(str(path) + suffix) for suffix in ("-shm", "-wal", "-journal")),
               "missing or ambiguous retained payment store")
        raw = artifact(path.name)
        expect(raw.startswith(b"SQLite format 3\0") and len(raw) <= 1048576, "invalid retained payment store")
        return sha(raw)
    retained = snapshot()
    first, restored = (r["observation"] for r in outcome["service_windows"])
    expect("payment_store_sha256" not in first and
           restored.get("payment_store_sha256") == order.get("payment_store_sha256") == retained,
           "payment store differs from the observed recovery")
    install, action = outcome["installation"], outcome["recovery"]["action_sha256"]
    prior = encoded(order["prior_charge"])
    expect(sha(prior) == install["prior_charge_sha256"] and digest(action), "missing payment authority")
    db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=2)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        objects = db.execute("select type,name from sqlite_master where name not like 'sqlite_%' order by name").fetchall()
        expect(objects == [("table", k) for k in ("installation","ledger","prior_charge")] and
               db.execute("PRAGMA quick_check(1)").fetchall() == [("ok",)], "unexpected retained payment schema")
        expect(db.execute("select order_ref,deployed_at,activation,release_sha256,serving_sha256 from installation").fetchmany(2) ==
               [(order["order_ref"],install["installed_at"],install["authorization"],install["release_sha256"],install["serving_sha256"])]
               and db.execute("select body from prior_charge").fetchmany(2) == [(prior.decode(),)],
               "payment store belongs to another installation or charge")
        expect(exact(db.execute("select id,expected,paid,commits,repairs,recovery_action from ledger").fetchmany(2),
                     [["A",302,302,1,1,action]]), "missing, duplicated or unauthorized payment correction")
    finally:
        db.close()
    expect(snapshot() == retained, "payment store changed during readback")
    return retained


def receiver_observation_proof(link, merge, serving, outcome, activation):
    """Require the admitted dependency at activation and during both observed windows."""
    receiver = merge.get("receiver") or {}
    pins = dict(receiver_sha256=link.get("receiver_sha256"), receiver_contract_sha256=receiver.get("contract_sha256"),
                paired_sha256=merge.get("paired_sha256"))
    windows = outcome["service_windows"]
    expect(all(digest(pin) and pin != "0"*64 for pin in pins.values()) and
           receiver.get("receiver_sha256") == pins["receiver_sha256"] and
           serving.get("paired_sha256") == pins["paired_sha256"] and exact(serving.get("receiver"), receiver) and
           len(windows) == 2 and all(all(row.get(k) == pin for k,pin in pins.items()) for row in
               (outcome["installation"], activation["data"], windows[0]["observation"], windows[1]["observation"])),
           "receiver differs between approval, activation and observed recovery")
    return pins


def observer_proof(order, outcome):
    install = outcome["installation"]
    expect(install["serving_sha256"] == sha(artifact("serving/ready.json")), "observer saw a different service")
    observed, windows = order["observed"], outcome["service_windows"]
    paid = observed["settlement"]
    journal = [report(raw) for raw in artifact("outcome.json.journal/ship.jsonl").splitlines()]
    expect(len(windows) == 2 and len(journal) == 6, "incomplete or ambiguous recovery")
    activation, miss, hold, repair, effect, corrected = journal
    expect([r["data"]["act"] for r in journal] == ["offline_order_activation", "outcome_window", "outcome_promotion",
           "outcome_repair", "outcome_repair_effect", "outcome_window"] and
           len({r["id"] for r in journal}) == 6 and all(re.fullmatch(r"ship-\d{8}T\d{6}Z-[a-f0-9]{6}", r["id"]) for r in journal),
           "unexpected recovery sequence")
    boundary = outcome["boundary"]
    scope, move, release, installation, boundary_hash = (boundary[k] for k in
        ("scope", "move", "release_sha256", "installation_sha256", "boundary_sha256"))
    order_ref, failed = order["order_ref"], paid["failed"]
    adjustment = sha(encoded(["loki.amount-correction/1", order_ref, *[failed[k] for k in ("paid", "expected", "commits", "repairs")]]))
    service_evidence = sha(encoded(windows[0]))
    subject = dict(activation=activation["id"], request_sha256=install["request_sha256"], commit=activation["commit"],
                   subject_sha256=order_ref, serving_sha256=install["serving_sha256"],
                   service_evidence_sha256=service_evidence, adjustment_sha256=adjustment)
    miss_digest = miss["data"]["sha256"]
    action = sha(encoded(["loki.outcome-action/1", boundary_hash, move, release, installation, hold["id"], miss["id"], miss_digest,
                         *[subject[k] for k in ("activation", "request_sha256", "commit", "subject_sha256", "serving_sha256",
                                                "service_evidence_sha256", "adjustment_sha256")]]))
    expect(scope == "offline_simulation" and activation["id"] == install["authorization"] and
           all(activation["data"][k] == v for k, v in dict(scope=scope, subject_sha256=order_ref, release_sha256=release,
               request_sha256=install["request_sha256"], serving_sha256=install["serving_sha256"]).items()) and
           activation["kind"] == "yes" and activation["by"] and activation["commit"] == hold["commit"] == effect["commit"] and
           all(row["target"] == boundary["target"] and row["environment"] == boundary["environment"] for row in journal) and
           hold["kind"] == "deliver" and hold["by"] is None and
           exact(hold["data"], dict(act="outcome_promotion", status="held", reason="missed", scope=scope, move=move,
                 boundary_sha256=boundary_hash, release_sha256=release, installation_sha256=installation,
                 miss_record=miss["id"], miss_sha256=miss_digest, subject=subject, action_sha256=action)) and
           exact(outcome["promotion"], dict(record=hold["id"],status="held",miss_record=miss["id"])) and
           repair["id"] == paid["recovery_authorization"] == outcome["recovery_authorization"],
           "repair was not fenced by the missed customer result")
    authority_time, authority = (repair["data"][k] for k in ("authority_at", "authority_id"))
    expect(repair["kind"] == "journey" and repair["commit"] is None and repair["by"] and repair["by"] != activation["by"] and
           re.fullmatch(r"hub-recovery-[1-9]\d*", authority) and
           exact(repair["data"], dict(act="outcome_repair", boundary_sha256=boundary_hash, scope=scope,
                 expectation_sha256=boundary["expectation_sha256"], move=move, installation_sha256=installation,
                 owner=boundary["expectation"]["owner"], reference=authority, miss=miss["id"], miss_sha256=miss_digest,
                 site={k:v for k,v in boundary.items() if k not in ("expectation","boundary_sha256")},
                 promotion=hold["id"], authority_id=authority, authority_at=authority_time, action_sha256=action)) and
           effect["kind"] == "journey" and effect["by"] == repair["by"] and
           exact(effect["data"], dict(act="outcome_repair_effect", status="observed", scope=scope, move=move,
                 boundary_sha256=boundary_hash, action_sha256=action, repair_record=repair["id"])) and
           paid["recovery_effect"] == effect["id"] and paid["recovery_action_sha256"] == action and
           exact({k:v for k,v in outcome["recovery"].items() if k != "project"}, dict(
                 hold=hold["id"], miss=miss["id"], repair=repair["id"], effect=effect["id"], authority_id=authority,
                 authority_at=authority_time, actor=repair["by"], move=move, release_sha256=release, order_ref=order_ref,
                 boundary_sha256=boundary_hash, installation_sha256=installation, evidence_sha256=service_evidence, action_sha256=action)),
           "repair or retained effect differs from authenticated action")
    times = [activation["at"], install["installed_at"], miss["at"], hold["at"], authority_time, repair["at"], effect["at"], paid["repaired_at"],
             outcome["records"][1]["signed"]["started_at"], corrected["at"]]
    expect(list(map(recovery_instant, times)) == sorted(map(recovery_instant, times)) and
           recovery_instant(times[-1]) <= datetime.datetime.now(datetime.timezone.utc), "recovery authorized out of order")
    for index, row in enumerate((miss, corrected)):
        evidence, active = windows[index], outcome["records"][index]
        sample, signed, details = evidence["observation"], active["signed"], row["data"]
        end, observed_at, admitted_at = map(recovery_instant, (signed["ended_at"], signed["observed_at"], row["at"]))
        expect(end <= observed_at <= admitted_at and (admitted_at - end).total_seconds() < boundary["max_age_s"] and
               (index != 0 or (recovery_instant(hold["at"]) - end).total_seconds() < boundary["max_age_s"]),
               "observation unavailable or stale at the decision")
        expect(digest(evidence["signature"], 128) and active["admitted"]["record"] == row["id"] and
               active["admitted"]["admitted_at"] == row["at"] and exact(details["report"], signed) and
               row["kind"] == "journey" and row["commit"] is None and row["by"] is None and
               details["scope"] == scope and details["move"] == move and
               details["boundary_sha256"] == boundary_hash and details["expectation_sha256"] == boundary["expectation_sha256"] and
               details.get("effect_record") == (None if index == 0 else effect["id"]) and
               details.get("repair_record") == (None if index == 0 else repair["id"]) and
               details["previous"] == (None if index == 0 else miss["id"]) and details["state"] == ("missed","met")[index] and
               details["sha256"] == sample["window_sha256"] == active["admitted"]["sha256"] and
               sample["boundary_sha256"] == signed["boundary_sha256"] and sample["order_ref"] == order["order_ref"] and
               sample["schema"] == "loki.offline-order-window/1" and exact(sample["generation"], index + 1),
               "signed observation does not describe this recovery")
        expect(type(signed["samples"]) is int and signed["samples"] >= 2 and exact(sample["samples"], signed["samples"]) and
               exact(sample["healthy_reads"], {k:signed["samples"] for k in ("payment","orders","billing","broker","serving")}),
               "service health unavailable during observation")
        # A successful read that finishes at the end boundary cannot count
        # toward the sample minimum. A separate confirming read closes it.
        marks = sample.get("sampled_at")
        reason = "service readings must complete inside the signed window"
        expect(type(marks) is list and len(marks) == signed["samples"], reason)
        observed_reads = list(map(recovery_instant, marks))
        expect(recovery_instant(signed["started_at"]) <= observed_reads[0] and observed_reads[-1] < end and
               all(t1 < t2 for t1,t2 in zip(observed_reads, observed_reads[1:])), reason)
        expect("closing_sample_at" in sample and end <= recovery_instant(sample["closing_sample_at"]) <= observed_at,
               "closing read must follow the window before attestation")
        accounts = sample["counts"]
        expected = paid["repaired" if index else "failed"]
        expect(exact(accounts["payment"],{k:expected[k] for k in ("expected","paid","commits","repairs")}) and
               exact(accounts["orders"], [observed["orders"][0], observed["orders"][1] if index else
               dict(id="B", status="ready", actor=None, shipments=0, refunds=0)]), "independent order effects disagree")
        expect(exact(sample.get("closing_counts"), accounts), "closing service state differs from signed readings")
    return journal


def signature_proof(worker, outcome, journal):
    # The launcher keeps separate public pins before any of the four actors
    # run. The assessment never accepts trust roots chosen by the reports.
    names = ("worker","journal","observer","program")
    pins = [artifact("keys/" + key + ".pin").decode() for key in names]
    expect(len(set(pins)) == 4 and all(digest(k) for k in pins) and
           os.environ.get("LOKI_EXERCISE_PINS") == ":".join(pins), "missing launcher trust anchors")
    def signed(key, row):
        signature = row["signature"]
        expect(signature["alg"] == "EdDSA" and re.fullmatch("[A-Za-z0-9_-]{86}", signature["sig"]), "invalid journal signature")
        body = {k:v for k,v in row.items() if k!="signature"}
        return [key, json.dumps(body,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False), signature["sig"], signature["kid"]]
    claims = [signed(0, row) for row in (capture("worker.json.claim.json"), capture("worker.json.intent.json"),
                                         capture("worker.json.controls.json"), worker, worker["completion_proof"])]
    claims.extend(signed(1, row) for row in [*journal, outcome["learning_credit"]])
    for record, services in zip(outcome["records"], outcome["service_windows"]):
        row = record["signed"]
        message = [row[k] for k in ("schema","boundary_sha256","generation","started_at","ended_at","observed_at","samples","value","complete")]
        claims.extend([[2, encoded(message).decode(), row["signature"], None],
                       [2, encoded(services["observation"]).decode(), services["signature"], None]])
    request = dict(observer=pins[2], public=[artifact("keys/"+key+".pub").decode() for key in names], claims=claims)
    checked = subprocess.run(["node","-e", """
const {createPublicKey,createHash,verify}=require("node:crypto");
const {observer,public:keys,claims}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const pub=keys.map(p=>createPublicKey(p));
const xs=pub.map(p=>p.export({format:"jwk"}).x);
if(!pub.every(p=>p.asymmetricKeyType==="ed25519")||new Set(xs).size!==4||
   Buffer.from(xs[2],"base64url").toString("hex")!==observer)process.exit(1);
for(const [i,text,sig,kid] of claims) {
  const id=createHash("sha256").update(JSON.stringify({crv:"Ed25519",kty:"OKP",x:xs[i]})).digest("base64url");
  if((i!==2&&kid!==id)||!verify(null,Buffer.from(text),pub[i],Buffer.from(sig,i===2?"hex":"base64url")))process.exit(1);
}
"""], input=encoded(request), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    expect(checked.returncode == 0, "signature readback did not establish separate worker, machine and observer identities")


@contextmanager
def retained_hub():
    store = root / "tenancy-install/linked-installation/control.db"
    expect(store.resolve() == store and store.is_file() and not store.is_symlink(), "missing retained Hub audit store")
    for suffix in ("-wal", "-shm"):
        path = store.with_name(store.name + suffix)
        expect(not path.is_symlink() and (not path.exists() or path.is_file()), "unsafe Hub audit sidecar")
    db = sqlite3.connect(store.as_uri() + "?mode=ro", uri=True, timeout=3)
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        yield db
    finally:
        db.close()


def intake_git_file(folder, host, repo, revision, entry, *, tree=None):
    path = root / "tenancy-install/linked-installation" / folder
    expect(path.resolve() == path and (path / ".git").is_dir() and not (path / ".git").is_symlink(),
           "missing retained intake checkout")
    env = dict(PATH=os.environ.get("PATH", ""), GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
               GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0")
    def git(*args):
        return subprocess.check_output(["git", "-C", str(path), "--no-optional-locks", "-c", "core.fsmonitor=false", *args],
                                       env=env, stderr=subprocess.DEVNULL, timeout=5)
    try:
        expect(git("symbolic-ref", "HEAD").strip() == b"refs/heads/main" and
               git("rev-parse", "--verify", "HEAD").strip() == revision.encode("ascii") and
               git("remote", "get-url", "origin").strip() == f"https://{host}/{repo}.git".encode(),
               "retained intake checkout changed")
        if tree is not None:
            expect(git("rev-parse", "HEAD^{tree}").strip() == tree.encode("ascii") and
                   not git("status", "--porcelain", "--untracked-files=all"), "retained receiver changed")
        return git("show", f"{revision}:{entry}")
    except (OSError, subprocess.SubprocessError) as err:
        raise LinkError("cannot reopen the retained intake checkout") from err


def readiness_intake_proof(db, link, tenant, count, admission_id):
    check = link["readiness_inspection"]
    scope = {k: link[k] for k in ("repo", "org", "project", "host")}
    revision, generation = check["revision"], check["generation"]
    grant, scope_id, result_id = (check[k] for k in ("grant_revision", "scope_audit_id", "result_audit_id"))
    command = "npm test"
    expect(digest(revision, 40) and isinstance(generation, str) and re.fullmatch(r"ready_[a-f0-9]{24}", generation) and
           all(type(x) is int for x in (grant, scope_id, result_id)) and 0 < grant < scope_id < result_id and
           link["receiver_scope_id"] < result_id < admission_id and digest(check["probe_sha256"]) and
           exact(check, dict(schema="loki.enterprise-readiness-inspection/1", scope="offline_simulation", **scope,
             change=link["change"], revision=revision, repository_id=link["repository_id"], installation_id=link["installation_id"],
             generation=generation, scope_audit_id=scope_id, result_audit_id=result_id, grant_revision=grant,
             probe_sha256=check["probe_sha256"], command_hint=command, static_manifest_observed=1, static_manifest_unread=count-1,
             runnable_ready=0, runnable_unread=count, native_checks_executed=False, readback_state="not_read",
             foreign_read=404, foreign_start=403, revoked_read=401, revoked_start=401)),
           "scope, revision or projected readiness differs from the static inspection")
    baseline = tenant["portfolio"]["readiness"]
    expect(exact({k: baseline.get(k) for k in ("repos", "ready", "not_yet", "not_read")},
                 dict(repos=count, ready=0, not_yet=0, not_read=count)) and
           exact(tenant["readiness_scope"].get("observed_rows"), 0), "initial readiness was not all unread")
    rows = db.execute("select org_id,repo,state,commit_sha,scan_id,test_cmd,first_error from org_ready").fetchall()
    expect(rows == [(link["org"], link["repo"], "not_read", revision, "repo:" + generation, command,
                     "Static inspection only. The build and tests were not run.")], "retained readiness row differs")
    current_grant = db.execute("select id,org_id from actions where kind='repo.scope_changed' and result='recorded' and target=? "
                               "order by id desc limit 1", (link["repo"],)).fetchone()
    expect(current_grant == (grant, link["org"]), "retained readiness scope was superseded")
    historical = db.execute("select id,actor,org_id,kind,result,detail from actions where target=? and "
                            "kind in ('org.scan_scope','org.scan_result') order by id", (generation,)).fetchall()
    scoped = dict(scope, grant_revision=grant)
    expect([(id_, actor, org, kind, result) for id_, actor, org, kind, result, _ in historical] ==
           [(scope_id, "owner", link["org"], "org.scan_scope", "bound"),
            (result_id, "owner", link["org"], "org.scan_result", "recorded")] and
           exact(report(historical[0][5]), scoped) and
           exact(report(historical[1][5]), dict(scoped, commit=revision, state="not_read",
               inspection="static_manifest", inspection_sha256=check["probe_sha256"])),
           "retained readiness scope or result audit differs")
    manifest = intake_git_file("readiness-checkout", link["host"], link["repo"], revision, "package.json")
    expect(exact(report(manifest), dict(private=True, scripts=dict(test="node --test"))), "retained readiness manifest differs")
    probe = artifact("tenancy-install/linked-installation/readiness-probe.json")
    expect(sha(probe) == check["probe_sha256"] and
           exact(report(probe), dict(schema="loki.enterprise-readiness-probe/1", scope="offline_static_manifest", **scope,
             change=link["change"], revision=revision, source="package.json", manifest_sha256=sha(manifest),
             checks=[dict(kind="test", command=command, source="package.json")], executed=False)),
           "retained static probe does not match the committed manifest and command hint")
    return sha(probe)


def paired_intake_proof(db, link):
    """Reopen the reservation before trusting the later receiver and worker records."""
    reason = "paired request lacks an original queue reservation"
    pair = link.get("paired_intake")
    expect(isinstance(pair,dict) and type(pair.get("reservation_id")) is int and
           exact(pair,dict(reservation_id=pair["reservation_id"],unbound_poll_refused=True,ordinary_single_repo_leased=True)), reason)
    approved, item, org = link["approval"], link["queue_item_id"], link["org"]
    events = db.execute("select id,ts,kind,actor,result,detail from actions where org_id=? and target=? and "
                        "kind in ('queue.enqueue','goal.paired_reserved','goal.receiver_scope') order by id", (org,item)).fetchall()
    expect(len(events)==3, reason)
    queued, reserved, bound = events
    who = "user:" + link["actor"] + "@" + org
    scope = dict(scope="offline_local_worker",host=link["host"],org=org,repo=link["repo"],project=link["project"],
                 requester=link["actor"],invocation=link["invocation_id"],change=link["change"],
                 receiver_sha256=link["receiver_sha256"],approval_id=approved["id"])
    expect(int(approved["id"]) < queued[0] < reserved[0] < bound[0] and reserved[0] == pair["reservation_id"] and
           bound[0] == link["receiver_scope_id"] and queued[2:5] == ("queue.enqueue",who,"ok") and
           reserved[2:5] == ("goal.paired_reserved",who,"reserved") and bound[2:5] == ("goal.receiver_scope","owner","bound") and
           exact(report(reserved[5]),scope) and exact(report(bound[5]),link["receiver"]), reason)
    times = [recovery_instant(t) for t in [approved["approved_at"],queued[1],reserved[1],bound[1]]]
    expect(times == sorted(times), reason)
    return sha(encoded([item,queued[0],reserved[0],bound[0],scope,pair]))


def role_request_proof(db, transitions, audit_id, org, peer):
    """Reopen one local role change exercise. Only the two allowed requests may have effects."""
    reason = "retained role requests or authorized writes differ"
    owners = db.execute("select id from orgs where owner=1").fetchmany(2)
    rows = db.execute("select id,ts,actor,kind,org_id,target,result,detail from actions "
                      "where kind in ('enterprise.role_request','run.distrust') order by id").fetchmany(8)
    trust = db.execute("select source_id,run_id,org_id,state,why,marked_by,marked_at from run_trust").fetchmany(2)
    expect(len(owners) == 1 and owners[0][0] not in (org, peer) and len(rows) == 7 and len(trust) == 1, reason)
    sequence = rows[:2] + [transitions[0], rows[2], transitions[1]] + rows[3:]
    ids = [r[0] for r in sequence]
    times = [recovery_instant(r[1]) for r in sequence]
    expect(all(type(i) is int and 0 < i < audit_id for i in ids) and ids == sorted(set(ids)) and times == sorted(times), reason)
    caller, neighbour = f"user:{matrix_user(26)}@{org}", f"user:{matrix_user(27)}@{peer}"
    target, other = org + "-src/run-1", peer + "-src/run-1"
    for i, tenant, first in ((26, org, rows[0]), (27, peer, rows[-1])):
        credentials = db.execute("select name,created_at,revoked_at from api_tokens where org_id=? and user_id=?",
                                 (tenant, matrix_user(i))).fetchmany(2)
        expect(len(credentials) == 1 and credentials[0][0] == matrix_user(i) and credentials[0][2] is None and
               recovery_instant(credentials[0][1]) <= recovery_instant(first[1]), reason)
    requests = set()
    for index, actor, tenant, run, role, status, code in (
            (1, caller, org, target, "operator", 200, None),
            (2, caller, org, target, "viewer", 403, "scope_missing"),
            (4, caller, org, target, "operator", 200, None),
            (5, caller, org, other, "operator", 404, "run_not_found"),
            (6, neighbour, peer, target, "operator", 404, "run_not_found")):
        row = rows[index]
        expect(row[2:7] == (actor, "enterprise.role_request", owners[0][0], run, "allowed" if status == 200 else "denied")
               and isinstance(row[7], str) and len(row[7]) <= 2000, reason)
        detail = report(row[7])
        request = detail.get("request")
        expect(isinstance(request, str) and re.fullmatch(r"role-review-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", request)
               and request not in requests and exact(detail, dict(request=request, method="POST", action="run.distrust",
                   scope="runs:write", org=tenant, role=role, status=status, code=code)), reason)
        requests.add(request)
        if status == 200:
            expect(rows[index-1][2:] == (caller, "run.distrust", org, target, "ok", request), reason)
    expect(trust[0][:6] == (org + "-src", "run-1", org, "not_trusted", rows[3][7], caller) and
           recovery_instant(transitions[1][1]) <= recovery_instant(trust[0][6]) <= recovery_instant(rows[3][1]), reason)
    return sha(encoded([transitions, rows, trust]))


def portfolio_proof(db, link, tenant, inventory):
    """Reconstruct the role matrix independently and distinguish initial
    membership from the one operator removed between intake and recovery."""
    matrix = link.get("matrix")
    expect(isinstance(matrix, dict) and exact(matrix, tenant.get("matrix")) and
           isinstance(matrix.get("marker"), str) and
           re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", matrix["marker"]) and
           type(matrix.get("audit_id")) is int and 0 < matrix["audit_id"] < int(link["approval"]["id"]),
           "permission matrix not retained through intake")
    company = "enterprise-portfolio"
    orgs = [f"enterprise-{n:02}" for n in range(1, 25)]
    mapping = [(org, [repo for repo in inventory if repo.startswith(org + "/")]) for org in orgs]
    projects = [(org, "checkout", repo) for org, repos in mapping for repo in repos]
    teams = [(org, "core" if i < 6 else "operations", repo) for org, repos in mapping for i, repo in enumerate(repos)]
    expect(mapping == enterprise_mapping(), "unexpected repository membership")
    person = matrix_user
    initial = sorted((orgs[i % 24], person(i), matrix_role(i)) for i in range(100))
    def token(org, user, name):
        rows = db.execute("select created_at, revoked_at from api_tokens where org_id=? and user_id=? and name=?",
                          (org, user, name)).fetchall()
        expect(len(rows) == 1, "missing or ambiguous matrix credential history")
        return rows[0]

    history = []
    for i, secondary in enumerate(orgs[12:]):
        primary, user = orgs[i], person(i)
        created, revoked = token(secondary, user, user + "-secondary")
        _, primary_revoked = token(primary, user, user)
        removals = db.execute("select id, ts, actor from actions where org_id=? and target=? and kind='member.remove' and result='ok'",
                              (secondary, user)).fetchall()
        expect(len(removals) == 1 and primary_revoked is None and revoked is not None and
               db.execute("select active from identities where org_id=? and user_id=?", (secondary, user)).fetchall() == [(0,)],
               "retained secondary revocation or live primary token changed")
        action, at, actor = removals[0]
        expect(type(action) is int and 0 < action < matrix["audit_id"] and actor == f"user:{person(i+12)}@{secondary}" and
               recovery_instant(created) <= recovery_instant(revoked) <= recovery_instant(at),
               "missing ordered secondary removal audit")
        history.append((primary, secondary, user, action, at, revoked))
    individual, individual_org = person(99), orgs[99 % 24]
    created, revoked = token(individual_org, individual, individual)
    transition_org, transition_user = orgs[2], person(26)
    transitions = db.execute("select id, ts, actor, detail from actions where org_id=? and target=? and kind='member.set' and result='ok' order by id",
                             (transition_org, transition_user)).fetchall()
    expect(revoked is not None and recovery_instant(created) <= recovery_instant(revoked) and len(transitions) == 2 and
           all(type(x[0]) is int and 0 < x[0] < matrix["audit_id"] and x[2] == f"user:{person(2)}@{transition_org}" for x in transitions) and
           transitions[0][0] < transitions[1][0] and recovery_instant(transitions[0][1]) <= recovery_instant(transitions[1][1]) and
           token(transition_org, transition_user, transition_user)[1] is None,
           "retained direct revocation or role transition changed")
    expect(all(isinstance(row[3], str) and len(row[3]) <= 2000 for row in transitions) and
           exact([report(row[3]) for row in transitions],
                 [dict(previous_role="operator", current_role="viewer"), dict(previous_role="viewer", current_role="operator")]),
           "retained membership transitions do not prove downgrade and restoration")
    role_requests = role_request_proof(db, transitions, matrix["audit_id"], transition_org, orgs[3])
    initial_scopes, retained_scopes = matrix_restrictions()
    expected = dict(marker=matrix["marker"], company=company, org=orgs[0], project="checkout", repo=inventory[0],
                    access_matrix_sha256=access_matrix_digest(), inventory_sha256=sha("\n".join(inventory).encode()), organisation_mapping_sha256=sha(encoded(mapping)),
                    project_mapping_sha256=sha(encoded(projects)), roles_sha256=sha(encoded(initial)),
                    access_history_sha256=sha(encoded([history, (individual_org, individual, revoked), transitions])),
                    role_requests_sha256=role_requests, initial_scopes=scope_evidence(initial_scopes))
    expect(exact(matrix, dict(expected, audit_id=matrix["audit_id"])) and
           exact(tenant.get("access_controls"), dict(same_person_foreign_refused=12, role_review=[400,200,403,200,200,400])) and
           matrix["inventory_sha256"] == tenant["inventory_sha256"] == link["repository_names_sha256"] and
           matrix["organisation_mapping_sha256"] == tenant["portfolio"]["organisation_mapping_sha256"],
           "matrix disagrees with the installed inventory")
    markers = db.execute("select id, actor, org_id, target, result, detail from actions where kind='enterprise.matrix'").fetchall()
    expect(markers == [(matrix["audit_id"], "fixture:enterprise-matrix", orgs[0], inventory[0], "ok", encoded(expected).decode())],
           "missing or conflicting original permission audit")
    expect(db.execute("select id, company_id from orgs where owner=0 order by id").fetchall() ==
           [(org, company) for org in orgs] and
           db.execute("select org_id, project_id, repo from project_repos order by org_id, project_id, repo").fetchall() == projects and
           db.execute("select org_id,id,provisioned from teams order by org_id,id").fetchall() ==
           [(org, team, 0) for org in orgs for team in ("core","operations")] and
           db.execute("select org_id,team_id,repo from team_repos order by org_id,repo").fetchall() == teams,
           "linked installation lost a team or repository")
    sources = [org + "-src" for org in orgs]
    admitted_runs = [(org, org + "-src", f"run-{i+1}", repo)
                     for org, repos in mapping for i, repo in enumerate(repos)]
    run_params = ",".join("?" for _ in sources)
    expect(db.execute(f"select org_id,source_id,run_id,origin_repo from runs where source_id in ({run_params}) order by origin_repo",
                      sources).fetchall() == admitted_runs, "linked installation lost an original repository run")
    active = db.execute("select org_id, user_id, role from memberships join orgs on orgs.id=org_id where owner=0 order by org_id,user_id").fetchall()
    # Offboarded seats retain historical rows. Their user IDs alone must never
    # attach those rows to a surviving membership in a different tenant.
    restrictions = db.execute("select s.org_id,s.user_id,s.scope,s.subject,s.set_by from member_scopes s "
                              "join memberships m on m.org_id=s.org_id and m.user_id=s.user_id "
                              "join orgs o on o.id=s.org_id where o.owner=0 "
                              "order by s.org_id,s.user_id,s.scope,s.subject,s.set_by").fetchall()
    expect(active == [r for r in initial if r[1] != person(96)] and
           db.execute("select user_id, role from company_members where company_id=?", (company,)).fetchall() ==
           [("enterprise-user-026", "viewer")] and
           restrictions == retained_scopes and exact(link.get("active_scopes"), scope_evidence(restrictions)),
           "retained role, revocation or project scope differs")
    peer = link["receiver"]
    receiver_hash = sha(encoded(["loki.goal.receiver/1", link["host"], inventory[1], "refs/heads/main", peer["head"]]))
    expect((link["org"], link["project"], link["repo"], peer["host"], peer["org"], peer["project"], peer["repo"],
            peer["installation_id"], peer["base_ref"], peer["receiver_sha256"], link["receiver_sha256"]) ==
           (orgs[0], "checkout", inventory[0], link["host"], orgs[0], "checkout", inventory[1], link["installation_id"],
            "refs/heads/main", receiver_hash, receiver_hash) and peer["repository_id"] != link["repository_id"] and
           digest(peer["head"], 40) and digest(peer["tree"], 40), "retained receiver scope differs from the portfolio")
    viewer = "enterprise-user-073"
    authorization = link["receiver_authorization"]
    expect(type(authorization["grant_id"]) is int and authorization["grant_id"] > int(link["approval"]["id"]) and
           exact(authorization, dict(actor=viewer, role="viewer", grant_id=authorization["grant_id"], granted_by=person(0),
             scope="repository_read_only", read_status=200, start_status=403)) and
           db.execute("select id,actor from actions where org_id=? and kind='member.scope' and target=? and result='ok' order by id desc limit 1",
                      (link["org"], viewer)).fetchone() == (authorization["grant_id"], f"user:{person(0)}@{link['org']}"),
           "missing separate read-only receiver grant")
    action = db.execute("select id,actor,org_id,result,detail from actions where kind='goal.receiver_scope' and target=?",
                        (link["queue_item_id"],)).fetchall()
    admission = db.execute("select id,actor,org_id,result,detail from actions where kind='learning.offline_admission' and target=?",
                           (link["queue_item_id"],)).fetchall()
    expect(len(action) == len(admission) == 1 and
           action[0][:4] == (link["receiver_scope_id"], "owner", link["org"], "bound") and
           authorization["grant_id"] < action[0][0] < admission[0][0] and exact(report(action[0][4]), peer) and
           admission[0][1:4] == ("service:offline-rehearsal", link["org"], "bound") and
           exact([report(admission[0][4]).get(k) for k in ("receiver_scope_id","receiver_sha256","receiver_actor","receiver_grant_id")],
                 [link["receiver_scope_id"],link["receiver_sha256"],viewer,authorization["grant_id"]]),
           "missing exact owner receiver scope bound to intake")
    contract = intake_git_file("receiver-checkout", link["host"], peer["repo"], peer["head"], "receiver-contract.json", tree=peer["tree"])
    expect(exact(report(contract), dict(schema="loki.enterprise-receiver-contract/1", repository=peer["repo"],
           expected_amount=100, quoted_amount=97, cancelled_may_ship=False, ready_may_ship=True)), "retained receiver contract differs")
    probe_sha256 = readiness_intake_proof(db, link, tenant, len(projects), admission[0][0])
    return dict(matrix_sha256=sha(encoded(matrix)), access_matrix_sha256=matrix["access_matrix_sha256"],
                member_scopes=dict(initial=matrix["initial_scopes"], retained=scope_evidence(restrictions)),
                role_transitions_retained=2, role_http_evidence="retained_local_audit", role_requests_sha256=role_requests,
                users_at_intake=len(initial), active_memberships=len(active),
                organisations=len(orgs), repositories=len(projects), teams=len(orgs) * 2,
                **{key: link["readiness_inspection"][key] for key in
                   ("static_manifest_observed","static_manifest_unread","runnable_ready","runnable_unread")},
                receiver_sha256=receiver_hash, readiness_probe_sha256=probe_sha256,
                static_manifest_identity=dict(
                    **{k: link[k] for k in ("host", "org", "project", "repo", "repository_id", "installation_id")},
                    revision=link["readiness_inspection"]["revision"], probe_sha256=probe_sha256),
                paired_repository_identities=[
                    dict(**{k: link[k] for k in ("host", "org", "project", "repo", "repository_id", "installation_id")}, role="writer"),
                    dict(**{k: peer[k] for k in ("host", "org", "project", "repo", "repository_id", "installation_id", "head", "tree")},
                         role="read_only_receiver")])


def recovery_authority_proof(link, merge, worker, outcome, journal):
    recovery = outcome["recovery"]
    actor, authority_id = recovery["actor"], recovery["authority_id"]
    approved = recovery_instant(recovery["authority_at"])
    expect(actor == link["approval"]["actor"] and actor not in (link["actor"], merge["approval"]["actor"], journal[0]["by"]) and
           recovery["project"] == link["project"] and recovery_instant(link["approval"]["approved_at"]) <= approved <= datetime.datetime.now(datetime.timezone.utc) and
           recovery["release_sha256"] == merge["artifact"]["archive_sha256"] and journal[0]["commit"] == merge["merge_commit"],
           "repair approver or release is outside the authorized request")
    wanted = dict(org=link["org"], repo=link["repo"], project=link["project"], item=link["queue_item_id"],
                  requester=link["actor"], invocation=link["invocation_id"], change=link["change"], trace_id=link["trace_id"],
                  request_sha256=link["request_sha256"], hold=recovery["hold"], miss=recovery["miss"],
                  action_sha256=recovery["action_sha256"])
    with retained_hub() as db:
        authority_id = int(authority_id[len("hub-recovery-"):])
        rows = db.execute("select id, ts, actor, detail from actions where org_id=? and target=? and kind=? and result='ok' order by id",
                          (link["org"], link["queue_item_id"], "ship.recovery.approve")).fetchall()
        scoped = [row for row in rows if report(row[3]).get("hold") == recovery["hold"] or report(row[3]).get("miss") == recovery["miss"]]
        expect(len(scoped) == 1 and scoped[0][:3] == (authority_id, recovery["authority_at"], f"user:{actor}@{link['org']}") and
               scoped[0][3] == encoded(wanted).decode(), "retained Hub audit recovery decision differs")
        terminal = db.execute("select finished_at,result,attempts,lease_epoch from queue_items where id=? and org_id=? and repo=? and ref=? and trace_id=? and state='done' and kind='start'",
                              (link["queue_item_id"], link["org"], link["repo"], link["change"], link["trace_id"])).fetchone()
        expect(terminal and terminal[0] and
               recovery_instant(link["approval"]["approved_at"]) <= recovery_instant(merge["approval"]["approved_at"]) <=
               recovery_instant(terminal[0]) <= recovery_instant(journal[0]["at"]) <= approved and terminal[2:] == (0, 1) and
               sha(terminal[1].encode()) == worker["completion_proof"]["result_sha256"],
               "Hub recovery was not authorized after this worker completion")
        # Recompute the server's start receipt reservation for the exact
        # requesting seat instead of trusting the reports' claim of an intake.
        stored = retained_start(db,[link["org"],link["actor"]],link["invocation_id"].lower())
        receipt = report(stored[0]) if stored else {}
        expect([receipt.get(k) for k in ("state", "mode", "item_id")] == ["accepted", "queued", link["queue_item_id"]],
               "retained Hub intake did not accept this item")
        grant = db.execute("select ts, actor, target from actions where id=? and org_id=? and kind='member.scope' and result='ok'",
                           (link["approval"]["id"], link["org"])).fetchone()
        expect(grant == (link["approval"]["approved_at"], f"user:{actor}@{link['org']}", link["actor"]),
               "retained Hub intake authority differs")
        return terminal[0]



def screen_proof(link, learning, check):
    ui = capture("learning-ui.json")
    credit = check["learning_credit"]
    expect(ui["schema"] == "loki.enterprise-learning-ui/1" and ui["scope"] == "offline_simulation" and
           exact(ui, leg_marker("learning", "ENTERPRISE_LEARNING_UI")) and
           all(ui[k] == link[k] for k in ("org","repo","change","invocation_id","trace_id")) and ui["item_id"] == learning["item_id"] and
           all(exact(ui[k], credit[k]) for k in ("measurement_sha256","retained_failure_sha256","metric","before_errors","after_errors",
                                                 "window_seconds","evidence_sha256")) and
           exact(ui["recovery"], credit["recovery"]) and
           exact(ui["recovery_evidence"], dict(hold_shown=True, operator_shown=True, repair_shown=True, effect_shown=True, observer_shown=True)) and
           exact(ui["checks"], dict(authorized=200, foreign=404, revoked=401, stale_hidden=True)),
           "no scoped, current Hub screen readback")
    return ui["checks"]


def leg_timing(started, finished):
    if any(not re.fullmatch(rb"[0-9]{1,20}", word) for raw in (started, finished) for word in raw.split()):
        return None
    try:
        start, stop = (tuple(map(int, raw.split())) for raw in (started, finished))
        if len(start) == len(stop) == 2 and 0 < start[0] <= stop[0] and 0 < start[1] < stop[1]:
            return dict(start_utc_ns=str(start[0]), finish_utc_ns=str(stop[0]),
                        elapsed_ms=(stop[1] - start[1]) // 1000000, begin=start[1], end=stop[1])
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def elapsed(name):
    try:
        return leg_timing(artifact(name + ".started"), artifact(name + ".finished"))
    except (OSError, ValueError, RuntimeError):
        return None


def leg_result(data, status, started, finished):
    code = int(status) if re.fullmatch(rb"[0-9]{1,3}", status.strip()) else None
    state = ("interrupted" if code in (130, 143) else "finished" if code is not None else
             "incomplete" if started else "not_started")
    return dict(timing=leg_timing(started, finished), exit=code, state=state, log_present=bool(data.strip()),
                fail_lines=len(re.findall(rb"(?m)^[ \t]*(?:\|[ \t]*)?FAIL(?:\s|:|$)", data)),
                skip_lines=len(re.findall(rb"(?m)^[ \t]*(?:\|[ \t]*)?SKIP", data)),
                controls_sha256=sha(b"\0".join((status, started, finished))),
                sha256=sha(data))


# This measures the run, including overhead. No cost or claim about live
# customer delivery is inferred from the duration of a synthetic operation.
sequence = ("release-gates", "installation", "merge", "worker-readback", "cancellation", "outcome", "learning", "writer-recovery")
base_legs = ("release-gates", "cancellation", "writer-recovery")


def gate_omissions(gate_log):
    skips = [line.strip() for line in gate_log.splitlines() if re.match(r"^[ \t]*(?:\|[ \t]*)?SKIP", line)]
    # Host-specific profiles are disclosed separately. An unknown, repeated
    # or misattributed skip is never excused by another successful suite.
    optional_ids = {
        "runtime": {"runtime-store-postgres", "runtime-box-isolation", "runtime-kube-isolation", "runtime-charts"},
        "docker-and-zip-sources": {"helm-install-profiles", "helm-hub-chart", "helm-default-install", "compose-override", "linux-tmpfs-store"},
        "h2h-harness": {"upstream-oracle-noop"},
        "context-pack": {"real-changesets-cli", "real-towncrier-cli", "zoekt-conformance"},
        "run-safety": {"macos-sandbox-env-overlay", "python-venv-host"},
        # Only these registry-backed runs cannot operate inside the offline gate.
        # Local profile detection, execution and missing-tool checks stay mandatory.
        "stacks": {"maven-real-tool", "gradle-real-tool", "dotnet-real-tool"},
    }
    optional_skips, mandatory_skips = {}, []
    for line in skips:
        match = re.fullmatch(r"SKIP  ([a-z0-9-]+): ([a-z0-9-]+): (.+)", line)
        if match and match[2] in optional_ids.get(match[1], ()) and match[2] not in optional_skips:
            optional_skips[match[2]] = dict(suite=match[1], reason=match[3])
        else:
            mandatory_skips.append(line)
    return skips, optional_skips, mandatory_skips, not mandatory_skips and optional_ids["runtime"].issubset(optional_skips)


def retained_results(row, reopened, gate_log):
    """Require the same complete attempt, including the build, before cleanup."""
    if (set(reopened) != {"rebuild", *sequence} or not exact(row.get("rebuild_result"), reopened["rebuild"]) or
            not exact(row.get("rebuild_timing"), reopened["rebuild"]["timing"]) or
            not exact(row.get("results"), {name: reopened[name] for name in sequence})):
        return False
    skips, optional, mandatory, covered = gate_omissions(gate_log.decode(errors="replace"))
    if (not covered or sha(gate_log) != reopened["release-gates"]["sha256"] or
            not isinstance(row.get("lifecycle"), dict) or row["lifecycle"].get("optional_host_checks_outstanding") != sorted(optional) or
            not exact(row.get("optional_skips"), optional) or not exact(row.get("skipped_checks"), skips) or
            row.get("mandatory_skips") != mandatory or not isinstance(row.get("checks"), dict) or
            row["checks"].get("mandatory_coverage") is not True):
        return False
    previous = None
    for name in ("rebuild", *sequence):
        result = reopened[name]
        timing = result["timing"]
        if (not timing or result["state"] != "finished" or result["exit"] != 0 or
                not result["log_present"] or result["fail_lines"] or
                result["skip_lines"] != (len(optional) if name == "release-gates" else 0) or
                (previous and (previous["end"] > timing["begin"] or
                               int(previous["finish_utc_ns"]) > int(timing["start_utc_ns"])))):
            return False
        previous = timing
    return True


def simulation_intervals(link, observed, merge, finished, journal):
    """Measure ordered intervals in one verified offline rehearsal."""
    expect(type(journal) is list and len(journal) == 6, "incomplete simulation timing evidence")
    activation, miss, hold, repair, correction, restored = journal
    expect(all(row["data"]["scope"] == "offline_simulation" for row in journal) and
           [row["data"]["act"] for row in journal] == ["offline_order_activation", "outcome_window", "outcome_promotion",
               "outcome_repair", "outcome_repair_effect", "outcome_window"] and
           (miss["data"]["state"], hold["data"]["status"], correction["data"]["status"], restored["data"]["state"]) ==
               ("missed", "held", "observed", "met"), "invalid simulation timing evidence")
    names = ("intake", "owner_accept", "program_open", "plan_shown", "plan_approval", "owner_resume", "merge_approval",
             "worker_finish", "activation", "miss", "hold", "repair_authority", "repair_record", "correction", "observed_restoration")
    raw_times = [link["approval"]["approved_at"], observed["owner_accepted_at"], observed["program_opened_at"],
                 observed["plan_shown_at"], observed["plan_approved_at"], observed["owner_resumed_at"],
                 merge["approval"]["approved_at"], finished, activation["at"], miss["at"], hold["at"],
                 repair["data"]["authority_at"], repair["at"], correction["at"], restored["at"]]
    times = [recovery_instant(value) for value in raw_times]
    expect(times == sorted(times) and times[-1] <= datetime.datetime.now(datetime.timezone.utc),
           "simulation timestamps out of order")
    happens = dict(zip(names, times))
    intervals = list(zip(names[:10], names[1:11])) + [
        ("hold", "correction"), ("hold", "observed_restoration"), ("intake", "observed_restoration")]
    return {("plan_shown_to_approval_ms" if start == "plan_shown" else f"{start}_to_{end}_ms"):
            (happens[end] - happens[start]) // datetime.timedelta(milliseconds=1)
            for start, end in intervals}


def scoped_timing(link, trace, run, journal, learning_record):
    """Project already authenticated fixture evidence without making it a release gate."""
    def span(start, stop):
        try:
            a, b = map(recovery_instant, (start, stop))
            if a <= b <= datetime.datetime.now(datetime.timezone.utc):
                return (b - a) // datetime.timedelta(milliseconds=1)
        except (LinkError, ValueError, OverflowError):
            pass
        return None

    restored = journal[-1]
    report_window = restored["data"]["report"]
    admitted = restored["at"]
    intake = link["approval"]["approved_at"]
    learning_recorded_at = learning_record["recorded_at"]
    learning_span = span(admitted, learning_recorded_at)
    builder_elapsed = None
    try:
        # program_proof verified the signed body and the complete log. The
        # worker pins the receipt file, while receipt.sealed names its body.
        event_bytes = artifact("merge-work/events.jsonl")
        receipt_bytes = artifact("merge-work/program-receipt.json")
        expect(sha(encoded(run)) == trace["program_sha256"] and sha(event_bytes) == run["events_sha256"] and
               sha(receipt_bytes) == run["receipt_sha256"] == trace["engine_receipt_sha256"],
               "the signed engine evidence changed")
        receipt = report(receipt_bytes)
        rows = [report(row) for row in event_bytes.splitlines()]
        start, = [row for row in rows if row.get("type") == "run.started"]
        seal, = [row for row in rows if row.get("type") == "receipt.sealed"]
        if (start["run"] == seal["run"] == receipt["run_id"] == run["run_id"] and
                type(start["seq"]) is int and type(seal["seq"]) is int and start["seq"] < seal["seq"] and
                digest(receipt["receipt_sha256"]) and seal["data"]["receipt_sha256"] == receipt["receipt_sha256"]):
            builder_elapsed = span(start["ts"], seal["ts"])
    except (AttributeError, KeyError, LinkError, OSError, TypeError, ValueError):
        pass
    return dict(
        schema="loki.fixture.linked-outcome-timing/1", scope="offline_simulation",
        trace_id=trace["trace_id"], request_sha256=trace["request_sha256"],
        program_sha256=trace["program_sha256"], engine_receipt_sha256=trace["engine_receipt_sha256"],
        boundary_sha256=trace["boundary_sha256"], restoration_record=restored["id"],
        restoration_sha256=restored["data"]["sha256"], provider=trace["provider"], model_route=trace["model_route"],
        learning_action=dict(id=learning_record["id"], recorded_at=learning_recorded_at) if learning_span is not None else None,
        timing=dict(
            intake_approval_to_restoration_admission_ms=span(intake, admitted),
            engine_start_to_receipt_seal_ms=builder_elapsed,
            positive_observer_window_ms=span(report_window["started_at"], report_window["ended_at"]),
            observer_window_end_to_admission_ms=span(report_window["ended_at"], admitted),
            restoration_admission_to_learning_record_ms=learning_span,
            intake_approval_to_learning_record_ms=span(intake, learning_recorded_at) if learning_span is not None else None,
        ),
        provider_cost=dict(usd=None, basis="unpriced", reason="local_cli_stand_in_no_provider_billing"),
    )


def retained_timing(lifecycle, trace_ids, intervals):
    """Allowlist linked measurements for the private report. Never infer cost or a customer rate."""
    try:
        if lifecycle["scope"] != "linked_offline_simulation" or lifecycle.get("blocked_link") is not None:
            return None
        trace = lifecycle["trace"]
        value = lifecycle["metrics"]["offline_outcome_timing"]
        if (value["schema"] != "loki.fixture.linked-outcome-timing/1" or value["scope"] != "offline_simulation" or
                not exact(value, trace["offline_outcome_timing"]) or not exact(intervals,trace["intervals"]) or
                any(not digest(trace_ids[k], 32 if k == "trace_id" else 64) or value[k] != trace_ids[k] or
                    trace[k] != trace_ids[k] for k in ("trace_id","request_sha256","program_sha256","engine_receipt_sha256","boundary_sha256")) or
                value["restoration_record"] != trace["correction"]["record"] or
                value["restoration_sha256"] != trace["correction"]["sha256"] or not digest(value["restoration_sha256"]) or
                value["provider_cost"] != dict(usd=None,basis="unpriced",reason="local_cli_stand_in_no_provider_billing")):
            return None
        names = ("intake_approval_to_restoration_admission_ms", "engine_start_to_receipt_seal_ms",
                 "positive_observer_window_ms", "observer_window_end_to_admission_ms",
                 "restoration_admission_to_learning_record_ms", "intake_approval_to_learning_record_ms")
        timing = value["timing"]
        if (not isinstance(timing,dict) or set(timing) != set(names) or
                any(n is not None and (type(n) is not int or not 0 <= n < 2**53) for n in timing.values()) or
                timing[names[0]] != intervals["intake_to_observed_restoration_ms"]):
            return None
        lag, total = timing[names[4]], timing[names[5]]
        if (lag is None) != (total is None) or (lag is not None and timing[names[0]] + lag != total):
            return None
        return dict(scope="offline_simulation", restoration_sha256=value["restoration_sha256"],
                    intervals_ms={k:timing[k] for k in names}, provider_cost_usd=None, pricing="unpriced")
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
        return None


def linked_assessment():
    stage = "authorized_intake"
    observed = {}
    try:
        app = capture("installation.json")
        link = capture("installation-link.json")
        admission_proof(app, link)
        stage = "retained_permission_matrix"
        with retained_hub() as db:
            observed["paired_intake_sha256"] = paired_intake_proof(db, link)
            observed.update(portfolio_proof(db, link, leg_marker("release-gates", "ENTERPRISE_TENANCY"), inventory))
        observed.update(trace_id=link["trace_id"], request_sha256=link["request_sha256"], issue=link["change"],
                        item=link["queue_item_id"], actor=link["actor"], approval=link["approval"]["id"],
                        installation_id=link["installation_id"], organization=link["org"], repository=link["repo"],
                        expectation_sha256=link["expectation_sha256"], metric=link["expectation"]["metric"])
        stage = "verified_group_merge"
        merge = capture("merge.json")
        merge_proof(link, merge)
        stage = "authorized_worker"
        worker = capture("worker.json")
        worker_proof(link, merge, worker)
        observed.update(worker_claim_sha256=worker["claim_sha256"], worker_result_sha256=worker["completion_proof"]["result_sha256"])
        stage = "committed_worker_finish"
        with retained_hub() as db:
            observed["worker_intent_sha256"] = terminal_intent_proof(db, worker, leg_marker("merge","ENTERPRISE_MERGE_READBACK"))
            stage = "lost_finish_readback"
            observed["worker_controls_sha256"] = worker_controls_proof(db, worker)
            stage = "retired_worker_readback"
            observed["detached_worker_sha256"] = detached_worker_proof(db, worker)
            observed.update(lost_finish_readback=True, hub_restarted_before_commit=True,
                            worker_credential_recovery="not_exercised", worker_exit_readback="owner_after_revocation",
                            unknown_finish="reconcile")
        stage = "approved_program_execution"
        observed.update(program_proof(link, merge, worker))
        stage = "committed_program_output"
        with retained_hub() as db:
            observed["worker_output_sha256"] = worker_output_proof(db, worker, merge["program"])
            stage = "preterminal_worker_loss"
            observed.update(preterminal_proof(db, worker, merge["program"], link))
        observed.update(merged_commit=merge["merge_commit"], group_sha256=merge["group_receipt_sha256"],
                        release_sha256=merge["artifact"]["archive_sha256"], merge_approval=merge["approval"]["id"])
        stage = "serving_readback"
        serving = capture("serving/ready.json")
        serving_proof(link, merge, worker, serving)
        observed.update(serving_sha256=sha(artifact("serving/ready.json")), staged_artifact=serving["active"])
        stage = "customer_observation"
        operation, outcome, review = map(capture, ("linked-order.json", "outcome.json", "recheck.json"))
        observed["pending_refusal_sha256"] = observed_proof(link, merge, operation, outcome, review)
        stage = "pre_repair_hold"
        journal = observer_proof(operation, outcome)
        stage = "receiver_continuity"
        observed.update(receiver_observation_proof(link, merge, serving, outcome, journal[0]))
        stage = "authenticated_trace"
        signature_proof(worker, outcome, journal)
        stage = "hub_recovery_authority"
        finished = recovery_authority_proof(link, merge, worker, outcome, journal)
        stage = "prior_charge"
        observed.update(prior_charge_sha256=prior_charge_proof(link, merge, operation, outcome, journal[0], finished),
                        prior_charge_source="baseline_before_activation")
        stage = "retained_payment_correction"
        observed["payment_store_sha256"] = payment_store_proof(operation, outcome)
        observed.update(held_before_repair=outcome["promotion"], recovery_authorization=outcome["recovery_authorization"],
                        authenticated_recovery=outcome["recovery"])
        observed.update(order_ref=operation["order_ref"], boundary_sha256=review["boundary_sha256"],
                        activation=outcome["installation"]["authorization"], workspace=operation["workspace_revisions"],
                        orders=operation["observed"]["orders"], earlier_failure=review["retained_failure"],
                        correction=review["measurement"], windows=operation["observed"]["settlement"]["windows"])
        stage = "scoped_learning"
        learning = capture("learning.json")
        learning_record = learning_proof(link, outcome, review, learning, worker)
        observed.update(credit_sha256=learning["credit_sha256"], learning_checks=learning["checks"])
        stage = "hub_screen"
        observed.update(screen_checks=screen_proof(link, learning, review), attachment_before=learning["attachment_before"])
        stage = "simulation_timing"
        observed["intervals"] = simulation_intervals(link, observed, merge, finished, journal)
        try:
            observed["offline_outcome_timing"] = scoped_timing(link, observed, merge["program"], journal, learning_record)
        except (AttributeError, KeyError, IndexError, TypeError, ValueError, OverflowError, OSError, LinkError):
            observed["offline_outcome_timing"] = None
        return observed, None
    except (AttributeError, KeyError, IndexError, TypeError, ValueError, OverflowError, OSError, RuntimeError, sqlite3.Error, subprocess.SubprocessError) as error:
        # Do not echo untrusted report fields, key paths or entire exception bodies.
        return observed, dict(stage=stage, reason=str(error) if type(error) is LinkError else "missing or malformed evidence")


# Importing the evidence readers must never start a rehearsal or invoke Git.
if __name__ == "__main__":
    if sys.argv[1:2] == ["--compare-package"]:
        if len(sys.argv) != 10 or not distribution_match(pathlib.Path.cwd(), sys.argv[2], sys.argv[3:]):
            sys.exit("The distribution receipt, stamped archive, revision, digest or executable files differ.")
        sys.exit(0)
    root, jobs, budget = pathlib.Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
    results = {name: leg_result(*(content(root / (name + suffix)) for suffix in (".log", ".status", ".started", ".finished")))
               for name in ("rebuild", *sequence)}
    rebuild_result = results.pop("rebuild")
    before, after, rebuilt = [lines(root / key) for key in ("before", "after", "rebuilt")]
    revision = before[0] if before else None
    empty = hashlib.sha256(b"").hexdigest()
    source_ok = before == after == rebuilt and len(before) == 9 and rebuild_result["exit"] == 0 and \
        digest(revision, 40) and before[1].split() == [empty, "-"] and before[-1] == empty and \
        all(line.startswith(key + "=") and digest(line.split("=", 1)[1])
            for line, key in zip(before[2:8], ("cli", "hub", "ui", "app", "app_bundle", "toolchain")))
    # Identical submitted manifests only show consistency. Read both executable
    # trees again, including the clean detached build retained by exercise.sh.
    primary = pathlib.Path.cwd().resolve()
    review_seal = os.environ.get("LOKI_EXERCISE_REVIEW")
    review = review_identity(primary, root, revision, review_seal) if source_ok else None
    candidate_bound = source_ok and review is not None and candidate_build(primary, root, before)
    standalone = sys.argv[4:] == ["--stand-alone"]
    package_requested = sys.argv[4:5] == ["--post-release"]
    release_args = sys.argv[5:]
    matched = bool(package_requested and candidate_bound and
                   distribution_match(root / "rebuild", revision, release_args))
    binding = dict(requested=package_requested, matched=matched, publication_confirmed=False,
                   scope="local_release_archive", package_sha256=release_args[2] if matched else None,
                   distribution_receipt_sha256=release_args[6] if matched else None,
                   revision=revision if matched else None, app_scope="source_and_lockfile")
    gate_log = content(root / "release-gates.log").decode(errors="replace")


    def markers(label):
        return [report(line.lstrip()[len(label)+1:]) for line in gate_log.splitlines() if line.lstrip().startswith(label + " ")]


    def evidence(label):
        rows = markers(label)
        return rows[0] if len(rows) == 1 else {}


    handoff = report(content(root / "handoff.json"))
    group_raw = content(root / "group.json")
    group = standalone_group(group_raw, gate_log)
    cancellation = report(content(root / "cancellation.json"))
    delivery = markers("ENTERPRISE_DELIVERY")
    # A green suite summary alone cannot prove the replacement and revocation
    # cases ran. Accept exactly one complete receipt per owning fixture.
    control = evidence("ENTERPRISE_CONTROL_DECISIONS")
    goal_path = evidence("ENTERPRISE_GOAL_PATH")
    writers = evidence("ENTERPRISE_WRITER_REHEARSAL")
    paired_proof = paired_rehearsal_report(evidence("ENTERPRISE_PAIRED_REHEARSAL"), root)
    dependency_proof = dependency_rehearsal_report(evidence("ENTERPRISE_DEPENDENCY_REHEARSAL"), root)
    single = evidence("ENTERPRISE_SINGLE_REHEARSAL")
    hub_postgres = evidence("ENTERPRISE_HUB_POSTGRES")
    dispatch = evidence("ENTERPRISE_SHIP_PROGRAM")
    registered = {name: evidence("ENTERPRISE_" + name) for name in REGISTER_CASES}
    register_checks = {name.lower(): exact(registered[name], dict(rc=0, fail_count=0, interrupted=False,
                       complete=True, **dict.fromkeys(cases, True),
                       **({"scope":"synthetic_sandbox"} if name == "RUNNER_MATRIX" else {})))
                       for name, cases in REGISTER_CASES.items()}
    supplemental_labels = [line.lstrip().partition(" ")[0] for line in gate_log.splitlines()
                           if line.lstrip().startswith("ENTERPRISE_SUPPLEMENTAL_")]
    expected_supplements = ["ENTERPRISE_" + name for name in REGISTER_CASES if name.startswith("SUPPLEMENTAL_")]
    register_checks["supplemental_roster"] = sorted(supplemental_labels) == sorted(expected_supplements)
    decided = exact(control, dict(rc=0, fail_count=0, interrupted=False, stale_refused=True,
                                  unpinned_refused=True, fresh_accepted=True))
    linked_entry = exact(goal_path, dict(rc=0, fail_count=0, interrupted=False, restart_committed=True, roster_reviewed=True,
                                         held_output_reconciled=True))
    dispatched = exact(dispatch, dict(rc=0, fail_count=0, interrupted=False, revoked_approval_held=True,
                                      closed_window_held=True, workspace_delivery=True))
    handoff_complete = isinstance(handoff, dict) and handoff == evidence("ENTERPRISE_FIRST_VERIFICATION") \
        and handoff.get("change") == "enterprise-01/repo-001#7" and handoff.get("evidence") == "offline_synthetic_fixture" \
        and handoff.get("exit_code") == 4 and handoff.get("verdict") == "NOT PROVEN" \
        and isinstance(handoff.get("hold"), dict) and handoff["hold"].get("exit_code") == 2
    tenancy = evidence("ENTERPRISE_TENANCY")
    inventory = [repo for _, repos in enterprise_mapping() for repo in repos]
    inventory_sha256 = hashlib.sha256("\n".join(inventory).encode()).hexdigest()
    orgs = sorted({repo.split("/")[0] for repo in inventory})
    mapping = [[org, [repo for repo in inventory if repo.startswith(org + "/")]] for org in orgs]
    portfolio = dict(schema="loki.enterprise-portfolio/1", scope="offline_simulation",
                     organisations=len(orgs), repositories=len(inventory), inventory_sha256=inventory_sha256,
                     organisation_mapping_sha256=sha(encoded(mapping)), operator_org_reads=len(orgs),
                     company_viewer_status=200, company_nonmember_status=404,
                     readiness=dict(repos=300, ready=0, not_yet=0, not_read=300, teams=48, incomplete_teams=48))
    coverage = {"inventory_sha256": inventory_sha256, "users": 100, "organisations": 24, "repositories": 300, "teams": 48, "cross_org_users": 12,
                "checks": {"identity": 112, "list": 112, "detail": 112, "permission": 224, "isolated": 172, "revoked": 13}}
    # Readiness is unknown for an installation without scans, even though
    # scoped operators and the App see the very same organization mapping.
    scope = dict(schema="loki.enterprise-readiness/1", scope="offline_simulation", inventory_sha256=inventory_sha256,
                 own_org_reads=len(orgs), own_org_empty=len(orgs), foreign_org_refusals=len(orgs),
                 ungranted_operator_company_status=404, granted_operator_company_status=200, observed_rows=0)
    coverage.update(roles=["admin", "operator", "member", "viewer"], portfolio=portfolio, readiness_scope=scope,
                    access_controls=dict(same_person_foreign_refused=12, role_review=[400,200,403,200,200,400]))
    tenancy_complete = isinstance(tenancy, dict) and all(exact(tenancy.get(k), v) for k, v in coverage.items())
    app = evidence("ENTERPRISE_GITHUB_APP")
    app_runtime = app_runtime_proof(root, app, before, rebuilt, after)
    app_expected = {"inventory_sha256": inventory_sha256, "host": "github.enterprise.test", "installations": 24, "repositories": 300,
                    "initial_setup_prs": 132, "after_refresh_setup_prs": 133}
    app_complete = isinstance(app, dict) and all(exact(app.get(k), v) for k, v in app_expected.items())
    handoff_complete = handoff_complete and handoff.get("repository") == inventory[0] and handoff.get("origin") == f"https://{app_expected['host']}/{inventory[0]}.git"
    suites_done = re.findall(r"(?m)^local-ci: all ([0-9]+) tests passed$", gate_log)
    expected = suite_names()
    finished = re.findall(r"(?m)^PASS  (\S+)[ \t]+[0-9]+s$", gate_log)
    evidence_dir = root / "release-evidence"
    suite_dir = evidence_dir / "suite"
    records = [] if evidence_dir.is_symlink() or suite_dir.is_symlink() else list(suite_dir.glob("*.txt"))
    receipt_raw = content(records[0]) if len(records) == 1 else b""
    receipt_lines = receipt_raw.decode(errors="replace").splitlines()
    pairs = [line.split("=", 1) for line in receipt_lines if "=" in line]
    receipt = dict(pairs) if len(dict(pairs)) == len(pairs) == len(receipt_lines) else {}
    gate_time = results["release-gates"]["timing"]
    suite_attempt = False
    if gate_time and set(receipt) == {"commit", "time", "dirty", "exit", "tests", "suites"}:
        try:
            fmt = "%Y-%m-%dT%H:%M:%SZ"
            started = datetime.datetime.strptime(receipt["time"], fmt).replace(tzinfo=datetime.timezone.utc)
            second = int(started.timestamp())
            suite_attempt = (started.strftime(fmt) == receipt["time"] and
                             int(gate_time["start_utc_ns"]) // 10**9 <= second <=
                             int(gate_time["finish_utc_ns"]) // 10**9)
        except (OverflowError, ValueError):
            pass
    all_suites = bool(expected) and len(set(expected)) == len(expected) and lines(root / "expected") == expected and \
        finished == expected and suites_done == [str(len(expected))] and \
        receipt.get("commit") == revision and receipt.get("exit") == "0" and receipt.get("dirty") == "no" and \
        receipt.get("tests") == str(len(expected)) and receipt.get("suites", "").split() == expected
    recovery = report((lines(root / "writer-recovery.log") or [""])[-1])
    recovered = writer_recovered(recovery, content(root / "writer-audit.json"), jobs, budget)
    skips, optional_skips, mandatory_skips, covered = gate_omissions(gate_log)


    def decision_matches(row, outcome, basis):
        return isinstance(row, dict) and row.get("head") == handoff.get("head") and row.get("base") == handoff.get("base") and \
            row.get("outcome") == outcome and row.get("basis") == basis and row.get("merge_authorized") is False


    negative = handoff_complete and digest(handoff.get("head"), 40) and digest(handoff.get("base"), 40) and \
        handoff["head"] != handoff["base"] and all(digest(value) for value in
            [handoff.get("verification_sha256"), handoff.get("onboarding_sha256"), handoff["hold"].get("verification_sha256")]) and \
        decision_matches(handoff.get("decision"), "unproven", "insufficient_evidence") and \
        decision_matches(handoff["hold"].get("decision"), "blocked", "image")
    by_scenario = {item["scenario"]: item for item in delivery if isinstance(item.get("scenario"), str)}
    wrong = by_scenario.get("program_wrong_amount", {})
    repair = by_scenario.get("interrupted_reporter_recovery", {})
    repair_continuity = payment_repair(repair)
    delivery_ok = repair_continuity and len(delivery) == 2 and all(x.get("scope") == "independent_local_fixture" and digest(x.get("boundary_sha256"))
        for x in (wrong, repair)) and wrong.get("signed_admission") is True and digest(wrong.get("composite_sha256")) and \
        digest(wrong.get("rejected_observation_sha256")) and exact([wrong.get("failed_orders"), wrong.get("settled_orders")], [2,2]) and \
        exact([repair.get(k) for k in ("failed_orders","settled_orders","committed_charges","duplicate_charges")], [1,1,1,0]) and \
        all(digest(repair.get(k)) for k in
            ("expected_operations_sha256", "expected_outcomes_sha256", "failed_report_sha256", "settlement_report_sha256")) and \
        repair["failed_report_sha256"] != repair["settlement_report_sha256"] and \
        all(isinstance(repair.get(k), str) and repair[k] for k in ("repair", "incident", "recovery_record"))
    runtime = hub_runtime_proof(root / "rebuild", gate_log)
    mandatory_bundle = runtime is not None
    checks = dict(bundle_and_runtime=mandatory_bundle, app_runtime=app_runtime is not None,
                  source=source_ok, candidate_bound=candidate_bound, roster=all_suites, suite_attempt=suite_attempt, negative_control=negative, inventory=tenancy_complete and app_complete,
                  control_decisions=decided, goal_path=linked_entry, ship_program=dispatched, **register_checks,
                  paired_rehearsal=paired_proof is not None,
                  dependency_rehearsal=dependency_proof is not None,
                  scoped_writer_rehearsal=writer_rehearsal(writers), single_rehearsal=single_rehearsal_report(single) is not None,
                  hub_postgres=hub_postgres_report(hub_postgres) is not None,
                  group=group_proof(group, inventory[0], app_expected["host"]), cancellation=order_proof(cancellation),
                  payment_repair=repair_continuity, delivery=delivery_ok, writer=recovered,
                  mandatory_coverage=covered
                      and results["release-gates"]["skip_lines"] == len(optional_skips)
                      and all(results[name]["skip_lines"] == 0 for name in ("cancellation", "writer-recovery")),
                  statuses=all(r["exit"] == 0 and r["log_present"] and r["fail_lines"] == 0 for name, r in results.items() if name in base_legs))
    if not standalone:
        checks["release_archive"] = matched
    fixtures_passed = all(checks.values())
    blockers = [name for name, ok in checks.items() if not ok]
    # Held PR 7 and the two independent payment scenarios are negative or
    # standalone controls. They cannot authorize request 8, nor can their
    # separately passing results supply any missing link for that request.
    trace, link_error = linked_assessment()
    if link_error:
        blockers.append(link_error["stage"])
    path_coverage = repository_coverage(trace, checks, handoff, group, writers, link_error is None, len(inventory), single, paired_proof, dependency_proof)
    for name, row in results.items():
        if name not in base_legs and (row["exit"] != 0 or not row["log_present"] or row["fail_lines"] or row["skip_lines"]):
            blockers.append(name + "_not_completed")
    times = [results[n]["timing"] for n in sequence]
    timed = all(times) and all(a["end"] <= b["begin"] and int(a["finish_utc_ns"]) <= int(b["start_utc_ns"])
                               for a, b in zip(times, times[1:]))
    if not timed:
        blockers.append("missing_or_unordered_timing")
    rebuild_time = rebuild_result["timing"]
    if not rebuild_result["log_present"] or rebuild_result["fail_lines"] or rebuild_result["skip_lines"]:
        blockers.append("rebuild_log_unconfirmed")
    if (not rebuild_time or not gate_time or rebuild_time["end"] > gate_time["begin"] or
            int(rebuild_time["finish_utc_ns"]) > int(gate_time["start_utc_ns"])):
        blockers.append("missing_or_unordered_rebuild")
    metrics = dict(simulation_elapsed_ms=(times[-1]["end"] - times[0]["begin"]) // 1000000 if timed else None,
                   admission_to_learning_ms=(times[-2]["end"] - times[1]["begin"]) // 1000000 if timed and not link_error else None,
                   intervals=trace.get("intervals") if timed and not link_error else None,
                   offline_outcome_timing=trace.get("offline_outcome_timing") if not link_error else None,
                   customer_time_per_verified_outcome=None, customer_cost_per_verified_outcome=None)
    mode = "standalone" if standalone else "post_release" if package_requested else "invalid"
    verdict = "HOLD" if blockers else "REHEARSAL_PASSED" if standalone else "SIMULATION_PASSED"
    lifecycle = dict(scope="linked_offline_simulation", mode=mode, verdict=verdict,
                     post_release_evidence=bool(matched and not blockers),
                     blockers=blockers, first_verification="held_negative_control" if negative else "unconfirmed",
                     trace=trace, blocked_link=link_error, metrics=metrics, production_qualified=False, archive=binding,
                     release_verdict="HOLD", external_qualification="not_evaluated",
                     optional_host_checks_outstanding=sorted(optional_skips))
    print(json.dumps(dict(scope="offline_rehearsal", revision=revision, review=review, checks=checks, rebuilt=rebuilt, rebuild_timing=rebuild_time, source_before=before, source_after=after,
                          suites="full", completed_suites=len(finished), missing_suites=sorted(set(expected) - set(finished)),
                          results=results, rebuild_result=rebuild_result, hub_runtime=runtime, app_runtime=app_runtime, tenancy=tenancy, tenancy_expected=coverage, github_app=app, github_app_expected=app_expected,
                          repository_coverage=path_coverage, onboarding_to_verification=handoff, negative_case_confirmed=negative,
                          control_decisions=control, goal_path=goal_path, ship_program=dispatch, register_cases=registered, group=group, cancellation=cancellation, delivery=delivery,
                          standalone_group_sha256=sha(group_raw) if checks["group"] else None,
                          fixtures_passed=fixtures_passed, lifecycle=lifecycle,
                          paired_rehearsal=paired_proof,
                          dependency_rehearsal=dependency_proof,
                          scoped_writer_rehearsal=writers if checks["scoped_writer_rehearsal"] else None,
                          single_rehearsal=single if checks["single_rehearsal"] else None,
                          hub_postgres=hub_postgres if checks["hub_postgres"] else None,
                          suite_receipt=receipt, suite_receipt_sha256=sha(receipt_raw) if receipt_raw else None,
                          all_suites=all_suites, skipped_checks=skips, optional_skips=optional_skips, mandatory_skips=mandatory_skips,
                          independent_fixtures=["protected_queue", "cancellation", "staged_delivery",
                                                "feedback", "incident_recovery", "writer_recovery", "scoped_writer_rehearsal", "paired_rehearsal", "dependency_rehearsal"],
                          recovery_budget_seconds=budget, recovery=recovery, passed=not blockers), sort_keys=True))
    sys.exit(1 if blockers else 0)
