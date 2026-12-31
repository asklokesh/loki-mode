#!/usr/bin/env bash
# Every file that advertises the release version agrees with VERSION: package.json,
# server.json (MCP registry, two places), the Claude plugin manifest,
# both Dockerfiles, the MCP package version, the Helm
# charts, and the committed Bun bundle (embedded at build time). Also runs the two
# manifest freshness checks release.yml already calls.
#
# Planted defect used to prove this test can fail: set "version" in server.json to
# the previous release (the drift that left the MCP registry stale for 30 releases);
# the server.json case and tests/test-server-json-current.sh must both fail.
# Reverted afterwards. Second planted defect: SDK_BUNDLED_CLAUDE_CODE back to 2.1.314 with the 0.3.316
# pin; the SDK_BUNDLED_CLAUDE_CODE case must fail. Third: docker/Dockerfile agent SDK back to 0.3.314 with the
# 0.3.318 pin; the Dockerfile case must fail.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$ROOT" || exit 2

echo "TEST: version consistency ($VERSION_NOW)"

[ -n "$VERSION_NOW" ] && ok "VERSION is $VERSION_NOW" || bad "VERSION is empty"

# expect <file> <fixed text> <min count>
expect() {
    local f="$1" text="$2" want="$3" n
    [ -f "$f" ] || { bad "$f is missing"; return; }
    n="$(grep -cF -- "$text" "$f")"
    [ "$n" -ge "$want" ] && ok "$f carries $text" || bad "$f does not carry $text (found $n line(s), want $want)"
}

expect SKILL.md "<!-- Loki Mode v$VERSION_NOW -->" 2
expect package.json "\"version\": \"$VERSION_NOW\"" 1
expect server.json "\"version\": \"$VERSION_NOW\"" 2
expect plugins/loki-mode/.claude-plugin/plugin.json "\"version\": \"$VERSION_NOW\"" 1
expect packages/loki-seal/.claude-plugin/plugin.json "\"version\": \"$VERSION_NOW\"" 1 # #918: the loki-seal plugin is published at the release version (release.yml publish-plugin). Plant: set it back to 0.1.0.
expect docker/Dockerfile "LABEL version=\"$VERSION_NOW\"" 1
expect docker/Dockerfile "org.opencontainers.image.version=\"$VERSION_NOW\"" 1
expect docker/Dockerfile.sandbox "LABEL version=\"$VERSION_NOW\"" 1
for c in deploy/helm/autonomi/Chart.yaml deploy/helm/control-plane/Chart.yaml; do
    [ -f "$c" ] && expect "$c" "appVersion: \"$VERSION_NOW\"" 1
done

n="$(cat loki-ts/dist/*.js | grep -c -F "\"$VERSION_NOW\"")"
[ "$n" -ge 1 ] && ok "the loki-ts/dist bundle embeds $VERSION_NOW" || bad "the loki-ts/dist bundle does not embed $VERSION_NOW (stale bundle)"

# The Agent SDK pin: both package.json files name one version, and SDK_BUNDLED_CLAUDE_CODE (advisor probing on the
# SDK route, runner/providers.ts) equals that SDK's claudeCodeVersion, so a bump that forgets the constant fails here.
sdk_root="$(python3 -c 'import json,sys; o=json.load(open(sys.argv[1]))["optionalDependencies"]; print(" ".join(sorted(set(o.values()))))' loki-ts/data/agent-sdk/package.json)" # the fetch pin (#901): the root package.json no longer carries the SDK
sdk_ts="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["dependencies"]["@anthropic-ai/claude-agent-sdk"])' loki-ts/package.json)"
[ -n "$sdk_root" ] && [ "$sdk_root" = "$sdk_ts" ] && ok "the fetch pin and loki-ts/package.json pin claude-agent-sdk $sdk_root" || bad "claude-agent-sdk pins differ: loki-ts/data/agent-sdk/package.json '$sdk_root', loki-ts/package.json $sdk_ts"
sdk_meta="loki-ts/node_modules/@anthropic-ai/claude-agent-sdk/package.json"
if [ -f "$sdk_meta" ]; then
    sdk_inst="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["version"], d["claudeCodeVersion"])' "$sdk_meta")"
    bundled="$(sed -n 's/^export const SDK_BUNDLED_CLAUDE_CODE = "\(.*\)";$/\1/p' loki-ts/src/runner/providers.ts)"
    [ "$sdk_inst" = "$sdk_ts $bundled" ] && ok "SDK_BUNDLED_CLAUDE_CODE $bundled matches the installed SDK $sdk_ts" || bad "installed SDK (version, claudeCodeVersion) is '$sdk_inst', want '$sdk_ts $bundled' (pin or SDK_BUNDLED_CLAUDE_CODE stale; run bun install --cwd loki-ts)"
else
    bad "$sdk_meta is missing (run bun install --cwd loki-ts --frozen-lockfile)"
