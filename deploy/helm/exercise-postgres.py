"""Local branch of exercise.sh. Only this drill owns a disposable primary, replica and writer endpoint."""
import argparse
from collections import Counter
import concurrent.futures
import contextlib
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


def exercise(tmp, resources, jobs, budget):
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

    def workers(port):
        # Bootstrap a disposable tenant through the Hub's own store functions.
        script = """
          import {openDb} from "./src/db/migrate.ts";
          import {createOrg, addProjectRepos, createToken} from "./src/db/tenancy.ts";
          const {db,sqlite} = openDb(process.env.LOKI_CONTROL_DB);
          createOrg(db, {id:"demo"});
          addProjectRepos(db, {orgId:"demo",repos:["demo/long","demo/short"]});
          const enroll = name => createToken(db,{orgId:"demo",role:"worker",name});
          console.log(JSON.stringify(["west","east","peer"].map(enroll)));
          sqlite.close();
        """
        result = subprocess.run(["bun", "--no-install", "--no-env-file", "-e", script], timeout=20,
                                env=dict(env, LOKI_CONTROL_DB=database_url(port), BUN_INSTALL_AUTO="disable"),
                                cwd=SERVER.parents[1], capture_output=True, text=True)
        require(result.returncode == 0, "worker setup failed")
        return json.loads(result.stdout)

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
        return rows("queue_items"), rows("actions", "where kind like 'queue.%'")

    def enqueue(address, repo, number, **options):
        result = request(address, "/v1/queue/items", dict(kind="start", ref=f"{repo}#{number}",
                         repo=repo, **options), (200, 201))
        return result["item"]["id"]

    def lease(address, repo, owner, duration=60, worker=None, **options):
        return request(address, "/v1/queue/lease", dict(repo=repo, owner=owner,
                       lease_seconds=duration, **options), auth_token=worker["token"] if worker else token)

    def action(address, assigned, suffix, expected=(200,), worker=None, **extra):
        data = dict(lease_token=assigned["lease_token"], lease_epoch=assigned["lease_epoch"], **extra)
        return request(address, "/v1/queue/items/" + assigned["item"]["id"] + "/" + suffix, data, expected,
                       worker["token"] if worker else token)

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
    request(first, "/v1/queue/settings", dict(org="demo", regions=[
        dict(region="west", repos=["demo/long"], workers=[west["id"]]),
        dict(region="east", repos=["demo/short"], workers=[east["id"], peer["id"]])]))
    long_id = enqueue(first, "demo/long", 1)
    long = lease(first, "demo/long", "west", 3600, worker=west)
    second, survivor = hub("second", port)
    require(request(second, "/v1/queue/items/" + long_id)["item"]["lease_expires_at"] ==
            long["lease_expires_at"], "joining Hub changed an existing deadline")
    backlog = {enqueue(second if n % 2 else first, "demo/backlog", n) for n in range(1, jobs - 2)}
    short_id = enqueue(first, "demo/short", 2)
    held_id = enqueue(second, "demo/order", 3, request={"provider_operation_id": "order-3"})
    operation = lease(first, "demo/order", "west", 3, can=["provider_operation"])
    receipt = "drill-lease-0000001"
    short = lease(first, "demo/short", "east", 3, worker=east, operation_id=receipt)
    require(operation["item"]["id"] == held_id and short["item"]["id"] == short_id, "missing active work")
    original = snapshot(writer)
    ids = backlog | {long_id, short_id, held_id}
    require(len(ids) == jobs and {r["id"] for r in original[0]} == ids, "missing initial jobs")
    require(sum(a["kind"] == "queue.lease_receipt" for a in original[1]) == 1, "missing lease receipt")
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
    require(lease(second, "demo/long", "competitor", worker=west)["item"] is None,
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
    until(lambda: sql(replica, "select count(*) from queue_items where state='leased' and "
                      "lease_expires_at::timestamptz <= clock_timestamp()") == "2", "original lease expiry")
    replay = request(replacement, "/v1/queue/lease", dict(owner="east", repo="demo/short",
                     lease_seconds=3, operation_id=receipt), (409,), east["token"])
    require(replay.get("code") == "lease_ack_lost", "old assignment was replayed")
    require(lease(second, "demo/short", "east", worker=west)["item"] is None,
            "wrong region acquired expired work")
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        contenders = [(worker, pool.submit(lease, address, "demo/short", worker["id"], worker=worker))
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
    require(lease(second, "demo/order", "east", can=["provider_operation"])["item"] is None,
            "uncertain operation reissued")
    require(action(second, operation, "complete", (409,)).get("code") == "lease_lost",
            "expired operation accepted")

    def drain(address, worker):
        done = []
        while len(done) <= jobs:
            work = lease(address, "demo/backlog", worker)
            if not work["item"]:
                return done
            action(address, work, "complete")
            done.append(work["item"]["id"])
        raise RuntimeError("unbounded retries")

    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        left = pool.submit(drain, second, "east")
        right = pool.submit(drain, replacement, "north")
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
    require(sum(a["kind"] == "queue.finish_receipt" for a in final[1]) == 1, "completion receipt count")

    restore_started = time.monotonic()
    run("pg_dump", "-w", "-Fc", "-f", "archive", port=replica)
    initialize("restored")
    restored, _ = postgres("restored")
    run("pg_restore", "-w", "--exit-on-error", "-d", "postgres", "archive", port=restored)
    recovered, _ = hub("recovered", restored)
    require(snapshot(restored) == final, "isolated restore changed job or audit history")
    require(action(recovered, long, "complete", worker=west, operation_id=finished).get("replayed"),
            "restored completion receipt lost")
    require(request(recovered, "/v1/queue/lease", dict(owner="restore", can=["provider_operation"]))["item"]
            is None and snapshot(restored) == final, "restored job reissued or modified")
    return dict(scope="loopback", jobs=jobs, completed=len(completed), held=1, audit_rows=len(final[1]),
                lost_jobs=0, duplicate_completions=0, recovery_seconds=round(elapsed, 3),
                backup_restore_seconds=round(time.monotonic() - restore_started, 3),
                restored=True, promoted_writer="single", logical_regions=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--jobs", type=int, default=32)
    parser.add_argument("--recovery-seconds", type=int, default=15)
    args = parser.parse_args()
    if not 5 <= args.jobs <= 500 or not 1 <= args.recovery_seconds <= 120:
        parser.error("expected 5 to 500 jobs and 1 to 120 recovery seconds")
    for exe in ("bun", "postgres", "initdb", "psql", "pg_basebackup", "pg_dump", "pg_restore"):
        require(shutil.which(exe), "missing local executable " + exe)
    require(SERVER.is_file() and SERVER.with_name("pg-worker.js").is_file(), "build the Hub server first")
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    with tempfile.TemporaryDirectory(prefix="hub-") as tmp, contextlib.ExitStack() as resources:
        result = exercise(Path(tmp), resources, args.jobs, args.recovery_seconds)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired,
            http.client.HTTPException) as exc:
        print("exercise:", exc, file=sys.stderr)
        sys.exit(1)
