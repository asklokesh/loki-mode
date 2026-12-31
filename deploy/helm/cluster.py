#!/usr/bin/env python3
"""Install the Loki charts in your own cluster: what images it needs, a bundle for a network with no route out, and a check that says what
is missing before an install or an upgrade changes anything. New file: exercise.sh makes and removes a throwaway install, and no script owned
packaging or a check of a real one.

  cluster.py images --chart CHART [-f FILE]... [--set K=V]...
  cluster.py bundle DIR --platform linux/amd64 --chart CHART [-f FILE]... [--set K=V]...     (with a route out: helm and docker)
  cluster.py load DIR --registry HOST/PATH [--values-out FILE]                              (inside: docker and your registry)
  cluster.py check --context NAME --namespace NS --release NAME --chart CHART [-f FILE]... [--set K=V]... [--copy FILE]

CHART is a chart folder or a packaged chart (.tgz). check reads the cluster and asks it to try the objects without saving them; it changes
nothing. It exits 0 when nothing it can see is in the way, 1 when something is, 2 on wrong usage. Run it with: python3 -I cluster.py ...
"""
import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

SENTINEL = "loki.invalid/role-"
MAIN, PROBE, CLONE = "main", "probe", "clone"
ROLE_KEYS = {PROBE: "tests.image", CLONE: "workspace.initClone.image"}


class Stop(Exception):
    pass


def run(args, **kw):
    try:
        return subprocess.run(args, capture_output=True, text=True, **kw)
    except FileNotFoundError:
        raise Stop(f"{args[0]} is not installed on this computer")


def must(args, **kw):
    done = run(args, **kw)
    if done.returncode:
        raise Stop(f"{' '.join(args[:3])} failed: {done.stderr.strip() or done.stdout.strip()}")
    return done.stdout


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def value_args(a):
    out = []
    for f in a.values:
        out += ["-f", f]
    for s in a.set:
        out += ["--set", s]
    return out


def chart_name(chart):
    found = re.search(r"^name:\s*(\S+)", must(["helm", "show", "chart", chart]), re.M)
    if not found:
        raise Stop(f"{chart} has no chart name")
    return found.group(1)


def images_in(text):
    return sorted(set(re.findall(r"""^[\s-]*image:\s*["']?([^"'\s]+)["']?\s*$""", text, re.M)))


def roles(a):
    """Each image the chart renders with these values, and which value sets it."""
    def render(extra):
        return images_in(must(["helm", "template", "loki", a.chart] + value_args(a) + extra))

    found = {ref: MAIN for ref in render([])}
    if not found:
        raise Stop("the chart renders no image with these values")
    if chart_name(a.chart) == "autonomi":
        for role, key in ROLE_KEYS.items():
            without = render(["--set", f"{key}={SENTINEL}{role}"])
            if SENTINEL + role in without:
                for ref in found:
                    if ref not in without:
                        found[ref] = role
    return sorted((role, ref) for ref, role in found.items())


def cmd_images(a):
    for _, ref in roles(a):
        print(ref)
    return 0


def split_ref(ref):
    """(repository, tag or '', digest or '')."""
    name, _, digest = ref.partition("@")
    tag = ""
    if ":" in name.rsplit("/", 1)[-1]:
        name, tag = name.rsplit(":", 1)
    return name, tag, digest


def local_tag(ref):
    name, tag, digest = split_ref(ref)
    return f"{name}:{tag or ('bundle-' + digest.split(':')[-1][:12] if digest else 'latest')}"


def cmd_bundle(a):
    if os.path.exists(a.dir) and (not os.path.isdir(a.dir) or os.listdir(a.dir)):
        raise Stop(f"{a.dir} exists and is not an empty folder")
    listed = roles(a)
    name = chart_name(a.chart)
    missing, tags = [], []
    for role, ref in listed:
        pulled = run(["docker", "pull", "--platform", a.platform, ref])
        seen = run(["docker", "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", ref])
        if seen.returncode:
            missing.append(f"{ref}: {pulled.stderr.strip() or 'not found'}")
            continue
        if not (a.platform + "/").startswith(seen.stdout.strip() + "/"):  # whole parts: linux/arm is not linux/arm64
            missing.append(f"{ref}: the copy here is {seen.stdout.strip()}, not {a.platform}")
            continue
        if pulled.returncode:
            print(f"WARN {ref} could not be pulled; the copy already on this computer is used")
        tag = local_tag(ref)
        if tag != ref:
            must(["docker", "tag", ref, tag])
        tags.append((role, tag))
        print(f"OK   {ref}")
    if missing:
        for m in missing:
            print(f"MISSING {m}")
        print("No bundle was written. Build or pull the images above, then run this again.")
        return 1
    os.makedirs(a.dir, exist_ok=True)
    must(["docker", "save", "-o", os.path.join(a.dir, "images.tar")] + [t for _, t in tags])
    if os.path.isdir(a.chart):
        must(["helm", "package", a.chart, "-d", a.dir])
    else:
        shutil.copy(a.chart, a.dir)
    packaged = [f for f in os.listdir(a.dir) if f.endswith(".tgz")]
    if len(packaged) != 1:
        raise Stop("the chart was not packaged")
    with open(os.path.join(a.dir, "bundle.json"), "w") as f:
        json.dump({"chart": name, "chart_file": packaged[0], "platform": a.platform, "images": tags}, f, indent=2)
    shutil.copy(os.path.abspath(__file__), os.path.join(a.dir, "cluster.py"))
    files = sorted(f for f in os.listdir(a.dir))
    with open(os.path.join(a.dir, "SHA256SUMS"), "w") as f:
        for name_ in files:
            f.write(f"{sha256(os.path.join(a.dir, name_))}  {name_}\n")
    print(f"\nBundle written to {a.dir}. Carry the whole folder inside.")
    print(f"Send this checksum another way and compare it there: {sha256(os.path.join(a.dir, 'SHA256SUMS'))}  SHA256SUMS")
    print("It holds no values file and no secret: bring your own values.")
    return 0


