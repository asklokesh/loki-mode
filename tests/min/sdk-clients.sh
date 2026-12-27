#!/usr/bin/env bash
# The Python and TypeScript SDKs (sdk/python, sdk/typescript/dist, published by release.yml) against the real Control Plane app on a free
# loopback port: they default to the Control Plane (LOKI_CONTROL_URL, else 127.0.0.1:47821, LOKI_CONTROL_TOKEN), read runs, events and
# the audit log through routes it serves, and refuse before any request what it has no equivalent for, naming what to use instead.
# New file: no tests/min file owns the SDKs (none imported them before the classic server's removal left them on a dead port).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. sdk/python/loki_mode_sdk/client.py: DEFAULT_BASE_URL back to http://localhost:57374: the py defaults leg fails.
#   2. sdk/python/loki_mode_sdk/client.py list_projects: call self._get("/api/projects") again: the py projects leg and
#      "refused methods send no request" fail.
#   3. sdk/typescript/src/client.ts queryAudit: back to GET /api/v2/audit (dist rebuilt): the ts audit leg and "audit goes to /v1/audit" fail.
#   5. (#999) audit.ts: rename `actor` in the answer: "the frozen answer of GET /v1/audit" fails. sdk/python client.py: call /v1/repos: "the SDKs call only
#      frozen routes" fails. sdk/api-v1.json: drop a field: the checksum leg fails. scripts/smoke-channels.sh: check_pypi returns 0 at once, or the
#      channel left out of ALL: the channel legs fail. smoke-channels.sh starts(): stderr read as output, or its exit status ignored: the
#      docker-missing and npm-crash legs fail. release.yml: drop a channel's job from smoke-channels needs: its leg fails.
#   4. sdk/typescript/src/client.ts: change any string or signature without rebuilding dist: "dist matches a fresh compile of src" fails and names the file.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need node
need python3
[ -d "$ROOT/packages/control-plane/node_modules" ] || { echo "sdk-clients: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }

echo "TEST: Python and TypeScript SDKs against the Control Plane"

mkdir -p "$T/sdk"
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/sdk-clients.ts" "$ROOT" "$T/sdk" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# The tracked TypeScript dist is what npm users get between releases: it must say what src says (release.yml rebuilds it from src).
if grep -q "57374" "$ROOT/sdk/typescript/dist/client.js" "$ROOT/sdk/python/loki_mode_sdk/client.py" 2>/dev/null && grep -q "DEFAULT_BASE_URL = .http://localhost:57374" "$ROOT/sdk/typescript/dist/client.js" "$ROOT/sdk/python/loki_mode_sdk/client.py" 2>/dev/null; then
    bad "an SDK still defaults to port 57374"
else
    ok "no SDK defaults to port 57374"
fi

# dist is committed and release.yml rebuilds it, so a src change that skips the rebuild leaves npm users on the old behaviour. Compile src into a
# temp folder with the compiler installed under loki-ts (its own lockfile decides the version, not sdk/typescript/package-lock.json, which only
# pins the version the release workflow uses) and compare the emitted .js and .d.ts. A different compiler version can emit different code, so
# the failure message prints both versions. The .map files hold paths relative to the output folder, so only the code is compared.
TSC="$ROOT/loki-ts/node_modules/.bin/tsc"
pin="$(sed -n '/"node_modules\/typescript": {/,/}/s/.*"version": "\([^"]*\)".*/\1/p' "$ROOT/sdk/typescript/package-lock.json")"; pin="${pin%%$'\n'*}"
if [ -x "$TSC" ]; then
    have="$("$TSC" -v 2>/dev/null)"; have="${have#Version }"
    mkdir -p "$T/sdk-dist"
    if (cd "$ROOT/sdk/typescript" && "$TSC" -p tsconfig.json --outDir "$T/sdk-dist") > "$T/sdk-dist.log" 2>&1; then
        stale=""
        for f in "$T/sdk-dist"/*.js "$T/sdk-dist"/*.d.ts; do
            cmp -s "$f" "$ROOT/sdk/typescript/dist/${f##*/}" || stale="$stale ${f##*/}"
        done
        for f in "$ROOT/sdk/typescript/dist"/*.js "$ROOT/sdk/typescript/dist"/*.d.ts; do
            [ -e "$T/sdk-dist/${f##*/}" ] || stale="$stale ${f##*/}(no longer in src)"
        done
        if [ -z "$stale" ]; then ok "sdk/typescript/dist matches a fresh compile of src"
        else bad "sdk/typescript/dist is older than src in:$stale (loki-ts compiler $have, sdk lockfile ${pin:-unknown}); run tsc in sdk/typescript"; fi
    else
        bad "sdk/typescript does not compile with $have: $(tail -3 "$T/sdk-dist.log" | tr '\n' ' ')"
    fi
else
    bad "no TypeScript compiler at loki-ts/node_modules/.bin/tsc (sdk lockfile pins ${pin:-unknown}); run 'bun install --cwd loki-ts --frozen-lockfile'"
fi

# The promise itself does not move unseen (#999): a field may be added to sdk/api-v1.json, and nothing in it may be taken out or changed while /v1 is served.
# After an addition, put the new checksum here in the same change.
PROMISE_SUM="72f0962272fab7b58e3425d9b95d0abe662824e3b7ba67a48d81bff820c37a6f"
got_sha="$(python3 -I -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$ROOT/sdk/api-v1.json")"
[ "$got_sha" = "$PROMISE_SUM" ] && ok "the frozen /v1 promise is the one this test knows" || bad "sdk/api-v1.json changed ($got_sha): a removed or changed field needs a /v2 path with the old one kept for a release; an added one needs the new checksum here"

# Signals for cost and time (the child ledger). New here rather than in a new file: this one owns the calls made through an SDK.
echo "TEST: an SDK judge call's ledger line has its times and stage; a line with none reads unknown"
mkdir -p "$T/signals/home" "$T/signals/repo/.loki/metrics" "$T/signals/repo/.loki/runs/r1"
cat > "$T/signals.ts" <<'TS'
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, repo] = [process.argv[2]!, process.argv[3]!];
const inv = await import(`${root}/loki-ts/src/runner/sdk_invoker.ts`), oc = await import(`${root}/loki-ts/src/features/opus_consult.ts`), rec = await import(`${root}/loki-ts/src/trace/record.ts`), led = await import(`${root}/loki-ts/src/util/child_ledger.ts`);
const leg = (name: string, ok: boolean, detail: unknown = ""): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
inv.__setToolLessQueryForTests(async function* () { await new Promise((r) => setTimeout(r, 20)); yield { type: "result", subtype: "success", result: "{\"ok\":true}", total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 2 } }; });
const loki = join(repo, ".loki"), events: any[] = [];
const ctx = { runDir: join(loki, "runs", "r1"), repoDir: repo, stage: "seal", emit: (type: string, stage: string | null, data: any) => { events.push({ type, stage, data }); } };
const ask = (question: string) => oc.judge(ctx, { key: "k", question, evidence: [question + " evidence"], schema: (v: unknown) => v as object });
await ask("is it so?");
appendFileSync(join(loki, "metrics", "child-sessions.jsonl"), `${JSON.stringify({ run_id: "r1", phase: "docs", model: "m", input_tokens: 1, output_tokens: 1, cache_creation_tokens: 0, cache_read_tokens: 0, source: "claude-json" })}\n`);
const lines = readFileSync(join(loki, "metrics", "child-sessions.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const sdk = lines[0], took = Date.parse(sdk?.ended_at) - Date.parse(sdk?.started_at);
leg("S1 an SDK judge call's ledger line has both times and its stage", took >= 15 && sdk.stage === "seal", sdk);
const calls: any[] = [];
rec.noteCalls((_t: string, d: any) => { calls.push(d); }, loki, "r1");
leg("S2 the model.call event carries them", calls[0]?.started_at === sdk.started_at && calls[0]?.ended_at === sdk.ended_at && calls[0]?.stage === "seal", calls[0]);
leg("S3 a bash-written line reads unknown: no time, not 0", calls.length === 2 && !("started_at" in calls[1]) && !("ended_at" in calls[1]) && !("stage" in calls[1]), calls[1]);
const hash = events[0]?.data.prompt_sha256;
await ask("is it so?");
const same = events[1]?.data.prompt_sha256;
await ask("is it otherwise?");
leg("S4 a judge event carries the hash of its wording: the same question the same, another question another", /^[0-9a-f]{64}$/.test(hash) && same === hash && events[2]?.data.prompt_sha256 !== hash, events.map((e) => e.data));
const spawned = led.withChildLedger(async () => { await new Promise((r) => setTimeout(r, 20)); return { stdout: "plain" }; }, loki, "xreview");
await spawned();
const last = JSON.parse(readFileSync(join(loki, "metrics", "child-sessions.jsonl"), "utf8").trim().split("\n").at(-1)!);
leg("S5 a spawned child's line has both times", Date.parse(last.ended_at) - Date.parse(last.started_at) >= 15, last);
TS
res="$(cd "$ROOT/loki-ts" && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u LOKI_DIR -u LOKI_E10_STAGE -u LOKI_E10_INVOKER HOME="$T/signals/home" LOKI_E10_RUN_ID=r1 LOKI_CONTROL=0 bun --no-env-file "$T/signals.ts" "$ROOT" "$T/signals/repo" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 5 ] || bad "signals: expected 5 passing legs: $(grep -v '^PASS ' <<< "$res" | tail -5)"

# Channels (#999): scripts/smoke-channels.sh checks every channel release.yml publishes to, and release.yml runs it after all of them. The stand-ins below
# answer for the registries; CH_BREAK names the one that serves the old version, or, with CH_GONE, is not installed.
SM="$ROOT/scripts/smoke-channels.sh"; CB="$T/chbin"; mkdir -p "$CB"
printf 'tarball' > "$T/brew.src"; brew_sha="$(python3 -I -c 'import hashlib; print(hashlib.sha256(b"tarball").hexdigest())')"
cat > "$CB/npm" <<'SH'
#!/bin/bash
pkg="${!#}"
case "$pkg" in
  loki-mode@*) p=""; prev=""; for a in "$@"; do [ "$prev" = --prefix ] && p="$a"; prev="$a"; done
    v="${pkg#*@}"; [ "$CH_BREAK" = npm ] && v=1.0.0
    mkdir -p "$p/bin"; printf '#!/bin/bash\necho "Loki Mode v%s"\n' "$v" > "$p/bin/loki"; [ "$CH_BREAK" != npm-crash ] || printf 'exit 1\n' >> "$p/bin/loki"; chmod +x "$p/bin/loki" ;;
  loki-mode-sdk@*) [ "$CH_BREAK" = npm-sdk ] && { echo "no matching version" >&2; exit 1; }
    mkdir -p node_modules/loki-mode-sdk; echo '{"name":"loki-mode-sdk","type":"module","main":"i.js"}' > node_modules/loki-mode-sdk/package.json
    echo 'export class AutonomiClient { listRuns() {} }' > node_modules/loki-mode-sdk/i.js ;;
