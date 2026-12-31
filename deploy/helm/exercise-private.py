#!/usr/bin/env python3
"""A private installation on a kind cluster of its own, with the chart's enterprise values. New file: no script owns a private install
under network enforcement (exercise-postgres.py is the database writer drill). Run it as: bash deploy/helm/exercise.sh --local-private

The Hub is installed with values-enterprise.yaml and two workers with values-worker-only.yaml and worker.privateServices, so a worker may
reach DNS and three Services in its namespace: a TLS gateway to the Hub, a git host and a model endpoint. The git host and the model are
stand-ins. A packet capture on the node, outside the product, records every connection a product pod opens and every name it asks for.
Everything is synthetic: no key, no live account, no paid call. The cluster, images, containers and files it made are removed at the end.
Needs docker, kind, kubectl, helm, bun, git and openssl. Exit: 0 every row passed, 1 one failed."""
import argparse
import base64
import contextlib
import hashlib
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHART = ROOT / "deploy/helm/autonomi"
HUB_NS, WORK_NS = "hub", "builders"
# The network plugin that enforces the chart's policies. kind's own needs nftables queue support, which not every kernel has, and without it
# it enforces nothing; Calico's iptables mode does not need it.
CALICO = "https://raw.githubusercontent.com/projectcalico/calico/v3.30.3/manifests/calico.yaml"
PRIVATE = dict(hub="hub-proxy", git="git", model="model")  # worker.privateServices
SLOW = "REHEARSAL-SLOW"  # the model stand-in keeps a request with this word open, so the work is in progress when its person is removed
DB = "/home/loki/.loki/control/control.db"
DIR = "/home/loki/.loki/control"

# The three stand-ins of the worker namespace, one file: ROLE picks one. Each prints one JSON line per request it got.
GATEWAY = r'''
import json, os, socket, ssl, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
ROLE = os.environ["ROLE"]
def log(**row): print(json.dumps(dict(t=time.time(), role=ROLE, **row)), flush=True)
def tls():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/tls/tls.crt", "/tls/tls.key")
    return context

def hub():  # TLS in, plain TCP to the Hub Service. What is inside is not read.
    target = os.environ["HUB"], 47821
    listener = socket.create_server(("0.0.0.0", 443), backlog=64)
    context = tls()
    def pump(a, b):
        try:
            while data := a.recv(65536):
                b.sendall(data)
        except OSError:
            pass
        for s in (a, b):
            with __import__("contextlib").suppress(OSError):
                s.shutdown(socket.SHUT_RDWR)
    def one(client, peer):
        try:
            client = context.wrap_socket(client, server_side=True)
            upstream = socket.create_connection(target, timeout=10)
            upstream.settimeout(None)
        except OSError as error:
            log(peer=peer, failed=type(error).__name__)
            return client.close()
        log(peer=peer)
        threading.Thread(target=pump, args=(upstream, client), daemon=True).start()
        pump(client, upstream)
    while True:
        client, address = listener.accept()
        threading.Thread(target=one, args=(client, address[0]), daemon=True).start()

class Base(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def body(self):
        if self.headers.get("transfer-encoding", "").lower() == "chunked":
            data = b""
            while size := int(self.rfile.readline().split(b";")[0], 16):
                data += self.rfile.read(size); self.rfile.readline()
            self.rfile.readline()
            return data
        return self.rfile.read(int(self.headers.get("content-length") or 0))
    def reply(self, status, data=b"", kind="application/json", extra=()):
        self.send_response(status)
        for k, v in (("content-type", kind), ("content-length", str(len(data))), *extra):
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

class Git(Base):  # git's own smart HTTP program over bare repositories made at start
    def do_GET(self): self.serve()
    def do_POST(self): self.serve()
    def serve(self):
        path, _, query = self.path.partition("?")
        data = self.body()
        log(peer=self.client_address[0], method=self.command, path=path, key=bool(self.headers.get("authorization")))
        if not self.headers.get("authorization"):
            return self.reply(401, extra=[("www-authenticate", 'Basic realm="git"')])
        if path == "/api/v3/user":  # who the worker's credential is, for the run's commit identity
            return self.reply(200, b'{"login":"drill-worker","id":1}')
        if path.startswith("/api/"):
            return self.reply(404, b'{"message":"Not Found"}')
        env = dict(PATH=os.environ["PATH"], HOME="/tmp", GIT_PROJECT_ROOT="/tmp/repos", GIT_HTTP_EXPORT_ALL="1", PATH_INFO=path,
                   QUERY_STRING=query, REQUEST_METHOD=self.command, REMOTE_USER="drill", CONTENT_LENGTH=str(len(data)),
                   CONTENT_TYPE=self.headers.get("content-type", ""), HTTP_CONTENT_ENCODING=self.headers.get("content-encoding", ""),
                   GIT_PROTOCOL=self.headers.get("git-protocol", ""))
        out = subprocess.run(["git", "http-backend"], input=data, env=env, capture_output=True, timeout=60).stdout
        head, _, payload = out.partition(b"\r\n\r\n")
        fields = dict(line.split(": ", 1) for line in head.decode().split("\r\n") if ": " in line)
        status = int(fields.pop("Status", "200").split()[0])
        self.send_response(status)
        for k, v in fields.items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

class Model(Base):  # the Messages API far enough for the CLI: a short text answer, or one held open
    def do_HEAD(self): self.reply(200)
    def do_GET(self):
        log(peer=self.client_address[0], method="GET", path=self.path)
        self.reply(404, b'{"type":"error","error":{"type":"not_found_error","message":"stand-in"}}')
    def do_POST(self):
        data = self.body()
        try: asked = json.loads(data)
        except ValueError: asked = {}
        text = data.decode(errors="replace")
        tags = sorted({w for w in ("REHEARSAL-SLOW", "asked-by-alice", "asked-by-bob") if w in text})
        log(peer=self.client_address[0], method="POST", path=self.path.split("?")[0], tags=tags)
        if "count_tokens" in self.path:
            return self.reply(200, b'{"input_tokens":1}')
        if "/v1/messages" not in self.path:
            return self.reply(404)
        message = dict(id="msg_drill", type="message", role="assistant", model=asked.get("model", "stand-in"), stop_reason=None,
                       stop_sequence=None, content=[], usage=dict(input_tokens=1, output_tokens=1))
        answer = "Synthetic answer from the rehearsal stand-in. Nothing to change."
        if not asked.get("stream"):
            return self.reply(200, json.dumps(dict(message, content=[dict(type="text", text=answer)], stop_reason="end_turn")).encode())
        self.send_response(200)
        for k, v in (("content-type", "text/event-stream"), ("connection", "close")):
            self.send_header(k, v)
        self.end_headers()
        def send(kind, **body):
            self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(type=kind, **body))}\n\n".encode()); self.wfile.flush()
        try:
            send("message_start", message=message)
            if "REHEARSAL-SLOW" in tags:
                for _ in range(450):
                    time.sleep(2); send("ping")
            send("content_block_start", index=0, content_block=dict(type="text", text=""))
            send("content_block_delta", index=0, delta=dict(type="text_delta", text=answer))
            send("content_block_stop", index=0)
            send("message_delta", delta=dict(stop_reason="end_turn", stop_sequence=None), usage=dict(output_tokens=8))
            send("message_stop")
        except OSError:
            log(peer=self.client_address[0], closed=tags)
        self.close_connection = True

def serve(handler, port, secure):
    server = ThreadingHTTPServer(("0.0.0.0", port), handler)
    if secure:
        server.socket = tls().wrap_socket(server.socket, server_side=True)
    server.serve_forever()

# every stand-in also listens on 8080, so a denied port has a listener behind it
if ROLE != "outside":
    threading.Thread(target=lambda: serve(Base, 8080, False), daemon=True).start()
if ROLE == "hub":
    hub()
elif ROLE == "git":
    env = dict(PATH=os.environ["PATH"], HOME="/tmp", GIT_AUTHOR_NAME="drill", GIT_AUTHOR_EMAIL="drill@example.invalid",
               GIT_COMMITTER_NAME="drill", GIT_COMMITTER_EMAIL="drill@example.invalid")
    for repo in os.environ["REPOS"].split(","):
        bare, work = f"/tmp/repos/{repo}.git", f"/tmp/work/{repo}"
        for args in (["init", "-q", "--bare", "-b", "main", bare], ["init", "-q", "-b", "main", work]):
            subprocess.run(["git", *args], env=env, check=True)
        open(work + "/README.md", "w").write("synthetic repository of the rehearsal\n")
        for args in (["add", "README.md"], ["commit", "-qm", "start"], ["push", "-q", bare, "main"]):
            subprocess.run(["git", "-C", work, *args], env=env, check=True)
    serve(Git, 443, True)
elif ROLE == "model":
    serve(Model, 443, True)
else:  # the world outside the cluster
    class Outside(Base):
        def do_GET(self):
            log(peer=self.client_address[0], path=self.path); self.reply(200, b"outside")
    serve(Outside, 80, False)
'''