fi
# Every other pin site of the two npm SDKs names the loki-ts/package.json version: the image install line
# (docker/Dockerfile, which pinned 0.3.314 / 1.3.0 while package.json moved on) and both lockfiles.
sdk_api="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["dependencies"]["@anthropic-ai/sdk"])' loki-ts/package.json)"
expect docker/Dockerfile "@anthropic-ai/claude-agent-sdk@$sdk_ts " 1
expect docker/Dockerfile "@anthropic-ai/sdk@$sdk_api " 1
expect loki-ts/bun.lock "\"@anthropic-ai/claude-agent-sdk@$sdk_ts\"" 1
expect loki-ts/bun.lock "\"@anthropic-ai/sdk@$sdk_api\"" 1
lock_pair="$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1]))["packages"]; print(" ".join(sorted(set(v["version"] for k,v in p.items() if "claude-agent-sdk-" in k))))' loki-ts/data/agent-sdk/package-lock.json)"
[ "$lock_pair" = "$sdk_ts" ] && ok "the fetch lock resolves every platform binary at claude-agent-sdk $sdk_ts" || bad "the fetch lock resolves '$lock_pair', want '$sdk_ts'"
root_sdk="$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1]))["packages"]; print(" ".join(k for k in p if "claude-agent-sdk" in k))' package-lock.json)"
[ -z "$root_sdk" ] && ok "package-lock.json carries no claude-agent-sdk package (the binary is fetched on first use)" || bad "package-lock.json carries $root_sdk"

# The freshness guard (scripts/dep-inventory.py --sdk-freshness, run it locally; no workflow runs it) is offline-testable:
# its self-test covers the grace, the dist-tag latest bound and the bundled Claude Code pin.
python3 scripts/dep-inventory.py --self-test >"$T/di.out" 2>&1 && ok "scripts/dep-inventory.py --self-test" || bad "scripts/dep-inventory.py --self-test: $(grep -E 'FAIL' "$T/di.out" | head -3 | tr '\n' ' ')"

# #918: release.yml has a publish-plugin job that fails the release (no continue-on-error), checks the manifest against the release version, and
# installs from the marketplace as a smoke. Plant: add `continue-on-error: true` under publish-plugin, or delete its marketplace add line.
pp="$(python3 - <<'PY'
import re
y = open(".github/workflows/release.yml").read()
m = re.search(r"\n  publish-plugin:\n(.*?)(?=\n  [a-z][a-z0-9-]*:\n|\Z)", y, re.S)
b = m.group(1) if m else ""
need = ["plugin.json", "claude plugin marketplace add", "claude plugin install loki-seal@loki-mode", "loki-seal.js"]
miss = [n for n in need if n not in b]
miss += [] if "\"release/loki-seal-${V}.tgz\"" in y else ["the tarball at gh release create (a published release takes no more files)"]
print("missing:" + ",".join(miss) if miss else ("continue-on-error" if "continue-on-error" in b else "ok") if b else "no job")
PY
)"
[ "$pp" = ok ] && ok "release.yml publish-plugin: manifest check, tarball, marketplace install smoke, and it fails the release" || bad "release.yml publish-plugin: $pp"
# The publishing part of release.yml ends at publishing-done, which lets the next release start: it waits for every job that publishes, no such job waits for
# a check, and an older version never takes a moving name. Plants: drop docker from its needs; put -t latest back in the fixed tags; unpin an action.
rp="$(python3 - "$T" <<'PY'
import hashlib, json, os, pathlib, re, shutil, subprocess, sys, tempfile, textwrap
y = open(".github/workflows/release.yml").read()
jobs = dict(re.findall(r"\n  ([a-z][a-z0-9-]*):\n(.*?)(?=\n  [a-z][a-z0-9-]*:\n|\Z)", y.split("\njobs:", 1)[1], re.S))
def needs(j):
    m = re.search(r"^    needs: (.*)$", jobs.get(j, ""), re.M)
    return set(re.findall(r"[a-z][a-z0-9-]*", m.group(1))) if m else set()
ends = {"publish-npm", "release", "update-homebrew", "publish-plugin", "publish-ts-sdk", "publish-python-sdk", "docker"}
after = {"verify-npm-registry", "recheck-npm-registry", "verify-sdk-registry", "publish-mcp-registry", "smoke-channels", "notify-slack"}
done, docker = jobs.get("publishing-done", ""), jobs.get("docker", "")
bad = []
def want(name, good):
    if not good:
        bad.append(name)
want("publishing-done needs", needs("publishing-done") == ends)
want("publishing-done always", "    if: ${{ always() }}\n" in done and "    permissions: {}\n" in done and "    name:" not in done.split("    steps:")[0])
want("a job in no part", set(jobs) == ends | after | {"pack-npm", "docker-build", "publishing-done"})
want("a publishing job waits for a check", not any(needs(j) & after for j in ends | {"pack-npm", "docker-build", "publishing-done"}))
want("signature and provenance in docker", "- name: Sign the image digest" in docker and "- name: Attest build provenance for the image digest" in docker)
release = jobs.get("release", "")
want("image SBOM from the pushed digest", "image SBOM" not in docker and "digest: ${{ steps.build.outputs.digest }}" in docker and "needs.docker.outputs.digest" in release)
want("inventory sources before immutable publication", {"docker", "pack-npm"} <= needs("release") and "if: ${{ !cancelled() }}" in release)
want("inventories at creation", 'gh release create ' in release and '"${inventories[@]}"' in release.split('gh release create ', 1)[1] and "gh release upload " not in y)
for job, folder, report in (("pack-npm", "sbom-out", "npm"), ("release", "sbom/image", "image")):
    steps = jobs.get(job, "")
    output = "output-file: ${{ runner.temp }}/" + folder + "/loki-mode-" + report + ".spdx.json"
    setup = re.search(r'mkdir -p [^\n]*"\$RUNNER_TEMP/' + folder + '"', steps)
    want(report + " SBOM directory exists before scan", setup and setup.end() < steps.find(output))