def checked_bundle(folder):
    sums = os.path.join(folder, "SHA256SUMS")
    if not os.path.isfile(sums):
        raise Stop(f"{folder} is not a bundle: it has no SHA256SUMS")
    print(f"SHA256SUMS is {sha256(sums)}")
    listed, bad = set(), []
    with open(sums) as f:
        for line in f:
            want, _, name = line.rstrip("\n").partition("  ")
            path = os.path.join(folder, name)
            if os.path.basename(name) != name or not os.path.isfile(path):
                bad.append(f"{name} is not there")
            elif sha256(path) != want:
                bad.append(f"{name} does not match its checksum")
            listed.add(name)
    for needed in ("images.tar", "bundle.json"):
        if needed not in listed:
            bad.append(f"{needed} has no checksum")
    if bad:
        raise Stop("the bundle is not whole: " + "; ".join(bad))
    with open(os.path.join(folder, "bundle.json")) as f:
        return json.load(f)


def cmd_load(a):
    meta = checked_bundle(a.dir)
    registry = a.registry.rstrip("/")
    if "://" in registry or " " in registry:
        raise Stop("--registry is a registry address such as registry.example.internal/loki, with no http://")
    out = os.path.abspath(a.values_out)
    if os.path.exists(out):
        raise Stop(f"{out} exists; name another file with --values-out")
    must(["docker", "load", "-i", os.path.join(a.dir, "images.tar")])
    pushed = {}
    for role, tag in meta["images"]:
        name, version, _ = split_ref(tag)
        target = f"{registry}/{name.rsplit('/', 1)[-1]}"
        must(["docker", "tag", tag, f"{target}:{version}"])
        must(["docker", "push", f"{target}:{version}"])
        digests = must(["docker", "image", "inspect", "--format", "{{range .RepoDigests}}{{println .}}{{end}}", f"{target}:{version}"]).split()
        digest = next((d.split("@", 1)[1] for d in digests if d.startswith(target + "@")), "")
        if not digest:
            raise Stop(f"the registry gave no digest for {target}:{version}")
        pushed[role] = (target, version, digest)
        print(f"OK   pushed {target}:{version}@{digest}")
    if MAIN not in pushed:
        raise Stop("the bundle holds no Hub image")
    target, version, digest = pushed[MAIN]
    lines = ["# The images of this bundle in your registry. Layer this file last.", "image:", f"  repository: {target}"]
    if meta["chart"] == "autonomi":
        lines += [f"  digest: {digest}", "airgap:", f"  registry: {registry}"]
        if PROBE in pushed:
            lines += ["tests:", f"  image: {pushed[PROBE][0]}@{pushed[PROBE][2]}"]
        if CLONE in pushed:
            lines += ["workspace:", "  initClone:", f"    image: {pushed[CLONE][0]}@{pushed[CLONE][2]}"]
    else:
        lines += [f'  tag: "{version}"']
    with open(out, "w") as f:
        f.write("\n".join(lines) + "\n")
    chart = os.path.join(a.dir, meta["chart_file"])
    print(f"\nWrote {out}. Next, check the cluster before installing or upgrading:")
    tool, chart, out = (shlex.quote(p) for p in (os.path.join(a.dir, "cluster.py"), chart, out))
    print(f"  python3 -I {tool} check --context NAME --namespace NS --release NAME --chart {chart} -f YOUR-VALUES -f {out}")
    return 0


class Report:
    def __init__(self):
        self.blocked = 0

    def ok(self, text):
        print(f"OK          {text}")

    def missing(self, text):
        self.blocked += 1
        print(f"STOP        {text}")

    def warn(self, text):
        print(f"WARN        {text}")

    def unchecked(self, text):
        print(f"NOT CHECKED {text}")


