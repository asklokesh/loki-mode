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
#  24. values-enterprise.yaml: swap the backup for shutil.copyfile: the backup leg fails.
#  25. configmap.yaml: read config.airgap as truthy again: the old-typed values leg fails.
#  26. _helpers.tpl: refuse only the control token key in env lists: 20 route-and-name legs fail.
#  27. docker-compose.enterprise.yml: backup copy to /tmp again: the compose backup-location leg fails.
#  28. values-enterprise.yaml: writableDirSizeLimit "": the backup-location and sizeLimit legs fail.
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

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need python3
cd "$ROOT" || exit 2

echo "TEST: Docker COPY and release zip sources exist"

out="$(python3 -I - "$ROOT" <<'PY'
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
    toks = [t for t in shlex.split(m.group(1), comments=True) if not t.startswith("-") and t != "||" and t != "true"]
    toks = [t for t in toks if not t.startswith(("release/", "$", ">", "2>"))]
    srcs += toks[:-1] if len(toks) > 1 else []
srcs = [s for s in srcs if not s.startswith(("release", "$"))]
missing = [s for s in dict.fromkeys(srcs) if not exists(s) and s != "LICENSE"]
res("release.yml zip step: %d copied sources exist in git" % len(set(srcs)), missing)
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
LTS_INSTALL="bun install --frozen-lockfile --ignore-scripts --cwd"
for df in docker/Dockerfile deploy/hub/Dockerfile; do
    c="$(grep -nE '^COPY loki-ts/package\.json loki-ts/bun\.lock /src/loki-ts/$' "$ROOT/$df" | head -1 | cut -d: -f1)"
    i="$(grep -nE "^RUN $LTS_INSTALL /src/loki-ts\$" "$ROOT/$df" | head -1 | cut -d: -f1)"
    b="$(grep -nE '^RUN bun run build:all$' "$ROOT/$df" | head -1 | cut -d: -f1)"
    if [ -n "$c" ] && [ -n "$i" ] && [ -n "$b" ] && [ "$c" -lt "$i" ] && [ "$i" -lt "$b" ]; then ok "$df: installs loki-ts's packages before it builds the Hub"; else bad "$df: does not install loki-ts's packages before it builds the Hub (copy line ${c:-none}, install line ${i:-none}, build line ${b:-none})"; fi
done
if command -v bun >/dev/null 2>&1; then
    CP="$T/cp-build"; mkdir -p "$CP/packages" "$CP/loki-ts"
    cp -R "$ROOT/packages/control-plane" "$CP/packages/control-plane"; rm -rf "$CP/packages/control-plane/node_modules" "$CP/packages/control-plane/dist"
    cp -R "$ROOT/loki-ts/src" "$ROOT/loki-ts/data" "$ROOT/loki-ts/package.json" "$ROOT/loki-ts/bun.lock" "$CP/loki-ts/"; cp -R "$ROOT/schemas" "$CP/schemas"
    mkdir -p "$CP/autonomy/lib"; cp "$ROOT/autonomy/lib/secret-paths.json" "$CP/autonomy/lib/"
    if (cd "$CP/packages/control-plane" && timeout 300 bun install --frozen-lockfile >"$T/cp-install.log" 2>&1) && timeout 300 $LTS_INSTALL "$CP/loki-ts" >>"$T/cp-install.log" 2>&1; then
        if (cd "$CP/packages/control-plane" && timeout 300 bun run build:server >"$T/cp-build.log" 2>&1); then
            ok "control-plane server bundles with the packages the Docker build stages install"
        else
            bad "control-plane server does not bundle with the packages the Docker build stages install: $(grep -m1 -E 'error' "$T/cp-build.log")"
        fi
    else
        echo "  SKIP: control-plane bundle: bun install failed (offline?)"
    fi
else
    echo "  SKIP: control-plane bundle: bun is not installed"
fi