esac
exit 0
SH
cat > "$CB/python3" <<'SH'
#!/bin/bash
[ "$1 $2" = "-m venv" ] || exit 9
mkdir -p "$3/bin"
printf '%s\n' '#!/bin/bash' 'case "$*" in *"pip install"*) [ "$CH_BREAK" != pypi ] || { echo "No matching distribution found"; exit 1; } ;; esac' 'exit 0' > "$3/bin/python"
chmod +x "$3/bin/python"
SH
cat > "$CB/docker" <<'SH'
#!/bin/bash
case "$1" in info) [ "$CH_GONE" != docker ] ;; run) i="$3"; v="${i##*:}"; [ "$CH_BREAK" = docker ] && v=1.0.0; [ "$CH_BREAK" != docker-missing ] || { echo "Unable to find image '$i' locally" >&2; echo "docker: Error response from daemon: manifest for $i not found" >&2; exit 125; }; echo "Loki Mode v$v" ;; esac
SH
cat > "$CB/curl" <<'SH'
#!/bin/bash
url="${!#}"; o=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && o="$a"; prev="$a"; done
v="$CH_V"
case "$url" in
  *homebrew-tap*) [ "$CH_BREAK" = homebrew ] && v=1.0.0; s="$CH_SHA"; [ "$CH_BREAK" = homebrew-sum ] && s="$(printf '0%.0s' {1..64})"
    printf '  url "https://github.com/asklokesh/loki-mode/releases/download/v%s/loki-mode-%s.tar.gz"\n  sha256 "%s"\n' "$v" "$v" "$s" ;;
  *.tar.gz) cp "$CH_SRC" "$o" ;;
  *modelcontextprotocol*) [ "$CH_BREAK" = mcp-registry ] && exit 22; echo "{\"version\":\"$v\"}" ;;
  *) exit 22 ;;
