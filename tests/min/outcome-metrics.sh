#!/usr/bin/env bash
# L002 outcome metrics, hermetic: 20 fixture engine10 runs (two repos) are written as signed
# .loki/runs/<id>/events.jsonl files, then read three ways and checked against numbers worked
# out by hand from the fixture table below:
#   projection: every run's fix_rounds, escalations, sessions, input/cache-read/cache-creation tokens
#               (from GET /v1/runs after POST /v1/ingest, and from `loki stats --outcomes --json`)
#               equals a jq count or sum over that run's events.jsonl, and input_tokens excludes cache tokens.
#   outcomes:   GET /v1/stats/outcomes and `loki stats --outcomes --json` (the real bin/loki, committed
#               bundle) both report the hand-computed cost per VERIFIED run, sessions p50/p90, fix rounds,
#               escalations, cache-read share, first-pass rate and wall_s p50/p95 by size, each with its n,
#               for the whole set and per repo; ?repo= and an empty window read "not measured" with n = 0.
#   cost/repos: GET /v1/cost/repos usd_per_verified uses the same definition (ALREADY_SATISFIED excluded),
#               and grep finds one implementation of the per-verified division.
#
# Fixture table (usd and tokens are per session; every finished run is sealed and signed with the
# test HOME's key, except r09 which is signed with a key no one configured):
#   id  repo  verdict            sess  usd   fix  esc  size    wall  tokens in/cr/cc
#   r01 api   VERIFIED           2     0.10  0    0    small   60    100/300/100
#   r02 api   VERIFIED           3     0.10  1    1r   normal  120   100/300/100
#   r03 api   VERIFIED           4     0.20  2    0    normal  240   100/300/100
#   r04 api   FAILED             5     0.10  2    1+1r normal  300   100/300/100
#   r05 api   NOT PROVEN            3     0.10  1    0    small   90    100/300/100
#   r06 api   ALREADY_SATISFIED  1     0.05  0    0    small   30    100/300/100
#   r07 api   VERIFIED           2     none  0    0    small   45    none
#   r08 api   SPEC_CONFLICT      1     0.05  0    1    large   20    100/300/100
#   r09 api   VERIFIED unchecked 2     0.10  0    0    normal  100   100/300/100
#   r10 api   (running)          1     0.10  0    0    small   -     100/300/100
#   r11 api   FAILED, tampered   2     0.10  1    0    normal  150   100/300/100
#   r12 api   VERIFIED           1     0.30  0    0    (none)  80    200/0/0
#   r13 web   VERIFIED           2     0.25  0    0    small   50    50/150/50
#   r14 web   VERIFIED           3     0.25  1    1r   normal  200   50/150/50
#   r15 web   FAILED             4     0.25  2    1    normal  400   50/150/50
#   r16 web   NOT PROVEN            2     none  1    0    small   70    50/150/50
#   r17 web   ALREADY_SATISFIED  1     0.10  0    0    small   25    50/150/50
#   r18 web   VERIFIED           2     0.25  0    0    large   500   50/150/50
#   r19 web   FAILED             3     0.25  2    2r   large   600   50/150/50
#   r20 web   VERIFIED           1     0.25  0    0    small   40    50/150/50
#   (esc: a number of `escalated` events, "r" a `route.escalated` event)
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. packages/control-plane/src/server/runs.ts projectRun: inputTokens adds the cache tokens back in.
#   2. packages/control-plane/src/server/routes/stats.ts costPerVerified: count ALREADY_SATISFIED as verified.
#   3. packages/control-plane/src/server/routes/stats.ts pct: Math.ceil the rank instead of round half to even.
#   4. packages/control-plane/src/server/routes/stats.ts computeOutcomes: first pass ignores fix rounds.
#   A1 change graph (each run against tests/min/fixtures/change-graph.ts on 2026-12-08 and restored; the legs that failed):
#   P1 runs.ts projectRun: changeId ignores run.started change_id: C6, C7, C8, C9, C10. P2 changes.ts syncChanges: skip filling the rows an
#   older Loki wrote: C5. P3 changes.ts factsOf: an event after the end seal counts: C7. P4 events.ts validateEnvelope: skip the change event
#   check: C1, C8. P5 db/prune.ts: no re-fold after a delete: C10. P6 runs.ts rebuildRun: a change stream gets a runs row: C8, C9. P7 changes.ts
#   foldChange: cost sums the priced runs only: C6, C10. P8 reconcile.ts: no re-fold after stopping a run: C10. P9 events.ts changeIdFor:
#   hash the issue ref as given: C2.
#   Review fixes (each run against the driver on 2026-12-09 and restored; each failed only its own leg): S6 events.ts: check change_id on every
#   type again: C11. S2 events.ts: touch data before the try: C12. S5 events.ts: canonicalize issue URLs only, not pull: C13. M1 changes.ts:
#   one OR term per member run: C14. M1 changes.ts refoldSafely: rethrow: C15. S3 changes.ts: count events of unattested or unsealed runs: C16.
#   S4 changes.ts: the stored verdict: C17. S1 db/prune.ts: skip the ids the events name: C18. N1 routes/changes.ts: no floor on limit: C19.
#   N2 changes.ts: write rolled_back for a rolled back deploy: C20.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need jq
need python3
cd "$ROOT" || exit 2
[ -d "$ROOT/packages/control-plane/node_modules" ] || { echo "outcome-metrics: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }
unset LOKI_DIR LOKI_RECEIPT_SIGNING_KEY LOKI_RECEIPT_SIGNING_KEY_FILE LOKI_CP_RECEIPT_PUBKEYS LOKI_RECEIPT_RETIRED_PUBKEYS

echo "TEST: outcome metrics over 20 fixture runs"

REPO="$T/repo"
mkdir -p "$REPO/.loki/runs" "$HOME/.loki/keys"

cat > "$T/gen.ts" <<'TS'
// Writes the fixture runs. Envelopes are serialised in the engine's key order and sealed the way
// the supervisor seals them (receipt.sealed, run.completed, log.sealed over the bytes before it).
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [runsDir, keyFile] = process.argv.slice(2) as [string, string];
const mine = generateKeyPairSync("ed25519"), stranger = generateKeyPairSync("ed25519");
writeFileSync(keyFile, mine.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
const kidOf = (pub: import("node:crypto").KeyObject) => createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${pub.export({ format: "jwk" }).x}"}`).digest("base64url");
type F = [id: string, repo: string, verdict: string | null, sess: number, usd: number | null, fix: number, esc: number, resc: number, size: string | null, wall: number | null, tok: [number, number, number] | null, flags?: string];
const A = "acme/api", B = "acme/web", TA: [number, number, number] = [100, 300, 100], TB: [number, number, number] = [50, 150, 50];
const fixtures: F[] = [
  ["r01", A, "VERIFIED", 2, 0.10, 0, 0, 0, "small", 60, TA],
  ["r02", A, "VERIFIED", 3, 0.10, 1, 0, 1, "normal", 120, TA],
  ["r03", A, "VERIFIED", 4, 0.20, 2, 0, 0, "normal", 240, TA],
  ["r04", A, "FAILED", 5, 0.10, 2, 1, 1, "normal", 300, TA],
  ["r05", A, "NOT_PROVEN", 3, 0.10, 1, 0, 0, "small", 90, TA],
  ["r06", A, "ALREADY_SATISFIED", 1, 0.05, 0, 0, 0, "small", 30, TA],
  ["r07", A, "VERIFIED", 2, null, 0, 0, 0, "small", 45, null],
  ["r08", A, "SPEC_CONFLICT", 1, 0.05, 0, 1, 0, "large", 20, TA],
  ["r09", A, "VERIFIED", 2, 0.10, 0, 0, 0, "normal", 100, TA, "stranger"],
  ["r10", A, null, 1, 0.10, 0, 0, 0, "small", null, TA],
  ["r11", A, "FAILED", 2, 0.10, 1, 0, 0, "normal", 150, TA, "tampered"],
  ["r12", A, "VERIFIED", 1, 0.30, 0, 0, 0, null, 80, [200, 0, 0]],
  ["r13", B, "VERIFIED", 2, 0.25, 0, 0, 0, "small", 50, TB],
  ["r14", B, "VERIFIED", 3, 0.25, 1, 0, 1, "normal", 200, TB],
  ["r15", B, "FAILED", 4, 0.25, 2, 1, 0, "normal", 400, TB],
  ["r16", B, "NOT_PROVEN", 2, null, 1, 0, 0, "small", 70, TB],
  ["r17", B, "ALREADY_SATISFIED", 1, 0.10, 0, 0, 0, "small", 25, TB],
  ["r18", B, "VERIFIED", 2, 0.25, 0, 0, 0, "large", 500, TB],
  ["r19", B, "FAILED", 3, 0.25, 2, 0, 2, "large", 600, TB],
  ["r20", B, "VERIFIED", 1, 0.25, 0, 0, 0, "small", 40, TB],
];
fixtures.forEach(([id, repo, verdict, sess, usd, fix, esc, resc, size, wall, tok, flags], i) => {
  const run = `om-${id}`, day = String(i + 1).padStart(2, "0"), lines: string[] = [];
  const add = (type: string, stage: string | null, data: Record<string, unknown>) =>
    lines.push(JSON.stringify({ v: 1, seq: lines.length, ts: `2026-10-${day}T10:${String(Math.floor(lines.length / 60)).padStart(2, "0")}:${String(lines.length % 60).padStart(2, "0")}.000Z`, run, type, stage, data }));
  add("run.started", null, { origin_repo: repo, task_source: "text", provider: "claude", model: "sonnet" });
  if (size) add("variant", null, { size, reasons: ["fixture"] });
  for (let s = 0; s < sess; s++) {
    add("session.started", "implement", { session_id: `${run}-s${s}`, provider: "claude", model: "sonnet", pgid: null });
    add("cost", "implement", { session_id: `${run}-s${s}`, model: "sonnet", ...(usd === null ? {} : { usd }), ...(tok ? { input_tokens: tok[0], output_tokens: 10, cache_read_tokens: tok[1], cache_creation_tokens: tok[2] } : {}) });
  }
  for (let k = 1; k <= fix; k++) add("fix.round", "fix", { round: k });
  for (let k = 0; k < resc; k++) add("route.escalated", "fix", { from: "haiku", to: "sonnet" });
  for (let k = 0; k < esc; k++) add("escalated", null, { stop: "fixture stop" });
  if (flags === "tampered") add("tamper.detected", null, { reason: "fixture" });
  if (verdict !== null) {
    const key = flags === "stranger" ? stranger : mine, kid = kidOf(key.publicKey);
    add("receipt.sealed", "seal", { verdict, signed: true, kid, receipt_sha256: createHash("sha256").update(run).digest("hex"), path: `.loki/runs/${run}/receipt.json` });
    add("run.completed", null, { verdict, not_proven: [], cost_usd: usd === null ? null : Math.round(usd * sess * 1e6) / 1e6, wall_s: wall });
    const sha = createHash("sha256").update(lines.join("\n") + "\n").digest("hex");
    add("log.sealed", null, { tampered: false, kid, events_sha256: sha, sig: sign(null, Buffer.from(`${sha}:false`), key.privateKey).toString("base64url") });
  }
  mkdirSync(join(runsDir, run), { recursive: true });
  writeFileSync(join(runsDir, run, "events.jsonl"), lines.join("\n") + "\n");
});
TS

cat > "$T/cp.ts" <<'TS'
// Ingests every fixture run into an in-memory control plane and prints what its routes return.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [root, runsDir] = process.argv.slice(2) as [string, string];
const { createApp } = await import(join(root, "packages/control-plane/src/server/app.ts"));
const { app } = createApp({ dbPath: ":memory:" });
for (const id of readdirSync(runsDir).sort()) {
  const evs = readFileSync(join(runsDir, id, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const r = await app.request("/v1/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "fixture-src", run_id: id, events: evs }) });
  if (r.status !== 200) { console.error(`ingest ${id}: ${r.status} ${await r.text()}`); process.exit(1); }
}
const get = async (p: string) => (await app.request(p)).json();
console.log(JSON.stringify({
  outcomes: await get("/v1/stats/outcomes"),
  repo_web: await get("/v1/stats/outcomes?repo=acme/web"),
  empty: await get("/v1/stats/outcomes?since=2030-01-01"),
  repos: await get("/v1/cost/repos"),
  runs: (await get("/v1/runs?limit=200")).runs,
}));
process.exit(0);
TS

bun "$T/gen.ts" "$REPO/.loki/runs" "$HOME/.loki/keys/receipt-ed25519.pem" >"$T/gen.out" 2>&1 \
    && ok "wrote $(ls "$REPO/.loki/runs" | wc -l | tr -d ' ') fixture runs" || { bad "fixture generator failed: $(tail -5 "$T/gen.out")"; finish; exit $?; }

# Ground truth per run: jq counts and sums over its events.jsonl.
for d in "$REPO"/.loki/runs/*/; do
    jq -s --arg id "$(basename "$d")" '{run_id: $id,
        fix_rounds: map(select(.type == "fix.round")) | length,
        escalations: map(select(.type == "escalated" or .type == "route.escalated")) | length,
        sessions: map(select(.type == "cost")) | length,
        input_tokens: (map(select(.type == "cost") | .data.input_tokens // 0) | add // 0),
        cache_read_tokens: (map(select(.type == "cost") | .data.cache_read_tokens // 0) | add // 0),
        cache_creation_tokens: (map(select(.type == "cost") | .data.cache_creation_tokens // 0) | add // 0),
        tampered: (map(select(.type == "tamper.detected")) | length > 0)}' "$d/events.jsonl"
done | jq -s . > "$T/jq.json" || bad "jq over events.jsonl failed"

(cd "$T" && bun "$T/cp.ts" "$ROOT" "$REPO/.loki/runs") >"$T/cp.json" 2>"$T/cp.err" \
    && ok "control plane ingested the fixture runs" || bad "control plane run failed: $(tail -5 "$T/cp.err")"

(cd "$REPO" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes --json) >"$T/cli.json" 2>"$T/cli.err" \
    && ok "loki stats --outcomes --json exits 0" || bad "loki stats --outcomes --json failed: $(tail -5 "$T/cli.err")"
(cd "$REPO" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes) >"$T/cli.txt" 2>&1
sed 's/^/    | /' "$T/cli.txt"
has "text output names the cost per VERIFIED run" "$(cat "$T/cli.txt")" 'Cost per VERIFIED run   $0.82 '
(cd "$REPO" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes --since 2030-01-01) >"$T/cli-empty.txt" 2>&1
has "an empty window reads not measured" "$(cat "$T/cli-empty.txt")" 'First-pass rate         not measured'

python3 -I - "$T/jq.json" "$T/cp.json" "$T/cli.json" <<'PY' > "$T/py.out" 2>&1
import json, sys
jqr = {r["run_id"]: r for r in json.load(open(sys.argv[1]))}
cp = json.load(open(sys.argv[2]))
cli = json.load(open(sys.argv[3]))
fails = []
def eq(what, got, want):
    ok = (abs(got - want) < 1e-9) if isinstance(want, float) and isinstance(got, (int, float)) else got == want
    print(("PASS " if ok else "FAIL ") + f"{what}: got {got!r}, want {want!r}")
    if not ok: fails.append(what)

# 1. Projection columns equal jq over events.jsonl (CP /v1/runs and the CLI's runs[]).
cpr = {r["run_id"]: r for r in cp["runs"]}
clr = {r["run_id"]: r for r in cli["runs"]}
eq("CP holds every fixture run", sorted(cpr), sorted(jqr))
eq("CLI reads every fixture run", sorted(clr), sorted(jqr))
for rid, j in sorted(jqr.items()):
    for src, rows, sk in (("cp", cpr, "total_sessions"), ("cli", clr, "sessions")):
        r = rows.get(rid, {})
        for k in ("fix_rounds", "escalations", "input_tokens", "cache_read_tokens", "cache_creation_tokens"):
            eq(f"{src} {rid} {k} == jq", r.get(k), j[k])
        # A tampered log reports no trusted session or cost figure (engine10 partialCost), so it is 0 by design.
        eq(f"{src} {rid} sessions == jq", r.get(sk), 0 if j["tampered"] else j["sessions"])
eq("cp r12 input_tokens excludes cache tokens", cpr["om-r12"]["input_tokens"], 200)
eq("cp r01 input_tokens excludes cache tokens", cpr["om-r01"]["input_tokens"], 200)
eq("cp r01 cache_read_share", cpr["om-r01"]["cache_read_share"], 0.6)

# 2. Outcomes, hand-computed from the fixture table (see the header).
ALL = {
    "runs_finished": 19, "runs_tampered": 1,
    "sessions": {"p50": 2, "p90": 4, "n": 18, "label": "measured"},
    "fix_rounds": {"total": 12, "mean": 0.666667, "n": 18, "label": "measured"},
    "escalations": {"total": 8, "mean": 0.444444, "n": 18, "label": "measured"},
    "cache_read_share": {"value": 0.592105, "n": 17, "label": "measured", "cache_read_tokens": 9000, "input_tokens_total": 15200},
    "cost_per_verified_usd": {"value": 0.81875, "n": 8, "label": "measured", "spend_usd": 6.55, "priced_runs": 16, "unpriced_runs": 2, "verified_runs": 9},
    "first_pass_rate": {"value": 0.375, "n": 16, "label": "measured", "first_pass_runs": 6},
    "wall_s": {"all": {"p50": 85, "p95": 500, "n": 18, "label": "measured"}, "by_size": {
        "large": {"p50": 500, "p95": 600, "n": 3, "label": "measured"},
        "normal": {"p50": 220, "p95": 400, "n": 6, "label": "measured"},
        "small": {"p50": 47.5, "p95": 90, "n": 8, "label": "measured"},
        "unknown": {"p50": 80, "p95": 80, "n": 1, "label": "measured"}}},
}
WEB = {
    "runs_finished": 8, "runs_tampered": 0,
    "sessions": {"p50": 2, "p90": 3, "n": 8, "label": "measured"},
    "fix_rounds": {"total": 6, "mean": 0.75, "n": 8, "label": "measured"},
    "escalations": {"total": 4, "mean": 0.5, "n": 8, "label": "measured"},
    "cache_read_share": {"value": 0.6, "n": 8, "label": "measured", "cache_read_tokens": 2700, "input_tokens_total": 4500},
    "cost_per_verified_usd": {"value": 0.9625, "n": 4, "label": "measured", "spend_usd": 3.85, "priced_runs": 7, "unpriced_runs": 1, "verified_runs": 4},
    "first_pass_rate": {"value": 0.428571, "n": 7, "label": "measured", "first_pass_runs": 3},
    "wall_s": {"all": {"p50": 135, "p95": 600, "n": 8, "label": "measured"}, "by_size": {
        "large": {"p50": 550, "p95": 600, "n": 2, "label": "measured"},
        "normal": {"p50": 300, "p95": 400, "n": 2, "label": "measured"},
        "small": {"p50": 45, "p95": 70, "n": 4, "label": "measured"}}},
}
API_PART = {"cost_per_verified_usd": {"value": 0.675, "n": 4, "label": "measured", "spend_usd": 2.7, "priced_runs": 9, "unpriced_runs": 1, "verified_runs": 5},
            "first_pass_rate": {"value": 0.333333, "n": 9, "label": "measured", "first_pass_runs": 3}}
def walk(prefix, got, want):
    if isinstance(want, dict):
        if not isinstance(got, dict): return eq(prefix, got, want)
        eq(f"{prefix} keys", sorted(got), sorted(want)) if prefix.endswith("by_size") else None
        for k, v in want.items(): walk(f"{prefix}.{k}", got.get(k), v)
    else:
        eq(prefix, got, float(want) if isinstance(want, float) else want)
for src, doc in (("cp", cp["outcomes"]), ("cli", cli)):
    walk(f"{src} all", doc, ALL)
    walk(f"{src} by_repo[acme/web]", doc["by_repo"].get("acme/web"), WEB)
    walk(f"{src} by_repo[acme/api]", doc["by_repo"].get("acme/api"), API_PART)
walk("cp ?repo=acme/web", cp["repo_web"], {k: v for k, v in WEB.items()})
e = cp["empty"]
for k in ("sessions", "fix_rounds", "cache_read_share", "cost_per_verified_usd", "first_pass_rate"):
    eq(f"empty window {k} n", e[k]["n"], 0); eq(f"empty window {k} label", e[k]["label"], "not measured")
eq("empty window wall_s label", e["wall_s"]["all"]["label"], "not measured")
eq("empty window cost value is null", e["cost_per_verified_usd"]["value"], None)

# 3. /v1/cost/repos uses the same per-verified definition.
rows = {r["repo"]: r for r in cp["repos"]["rows"]}
eq("cost/repos acme/web usd_per_verified", rows["acme/web"]["usd_per_verified"], 0.9625)
eq("cost/repos acme/web verified_runs (ALREADY_SATISFIED excluded)", rows["acme/web"]["verified_runs"], 4)
eq("cost/repos acme/api usd_per_verified", rows["acme/api"]["usd_per_verified"], 0.675)
eq("cost/repos acme/api usd_per_verified_n", rows["acme/api"]["usd_per_verified_n"], 4)
print(f"py: {len(fails)} failed")
sys.exit(1 if fails else 0)
PY
py_rc=$?
n_checks="$(grep -c '^PASS ' "$T/py.out")"
if [ "$py_rc" -eq 0 ]; then ok "all $n_checks value checks match jq and the hand-computed numbers"; else bad "value checks failed: $(grep '^FAIL ' "$T/py.out" | head -12 | tr '\n' ';')"; fi

# LABEL DEFINITION VERSIONS (#939): a rate is read from one version, the newest, and the others stand beside it; one version alone adds no field.
# Planted fault: byLabelVersion() in engine10/types.ts returns one group (both legs fail).
cat > "$T/versions.ts" <<'TS'
import { join } from "node:path";
const root = process.argv[2]!;
const card = await import(join(root, "loki-ts/src/metrics/scorecard.ts"));
const stats = await import(join(root, "packages/control-plane/src/server/routes/stats.ts"));
const changes = [{ label: "VERIFIED", v: 1 }, { label: "FAILED", v: 1 }, { label: "VERIFIED", v: 2 }];
card.nameOlderLabels(changes, (r: { v: number }) => r.v);
console.log(changes.map((r) => r.label).join("|"));
const row = (labelVersion: number, verdict: string, costUsd: number) => ({ originRepo: "o/r", startedAt: "a", endedAt: "b", verdict, tampered: 0, attested: 1, sigChecked: 1, costUsd, totalSessions: 1, fixRounds: 0, escalations: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, wallS: 1, size: null, labelVersion });
const two = stats.outcomesReport([row(1, "VERIFIED", 4), row(1, "FAILED", 4), row(2, "VERIFIED", 1)]);
console.log(JSON.stringify([two.cost_per_verified_usd.value, two.by_label_version["1"].cost_per_verified_usd.value, "by_label_version" in stats.outcomesReport([row(1, "VERIFIED", 4)])]));
TS
lvv="$(bun "$T/versions.ts" "$ROOT" 2>&1)"
[ "$(sed -n 1p <<< "$lvv")" = 'VERIFIED (under label definition version 1)|FAILED (under label definition version 1)|VERIFIED' ] && ok "the scorecard counts the labels of one definition version and names the older ones apart" || bad "scorecard over two label versions: $lvv"
[ "$(sed -n 2p <<< "$lvv")" = '[1,8,false]' ] && ok "cost per VERIFIED run is read from one label definition version, the older one beside it" || bad "stats over two label versions: $lvv"

# One implementation of the per-verified division: costPerVerified in routes/stats.ts; cost.ts reads it.
defs="$(grep -rn 'function costPerVerified' packages/control-plane/src loki-ts/src | wc -l | tr -d ' ')"
DIV='[A-Za-z0-9_)] */ *(a\.)?(verified|pricedVerified)\b' # an expression divided by a verified count (the old cost.ts read a.usd / a.verified)
divs="$(grep -rnE "$DIV" packages/control-plane/src loki-ts/src | wc -l | tr -d ' ')"
[ "$defs" = "1" ] && ok "one costPerVerified definition" || bad "costPerVerified is defined $defs times"
[ "$divs" = "1" ] && ok "one place divides spend by verified runs" || bad "found $divs per-verified divisions: $(grep -rnE "$DIV" packages/control-plane/src loki-ts/src | head -3)"
grep -q 'costPerVerified(rs)' packages/control-plane/src/server/routes/cost.ts && ok "/v1/cost/repos reads costPerVerified" || bad "/v1/cost/repos does not read costPerVerified"

# Prices: loki-ts/data/model-pricing.json is the one table the engine reads, imported so the bundle carries it (a
# runtime read from dist/loki.js looked in a directory that does not exist). Every engine price equals its JSON row,
# the estimate table for opencode prices a current id from it and leaves an older id unpriced (null dollars,
# so a cap warns) instead of charging the current family rate, and no TS file reads the JSON at run time.
# Planted defects: spread FROM_PRICING_JSON instead of VERSIONED_IDS in price_table.ts (claude-3-5-haiku is then priced
# at $0.10/$0.50) and the "older id unpriced" case fails; put back a readFileSync of model-pricing.json in
# model_routes.ts and the one-reader check fails.
pr="$(cd "$ROOT/loki-ts" && bun -e '
const j = (await import("./data/model-pricing.json", { with: { type: "json" } })).default;
const { PRICING, loadDefaultMaxCostUsd } = await import("./src/runner/budget.ts");
const { priceFor } = await import("./src/providers/price_table.ts");
const { buildProviderCost } = await import("./src/providers/provider_cost.ts");
const { inferenceGeoMultiplier } = await import("./src/providers/model_routes.ts");
const rows = Object.entries(j.pricing);
const same = rows.every(([k, v]) => PRICING[k] && PRICING[k].input === v.input && PRICING[k].output === v.output && PRICING[k].cache_read === v.cache_read) && Object.keys(PRICING).length === rows.length;
const cur = ["claude-haiku-5-5", "claude-opus-5-5", "gpt-5.6-luna"].every((m) => { const p = priceFor(m); const r = j.pricing[m] ?? j.pricing[m.split("-")[1]]; return p.matched && p.price.input === r.input && p.price.output === r.output; });
const old = ["claude-3-5-haiku-20241022", "claude-3-opus-20240229", "claude-3-5-sonnet-20241022"].every((m) => buildProviderCost("opencode", m, "x".repeat(400), "y".repeat(400))?.total_cost_usd === null);
console.log([same, cur, old, loadDefaultMaxCostUsd() === j.default_max_cost_usd, inferenceGeoMultiplier({ LOKI_INFERENCE_GEO: "us" }) === j.inference_geo_multipliers.us].join(" "));' 2>&1)"
[ "$pr" = "true true true true true" ] && ok "prices: engine table equals the JSON; current ids priced from it; older ids unpriced; cap and geo multiplier from it" || bad "prices (engine=json current older cap geo): $pr"
readers="$(grep -rln 'model-pricing' loki-ts/src | xargs grep -l 'readFileSync' | xargs grep -n 'model-pricing.json"' | grep -v '^[^:]*:[0-9]*:import ' || true)"
[ -z "$readers" ] && ok "no loki-ts/src file reads model-pricing.json at run time" || bad "runtime readers of model-pricing.json: $readers"

# THE QUOTE (runner/router/cost_preview.ts): a band from every run that finished in this repository, failed and stopped ones included; its size's own band once three
# of that size finished; with none, "No number yet" or the row other projects have for the size; a run that found the work already there is no build and is left out; never a number from anywhere else. Run folders are written as the engine writes them.
# Planted defects, each turns its leg red: finishedRun skips a FAILED receipt or a run with no receipt (Q1, Q2); SIZE_RUNS 1 (Q3); a run with an unpriced
# session counted by its partial sum (Q4); a stopped run counted by its sessions without the child calls (Q1, Q3); an already-there run in the band (Q9); one reason for both empty histories (Q10); startText prints a figure with no history and no row (Q5); sizeEstimate writes nothing (Q6).
QT="$T/quote.ts"
cat > "$QT" <<'TS'
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const SRC = process.argv[2]!, repo = process.argv[3]!;
const cp = await import(`${SRC}/runner/router/cost_preview.ts`);
const runs = join(repo, ".loki", "runs"), leg = (n: string, c: boolean, d: unknown) => console.log(`${c ? "PASS" : "FAIL"} ${n}${c ? "" : `: ${JSON.stringify(d)}`}`);
const mk = (i: number, size: string, verdict: string, usd: (number | null)[], s: number, o: { receipt?: boolean; end?: boolean; child?: number; there?: boolean } = {}) => {
  const id = `e10-20260101T00000${i}Z-000${i}`, d = join(runs, id), ts = (k: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, k)).toISOString(); mkdirSync(d, { recursive: true });
  const ev = (seq: number, type: string, stage: string | null, data: Record<string, unknown>, at = seq) => JSON.stringify({ v: 1, seq, ts: ts(at), run: id, type, stage, data });
  writeFileSync(join(d, "events.jsonl"), [ev(0, "run.started", null, {}), ev(1, "variant", null, { size }), ...(o.there ? [ev(8, "stage.completed", "plan", { already_satisfied: true })] : []), ...usd.map((u, k) => ev(2 + k, "cost", "implement", { session_id: `${id}-${k}`, usd: u })), ...(o.end === false ? [] : [ev(9, "run.completed", null, { verdict, cost_usd: usd.includes(null) ? null : usd.reduce<number>((a, u) => a + u!, o.child ?? 0) }, s)])].join("\n") + "\n");
  if (o.receipt !== false) writeFileSync(join(d, "receipt.json"), JSON.stringify({ verdict, cost: { usd: usd.includes(null) ? null : usd.reduce<number>((a, u) => a + u!, 0) }, time: { total_s: s } }));
};
const none = cp.estimateFor(repo, { rows: [] });
leg("Q5 no finished run and no row for the size: the line says there is no number yet, and quotes no dollars", cp.startText(none) === "estimate: No number yet for a first run of this size." && cp.quotedUsd({ LOKI_E10_COST_ESTIMATE: JSON.stringify(none) }) === null && cp.sizedQuoteLine(JSON.stringify(none), "large") === cp.startText(none), cp.startText(none));
mk(1, "large", "VERIFIED", [2], 600); mk(2, "large", "FAILED", [40, 16], 7200); mk(3, "large", "FAILED", [0.6], 120, { receipt: false, child: 0.4 }); mk(4, "small", "NOT_PROVEN", [0.5], 60);
const est = cp.estimateFor(repo), text = (size?: string, cap = 0) => cp.startText({ ...est, ...(size ? { size } : {}) }, cap);
leg("Q1 a failed run is in the band, so the quote shows the worst case", text("large") === "estimate: large runs here cost $1.00 to $56.00, typically $2.00, in 2 to 120 min, typically 10 (3 finished runs, failed and stopped ones included); this is a guess: only 3 finished runs behind it, and the next run can cost more than the highest", text("large"));
leg("Q2 a stopped run with no receipt counts by the cost its last event carries, the child calls in it, and its clock", est.ok && est.est.runs === 4 && est.est.usd[0] === 0.5 && est.by_size.large.runs === 3, est);
leg("Q3 fewer than three runs of the size: every run is quoted and the line says how many are like this one", text("small") === "estimate: runs here cost $0.50 to $56.00, typically $1.50, in 1 to 120 min, typically 6 (4 finished runs, failed and stopped ones included; 1 of them small, like this one); this is a guess: only 4 finished runs behind it, and the next run can cost more than the highest", text("small"));
mk(5, "large", "FAILED", [3, null], 50, { receipt: false }); mk(6, "large", "NOT_PROVEN", [9], 50, { receipt: false, end: false }); mkdirSync(join(runs, "e10-broken"), { recursive: true }); writeFileSync(join(runs, "e10-broken", "events.jsonl"), "{not json\n");
leg("Q4 a run with a session nobody priced, a run still going and a broken folder are left out, never counted low", cp.estimateFor(repo).est.runs === 4 && JSON.stringify(cp.estimateFor(repo)) === JSON.stringify(est), cp.finishedRuns(repo));
mk(7, "small", "NOT_PROVEN", [0.03], 60, { there: true });
leg("Q9 a run that found the work already there built nothing, so it is in no band", JSON.stringify(cp.estimateFor(repo)) === JSON.stringify(est), cp.estimateFor(repo));
const bare = join(repo, "unpriced"); mkdirSync(join(bare, ".loki", "runs"), { recursive: true }); cpSync(join(runs, "e10-20260101T000005Z-0005"), join(bare, ".loki", "runs", "e10-20260101T000005Z-0005"), { recursive: true });
const noCost = cp.estimateFor(bare, { rows: [] }); leg("Q10 runs finished and none has a measured cost: the reason says that, not that no run finished", !noCost.ok && noCost.reason === "no finished run here has a measured cost yet" && !none.ok && none.reason === "no run has finished a build yet" && cp.startText(noCost) === cp.startText(none), noCost);
const env: Record<string, string> = { LOKI_E10_COST_ESTIMATE: cp.encodeEstimate({}, repo)! }, before = cp.quotedUsd(env); cp.sizeEstimate(env, "small"); const small = cp.quotedUsd(env); cp.sizeEstimate(env, "large");
const rb = cp.receiptBlock(env, 2, false, 600).cost_preview as { estimate: Record<string, unknown>; actual: Record<string, unknown> };
leg("Q6 the plan stage's size goes onto the carried estimate, and the receipt holds the quote that was shown with what it cost", before === 56 && small === 56 && rb.estimate["size"] === "large" && rb.estimate["usd_high"] === 56 && rb.estimate["runs"] === 3 && rb.actual["usd"] === 2 && (cp.receiptBlock({}, null, false, null).cost_preview as { estimate: string }).estimate.startsWith("NOT AVAILABLE (") && cp.quotedUsd({}) === null, rb);
const carried = JSON.stringify(est), sized = (raw: string | undefined, size: unknown, cap = 0) => cp.sizedQuoteLine(raw, size, cap);
leg("Q7 one quote per run, printed when the size is known: the quote of that size when enough runs of it finished, else every run's with how many are like this one; the same quote with no usable size; nothing with the preview off or a carried quote that cannot be read", sized(carried, "large") === text("large") && sized(carried, "small") === text("small") && [sized(carried, undefined), sized(carried, ""), sized(carried, 3)].every((x) => x === text()) && cp.encodeEstimate({ LOKI_COST_PREVIEW: "0" }, repo) === null && [sized(undefined, "large"), sized("{bad", "large")].every((x) => x === null), sized(carried, "large"));
leg("Q8 the highest above the person's cap is said in the sized line, and in none when the cap is above it", sized(carried, "large", 5) === text("large", 5) && text("large", 5).endsWith("; WARNING the highest is above your cap of $5.00") && !String(sized(carried, "large", 100)).includes("WARNING"), text("large", 5));
const sz = await import(`${SRC}/engine10/sizing.ts`);
const longTask = "fix the login redirect. " + "It must keep the return path and the query string. ".repeat(20), rule = sz.sizeTask(longTask, null, null);
leg("Q11 a quote built from five finished runs is not called a guess; one built from fewer says so and why", !cp.guessReason({ from: "here", runs: 5 }) && cp.guessReason({ from: "here", runs: 1 }) === "only 1 finished run behind it, and the next run can cost more than the highest" && cp.startText(est).includes("this is a guess: only 4 finished runs"), cp.startText(est));
const nine = Array.from({ length: 9 }, (_, i) => ({ run: `r${i}`, usd: 1 + i / 4, wallS: null })), at = (n: number, within: number) => cp.estimateOf(nine, { n, within }, []);
leg("Q12 fewer than four of the last five quotes here held: no number, and the line says how many held; four of five, or fewer than five quotes, still give the number", cp.startText(at(5, 3)) === "estimate: No number: the last 5 quotes here held for 3." && cp.bandFor(at(5, 3)) === null && at(5, 4).ok && at(2, 0).ok && cp.startText(at(5, 4)).startsWith("estimate: runs here cost $1.00 to $3.00"), [cp.startText(at(5, 3)), cp.startText(at(5, 4))]);
leg("Q13 the intake judge's size is the run's size; with no judge answer the rule stands, and the length of the text is no reason of it", rule.size === "normal" && !rule.reasons.some((r: string) => r.includes("chars")) && sz.effectiveSize(rule, { size: "small", plan_or_skip: "skip", reason: "one redirect fix" }).size === "small" && sz.effectiveSize(rule, null).size === "normal", rule);
TS
res="$(mkdir -p "$T/quote-repo" && bun "$QT" "$ROOT/loki-ts/src" "$T/quote-repo" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "quote ${l#PASS }" ;; *) bad "quote ${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 13 ] || bad "quote driver: expected 13 legs, got $(grep -c '^PASS ' <<< "$res")"
eo="$(cd "$ROOT/loki-ts" && LOKI_COST_PREVIEW=0 bun src/cli.ts estimate 2>&1)"
[ "$eo" = "estimate: OFF (LOKI_COST_PREVIEW=0)" ] && ok "LOKI_COST_PREVIEW=0 makes loki estimate print OFF" || bad "LOKI_COST_PREVIEW=0 estimate: $eo"

# (d) quote accuracy over eight receipts plus an unreadable one and an empty dir. In range: q1 (0.15), q2 (0.30), q3 (0.20),
# q4 (0.12 = usd_low) and q5 (0.40 = exactly usd_high); above the range: q6 (0.50). Skipped, never counted as 0: q7 actual
# NOT RECORDED, q8 estimate NOT AVAILABLE, q9 not JSON, q10 no receipt. Range 0.12-0.40; q1..q4 carry usd_mid 0.20, q5/q6 use the range midpoint 0.26.
QA="$T/qa-repo"; mkdir -p "$QA/.loki/runs"
qa_rcpt() { # id estimate actual
    mkdir -p "$QA/.loki/runs/$1"
    printf '{"cost_preview":{"estimate_source":"rough_prior","estimate":%s,"actual":{"usd":%s,"wall_s":10}}}\n' "$2" "$3" > "$QA/.loki/runs/$1/receipt.json"
}
EST='{"usd_low":0.12,"usd_high":0.4,"usd_mid":0.2}'
qa_rcpt q1 "$EST" 0.15; qa_rcpt q2 "$EST" 0.30; qa_rcpt q3 "$EST" 0.20; qa_rcpt q4 "$EST" 0.12
qa_rcpt q5 '{"usd_low":0.12,"usd_high":0.4}' 0.40; qa_rcpt q6 '{"usd_low":0.12,"usd_high":0.4}' 0.50
qa_rcpt q7 "$EST" '"NOT RECORDED"'; qa_rcpt q8 '"NOT AVAILABLE (no project shape recorded for this repo)"' 0.2
mkdir -p "$QA/.loki/runs/q9"; echo '{not json' > "$QA/.loki/runs/q9/receipt.json"; mkdir -p "$QA/.loki/runs/q10"
# errors |actual-mid|/actual: q1 0.3333, q2 0.3333, q3 0, q4 0.6667, q5 |0.4-0.26|/0.4 = 0.35, q6 |0.5-0.26|/0.5 = 0.48
# sorted 0, .3333, .3333, .35, .48, .6667 -> median (0.3333+0.35)/2 = 0.34167
QAJS='const m = await import("./src/runner/router/cost_preview.ts"), rr = await import("./src/util/repo_record.ts"); console.log(JSON.stringify(m.quoteAccuracy(rr.runDirsIn(process.argv[1]!))));'
qa="$(cd "$ROOT/loki-ts" && bun -e "$QAJS" "$QA/.loki/runs" 2>&1)"
[ "$(printf '%s' "$qa" | jq -c '[.n,.within_range]' 2>/dev/null)" = "[6,5]" ] && ok "quoteAccuracy: n=6, 5 in range (usd_high inclusive); NOT RECORDED, NOT AVAILABLE, unreadable and missing receipts skipped" || bad "quoteAccuracy counts: $qa"
[ "$(printf '%s' "$qa" | jq -r '(.median_abs_pct_error*10000|round)' 2>/dev/null)" = "3417" ] && ok "quoteAccuracy: median error 34.17% (hand-computed)" || bad "quoteAccuracy median: $qa"
[ "$(cd "$ROOT/loki-ts" && bun -e "$QAJS" "$T/none" 2>&1 | jq -c '[.n,.median_abs_pct_error]')" = "[0,null]" ] && ok "quoteAccuracy: no runs dir reads n=0, median null" || bad "quoteAccuracy on a missing dir"
(cd "$QA" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes --json) >"$T/qa-cli.json" 2>"$T/qa-cli.err"
[ "$(jq -c '[.quote_accuracy.n,.quote_accuracy.within_range,(.quote_accuracy.median_abs_pct_error*10000|round)]' "$T/qa-cli.json" 2>/dev/null)" = "[6,5,3417]" ] && ok "loki stats --outcomes --json reports quote_accuracy (committed bundle)" || bad "stats --outcomes quote_accuracy (needs a dist rebuild if red): $(head -c 300 "$T/qa-cli.json") $(tail -2 "$T/qa-cli.err")"
(cd "$QA" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes) >"$T/qa-cli.txt" 2>&1
grep -q 'Quote accuracy  *5 of 6 in range, median error 34%' "$T/qa-cli.txt" && ok "loki stats --outcomes prints the Quote accuracy row" || bad "stats --outcomes text row: $(grep -i quote "$T/qa-cli.txt" | head -2)"

# 11.182.0 run-says (#686). (b) outcomeFor writes a not_proven row for NOT PROVEN and none for SPEC_CONFLICT. (d) A piped LiveLine prints a line per turn, proof run, acceptance
# round and review, and repeats the status every 60 s; a terminal gets none of it. The LiveLine cell lives here, not in
# engine10-e2e-stub.sh, because that file is owned by another lane this round.
# Planted defects: (b) outcomeFor returns null for NOT PROVEN;
# (d) LiveLine.tick never repeats, and separately pipedEvent also runs on a terminal.
RSJS="$T/run-says.ts"
cat > "$RSJS" <<'TS'
const SRC = process.argv[2]!, cache = process.argv[3]!;
const cp = await import(`${SRC}/runner/router/cost_preview.ts`);
const { LiveLine } = await import(`${SRC}/e10ext/liveline.ts`);
const out: Record<string, unknown> = {};
const shape = "ts-lib", W = cp.WALL_KIND;
const row = (verdict: string, usd: number, executor = "sonnet", owner: string | null = null) => ({ shape, executor, verdict, owner, escalated: false, usd, wallS: 100, wallKind: W, pipeline: "P" });
const partial = cp.outcomeFor(shape, "claude-sonnet-4", "NOT_PROVEN", 5.42, 1972);
out.partial = partial === null ? null : { verdict: partial.verdict, owner: partial.owner, escalated: partial.escalated, usd: partial.usd, wallS: partial.wallS, wallKind: partial.wallKind };
out.spec_conflict = cp.outcomeFor(shape, "sonnet", "SPEC_CONFLICT", 1, 10);
out.already = cp.outcomeFor(shape, "sonnet", "ALREADY_SATISFIED", 1, 10);
const ev = (type: string, stage: string | null, data: Record<string, unknown> = {}) => ({ v: 1, seq: 0, ts: "2026-01-01T00:00:00Z", run: "r1", type, stage, data });
const drive = (tty: boolean) => {
  let buf = "", t = 0; const ll = new LiveLine({ tty, write: (s: string) => { buf += s; }, now: () => t, columns: 200, graceS: 0, env: {} });
  ll.onEvent(ev("stage.started", "implement"));
  t = 1000; ll.onEvent(ev("session.started", "implement")); t = 2000; ll.onEvent(ev("session.started", "implement"));
  ll.onEvent(ev("proof.rerun", "implement", { proved: 30, failed: 0 }));
  ll.onEvent(ev("acceptance.round", "implement", { round: 1, met: 6, unmet: 2 }));
  ll.onEvent(ev("review.early", "implement", { level: "block", findings: 12 }));
  ll.onEvent(ev("proof.rerun", "implement", {})); ll.onEvent(ev("acceptance.round", "implement", { round: 2 })); // missing numbers print nothing
  t = 4000; for (let i = 0; i < 14; i++) { ll.tick(); t += 10_000; }
  return buf;
};
out.pipe = drive(false).split("\n").filter((l) => l !== "");
const tb = drive(true);
out.tty_events = ["turn 2 started", "Loki ran the proof", "acceptance check", "independent review"].filter((x) => tb.includes(x));
out.tty_newline = tb.includes("\n");
console.log(JSON.stringify(out));
TS
rs="$(cd "$ROOT/loki-ts" && bun "$RSJS" "$ROOT/loki-ts/src" "$T/rs-cache" 2>&1)"
rsj() { printf '%s' "$rs" | jq -r "$1" 2>/dev/null; }
[ "$(rsj '.partial|[.verdict,.owner,.escalated,.usd,.wallS,.wallKind]|@json')" = '["not_proven",null,false,5.42,1972,"total-v1"]' ] && [ "$(rsj .spec_conflict)" = "null" ] && [ "$(rsj .already)" = "null" ] && ok "outcomeFor: NOT_PROVEN is a not_proven row; SPEC_CONFLICT and ALREADY_SATISFIED write none" || bad "outcomeFor: $rs"
[ "$(rsj '.pipe|length')" = "7" ] && [ "$(rsj '.pipe[0]')" = "[implement] implementing  0s  run 0s  spend not measured yet" ] && [ "$(rsj '.pipe[1]|startswith("[implement] turn 2 started  run 2s  spend not measured yet")')" = "true" ] && [ "$(rsj '.pipe[2]')" = "[implement] Loki ran the proof: 30 passed, 0 failed" ] && [ "$(rsj '.pipe[3]')" = "[implement] acceptance check, round 1: 6 of 8 lines met" ] && [ "$(rsj '.pipe[4]')" = "[implement] independent review: block, 12 findings" ] && [ "$(rsj '[.pipe[5],.pipe[6]]|map(startswith("[implement] implementing"))|all')" = "true" ] && ok "piped LiveLine: one stage line, a line per turn, proof, acceptance round and review, two repeats in 130 s of silence" || bad "piped LiveLine: $rs"
[ "$(rsj '.tty_events|length')" = "0" ] && [ "$(rsj .tty_newline)" = "false" ] && ok "terminal LiveLine: the same events add no line" || bad "terminal LiveLine: $rs"


# loki improve TRIAGE: the causes view. The driver (tests/min/fixtures/improve/causes.ts) writes 21 run folders worked out by hand (8 cause
# groups, 6 skipped runs, one corrupt events file, one corrupt receipt) and holds B1 to B4 and B6: groups, counts, distinct tasks, cost with its priced
# count and rank (B1), "not measured" for an unpriced group (B2), fix place, subjects and the many-tasks note (B3), skipped runs in no group and
# the unknown groups last (B4), broken input and the plain text (B6), and GET /v1/improve/causes answering 404.
# Planted defects, each run against this driver on 2026-12-07 and restored: (2) add a null cost as 0: B1, B2 and B6 fail.
# (3) count a cancelled run as finished: B4 fails. (5) merge unknown into model: B1, B2, B3, B4 and B6 fail. (1) rank by cost first: B1 and B3 fail.
# (4) print the first group's fix place on every group: B6 fails.
# (8) count tasks by run id: B1 and B3 fail. (10) set the note on repeats of one task: B3 fails.
res="$(bun "$ROOT/tests/min/fixtures/improve/causes.ts" "$T/improve-causes" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "improve ${l#PASS }" ;; FAIL\ *) bad "improve ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "improve causes driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# The dashboard's run cost equals the terminal's Cost line. The terminal and run.completed sum the stage cost events plus this run's child sessions
# (util/child_ledger.ts runCost with the repo's .loki: the reviewer and other tool-less calls); the server cannot read that ledger, so projectRun
# takes a finished run's total from run.completed and keeps the events for a live or a tampered run. FireLater#101 on 11.208.0 read 5.01 on the
# dashboard and 6.08 in the terminal. Planted defect (fails the leg, run 2026-12-08): projectRun ignores run.completed cost_usd again.
cat > "$T/cp-child.ts" <<'TS'
const { projectRun } = await import(process.argv[2]! + "/packages/control-plane/src/server/runs.ts");
const ev = (seq: number, type: string, stage: string | null, data: Record<string, unknown>) => ({ v: 1, seq, ts: `2026-12-01T10:00:${String(seq).padStart(2, "0")}.000Z`, run: "cp-child", type, stage, data });
const head = [ev(0, "run.started", null, { provider: "claude", model: "sonnet" }), ev(1, "cost", "implement", { session_id: "a", usd: 1.25 }), ev(2, "cost", "prove", { session_id: "b", usd: 2 })];
const done = ev(3, "run.completed", null, { verdict: "FAILED", not_proven: [], cost_usd: 4.5, wall_s: 10 });
const live = projectRun(head, "s", "cp-child"), fin = projectRun([...head, done], "s", "cp-child"), tam = projectRun([...head, ev(3, "tamper.detected", null, {}), { ...done, seq: 4 }], "s", "cp-child");
console.log(JSON.stringify([[live.costUsd, live.partialUsd], [fin.costUsd, fin.partialUsd, fin.measuredSessions], [tam.costUsd]]));
TS
CPC="$(bun "$T/cp-child.ts" "$ROOT" 2>&1)"
[ "$CPC" = '[[3.25,3.25],[4.5,4.5,2],[3.25]]' ] && ok "dashboard cost: a finished run reads the run.completed total (child sessions included), a live or tampered run reads its cost events" || bad "dashboard cost with child sessions: $CPC"

# A1 CHANGE GRAPH: the driver (tests/min/fixtures/change-graph.ts) holds C1 to C10 on its own file stores, apart from the outcome fixtures above:
# change_id and change event validation (C1), the change_id a run records (C2), the emitter that never throws (C3), a store written at 11.208.0
# migrating with every run a Change of its own (C4), the 11.208.0 migrator opening the 0009 store and its rows folded in on the next start (C5),
# one issue's runs as one Change with cost null when one run is unpriced (C6), which change events count (C7), a change stream with no runs row
# (C8), GET /v1/changes filters, order, paging and 404 (C9), prune, run removal and reconcile re-folding Changes (C10), and the review fixes
# C11 to C20 (worker change_id, emitter, pull request ids, 1200-run Change, failing fold, effective verdict, unsigned counts, prune of named
# Changes, limit and cursor, status names). Planted defects are listed in the header of this file.
mkdir -p "$T/change-graph"
res="$(bun "$ROOT/tests/min/fixtures/change-graph.ts" "$T/change-graph" "$HOME/.loki/keys/receipt-ed25519.pem" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "change graph ${l#PASS }" ;; FAIL\ *) bad "change graph ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "change graph driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# D3 ACCURACY LEDGER: the driver (tests/min/fixtures/accuracy-ledger.ts) holds D1 to D18 on its own file stores with a stub gh (no real GitHub
# call): a reverted VERIFIED Change counted against the right Change (D1), a tampered VERIFIED run never VERIFIED (D2), unknown never success
# (D3), a squash merge matched (D4), a three-run Change counted once (D5), rates withheld below the minimum sample (D6), a gh failure keeping
# the old values (D7), no pass or gh call and unchanged CLI output with the switches off (D8), a dropped pr_outcomes table failing nothing (D9),
# owner-only scope (D10), no GitHub text stored (D11), the per-pass bound at 5000 Changes (D12), and `loki outcomes` with
# LOKI_OUTCOMES_SOURCE=control (D13; the real bin/loki, committed bundle; the leg after it holds the bundled bun), the 0013 migration (D15), a full revert pull
# request page (D16), a pull request resolved by pr view (D17) and the gh jq filter run by the real jq (D18). Planted defects: the driver's header.
mkdir -p "$T/accuracy-ledger"
res="$(bun "$ROOT/tests/min/fixtures/accuracy-ledger.ts" "$T/accuracy-ledger" "$HOME/.loki/keys/receipt-ed25519.pem" 2>&1)"; arc=$?
# the driver's exit status follows its legs: non-zero with any FAIL line, and non-zero on its planted self-test leg
if grep -q '^FAIL ' <<< "$res"; then [ "$arc" -ne 0 ] && ok "accuracy ledger driver exits $arc with a failing leg" || bad "accuracy ledger driver exits 0 with a failing leg"; else [ "$arc" -eq 0 ] && ok "accuracy ledger driver exits 0 with every leg passing" || bad "accuracy ledger driver exits $arc with no failing leg"; fi
AL_SELFTEST_FAIL=1 bun "$ROOT/tests/min/fixtures/accuracy-ledger.ts" "$T/accuracy-selftest" "$HOME/.loki/keys/receipt-ed25519.pem" >/dev/null 2>&1; src=$?
[ "$src" -ne 0 ] && ok "accuracy ledger driver exits non-zero on its planted failing leg ($src)" || bad "accuracy ledger driver exits 0 on its planted failing leg"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "accuracy ledger ${l#PASS }" ;; FAIL\ *) bad "accuracy ledger ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "accuracy ledger driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ledger with no bun on PATH: cmd_outcomes uses the bundled bun, and with none says what is missing and reads nothing.
# Plant: put `command -v bun` back in cmd_outcomes.
NB="$T/nb"
mkdir -p "$NB/autonomy/lib" "$NB/loki-ts/dist" "$NB/node_modules/@oven/bun-t/bin"
cp "$ROOT/autonomy/loki" "$NB/autonomy/loki"
cp "$ROOT/autonomy/lib/bun-entry.sh" "$NB/autonomy/lib/bun-entry.sh"
ln -s "$ROOT/providers" "$NB/providers"
ln -s "$(command -v bun)" "$NB/node_modules/@oven/bun-t/bin/bun"
echo 'console.log(["LEDGER-READ", ...process.argv.slice(2)].join(" "));' > "$NB/loki-ts/dist/loki.js"
nbrun() { env -u LOKI_TS_ENTRY PATH=/usr/bin:/bin SKILL_DIR="$NB" LOKI_OUTCOMES_SOURCE=control bash "$NB/autonomy/loki" outcomes --json 2>"$T/nb.err"; }
out="$(nbrun)"; rc=$?
[ "$rc" -eq 0 ] && [ "$out" = "LEDGER-READ outcomes --json" ] && ! grep -q 'needs bun' "$T/nb.err" && ok "ledger with no bun on PATH is read by the bundled bun" || bad "ledger with no bun on PATH: rc=$rc out=$out err=$(head -3 "$T/nb.err")"
rm -rf -- "$NB/node_modules"
out="$(nbrun)"; rc=$?
[ "$rc" -eq 1 ] && [ -z "$out" ] && grep -q '^loki outcomes: the ledger was not read: bun missing' "$T/nb.err" && ok "ledger with no runtime says so and prints nothing" || bad "ledger with no runtime: rc=$rc out=$out err=$(head -3 "$T/nb.err")"

# B3 METERING: GET /v1/cost/metering and `loki stats --metering` (commands/stats.ts runMetering) on an in-memory Control Plane with
# priced, unpriced (partly priced) and subscription runs in organisations acme (api, web, ops) and beta (lab), teams acme/t1 = api, web and
# acme/t2 = web (web is shared). Legs: every organisation's figures equal the sum of its repositories' (runs, micro-dollars measured, tokens,
# sessions; dollars null when any of its repositories has an unpriced run); acme's dollars are null and labelled "not priced"; beta's (all
# priced) are exact; the shared repository is counted in both teams and the note says team rows do not sum to the organisation; CSV and JSON
# agree; a run whose run.started says budget unmetered is counted in "N runs started unmetered"; the CLI prints the same CSV.
# Planted defects (each reverted; run 2026-12-09):
#   P24. routes/cost.ts meterRow: usd = the priced sum even with unpriced runs: the "not priced" legs fail.
#   P25. routes/cost.ts metering: keep one team per repository (the first): the shared-repository leg fails.
#   P26. routes/cost.ts USAGE_COLS unmetered: the outer columns left bare (bound to e): the unmetered leg fails.
cat > "$T/meter.ts" <<'TS'
import { join } from "node:path";
const root = process.argv[2]!;
const { createApp } = await import(join(root, "packages/control-plane/src/server/app.ts"));
const { runTenancyCommand } = await import(join(root, "packages/control-plane/src/db/tenancy.ts"));
const { runMetering } = await import(join(root, "loki-ts/src/commands/stats.ts"));
const { app, db } = createApp({ dbPath: ":memory:" });
const io = { out: () => {}, err: (s: string) => console.log(`FAIL tenancy: ${s}`) };
for (const a of ["org create acme", "org create beta", "org repos acme --add acme/api,acme/web,acme/ops", "org repos beta --add beta/lab", "team create acme t1", "team create acme t2", "team repos acme t1 acme/api acme/web", "team repos acme t2 acme/web"]) runTenancyCommand(db, a.split(" "), io);
// [run, repo, session usd list (null = unpriced session), tokens per session, change, unmetered]
const R: [string, string, (number | null)[], number, string, boolean][] = [
  ["m1", "acme/api", [0.1, 0.2], 100, "chg-1", false], ["m2", "acme/api", [0.3333335], 70, "chg-1", false],
  ["m3", "acme/web", [null, null], 40, "chg-2", false], // subscription run: no session priced
  ["m4", "acme/web", [0.5, null], 30, "chg-3", true],   // partly priced, started unmetered
  ["m5", "acme/ops", [0.25], 10, "chg-4", false],
  ["m6", "beta/lab", [1.000001, 2], 5, "chg-5", false], ["m7", "beta/lab", [0.75], 5, "chg-6", false],
];
for (const [id, repo, usd, tok, change, unmetered] of R) {
  const ev = (seq: number, type: string, data: Record<string, unknown>) => ({ v: 1, seq, ts: `2026-11-1${seq}T10:00:00.000Z`, run: id, type, stage: seq ? "implement" : null, data });
  const evs = [ev(0, "run.started", { origin_repo: repo, provider: "claude", model: "sonnet", change_id: change, ...(unmetered ? { budget: "unmetered" } : {}) }),
    ...usd.map((u, k) => ev(k + 1, "cost", { session_id: `s${k}`, model: "sonnet", ...(u === null ? {} : { usd: u }), input_tokens: tok, output_tokens: 1, cache_read_tokens: 2, cache_creation_tokens: 3 }))];
  const r = await app.request("/v1/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "meter", run_id: id, events: evs }) });
  if (r.status !== 200) console.log(`FAIL ingest ${id}: ${r.status}`);
}
const leg = (name: string, cond: boolean, detail: unknown) => console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : `: ${JSON.stringify(detail).slice(0, 700)}`}`);
const get = async (p: string) => (await app.request(`/v1/cost/metering?period=month&at=2026-11-20T00:00:00Z&${p}`));
const J = async (by: string) => (await (await get(`by=${by}`)).json()) as { rows: Record<string, unknown>[]; totals: Record<string, unknown>; note?: string; unmetered: string; definitions: Record<string, string> };
const [org, repo, team, change] = [await J("org"), await J("repo"), await J("team"), await J("change")];
const byKey = (m: { rows: Record<string, unknown>[] }, k: string) => Object.fromEntries(m.rows.map((r) => [String(r[k]), r]));
const orgs = byKey(org, "org"), repos = byKey(repo, "repo"), teams = byKey(team, "team");
const NUM = ["runs", "priced_runs", "unpriced_runs", "unmetered_runs", "measured_usd_micros", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "tokens", "sessions", "measured_sessions"];
const sumOf = (rs: Record<string, unknown>[]) => Object.fromEntries(NUM.map((k) => [k, rs.reduce((a, r) => a + Number(r[k]), 0)]));
let reconcile = true; const why: unknown[] = [];
for (const [o, list] of [["acme", ["acme/api", "acme/web", "acme/ops"]], ["beta", ["beta/lab"]]] as const) {
  const s = sumOf(list.map((r) => repos[r]!)), anyNull = list.some((r) => repos[r]!.usd === null);
  const usdSum = anyNull ? null : list.reduce((a, r) => a + Number(repos[r]!.usd_micros), 0);
  for (const k of NUM) if (s[k] !== orgs[o]![k]) { reconcile = false; why.push([o, k, s[k], orgs[o]![k]]); }
  if (usdSum !== orgs[o]!.usd_micros) { reconcile = false; why.push([o, "usd_micros", usdSum, orgs[o]!.usd_micros]); }
}
const allSum = sumOf(org.rows);
for (const k of NUM) if (allSum[k] !== org.totals[k]) { reconcile = false; why.push(["totals", k, allSum[k], org.totals[k]]); }
leg("reconciliation: each organisation equals the sum of its repositories, and the organisations sum to the total (no repository in two)", reconcile, why);
leg("acme has unpriced runs: usd null with usd_note not priced, measured micro-dollars a stated lower bound (0.1+0.2+0.333334+0.5+0.25)", orgs.acme!.usd === null && orgs.acme!.usd_note === "not priced" && orgs.acme!.unpriced_runs === 2 && orgs.acme!.measured_usd_micros === 1383334, orgs.acme);
leg("beta is fully priced: usd exact in micro-dollars (1.000001 + 2 + 0.75)", orgs.beta!.usd === 3.750001 && orgs.beta!.usd_micros === 3750001 && !("usd_note" in orgs.beta!), orgs.beta);
leg("sessions and measured share: acme 8 sessions (2+1+2+2+1), 5 priced, share 0.625", orgs.acme!.sessions === 8 && orgs.acme!.measured_sessions === 5 && orgs.acme!.measured_share === 0.625, orgs.acme);
leg("the shared repository acme/web is counted in t1 and in t2, and the note says team rows do not sum to the organisation", teams["acme/t1"]!.runs === 4 && teams["acme/t2"]!.runs === 2 && /do not sum to the organisation/.test(team.note ?? ""), { teams, note: team.note });
leg("per Change: chg-1 holds two priced runs, chg-2 (subscription) is not priced", byKey(change, "change")["chg-1"]!.runs === 2 && byKey(change, "change")["chg-1"]!.usd_micros === 633334 && byKey(change, "change")["chg-2"]!.usd === null, change.rows);
leg("one run started unmetered is counted in its own line", org.unmetered === "1 runs started unmetered" && org.totals.unmetered_runs === 1 && orgs.acme!.unmetered_runs === 1, org.unmetered);
const csv = await (await get("by=org&format=csv")).text(), lines = csv.trim().split("\n"), head = lines[0]!.split(",");
const cell = (row: string, col: string) => lines.find((l) => l.startsWith(`${row},`))!.split(",")[head.indexOf(col)];
leg("CSV agrees with JSON: acme usd empty with usd_note not priced, beta 3.750001, TOTAL tokens", cell("acme", "usd") === "" && cell("acme", "usd_note") === "not priced" && cell("beta", "usd") === "3.750001" && cell("TOTAL", "tokens") === String(org.totals.tokens), lines);
const fetchImpl = (async (u: string, init?: RequestInit) => { const x = new URL(u); return app.request(x.pathname + x.search, init); }) as unknown as typeof fetch;
const cli = await runMetering(["--metering", "--by", "org", "--period", "month", "--at", "2026-11-20T00:00:00Z"], { LOKI_CONTROL_URL: "http://cp.invalid" }, fetchImpl);
leg("loki stats --metering prints the route's CSV", cli.exitCode === 0 && cli.stdout === csv.replace(/\n$/, ""), cli);
const cliJ = await runMetering(["--metering", "--by", "team", "--json", "--at", "2026-11-20T00:00:00Z"], { LOKI_CONTROL_URL: "http://cp.invalid" }, fetchImpl);
leg("loki stats --metering --json prints the route's JSON", cliJ.exitCode === 0 && JSON.parse(cliJ.stdout).note === team.note, cliJ);
const bad = await runMetering(["--metering", "--by", "planet"], { LOKI_CONTROL_URL: "http://cp.invalid" }, fetchImpl);
leg("a bad --by is a usage error (exit 2)", bad.exitCode === 2 && /by must be one of/.test(bad.stderr ?? ""), bad);
process.exit(0);
TS
res="$(cd "$T" && bun "$T/meter.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "metering: ${l#PASS }" ;; FAIL\ *) bad "metering: ${l#FAIL }" ;; esac
done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 11 ] || bad "metering driver: expected 11 legs, got $(grep -c '^PASS ' <<< "$res"): $(grep -v '^PASS ' <<< "$res" | head -3 | tr '\n' ' ')"

# #760 (d). Planted defect: improve.ts cost_usd back to runCostUsd only (the improve total leg).
F2M="$(cd "$ROOT/loki-ts" && bun -e '
const im = await import("./src/metrics/improve.ts");
const ev = (type, data, stage = null) => ({ v: 1, seq: 0, ts: "2026-12-09T15:51:06Z", run: "e10-x", type, stage, data });
const rec = im.recordOf({ run_id: "e10-x", events: [ev("run.started", {}), ev("cost", { usd: 1.6 }, "implement"), ev("run.completed", { verdict: "NOT_PROVEN", cost_usd: 2.05 })], receipt: null, applied: [], alive: false, discarded: false });
console.log("improve=" + rec.cost_usd);
' 2>&1)"
has "#760 (d): loki improve reads a finished run's recorded total, not the stage events alone" "$F2M" "improve=2.05"


# SCORECARD (#1015, #772): the driver (tests/min/fixtures/scorecard.ts) holds SC1 to SC12 on one made-up history and record. Planted defects (each alone,
# the named leg red, restored): scorecard.ts upperBound returns k/n (SC1, SC2); compared drops HUMAN_MIN (SC2); stayedOf ignores after_deploy (SC3);
# cardLine counts edited changes as wrong holds (SC4); humanChanges keeps the pull requests Loki opened (SC7); cardRows drops the unread ones (SC8);
# scorecard counts young reverted changes of people (SC7); humanChanges counts a revert however late it came (SC12).
mkdir -p "$T/scorecard/home"
res="$(HOME="$T/scorecard/home" bun "$ROOT/tests/min/fixtures/scorecard.ts" "$ROOT" "$T/scorecard" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "scorecard ${l#PASS }" ;; FAIL\ *) bad "scorecard ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "scorecard driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# SCORECARD PAGE (--out): on the record the driver above left, the file a person hands outside. OUT1 to OUT4 through bin/loki, OUT5 and OUT6 on made-up cards.
SP="$T/scorecard/score"
page() { (cd "$SP" && HOME="$T/scorecard/home" bash "$ROOT/bin/loki" report scorecard --no-refresh "$@" 2>&1); }
said="$(page --out "$T/page1.md")"; rc=$?
page --out "$T/page2.md" >/dev/null
[ "$rc" = 0 ] && [ "$(sed -n 1p <<<"$said")" = "Repositories named in the file: github.com/acme/score" ] && cmp -s "$T/page1.md" "$T/page2.md" \
    && ! grep -qE "$T|/pull/|r0[0-9]" "$T/page1.md" && ok "OUT1 --out names the repositories first and writes a stable page with no path, link or run id" || bad "OUT1: rc=$rc $said"
want="$(page --json | jq -r '.[0].lines[] | [(if .category == "all" then "All changes" else .category end), .closed, .kept.of, "too few to say (\(.kept.n) of \(.kept.of) settled)",
    ([.labels[].reverted] | add), ([.labels[].after_deploy] | add), "too few to say (\(.kept.of) settled)"] | "| " + (map(tostring) | join(" | ")) + " |"')"
got="$(grep -E '^\| (All changes|code|docs) ' "$T/page1.md" 2>/dev/null)"
[ -n "$want" ] && [ "$got" = "$want" ] && ok "OUT2 the page's numbers are --json's" || bad "OUT2: got [$got] want [$want]"
[ -s "$T/page1.md" ] && ! grep -qF '%' "$T/page1.md" && grep -qF 'who have 2 changes old enough to judge (100 are needed)' "$T/page1.md" \
    && ok "OUT3 under the minimums no rate and no comparison with people is shown" || bad "OUT3: $(cat "$T/page1.md" 2>&1)"
echo mine >"$T/mine.md"
said="$(page --out "$T/mine.md")"; rc=$?
[ "$rc" = 2 ] && [ "$(cat "$T/mine.md")" = mine ] && grep -qF 'already exists. Loki never overwrites a file' <<<"$said" \
    && ok "OUT4 an existing file is left as it is" || bad "OUT4: rc=$rc $said"
res="$(HOME="$T/scorecard/home" bun --no-env-file --config=/dev/null -e '
const sc = await import(process.argv[1] + "/loki-ts/src/metrics/scorecard.ts");
const rows = Array.from({ length: 12 }, (_, n) => ({ run_id: "u" + n, pr_url: "u", label: "VERIFIED", category: "code", stayed: n > 0, usd: 3, asks: 0, answer_minutes: [],
  outcome: { state: "merged", merged_at: "2026-11-02T00:00:00Z", read_at: "2026-12-20T00:00:00Z", reverted: n ? false : { sha: "f" }, checks: null, edit: { kind: "as-delivered" }, review: { others: 1 }, later_fix: false } }));
const people = Array.from({ length: 100 }, (_, n) => ({ sha: "p" + n, at: "2026-11-02T00:00:00Z", category: "code", reverted: n < 5 }));
const repo = "github.com/acme/x`\n# [me](http://e.vil) @all\u001b[31m\u202e";
const md = sc.scorecardPage([sc.cardOf({ repo, rows, people, unread: 1, open: 0, merge_without_review: [] })]);
console.log(md.includes("## Repository `github.com/acme/x??# [me](http://e.vil) @all?[31m?`\n") && !/[\x1b\u202e]/.test(md) && md.split("\n").filter((l) => l.startsWith("# ")).length === 1 ? "name-ok" : "name-bad " + md);
console.log(md.includes("| code | 12 | 12 | 11 of 12 (92%) | 1 | 0 | $3.27 |") && md.includes("Loki reverted 1 of 12 (8%), people 5 of 100 (5%): nothing is shown yet") && md.includes("1 of 13 pull requests could not be read") ? "rate-ok" : "rate-bad " + md);
' "$ROOT" 2>&1)"
grep -qx "name-ok" <<<"$res" && ok "OUT5 a hostile repository name is cleaned for the terminal and for markdown" || bad "OUT5: $res"
grep -qx "rate-ok" <<<"$res" && ok "OUT6 from the minimums on, the share, the cost and people's rate are shown, and what was not read" || bad "OUT6: $res"

# IMPLEMENT-COST (written 2026-12-10, not run: suites deferred to the final pass): the implement stage's cost split by why each session ran. Iteration ids map
# to phases by a tag set at the hand-back (review findings, unmet lines, judged fix) else by suffix; each phase sums a field only when every session has it, a
# CLI-invoker placeholder (unmetered) and a missing record read null, never 0; the SDK parser counts Read calls on an already-read path, each call once.
# Plants: implement.ts phaseOfIteration maps "-pf" to other_resume (the phases row reads other_resume); cost_breakdown.ts implementCostSplit prices the
# unmetered placeholder (proof_missing reads 0); sdk_stream_parser.ts counts a repeated frame of one call as a re-read (reread reads 3).
ICS="$(cd "$ROOT/loki-ts" && T="$T" bun --no-env-file --config=/dev/null -e '
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const fs = await import("node:fs"), cb = await import("./src/util/cost_breakdown.ts"), im = await import("./src/engine10/stages/implement.ts"), sp = await import("./src/runner/sdk_stream_parser.ts"), j = JSON.stringify, T = process.env.T + "/ics", m = T + "/.loki/metrics";
fs.mkdirSync(m, { recursive: true });
fs.writeFileSync(m + "/result-cost-r1-impl.json", j({ total_cost_usd: 3.9, input_tokens: 10, output_tokens: 20, cache_read_tokens: 900, num_turns: 41, tool_calls: 80, compactions: 1, re_reads: 7 }));
fs.writeFileSync(m + "/result-cost-r1-impl-pf.json", j({ total_cost_usd: 1.3, input_tokens: 5, output_tokens: 9, cache_read_tokens: 400, num_turns: 6, tool_calls: 12, compactions: 0, re_reads: 2 }));
fs.writeFileSync(m + "/result-cost-r1-impl-pf-pf.json", j({ total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, model: "x", source: "cli-invoker-unmetered" }));
const tags = new Map([["r1-impl-pf", { phase: "review_findings", items: 3 }]]);
const ph = ["r1-impl", "r1-implf", "r1-impl-pf", "r1-impl-pf-pf", "r1-impl-pf-fin", "r1-impl-r", "r1-impl-wa", "r1-xr", "r1-impl-zz", "other"].map((id) => im.phaseOfIteration(id, "r1", tags, new Set(["r1-xr"]), new Set())).join(",");
const s = cb.implementCostSplit(T + "/.loki", [{ id: "r1-impl", phase: "first_build" }, { id: "r1-impl-pf", phase: "review_findings", items: 3 }, { id: "r1-impl-pf-pf", phase: "proof_missing" }], [{ phase: "line_check", usd: 0.2 }]);
const rd = (id, path) => ({ type: "assistant", uuid: id, message: { id: "msg-" + id, content: [{ type: "tool_use", id, name: "Read", input: { file_path: path } }] } });
await sp.consumeSdkStream([rd("t1", "/a.ts"), rd("t1", "/a.ts"), rd("t2", "/a.ts"), rd("t3", "/b.ts"), rd("t4", "/a.ts"), { type: "result", subtype: "success", total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 3 }], { cwd: T, iteration: "r1-rr", write: () => {} });
const rr = JSON.parse(fs.readFileSync(m + "/result-cost-r1-rr.json", "utf8"));
console.log([ph, s.phases.map((r) => r.phase + ":" + r.usd + ":" + r.turns).join(","), String(s.total_usd), s.measured_usd, rr.re_reads + "/" + rr.repeated_read_paths].join("|"));' 2>&1)"
[ "$ICS" = "first_build,retry,review_findings,proof_missing,finish,conflict,wall_referee,reviewer,other_resume,unattributed|first_build:3.9:41,review_findings:1.3:6,proof_missing:null:null,line_check:0.2:null|null|5.4|2/1" ] \
    && ok "implement cost split: sessions named by why they ran, unmeasured fields null (never 0), measured_usd sums only what was measured, re-reads counted once per call" || bad "implement cost split gave: $ICS"

# EVERY RUN (#980, #229): a run works in a worktree of its own by default, so a count that reads only the checkout misses it. One repository with a run in the
# checkout (A), one in a worktree that stands (B) and one whose worktree is gone and whose copy is in the machine's record (C); the record also holds a copy of
# B, and a second clone shares B and C. stats, cost, runs, loki_state_get, the Hub's cost page and the backfill each count A, B and C once.
# Planted defects, not yet planted (the suites are run after the release): ER1 stats.ts localRuns over .loki/runs only -> ER1; ER2 autonomy/loki cmd_cost without
#   run-dirs -> ER2; ER3 repo_record.ts runsOfFolders without `taken` -> ER3; ER4 tools_project.ts stateGet over .loki/runs -> ER4; ER5 cost_ledger.ts
#   sessionsElsewhere returns [] -> ER5; ER6 backfill.ts without worktreeRuns, or with the checkout's source for them -> ER6; ER7 repoRuns ignores LOKI_DIR -> ER7;
#   ER8 runsOfFolders takes empty folders too -> ER8; ER9 cost_ledger.ts readRun without goesOn -> ER9.
ER="$T/every-run"; ER_REC="$HOME/.loki/repos/example.invalid/acme/api"
A=e10-20261201T000000Z-aaaa; B=e10-20261202T000000Z-bbbb; C=e10-20261203T000000Z-cccc
mkdir -p "$ER/one" "$ER_REC"
git -C "$ER/one" init -q; git -C "$ER/one" remote add origin https://example.invalid/acme/api.git
git -C "$ER/one" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m a; git clone -q "$ER/one" "$ER/two" 2>/dev/null; git -C "$ER/two" remote set-url origin https://example.invalid/acme/api.git
er_run() { # folder id usd
    mkdir -p "$1/$2"
    printf '{"v":1,"seq":0,"ts":"2026-12-01T00:00:00.000Z","run":"%s","type":"run.started","stage":null,"data":{"origin_repo":"acme/api","provider":"claude","model":"sonnet"}}\n{"v":1,"seq":1,"ts":"2026-12-01T00:00:01.000Z","run":"%s","type":"cost","stage":"implement","data":{"session_id":"s","model":"sonnet","usd":%s,"input_tokens":10,"output_tokens":1,"cache_read_tokens":0,"cache_creation_tokens":0}}\n{"v":1,"seq":2,"ts":"2026-12-01T00:01:00.000Z","run":"%s","type":"run.completed","stage":null,"data":{"verdict":"NOT_PROVEN","not_proven":[],"cost_usd":%s}}\n' "$2" "$2" "$3" "$2" "$3" > "$1/$2/events.jsonl"
    printf '{"run_id":"%s","verdict":"NOT_PROVEN","model":"sonnet","cost":{"usd":%s}}\n' "$2" "$3" > "$1/$2/receipt.json"
}
er_run "$ER/one/.loki/runs" "$A" 1; er_run "$ER_REC/worktrees/$B/.loki/runs" "$B" 2; er_run "$ER_REC/runs" "$B" 2; er_run "$ER_REC/runs" "$C" 4
for id in "$B" "$C"; do
    printf '{"ev":"start","run_id":"%s","host_id":"h","source_id":"%s","path":"%s","kind":"managed","issue":null,"branch":"loki/%s","started_at":"2026-12-01T00:00:00.000Z"}\n' "$id" "$(printf '%s' "$id" | shasum -a 256 | cut -c1-16)" "$ER_REC/worktrees/$id" "$id" >> "$ER_REC/runs.jsonl"
done
er_cli() { (cd "$ER/one" && env -u LOKI_DIR LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" bash "$ROOT/bin/loki" "$@" 2>"$T/er.err"); }
er1="$(er_cli stats --outcomes --json | jq -c '[.runs_total, .runs_finished, ([.runs[].cost_usd] | add)]' 2>/dev/null)"
[ "$er1" = "[3,3,7]" ] && ok "ER1 loki stats counts every run of the repository once, wherever it worked" || bad "ER1 stats: $er1 $(head -c 300 "$T/er.err")"
er2="$(er_cli cost --json | jq -c --arg c "$C" '[.runs_count == 3, .project_total_usd == 7, .current_run.run_id == $c, .current_run.cost_usd == 4]' 2>/dev/null)"
[ "$er2" = "[true,true,true,true]" ] && ok "ER2 loki cost adds up the same runs, and its newest run is the newest of them all" || bad "ER2 cost: $er2 $(head -c 300 "$T/er.err")"
cat > "$T/every-run.ts" <<'TS'
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, dir, A, B, C, elsewhere] = process.argv.slice(2) as [string, string, string, string, string, string];
const one = join(dir, "one"), two = join(dir, "two"), cp = join(root, "packages/control-plane/src");
const leg = (n: string, c: boolean, d: unknown): void => console.log(`${c ? "PASS" : "FAIL"} ${n}${c ? "" : `: ${JSON.stringify(d).slice(0, 500)}`}`);
const rr = await import(`${root}/loki-ts/src/util/repo_record.ts`);
const st = await import(`${root}/loki-ts/src/commands/run_status.ts`);
mkdirSync(join(process.env.HOME!, ".loki", "dashboard"), { recursive: true });
writeFileSync(join(process.env.HOME!, ".loki", "dashboard", "projects.json"), JSON.stringify({ projects: { a: { path: one, name: "one" }, b: { path: two, name: "two" } } }));
const split = rr.runsOfFolders([one, two]), rows = st.collectRuns(process.env, Date.now());
leg("ER3 two clones of one repository share its runs, and none is counted twice", split.get(one).length === 3 && split.get(two).length === 0 && rows.length === 3, [[...split], rows]);
process.chdir(one);
const { PROJECT_TOOLS } = await import(`${root}/loki-ts/src/mcp/tools_project.ts`);
const state = await PROJECT_TOOLS.find((t: { name: string }) => t.name === "loki_state_get").run({});
leg("ER4 loki_state_get tells the number of runs and the newest one, though it worked elsewhere", state.runs === 3 && state.latest_run.run_id === C && state.latest_run.verdict === "NOT_PROVEN", state);
const cl = await import(`${cp}/server/routes/cost_ledger.ts`);
const page = cl.costSnapshot(join(one, ".loki"), cl.sessionsElsewhere(one));
leg("ER5 the Hub's cost page adds the sessions of runs that worked elsewhere, by model and stage", page.estimated_cost_usd === 6 && page.by_phase.implement.cost_usd === 6 && page.total_input_tokens === 20, page);
const { backfill } = await import(`${cp}/shipper/backfill.ts`), { sourceId } = await import(`${cp}/shipper/ship.ts`);
const sent = new Map<string, string>();
const fetchImpl = (async (_u: string, i: RequestInit) => { const b = JSON.parse(String(i.body)); sent.set(b.run_id, b.source); return Response.json({ ok: true, last_seq: b.events.at(-1).seq }); }) as unknown as typeof fetch;
const done = await backfill({ repoDir: one, env: { ...process.env, LOKI_CONTROL: "1", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: "x" }, attempts: 1, fetchImpl });
const wt = rr.worktreeRuns(one).find((r: { dir: string }) => r.dir.endsWith(B))!;
leg("ER6 the backfill sends each run once, under the source it sent its own events with", done.runs === 3 && sent.get(A) === sourceId(one) && sent.get(B) === wt.source && wt.source !== sourceId(one) && sent.get(C) === rr.worktreeRuns(one).find((r: { dir: string }) => r.dir.endsWith(C)).source, [done, [...sent]]);
leg("ER7 a .loki folder the person named is read alone", rr.repoRuns(one, elsewhere).length === 0, rr.repoRuns(one, elsewhere));
mkdirSync(join(two, ".loki", "runs", B), { recursive: true });
const again = rr.runsOfFolders([one, two]);
leg("ER8 an empty folder with a run's name in one clone does not take the run from the count", [one, two].flatMap((f) => again.get(f).filter((r: { id: string; dir: string }) => r.id === B && r.dir.includes("worktrees"))).length === 1, [...again]);
const log = join(one, ".loki", "runs", A, "events.jsonl"), before = readFileSync(log, "utf8");
const was = cl.readRun(join(one, ".loki", "runs", A)).ended_at;
writeFileSync(log, `${before}${JSON.stringify({ v: 1, seq: 3, ts: "2026-12-01T00:02:00.000Z", run: A, type: "run.resumed", stage: null, data: {} })}\n`);
leg("ER9 a run that ended and was continued is not over in the fleet", was !== null && cl.readRun(join(one, ".loki", "runs", A)).ended_at === null, was);
const { writeRunPid } = await import(`${root}/loki-ts/src/util/run_pid.ts`), { readRunControl } = await import(`${root}/loki-ts/src/util/run_control.ts`);
const { readEvents } = await import(`${root}/loki-ts/src/engine10/events.ts`);
for (const phase of ["stage", "publish"]) { // the run's owner is this process, so it is alive
  const repo = join(dir, `resumed-${phase}`), runs = join(repo, ".loki", "runs"), run = join(runs, A), path = join(run, "events.jsonl");
  mkdirSync(run, { recursive: true });
  writeFileSync(path, `${before}${JSON.stringify({ v: 1, seq: 3, ts: "2026-12-01T00:02:00.000Z", run: A, type: "run.resumed", stage: null, data: { phase } })}\n`);
  writeFileSync(join(run, "receipt.json"), "{}\n");
  writeRunPid(run, A);
  const s = st.summarize(A, readEvents(path), runs, Date.parse("2026-12-01T00:02:01.000Z"));
  const ac = new AbortController(), followed = st.followRun(path, true, ac.signal, () => {}, 20);
  const early = await Promise.race([followed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 500))]);
  ac.abort(); await followed;
  const rc = st.runControlVerb("cancel", {}, repo), asked = readRunControl(run, {});
  if (phase === "stage") {
    leg("RS1 a resumed run does not show the earlier end's verdict or receipt", s.outcome !== "NOT_PROVEN" && s.receipt_path === null, s);
    leg("RS2 status --follow keeps following a resumed run past the earlier end", !early, early);
    leg("RS3 a resumed run with a live owner can be cancelled", rc === 0 && asked === "cancel", [rc, asked]);
  } else leg("RS4 a publish resume leaves the run finished: verdict, receipt, follow ends, nothing to cancel", s.outcome === "NOT_PROVEN" && s.receipt_path !== null && early && rc === 1 && asked === null, [s, early, rc, asked]);
}
TS
mkdir -p "$ER/named/runs"
res="$(env -u LOKI_DIR bun "$T/every-run.ts" "$ROOT" "$ER" "$A" "$B" "$C" "$ER/named" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 11 ] || bad "every run: expected 11 legs: $(tail -5 <<< "$res")"

# A run nobody priced (only the CLI invoker's placeholder zero) reads "cost not recorded" wherever the command line prints it, and a total holds what is
# known. Plants: events.ts runCostUsd without onlyUnmetered (CNR1); autonomy/loki cmd_cost without _receipt_usd (CNR2); proof.ts without receiptUsd (CNR3).
CNR="$T/cnr"; CNR_A=e10-20261201T000000Z-aaaa; CNR_B=e10-20261202T000000Z-bbbb
mkdir -p "$CNR/repo/.loki/runs" "$CNR/home"; git -C "$CNR/repo" init -q
cnr_run() { # id usd source
    mkdir -p "$CNR/repo/.loki/runs/$1"
    printf '{"v":1,"seq":0,"ts":"2026-12-01T00:00:00.000Z","run":"%s","type":"run.started","stage":null,"data":{}}\n{"v":1,"seq":1,"ts":"2026-12-01T00:00:01.000Z","run":"%s","type":"session.started","stage":"implement","data":{}}\n{"v":1,"seq":2,"ts":"2026-12-01T00:00:02.000Z","run":"%s","type":"cost","stage":"implement","data":{"session_id":"s","usd":%s,"source":"%s"}}\n{"v":1,"seq":3,"ts":"2026-12-01T00:01:00.000Z","run":"%s","type":"run.completed","stage":null,"data":{"verdict":"FAILED","not_proven":[],"cost_usd":%s}}\n' "$1" "$1" "$1" "$2" "$3" "$1" "$2" > "$CNR/repo/.loki/runs/$1/events.jsonl"
    printf '{"schema":"loki.v10.receipt/1","run_id":"%s","verdict":"FAILED","cost":{"usd":%s,"source":"%s"},"time":{"stages":{}},"events_sha256":"%s"}\n' "$1" "$2" "$3" "$(shasum -a 256 "$CNR/repo/.loki/runs/$1/events.jsonl" | cut -c1-64)" > "$CNR/repo/.loki/runs/$1/receipt.json"
}
cnr_cli() { (cd "$CNR/repo" && env -u LOKI_DIR HOME="$CNR/home" LOKI_CONTROL=0 bash "$ROOT/bin/loki" "$@" 2>/dev/null); }
cnr_run "$CNR_A" 0 cli-invoker-unmetered
cnr1="$(cnr_cli status)"
[[ "$cnr1" == *"cost not recorded"* && "$cnr1" != *'$0.00'* ]] && ok "CNR1 loki status says the cost was not recorded, never \$0.00" || bad "CNR1: $(tail -4 <<< "$cnr1")"
cnr2="$(cnr_cli cost)"
[ "$(grep -c 'Total spend: .*cost not recorded' <<< "$cnr2")" = 1 ] && [[ "$cnr2" != *'$0.00'* ]] && ok "CNR2 loki cost gives no total when no run has a recorded cost" || bad "CNR2: $(head -c 400 <<< "$cnr2")"
# receipt md prints only a receipt whose own hash matches: take the hash it computes and record it.
cnr_rc="$CNR/repo/.loki/runs/$CNR_A/receipt.json"; cnr_sha="$(cnr_cli receipt md "$CNR_A" | sed -n 's/.*computed \([0-9a-f]*\).*/\1/p')"
jq -c --arg h "$cnr_sha" '. + {receipt_sha256: $h}' "$cnr_rc" > "$cnr_rc.new" && mv "$cnr_rc.new" "$cnr_rc"
cnr3="$(cnr_cli receipt list; cnr_cli receipt md "$CNR_A")"
[[ "$cnr3" == *"cost not recorded"* && "$cnr3" == *"- Cost: not recorded"* ]] && ok "CNR3 receipt list and receipt md say the cost was not recorded" || bad "CNR3: $cnr3"
cnr_run "$CNR_B" 2 estimated
cnr4="$(cnr_cli cost --json | jq -c '[.project_total_usd == 2, .runs_without_cost == 1]' 2>/dev/null)"
[ "$cnr4" = "[true,true]" ] && [[ "$(cnr_cli cost)" == *'$2.00 (cost not recorded for 1 of 2 runs)'* ]] && ok "CNR4 the total is what is known, and says how many runs have no figure" || bad "CNR4: $cnr4"

mkdir -p "$CNR/repo/.loki/runs/e10-20261203T000000Z-cccc" "$CNR/repo/.loki/runs/e10-20261204T000000Z-dddd"
printf '{"verd' > "$CNR/repo/.loki/runs/e10-20261203T000000Z-cccc/receipt.json"; printf '[]\n' > "$CNR/repo/.loki/runs/e10-20261204T000000Z-dddd/receipt.json"
cnr5="$(cnr_cli cost --json | jq -c '[.runs_count, .runs_without_cost, ([.runs[] | select(.final_verdict == "cannot be read")] | length), .project_total_usd]' 2>/dev/null)"
[ "$cnr5" = "[4,3,2,2.0]" ] || [ "$cnr5" = "[4,3,2,2]" ] && [[ "$(cnr_cli cost)" == *'$2.00 (cost not recorded for 3 of 4 runs)'* ]] && ok "CNR5 a receipt that cannot be read is counted as a run with no cost" || bad "CNR5: $cnr5"
mkdir -p "$CNR/repo/.loki/metrics"; printf '{"limit": 5, "budg' > "$CNR/repo/.loki/metrics/budget.json"
cnr7="$(cnr_cli cost)"
[[ "$cnr7" == *"Cannot be read: "*"budget.json is damaged"* && "$cnr7" != *"No cap set"* ]] && ok "CNR7 a cut budget.json is said, never \"No cap set\"" || bad "CNR7: $cnr7"
cnr8="$( (cd "$CNR/repo" && env -u LOKI_DIR HOME="$CNR/home" LOKI_CONTROL=0 bash "$ROOT/bin/loki" export json 2>&1) )"
[[ "$cnr8" == *'"exported_at"'* && "$cnr8" != *DeprecationWarning* ]] && ok "CNR8 loki export json prints no Python warning" || bad "CNR8: $(head -c 300 <<< "$cnr8")"
rm -f -- "$CNR/repo/.loki/metrics/budget.json"
cnr6="$(cd "$ROOT/loki-ts" && bun --no-env-file -e 'const { partialCost } = await import("./src/engine10/events.ts"); const e = (usd, source) => ({ v: 1, seq: 0, ts: "", run: "r", type: "cost", stage: "implement", data: { session_id: String(usd) + source, ...(usd === null ? {} : { usd }), source } }); console.log([partialCost([e(0, "cli-invoker-unmetered"), e(null, "x")]).measured, partialCost([e(2, "estimated"), e(null, "x")]).measured].join(" "));' 2>&1)"
[ "$cnr6" = "0 1" ] && ok "CNR6 the CLI invoker's placeholder zero is not a measured session: no \"partial: \$0.00\"" || bad "CNR6: $cnr6"

# The same mixed bill must remain partial in the event log, on disk and in the receipt.
mixed="$(cd "$ROOT/loki-ts" && BILL="$T/mixed" bun --no-env-file -e '
const { writeFileSync, mkdirSync } = require("node:fs");
const { sumRunCosts, UNMETERED } = await import("./src/engine10/cost.ts");
const { costUsdOf, runCost, sealedRunCost } = await import("./src/util/child_ledger.ts");
const { summaryCost } = await import("./src/engine10/events.ts");
const root = process.env.BILL;
mkdirSync(root + "/metrics", { recursive: true });
const e = (usd, source = "provider") => ({ type: "cost", data: { usd, source } });
const events = [e(0, UNMETERED), e(0.008), e(0)];
events.forEach(({data:d},i) => writeFileSync(root+"/metrics/result-cost-m"+i+".json",JSON.stringify({ source:d.source, total_cost_usd:d.usd, input_tokens:i, output_tokens:i })));
const read = sumRunCosts(root, ["m0", "m1", "m2"]);
const ok = (r) => r.usd === null && r.measuredCount === 2 && r.totalCount === 3 && r.partialUsd === 0.008;
const sum = summaryCost(events, false);
console.log(ok(read), ok(runCost(events)), ok(sealedRunCost(read, events, root)), costUsdOf(events) === null && sum.usd === null && sum.pc.measured === 2, [NaN, Infinity, -1].every(n=>runCost([e(n)]).measuredCount===0), runCost([e(0)]).usd===0);
' 2>&1)"
[ "$mixed" = "true true true true true true" ] && ok "CNR9 missing prices stay partial, real zero is measured, and invalid prices never count" || bad "CNR9: $mixed"

# Montrics measures (loki-ts/src/measures): the auditors' hand case (19 pieces, 25 tries, 3 unpriced, one issue tried three times, two spellings of one
# repository) read through the one definition table; docs/montrics.md must equal what MEASURES prints. Pure: no Hub, a throwaway HOME.
MH="$(mktemp -d "${TMPDIR:-/tmp}/loki-run.XXXXXXXX")"
mres="$(HOME="$MH" TMPDIR="$MH" bun --no-env-file "$ROOT/tests/min/fixtures/measures.ts" "$ROOT" 2>&1)" || bad "measures: fixture failed with exit $?"
rm -rf "$MH"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$mres"
# Check the expected cases, not just a total. A duplicate cannot make up for a skipped case.
measures_plan="M43 M1 M2 M3 M4 M5 M6 M6b M7 M8b M8 M8c M9 M9b M10 M11 M11a M12 M13 M14 M15 M16 M17 M17b M18 M19 M20 M20a-all M20a-repo M20a-model M20a-person M20b M21 M22 M23 M23b M24 M25 M25b M28 M29 M29b M31 M32 M30 M26 K1 K2 K3 K10 K11 K12 K13 K14 K4 K5 K6 K9 K7 M41 M42a M42 M27 M44 M45 M46 M47 M48 M49 M50 M51 M52 M53"
measures_ids="$(awk '/^PASS / { print $2 }' <<< "$mres" | sort)"
[ "$measures_ids" = "$(tr ' ' '\n' <<< "$measures_plan" | sort)" ] || bad "measures: unexpected coverage. Expected $measures_plan, saw $(tr '\n' ' ' <<< "$measures_ids")"

# The price first (fixtures/price-first.ts): a quote only when the last ones held, a first run from other projects or no number, and what a run costs while it goes and at the end.
mkdir -p "$T/price-first/home"
res="$(HOME="$T/price-first/home" LOKI_CONTROL=0 bun "$ROOT/tests/min/fixtures/price-first.ts" "$ROOT" "$T/price-first" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "price first: ${l#PASS }" ;; FAIL\ *) bad "price first: ${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 19 ] || bad "price first: expected 19 legs: $(tail -5 <<< "$res")"

# ---- odd input count: marked, kept out of estimates, changes nothing else ----
# A tool-less call whose reported input tokens the characters sent cannot hold (plus the agent frame) is marked on its ledger line. Totals are untouched; the
# estimate and the run summary say it. 709,665 tokens for 4,120 characters is odd, 40,000 for 4,120 is not.
# Plant: in providers/provider_cost.ts make oddInput return false; the odd rows fail. Plant: drop the odd filter in bandOf (cost_preview.ts); the estimate row fails.
OD="$(mktemp -d "${TMPDIR:-/tmp}/loki-run.XXXXXXXX")"
cat > "$OD/leg.ts" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, base] = process.argv.slice(2) as [string, string];
const pc = await import(join(root, "loki-ts/src/providers/provider_cost.ts"));
const cl = await import(join(root, "loki-ts/src/util/child_ledger.ts"));
const cp = await import(join(root, "loki-ts/src/runner/router/cost_preview.ts"));
const rs = await import(join(root, "loki-ts/src/util/run_summary.ts"));
const out: string[] = [];
const leg = (name: string, pass: boolean, why: unknown = ""): void => { out.push(`${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : `: ${JSON.stringify(why)}`}`); };
leg("OD1 709,665 tokens for 4,120 characters is odd", pc.oddInput(709_665, 4_120) === true);
leg("OD2 40,000 tokens for 4,120 characters is not", pc.oddInput(40_000, 4_120) === false);
const line = (odd: boolean): Record<string, unknown> => cl.withCharsSent({ phase: "judge", model: "claude-sonnet-4-5", input_tokens: odd ? 709_665 : 40_000, output_tokens: 10, cache_creation_tokens: 0, cache_read_tokens: 0, usd: 1.5, source: "sdk-toolless" }, 4_120);
const odd = line(true), plain = line(false);
leg("OD3 the ledger line carries chars_sent, and odd_input only when odd", odd.chars_sent === 4_120 && odd.odd_input === true && plain.chars_sent === 4_120 && plain.odd_input === undefined, { odd, plain });
const put = (dir: string, rec: Record<string, unknown>): void => { mkdirSync(join(dir, "metrics"), { recursive: true }); writeFileSync(join(dir, "metrics", "child-sessions.jsonl"), `${JSON.stringify({ run_id: "r1", ...rec })}\n`); };
put(join(base, "a"), { ...odd, odd_input: undefined }); put(join(base, "b"), odd);
const sa = cl.sumChildLedger(join(base, "a"), "r1"), sb = cl.sumChildLedger(join(base, "b"), "r1");
leg("OD4 an odd line leaves the run's dollars and tokens unchanged", sa.usd === sb.usd && sa.inputTokens === sb.inputTokens && sa.outputTokens === sb.outputTokens && sa.total === sb.total && sb.usd === 1.5, { sa, sb });
const so = cl.sumOddInput(join(base, "b"), "r1");
leg("OD5 the run's odd calls are summed with calls, tokens, characters and phases", so?.calls === 1 && so.input_tokens === 709_665 && so.chars_sent === 4_120 && so.phases[0] === "judge" && so.text === "1 call reported 709,665 input tokens for 4,120 characters sent: as reported by the agent program, not explained by what Loki sent", so);
leg("OD6 a run with no odd call has none", cl.sumOddInput(join(base, "a"), "r1") === null);
const run = (usd: number, o = false): Record<string, unknown> => ({ run: `x${usd}`, usd, wallS: 60, ...(o ? { odd: true } : {}) });
const est = cp.estimateFrom([run(1), run(2), run(3), run(4), run(100, true)]);
leg("OD7 the estimate with one odd row among five uses four and says one was left out", est.ok === true && est.est.runs === 4 && est.est.usd[1] === 4 && est.est.odd_left_out === 1 && cp.startText(est).includes("1 left out"), est);
leg("OD8 spendText carries the stored text after the dollars", rs.spendText({ usd: 2, oddInputText: so.text }) === `$2.00 (measured) (${so.text})` && rs.spendText({ usd: 2 }) === "$2.00 (measured)");
console.log(out.join("\n"));
TS
od_res="$(HOME="$OD" TMPDIR="$OD" bun --no-env-file "$OD/leg.ts" "$ROOT" "$OD" 2>&1)"
rm -rf "$OD"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$od_res"
[ "$(grep -c '^PASS ' <<< "$od_res")" = 8 ] || bad "odd input: expected 8 legs: $(tail -6 <<< "$od_res")"
# ---- odd input legs end ----

# ---- model evidence legs: `loki metrics --by model` shows review eval and practice beside the pull request levels ----
ME="$T/model-evidence"; mkdir -p "$ME/home" "$ME/repo" "$ME/empty"
git -C "$ME/repo" init -q && git -C "$ME/repo" remote add origin https://github.com/acme/api.git
git -C "$ME/empty" init -q && git -C "$ME/empty" remote add origin https://github.com/acme/none.git
cat > "$ME/leg.ts" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [, , ROOT, ME] = process.argv;
const { runMetrics } = await import(join(ROOT!, "loki-ts/src/commands/metrics.ts"));
const { evalHome } = await import(join(ROOT!, "loki-ts/src/commands/review_eval.ts"));
const repo = join(ME!, "repo"), env = { HOME: process.env["HOME"], LOKI_CONTROL: "0" };
const put = (f: string, v: unknown): void => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)); };
const leg = (n: string, ok: boolean, why: unknown = ""): void => console.log(ok ? `PASS ${n}` : `FAIL ${n}: ${JSON.stringify(why).slice(0, 1500)}`);
const said = async (dir: string, ...argv: string[]): Promise<{ code: number; text: string }> => {
  let text = ""; const w = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((text += s), true)) as typeof process.stdout.write;
  try { return { code: await runMetrics(["--by", "model", ...argv], env, fetch, dir), text }; } finally { process.stdout.write = w; }
};

const none = await said(join(ME!, "empty"));
leg("ME1 a repository with no record says so, for itself and for each section", none.code === 0 && none.text.startsWith("Nothing is on record about any model for this repository yet.\n") && none.text.includes("No review eval with a model has been run here") && none.text.includes("No practice build is on record here"), none);

// practice: m-ten 10 judged (one of them in an ended job kept aside), 1 not judged, 1 unreviewed; m-nine 9 judged, unpriced; 2 builds with no model; 1 change never built
const at = join(repo, ".loki/practice/acme__api");
const row = (n: number, model: string | undefined, result: string, usd: number | null = 2, seconds = 60) => ({ number: n, title: "t", result, reason: "", usd, seconds, tests_added: 1, failed_on_base: 1, passed_on_change: 1, ...(model ? { model } : {}) });
const rows = [...Array.from({ length: 9 }, (_, i) => row(i + 1, "m-ten", i < 6 ? "built" : "not_built", i === 0 ? null : 2)), row(10, "m-ten", "blocked"), row(11, "m-ten", "built"),
  ...Array.from({ length: 9 }, (_, i) => row(20 + i, "m-nine", "built", 0)), row(30, undefined, "built"), row(31, undefined, "not_built"), row(32, undefined, "no_judge", 0, 0)];
for (const r of rows) put(join(at, `${r.number}.json`), r);
put(join(at, "job.json"), { schema: "loki.practice/1", unreviewed: [11] });
put(join(at, "past/old/12.json"), row(12, "m-ten", "built"));
put(join(repo, ".loki/practice/other__repo/1.json"), row(1, "m-other", "built"));

// review eval: m-ten 10 reviews, m-nine 9, 2 with no model, and one reading of people's comments, which is no model's
const sha = (c: string): string => c.repeat(40);
const cases = [{ format: "loki-review-eval-case/1", id: "c1", repository: "acme/api", base: sha("a"), head: sha("b"), kind: "bug", bug: "x", fix: { commit: sha("c"), files: [{ path: "a.ts", lines: [[3, 3]] }] }, source: "s", held_back: false, date: "2026-01-01", confirmed: false, method: "git-blame", permission: "granted" }];
const rec = (model: string | null, run: number, arm = "A") => ({ case: "c1", kind: "bug", arm, run, ok: true, findings: [{ text: "f", severity: "important", files: ["a.ts"], lines: [3] }], usd: model === "m-nine" ? null : 0.5, seconds: 1, model });
const recs = [...Array.from({ length: 10 }, (_, i) => rec("m-ten", i + 1)), ...Array.from({ length: 9 }, (_, i) => rec("m-nine", i + 1)), rec(null, 1), rec(null, 2), rec(null, 1, "H")];
const res = join(evalHome(repo), "results/20260101T000000Z-armA");
put(join(res, "cases.json"), cases);
put(join(res, "reviews.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");

const j = await said(repo, "--json"), a = JSON.parse(j.text);
const pr = (m: string) => a.practice.rows.find((r: any) => r.model === m), rv = (m: string) => a.review_eval.rows.find((r: any) => r.model === m);
leg("ME2 practice gives a result from 10 judged runs, and counts the unjudged, unreviewed and unpriced ones", pr("m-ten")?.runs === 12 && pr("m-ten").judged === 10 && pr("m-ten").built === 7 && pr("m-ten").unjudged === 1 && pr("m-ten").unreviewed_runs === 1 && pr("m-ten").priced === 11 && pr("m-ten").usd_per_run === 2, a.practice);
leg("ME3 nine judged runs are not enough: no result and no price", pr("m-nine")?.judged === 9 && pr("m-nine").enough === false && pr("m-nine").built === null && pr("m-nine").usd_per_run === null && rv("m-nine")?.runs === 9 && rv("m-nine").enough === false && rv("m-nine").caught === null, [a.practice, a.review_eval]);
leg("ME4 runs with no model are counted apart and given to none", a.practice.model_not_recorded === 2 && a.practice.nothing_built === 1 && a.practice.other_repositories === 1 && a.practice.rows.map((r: any) => r.model).join() === "m-nine,m-ten" && a.review_eval.model_not_recorded === 2 && a.review_eval.rows.map((r: any) => r.model).join() === "m-nine,m-ten", [a.practice, a.review_eval]);
leg("ME5 review eval gives its counts, and says how many cases nobody confirmed", rv("m-ten")?.runs === 10 && rv("m-ten").caught === 1 && rv("m-ten").bug_cases === 1 && rv("m-ten").priced === 10 && rv("m-ten").usd_per_review === 0.5 && a.review_eval.unconfirmed_cases === 1 && a.review_eval.cases === 1, a.review_eval);
const t = (await said(repo)).text;
leg("ME6 the text carries the same counts, and an unmeasured cost says so, never $0.00", ["m-ten: 12 runs; built 7 of 10 judged; $2.00 per run (11 of 12 priced); 1 not judged; 1 on unreviewed changes, not in the result", "m-nine: 9 runs; not enough yet (9 of 10); cost not measured", "model not recorded: 2 runs", "m-ten, Loki's reviewer prompt: 10 reviews ran; caught 1 of 1 bug case; $0.50 per review (10 of 10 priced)", "m-nine, Loki's reviewer prompt: 9 reviews ran; not enough yet (9 of 10); cost not measured", "model not recorded: 2 reviews"].every((l) => t.split("\n").includes(l)) && !t.includes("$0.00"), t);
const elsewhere = await said(repo, "--repo", "other/repo", "--json"), e = JSON.parse(elsewhere.text);
leg("ME7 --repo narrows practice to that repository and says review eval is this folder's only", e.practice.rows.map((r: any) => r.model).join() === "m-other" && e.review_eval.rows.length === 0 && e.review_eval.say.includes("this folder only"), e);

// a pull request whose outcome nothing read: that section says so, the others are still shown
put(join(repo, ".loki/runs/r1/events.jsonl"), [{ type: "run.started", stage: null, data: {} }, { type: "run.completed", stage: null, data: { pr_url: "https://github.com/acme/api/pull/1", verdict: "VERIFIED" } }].map((x, i) => JSON.stringify({ v: 1, seq: i, run: "r1", ts: new Date().toISOString(), ...x })).join("\n") + "\n");
const u = await said(repo), uj = JSON.parse((await said(repo, "--json")).text);
leg("ME8 with no pull request outcome read, that section says so and the other two are shown", u.code === 0 && u.text.includes("The outcome of no pull request was read here, so these levels need the Hub.") && u.text.includes("built 7 of 10 judged") && uj.needs_hub === true && uj.practice.rows.length === 2, u);
TS
me_res="$(HOME="$ME/home" TMPDIR="$ME" bun --no-env-file "$ME/leg.ts" "$ROOT" "$ME" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$me_res"
[ "$(grep -c '^PASS ' <<< "$me_res")" = 8 ] || bad "model evidence: expected 8 legs: $(tail -6 <<< "$me_res")"
# ---- model evidence legs end ----

# ---- weekly report legs (fixtures/metrics-week.ts): Asked, its stands and Came back in the text of `loki metrics` ----
MW="$T/metrics-week"; mkdir -p "$MW/home"
mw_res="$(HOME="$MW/home" TMPDIR="$MW" bun --no-env-file "$ROOT/tests/min/fixtures/metrics-week.ts" "$ROOT" "$MW" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$mw_res"
[ "$(grep -c '^PASS ' <<< "$mw_res")" = 7 ] || bad "weekly report: expected 7 legs: $(tail -6 <<< "$mw_res")"
# ---- weekly report legs end ----

# THE EARNED MERGE IS GONE (13.22.0). R-T1: `loki trust` says so and exits 2. R-T2 (13.23.0): the delivery gate of `loki merge pr` (a stub loki beside a copy
# of the script) asks `loki merge policy check` only where delivery is on, and refuses on its exit 1 with the first reason. Planted: the gate passes on any exit.
rt_out="$("$ROOT/bin/loki" trust 2>"$T/rt1.err")"; rt_rc=$?
[ "$rt_rc" = 2 ] && [ -z "$rt_out" ] && [ "$(cat "$T/rt1.err")" = "loki: 'loki trust' was removed. Use: loki merge policy, which shows the record of each kind of change." ] && ok "R-T1 loki trust exits 2 with its line" || bad "R-T1 loki trust: rc $rt_rc '$rt_out' $(head -3 "$T/rt1.err")"
mkdir -p "$T/rt2/autonomy" "$T/rt2/bin"
cat > "$T/rt2/bin/loki" <<'SH'
#!/bin/sh
if [ "$1" = deliver ]; then
    printf '{"ok":true,"state":{"on":%s}}\n' "${RT_ON:-true}"
    exit "${RT_STATUS:-0}"
fi
echo "$*" >> "$(dirname "$0")/../calls"
if [ "$*" = "merge policy check --pr 5 --json" ]; then
    printf '{"head":"%s","may":%s,"reasons":[]}\n' "${RT_HEAD:-}" "${RT_MAY:-true}"
else
    printf 'Needs a reviewer:\n  - docs changes need a reviewer\n  - second reason\n'
fi
exit "${RT_RC:-1}"
SH
chmod +x "$T/rt2/bin/loki"
sed -n '/^_pr_delivery_gate()/,/^}/p' "$ROOT/autonomy/loki" > "$T/rt2/gate.sh"
rt_gate() { _LOKI_SCRIPT_DIR="$T/rt2/autonomy" bash -c '_pr_record_merge() { :; }; . "$1"; _pr_delivery_gate 5 "${RT_PIN:-}"' _ "$T/rt2/gate.sh" 2>&1; }
rt_why="$(rt_gate)"; rt_rc=$?
RT_RC=0 rt_gate >/dev/null; rt_yes=$?
RT_ON=false rt_gate >/dev/null; rt_off=$?
[ "$rt_rc" = 1 ] && [ "$rt_yes" = 0 ] && [ "$rt_off" = 0 ] && [ "$rt_why" = "5: not merged, gate: delivery (docs changes need a reviewer); PR left open" ] && [ "$(grep -c . "$T/rt2/calls")" = 2 ] && [ "$(head -1 "$T/rt2/calls")" = "merge policy check --pr 5" ] && grep -q '_pr_delivery_gate "$pr" || return 1' "$ROOT/autonomy/loki" \
    && ok "R-T2 where delivery is on, the merge gate asks loki merge policy check and refuses on exit 1" || bad "R-T2: rc $rt_rc yes $rt_yes off $rt_off why '$rt_why' calls '$(cat "$T/rt2/calls" 2>/dev/null)'"

# Receipt-required merges check that delivery is positively off or permits this exact PR head.
rt_pin=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
RT_PIN="$rt_pin" RT_ON=false rt_gate >/dev/null; rt_off=$?
RT_PIN="$rt_pin" RT_ON=null rt_gate >/dev/null; rt_null=$?
RT_PIN="$rt_pin" RT_STATUS=1 RT_ON=false rt_gate >/dev/null; rt_bad=$?
RT_PIN="$rt_pin" RT_RC=0 RT_HEAD="$rt_pin" rt_gate >/dev/null; rt_yes=$?
RT_PIN="$rt_pin" RT_RC=0 RT_HEAD=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb rt_gate >/dev/null; rt_other=$?
RT_PIN="$rt_pin" RT_RC=0 RT_HEAD="$rt_pin" RT_MAY=false rt_gate >/dev/null; rt_no=$?
[ "$rt_off $rt_null $rt_bad $rt_yes $rt_other $rt_no" = "0 1 1 0 1 1" ] && grep -Fq '_pr_delivery_gate "$pr" "$head" "$pol_top" || return 1' "$ROOT/autonomy/loki" \
    && ok "R-T3 the verified merge gate confirms delivery state and matches the policy's head" || bad "R-T3 off $rt_off malformed $rt_null error $rt_bad yes $rt_yes wrong $rt_other no $rt_no"

# DELIVERED CHANGES (13.23.0). DV1: acts by a person per delivered change equals the acts of its rows over its rows. DV2: a taken-back change is not
# counted as live. Planted: divide by all delivered facts; count taken-back changes.
dv="$(cd "$ROOT" && HOME="$T/home-dv" bun --no-env-file -e '
import { figure, rowsOf } from "./loki-ts/src/measures/compute.ts";
const d = (id, acts, live, back) => ({ id, piece_id: null, org: null, repo: "o/r", change: id, title: id, run_id: null, opened_at: "2026-01-01T00:00:00Z", live_at: live, acts, taken_back: back });
const f = { now: "2026-01-10T00:00:00Z", pieces: [], deploys: [], read_at: { runs: "", prs: null }, late: [], removed_runs: 0, delivered: [d("a", 1, "2026-01-02T00:00:00Z", false), d("b", 2, "2026-01-03T00:00:00Z", false), d("c", 9, "2026-01-04T00:00:00Z", true), d("e", 0, null, false)] };
const p = { from: "2026-01-01T00:00:00Z", to: "2026-01-10T00:00:00Z" };
const rows = rowsOf("person_acts", f, {}, p), a = figure("person_acts", f, {}, p, () => ""), none = figure("person_acts", { ...f, delivered: [] }, {}, p, () => "");
console.log(a.value === rows.reduce((t, r) => t + r.n, 0) / rows.length && a.value === 1.5 && none.value === null && none.text === "not measured" ? "sum-ok" : "sum-bad");
console.log(rows.map((r) => r.id).sort().join() === "a,b" && figure("opened_to_live", f, {}, p, () => "").n === 2 ? "back-ok" : "back-bad");
' 2>&1)"
grep -qx "sum-ok" <<<"$dv" && ok "DV1 acts per delivered change is the acts of its rows over its rows" || bad "DV1: $dv"
grep -qx "back-ok" <<<"$dv" && ok "DV2 a taken-back change is not counted as live" || bad "DV2: $dv"

# LEARNING (13.22.0): one fixture per lane.
for k in follow earn; do # learning-hub runs in control-ui.sh
    f="$ROOT/tests/min/fixtures/learning-$k.ts"
    [ -f "$f" ] || { echo "skipped: learning-$k (no fixture)"; continue; }
    mkdir -p "$T/learning-$k/home" # the drivers refuse a HOME outside their own folder
    if HOME="$T/learning-$k/home" LOKI_CONTROL=0 bun --no-env-file "$f" "$ROOT" "$T/learning-$k" >"$T/out-learning-$k.txt" 2>&1; then ok "learning-$k"; else sed 's/^/    /' "$T/out-learning-$k.txt" | tail -20; bad "learning-$k"; fi
done

# A new incident is told on the chosen channels, and a repair is asked for a test first.
mkdir -p "$T/incident-notice/home"
if HOME="$T/incident-notice/home" LOKI_CONTROL=0 bun --no-env-file "$ROOT/tests/min/fixtures/incident-notice.ts" "$ROOT" "$T/incident-notice" >"$T/out-incident-notice.txt" 2>&1; then ok "incident-notice"; else sed 's/^/    /' "$T/out-incident-notice.txt" | tail -20; bad "incident-notice"; fi

finish