def version_tuple(text):
    return tuple(int(n) for n in re.findall(r"\d+", text or "")[:3])


def json_stream(text):
    decoder, at, found = json.JSONDecoder(), 0, []
    while True:
        while at < len(text) and text[at].isspace():
            at += 1
        if at >= len(text):
            return found
        item, at = decoder.raw_decode(text, at)
        found += item.get("items", []) if item.get("kind") == "List" else [item]


def key_of(o):
    return (o.get("kind", ""), o.get("metadata", {}).get("name", ""))


def writes_namespace(text):
    """(kind, name) of each object in a rendered chart that writes its own metadata.namespace."""
    found = set()
    for doc in re.split(r"(?m)^---.*$", text):
        kind = re.search(r"""(?m)^kind:[ \t]*["']?(\w+)""", doc)
        meta = re.search(r"(?m)^metadata:[ \t]*\n((?:(?:[ \t#].*)?(?:\n|\Z))*)", doc)
        if kind and meta and re.search(r"""(?m)^  namespace:[ \t]*["']?[^"'\s#]""", meta.group(1)):  # an empty one names nothing
            name = re.search(r"""(?m)^  name:[ \t]*["']?([^"'\s]+)""", meta.group(1))
            if name:
                found.add((kind.group(1), name.group(1)))
    return found


def pod_spec(o):
    spec = o.get("spec") or {}
    if o.get("kind") == "Pod":
        return spec
    if o.get("kind") == "CronJob":
        spec = (spec.get("jobTemplate") or {}).get("spec") or {}
    if o.get("kind") == "ScaledJob":
        spec = spec.get("jobTargetRef") or {}
    return (spec.get("template") or {}).get("spec") or {}


def secret_refs(objects):
    """Secret name -> keys the pods need from it (an empty set: the Secret itself)."""
    need = {}
    for o in objects:
        spec = pod_spec(o)
        for c in (spec.get("containers") or []) + (spec.get("initContainers") or []):
            for e in c.get("env") or []:
                ref = (e.get("valueFrom") or {}).get("secretKeyRef")
                if ref and not ref.get("optional"):
                    need.setdefault(ref["name"], set()).add(ref["key"])
            for e in c.get("envFrom") or []:
                ref = e.get("secretRef")
                if ref and not ref.get("optional"):
                    need.setdefault(ref["name"], set())
        for v in spec.get("volumes") or []:
            if "secret" in v and not v["secret"].get("optional"):
                need.setdefault(v["secret"]["secretName"], set())
        for ref in spec.get("imagePullSecrets") or []:
            need.setdefault(ref["name"], set())
    return need


def hub_of(objects):
    """The Hub's container, its env, and where its store is: ('database', Secret, key), ('file', claim, path inside the claim) or,
    with no claim under the file, ('file', None, path)."""
    for o in objects:
        if o.get("kind") != "Deployment":
            continue
        spec = pod_spec(o)
        for c in spec.get("containers") or []:
            if c.get("name") not in ("controlplane", "control-plane"):
                continue
            env = {e["name"]: e for e in c.get("env") or []}
            db = env.get("LOKI_CONTROL_DB", {})
            if db.get("valueFrom"):
                ref = db["valueFrom"].get("secretKeyRef") or {}
                return c, env, ("database", ref.get("name"), ref.get("key"))
            path = db.get("value") or ""
            claims = {v["name"]: v["persistentVolumeClaim"]["claimName"] for v in spec.get("volumes") or [] if v.get("persistentVolumeClaim")}
            for m in c.get("volumeMounts") or []:
                if m["name"] in claims and m["mountPath"] == os.path.dirname(path):
                    return c, env, ("file", claims[m["name"]], os.path.join(m.get("subPath") or "", os.path.basename(path)))
            return c, env, ("file", None, path)
    return None, {}, None


def image_version(ref):
    """The version an image reference names, or None: a digest or another tag does not say."""
    _, tag, digest = split_ref(ref)
    if digest or not re.fullmatch(r"v?\d+\.\d+\.\d+", tag):
        return None
    return version_tuple(tag)


def merge_patch(old, new):
    """What helm sends for an object it already has: every field the new one sets, and null for each field only the old one set."""
    patch = {}
    for k, v in new.items():
        if v is None:
            continue
        before = old.get(k)
        patch[k] = merge_patch(before if isinstance(before, dict) else {}, v) if isinstance(v, dict) else v
    for k, v in old.items():
        if v is not None and new.get(k) is None:
            patch[k] = None
    return patch


def leaf_paths(value, prefix=""):
    if isinstance(value, dict) and value:
        out = set()
        for k, v in value.items():
            out |= leaf_paths(v, f"{prefix}.{k}" if prefix else k)
        return out
    return {prefix} if prefix else set()


DNS_SERVICES = (("kube-system", "kube-dns"), ("kube-system", "rke2-coredns-rke2-coredns"), ("openshift-dns", "dns-default"))  # most, RKE2, OpenShift