# Runs on the node's network, outside every product pod: what each pod sends on its own link. A line per new (source, destination, port).
CAPTURE = r'''
import json, socket, struct, sys, time
s = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(0x0003))  # every protocol: only that also sees what goes out to a pod
s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 25)
seen = set()
s.settimeout(2)
def lost():  # packets the kernel dropped since it was last asked: a log with a gap says so
    dropped = struct.unpack("II", s.getsockopt(263, 6, 8))[1]
    if dropped:
        print(json.dumps(["dropped", dropped]), flush=True)
def say(*row):
    if row not in seen:
        seen.add(row); print(json.dumps(row), flush=True)
print('["ready"]', flush=True)
checked = time.monotonic()
while True:
    if time.monotonic() - checked > 2:
        lost(); checked = time.monotonic()
    try:
        packet, (link, ether, direction, *_) = s.recvfrom(65535)
    except TimeoutError:
        continue
    if ether != 0x0800 or not link.startswith(("cali", "veth")) or len(packet) < 20:
        continue
    ihl, proto = (packet[0] & 15) * 4, packet[9]
    src, dst = socket.inet_ntoa(packet[12:16]), socket.inet_ntoa(packet[16:20])
    body = packet[ihl:]
    if proto == 6 and len(body) >= 14:
        sport, dport, flags = *struct.unpack("!HH", body[:4]), body[13]
        if direction == 0 and flags & 0x12 == 0x02:      # from the pod: it tries to open
            say("try", "tcp", src, dst, dport)
        elif direction == 4 and flags & 0x12 == 0x12:    # to the pod: somebody answered
            say("answer", "tcp", dst, src, sport)
        elif direction == 0 and flags & 0x12 == 0x12:    # from the pod: it answers a call, so its link is watched
            say("serve", "tcp", src, dst, sport)
    elif proto == 17 and len(body) >= 8:
        sport, dport = struct.unpack("!HH", body[:4])
        if direction == 0:
            if dport == 53 and len(body) > 20:
                labels, at = [], 20
                while at < len(body) and 0 < body[at] < 64:
                    labels.append(body[at + 1:at + 1 + body[at]].decode(errors="replace")); at += 1 + body[at]
                say("name", "udp", src, ".".join(labels).lower(), 53)
            # a DNS server's answer goes back from port 53; that is not a flow the pod opened
            if sport != 53:
                say("try", "udp", src, dst, dport)
        elif direction == 4:
            say("answer", "udp", dst, src, sport)
    elif direction == 0 and proto not in (6, 17):
        say("try", "ip" + str(proto), src, dst, 0)
'''