pack = jobs.get("pack-npm", "")
want("npm publishing independent of Docker", needs("publish-npm") == {"pack-npm"})
# Exercise the receipt steps. PATH has no system npm, git, registry
# client or release tools. Even the tag script lives in this private fixture.
publish = jobs["publish-npm"]
def release_step(job, title):
    _, step = job.split("      - name: " + title + "\n")
    return step.split("\n      - ", 1)[0]
def shell(step):
    # The block scalar ends at the first line indented less than it, as YAML reads it: a comment before the next step is not part of the script.
    return textwrap.dedent(re.match(r"(?:(?: {10}[^\n]*| *)\n)*(?: {10}[^\n]*)?", step.split("        run: |\n", 1)[1]).group(0))
pack_script = shell(release_step(pack, "Record the tarball sha256"))
publish_script = shell(release_step(publish, "Verify digest, publish under next, then move latest and next if highest"))
upload = release_step(pack, "Upload the tarball that is published")
download = release_step(publish, "Download the packed tarball")
want("immutable npm artifact handoff",
     "tgz_artifact: ${{ steps.digest.outputs.artifact }}" in pack and
     "tgz_sha256: ${{ steps.digest.outputs.sha256 }}" in pack and
     "name: ${{ steps.digest.outputs.artifact }}" in upload and "overwrite: true" not in upload and
     "name: ${{ needs.pack-npm.outputs.tgz_artifact }}" in download and
     "PACK_ARTIFACT: ${{ needs.pack-npm.outputs.tgz_artifact }}" in publish and
     "WANT_SHA256: ${{ needs.pack-npm.outputs.tgz_sha256 }}" in publish)