def selects(selector, labels):
    if any(labels.get(k) != v for k, v in (selector.get("matchLabels") or {}).items()):
        return False
    for e in selector.get("matchExpressions") or []:
        have, op = labels.get(e["key"]), e["operator"]
        ok = {"In": have in (e.get("values") or []), "NotIn": have not in (e.get("values") or []),
              "Exists": e["key"] in labels, "DoesNotExist": e["key"] not in labels}.get(op, False)
        if not ok:
            return False
    return True


def reaches(rule, place, own):
    """Whether one egress rule of a policy in namespace own lets a DNS question (UDP and TCP) through to place."""
    ports = rule.get("ports")
    if ports:
        for proto in ("UDP", "TCP"):
            if not any((p.get("protocol") or "TCP") == proto and
                       (p.get("port") in (None, place["port"], place.get("port_name")) or
                        (isinstance(p.get("port"), int) and p["port"] <= place["port"] <= p.get("endPort", p["port"]))) for p in ports):
                return False
    peers = rule.get("to")
    if not peers:
        return True
    for peer in peers:
        block = peer.get("ipBlock")
        if block:
            def inside(cidr, ip):
                return ipaddress.ip_address(ip) in ipaddress.ip_network(cidr, strict=False)
            if place.get("ip") and inside(block["cidr"], place["ip"]) and not any(inside(c, place["ip"]) for c in block.get("except") or []):
                return True
            continue
        if place.get("labels") is None:  # an address on the node: no selector names it
            continue
        spaces, pods = peer.get("namespaceSelector"), peer.get("podSelector")
        if (place["namespace"] == own if spaces is None else selects(spaces, place["namespace_labels"])) and (pods is None or selects(pods, place["labels"])):
            return True
    return False


def dns_places(r, kube):
    """Where this cluster's pods ask names (the pods behind its DNS service, and a node-local cache's addresses), and whether all of it was read."""
    def read(*what):
        got = run(kube + ["get", *what, "-o", "json"])
        if got.returncode:
            return None, "" if "NotFound" in got.stderr else got.stderr.strip() or "the read failed"
        return json.loads(got.stdout or "{}"), ""

    places, service_ips = [], set()
    for namespace, name in DNS_SERVICES:
        service, why = read("service", name, "-n", namespace)
        if why:
            r.unchecked(f"that the NetworkPolicy reaches the cluster's DNS: service {namespace}/{name}: {why}")
            return [], False
        selector = ((service or {}).get("spec") or {}).get("selector")
        if not selector:
            continue
        port = next((p for p in service["spec"].get("ports") or [] if p.get("port") == 53), None)
        pods, why = read("pods", "-n", namespace, "-l", ",".join(f"{k}={v}" for k, v in sorted(selector.items())))
        if port is None or not (pods or {}).get("items"):
            r.unchecked(f"that the NetworkPolicy reaches the cluster's DNS: no pod or port 53 found behind {namespace}/{name}" + (f": {why}" if why else ""))
            return [], False
        service_ips.add(service["spec"].get("clusterIP"))
        space, _ = read("namespace", namespace)
        space_labels = {**(((space or {}).get("metadata") or {}).get("labels") or {}), "kubernetes.io/metadata.name": namespace}
        target = port.get("targetPort") or 53
        for pod in pods["items"]:
            number, port_name = target, None
            if isinstance(target, str):
                port_name = target
                number = next((p["containerPort"] for c in pod["spec"]["containers"] for p in c.get("ports") or [] if p.get("name") == target), None)
            if number is None:
                r.unchecked(f"that the NetworkPolicy reaches the cluster's DNS: port {target} is not named on pod {pod['metadata']['name']}")
                return [], False
            places.append({"what": f"the DNS pods of {namespace}/{name} on port {number}", "namespace": namespace, "namespace_labels": space_labels,
                           "labels": pod["metadata"].get("labels") or {}, "ip": (pod.get("status") or {}).get("podIP"), "port": number, "port_name": port_name})
        break
    complete = True
    cache, why = read("daemonset", "node-local-dns", "-n", "kube-system")
    if why:
        r.unchecked(f"whether a node-local DNS cache answers the pods: {why}")
        complete = False
    elif cache:
        args = [x for c in cache["spec"]["template"]["spec"]["containers"] for x in c.get("args") or []]
        local = [ip.strip() for flag, value in zip(args, args[1:]) if flag == "-localip" for ip in value.split(",") if ip.strip()]
        if not local:
            r.unchecked("the address of the node-local DNS cache: its daemonset names no -localip")
            complete = False
        places += [{"what": f"the node-local DNS cache at {ip} port 53", "ip": ip, "port": 53} for ip in local]
    if not places:
        r.unchecked("that the NetworkPolicy reaches the cluster's DNS: no DNS service found (" + ", ".join("/".join(s) for s in DNS_SERVICES) + ")")
        return [], False
    # What each node writes into its pods: a cloud or node DNS service answers at an address no Service or daemonset shows.
    known = service_ips | {p["ip"] for p in places if p.get("labels") is None}
    nodes, why = read("nodes")
    names = [n["metadata"]["name"] for n in (nodes or {}).get("items") or []]
    other = set()
    for node in names:
        got = run(kube + ["get", "--raw", f"/api/v1/nodes/{node}/proxy/configz"])
        if got.returncode:
            why = got.stderr.strip() or "the read failed"
            break
        other |= set((json.loads(got.stdout).get("kubeletconfig") or {}).get("clusterDNS") or []) - known
    if why or not names:
        r.unchecked(f"which DNS address the nodes give their pods (needs get on nodes and nodes/proxy): {why or 'no node listed'}")
        complete = False
    places += [{"what": f"{ip} port 53, which the nodes give pods to ask", "ip": ip, "port": 53} for ip in sorted(other)]
    return places, complete


