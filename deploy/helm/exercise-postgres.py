"""Local branch of exercise.sh. Only this drill owns a disposable primary, replica and writer endpoint."""
import argparse
import base64
from collections import Counter
import concurrent.futures
import contextlib
import datetime
import functools
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time

HOST = "127.0.0.1"
SERVER = Path(__file__).resolve().parents[2] / "packages/control-plane/dist/server.js"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def until(check, label, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.05)
    raise RuntimeError("timeout waiting for " + label)


class Forward(socketserver.BaseRequestHandler):
    """Keep the Hub URL constant while the database behind it changes."""
    def handle(self):
        try:
            with socket.create_connection((HOST, self.server.writer), timeout=2) as db:
                self.request.settimeout(2)
                while not self.server.closing.is_set():
                    for src in select.select([self.request, db], [], [], 0.25)[0]:
                        data = src.recv(65536)
                        if not data:
                            return
                        (db if src is self.request else self.request).sendall(data)
        except OSError:
            return  # expected disconnect on writer loss


def stop(process, sig=signal.SIGTERM):
    if process.poll() is None:
        process.send_signal(sig)
        try:
            process.wait(8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(5)


def store(env, url, operation):
    """Only a disposable installation. The same store functions the CLI uses."""
    script = """
      import {openDb} from "./src/db/migrate.ts";
      import {createOrg, addProjectRepos, createTeam, addTeamRepos, createToken, revokeToken} from "./src/db/tenancy.ts";
      const {db,sqlite} = openDb(process.env.LOKI_CONTROL_DB);
    """ + operation + "\nsqlite.close();"
    result = subprocess.run(["bun", "--no-install", "--no-env-file", "-e", script], timeout=60,
                            env=dict(env, LOKI_CONTROL_DB=url, BUN_INSTALL_AUTO="disable"),
                            cwd=SERVER.parents[1], capture_output=True, text=True)
    require(result.returncode == 0, "tenant operation failed")
    return json.loads(result.stdout)


def exercise(tmp, resources, jobs, budget, audit_file=None):
    password, token = secrets.token_hex(24), secrets.token_hex(32)
    env = dict(PATH=os.environ["PATH"], HOME=str(tmp), TMPDIR=str(tmp), LC_ALL="C")
    pg_env = dict(env, PGHOST=HOST, PGUSER="drill", PGDATABASE="postgres",
                  PGPASSWORD=password, PGCONNECT_TIMEOUT="2", PGSSLMODE="disable")
    auth = tmp / "password"
    auth.write_text(password + "\n")

    def run(*args, port=None, optional=False):
        settings = dict(pg_env, PGPORT=str(port)) if port else env
        result = subprocess.run(args, env=settings, cwd=tmp, timeout=35, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if result.returncode:
            if optional:
                return None
            # No command lines, addresses or connection strings in the report.
            message = result.stderr.replace(password, "[redacted]").splitlines()
            raise RuntimeError(args[0] + " failed: " + (message[0][:240] if message else "no diagnostic"))
        return result.stdout.strip()

    def sql(port, query, **opts):
        return run("psql", "-XwqAt", "-v", "ON_ERROR_STOP=1", "-c", query, port=port, **opts)

    def launch(name, args, settings):
        log = tmp / (name + ".log")
        with log.open("wb") as f:
            proc = subprocess.Popen(args, env=settings, cwd=tmp, stdin=subprocess.DEVNULL,
                                    stdout=f, stderr=subprocess.STDOUT)
        resources.callback(stop, proc)
        return proc, log

    def initialize(name):
        run("initdb", "-D", name, "--no-locale", "-E", "UTF8", "-U", "drill",
            "--auth-host=scram-sha-256", "--auth-local=trust", "--pwfile", auth)

    def postgres(name):
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            port = sock.getsockname()[1]
        sync = "FIRST 1 (drill_replica)" if name == "primary" else ""
        proc, _ = launch(name, ["postgres", "-D", name, "-h", HOST, "-p", str(port),
                                "-c", "unix_socket_directories=", "-c", "synchronous_commit=remote_apply",
                                "-c", "synchronous_standby_names=" + sync], env)

        def started():
            require(proc.poll() is None, name + " stopped during startup")
            return sql(port, "select pg_is_in_recovery()", optional=True) == ("t" if name == "replica" else "f")
        until(started, name)
        return port, proc

    def database_url(port):
        return f"postgres://drill:{password}@{HOST}:{port}/postgres"

    def tenant(port, operation):
        return store(env, database_url(port), operation)

    def workers(port):
        return tenant(port, """
          createOrg(db, {id:"demo"});
          addProjectRepos(db, {orgId:"demo",repos:["demo/long","demo/short","demo/order","demo/west","demo/east"]});
          createTeam(db, {orgId:"demo",id:"orders"});
          addTeamRepos(db, {orgId:"demo",teamId:"orders",repos:["demo/short"]});
          const enroll = name => createToken(db,{orgId:"demo",role:"worker",name});
          console.log(JSON.stringify(["west","east","peer"].map(enroll)));
        """)

    def request(hub, path, body=None, expected=(200,), auth_token=token):
        conn = http.client.HTTPConnection(HOST, hub, timeout=8)
        try:
            conn.request("GET" if body is None else "POST", path,
                         None if body is None else json.dumps(body),
                         {"Authorization": "Bearer " + auth_token, "Content-Type": "application/json"})
            response = conn.getresponse()
            require(response.status in expected, f"{path} returned {response.status}, expected {expected}")
            return json.loads(response.read())
        finally:
            conn.close()

    def hub(name, port):
        home = tmp / name
        home.mkdir()
        settings = dict(env, HOME=str(home), PORT="0", LOKI_CONTROL_HOST=HOST, LOKI_CONTROL="1",
                        LOKI_QUEUE="control", LOKI_CONTROL_AUTOINGEST="0", LOKI_CONTROL_TOKEN=token,
                        LOKI_CONTROL_REQUIRE_POSTGRES="1", LOKI_NO_UPDATE_CHECK="1", DO_NOT_TRACK="1",
                        LOKI_TELEMETRY_DISABLED="1", BUN_INSTALL_AUTO="disable",
                        LOKI_CONTROL_DB=database_url(port))
        proc, log = launch(name, ["bun", "--no-install", "--no-env-file", SERVER], settings)

        def listening():
            require(proc.poll() is None, name + " exited during startup")
            return re.search(r"listening on http://127\.0\.0\.1:(\d+)", log.read_text(errors="replace"))
        until(listening, name)
        address = int(listening()[1])
        require(request(address, "/ready") == {"ready": True}, name + " is not ready")
        return address, proc

    def snapshot(port):
        def rows(table, where=""):
            return json.loads(sql(port, f"select json_agg(t order by id) from {table} t {where}"))
        return rows("queue_items"), rows("actions", "where kind like 'queue.%' or kind='hub.queue_settings'")

    def enqueue(address, repo, number, **options):
        result = request(address, "/v1/queue/items", dict(kind="start", ref=f"{repo}#{number}",
                         repo=repo, **options), (200, 201))
        return result["item"]["id"]

    # Reconcile the epoch observed by each authenticated client with the
    # retained lease history. Never keep the bearer or lease token in this log.
    granted = {}
    grant_lock = threading.Lock()

    def lease(address, repo, worker, duration=60, **options):
        result = request(address, "/v1/queue/lease", dict(repo=repo, owner=worker["name"],
                         lease_seconds=duration, **options), auth_token=worker["token"])
        if result["item"]:
            require(result["item"]["repo"] == repo, "lease crossed repository boundary")
            with grant_lock:
                granted.setdefault(result["item"]["id"], []).append((worker["name"], result["lease_epoch"]))
        return result

    def action(address, assigned, suffix, expected=(200,), *, worker, **extra):
        data = dict(lease_token=assigned["lease_token"], lease_epoch=assigned["lease_epoch"], **extra)
        return request(address, "/v1/queue/items/" + assigned["item"]["id"] + "/" + suffix, data, expected,
                       worker["token"])

    def compact(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    def digest(value):
        return hashlib.sha256(value.encode()).hexdigest()

    def binding(worker):
        return "worker:" + digest("demo:" + worker["id"])

    def audit_receipt(history, kind, worker, operation_id, result, at):
        found = [row for row in history if row["kind"] == "queue." + kind + "_receipt"]
        require(len(found) == 1, f"unexpected {kind} receipt count")
        row, = found
        require((row["target"], row["actor"], row["org_id"], row["result"], row["detail"], row["ts"]) ==
                (digest(compact([binding(worker), operation_id])), f"service:{worker['name']}@demo",
                 "demo", result, None, at), f"retained {kind} receipt does not match the authenticated request")
        return row

    print(json.dumps(dict(scope="loopback", jobs=jobs, recovery_budget_seconds=budget,
                          allowed_lost_jobs=0, allowed_duplicate_completions=0)), flush=True)
    initialize("primary")
    writer, primary = postgres("primary")
    run("pg_basebackup", "-D", "replica", "-X", "stream", "-w", "-R", "-c", "fast", port=writer)
    # Use a named synchronous standby. The promoted writer runs without a replacement standby.
    with (tmp / "replica/postgresql.auto.conf").open("a") as f:
        f.write(f"\nprimary_conninfo = 'host={HOST} port={writer} user=drill password={password} "
                "application_name=drill_replica sslmode=disable'\n")
    replica, _ = postgres("replica")
    until(lambda: sql(writer, "select sync_state from pg_stat_replication where "
                      "application_name='drill_replica' and state='streaming'") == "sync", "synchronous replay")
    endpoint = resources.enter_context(socketserver.ThreadingTCPServer((HOST, 0), Forward))
    endpoint.closing = threading.Event()
    endpoint.writer = writer
    thread = threading.Thread(target=endpoint.serve_forever, args=(0.05,))
    thread.start()
    resources.callback(thread.join)
    resources.callback(endpoint.shutdown)
    resources.callback(endpoint.closing.set)
    port = endpoint.server_address[1]
    first, lost = hub("first", port)
    west, east, peer = workers(port)
    regional_policy = [
        dict(region="west", repos=["demo/long", "demo/order", "demo/west"], workers=[west["id"]]),
        dict(region="east", repos=["demo/short", "demo/east"], workers=[east["id"], peer["id"]])]
    request(first, "/v1/queue/settings", dict(org="demo", regions=regional_policy))
    long_id = enqueue(first, "demo/long", 1)
    long = lease(first, "demo/long", west, 3600)
    second, survivor = hub("second", port)
    require(request(second, "/v1/queue/items/" + long_id)["item"]["lease_expires_at"] ==
            long["lease_expires_at"], "joining Hub changed an existing deadline")
    backlog = {enqueue(second if n % 2 else first, "demo/east" if n % 2 else "demo/west", n)
               for n in range(1, jobs - 2)}
    short_id = enqueue(first, "demo/short", 2)
    held_id = enqueue(second, "demo/order", 3, request={"provider_operation_id": "order-3"})
    operation = lease(first, "demo/order", west, 3, can=["provider_operation"])
    receipt = "drill-lease-0000001"
    short = lease(first, "demo/short", east, 3, operation_id=receipt)
    require(operation["item"]["id"] == held_id and short["item"]["id"] == short_id, "missing active work")
    original = snapshot(writer)
    ids = backlog | {long_id, short_id, held_id}
    require(len(ids) == jobs and {r["id"] for r in original[0]} == ids, "missing initial jobs")
    initial_rows = {row["id"]: row for row in original[0]}
    audit_receipt(original[1], "lease", east, receipt, "leased", initial_rows[short_id]["leased_at"])
    barrier = sql(writer, "select pg_current_wal_flush_lsn()")
    until(lambda: sql(writer, f"select sync_state='sync' and replay_lsn >= '{barrier}'::pg_lsn "
                      "and current_setting('synchronous_commit')='remote_apply' from pg_stat_replication "
                      "where application_name='drill_replica'") == "t", "replay barrier")
    require(sql(replica, f"select pg_is_in_recovery() and pg_last_wal_replay_lsn() >= '{barrier}'::pg_lsn") == "t"
            and snapshot(replica) == original, "replica missing acknowledged state")
    timeline = "select left(pg_walfile_name(pg_current_wal_lsn()),8)"
    old_timeline = sql(writer, timeline)
    require(sql(writer, "select count(*) from queue_items where state='leased' and "
                "lease_expires_at::timestamptz > clock_timestamp()") == "3", "leases already expired")

    require(primary.poll() is None and lost.poll() is None, "process lost before interruption")
    started = time.monotonic()
    stop(lost, signal.SIGKILL)
    stop(primary, signal.SIGQUIT)
    with socket.socket() as sock:
        require(sock.connect_ex((HOST, writer)) != 0, "previous writer still reachable")
    require(request(second, "/ready", expected=(503,)) == {"ready": False}, "writer loss not detected")
    endpoint.writer = replica
    require(request(second, "/ready", expected=(503,)) == {"ready": False}, "read-only standby accepted")
    require(request(second, "/live") == {"live": True}, "survivor unavailable")
    require(sql(replica, "select pg_promote(true,10)") == "t", "promotion failed")
    require(sql(replica, timeline) != old_timeline and snapshot(replica) == original, "failover state diverged")
    until(lambda: request(second, "/ready", expected=(200, 503))["ready"], "writer reconnect", budget)
    require(lease(second, "demo/long", west)["item"] is None,
            "unexpired lease stolen")
    require(action(second, long, "heartbeat", (409,), worker=east).get("code") == "lease_lost",
            "wrong region could renew lease")
    preserved = request(second, "/v1/queue/items/" + long_id)["item"]
    require(preserved["lease_expires_at"] == long["lease_expires_at"] and
            preserved["lease_owner"] == "west", "live assignment changed after failover")
    finished = "drill-finish-000001"
    require(action(second, long, "complete", worker=west, operation_id=finished)["item"]["state"] == "done",
            "survivor did not complete original job")
    elapsed = time.monotonic() - started
    require(elapsed <= budget, f"recovery took {elapsed:.3f}s, budget {budget}s")
    require(survivor.poll() is None, "surviving process stopped")
    replacement, _ = hub("replacement", port)
    require(action(replacement, long, "complete", worker=west, operation_id=finished).get("replayed"),
            "completion receipt did not survive reconnect")
    # The survivor's first lease poll sweeps all expired leases. A promotion
    # taking more than three seconds can therefore already have requeued the
    # safe job and held the uncertain one. Wait for the acknowledged deadlines,
    # then require the exact successor epochs and retained hold below.
    expiry = max(datetime.datetime.fromisoformat(item["lease_expires_at"].replace("Z", "+00:00")).timestamp()
                 for item in (short, operation))
    until(lambda: float(sql(replica, "select extract(epoch from clock_timestamp())")) >= expiry,
          "original lease expiry")
    replay = request(replacement, "/v1/queue/lease", dict(owner="east", repo="demo/short",
                     lease_seconds=3, operation_id=receipt), (409,), east["token"])
    require(replay.get("code") == "lease_ack_lost", "old assignment was replayed")
    require(lease(second, "demo/short", west)["item"] is None,
            "wrong region acquired expired work")
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        contenders = [(worker, pool.submit(lease, address, "demo/short", worker))
                      for address, worker in [(second, east), (replacement, peer)]]
        results = [(worker, task.result()) for worker, task in contenders]
        won = [(worker, work) for worker, work in results if work["item"]]
    require(len(won) == 1 and won[0][1]["item"]["id"] == short_id and
            won[0][1]["lease_epoch"] == short["lease_epoch"] + 1, "successor ownership incorrect")
    for route in ("heartbeat", "complete"):
        require(action(second, short, route, (409,), worker=east).get("code") in ("lease_lost", "stale_epoch"),
                "unexpected stale lease error")
    winner, assignment = won[0]
    action(replacement, assignment, "complete", worker=winner)
    require(lease(second, "demo/order", west, can=["provider_operation"])["item"] is None,
            "uncertain operation reissued")
    require(action(second, operation, "complete", (409,), worker=west).get("code") == "lease_lost",
            "expired operation accepted")

    def drain(address, worker):
        done = []
        while len(done) <= jobs:
            work = lease(address, "demo/" + worker["name"], worker)
            if not work["item"]:
                return done
            action(address, work, "complete", worker=worker)
            done.append(work["item"]["id"])
        raise RuntimeError("unbounded retries")

    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        left = pool.submit(drain, second, east)
        right = pool.submit(drain, replacement, west)
        done = left.result() + right.result()
    require(len(done) == len(backlog) and set(done) == backlog, "backlog lost or duplicated")
    final = snapshot(replica)
    completed = [a["target"] for a in final[1] if a["kind"] == "queue.complete"]
    require(len(completed) == jobs - 1 and set(completed) == ids - {held_id}, "completion audit mismatch")
    require(len(final[0]) == jobs and {r["id"] for r in final[0] if r["state"] == "done"} == set(completed),
            "completion state mismatch")
    require(any(r["id"] == held_id and r["state"] == "queued" and r["held_cause"] == "unknown_act"
                and r["attempts"] == 1 for r in final[0]), "uncertain operation not held")
    audited = {a["id"]: a for a in final[1]}
    require(all(audited.get(a["id"]) == a for a in original[1]), "initial audit history changed")
    for kind, expected in (("enqueue", ids), ("lease", [*ids, short_id]), ("hold", [held_id])):
        actual = Counter(a["target"] for a in final[1] if a["kind"] == "queue." + kind)
        require(actual == Counter(expected), "missing or duplicated " + kind + " audit records")
    final_rows = {row["id"]: row for row in final[0]}
    finish_hash = digest(compact([long_id, "complete", long["lease_epoch"], long["lease_token"], None, None]))
    finish_receipt = audit_receipt(final[1], "finish", west, finished, finish_hash, final_rows[long_id]["finished_at"])
    completion, = [row for row in final[1] if row["kind"] == "queue.complete" and row["target"] == long_id]
    require(finish_receipt["id"] < completion["id"] and finish_receipt["ts"] == completion["ts"],
            "completion and its receipt differ")

    restore_started = time.monotonic()
    run("pg_dump", "-w", "-Fc", "-f", "archive", port=replica)
    initialize("restored")
    restored, _ = postgres("restored")
    run("pg_restore", "-w", "--exit-on-error", "-d", "postgres", "archive", port=restored)
    recovered, _ = hub("recovered", restored)
    require(snapshot(restored) == final, "isolated restore changed job or audit history")
    require(action(recovered, long, "complete", worker=west, operation_id=finished).get("replayed"),
            "restored completion receipt lost")
    # The owner cannot lease a protected region. Only a poll with the original
    # worker's permissions can show that the unknown operation stayed held.
    require(lease(recovered, "demo/order", west, can=["provider_operation"])["item"] is None
            and snapshot(restored) == final, "restored job reissued or modified")
    restore_elapsed = time.monotonic() - restore_started
    # A separate canary on the restored installation checks that the restored
    # team can resume safe work when a worker is offboarded mid-assignment.
    require(sql(restored, "select count(*) from teams t join team_repos r on "
                "t.org_id=r.org_id and t.id=r.team_id where t.org_id='demo' "
                "and t.id='orders' and r.repo='demo/short'") == "1", "team mapping missing")
    canary = enqueue(recovered, "demo/short", 4)
    require(lease(recovered, "demo/short", west)["item"] is None,
            "restored installation allowed cross-region dispatch")
    initial = lease(recovered, "demo/short", east, 5)
    require(initial["item"]["id"] == canary, "missing offboarding assignment")
    revoked = tenant(restored, 'console.log(JSON.stringify(revokeToken(db,{orgId:"demo",ref:"east"})));')
    require(revoked == east["id"], "wrong worker revoked")
    before_denials = snapshot(restored)
    for route in ("heartbeat", "complete"):
        action(recovered, initial, route, (401,), worker=east)
        require(action(recovered, initial, route, (409,), worker=peer).get("code") == "lease_lost",
                "a peer inherited the revoked worker's credential binding")
    require(lease(recovered, "demo/short", peer)["item"] is None,
            "peer acquired live assignment")
    until(lambda: sql(restored, "select count(*) from queue_items where state='leased' and "
                      "lease_expires_at::timestamptz <= clock_timestamp()") == "1", "offboarded lease expiry")
    request(recovered, "/v1/queue/lease", dict(owner="east", repo="demo/short"), (401,), east["token"])
    require(snapshot(restored) == before_denials, "revoked requests changed queue state or its history")
    restarted, _ = hub("after-offboarding", restored)
    request(restarted, "/v1/queue/lease", dict(owner="east", repo="demo/short"), (401,), east["token"])
    require(action(restarted, initial, "heartbeat", (409,), worker=peer).get("code") == "lease_lost" and
            snapshot(restored) == before_denials, "a new Hub revived revoked credentials or modified the old lease")
    takeover = lease(restarted, "demo/short", peer)
    require(takeover["item"]["id"] == canary and takeover["lease_epoch"] == initial["lease_epoch"] + 1,
            "offboarded work was not reassigned once")
    action(restarted, takeover, "complete", worker=peer)
    rows, audit = snapshot(restored)
    require([r for r in rows if r["id"] != canary] == final[0] and
            [a for a in audit if a["target"] != canary] == final[1] and snapshot(replica) == final,
            "offboarding changed original work or its history")
    require(sql(replica, "select count(*) from api_tokens where org_id='demo' and name='east' "
                         "and revoked_at is null") == "1", "offboarding leaked into the original installation")

    # Compare the retained service actor, its credential binding and the
    # queue's placement with the HTTP replies, including the expired epoch.
    workers_by_name = {w["name"]: w for w in (west, east, peer)}
    retained = json.loads(sql(restored, "select json_agg(json_build_array(name,id,role,revoked_at is not null,scopes) "
                             "order by name) from api_tokens where org_id='demo' and user_id is null"))
    require([row[:4] for row in retained] ==
            [[name, w["id"], "worker", name == "east"] for name, w in sorted(workers_by_name.items())] and
            all("queue:work" in json.loads(row[4]) for row in retained),
            "restored worker roles or revocations changed")
    placement, = [row for row in audit if row["kind"] == "hub.queue_settings"]
    require((placement["target"], placement["org_id"], placement["actor"], placement["result"]) ==
            ("demo", "demo", "service:hub-token", "ok"), "retained regional enrollment has the wrong authority")
    regions = json.loads(placement["detail"])["regions"]
    require({p["region"]: (set(p["repos"]), set(p["workers"])) for p in regions} ==
            {p["region"]: (set(p["repos"]), set(p["workers"])) for p in regional_policy},
            "restored regional repository or worker enrollment changed")
    placement_by_repo = {repo: p for p in regions for repo in p["repos"]}
    require(len(rows) == len(granted) == jobs + 1 and set(granted) == ids | {canary},
            "missing or additional dispatched item")

    def projection(row):
        item, repo = row["id"], row["repo"]
        enrolled = placement_by_repo[repo]
        region = enrolled["region"]
        pin = json.loads(row["request"])
        require(row["org_id"] == pin["region_org"] == "demo" and pin["region"] == region,
                "item outside its enrolled region")
        history = [a for a in audit if a["target"] == item and a["kind"] in ("queue.lease", "queue.complete")]
        leases, events = granted[item], []
        expected = [(region, 1)]
        if item in (short_id, canary):
            expected.append((winner["name"] if item == short_id else "peer", 2))
        held = item == held_id
        require(leases == expected and row["lease_epoch"] == len(leases) and
                row["state"] == ("queued" if held else "done") and row["held_cause"] == ("unknown_act" if held else None) and
                len(history) == len(leases) + int(not held), "unexpected lease, completion or retry")
        last = workers_by_name[leases[-1][0]]
        require(row["lease_actor"] == binding(last) and row["lease_token_sha256"] is None and
                row["lease_expires_at"] is None and row["result"] is None, "terminal row retained a stale lease or changed worker binding")
        if held:
            hold, = [event for event in audit if event["target"] == item and event["kind"] == "queue.hold"]
            detail = json.loads(hold["detail"])
            require(pin.get("provider_operation_id") == "order-3" and row["dedupe_key"] == "provider-op:order-3" and
                    row["max_attempts"] == row["attempts"] == 1 and row["losses"] == 0 and
                    row["leased_at"] is None and row["lease_owner"] is None and row["finished_at"] is None and
                    hold["id"] > history[-1]["id"] and hold["org_id"] == "demo" and hold["result"] == "held" and
                    hold["ts"] == row["held_at"] == row["updated_at"] and
                    detail == {"cause": "unknown_act", "reason": row["held_reason"]} and bool(row["held_reason"]),
                    "held provider operation lost its original binding or reconciliation evidence")
        else:
            require(row["lease_owner"] == last["name"] and row["state"] == "done" and row["attempts"] == 0 and
                    row["losses"] == len(leases) - 1 and row["leased_at"] == history[len(leases) - 1]["ts"] and
                    row["finished_at"] == history[-1]["ts"] == row["updated_at"],
                    "completed row differs from the retained lease and completion history")
        expiries = [event for event in audit if event["target"] == item and event["kind"] == "queue.expire"]
        require(len(expiries) == len(leases) - 1, "lease expiry evidence does not match the observed epochs")
        if expiries:
            expired, = expiries
            detail = json.loads(expired["detail"])
            require(history[0]["id"] < expired["id"] < history[1]["id"] and expired["ts"] <= history[1]["ts"] and
                    expired["org_id"] == "demo" and expired["result"] == "requeued" and
                    (detail["owner"], detail["losses"], detail["attempts"], detail["max_attempts"]) ==
                    (leases[0][0], 1, 0, row["max_attempts"]), "reassignment lacks the exact previous expiry")
        for index, action_row in enumerate(history):
            name, epoch = leases[min(index, len(leases) - 1)]
            completing = index == len(leases)
            detail = json.loads(action_row["detail"])
            require(action_row["kind"] == ("queue.complete" if completing else "queue.lease") and
                    action_row["result"] == ("done" if completing else "ok") and
                    action_row["org_id"] == "demo" and action_row["actor"] == f"service:{name}@demo" and
                    workers_by_name[name]["id"] in enrolled["workers"] and
                    detail["owner"] == name and (completing or (detail["repo"], detail["attempts"]) == (repo, 0)),
                    "assignment or completion actor mismatch")
            events.append(dict(actor=action_row["actor"], role=workers_by_name[name]["role"],
                               epoch=epoch, action=action_row["id"]))
        return dict(item=item, org=row["org_id"], repo=repo, region=region, leases=events[:len(leases)],
                    completion=None if held else events[-1], state=row["state"], held_cause=row["held_cause"])

    items = [projection(row) for row in rows if row["id"] != canary]
    canary_row, = [projection(row) for row in rows if row["id"] == canary]
    payload = (json.dumps(dict(schema="loki.writer-audit/1", jobs=items, canary=canary_row),
                          sort_keys=True, separators=(",", ":")) + "\n").encode()
    if audit_file is not None:
        with os.fdopen(os.open(audit_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
            f.write(payload)
    regions = Counter(row["region"] for row in items)
    regional_work = dict(scope="authenticated_hub_http", west_jobs=regions["west"], east_jobs=regions["east"],
                         leases=sum(len(row["leases"]) for row in items), completions=len(completed),
                         owner_dispatches=0, unknown_operation_holds=sum(row["held_cause"] == "unknown_act" for row in items),
                         restored_region_refused=True, revoked_lease_refused=True, revoked_state_unchanged=True,
                         audit_sha256=hashlib.sha256(payload).hexdigest())
    return dict(scope="loopback", jobs=jobs, completed=len(completed), held=1, audit_rows=len(final[1]),
                lost_jobs=0, duplicate_completions=0, recovery_seconds=round(elapsed, 3),
                backup_restore_seconds=round(restore_elapsed, 3), team_restored=True,
                offboarding_canary={"revoked_writes": 0, "reassignments": 1, "completions": 1},
                restored=True, promoted_writer="single", logical_regions=2, regional_work=regional_work)


# --kind: the same subject on a real (kind) cluster, with the shipped Hub image and chart. Limits are fixed here, before any run.
ROOT = Path(__file__).resolve().parents[2]
LIMITS = dict(write_downtime_seconds=120, restore_seconds=300, acknowledged_writes_lost=0, lost_jobs=0,
              duplicate_jobs=0, duplicate_completions=0, leases_before_stop_lifted=0)

# A regional client in its own pod. It logs one JSON line for every write the Hub acknowledged and every request that failed.
# ROLE=produce queues JOBS items; ROLE=work leases, holds, heartbeats and completes. No model runs. A repository has one live
# lease at a time, so each worker has a repository of its own.
REPOS = ["demo/west-1", "demo/west-2", "demo/east-1", "demo/east-2"]
CLIENT = """
const env = process.env, hub = "http://hub-loki-control-plane:47821", repos = env.REPOS.split(",");
const log = (e, more) => console.log(JSON.stringify({ t: Date.now() / 1000, e, ...more }));
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(path, body) {
  try {
    const r = await fetch(hub + path, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + env.TOKEN, "content-type": "application/json" } });
    const j = await r.json();
    if (r.status >= 500) throw new Error("status " + r.status);
    return { status: r.status, body: j };
  } catch (e) { log("error", { path, why: String(e.name || "error") }); await nap(500); return null; }
}
async function until(path, body) { for (;;) { const r = await call(path, body); if (r) return r; } }
if (env.ROLE === "produce") {
  for (let n = 1; n <= Number(env.JOBS); n++) {
    const repo = repos[n % repos.length], ref = repo + "#" + n;
    const r = await until("/v1/queue/items", { kind: "start", ref, repo });
    if (r.status < 300) log("queued", { item: r.body.item.id, ref }); else log("refused", { path: "queue", status: r.status });
    await nap(700);
  }
  log("produced", {});
  for (;;) await nap(60000);
}
for (let n = 0; ; n++) {
  const got = await call("/v1/queue/lease", { repo: repos[0], owner: env.NAME, lease_seconds: 30, operation_id: env.NAME + "-" + Date.now() + "-" + n });
  if (!got) continue;
  if (got.status === 401 || got.status === 403) { log("denied", { status: got.status }); await nap(2000); continue; }
  const work = got.body;
  if (!work.item) { await nap(500); continue; }
  const item = work.item.id, held = { lease_token: work.lease_token, lease_epoch: work.lease_epoch };
  log("leased", { item, epoch: work.lease_epoch });
  let lost = false;
  for (let i = 0; i < 4 && !lost; i++) {
    await nap(1000);
    const beat = await call("/v1/queue/items/" + item + "/heartbeat", { ...held, lease_seconds: 30 });  // without it a beat renews for 300 s
    if (beat && beat.status === 200) log("heartbeat", { item, epoch: held.lease_epoch });
    lost = !!beat && beat.status === 409;
  }
  if (lost) { log("lease_lost", { item, epoch: held.lease_epoch }); continue; }
  const done = await until("/v1/queue/items/" + item + "/complete", { ...held, operation_id: "done-" + item + "-" + held.lease_epoch });
  log(done.status === 200 ? "completed" : "lease_lost", { item, epoch: held.lease_epoch, status: done.status });
}
"""


def cluster_drill(tmp, resources, jobs, budget):
    limits = dict(LIMITS, write_downtime_seconds=budget)
    print(json.dumps(dict(scope="kind", jobs=jobs, limits=limits)), flush=True)
    run_id = secrets.token_hex(3)
    env = dict(PATH=os.environ["PATH"], HOME=str(tmp), TMPDIR=str(tmp), LC_ALL="C")
    for name in ("DOCKER_HOST", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"):
        if os.environ.get(name):
            env[name] = os.environ[name]
    hidden = []  # every secret of the run, never printed

    def redact(text):
        for value in hidden:
            text = text.replace(value, "[redacted]")
        return text

    def run(*args, timeout=180, data=None, out=None, optional=False):
        result = subprocess.run(args, env=env, cwd=ROOT, timeout=timeout, input=data,
                                stdin=subprocess.DEVNULL if data is None else None,
                                stdout=out or subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode:
            if optional:
                return None
            lines = redact(result.stderr.decode(errors="replace")).strip().splitlines()
            raise RuntimeError(f"{args[0]} {args[1]} failed: " + " | ".join(lines[-4:])[:600])
        return "" if out else result.stdout.decode(errors="replace").strip()

    # The Hub image, built from deploy/hub/Dockerfile. A build behind a proxy on this machine needs the host network, and a
    # proxy that re-signs TLS needs its certificate in the build image (the Dockerfile itself is not changed).
    image, build = f"loki-hub-drill:{run_id}", ["docker", "build", "-q", "-f", "deploy/hub/Dockerfile"]
    proxy = env.get("HTTPS_PROXY") or env.get("https_proxy") or ""
    if "127.0.0.1" in proxy or "localhost" in proxy:
        build += ["--network", "host", "--build-arg", "HTTPS_PROXY", "--build-arg", "HTTP_PROXY", "--build-arg", "NO_PROXY"]
    ca = os.environ.get("NODE_EXTRA_CA_CERTS") or os.environ.get("SSL_CERT_FILE")
    if proxy and ca and Path(ca).is_file():
        context = tmp / "ca"
        context.mkdir()
        shutil.copyfile(ca, context / "ca.crt")
        (context / "Dockerfile").write_text("FROM oven/bun:1.4.2\nCOPY ca.crt /drill-ca.crt\nENV NODE_EXTRA_CA_CERTS=/drill-ca.crt\n")
        wrapped = f"loki-hub-drill-ca:{run_id}"
        resources.callback(run, "docker", "rmi", "-f", wrapped, optional=True)
        run("docker", "build", "-q", "-t", wrapped, str(context), timeout=900)
        build += ["--build-context", "oven/bun:1.4.2=docker-image://" + wrapped]
    resources.callback(run, "docker", "rmi", "-f", image, optional=True)
    run(*build, "-t", image, ".", timeout=900)
    if run("docker", "image", "inspect", "postgres:16", optional=True) is None:
        run("docker", "pull", "-q", "postgres:16", timeout=900)
    archive = str(tmp / "images.tar")
    run("docker", "save", "--platform", "linux/amd64" if os.uname().machine == "x86_64" else "linux/arm64",
        "-o", archive, image, "postgres:16", timeout=900)

    # A host without CAP_SYS_RESOURCE cannot lower a process's out of memory score, and then no pod starts unless containerd is told not to.
    config = "kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\n"
    if subprocess.run(["sh", "-c", "echo -998 > /proc/self/oom_score_adj"], stderr=subprocess.DEVNULL).returncode:
        config += ('containerdConfigPatches:\n- |-\n  [plugins."io.containerd.grpc.v1.cri"]\n    restrict_oom_score_adj = true\n'
                   '  [plugins."io.containerd.cri.v1.runtime"]\n    restrict_oom_score_adj = true\n'
                   'kubeadmConfigPatches:\n- |\n  kind: KubeProxyConfiguration\n  conntrack:\n    maxPerCore: 0\n    min: 0\n')

    class Cluster:
        def __init__(self, role, nodes):
            self.name = f"loki-drill-{run_id}-{role}"
            self.kubeconfig = str(tmp / (role + ".kubeconfig"))
            self.password, self.token = secrets.token_hex(24), secrets.token_hex(32)
            hidden.extend([self.password, self.token])
            (tmp / (role + ".yaml")).write_text(config + "nodes:\n- role: control-plane\n" + "- role: worker\n" * nodes)
            resources.callback(run, "kind", "delete", "cluster", "--name", self.name, "--kubeconfig", self.kubeconfig, optional=True)
            run("kind", "create", "cluster", "--name", self.name, "--kubeconfig", self.kubeconfig,
                "--config", str(tmp / (role + ".yaml")), "--wait", "180s", timeout=900)
            run("kind", "load", "image-archive", archive, "--name", self.name, timeout=900)
            self.nodes = [n for n in run("kind", "get", "nodes", "--name", self.name).split() if "worker" in n]

        def kube(self, *args, **kwargs):
            return run("kubectl", "--kubeconfig", self.kubeconfig, *args, **kwargs)

        def apply(self, *objects):
            self.kube("apply", "-f", "-", data=json.dumps(dict(apiVersion="v1", kind="List", items=objects)).encode())

        def secret(self, name, **values):
            self.apply(dict(apiVersion="v1", kind="Secret", metadata=dict(name=name), stringData=values))

        def pods(self, selector):
            return json.loads(self.kube("get", "pods", "-l", selector, "-o", "json"))["items"]

        def forward(self, target, port):
            log = tmp / f"{self.name}-{target.replace('/', '-')}-{time.monotonic_ns()}.log"
            with log.open("wb") as f:
                proc = subprocess.Popen(["kubectl", "--kubeconfig", self.kubeconfig, "port-forward", "--address", HOST, target, f":{port}"],
                                        env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT)
            resources.callback(stop, proc)
            found = lambda: re.search(r"127\.0\.0\.1:(\d+) ->", log.read_text(errors="replace"))
            until(lambda: proc.poll() is not None or found(), "port forward to " + target, 30)
            require(found(), "port forward failed to " + target)
            return int(found()[1])

        def database(self, name, node, role, command=None):
            container = dict(name="postgres", image="postgres:16", imagePullPolicy="Never", ports=[dict(containerPort=5432)],
                             env=[dict(name=k, value=v) for k, v in (("POSTGRES_USER", "drill"), ("POSTGRES_DB", "postgres"),
                                                                     ("PGDATA", "/var/lib/postgresql/data/pg"))]
                             + [dict(name=k, valueFrom=dict(secretKeyRef=dict(name="pg", key="password"))) for k in ("POSTGRES_PASSWORD", "PGPASSWORD")],
                             readinessProbe=dict(exec=dict(command=["pg_isready", "-h", "127.0.0.1", "-U", "drill", "-d", "postgres"]), periodSeconds=1))
            if command:
                container.update(command=["bash", "-c", command], securityContext=dict(runAsUser=999, runAsGroup=999))
            self.apply(dict(apiVersion="v1", kind="Pod", metadata=dict(name=name, labels=dict(app="pg", role=role)),
                            spec=dict(nodeName=node, restartPolicy="Never", containers=[container],
                                      securityContext=dict(fsGroup=999), volumes=[])))
            self.kube("wait", "--for=condition=Ready", "pod/" + name, "--timeout=180s", timeout=200)

        def sql(self, pod, query, **kwargs):
            return self.kube("exec", pod, "--", "psql", "-h", "127.0.0.1", "-U", "drill", "-d", "postgres",
                             "-XwqAt", "-v", "ON_ERROR_STOP=1", "-c", query, **kwargs)

        def snapshot(self, pod):
            def rows(table):
                return json.loads(self.sql(pod, f"select coalesce(json_agg(t order by id), '[]') from {table} t"))
            return rows("queue_items"), rows("actions")

        def writer_service(self):
            self.secret("pg", password=self.password)
            self.apply(dict(apiVersion="v1", kind="Service", metadata=dict(name="pg-writer"),
                            spec=dict(selector=dict(app="pg", role="writer"), ports=[dict(port=5432)])))
            self.secret("hub-db", LOKI_CONTROL_DB=f"postgres://drill:{self.password}@pg-writer:5432/postgres")
            self.secret("hub-auth", LOKI_CONTROL_TOKEN=self.token)

        def install_hubs(self, nodes):
            """Two Hubs, one on each named node, from the chart this repository ships."""
            values = dict(image=dict(repository=image.split(":")[0], tag=run_id, pullPolicy="Never"), replicas=2,
                          database=dict(existingSecret="hub-db"), controlToken=dict(existingSecret="hub-auth"),
                          tenancy=True, queue=True, persistence=dict(enabled=False),
                          affinity=dict(nodeAffinity=dict(requiredDuringSchedulingIgnoredDuringExecution=dict(nodeSelectorTerms=[dict(
                              matchExpressions=[dict(key="kubernetes.io/hostname", operator="In", values=nodes)])])),
                              podAntiAffinity=dict(preferredDuringSchedulingIgnoredDuringExecution=[dict(weight=100, podAffinityTerm=dict(
                                  topologyKey="kubernetes.io/hostname",
                                  labelSelector=dict(matchLabels={"app.kubernetes.io/instance": "hub"})))])))
            (tmp / "values.json").write_text(json.dumps(values))
            run("helm", "upgrade", "--install", "hub", "deploy/helm/control-plane", "--kubeconfig", self.kubeconfig,
                "-f", str(tmp / "values.json"), "--wait", "--timeout", "180s", timeout=200)
            pods = self.pods("app.kubernetes.io/instance=hub")
            require(sorted(p["spec"]["nodeName"] for p in pods) == sorted(nodes), "the two Hubs are not on separate nodes")
            return {p["spec"]["nodeName"]: p["metadata"]["name"] for p in pods}

        def client(self, name, node, settings, secret_value):
            self.secret(name, TOKEN=secret_value)
            self.apply(dict(apiVersion="v1", kind="Pod", metadata=dict(name=name, labels=dict(app="drill-client")),
                            spec=dict(nodeName=node, terminationGracePeriodSeconds=0, automountServiceAccountToken=False,
                                      containers=[dict(name="client", image=image, imagePullPolicy="Never",
                                                       command=["bun", "/drill/client.mjs"],
                                                       env=[dict(name=k, value=str(v)) for k, v in settings.items()]
                                                       + [dict(name="TOKEN", valueFrom=dict(secretKeyRef=dict(name=name, key="TOKEN")))],
                                                       volumeMounts=[dict(name="drill", mountPath="/drill")])],
                                      volumes=[dict(name="drill", configMap=dict(name="drill-client"))])))

        def url(self, port):
            return f"postgres://drill:{self.password}@{HOST}:{port}/postgres"

        def regions(self, hub, url_port, names, producer):
            """Enrol one worker per name in the region it is named after, then start the client pods."""
            workers = store(env, self.url(url_port), """
              try { createOrg(db, {id:"demo"}); addProjectRepos(db, {orgId:"demo",repos:""" + json.dumps(REPOS) + """}); } catch (e) { if (!/exist|unique|duplicate/i.test(String(e))) throw e; }
              console.log(JSON.stringify(""" + json.dumps(names) + """.map(name => createToken(db,{orgId:"demo",role:"worker",name}))));
            """)
            self.owner(hub, "/v1/queue/settings", dict(org="demo", regions=placement(workers)))
            self.apply(dict(apiVersion="v1", kind="ConfigMap", metadata=dict(name="drill-client"), data={"client.mjs": CLIENT}))
            places = dict(west=self.nodes_for["west"], east=self.nodes_for["east"])
            for worker in workers:
                region, slot = worker["name"].split("-")[:2]
                self.client(worker["name"], places[region], dict(ROLE="work", REPOS=f"demo/{region}-{slot}", NAME=worker["name"]), worker["token"])
            if producer:
                self.client("producer", places["west"], dict(ROLE="produce", JOBS=producer, REPOS=",".join(REPOS)), self.token)
            return workers

        def owner(self, hub_port, path, body=None, auth=None):
            conn = http.client.HTTPConnection(HOST, hub_port, timeout=15)
            try:
                conn.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body),
                             {"Authorization": "Bearer " + (auth or self.token), "Content-Type": "application/json"})
                response = conn.getresponse()
                answer = response.read()
                require(response.status in (200, 201), f"{path} returned {response.status}")
                return json.loads(answer)
            finally:
                conn.close()

        def events(self, names):
            found = []
            for name in names:
                for line in self.kube("logs", name).splitlines():
                    if line.startswith('{"t":'):
                        found.append(dict(json.loads(line), by=name))
            return sorted(found, key=lambda e: e["t"])

    def placement(workers):
        return [dict(region=r, repos=[repo for repo in REPOS if repo.startswith("demo/" + r)],
                     workers=[w["id"] for w in workers if w["name"].startswith(r)]) for r in ("west", "east")]

    def states(rows):
        return dict(sorted(Counter(r["state"] for r in rows).items()))

    def completions(audit):
        return Counter(a["target"] for a in audit if a["kind"] == "queue.complete")

    names = ["west-1", "west-2", "east-1", "east-2"]
    a = Cluster("a", 3)
    data_node, west_node, east_node = a.nodes
    a.nodes_for = dict(west=west_node, east=east_node)
    def evidence(cluster, kind, *_):
        """Printed only when the run fails, before the clusters are removed."""
        if kind is None:
            return
        print(cluster.kube("get", "pods", "-o", "wide", optional=True), file=sys.stderr)
        for pod in (cluster.kube("get", "pods", "-o", "name", optional=True) or "").split():
            tail = cluster.kube("logs", pod, "--tail=8", optional=True)
            print(f"--- {cluster.name} {pod}\n{redact(tail or '')}", file=sys.stderr)

    resources.push(functools.partial(evidence, a))
    a.writer_service()
    # The writer and one Hub share a node, which is the node that is lost. Its synchronous standby is on another.
    a.database("pg-primary", data_node, "writer")
    a.kube("exec", "pg-primary", "--", "bash", "-c",
           'echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"')
    a.sql("pg-primary", "select pg_reload_conf()")
    a.database("pg-standby", east_node, "standby", command=(
        'until pg_basebackup -d "host=pg-writer user=drill application_name=drill_replica" -D "$PGDATA" -R -X stream -c fast; '
        'do rm -rf "$PGDATA"; sleep 1; done; chmod 700 "$PGDATA"; exec postgres -D "$PGDATA"'))
    for query in ("alter system set synchronous_commit = 'remote_apply'",
                  "alter system set synchronous_standby_names = 'FIRST 1 (drill_replica)'", "select pg_reload_conf()"):
        a.sql("pg-primary", query)
    until(lambda: a.sql("pg-primary", "select sync_state from pg_stat_replication where application_name='drill_replica'") == "sync",
          "synchronous standby", 60)
    hubs = a.install_hubs([data_node, east_node])
    survivor = hubs[east_node]
    hub_port = a.forward("pod/" + survivor, 47821)
    pg_port = a.forward("pod/pg-primary", 5432)
    a.regions(hub_port, pg_port, names, jobs)
    clients = [*names, "producer"]
    a.kube("wait", "--for=condition=Ready", "pod", "-l", "app=drill-client", "--timeout=120s", timeout=140)
    leased = lambda pod: int(a.sql(pod, "select count(*) from queue_items where state='leased' and lease_expires_at::timestamptz > clock_timestamp()"))
    done = lambda pod: int(a.sql(pod, "select count(*) from queue_items where state='done'"))
    until(lambda: done("pg-primary") >= min(8, jobs // 4) and leased("pg-primary") >= 3, "active leases", 180)
    active = leased("pg-primary")
    require(active >= 1, "no lease was active at the interruption")

    # Lose the node: its Hub and the writer stop at once, with no chance to say goodbye.
    lost_at = time.time()
    run("docker", "kill", data_node)
    require(run("docker", "inspect", "-f", "{{.State.Running}}", data_node) == "false", "the lost node is still running")
    # The operator's step: promote the standby, then point the writer address at it. The product elects nothing.
    require(a.sql("pg-standby", "select pg_promote(true,30)") == "t", "promotion failed")
    a.sql("pg-standby", "alter system set synchronous_standby_names = ''")
    a.sql("pg-standby", "select pg_reload_conf()")
    a.kube("label", "pod", "pg-standby", "role=writer", "--overwrite")
    promoted = time.time() - lost_at

    def acked_after(moment):
        return [e for e in a.events(clients) if e["t"] > moment and e["e"] in ("queued", "leased", "heartbeat", "completed")]
    until(lambda: acked_after(lost_at + promoted), "an acknowledged write after the interruption", budget + 120)
    mark = done("pg-standby")
    until(lambda: done("pg-standby") >= mark + 3 and leased("pg-standby") >= 1, "work under way again", 240)

    # Back up while work is under way, and load it into a second installation that shares nothing with the first.
    restore_started = time.time()
    b = Cluster("b", 2)
    b.nodes_for = dict(west=b.nodes[0], east=b.nodes[1])
    resources.push(functools.partial(evidence, b))
    b.writer_service()
    b.database("pg-restored", b.nodes[0], "writer")
    backup_at = time.time()
    active_at_backup = leased("pg-standby")
    dump = tmp / "hub.dump"
    with dump.open("wb") as f:
        a.kube("exec", "pg-standby", "--", "pg_dump", "-h", "127.0.0.1", "-U", "drill", "-d", "postgres", "-Fc", out=f, timeout=300)
    b.kube("exec", "-i", "pg-restored", "--", "pg_restore", "-h", "127.0.0.1", "-U", "drill", "-d", "postgres",
           "--exit-on-error", data=dump.read_bytes(), timeout=300)
    loaded_items, loaded_audit = b.snapshot("pg-restored")
    for repo in REPOS:  # otherwise a refused lease or a drained queue in the copy would prove nothing
        require(any(r["repo"] == repo and r["state"] == "queued" for r in loaded_items), "the dump holds no queued work in " + repo)
    require(any(r["state"] == "leased" for r in loaded_items), "the dump holds no active lease")
    restored_pg = b.forward("pod/pg-restored", 5432)
    said = subprocess.run(["bun", "--no-install", "--no-env-file", "loki-ts/src/cli.ts", "control", "restore", "--loaded"],
                          env=dict(env, BUN_INSTALL_AUTO="disable", LOKI_CONTROL_DB=b.url(restored_pg),
                                   LOKI_NO_UPDATE_CHECK="1", DO_NOT_TRACK="1", LOKI_TELEMETRY_DISABLED="1"),
                          cwd=ROOT, timeout=120, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    require(said.returncode == 0, "loki control restore --loaded failed: " + (said.stderr or said.stdout)[-300:])
    lift = re.search(r"--lift (\S+)", said.stdout)
    require(lift, "the restore named no stop to lift")
    restored_hubs = b.install_hubs(b.nodes)
    restore_seconds = time.time() - restore_started  # nothing standing, to two ready Hubs holding the dump
    restored_port = b.forward("pod/" + restored_hubs[b.nodes[0]], 47821)

    # The first installation carries on to the end of its queue.
    until(lambda: any(e["e"] == "produced" for e in a.events(["producer"])), "the producer to finish", 600)
    until(lambda: a.sql("pg-standby", "select count(*) from queue_items where state in ('queued','leased') and held_cause is null") == "0",
          "the first installation to drain", 600)
    events = a.events(clients)
    items, audit = a.snapshot("pg-standby")
    require(len(items) == jobs and not any(e["e"] == "refused" for e in events), "not every job was queued")

    # Downtime: the longest stretch with no acknowledged write that ends after the loss.
    def gap(who):
        acks = [e["t"] for e in events if e["e"] in ("queued", "leased", "heartbeat", "completed") and e["by"] in who]
        return max(b_ - a_ for a_, b_ in zip(acks, acks[1:]) if b_ > lost_at)
    first_write = gap(clients)
    downtime = max(gap([name]) for name in clients)
    errors = [e["t"] for e in events if e["e"] == "error" and e["t"] > lost_at]

    def missing(rows, history, before):
        """Writes a client was told had happened, before `before`, that these records do not hold."""
        held = {r["id"] for r in rows}
        who = lambda kind, actor: None if kind == "queue.enqueue" else actor
        kept = Counter((h["target"], h["kind"], who(h["kind"], h["actor"])) for h in history)
        kinds = dict(queued="queue.enqueue", leased="queue.lease", completed="queue.complete")
        told = Counter((e["item"], kinds[e["e"]], who(kinds[e["e"]], f"service:{e['by']}@demo"))
                       for e in events if e["e"] in kinds and e["t"] < before)
        return [key for key, count in told.items() for _ in range(count - (kept[key] if key[0] in held else 0))]

    acked = [e for e in events if e["e"] in ("queued", "leased", "completed")]
    lost_writes = missing(items, audit, float("inf"))
    refs = Counter(r["ref"] for r in items)
    finished = completions(audit)
    said_done = Counter(e["item"] for e in events if e["e"] == "completed")
    produced = {e["ref"] for e in events if e["e"] == "queued"}
    lost_jobs = len(produced - set(refs)) + sum(1 for r in items if r["state"] != "done" and r["held_cause"] is None)
    require(all(finished[r["id"]] == 1 for r in items if r["state"] == "done"), "a finished job without exactly one completion record")
    require(all(r["held_cause"] is None for r in items), "a job is held in the first installation")
    repeated = sum(1 for r in items if r["lease_epoch"] > 1)

    # The restored copy, before anyone touches it: same records, nothing signed in, nothing starting by itself.
    now_items, now_audit = b.snapshot("pg-restored")
    live = {r["id"]: r for r in audit}
    require(all(live.get(r["id"]) == r for r in loaded_audit), "the restored audit history differs from the original")
    require(now_items == loaded_items and all(r in now_audit for r in loaded_audit),
            "restore --loaded changed the jobs or the history it was given")
    missing_in_copy = missing(loaded_items, loaded_audit, backup_at)
    after_backup = len([e for e in acked if e["t"] >= backup_at]) 
    old = a.kube("get", "secret", "west-1", "-o", "jsonpath={.data.TOKEN}")
    try:
        b.owner(restored_port, "/v1/queue/lease", dict(owner="west-1", repo=REPOS[0]), auth=base64.b64decode(old).decode())
        old_token = "accepted"
    except RuntimeError as exc:
        old_token = str(exc).split()[-1]
    require(old_token == "401", "a worker token of the copy was not refused: " + old_token)
    probes = store(env, b.url(restored_pg),
                   'console.log(JSON.stringify(["west","east"].map(r => createToken(db,{orgId:"demo",role:"worker",name:r+"-probe"}))));')
    b.owner(restored_port, "/v1/queue/settings", dict(org="demo", regions=placement(probes)))
    def probe(repo):
        worker = probes[0] if repo.startswith("demo/west") else probes[1]
        return worker, b.owner(restored_port, "/v1/queue/lease", dict(owner=worker["name"], repo=repo), auth=worker["token"])
    # A lease copied while live would refuse a second one by itself, so wait for every copied lease to lapse: then only the stop holds the queue.
    until(lambda: b.sql("pg-restored", "select count(*) from queue_items where state='leased' and "
                        "lease_expires_at::timestamptz > clock_timestamp()") == "0", "the copied leases to lapse", 90)
    early_leases = sum(int(bool(probe(repo)[1].get("item"))) for repo in REPOS)

    # A person lifts the stop and enrols new regional workers, as restore --loaded says to.
    b.owner(restored_port, "/v1/stop/" + lift[1] + "/lift", {})
    worker, work = probe(REPOS[0])  # the same request, now answered: the refusals above were the stop and nothing else
    require(work.get("item"), "the restored installation leases nothing after the stop is lifted")
    probed = work["item"]["id"]
    b.owner(restored_port, f"/v1/queue/items/{probed}/complete",
            dict(lease_token=work["lease_token"], lease_epoch=work["lease_epoch"]), auth=worker["token"])
    b.regions(restored_port, restored_pg, [n + "-restored" for n in names], None)
    b.kube("wait", "--for=condition=Ready", "pod", "-l", "app=drill-client", "--timeout=120s", timeout=140)
    until(lambda: b.sql("pg-restored", "select count(*) from queue_items where state in ('queued','leased') and held_cause is null") == "0",
          "the restored installation to drain", 600)
    final_items, final_audit = b.snapshot("pg-restored")
    finished_b = completions(final_audit)
    require({r["id"] for r in final_items} == {r["id"] for r in loaded_items}, "the restored installation lost or gained jobs")
    require(all(r["state"] == "done" for r in final_items), "a restored job did not finish")  # held, failed or cancelled is not a drained queue
    require(all(finished_b[r["id"]] == 1 for r in final_items if r["state"] == "done"), "a restored job without exactly one completion record")
    ran_again = {e["item"] for e in b.events([n + "-restored" for n in names]) if e["e"] == "completed"} | {probed}

    result = dict(
        scope="kind", jobs=len(items), active_leases_at_loss=active, active_leases_at_backup=active_at_backup,
        promote_seconds=round(promoted, 1), write_downtime_seconds=round(downtime, 1), first_write_after_loss_gap_seconds=round(first_write, 1),
        errors_seen_after_loss=len(errors), last_error_seconds=round(max(errors) - lost_at, 1) if errors else 0.0,
        restore_seconds=round(restore_seconds, 1), acknowledged_writes=len(acked), acknowledged_writes_lost=len(lost_writes),
        lost_jobs=lost_jobs, duplicate_jobs=sum(n - 1 for n in refs.values()),
        duplicate_completions=sum(n - 1 for n in finished.values()) + sum(n - 1 for n in finished_b.values())
        + sum(n - 1 for n in said_done.values()),
        jobs_leased_again=repeated, restored_jobs_leased_again=sum(1 for r in final_items if r["lease_epoch"] > 1),
        audit_rows=len(audit),
        copy_jobs=len(loaded_items), copy_audit_rows=len(loaded_audit), copy_states=states(loaded_items), copy_queued=states(loaded_items).get("queued", 0),
        missing_in_copy_from_before_backup=len(missing_in_copy), acknowledged_after_backup_started=after_backup,
        leases_before_stop_lifted=early_leases, final_states=states(items), restored_final_states=states(final_items),
        finished_in_both_installations=len(ran_again & set(finished)),
    )
    checked = dict(write_downtime_seconds=result["write_downtime_seconds"], restore_seconds=result["restore_seconds"],
                   acknowledged_writes_lost=result["acknowledged_writes_lost"] + len(missing_in_copy),
                   lost_jobs=lost_jobs, duplicate_jobs=result["duplicate_jobs"],
                   duplicate_completions=result["duplicate_completions"], leases_before_stop_lifted=early_leases)
    print(json.dumps(result), flush=True)
    print(f"\nOur own rehearsal on kind, one machine, synthetic jobs, not a customer's. Sample: 1 run, {len(items)} jobs.")
    print(f"{'measured':<36}{'value':>10}{'limit':>8}  verdict")
    for key, limit in limits.items():
        print(f"{key:<36}{checked[key]:>10}{limit:>8}  {'PASS' if checked[key] <= limit else 'FAIL'}")
    for key in ("active_leases_at_loss", "promote_seconds", "first_write_after_loss_gap_seconds", "errors_seen_after_loss", "last_error_seconds", "acknowledged_writes",
                "audit_rows", "active_leases_at_backup", "copy_jobs", "copy_queued", "copy_audit_rows",
                "jobs_leased_again", "restored_jobs_leased_again", "acknowledged_after_backup_started",
                "finished_in_both_installations"):
        print(f"{key:<36}{result[key]:>10}{'-':>8}  reported")
    require(all(checked[k] <= v for k, v in limits.items()), "over a limit set before the run")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--jobs", type=int, help="default 32 on loopback, 120 with --kind")
    parser.add_argument("--recovery-seconds", type=int, help="default 15 on loopback, 120 with --kind")
    parser.add_argument("--audit-file", type=Path, help="write a new sanitized regional assignment audit")
    parser.add_argument("--kind", action="store_true", help="two kind clusters, the shipped Hub image and chart, a lost node")
    args = parser.parse_args()
    if args.recovery_seconds is None:
        args.recovery_seconds = LIMITS["write_downtime_seconds"] if args.kind else 15
    if args.jobs is None:
        args.jobs = 120 if args.kind else 32
    if not 5 <= args.jobs <= 500 or not 1 <= args.recovery_seconds <= 120:
        parser.error("expected 5 to 500 jobs and 1 to 120 recovery seconds")
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    if args.kind:
        if args.audit_file:
            parser.error("--audit-file is for the loopback drill")
        for exe in ("bun", "docker", "kind", "kubectl", "helm"):
            require(shutil.which(exe), "missing local executable " + exe)
        with tempfile.TemporaryDirectory(prefix="hub-kind-") as tmp, contextlib.ExitStack() as resources:
            cluster_drill(Path(tmp), resources, args.jobs, args.recovery_seconds)
        return
    for exe in ("bun", "postgres", "initdb", "psql", "pg_basebackup", "pg_dump", "pg_restore"):
        require(shutil.which(exe), "missing local executable " + exe)
    require(SERVER.is_file() and SERVER.with_name("pg-worker.js").is_file(), "build the Hub server first")
    with tempfile.TemporaryDirectory(prefix="hub-") as tmp, contextlib.ExitStack() as resources:
        result = exercise(Path(tmp), resources, args.jobs, args.recovery_seconds, args.audit_file)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired,
            http.client.HTTPException) as exc:
        print("exercise:", exc, file=sys.stderr)
        sys.exit(1)