with tempfile.TemporaryDirectory(dir=sys.argv[1]) as tmp:
    base = pathlib.Path(tmp)
    tools = base / "bin"
    tools.mkdir()
    for tool in ("bash", "tr", "grep", "cut", "awk"):
        (tools / tool).symlink_to(pathlib.Path(shutil.which(tool)).resolve())
    (base / "VERSION").write_text("1.2.3\n")
    tarball = base / "npm-tarball/loki-mode-1.2.3.tgz"
    tarball.parent.mkdir()
    tarball.write_bytes(b"local package digest fixture")
    digest = hashlib.sha256(tarball.read_bytes()).hexdigest()
    output, summary, calls = (base / name for name in ("outputs", "summary", "calls"))
    (base / "scripts").mkdir()
    (base / "scripts/npm-dist-tags.sh").write_text(r'''
[[ "$1" == 1.2.3 && "$LOKI_DISTTAG_TRIES" == 2 ]] || exit 2
echo tags >> "$CALLS"
''')
    stub = r'''
sha256sum() {
    "$PYTHON" -IB -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest(), sys.argv[1])' "$1"
}
git() {
    case "$*" in
        "rev-parse HEAD") echo "$FIXTURE_HEAD" ;;
        # An annotated tag as the remote lists it: the tag object, then the commit it names. No tag is no line and exit 0.
        "ls-remote --tags origin refs/tags/v1.2.3 refs/tags/v1.2.3^{}")
            echo ls-remote >> "$CALLS"
            [[ "$TAG_AT" != unreadable ]] || return 128
            [[ -z "$TAG_AT" ]] || printf '%s\trefs/tags/v1.2.3\n%s\trefs/tags/v1.2.3^{}\n' cccccccccccccccccccccccccccccccccccccccc "$TAG_AT" ;;
        *) return 2 ;;
    esac
}
npm() {
    echo "$1" >> "$CALLS"
    case "$1" in
        publish) [[ "$#" == 6 && "$2" == "$RUNNER_TEMP/npm-tarball/loki-mode-1.2.3.tgz" &&
                    "${*:3}" == "--access public --tag next" && "$RESULT" == published ]] ;;
        view) case "$*" in
                  "view loki-mode@1.2.3 version --prefer-online") [[ "$RESULT" == preexisting ]] && echo 1.2.3 ;;
                  "view loki-mode@1.2.3 gitHead --prefer-online") [[ "$RESULT" == preexisting ]] && echo "$NPM_HEAD" ;;
                  *) return 2 ;;
              esac ;;
        *) return 2 ;;
    esac
}
'''
    env = dict(PATH=str(tools), HOME=tmp, PYTHON=sys.executable, CALLS=str(calls), RUNNER_TEMP=tmp,
               GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(summary), GITHUB_RUN_ID="1234", GITHUB_RUN_ATTEMPT="1",
               GITHUB_SHA="a"*40, FIXTURE_HEAD="a"*40,
               TAG_AT="", NPM_HEAD="a"*40)
    def invoke(script, **options):
        return subprocess.run(["bash", "-c", stub + script], cwd=tmp, env={**env, **options},
                              capture_output=True, text=True, timeout=10)
    packed = invoke(pack_script)
    values = dict(line.split("=",1) for line in output.read_text().splitlines())
    want("pack attempt binds the original tarball", packed.returncode == 0 and
         values == dict(sha256=digest, artifact="npm-tarball-1234-1"))
    env.update(WANT_SHA256=values["sha256"], PACK_ARTIFACT=values["artifact"], GITHUB_RUN_ATTEMPT="2")
    def publish_case(label, result, rc, actions, says="", **overrides):
        summary.write_text("")
        output.write_text("")
        calls.write_text("")
        proc = invoke(publish_script, RESULT=result, **overrides)
        logs = proc.stdout + proc.stderr
        note = summary.read_text()
        receipts = re.findall(r"^LOKI_NPM_PUBLISH (.*)$", logs, re.M)
        good = proc.returncode == rc and calls.read_text().splitlines() == actions and says in logs
        if rc == 0 and result == "published":
            attempt = overrides.get("GITHUB_RUN_ATTEMPT", env["GITHUB_RUN_ATTEMPT"])
            expected = dict(schema="loki.npm-publisher/1", package="loki-mode", version="1.2.3", revision="a"*40,
                            sha256=digest, run_id="1234", pack_attempt="1", publish_attempt=attempt, result="published")
            good = (good and len(receipts) == 1 and logs.count("LOKI_NPM_PUBLISH") == 1 and
                    sorted(json.loads(receipts[0], object_pairs_hook=list)) == sorted(expected.items()) and
                    note.count(receipts[0]) == 1)
        else:
            good = good and "LOKI_NPM_PUBLISH" not in logs and "loki.npm-publisher/" not in logs + note
        published = dict(line.split("=", 1) for line in output.read_text().splitlines())
        expected_outputs = {"outcome": result} if rc == 0 else {}
        if rc == 0 and result == "published":
            expected_outputs.update(sha256=digest, version="1.2.3")
            good = good and (base / "npm-accepted.json").read_text() == receipts[0] + "\n"
        good = good and published == expected_outputs
        if rc == 0:
            good = good and "npm " + result + " loki-mode@1.2.3." in note
        want("npm publication custody " + label, good)
    publish_case("same pack attempt", "published", 0, ["ls-remote","publish","tags"], GITHUB_RUN_ATTEMPT="1")
    publish_case("previous pack attempt", "published", 0, ["ls-remote","publish","tags"])
    publish_case("existing version", "preexisting", 0, ["ls-remote","publish","view","view","tags"])
    publish_case("missing version", "failed", 1, ["ls-remote","publish","view"])
    # The tag and the package of one version name one commit. No tag yet is allowed (the cases above).
    publish_case("tag on this commit", "published", 0, ["ls-remote","publish","tags"], TAG_AT="a"*40)
    publish_case("tag on another commit", "published", 1, ["ls-remote"], says="is tagged at " + "b"*40, TAG_AT="b"*40)
    publish_case("tag unreadable", "published", 1, ["ls-remote"], says="cannot read the tag v1.2.3", TAG_AT="unreadable")
    refused = ["ls-remote","publish","view","view"]
    publish_case("existing from another commit", "preexisting", 1, refused, says="was published from '" + "b"*40, NPM_HEAD="b"*40)
    publish_case("existing with no commit", "preexisting", 1, refused, says="was published from ''", NPM_HEAD="")
    publish_case("other checkout", "published", 1, [], FIXTURE_HEAD="b"*40)
    publish_case("other workflow", "published", 1, [], PACK_ARTIFACT="npm-tarball-1235-1")
    publish_case("later pack attempt", "published", 1, [], PACK_ARTIFACT="npm-tarball-1234-3")
    publish_case("other digest", "published", 1, [], WANT_SHA256="b"*64)
    # Exercise the actual Node readback offline. Time and all HTTP responses are synthetic.
    proof = release_step(jobs["verify-npm-registry"], "Prove the registry serves this version")
    want("readback receives the publisher result", "npm_result: ${{ steps.publish.outputs.outcome }}" in publish and
         "published_sha256: ${{ steps.publish.outputs.sha256 }}" in publish and
         "needs.publish-npm.outputs.published_sha256" in proof and "needs.publish-npm.outputs.npm_result" in proof)
    program = shell(proof).split("<<'NODE'\n", 1)[1].split("\nNODE", 1)[0]
    timer = 'import { setTimeout as pause } from "node:timers/promises";'
    if program.count(timer) != 1:
        raise ValueError("Update the offline clock for the npm verifier")
    program = program.replace(timer, "const pause = async ms => { now += ms; };")
    program = program.replace("Math.trunc(performance.now())", "now")
    stub_read = r"""
let now = 0, tries = 0;
const mode = process.env.MODE;
globalThis.fetch = async (url, opts) => {
  const root = "https://registry.npmjs.org/loki-mode/";
  const archive = root + "-/loki-mode-1.2.3.tgz";
  const good = readFileSync("npm-tarball/loki-mode-1.2.3.tgz");
  if (opts.redirect !== "error") throw new Error("Unexpected redirects");
  if (url === archive) {
    if (mode === "archive-missing") return new Response("", {status:404});
    if (mode === "archive-lag") {
      ++tries;
      if (tries === 1) return new Response("", {status:404});
      if (tries === 2) return new Response("", {status:429});
      if (tries === 3) throw new DOMException("offline timeout fixture", "TimeoutError");
    }
    return new Response(mode === "bytes" ? "altered" : good);
  }
  if (url !== root + "1.2.3") throw new Error("Unexpected URL");
  if (mode === "missing" || (mode === "lag" && ++tries <= 40)) return new Response("", {status:404});
  const hash = createHash("sha512").update(good).digest("base64");
  return new Response(JSON.stringify({name:"loki-mode",version:"1.2.3",
    gitHead: (mode === "head" ? "b" : "a").repeat(40),
    dist:{tarball:archive, integrity:"sha512-" + (mode === "integrity" ? "invalid" : hash)}}));
};
"""
    def read_case(mode, *, outcome="published", pin=digest, error=None, attempt=1):
        proc = subprocess.run([shutil.which("node"), "--input-type=module"], cwd=tmp,
                              input=stub_read + program, capture_output=True, text=True, timeout=8,
                              env=dict(env, MODE=mode, PUBLISH_RESULT=outcome, PUBLISH_SHA256=pin))
        logs = proc.stdout.splitlines()
        passed = proc.returncode == 0
        if passed:
            row = json.loads(logs[-1])
            passed = (row["sha256"] == digest and row["revision"] == env["GITHUB_SHA"] and
                      row["result"] == outcome and row["attempt"] == attempt and
                      (mode != "lag" or row["elapsed_ms"] > 900000))
        refused = proc.returncode != 0 and error and ("Error: " + error) in proc.stderr
        want("public npm archive " + mode, passed if error is None else refused)
    read_case("lag", attempt=41)
    read_case("archive-lag", attempt=4)
    read_case("existing", outcome="preexisting", pin="")
    mismatch = "Public archive differs from the registry or original publisher."
    read_case("wrong publisher", error=mismatch, pin="b"*64)
    read_case("no publisher", error="No matching publisher result.", pin="")
    read_case("invented reissue", error="No matching publisher result.", outcome="preexisting")
    read_case("head", error="Published metadata differs from this revision.")
    read_case("integrity", error=mismatch)
    read_case("bytes", error=mismatch)
    read_case("missing", error="Public metadata is pending.")
    read_case("archive-missing", error="Public archive is pending.")
    want("the proved version is recorded as seen", (base / "npm-seen.txt").read_text() == "1.2.3\n" and
         "id: proof\n" in jobs["verify-npm-registry"] and "name: npm-seen-${{ github.run_attempt }}-${{ steps.proof.outputs.version }}" in jobs["verify-npm-registry"]
         and "name: npm-accepted-${{ steps.publish.outputs.version }}-${{ steps.publish.outputs.sha256 }}" in publish)
    # The dist-tag script itself, offline: npm and curl are stand-ins, tags are two files. SERVED lists the versions whose tarball answers 200.
    for tool in ("sort", "tail", "sleep"):
        (tools / tool).symlink_to(pathlib.Path(shutil.which(tool)).resolve())
    tags_stub = r"""
npm() {
    case "$1 $2 $3" in
        "view loki-mode versions") printf '["1.0.0","1.1.0","1.2.0","1.3.0"]\n' ;;
        "view loki-mode dist-tags.latest") printf '%s\n' "$(<latest)" ;;
        "view loki-mode dist-tags.next") printf '%s\n' "$(<next)" ;;
        "dist-tag add "*) printf '%s\n' "${3#loki-mode@}" > "$4"; echo "$4=${3#loki-mode@}" >> writes ;;
        *) return 2 ;;
    esac
}
curl() {
    local url="${@: -1}" v
    v="${url##*/loki-mode-}"; v="${v%.tgz}"
    [[ "$v" != "$LATE" || -e asked ]] || { : > asked; printf 404; return 0; }
    [[ "$v" != "$BLIP" || -e blipped ]] || { : > blipped; printf 503; return 0; }
    [[ " $BROKEN " != *" $v "* ]] || { printf 503; return 0; }
    [[ " $SERVED " == *" $v "* ]] && printf 200 || printf 404
}
"""
    def tags_case(label, version, latest, nxt, served, rc, writes, broken="", late="", blip=""):
        for mark in ("asked", "blipped"):
            (base / mark).unlink(missing_ok=True)
        (base / "latest").write_text(latest + "\n")
        (base / "next").write_text(nxt + "\n")
        (base / "writes").write_text("")
        proc = subprocess.run(["bash", "-c", tags_stub + 'source "$SCRIPT" ' + version], cwd=tmp, capture_output=True, text=True, timeout=20,
                              env=dict(env, SCRIPT=str(pathlib.Path("scripts/npm-dist-tags.sh").resolve()), SERVED=served, BROKEN=broken, LATE=late, BLIP=blip,
                                       LOKI_DISTTAG_TRIES="2", LOKI_DISTTAG_SLEEP="0"))
        got = sorted((base / "writes").read_text().split())
        want("dist-tags " + label, proc.returncode == rc and got == sorted(writes))
    tags_case("go to the highest served version", "1.3.0", "1.1.0", "1.1.0", "1.0.0 1.1.0 1.2.0 1.3.0", 0, ["latest=1.3.0", "next=1.3.0"])
    tags_case("skip a version that answers 404", "1.2.0", "1.1.0", "1.3.0", "1.0.0 1.1.0 1.2.0", 0, ["latest=1.2.0"])
    tags_case("never move back from a tag above the served ones", "1.2.0", "1.3.0", "1.3.0", "1.0.0 1.1.0 1.2.0", 0, [])
    tags_case("report a run version that is not served", "1.3.0", "1.1.0", "1.3.0", "1.0.0 1.1.0 1.2.0", 1, ["latest=1.2.0"])
    tags_case("wait for a tarball that appears on a later try", "1.3.0", "1.1.0", "1.3.0", "1.0.0 1.1.0 1.2.0 1.3.0", 0, ["latest=1.2.0", "latest=1.3.0"], late="1.3.0")
    tags_case("ask again after one unanswered read", "1.3.0", "1.1.0", "1.1.0", "1.0.0 1.1.0 1.2.0 1.3.0", 0, ["latest=1.3.0", "next=1.3.0"], blip="1.3.0")
    tags_case("refuse when the registry does not say", "1.3.0", "1.1.0", "1.1.0", "1.0.0 1.1.0", 1, [], broken="1.3.0")
    # The look back at accepted versions, offline: the run records and the registry are synthetic.
    again = jobs.get("recheck-npm-registry", "")
    want("recheck holds no token and only reads the run records", "    permissions:\n      actions: read\n    steps:" in again and "secrets." not in again
         and needs("recheck-npm-registry") == {"verify-npm-registry"} and "needs.verify-npm-registry.result == 'success'" in again)
    program = shell(release_step(again, "Look again at accepted versions that were not seen")).split("<<'NODE'\n", 1)[1].split("\nNODE", 1)[0]
    again_stub = r"""
import { readFileSync } from "node:fs";
const good = readFileSync("npm-tarball/loki-mode-1.2.3.tgz");
const sha = createHash("sha256").update(good).digest("hex");
const run = (over) => ({ head_branch: "main", repository_id: 1, head_repository_id: 1, head_sha: "a".repeat(40), ...over });
const sent = (v, over = {}, digest = sha) => ({ name: "npm-accepted-" + v + "-" + digest, expired: false, workflow_run: run({ id: 7, ...over }) });
const listed = [sent("1.0.0"), sent("1.0.1"), sent("1.0.2"), sent("1.0.3"), sent("1.0.4", { head_repository_id: 2 }),
  sent("1.0.6", { id: 8 }), { name: "npm-seen-1-1.0.1", expired: false, workflow_run: run({ id: 8 }) },
  { name: "npm-seen-1-1.0.3", expired: false, workflow_run: run({ id: 7 }) }];
if (process.env.MODE === "bytes") listed.push(sent("1.0.5", {}, "b".repeat(64)));
globalThis.fetch = async (url) => {
  if (url.startsWith("https://api.github.invalid/")) return process.env.MODE === "api" ? new Response("", {status:403}) :
    Response.json(url.includes("/workflows/release.yml/runs") ? { workflow_runs: [{ id: 7 }] } : { artifacts: listed });
  const root = "https://registry.npmjs.org/loki-mode/";
  const file = url.startsWith(root + "-/");
  const v = file ? url.slice((root + "-/loki-mode-").length, -4) : url.slice(root.length);
  if (v === "1.0.1") return new Response("", {status: file ? 404 : 200});
  if (v === "1.0.2") return new Response("", {status:503});
  if (v !== "1.0.0" && v !== "1.0.5") throw new Error("Unexpected read of " + v);
  if (file) return new Response(good);
  return Response.json({ version: v, gitHead: "a".repeat(40),
    dist: { tarball: root + "-/loki-mode-" + v + ".tgz", integrity: "sha512-" + createHash("sha512").update(good).digest("base64") } });
};
"""
    for mode in ("ok", "bytes", "api"):
        summary.write_text("")
        output.write_text("")
        proc = subprocess.run([shutil.which("node"), "--input-type=module"], cwd=tmp, input=again_stub + program, capture_output=True, text=True,
                              timeout=8, env=dict(env, MODE=mode, GITHUB_API_URL="https://api.github.invalid", GITHUB_REPOSITORY="o/r", GH_TOKEN="t"))
        said = summary.read_text().splitlines()
        lines = ["loki-mode@1.0.0: served, sha256 matches", "loki-mode@1.0.1: still missing", "loki-mode@1.0.2: unknown, HTTP 503"]
        if mode == "ok":
            good = proc.returncode == 0 and said == lines and output.read_text() == "seen=1.0.0\n" and "::warning::npm accepted loki-mode@1.0.1 " in proc.stdout
        elif mode == "bytes":
            good = (proc.returncode != 0 and said == lines + ["loki-mode@1.0.5: served, but it differs from what was published"] and
                    output.read_text() == "seen=1.0.0\n" and "differs from the original publisher: 1.0.5" in proc.stderr)
        else:
            good = proc.returncode != 0 and not said and "Earlier versions are not checked." in proc.stderr
        want("look back " + mode, good)