PROBE = r'''
import json, socket, sys
def one(target):
    host, port = target.rsplit(":", 1)
    try:
        with socket.create_connection((host, int(port)), timeout=4) as s:
            if port == "80":
                s.sendall(("GET /" + sys.argv[1] + " HTTP/1.0\r\n\r\n").encode()); s.recv(100)
        return "connected"
    except OSError as error:
        return type(error).__name__
print(json.dumps({t: one(t) for t in sys.argv[2:]}))
'''

# Read in the Hub pod: a digest of every row of one organisation, per table, and the count. The store is opened read only.
DIGEST = r'''
import hashlib, json, sqlite3, sys
db = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
org, out = sys.argv[2], {}
for (table,) in db.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '%_fts%' order by name"):
    columns = [c[1] for c in db.execute(f'pragma table_info("{table}")')]
    if table == "orgs": where = "id = ?"
    elif table == "events" or table in ("run_decisions", "run_ready"): where = "(source_id, run_id) in (select source_id, run_id from runs where org_id = ?)"
    elif "org_id" in columns: where = "org_id = ?"
    elif "tenant" in columns: where = "tenant = ?"
    else: continue
    rows = sorted(json.dumps(list(r), default=repr) for r in db.execute(f'select * from "{table}" where {where}', (org,)))
    if rows:
        out[table] = [len(rows), hashlib.sha256("\n".join(rows).encode()).hexdigest()]
print(json.dumps(out))
'''