def check_dns(r, a, kube, new, values):
    """STOP when a policy the chart makes opens a DNS port and still does not reach the place this cluster answers names."""
    asked = int(((((values.get("security") or {}).get("networkPolicy") or {}).get("dns") or {}).get("port")) or 53)
    policies = [o for o in new if o.get("kind") == "NetworkPolicy" and any(
        p.get("port") in (53, asked) for rule in (o.get("spec") or {}).get("egress") or [] for p in rule.get("ports") or [])]
    if not policies:
        return
    places, complete = dns_places(r, kube)
    if not places:
        return
    missed = {}
    for o in policies:
        own = o["metadata"].get("namespace") or a.namespace
        for place in places:
            if not any(reaches(rule, place, own) for rule in o["spec"]["egress"]):
                missed.setdefault(place["what"], []).append(o["metadata"]["name"])
    for what, names in missed.items():
        r.missing(f"the cluster's DNS is at {what}, which NetworkPolicy {', '.join(sorted(set(names)))} does not reach: name that place in "
                  "security.networkPolicy.dns.to and dns.port, and write `- clusterDNS: true` in egress lists of your own "
                  "(deploy/helm/README.md, Cluster DNS)")
    if not missed and complete:  # a part that was not read is already NOT CHECKED, and no OK stands beside it
        r.ok(f"NetworkPolicy {', '.join(sorted(o['metadata']['name'] for o in policies))} reaches the cluster's DNS: " + "; ".join(sorted({p["what"] for p in places})))