for consumer, source in (("sbom_scan", "sbom_unpack"), ("sbom_upload", "sbom_scan")):
    want(consumer + " requires successful " + source, f"id: {consumer}\n        if: steps.{source}.outcome == 'success'" in pack)
want("download only a successful upload", "steps.sbom_upload.outcome == 'success' && steps.sbom_upload.outputs.artifact-id != ''" in pack
     and "needs.pack-npm.outputs.sbom_ready == 'true'" in release and "path: ${{ runner.temp }}/sbom/npm" in release)
for name, writer in (("npm", "sbom_download"), ("image", "sbom_image")):
    var = name.upper() + "_OUTCOME"
    want(name + " inventory requires writer outcome", var + ": ${{ steps." + writer + ".outcome }}" in release
         and 'add_inventory ' + name + ' "$' + var + '"' in release)
# A step can fail after leaving a plausible file. Run just the selector, never the publication command.
selector = re.search(r'^          inventories=\(\)\n(.*?)^          gh release create ', release, re.M | re.S)
assert selector, "missing inventory selection before publication"
with tempfile.TemporaryDirectory(dir=sys.argv[1]) as tmp:
    for name in ("npm", "image"):
        path = pathlib.Path(tmp, "sbom", name, "loki-mode-" + name + ".spdx.json")
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(spdxVersion="SPDX-2.3", SPDXID="SPDXRef-DOCUMENT", packages=[dict(name=name, SPDXID="SPDXRef-1")])))
    for npm, image in (("success", "success"), ("failure", "success"), ("success", "failure"), ("skipped", "cancelled")):
        env = dict(PATH=os.environ["PATH"], RUNNER_TEMP=tmp, GITHUB_STEP_SUMMARY=os.devnull, V="1.2.3", NPM_OUTCOME=npm, IMAGE_OUTCOME=image)
        cmd = 'set -e; inventories=(); ' + selector.group(1) + 'printf "asset=%s\\n" "${inventories[@]}"'
        test = subprocess.run(["bash", "-c", cmd], env=env, text=True, capture_output=True)
        selected = re.findall(r"^asset=.*/loki-mode-(.*)\.spdx\.json$", test.stdout, re.M)
        expect = [k for k, v in (("npm", npm), ("image", image)) if v == "success"]
        want("inventory outcomes " + npm + "/" + image, test.returncode == 0 and selected == expect and test.stdout.count("::warning::") == 2 - len(expect))