# --- lane IMAGE: the bundled server started the way the Hub image starts it. The layout and the ENV are read from the runtime stage of
# deploy/hub/Dockerfile (its COPY lines and ENV), not restated here: /app maps to the test dir, the /data volume to volume/, PORT to 0
# (any free port). The UI is not built here: a probe page always stands in for ui/dist. ---
if [ -n "${CP:-}" ] && [ -f "$CP/packages/control-plane/dist/server.js" ]; then
    HA="$T/hubapp"; mkdir -p "$HA/volume"
    python3 -I - "$ROOT/deploy/hub/Dockerfile" "$HA" "$CP" "$ROOT" > "$T/hub-layout.txt" <<'PY'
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
                # ui/dist: always the probe page (a tree with a built UI would otherwise copy a page without the probe marker)
                if [ "${b%/ui/dist}" != "$b" ]; then mkdir -p "$b"; printf '<!doctype html><title>hub-layout-probe</title>\n' > "$b/index.html"
                elif [ -e "$a" ]; then cp -R "$a" "$b"
                else layout_bad="$layout_bad missing:$a"; fi ;;
        esac
    done < "$T/hub-layout.txt"
    if [ -z "$layout_bad" ] && [ "${#HENV[@]}" -ge 3 ] && [ -f "$HUB_MAIN" ]; then ok "Hub layout: the runtime stage's COPY lines, ENV and CMD map onto the bundle tree (${#HENV[@]} ENV)"; else bad "Hub layout: could not lay out the runtime stage:$layout_bad (ENV ${#HENV[@]}, CMD ${HUB_MAIN:-none})"; fi
    hub_env() { env -i PATH="$PATH" HOME="$T/home" LOKI_CONTROL=0 "${HENV[@]}" "$@"; }
    hub_env timeout 15 bun "$HUB_MAIN" > "$T/hub-refuse.out" 2> "$T/hub-refuse.err"; rc=$?
    if [ "$rc" -eq 2 ] && grep -q "refusing to listen on 0.0.0.0 without LOKI_CONTROL_TOKEN" "$T/hub-refuse.err" && [ ! -e "$HA/volume/control.db" ]; then
        ok "Hub image ENV with no token: the server refuses (exit 2, names LOKI_CONTROL_TOKEN) before it creates the database"
    else
        bad "Hub image ENV with no token was not refused as expected (rc=$rc, db exists: $([ -e "$HA/volume/control.db" ] && echo yes || echo no)): $(head -c 200 "$T/hub-refuse.err")"
    fi
    # env execs bun in place, so $! is the server's own PID (a backgrounded shell function would leave bun as a grandchild that kill misses).
    env -i PATH="$PATH" HOME="$T/home" LOKI_CONTROL=0 "${HENV[@]}" LOKI_CONTROL_HOST=127.0.0.1 LOKI_CONTROL_TOKEN=hub-probe-token bun "$HUB_MAIN" > "$T/hub-run.log" 2>&1 &
    hub_pid=$!
    url=""
    for _ in $(seq 1 150); do
        url="$(sed -n 's/^loki-control listening on \(http:[^ ]*\)$/\1/p' "$T/hub-run.log")"; url="${url%/}"
        [ -n "$url" ] && break
        kill -0 "$hub_pid" 2>/dev/null || break
        sleep 0.2
    done
    if [ -n "$url" ]; then
        ready="$(curl -s -m 5 "$url/ready")"
        has "Hub layout: /ready answers ready once the database is open" "$ready" '"ready":true'
        health="$(curl -s -m 5 "$url/health")"
        has "Hub layout: /health reports the VERSION file the image copies" "$health" "\"version\":\"$(tr -d '[:space:]' < "$ROOT/VERSION")\""
        has "Hub layout: / serves the UI from ../ui/dist" "$(curl -s -m 5 "$url/")" "hub-layout-probe"
        c1="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url/v1/runs")"
        c2="$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer hub-probe-token' "$url/v1/runs")"
        if [ "$c1" = 401 ] && [ "$c2" = 200 ]; then ok "Hub layout: /v1/runs needs the token (401 without, 200 with)"; else bad "Hub layout: /v1/runs answered $c1 without the token and $c2 with it"; fi
    else
        bad "Hub layout: the server did not start with a token: $(head -c 300 "$T/hub-run.log")"
    fi
    kill "$hub_pid" 2>/dev/null; wait "$hub_pid" 2>/dev/null
    if kill -0 "$hub_pid" 2>/dev/null; then bad "Hub layout: the test server (pid $hub_pid) outlived its kill"; kill -9 "$hub_pid" 2>/dev/null; fi
else
    echo "  SKIP: Hub runtime legs: the control-plane bundle was not built above"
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
    if not (body and stop in body and "control.db-wal" in body and "control.db-shm" in body and body.index(stop) < body.index("control.db-wal")):
        rst.append(rel)
res("both enterprise files document a restore that stops the server first and removes -wal and -shm", rst)
bound = []
for rel in ("deploy/helm/README.md", "docs/air-gapped.md", "deploy/docker-compose/README.md", "wiki/Enterprise-Setup.md"):
    t = re.sub(r"\s+", " ", open(os.path.join(root, rel)).read())
    if "one Control Plane on a SQLite file" not in t or "control-plane-container.md" not in t:
        bound.append(rel)