def cmd_check(a):
    r = Report()
    kube = ["kubectl", "--context", a.context]
    helm = ["helm", "--kube-context", a.context, "-n", a.namespace]
    version = json.loads(must(kube + ["version", "-o", "json"])).get("serverVersion", {}).get("gitVersion", "")
    server = version_tuple(version)[:2]
    if server >= (1, 26):
        r.ok(f"Kubernetes {version}")
    else:
        r.missing(f"Kubernetes {version or 'of an unknown version'}: 1.26 or later is needed")

    namespace = run(kube + ["get", "namespace", a.namespace, "-o", "name"])
    ns_absent = namespace.returncode != 0 and "NotFound" in namespace.stderr  # a refused read says nothing about whether it exists
    listed = json.loads(must(helm + ["list", "--deployed", "--failed", "--pending", "--filter", f"^{re.escape(a.release)}$", "-o", "json"]))
    current = listed[0] if listed else None
    print(f"This is {'an upgrade of release ' + a.release if current else 'a new install'} in namespace {a.namespace}.")

    verb = "upgrade" if current else "install"
    done = run(helm + [verb, a.release, a.chart, "--dry-run=server", "-o", "json"] + value_args(a))
    if done.returncode:
        r.missing(f"the chart does not render with these values: {done.stderr.strip()}")
        return finish(r, a, verb)
    release = json.loads(done.stdout)
    manifest = release.get("manifest", "")

    with tempfile.TemporaryDirectory(prefix="loki-check.") as tmp:
        # With no namespace on the command, an object that names none gets the context's own; those are moved to the release's below.
        own = run(kube + ["config", "view", "--minify", "-o", "jsonpath={..namespace}"]).stdout.strip() or "default"

        def objects_of(text, name):
            path = os.path.join(tmp, name)
            with open(path, "w") as f:
                f.write(text)
            read = run(kube + ["create", "--dry-run=client", "-f", path, "-o", "json"])
            unknown = sorted(set(re.findall(r'no matches for kind "([^"]+)" in version "([^"]+)"', read.stderr)))
            if read.returncode and not unknown:
                raise Stop(f"kubectl could not read the {name}: {read.stderr.strip()}")
            objects = json_stream(read.stdout)
            explicit = writes_namespace(text)
            for o in objects:
                if o.get("metadata", {}).get("namespace") == own and key_of(o) not in explicit:
                    o["metadata"]["namespace"] = a.namespace
            return objects, unknown

        new, unknown = objects_of(manifest, "new-manifest.yaml")
        for kind, api in unknown:
            r.missing(f"the cluster does not know {kind} ({api}): install the add-on that provides it, or turn that value off")
        if not unknown:
            r.ok(f"the cluster knows all {len(new)} objects the chart makes")

        if namespace.returncode and not ns_absent:
            r.unchecked(f"whether namespace {a.namespace} exists: {namespace.stderr.strip()}")
        elif ns_absent:
            if not any(key_of(o) == ("Namespace", a.namespace) for o in new):
                r.warn(f"namespace {a.namespace} does not exist: create it, and the Secrets in it, before helm install")

        resources = sorted({(o["kind"].lower(), o["apiVersion"].rpartition("/")[0], o["metadata"].get("namespace") or a.namespace) for o in new})
        denied = []
        for kind, group, where in resources:
            resource = f"{kind}.{group}" if group else kind
            for action in ["create", "patch"] if current else ["create"]:
                if run(kube + ["auth", "can-i", action, resource, "-n", where]).stdout.strip() != "yes":
                    denied.append(f"{action} {resource} in {where}")
        if denied:
            r.missing("your account may not " + ", ".join(denied))
        else:
            r.ok("your account may make these objects")

        made = {key_of(o) for o in new}
        for name, keys in sorted(secret_refs(new).items()):
            if ("Secret", name) in made:
                continue
            # Key names only: no value leaves the cluster.
            got = run(kube + ["get", "secret", name, "-n", a.namespace, "-o", "go-template={{range $k, $v := .data}}{{$k}}{{\"\\n\"}}{{end}}"])
            if got.returncode and "NotFound" not in got.stderr:
                r.unchecked(f"Secret {name}: {got.stderr.strip()}")
                continue
            if got.returncode:
                r.missing(f"Secret {name} is not in namespace {a.namespace}" + (f" (needs keys: {', '.join(sorted(keys))})" if keys else ""))
                continue
            absent = sorted(keys - set(got.stdout.split()))
            if absent:
                r.missing(f"Secret {name} has no key {', '.join(absent)}")
            else:
                r.ok(f"Secret {name}")

        claims = {name for kind, name in made if kind == "PersistentVolumeClaim"}
        for o in new:
            for v in pod_spec(o).get("volumes") or []:
                claim = (v.get("persistentVolumeClaim") or {}).get("claimName")
                if claim and claim not in claims:
                    claims.add(claim)
                    if run(kube + ["get", "pvc", claim, "-n", a.namespace, "-o", "name"]).returncode:
                        r.missing(f"claim {claim} is named in your values and is not in namespace {a.namespace}")

        classes = run(kube + ["get", "storageclass", "-o", "json"])
        classes = json.loads(classes.stdout)["items"] if not classes.returncode else None
        for o in new:
            if o["kind"] != "PersistentVolumeClaim":
                continue
            name, spec = o["metadata"]["name"], o.get("spec") or {}
            if "ReadWriteOncePod" in (spec.get("accessModes") or []) and server < (1, 29):
                r.missing(f"claim {name} asks for ReadWriteOncePod, which needs Kubernetes 1.29: set its accessMode to ReadWriteOnce")
            if run(kube + ["get", "pvc", name, "-n", a.namespace, "-o", "name"]).returncode == 0:
                continue
            wanted = spec.get("storageClassName")
            if classes is None:
                r.unchecked(f"storage for claim {name}: your account may not list storage classes")
            elif wanted and wanted not in {c["metadata"]["name"] for c in classes}:
                r.missing(f"storage class {wanted} for claim {name} does not exist")
            elif not wanted and not any((c["metadata"].get("annotations") or {}).get("storageclass.kubernetes.io/is-default-class") == "true" for c in classes):
                r.missing(f"claim {name} names no storage class and the cluster has no default one")
        if server < (1, 31) and any("podFailurePolicy" in json.dumps(o.get("spec")) for o in new):
            r.warn("before Kubernetes 1.31 a build that can only fail is retried up to the Job's backoffLimit")

        old = check_upgrade(r, a, helm, current, release, new, objects_of) if current else None
        check_dns(r, a, kube, new, release.get("config") or {})

        if not ns_absent and not unknown:
            try_objects(r, a, kube, new, old, tmp, helm)
        else:
            r.unchecked("whether the cluster accepts the objects: the namespace or a kind is not there yet")

    hooks = "\n".join(h.get("manifest", "") for h in release.get("hooks") or [])
    r.unchecked("that every node can pull: " + ", ".join(images_in(manifest + "\n" + hooks)))
    r.unchecked("that the network plugin enforces NetworkPolicy, and that an outside database or model server answers")
    return finish(r, a, verb)