want("latest only when newest", y.count("asklokesh/loki-mode:latest") == 1 and 0 < docker.find("--is-newest") < docker.find("asklokesh/loki-mode:latest"))
want("formula only when newest", "--is-newest" in jobs.get("update-homebrew", ""))
want("formula not written when the tags cannot be read", 0 < jobs.get("update-homebrew", "").find("--is-newest") < jobs.get("update-homebrew", "").find('[ "$rc" -eq 0 ] ||') < jobs.get("update-homebrew", "").find("-X PUT"))
want("a failed image build skips no job that follows the release", all(re.search(r"^    if: .*!cancelled\(\) && needs\.release\.result == 'success' && needs\.pack-npm\.result == 'success' && .*release_created", jobs.get(j, ""), re.M) and "pack-npm" in needs(j) for j in ("update-homebrew", "publish-plugin", "notify-slack")))
want("a refused Slack webhook fails", re.search(r"curl [^\n]*--fail[^\n]*\$SLACK_WEBHOOK_URL", jobs.get("notify-slack", "")) is not None)
want("release.yml header names the manual test workflow", "workflows were deleted" not in y and "test.yml" in y.split("\non:", 1)[0] and os.path.exists(".github/workflows/test.yml"))
want("SDK published output", all("        id: new\n" in jobs.get(j, "") and "      published: " in jobs.get(j, "") for j in ("publish-ts-sdk", "publish-python-sdk")))
want("SDK compared with the last one published", all(src in jobs.get(j, "") and "ls-remote" not in jobs.get(j, "") for j, src in (("publish-ts-sdk", "npm view loki-mode-sdk versions"), ("publish-python-sdk", "pypi.org/pypi/loki-mode-sdk/json"))))
brew = jobs.get("update-homebrew", "")
want("formula sha read before the question", 0 < brew.find("CURRENT_SHA=") < brew.find("--is-newest"))
want("formula checked first", 'c="homebrew,${c}"' in jobs.get("smoke-channels", ""))
def done_exit(**other):
    res = {j: {"result": "success"} for j in ends}
    res.update({j.replace("_", "-"): {"result": r} for j, r in other.items()})
    script = textwrap.dedent(done.split("        run: |\n", 1)[-1])
    return subprocess.run(["bash", "-e", "-c", script], env={**os.environ, "RESULTS": json.dumps(res), "GITHUB_STEP_SUMMARY": os.devnull}, capture_output=True).returncode