res("install docs say these profiles run one Control Plane on a file, and where several on a database are set up (4 files)", bound)
# The backup copy lands on a disk the tool can read back: compose writes it to the projects volume (not the store
# directory, not the tmpfs /tmp, which docker cp cannot copy and which counts against mem_limit) and streams it out;
# the Helm profile writes to a disk-backed emptyDir /tmp with a sizeLimit.
bk = [l for l in co.split("\n") if l.startswith("#") and ("python3 -c" in l or "control-backup" in l)]
cobad = [] if any("/workspace/.loki/backups/control-backup.db" in l for l in bk) else ["no copy on the projects volume"]
cobad += [l.strip()[:60] for l in bk if "/tmp/" in l or " cp " in l or "/workspace/.loki/control/control-backup" in l]
res("docker-compose.enterprise.yml: the backup copy goes to the projects volume and is streamed out (not tmpfs, not docker cp)", cobad)
res("values-enterprise.yaml: the backup writes to the disk-backed /tmp emptyDir with a size limit",
    need(ent, [r"^  writableDirSizeLimit: \d+Gi$", r"python3 -c .* /tmp/control-backup\.db$", r"-- cat /tmp/control-backup\.db > "]))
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

# The documented backup takes a consistent copy of a live WAL database: run the exact one-liner from each file under a
# concurrent writer, then check it calls SQLite's online backup API and that the copy passes integrity_check.
python3 -I - "$ROOT" "$T" > "$T/e3-backup.res" 2>&1 <<'PY'
import os, re, sqlite3, subprocess, sys
root, tmp = sys.argv[1], sys.argv[2]
def res(label, bad):
    print(("OK " if not bad else "NO ") + label + ((" :: " + " ".join(bad)) if bad else ""))
for rel in ("deploy/helm/autonomi/values-enterprise.yaml", "deploy/docker-compose/docker-compose.enterprise.yml"):
    m = re.search(r"python3 -c '([^']+)'", open(os.path.join(root, rel)).read())
    if not m:
        res("%s: documented backup command found" % rel, ["missing"]); continue
    code = m.group(1)
    bad = [] if ".backup(" in code and not re.search(r"shutil|copyfile|open\(", code) else ["not the online backup API"]
    db, out = os.path.join(tmp, "e3-live.db"), os.path.join(tmp, "e3-copy.db")
    for f in (db, db + "-wal", db + "-shm", out):
        if os.path.exists(f): os.remove(f)
    c = sqlite3.connect(db); c.execute("pragma journal_mode=wal"); c.execute("create table t(i integer, pad text)"); c.commit(); c.close()
    w = subprocess.Popen([sys.executable, "-I", "-c", "import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=5)\nfor i in range(4000):\n c.execute('insert into t values(?,?)',(i,'x'*200)); c.commit()", db])
    r = subprocess.run([sys.executable, "-I", "-c", code, db, out], capture_output=True, text=True, timeout=120)
    w.wait()
    if r.returncode != 0 or r.stdout.strip() != "ok":
        bad.append("rc=%d out=%s" % (r.returncode, (r.stdout + r.stderr).strip()[:120]))
    elif sqlite3.connect(out).execute("pragma integrity_check").fetchone()[0] != "ok":
        bad.append("copy fails integrity_check")
    res("%s: the documented backup uses SQLite's online backup API and copies a live WAL database consistently" % rel, bad)
PY
e3res < "$T/e3-backup.res"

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
    [m for m, ok in (("policy", npol), ("from", re.search(r"(?m)^      from:\n        - podSelector: \{\}$", npol)), ("no allow-all egress", not re.search(r"(?m)^    - \{\}$", npol))) if not ok])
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
    ha=("${E[@]}" -f "$H/values-enterprise-ha.yaml" --set controlplane.database.existingSecret=hub-db)
    for setting in controlplane.replicas=1 controlplane.database.existingSecret=loki-control worker.enabled=true controlplane.tenancy=false \
        'controlplane.extraEnv[0].name=LOKI_CONTROL_REQUIRE_POSTGRES' 'controlplane.extraEnv[0].name=LOKI_QUEUE' security.networkPolicy.egress=null; do
        if helm template rel "$H" "${ha[@]}" --set "$setting" >/dev/null 2>&1; then bad "enterprise HA accepted $setting"; else ok "enterprise HA refused $setting"; fi
    done
    t="$(helm template rel "$H" --set controlplane.replicas=2 --set controlplane.database.existingSecret=hub-db --set worker.enabled=false 2>&1)"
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
else
    echo "  SKIP: install profile render legs: helm is not installed (the static legs above still ran)"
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
    echo "  SKIP: Hub chart legs: helm is not installed"