def refused_server_side(r, a, helm, what):
    """The running objects carry rolling settings the cluster filled in, which the release never set. A client-side upgrade removes
    them; a server-side one cannot, and helm 4 applies on the server side every release it installed that way."""
    got = run(helm + ["get", "metadata", a.release, "-o", "json"])
    method = json.loads(got.stdout).get("applyMethod") if not got.returncode else None
    if method == "ssa" and version_tuple(run(["helm", "version", "--short"]).stdout.strip())[:1] >= (4,):
        r.missing(f"{what}, which helm refuses on a release it applies on the server side: upgrade to this chart with the values the "
                  "release runs now, then with these")
    else:
        r.warn(f"{what}: a helm that applies on the server side may refuse this")


def try_objects(r, a, kube, new, old, tmp, helm):
    """Asks the cluster to take every change without saving it: immutable fields, admission rules and quotas answer here. old is the
    running release's objects, or None for an install. An object the release already has is tried as the change from old to new, as
    helm sends it; the rest are tried as new ones."""
    before = {key_of(o): o for o in old or []}
    fresh, answers = [], []
    for at, o in enumerate(new):
        was = before.get(key_of(o))
        if not was:
            fresh.append(o)
            continue
        patch = merge_patch(was, o)
        if o["kind"] == "Deployment" and ((o.get("spec") or {}).get("strategy") or {}).get("type") == "Recreate":
            strategy = (was.get("spec") or {}).get("strategy") or {}
            patch["spec"]["strategy"]["rollingUpdate"] = None
            if strategy.get("type") != "Recreate" and not strategy.get("rollingUpdate"):
                refused_server_side(r, a, helm, f"Deployment {key_of(o)[1]} moves to Recreate")
        path = os.path.join(tmp, f"change-{at}.json")
        with open(path, "w") as f:
            json.dump(patch, f)
        group, _, api = o["apiVersion"].rpartition("/")
        resource = o["kind"].lower() + (f".{api}.{group}" if group else "")
        where = o["metadata"].get("namespace") or a.namespace
        # From a file: a Secret's values are not put on a command line.
        tried = run(kube + ["patch", resource, o["metadata"]["name"], "-n", where, "--type=merge", "--patch-file", path, "--dry-run=server"])
        if tried.returncode and "(NotFound)" in tried.stderr:
            fresh.append(o)
        else:
            answers.append(tried)
    if fresh:
        path = os.path.join(tmp, "new-objects.json")
        with open(path, "w") as f:
            json.dump({"apiVersion": "v1", "kind": "List", "items": fresh}, f)
        answers.append(run(kube + ["create", "--dry-run=server", "-f", path]))
    later = {key_of(o)[1] for o in new if o["kind"] == "Namespace"}
    refused = 0
    for tried in answers:
        for line in tried.stderr.splitlines():
            if line.startswith("Warning:"):
                r.warn(line.partition(": ")[2])
            elif any(f'namespaces "{n}" not found' in line for n in later):
                r.unchecked(f"an object of a namespace the chart makes: {line}")
            elif "AlreadyExists" in line or "already exists" in line:
                r.warn(f"already in the cluster, and helm takes it over only if it carries this release's marks: {line}")
            elif tried.returncode:
                refused += 1
                r.missing(f"the cluster would refuse: {line}")
    if not refused:
        r.ok("the cluster accepts the objects (tried, not saved)")