want("publishing-done result", [done_exit(), done_exit(update_homebrew="skipped", publish_plugin="skipped"), done_exit(docker="skipped"), done_exit(publish_npm="skipped"), done_exit(release="failure"), done_exit(docker="cancelled")] == [0, 0, 1, 1, 1, 1])
want("cache tag", re.findall(r"^ +cache-to: .*$", y, re.M) != [] and all("ignore-error=true" in c for c in re.findall(r"^ +cache-to: .*$", y, re.M)) and all(c.rstrip().endswith("buildcache-${{ matrix.arch }}") for c in re.findall(r"^ +cache-from: .*$", y, re.M)))
want("an action not pinned to a commit", all(re.search(r"@[0-9a-f]{40}\b", u) for u in re.findall(r"^ +(?:- )?uses: .*$", y, re.M)))
print("; ".join(bad) or "ok")
PY
)"
[ "$rp" = ok ] && ok "release.yml: publishing-done waits for every publishing job and for no check, moving names go only to the newest version, every action is pinned" || bad "release.yml publishing part: $rp"
bash tests/test-server-json-current.sh >"$T/sj.out" 2>&1 && ok "tests/test-server-json-current.sh" || bad "tests/test-server-json-current.sh: $(tail -3 "$T/sj.out" | tr '\n' ' ')"
bash tests/test-plugin-json-current.sh >"$T/pj.out" 2>&1 && ok "tests/test-plugin-json-current.sh" || bad "tests/test-plugin-json-current.sh: $(tail -3 "$T/pj.out" | tr '\n' ' ')"