fi

# --- #793: what an install with the default values is, what an upgrade keeps, and the exercise script ---
mounts="$(sed -n '/^RUN mkdir -p \/workspace/,/[^\\]$/p' "$ROOT/docker/Dockerfile")"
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
    t="$(helm template rel "$H" --set worker.spec=acme/shop#1 2>&1)"; rc=$?
    [ "$rc" != 0 ] && grep -q 'Set worker.mode=job' <<< "$t" && ok "worker.spec without job mode is refused, naming the setting (0.1.0 ran it by default)" || bad "worker.spec in deployment mode rendered: rc $rc"
    jn() { helm template rel "$H" --set secrets.controlToken=E3PINNED --set worker.mode=job "$@" | sed -n '/^kind: Job/,/^spec:/s/^  name: //p'; }
    j1="$(jn)"; j2="$(jn)"; j3="$(jn --set image.tag=99.0.0)"
    [ -n "$j1" ] && [ "$j1" = "$j2" ] && [ "$j1" != "$j3" ] && ok "job mode: the same values keep the Job, and a new image makes a new one (Kubernetes refuses a changed pod in the same Job)" || bad "job mode names: '$j1' '$j2' '$j3'"
    t="$(helm template rel "$H" --set secrets.controlToken=E3PINNED --set keda.enabled=true 2>&1)"; t2="$(helm template rel "$H" --set secrets.controlToken=E3PINNED --set keda.enabled=true --set keda.minReplicaCount=1 2>&1)"
    grep -q 'selectPolicy: Disabled' <<< "$t" && ! grep -q 'selectPolicy: Disabled' <<< "$t2" && ok "queue scaling: with minReplicaCount 0 no single pod is removed while others build; with 1 or more it can scale in" || bad "queue scaling: scale-in rules are wrong"
    for f in production ha; do check "helm lint: values-$f.yaml" helm lint "$H" -f "$H/values-$f.yaml"; done
    if helm package "$H" --version 9.8.7 --app-version 9.8.7 --destination "$T" >/dev/null 2>&1 && helm template rel "$T/autonomi-9.8.7.tgz" --set secrets.controlToken=E3PINNED > "$T/pk.yaml" 2>&1; then
        [ "$(grep -c 'image: asklokesh/loki-mode:9.8.7$' "$T/pk.yaml")" = 2 ] && ok "the packaged chart renders with the image of its own release" || bad "the packaged chart does not use its release's image: $(grep 'image:' "$T/pk.yaml" | tr '\n' ' ')"
    else bad "the chart does not package or the package does not render"; fi
else
    echo "  SKIP: default-install legs: helm is not installed"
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
  *"component=controlplane"*) cat "$EX_DIR/uid" ;;
  *"component=worker"*) if [ -f "$EX_DIR/keda" ]; then [ "$EX_BAD" = scale ] && exit 0; printf 'header = "Authorization: Bearer exercise-token"\n' | curl -s --config - "$EX_URL/v1/queue/stats" | python3 -I -c 'import json, sys
for i in range(min(3, json.load(sys.stdin)["workers_wanted"])): print("pod-%d" % i)'
    else echo pod-0; fi ;;
  *"get crd"*) [ "$EX_BAD" != nokeda ] ;;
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
    for how in "install:install" "test:install" "lose:data" "same:data" "scale:scaling"; do
        r="$(ex "${how%%:*}")"; grep -q "^FAIL  ${how#*:}: " <<< "$r" && grep -qx 'rc=1' <<< "$r" && ok "exercise: ${how%%:*} going wrong is a FAIL of the ${how#*:} step" || bad "exercise ${how%%:*}: $r"
    done
    bash "$ROOT/deploy/helm/exercise.sh" >/dev/null 2>&1; [ "$?" = 2 ] && ok "exercise: no cluster is assumed; without --context it does nothing" || bad "exercise without --context did not stop"
else
    echo "  SKIP: exercise legs: the Control Plane's dependencies are not installed"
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
    echo "  SKIP: compose override leg: docker compose is not installed"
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
    echo "  SKIP: doctor tmpfs store leg: needs Linux /proc/self/mountinfo and a writable /dev/shm"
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
    echo "  SKIP: airgap hole lookup leg: needs bun"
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
    echo "  SKIP: container tier legs: need bun and loki-ts/node_modules"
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
    echo "  SKIP: container executor legs: need bun and loki-ts/node_modules"
fi

finish