def check_upgrade(r, a, helm, current, release, new, objects_of):
    if current.get("status") != "deployed":
        r.warn(f"the release is {current.get('status')}: look at helm history before upgrading")
    old_app = current.get("app_version", "")
    new_app = ((release.get("chart") or {}).get("metadata") or {}).get("appVersion", "")
    print(f"Chart {current.get('chart')} with version {old_app} becomes version {new_app}.")
    if version_tuple(new_app) < version_tuple(old_app):
        r.missing(f"{new_app} is older than {old_app}: a newer Hub changes its store and an older one cannot use it. Restore a copy made before the upgrade instead")
    old, _ = objects_of(must(helm + ["get", "manifest", a.release]), "current-manifest.yaml")
    new_by = {key_of(o): o for o in new}

    for o in old:
        if key_of(o) in new_by:
            continue
        kind, name = key_of(o)
        kept = (o.get("metadata", {}).get("annotations") or {}).get("helm.sh/resource-policy") == "keep"
        if kept:
            r.ok(f"{kind} {name} is no longer in the chart and is kept")
        elif kind in ("PersistentVolumeClaim", "Secret"):
            r.missing(f"the upgrade deletes {kind} {name} and what is in it: copy it out, or keep it with your values")
        else:
            r.warn(f"the upgrade removes {kind} {name}")

    for o in old:
        other = new_by.get(key_of(o))
        if other and o["kind"] == "Secret":
            before, after = (o.get("data") or {}).get("LOKI_CONTROL_TOKEN"), (other.get("data") or {}).get("LOKI_CONTROL_TOKEN")
            if before and after and base64.b64decode(before) != base64.b64decode(after):
                r.warn("the Hub's token changes: every worker and connected computer needs the new one")

    hub, env, store = hub_of(old)
    new_hub, new_env, new_store = hub_of(new)
    # Also when the new values render no Hub at all: the record ends with the pod either way.
    if hub and store[:2] == ("file", None):
        r.missing("the Hub's record is inside the running pod and ends with it: copy it out first (deploy/helm/README.md, Upgrade)")
    if hub and new_hub:
        image, new_image = hub.get("image", ""), new_hub.get("image", "")
        if image != new_image:
            was, will = image_version(image), image_version(new_image)
            if was is None or will is None:
                r.unchecked(f"whether the Hub image gets older ({image} becomes {new_image}): a version cannot be read from both. An older Hub cannot use a newer store")
            elif will < was:
                r.missing(f"the Hub image {new_image} is older than the running {image}: an older Hub cannot use a newer store. Check image.tag and image.digest in your values")
        if store[:2] == ("file", None):
            pass  # said above
        elif store[0] == "file" and new_store[0] == "database":
            r.warn("the database starts empty: no run moves into it from the Hub's file")
        elif store[0] == "file" and store[1] != new_store[1]:
            r.missing(f"the Hub's record is on claim {store[1]} and the new version does not mount it")
        elif store[0] == "file" and store != new_store:
            r.missing(f"the Hub's record is the file {store[2]} on claim {store[1]} and the new version opens {new_store[2]} there")
        elif store[0] == "database" and new_store[0] == "file":
            r.missing("the running Hub keeps its record in a database and these values do not name it")
        elif store != new_store:
            r.warn(f"the database address is read from Secret {store[1]} key {store[2]} now and from Secret {new_store[1]} key {new_store[2]} after. "
                   "If the two name different databases, the Hub starts without its runs, users and tokens: compare them first")
        else:
            r.ok("the Hub keeps its record where it is")
        if "LOKI_SECRET_HOME" in new_env and "LOKI_SECRET_HOME" not in env:
            r.warn("keys handed over in Settings are inside the running pod: copy them out first (deploy/helm/README.md, Upgrade)")

    old_values = json.loads(must(helm + ["get", "values", a.release, "-o", "json"])) or {}
    dropped = sorted(leaf_paths(old_values) - leaf_paths(release.get("config") or {}))
    if dropped:
        r.warn("set on the running release and not by this upgrade, so they go back to the chart's own: " + ", ".join(dropped))

    if not a.copy:
        r.warn("no copy named. helm rollback does not put the database back: take one first and pass it with --copy")
    else:
        try:
            with open(a.copy + ".sha256") as f:
                want = f.read().split()[0]
            if sha256(a.copy) == want:
                r.ok(f"copy {a.copy} matches its checksum")
            else:
                r.missing(f"copy {a.copy} does not match {a.copy}.sha256")
        except (OSError, IndexError):
            r.missing(f"copy {a.copy} or {a.copy}.sha256 cannot be read")
    return old


def finish(r, a, verb):
    print()
    if r.blocked:
        print(f"{r.blocked} thing(s) in the way. Nothing was changed.")
        return 1
    command = ["helm", verb, a.release, a.chart, "--kube-context", a.context, "-n", a.namespace]
    for f in a.values:
        command += ["-f", f]
    if a.set:
        # A value may be a key, so it is not printed back, and a command without it would do something else.
        print(f"Nothing seen in the way. Nothing was changed. To go on, run helm {verb} with the same chart, release, context, namespace,")
        print("-f files and --set arguments that you gave this check. No command is printed, because a --set value may be a key.")
    else:
        print("Nothing seen in the way. Nothing was changed. To go on:")
        print("  " + shlex.join(command))
    return 0


def main():
    top = argparse.ArgumentParser(prog="cluster.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    subs = top.add_subparsers(dest="command", required=True)
    for name, handler in (("images", cmd_images), ("bundle", cmd_bundle), ("load", cmd_load), ("check", cmd_check)):
        p = subs.add_parser(name)
        p.set_defaults(handler=handler)
        if name in ("bundle", "load"):
            p.add_argument("dir")
        if name == "load":
            p.add_argument("--registry", required=True)
            p.add_argument("--values-out", default="mirror-values.yaml")
            continue
        p.add_argument("--chart", required=True)
        p.add_argument("-f", "--values", action="append", default=[])
        p.add_argument("--set", action="append", default=[])
        if name == "bundle":
            p.add_argument("--platform", required=True, help="what the cluster's nodes run, such as linux/amd64")
        if name == "check":
            p.add_argument("--context", required=True)
            p.add_argument("-n", "--namespace", required=True)
            p.add_argument("--release", required=True)
            p.add_argument("--copy", help="the copy of the Hub taken before an upgrade, with its .sha256 beside it")
    a = top.parse_args()
    try:
        return a.handler(a)
    except Stop as why:
        print(f"cluster.py: {why}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