# RM8 begin
# Agent SDK 0.3.336 (rm8-sdk-0336): Claude Code 2.1.334 moved the auto-compact window to near 400K on most 1M models (measured on SDK 0.3.336 and the
# installed CLI 2.1.336), so Loki passes the 1M window it had on 2.1.330 for every non-Haiku catalog model. Plants: leave Sonnet with no window (the sonnet
# cells fail); set one pin to 0.3.330 (the agreement cell fails).
rm8_pins="$(python3 -c '
import json,re,sys
a=json.load(open("loki-ts/data/agent-sdk/package.json"))["optionalDependencies"]["@anthropic-ai/claude-agent-sdk-darwin-arm64"]
b=json.load(open("loki-ts/package.json"))["dependencies"]["@anthropic-ai/claude-agent-sdk"]
c=json.load(open("loki-ts/data/agent-sdk/package-lock.json"))["packages"]["node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"]["version"]
d=re.search(r"\"@anthropic-ai/claude-agent-sdk@([0-9.]+)\"", open("loki-ts/bun.lock").read()).group(1)
print(a,b,c,d)')"
rm8_floor="$(printf '%s\n%s\n' 0.3.336 "${rm8_pins%% *}" | sort -V | head -1)"
set -- $rm8_pins
[ "$#" = 4 ] && [ "$1" = "$2" ] && [ "$2" = "$3" ] && [ "$3" = "$4" ] && [ "$rm8_floor" = "0.3.336" ] && ok "RM8 the fetch pin, loki-ts/package.json and both lockfiles agree on claude-agent-sdk $1 (at least 0.3.336)" || bad "RM8 pins and lockfiles disagree or sit below 0.3.336: '$rm8_pins'"
cat >"$T/rm8-catalog.json" <<'JSON'
{"providers":{"claude":{"cli_aliases":{"small":"claude-test-small"},"models":[{"id":"claude-test-small","alias":"small","tier":"development","context_window":200000}]}}}
JSON
rm8_out="$(cd "$ROOT/loki-ts" && bun -e '
import { compactWindowSettings as w } from "./src/runner/providers.ts";
const off = { LOKI_E10_COMPACT_WINDOW: "0" } as NodeJS.ProcessEnv;
const rows: Array<[string, unknown]> = [
  ["sonnet-id", w("claude-sonnet-5-5")], ["sonnet-alias", w("sonnet")], ["opus-id", w("claude-opus-5-5")], ["fable-id", w("claude-fable-5-2")],
  ["sonnet-routed", w("claude-sonnet-5-5", true)], ["haiku-id", w("claude-haiku-5-5")], ["haiku-routed", w("claude-haiku-5-5", true)],
  ["unknown-routed", w("acme-model-1", true)], ["unknown-plain", w("acme-model-1")], ["sonnet-lookalike-routed", w("claude-sonnet-9", true)],
  ["knob-sonnet", w("claude-sonnet-5-5", false, off)], ["knob-haiku", w("claude-haiku-5-5", false, off)],
];
process.env["LOKI_MODEL_CATALOG"] = process.argv[1];
rows.push(["small-catalog", w("claude-test-small")], ["small-alias", w("small")]);
for (const [k, v] of rows) console.log(k + "=" + JSON.stringify(v ?? null));
' "$T/rm8-catalog.json" 2>&1)"
rm8_cell() { # rm8_cell <row> <expected json>
    local got
    got="$(printf '%s\n' "$rm8_out" | sed -n "s/^$1=//p")"
    [ "$got" = "$2" ] && ok "RM8 compactWindowSettings $1 -> $2" || bad "RM8 compactWindowSettings $1 is '$got', want '$2' (output: $(tr '\n' ' ' <<< "${rm8_out:0:300}"))"
}
rm8_cell sonnet-id '{"autoCompactWindow":1000000}'
rm8_cell sonnet-alias '{"autoCompactWindow":1000000}'
rm8_cell opus-id '{"autoCompactWindow":1000000}'
rm8_cell fable-id '{"autoCompactWindow":1000000}'
rm8_cell sonnet-routed '{"autoCompactWindow":1000000}'
rm8_cell haiku-id '{"autoCompactWindow":100000}'
rm8_cell haiku-routed '{"autoCompactWindow":100000}'
rm8_cell unknown-routed '{"autoCompactWindow":100000}'
rm8_cell unknown-plain 'null'
rm8_cell sonnet-lookalike-routed 'null'
rm8_cell knob-sonnet 'null'
rm8_cell knob-haiku 'null'
rm8_cell small-catalog 'null'
rm8_cell small-alias 'null'
# Both routes read the one helper: the CLI route folds it into its --settings JSON, the SDK route into Options.settings.
n="$(grep -cE '^ +const window = compactWindowSettings\(model\);|const sessionSettings = routed\?\.settings \|\| window \? \{ \.\.\.window,' loki-ts/src/runner/providers.ts)"
[ "$n" = 2 ] && ok "RM8 the CLI route builds its --settings JSON from compactWindowSettings" || bad "RM8 the CLI route no longer folds compactWindowSettings into --settings ($n of 2 lines)"
n="$(grep -cE '^  const window = compactWindowSettings\(out\.model \?\? args\.model\);|^  if \(window\) out\.settings = \{ \.\.\.window, \.\.\.out\.settings \};' loki-ts/src/runner/providers.ts)"
[ "$n" = 2 ] && ok "RM8 the SDK route builds Options.settings from compactWindowSettings" || bad "RM8 the SDK route no longer folds compactWindowSettings into Options.settings ($n of 2 lines)"
# RM8 end

# The CI machine runs the bun the package ships: on an older one the delivery suite waited for ever on a child that had ended.
# Planted defect: BUN_VERSION=1.3.13 in tests/min/fixtures/setup-ubuntu.sh.
ci_bun="$(sed -n 's/^BUN_VERSION=//p' tests/min/fixtures/setup-ubuntu.sh)"
shipped_bun="$(python3 -I -c 'import json; print(" ".join(sorted({v for k, v in json.load(open("package.json"))["optionalDependencies"].items() if k.startswith("@oven/bun-")})))')"
[ -n "$ci_bun" ] && [ "$ci_bun" = "$shipped_bun" ] && ok "the CI machine installs bun $ci_bun, the version the package ships" || bad "the CI machine installs bun '$ci_bun' and the package ships '$shipped_bun'"

finish