esac
SH
chmod +x "$CB"/*
channels() { env PATH="$CB:$PATH" CH_V=9.8.7 CH_SHA="$brew_sha" CH_SRC="$T/brew.src" CH_BREAK="${1:-}" CH_GONE="${2:-}" bash "$SM" 9.8.7 2>&1; }
r="$(channels)"; rc=$?
[ "$rc" = 0 ] && [ "$(grep -c '^PASS  ' <<< "$r")" = 6 ] && ok "channels: npm, the npm SDK, PyPI, the container image, Homebrew and the MCP registry each have a check that passes when they serve the version" || bad "channels all good: rc $rc: $r"
for c in npm npm-crash npm-sdk pypi docker docker-missing homebrew homebrew-sum mcp-registry; do
    r="$(channels "$c")"; rc=$?
    [ "$rc" = 1 ] && [ "$(grep -c '^FAIL  ' <<< "$r")" = 1 ] && grep -q "^FAIL  $(sed -E 's/-(sum|missing|crash)$//' <<< "$c") " <<< "$r" && ok "channels: $c broken fails the gate and names it" || bad "channels $c broken: rc $rc: $r"
done
r="$(channels "" docker)"; rc=$?
[ "$rc" = 3 ] && grep -q '^NOT CHECKED  docker' <<< "$r" && ok "channels: one that cannot be checked here is said and is never a pass (exit 3)" || bad "channels no docker: rc $rc: $r"
bash "$SM" --only nothing 9.8.7 >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] && ok "channels: an unknown channel is a usage error" || bad "channels unknown channel gave rc $rc"
gate="$(sed -n '/^  smoke-channels:/,$p' "$ROOT/.github/workflows/release.yml")"; lack=""
for j in verify-npm-registry verify-sdk-registry publish-python-sdk docker update-homebrew publish-mcp-registry; do grep -qE "^    needs: \[.*\b$j\b" <<< "$gate" || lack="$lack $j"; done
[ -z "$lack" ] && grep -qF 'run: bash scripts/smoke-channels.sh --only "$CHANNELS"' <<< "$gate" && ! grep -qE 'secrets\.|: write|continue-on-error' <<< "$gate" && ok "channels: release.yml runs the check after every publish job, with no secret and no write token" || bad "channels: the release gate does not wait for:$lack, or holds more than it needs"

finish