class Drill:
    def __init__(self, tmp, resources):
        self.tmp, self.resources, self.rows, self.hidden = tmp, resources, [], []
        self.run_id = secrets.token_hex(3)
        self.cluster = f"loki-private-{self.run_id}"
        self.env = dict(PATH=os.environ["PATH"], HOME=str(tmp), TMPDIR=str(tmp), LC_ALL="C")
        for name in ("DOCKER_HOST", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"):
            if os.environ.get(name):
                self.env[name] = os.environ[name]

    def run(self, *args, timeout=180, data=None, cwd=None, optional=False, check=True):
        args = [str(a) for a in args]
        result = subprocess.run(args, env=self.env, cwd=cwd or self.tmp, timeout=timeout, input=data,
                                stdin=subprocess.DEVNULL if data is None else None, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode and check:
            if optional:
                return None
            lines = (result.stderr or result.stdout).decode(errors="replace")
            for value in self.hidden:
                lines = lines.replace(value, "[redacted]")
            raise RuntimeError(f"{Path(args[0]).name} {' '.join(args[1:4])} failed: " + " | ".join(lines.strip().splitlines()[-6:])[:900])
        if not check:
            return result.returncode, (result.stdout + result.stderr).decode(errors="replace")
        return result.stdout.decode(errors="replace").strip()

    def secret_value(self):
        value = secrets.token_hex(24)
        self.hidden.append(value)
        return value

    def row(self, name, ok, measured):
        self.rows.append((name, "PASS" if ok else "FAIL", measured))
        print(f"{self.rows[-1][1]}  {name}: {measured}", flush=True)

    def until(self, check, label, seconds):
        deadline = time.monotonic() + seconds
        while True:
            value = check()
            if value:
                return value
            if time.monotonic() > deadline:
                raise RuntimeError(f"not seen within {seconds} s: {label}")
            time.sleep(2)

    # ---- images ----
    def images(self):
        """The image the chart runs, built from this checkout as a release builds it, and the same image trusting the drill's CA."""
        source = self.tmp / "source"
        tracked = self.run("git", "-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
        for name in filter(None, tracked.split("\0")):
            if (ROOT / name).is_file():
                (source / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, source / name, follow_symlinks=False)
        self.run("bun", "install", "--frozen-lockfile", cwd=source / "loki-ts", timeout=900)
        self.run("bun", "run", "build", cwd=source / "loki-ts", timeout=900)

        # A build behind a proxy needs the host network, and a proxy that re-signs TLS needs its certificate in the base images.
        build = ["docker", "build", "-q"]
        proxy = self.env.get("HTTPS_PROXY") or self.env.get("https_proxy") or ""
        if "127.0.0.1" in proxy or "localhost" in proxy:
            build += ["--network", "host"]
            for name in ("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy"):
                build += ["--build-arg", name]
        ca = os.environ.get("NODE_EXTRA_CA_CERTS") or os.environ.get("SSL_CERT_FILE")
        if proxy and ca and Path(ca).is_file():
            for base, path in (("ubuntu:24.04", "/usr/local/share/ca-certificates/build-proxy.crt"), ("oven/bun:1.4.2", "/build-proxy.crt")):
                context = self.tmp / ("base-" + base.split(":")[0].replace("/", "-"))
                context.mkdir()
                shutil.copyfile(ca, context / "ca.crt")
                (context / "Dockerfile").write_text(f"FROM {base}\nCOPY ca.crt {path}\nENV NODE_EXTRA_CA_CERTS={path}\n")
                tag = f"loki-private-base-{len(build)}:{self.run_id}"
                self.resources.callback(self.run, "docker", "rmi", "-f", tag, optional=True)
                self.run("docker", "build", "-q", "-t", tag, context, timeout=900)
                build += ["--build-context", f"{base}=docker-image://{tag}"]
        self.base = f"loki-private:{self.run_id}"
        self.resources.callback(self.run, "docker", "rmi", "-f", self.base, optional=True)
        self.run(*build, "-f", "docker/Dockerfile", "-t", self.base, ".", cwd=source, timeout=1800)

        pki = self.tmp / "pki"
        pki.mkdir()
        self.run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=drill-ca",
                 "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", pki / "ca.key", "-out", pki / "ca.crt")
        self.certs = {}
        for name in PRIVATE.values():
            host = f"{name}.{WORK_NS}.svc.cluster.local"
            (pki / f"{name}.ext").write_text(f"subjectAltName=DNS:{host}\nextendedKeyUsage=serverAuth\n")
            self.run("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={name}", "-keyout", pki / f"{name}.key", "-out", pki / f"{name}.csr")
            self.run("openssl", "x509", "-req", "-in", pki / f"{name}.csr", "-CA", pki / "ca.crt", "-CAkey", pki / "ca.key", "-CAcreateserial",
                     "-days", "2", "-extfile", pki / f"{name}.ext", "-out", pki / f"{name}.crt")
            self.certs[name] = ((pki / f"{name}.crt").read_text(), (pki / f"{name}.key").read_text())
        # What the chart's README asks of a private worker image: it trusts the gateway certificate.
        (pki / "Dockerfile").write_text(
            f"FROM {self.base}\nUSER root\nCOPY ca.crt /usr/local/share/ca-certificates/drill.crt\nRUN update-ca-certificates >/dev/null\n"
            "ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/drill.crt\nUSER loki\n")
        self.image = f"loki-private-ca:{self.run_id}"
        self.resources.callback(self.run, "docker", "rmi", "-f", self.image, optional=True)
        self.run("docker", "build", "-q", "-t", self.image, pki, timeout=900)

    # ---- cluster ----
    def create(self):
        config = "kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\n"
        # A host without CAP_SYS_RESOURCE cannot lower a process's out of memory score, and then no pod starts unless containerd is told not to.
        if subprocess.run(["sh", "-c", "echo -998 > /proc/self/oom_score_adj"], stderr=subprocess.DEVNULL).returncode:
            config += ('containerdConfigPatches:\n- |-\n  [plugins."io.containerd.grpc.v1.cri"]\n    restrict_oom_score_adj = true\n'
                       '  [plugins."io.containerd.cri.v1.runtime"]\n    restrict_oom_score_adj = true\n'
                       'kubeadmConfigPatches:\n- |\n  kind: KubeProxyConfiguration\n  conntrack:\n    maxPerCore: 0\n    min: 0\n')
        (self.tmp / "kind.yaml").write_text(config + "networking:\n  disableDefaultCNI: true\nnodes:\n- role: control-plane\n")
        self.kubeconfig = str(self.tmp / "kubeconfig")
        self.resources.callback(self.run, "kind", "delete", "cluster", "--name", self.cluster, "--kubeconfig", self.kubeconfig, optional=True, timeout=600)
        self.run("kind", "create", "cluster", "--name", self.cluster, "--kubeconfig", self.kubeconfig, "--config", self.tmp / "kind.yaml", timeout=900)
        with urllib.request.urlopen(CALICO, timeout=120) as answer:
            manifest = answer.read().decode()
        images = sorted({line.split("image:", 1)[1].strip() for line in manifest.splitlines() if line.strip().startswith("image:")})
        for image in images:
            self.run("docker", "pull", "-q", image, timeout=900)
        archive = self.tmp / "images.tar"
        self.run("docker", "save", "--platform", "linux/amd64" if os.uname().machine == "x86_64" else "linux/arm64", "-o", archive, self.image, *images, timeout=900)
        self.run("kind", "load", "image-archive", archive, "--name", self.cluster, timeout=900)
        archive.unlink()
        self.kube("apply", "-f", "-", data=manifest.encode())
        self.kube("rollout", "status", "-n", "kube-system", "daemonset/calico-node", "--timeout=300s", timeout=320)
        self.kube("wait", "--for=condition=Ready", "nodes", "--all", "--timeout=180s", timeout=200)
        self.kube("rollout", "status", "-n", "kube-system", "deploy/coredns", "--timeout=180s", timeout=200)

    def kube(self, *args, **kwargs):
        return self.run("kubectl", "--kubeconfig", self.kubeconfig, *args, **kwargs)

    def apply(self, ns, *objects):
        self.kube("apply", "-n", ns, "-f", "-", data=json.dumps(dict(apiVersion="v1", kind="List", items=objects)).encode())

    def secret(self, ns, name, **values):
        self.apply(ns, dict(apiVersion="v1", kind="Secret", metadata=dict(name=name), stringData=values))

    def pod(self, ns, name, command, labels=None, volumes=(), mounts=(), **spec):
        return dict(apiVersion="v1", kind="Pod", metadata=dict(name=name, labels=labels or dict(app=name)), spec=dict(
            automountServiceAccountToken=False, restartPolicy="Always", volumes=list(volumes), **spec,
            containers=[dict(name=name, image=self.image, imagePullPolicy="Never", command=command, volumeMounts=list(mounts))]))

    def pods(self, ns, selector):
        items = json.loads(self.kube("get", "pods", "-n", ns, "-l", selector, "-o", "json"))["items"]
        return [p for p in items if not p["metadata"].get("deletionTimestamp")]

    def wait_ready(self, ns, *names):
        for name in names:
            self.kube("wait", "-n", ns, "--for=condition=Ready", name, "--timeout=180s", timeout=200)

    def logs(self, ns, pod):
        return [json.loads(line) for line in self.kube("logs", "-n", ns, pod).splitlines() if line.startswith(("{", "["))]

    def capture(self):
        pod = self.pod("kube-system", "drill-capture", ["python3", "-u", "-c", CAPTURE], hostNetwork=True)
        pod["spec"]["containers"][0]["securityContext"] = dict(runAsUser=0, capabilities=dict(add=["NET_RAW"]))
        self.apply("kube-system", pod)
        self.wait_ready("kube-system", "pod/drill-capture")
        self.until(lambda: self.logs("kube-system", "drill-capture"), "the capture", 30)

    def standins(self):
        for name, pair in self.certs.items():
            self.secret(WORK_NS, f"{name}-tls", **{"tls.crt": pair[0], "tls.key": pair[1]})
        self.apply(WORK_NS, dict(apiVersion="v1", kind="ConfigMap", metadata=dict(name="drill"), data={"gateway.py": GATEWAY}))
        env = dict(hub=[("HUB", f"hub-autonomi-controlplane.{HUB_NS}.svc.cluster.local")], git=[("REPOS", "acme/app,globex/app")], model=[])
        for role, name in PRIVATE.items():
            pod = self.pod(WORK_NS, name, ["python3", "-u", "/drill/gateway.py"], {"app.kubernetes.io/name": name},
                           [dict(name="code", configMap=dict(name="drill")), dict(name="tls", secret=dict(secretName=f"{name}-tls", defaultMode=0o444))],
                           [dict(name="code", mountPath="/drill"), dict(name="tls", mountPath="/tls")])
            box = pod["spec"]["containers"][0]
            box["env"] = [dict(name=k, value=v) for k, v in [("ROLE", role), *env[role]]]
            box["securityContext"] = dict(runAsUser=0)  # port 443
            box["readinessProbe"] = dict(tcpSocket=dict(port=443), periodSeconds=2)
            self.apply(WORK_NS, pod, dict(apiVersion="v1", kind="Service", metadata=dict(name=name),
                                          spec=dict(selector={"app.kubernetes.io/name": name}, ports=[dict(name="tls", port=443), dict(name="other", port=8080)])))
        self.wait_ready(WORK_NS, *("pod/" + n for n in PRIVATE.values()))

    # ---- the Hub ----
    def helm(self, *args):
        return self.run("helm", "--kubeconfig", self.kubeconfig, *args, timeout=600)

    def hub_exec(self, *args, data=None, **kwargs):
        return self.kube("exec", *(["-i"] if data is not None else []), "-n", HUB_NS, "deploy/hub-autonomi-controlplane", "--", *args, data=data, **kwargs)

    def tenancy(self, *args):
        return self.hub_exec("loki", "control", "tenancy", *args)

    def token(self, *args):
        value = self.tenancy("token", "create", *args).split("\n")[-1].strip()  # printed once, on its own last line
        self.hidden.append(value)
        return value

    def api(self, token, method, path, body=None):
        code = ("import json,sys,urllib.request,urllib.error\n"
                "token,method,path,body=json.load(sys.stdin)\n"
                "r=urllib.request.Request('http://127.0.0.1:47821'+path,method=method,data=None if body is None else json.dumps(body).encode(),"
                "headers={'authorization':'Bearer '+token,'content-type':'application/json'})\n"
                "try:\n a=urllib.request.urlopen(r,timeout=20); print(json.dumps([a.status,json.load(a)]))\n"
                "except urllib.error.HTTPError as e:\n print(json.dumps([e.code,json.load(e)]))\n")
        return json.loads(self.hub_exec("python3", "-c", code, data=json.dumps([token, method, path, body]).encode()))

    def install_hub(self):
        self.owner = self.secret_value()
        self.secret(HUB_NS, "loki-control", LOKI_CONTROL_TOKEN=self.owner)
        repo, tag = self.image.split(":")
        # The site's two settings over the enterprise values: the work queue on, for the workers, and the gateway in their namespace may connect,
        # as the comment on ingressFrom says to.
        (self.tmp / "site.yaml").write_text(json.dumps(dict(controlplane=dict(extraEnv=[dict(name="LOKI_QUEUE", value="control")]),
                                                           security=dict(networkPolicy=dict(ingressFrom=[
            dict(podSelector={}),
            dict(namespaceSelector=dict(matchLabels={"kubernetes.io/metadata.name": WORK_NS}),
                 podSelector=dict(matchLabels={"app.kubernetes.io/name": PRIVATE["hub"]}))])))))
        self.helm("install", "hub", CHART, "-n", HUB_NS, "-f", CHART / "values-enterprise.yaml", "-f", self.tmp / "site.yaml",
                  "--set", f"image.repository={repo},image.tag={tag},image.pullPolicy=Never",
                  "--set", "secrets.existingSecret=loki-control,controlplane.tenancy=true", "--wait", "--timeout", "8m")
        claim = json.loads(self.kube("get", "pvc", "-n", HUB_NS, "-o", "json"))["items"]
        said = self.hub_exec("sh", "-c", 'echo "tenancy=$LOKI_TENANCY airgap=$LOKI_AIRGAP"')
        self.row("install with values-enterprise.yaml", len(claim) == 1 and claim[0]["status"]["phase"] == "Bound" and said == "tenancy=1 airgap=true",
                 f"Hub ready, {len(claim)} claim {claim[0]['status']['phase']}, in its pod {said}")

    def seed(self):
        for org in ("acme", "globex"):
            self.tenancy("org", "create", org)
            self.tenancy("org", "repos", org, "--add", f"{org}/app")
        for org, user in (("acme", "alice"), ("acme", "bob"), ("globex", "carol")):
            self.tenancy("user", "create", user)
            self.tenancy("member", "add", org, user, "--role", "operator")
        self.tokens = {user: self.token(f"{user}-cli", "--org", org, "--user", user) for org, user in (("acme", "alice"), ("acme", "bob"), ("globex", "carol"))}

    def start(self, user, org, brief):
        """A member starts work the way the Hub's own screen does; the Hub queues it under that person."""
        status, body = self.api(self.tokens[user], "POST", "/v1/start", dict(target=brief, repo=f"{org}/app"))
        if status not in (200, 201) or not body.get("item_id"):
            raise RuntimeError(f"start as {user}: HTTP {status} {body}")
        return body["item_id"]

    def item(self, item_id):
        status, body = self.api(self.owner, "GET", "/v1/queue/items?limit=50")
        return next((i for i in body.get("items", []) if i["id"] == item_id), {}) if status == 200 else {}

    def workers(self):
        self.secret(WORK_NS, "queue-worker", WORKER=self.token("builders", "--org", "acme", "--role", "worker"))
        self.secret(WORK_NS, "build-keys", GIT=self.secret_value(), MODEL="sk-ant-drill-" + self.secret_value())
        repo, tag = self.image.split(":")
        extra = [dict(name=n, valueFrom=dict(secretKeyRef=dict(name="build-keys", key=k))) for n, k in (("GH_ENTERPRISE_TOKEN", "GIT"), ("ANTHROPIC_API_KEY", "MODEL"))]
        (self.tmp / "fleet.json").write_text(json.dumps(dict(
            image=dict(repository=repo, tag=tag, pullPolicy="Never"), config=dict(airgap=True),
            worker=dict(replicas=2, extraEnv=extra, privateServices=PRIVATE, hubQueue=dict(tokenSecret=dict(name="queue-worker", key="WORKER"))))))
        self.helm("install", "builders", CHART, "-n", WORK_NS, "-f", CHART / "values-worker-only.yaml", "-f", self.tmp / "fleet.json", "--wait", "--timeout", "8m")

    def model_log(self):
        return self.logs(WORK_NS, PRIVATE["model"])

    def runs_in(self, pod, item_id):
        """Processes of one queue item still running in a worker pod."""
        code = ("import os,sys\nmark=('LOKI_STARTED_BY=queue:'+sys.argv[1]).encode()\nn=0\n"
                "for p in os.listdir('/proc'):\n if p.isdigit() and int(p)!=os.getpid():\n  try: n+=mark in open('/proc/'+p+'/environ','rb').read().split(b'\\0')\n"
                "  except OSError: pass\nprint(n)\n")
        return int(self.kube("exec", "-n", WORK_NS, pod, "--", "python3", "-c", code, item_id))

    # ---- removed members ----
    def removal(self):
        running = self.start("alice", "acme", f"asked-by-alice first {SLOW}: write a note in the readme")
        self.until(lambda: any("asked-by-alice" in r.get("tags", []) and SLOW in r.get("tags", []) for r in self.model_log()), "a model call for alice's item", 240)
        leased = self.item(running)
        holder = next(p["metadata"]["name"] for p in self.pods(WORK_NS, "app.kubernetes.io/component=worker") if self.runs_in(p["metadata"]["name"], running))
        # one live lease per repository, so what follows stays queued behind it
        queued = self.start("alice", "acme", "asked-by-alice second: write another note in the readme")
        kept = self.start("bob", "acme", "asked-by-bob: write a note in the readme")
        processes = self.runs_in(holder, running)
        before_calls = sum("asked-by-alice" in r.get("tags", []) and "path" in r for r in self.model_log())
        removed = time.time()
        self.tenancy("member", "remove", "acme", "alice")
        self.until(lambda: any(r.get("closed") and "asked-by-alice" in r["closed"] for r in self.model_log()), "the model connection of the removed person's run closing", 420)
        closed = next(r["t"] for r in self.model_log() if "asked-by-alice" in r.get("closed", []))
        self.until(lambda: self.runs_in(holder, running) == 0, "the run's processes ending", 120)
        stopped = self.item(running)
        self.row("removed member: running work stops", leased.get("state") == "leased" and stopped.get("state") == "cancelled",
                 f"1 item, {processes} processes then 0; model connection closed {closed - removed:.0f} s after removal; item {stopped.get('state')}")
        # bob's item is the positive control: the same repository goes on for a member who stayed
        self.until(lambda: self.item(kept).get("state") in ("done", "failed"), "the other member's item ending", 420)
        time.sleep(10)
        waiting = self.item(queued)
        after = sum("asked-by-alice" in r.get("tags", []) and "path" in r and r["t"] > closed for r in self.model_log())
        self.row("removed member: queued work does not start", waiting.get("state") == "cancelled" and "leased_at" in waiting and waiting["leased_at"] is None and after == 0,
                 f"1 item {waiting.get('state')}, never leased; model calls for the removed member after the stop: {after} (before removal: {before_calls})")
        status = self.api(self.tokens["alice"], "GET", "/v1/queue/items?limit=1")[0]
        bob_calls = sum("asked-by-bob" in r.get("tags", []) and "path" in r and r["t"] > removed for r in self.model_log())
        self.row("removed member: token refused, others work on", status in (401, 403) and bob_calls > 0 and self.item(kept).get("state") in ("done", "failed"),
                 f"token answered {status}; the other member's 1 item ended ({self.item(kept).get('state')}) after {bob_calls} model calls")

    # ---- network ----
    def probe(self, ns, target, tag, addresses):
        out = self.kube("exec", "-n", ns, target, "--", "python3", "-c", PROBE, tag, *addresses, timeout=120)
        return json.loads(out)

    def network(self):
        outside = f"loki-private-outside-{self.run_id}"
        (self.tmp / "gateway.py").write_text(GATEWAY)
        self.resources.callback(self.run, "docker", "rm", "-f", outside, optional=True)
        self.run("docker", "run", "-d", "--name", outside, "--network", "kind", "--user", "0", "--entrypoint", "python3",
                 "-e", "ROLE=outside", "-v", f"{self.tmp}/gateway.py:/gateway.py:ro", self.image, "-u", "/gateway.py")
        ip = json.loads(self.run("docker", "inspect", outside))[0]["NetworkSettings"]["Networks"]["kind"]["IPAddress"]
        time.sleep(3)
        service = lambda ns, name: json.loads(self.kube("get", "svc", "-n", ns, name, "-o", "json"))["spec"]["clusterIP"]
        api, hub = service("default", "kubernetes"), service(HUB_NS, "hub-autonomi-controlplane")
        model = service(WORK_NS, "model")
        self.apply(WORK_NS, self.pod(WORK_NS, "drill-open", ["sleep", "infinity"]))
        self.wait_ready(WORK_NS, "pod/drill-open")
        shared = [f"{ip}:80", f"{api}:443", f"{model}:8080"]
        control = self.probe(WORK_NS, "drill-open", "control", [*shared, f"{model}:443"])
        worker = self.pods(WORK_NS, "app.kubernetes.io/component=worker")[0]["metadata"]["name"]
        denied = self.probe(WORK_NS, worker, "denied", [*shared, f"{hub}:47821"])
        hub_denied = self.probe(HUB_NS, "deploy/hub-autonomi-controlplane", "denied", [f"{ip}:80", f"{api}:443", f"{model}:443"])
        hub_control = self.probe(WORK_NS, PRIVATE["hub"], "control", [f"{hub}:47821"])
        got = self.logs_of_container(outside)
        reached = {tag: sum(r.get("path") == "/" + tag for r in got) for tag in ("control", "denied")}
        controls = all(v == "connected" for v in (*control.values(), *hub_control.values()))
        attempts = [*denied.values(), *hub_denied.values()]
        self.row("denied traffic is denied", controls and attempts and "connected" not in attempts and reached == dict(control=1, denied=0),
                 f"{sum(v != 'connected' for v in attempts)} of {len(attempts)} forbidden connections from worker and Hub pods refused or timed out; "
                 f"{len(control) + len(hub_control)} controls connected; outside server got {reached['denied']} from the product, {reached['control']} from the control")

    def logs_of_container(self, name):
        return [json.loads(line) for line in self.run("docker", "logs", name).splitlines() if line.startswith("{")]

    def what_left(self):
        """Every IPv4 connection and name of the product's own pods up to this point, against the allowlist. Read before the denial probes."""
        services = {s["spec"]["clusterIP"]: f"{s['metadata']['namespace']}/{s['metadata']['name']}" for s in json.loads(self.kube("get", "svc", "-A", "-o", "json"))["items"]}
        for p in json.loads(self.kube("get", "pods", "-A", "-o", "json"))["items"]:
            if not p["spec"].get("hostNetwork") and p["status"].get("podIP"):
                component = p["metadata"].get("labels", {}).get("app.kubernetes.io/component")
                name = component if component in ("worker", "controlplane") else p["metadata"].get("labels", {}).get("app.kubernetes.io/name", p["metadata"]["name"])
                services[p["status"]["podIP"]] = f"{p['metadata']['namespace']}/{name}"
        log = self.logs("kube-system", "drill-capture")
        capture = json.loads(self.kube("get", "pod", "-n", "kube-system", "drill-capture", "-o", "json"))["status"]["containerStatuses"][0]
        dropped = sum(r[1] for r in log if r[0] == "dropped")
        lines = [r for r in log if r[0] not in ("ready", "dropped")]
        allow = {f"{WORK_NS}/{n}:443/tcp" for n in PRIVATE.values()} | {"kube-system/kube-dns:53/udp", "kube-system/kube-dns:53/tcp"}
        allow |= {a.replace("kube-dns:", "coredns:") for a in allow if "kube-dns" in a}
        named = lambda ip, port, proto: f"{services.get(ip, ip)}:{port}/{proto}"
        answered = {(src, dst, port, proto) for kind, proto, src, dst, port in lines if kind == "answer"}
        sources = {ip for ip, n in services.items() if n in (f"{WORK_NS}/worker", f"{HUB_NS}/controlplane")}
        watched = {src for _, _, src, _, _ in lines}
        unknown = sorted({src for kind, _, src, _, _ in lines if kind in ("try", "name") and src not in services})
        flows, outside, names = {}, set(), set()
        for kind, proto, src, dst, port in lines:
            if src not in sources:
                continue
            if kind == "name":
                names.add(dst)
            elif kind == "try":
                # an answer to somebody else's call is no flow of this pod: only an opening (a TCP SYN, a UDP send) is
                target = named(dst, port, proto)
                flows[(services[src], target)] = flows.get((services[src], target), False) or (src, dst, port, proto) in answered
                if target not in allow:
                    outside.add(f"{services[src]} to {target}")
        external = sorted(n for n in names if not n.endswith(("cluster.local", "in-addr.arpa")) and ".svc.cluster.local" not in n)
        workers_reached = {t for (s, t), ok in flows.items() if ok and s.endswith("/worker")}
        required = {f"{WORK_NS}/{n}:443/tcp" for n in PRIVATE.values()}
        print("  log of what left (from, to, answered):")
        for (source, target), ok in sorted(flows.items()):
            print(f"    {source} -> {target} {'answered' if ok else 'no answer'}")
        print(f"    names asked: {', '.join(sorted(names)) or 'none'}")
        whole = capture["restartCount"] == 0 and not dropped and not unknown
        self.row("log of what left matches the allowlist", whole and not outside and required <= workers_reached and len(sources) == 3 and sources <= watched,
                 f"{len(flows)} distinct flows, {len(sources & watched)} of {len(sources)} product pods seen on their links, {len(outside)} outside the allowlist, "
                 f"{dropped} packets dropped, {capture['restartCount']} capture restarts, {len(unknown)} unattributed senders" + (": " + "; ".join(sorted(outside))[:300] if outside else ""))
        model = self.model_log()
        calls = [r for r in model if "path" in r and r.get("method") == "POST"]
        # "nothing elsewhere" says no more than the capture saw, so a capture with a gap fails this row too
        self.row("model stand-in used, no call elsewhere", whole and len(sources) == 3 and sources <= watched and bool(calls) and not external and not outside,
                 f"{len(calls)} model requests at the stand-in; {len(names)} names asked, {len(external)} outside the cluster" + (": " + ", ".join(external)[:200] if external else ""))

    # ---- one team restored ----
    def digest(self, org, db=DB):
        return json.loads(self.hub_exec("python3", "-c", DIGEST, db, org))

    def restore(self):
        """The team's own copy, then the team deleted, then the chart's documented restore with the team put back into a copy of the store."""
        copy, whole = f"{DIR}/acme-copy", f"{DIR}/whole-copy"
        self.helm("uninstall", "builders", "-n", WORK_NS, "--wait")
        self.start("carol", "globex", "asked-by-carol: write a note in the readme")  # the other team has work of its own, waiting
        acme, others = self.digest("acme"), self.digest("globex")  # both as they were, before anything is done to either
        self.hub_exec("loki", "control", "backup", copy, "--org", "acme")
        self.tenancy("org", "delete", "acme", "--confirm", "acme")
        gone = self.digest("acme")
        self.hub_exec("env", "LOKI_CONTROL_URL=http://127.0.0.1:47821", "loki", "control", "backup", whole)
        # as values-enterprise.yaml writes it: stop the Hub, a short-lived pod on its claim, restore, start
        self.kube("scale", "-n", HUB_NS, "deploy/hub-autonomi-controlplane", "--replicas=0")
        self.kube("wait", "-n", HUB_NS, "--for=delete", "pod", "-l", "app.kubernetes.io/component=controlplane", "--timeout=120s", timeout=150)
        pod = self.pod(HUB_NS, "hub-restore", ["sleep", "infinity"], volumes=[dict(name="db", persistentVolumeClaim=dict(claimName="hub-autonomi-control-db"))],
                       mounts=[dict(name="db", mountPath=DIR)], securityContext=dict(runAsNonRoot=True, runAsUser=1000, runAsGroup=1000, fsGroup=1000, seccompProfile=dict(type="RuntimeDefault")))
        pod["spec"]["restartPolicy"] = "Never"
        pod["spec"]["containers"][0]["env"] = [dict(name="LOKI_CONTROL_DB", value=DB), dict(name="LOKI_SECRET_HOME", value=f"{DIR}/secret-home")]
        self.apply(HUB_NS, pod)
        self.wait_ready(HUB_NS, "pod/hub-restore")
        started = time.monotonic()
        inside = lambda *a: self.kube("exec", "-n", HUB_NS, "hub-restore", "--", *a)
        inside("cp", whole, "/tmp/target.db")
        said = inside("loki", "control", "restore", copy, "--org", "acme", "--into", "/tmp/target.db")
        inside("loki", "control", "restore", "/tmp/target.db")
        self.kube("delete", "-n", HUB_NS, "pod", "hub-restore", "--wait=true")
        self.kube("scale", "-n", HUB_NS, "deploy/hub-autonomi-controlplane", "--replicas=1")
        self.kube("rollout", "status", "-n", HUB_NS, "deploy/hub-autonomi-controlplane", "--timeout=180s", timeout=200)
        seconds = time.monotonic() - started
        back, others_after = self.digest("acme"), self.digest("globex")

        # A restore ends tokens and holds what was waiting or running, and the deletion and the restore are themselves recorded. Everything else
        # the team had is required back exactly; in the two logs and the queue, at least as many rows.
        may_differ = ("actions", "audit", "queue_items", "api_tokens")
        wanted = [t for t in acme if t != "api_tokens"]
        short = [t for t in wanted if t not in back or back[t][0] < acme[t][0]]
        unequal = [t for t in wanted if t not in may_differ and back.get(t) != acme[t]]
        left = [t for t in wanted if t in gone and t not in ("actions", "audit")]  # the deletion records itself in the logs
        self.row("one team restored from its copy", not left and {"orgs", "memberships", "projects", "queue_items"} <= set(wanted) and not short and not unequal,
                 f"team deleted then back: {len(wanted) - len(short)} of {len(wanted)} record tables with every row ({sum(acme[t][0] for t in wanted)} rows before), "
                 f"{len([t for t in wanted if back.get(t) == acme[t]])} identical; Hub serving again in {seconds:.0f} s" +
                 (f"; differs: {', '.join(unequal)}" if unequal else "") + (f"; left by the deletion: {', '.join(left)}" if left else "") + (f"; rows missing: {', '.join(short)}" if short else "") + ("" if "Restored acme" in said else "; no restore line"))
        # the restore stops the Hub's queue and ends sign-ins for everybody: those rows change on purpose and are named, not hidden
        changed = sorted(t for t in set(others) | set(others_after) if others.get(t) != others_after.get(t))
        unexpected = [t for t in changed if t not in ("api_tokens", "actions", "audit", "stops")]
        unexpected += [t for t in others if others_after.get(t, [0])[0] < others[t][0]]  # no table of theirs may lose a row
        self.row("the other team's records unchanged", "queue_items" in others and not unexpected,
                 f"1 other team, {len(others) - len(changed)} of {len(others)} tables identical row for row; changed by the restore: {', '.join(changed) or 'none'}")
        status = self.api(self.tokens["carol"], "GET", "/v1/queue/items?limit=1")[0]
        self.row("after restore, earlier tokens are refused", status in (401, 403), f"the other team's token answered {status}: a restore ends every token")

    def table(self):
        print("\n| measured | result | value (sample: 1 run) |\n|---|---|---|")
        for name, verdict, measured in self.rows:
            print(f"| {name} | {verdict} | {measured} |")
        print("\nOur own rehearsal on kind, one machine, synthetic data and stand-ins. Not a customer's installation.")


def main():
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    missing = [t for t in ("docker", "kind", "kubectl", "helm", "bun", "git", "openssl") if not shutil.which(t)]
    if missing:
        print("exercise-private: needs " + ", ".join(missing), file=sys.stderr)
        return 2
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    with tempfile.TemporaryDirectory(prefix="loki-private-") as tmp, contextlib.ExitStack() as resources:
        drill = Drill(Path(tmp), resources)
        step = "the images"
        try:
            drill.images()
            step = "the cluster"
            drill.create()
            drill.kube("create", "namespace", HUB_NS)
            drill.kube("create", "namespace", WORK_NS)
            drill.capture()
            drill.standins()
            step = "the Hub install"
            drill.install_hub()
            drill.seed()
            step = "the worker install"
            drill.workers()
            step = "removed members"
            drill.removal()
            step = "the log of what left"  # read before any probe, so every flow in it is the product's own
            drill.what_left()
            step = "denied traffic"
            drill.network()
            step = "the restore"
            drill.restore()
        except Exception as error:  # the step that could not be measured is a failed row, and the steps after it are not run
            drill.row(step, False, f"not measured: {str(error)[:700]}")
        drill.table()
        return 0 if drill.rows and all(r[1] == "PASS" for r in drill.rows) else 1


if __name__ == "__main__":
    sys.exit(main())
