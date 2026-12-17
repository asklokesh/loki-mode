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
#   r05 api   PARTIAL            3     0.10  1    0    small   90    100/300/100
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
#   r16 web   PARTIAL            2     none  1    0    small   70    50/150/50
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
  ["r05", A, "PARTIAL", 3, 0.10, 1, 0, 0, "small", 90, TA],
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
  ["r16", B, "PARTIAL", 2, null, 1, 0, 0, "small", 70, TB],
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
has "text output names the cost per VERIFIED run" "$(cat "$T/cli.txt")" 'Cost per VERIFIED run   $0.81875 '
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

# FR09 start-line quote. (a) The first-run prior table equals a recomputation from exactly the committed citable
# benchmark files it names (nearest rank p10/p50/p90, every outcome counted, cost_usd and seconds > 0). (b) The default
# path (the provider-default model sentinel) gets a quote with a time band, never NOT AVAILABLE. (c) The router preset,
# LOKI_COST_PRIOR=0 and LOKI_COST_PREVIEW=0 behave as documented. (d) quoteAccuracy over fixture receipts.
# Planted defects: (a) PRIOR["loki-haiku"].usd_mid 0.007 -> 0.07; (b) quoteConfig returns null for the sentinel, and
# separately startBase drops the time clause; (c) quoteConfig ignores routerPreset; (d) usd_high compared with < instead
# of <=, and separately a NOT RECORDED actual counted as 0.
(cd "$ROOT/loki-ts" && bun -e '
const m = await import("./src/runner/router/cost_preview.ts");
console.log(JSON.stringify({ sources: m.PRIOR_SOURCES, prior: m.PRIOR }));' > "$T/prior.json" 2>"$T/prior.err") || bad "could not load PRIOR from cost_preview.ts: $(tail -3 "$T/prior.err")"
python3 -I - "$T/prior.json" "$ROOT/benchmarks/h2h/results" > "$T/prior.out" 2>&1 <<'PY'
import json, os, sys
d = json.load(open(sys.argv[1])); root = sys.argv[2]; bad = []
rk = lambda a, p: a[round(p * (len(a) - 1))]
for cfg, files in d["sources"].items():
    c, s = [], []
    for f in files:
        j = json.load(open(os.path.join(root, f)))
        if j.get("citable") is not True: bad.append(f"{cfg}: {f} is not citable"); continue
        for r in j["runs"]:
            if r.get("config") != cfg: continue
            cu, sec = r.get("cost_usd"), r.get("seconds")
            if all(isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0 for x in (cu, sec)): c.append(cu); s.append(sec)
    c.sort(); s.sort(); p = d["prior"][cfg]
    want = {"usd": [round(rk(c, .1), 3), round(rk(c, .9), 3)], "usd_mid": round(rk(c, .5), 3), "wall_s": [round(rk(s, .1)), round(rk(s, .9))], "wall_mid_s": round(rk(s, .5)), "n": len(c)}
    got = {k: p[k] for k in want}
    if want != got: bad.append(f"{cfg}: table {got} != recomputed {want}")
if set(d["sources"]) != set(d["prior"]): bad.append("PRIOR and PRIOR_SOURCES keys differ")
print("; ".join(bad) if bad else "OK " + ",".join(sorted(d["prior"])))
sys.exit(1 if bad else 0)
PY
[ $? -eq 0 ] && ok "PRIOR equals p10/p50/p90 recomputed from its committed citable benchmark files ($(cat "$T/prior.out"))" || bad "PRIOR provenance: $(head -c 400 "$T/prior.out")"

QDIR="$T/quote"; mkdir -p "$QDIR/cache"
qout="$(cd "$ROOT/loki-ts" && bun -e '
const m = await import("./src/runner/router/cost_preview.ts");
const { PROVIDER_DEFAULT_MODEL } = await import("./src/util/claude_model.ts");
const cache = process.argv[1]!;
const def = m.priorFor(PROVIDER_DEFAULT_MODEL, {});
const first = m.startText(m.estimateFromHistory(null, "k", cache, { model: PROVIDER_DEFAULT_MODEL, env: {} }));
const auto = m.priorFor(PROVIDER_DEFAULT_MODEL, { LOKI_ROUTER: "auto" })?.tier;
const autoNoHaiku = m.priorFor(PROVIDER_DEFAULT_MODEL, { LOKI_ROUTER: "auto", LOKI_ALLOW_HAIKU: "false" })?.tier;
const off = m.startText(m.estimateFromHistory(null, "k", cache, { model: PROVIDER_DEFAULT_MODEL, env: { LOKI_COST_PRIOR: "0" } }));
const opencode = m.priorFor("openrouter/some-vendor/model", {});
console.log(JSON.stringify({ tier: def?.tier, first, auto, autoNoHaiku, off, opencode }));' "$QDIR/cache" 2>&1)"
tier="$(printf '%s' "$qout" | jq -r .tier 2>/dev/null)"; first="$(printf '%s' "$qout" | jq -r .first 2>/dev/null)"
[ "$tier" = "loki-default" ] && ok "default-path model has a prior (loki-default)" || bad "default-path prior: $qout"
[ "$first" = "estimate: about \$0.19 (range \$0.12-\$0.39), about 1 min (range 1-5 min), prior (loki-default): no project shape here" ] && ok "prior quote carries dollars and a time band, says it is a prior and why, never 'first run in this repo': $first" || bad "prior quote text: $first"
[ "$(printf '%s' "$qout" | jq -r .auto 2>/dev/null)" = "loki-haiku-flag" ] && ok "LOKI_ROUTER=auto quotes the haiku-flag band" || bad "router auto tier: $qout"
[ "$(printf '%s' "$qout" | jq -r .autoNoHaiku 2>/dev/null)" = "loki-default" ] && ok "LOKI_ROUTER=auto with LOKI_ALLOW_HAIKU=false keeps the provider-default quote" || bad "router auto, no haiku tier: $qout"
grep -q '^estimate: NOT AVAILABLE' <<< "$(printf '%s' "$qout" | jq -r .off 2>/dev/null)" && ok "LOKI_COST_PRIOR=0 drops the first-run prior" || bad "LOKI_COST_PRIOR=0: $qout"
[ "$(printf '%s' "$qout" | jq -r .opencode 2>/dev/null)" = "null" ] && ok "a model with no benchmark row (opencode) gets no prior, not a wrong one" || bad "opencode prior: $qout"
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
QAJS='const m = await import("./src/runner/router/cost_preview.ts"); console.log(JSON.stringify(m.quoteAccuracy(process.argv[1]!)));'
qa="$(cd "$ROOT/loki-ts" && bun -e "$QAJS" "$QA/.loki/runs" 2>&1)"
[ "$(printf '%s' "$qa" | jq -c '[.n,.within_range,.by_source.rough_prior]' 2>/dev/null)" = "[6,5,6]" ] && ok "quoteAccuracy: n=6, 5 in range (usd_high inclusive); NOT RECORDED, NOT AVAILABLE, unreadable and missing receipts skipped" || bad "quoteAccuracy counts: $qa"
[ "$(printf '%s' "$qa" | jq -r '(.median_abs_pct_error*10000|round)' 2>/dev/null)" = "3417" ] && ok "quoteAccuracy: median error 34.17% (hand-computed)" || bad "quoteAccuracy median: $qa"
[ "$(cd "$ROOT/loki-ts" && bun -e "$QAJS" "$T/none" 2>&1 | jq -c '[.n,.median_abs_pct_error]')" = "[0,null]" ] && ok "quoteAccuracy: no runs dir reads n=0, median null" || bad "quoteAccuracy on a missing dir"
(cd "$QA" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes --json) >"$T/qa-cli.json" 2>"$T/qa-cli.err"
[ "$(jq -c '[.quote_accuracy.n,.quote_accuracy.within_range,(.quote_accuracy.median_abs_pct_error*10000|round)]' "$T/qa-cli.json" 2>/dev/null)" = "[6,5,3417]" ] && ok "loki stats --outcomes --json reports quote_accuracy (committed bundle)" || bad "stats --outcomes quote_accuracy (needs a dist rebuild if red): $(head -c 300 "$T/qa-cli.json") $(tail -2 "$T/qa-cli.err")"
(cd "$QA" && LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" bash "$ROOT/bin/loki" stats --outcomes) >"$T/qa-cli.txt" 2>&1
grep -q 'Quote accuracy  *5 of 6 in range, median error 34%' "$T/qa-cli.txt" && ok "loki stats --outcomes prints the Quote accuracy row" || bad "stats --outcomes text row: $(grep -i quote "$T/qa-cli.txt" | head -2)"

# 11.182.0 run-says (#686). (a) The start quote reads every finished run of the shape (verified and not_proven), not only the
# ones that went well. (b) outcomeFor writes a not_proven row for PARTIAL and none for SPEC_CONFLICT. (c) not_proven rows leave the
# router unchanged (isCodeLoss, routeScore, haikuFloorExecutor). (d) A piped LiveLine prints a line per turn, proof run, acceptance
# round and review, and repeats the status every 60 s; a terminal gets none of it. The LiveLine cell lives here, not in
# engine10-e2e-stub.sh, because that file is owned by another lane this round.
# Planted defects: (a) estimateFromHistory reads only verdict "pass"; (b) outcomeFor returns null for PARTIAL; (c) haikuFloorExecutor
# stops skipping not_proven rows; (d) LiveLine.tick never repeats, and separately pipedEvent also runs on a terminal.
RSJS="$T/run-says.ts"
cat > "$RSJS" <<'TS'
const SRC = process.argv[2]!, cache = process.argv[3]!;
const cp = await import(`${SRC}/runner/router/cost_preview.ts`);
const hi = await import(`${SRC}/runner/router/history.ts`);
const { LiveLine } = await import(`${SRC}/e10ext/liveline.ts`);
const out: Record<string, unknown> = {};
const shape = "ts-lib", W = cp.WALL_KIND;
const row = (verdict: string, usd: number, executor = "sonnet", owner: string | null = null) => ({ shape, executor, verdict, owner, escalated: false, usd, wallS: 100, wallKind: W, pipeline: "P" });
const pass = [0.16, 0.25, 0.31, 0.40, 0.47, 0.55, 0.62, 0.70, 0.78, 0.86].map((u) => row("pass", u));
const np = [row("not_proven", 4.65), row("not_proven", 5.42)];
for (const r of pass) hi.appendRunOutcome("k-pass", r, cache);
for (const r of [...pass, ...np]) hi.appendRunOutcome("k-all", r, cache);
out.pass_only = cp.startText(cp.estimateFromHistory(shape, "k-pass", cache, { env: {}, pipeline: "P" }));
out.all = cp.startText(cp.estimateFromHistory(shape, "k-all", cache, { env: {}, pipeline: "P" }));
out.need = cp.startText(cp.estimateFromHistory(shape, "k-none", cache, { env: { LOKI_COST_PRIOR: "0" } }));
const partial = cp.outcomeFor(shape, "claude-sonnet-4", "PARTIAL", 5.42, 1972);
out.partial = partial === null ? null : { verdict: partial.verdict, owner: partial.owner, escalated: partial.escalated, usd: partial.usd, wallS: partial.wallS, wallKind: partial.wallKind };
out.spec_conflict = cp.outcomeFor(shape, "sonnet", "SPEC_CONFLICT", 1, 10);
out.already = cp.outcomeFor(shape, "sonnet", "ALREADY_SATISFIED", 1, 10);
const base = [row("pass", 0.1, "haiku"), row("fail", 0.1, "haiku", "code"), row("pass", 0.1, "haiku"), row("pass", 0.2, "sonnet"), row("pass", 0.2, "sonnet"), row("fail", 0.2, "sonnet", "code")];
const withNp = [...base, row("not_proven", 3, "haiku"), row("not_proven", 3, "sonnet"), row("not_proven", 3, "haiku", "code")];
out.router_same = [hi.routeScore(base, shape, "haiku"), hi.routeScore(base, shape, "sonnet")].map((x) => JSON.stringify(x)).join("|") === [hi.routeScore(withNp, shape, "haiku"), hi.routeScore(withNp, shape, "sonnet")].map((x) => JSON.stringify(x)).join("|");
out.loss_same = base.every((r, i) => hi.isCodeLoss(r) === hi.isCodeLoss(r)) && withNp.slice(base.length).every((r) => hi.isCodeLoss(r) === false);
// Three haiku rows (one code loss) then a not_proven haiku row: the floor window must still see the first three, so the answer matches the history without it.
const floorRows = [row("fail", 0.1, "haiku", "code"), row("fail", 0.1, "haiku", "code"), row("pass", 0.1, "haiku")];
for (const r of floorRows) hi.appendRunOutcome("k-floor-a", r, cache);
for (const r of [...floorRows, row("not_proven", 5, "haiku"), row("not_proven", 5, "haiku")]) hi.appendRunOutcome("k-floor-b", r, cache);
out.floor = [hi.haikuFloorExecutor("k-floor-a", shape, cache), hi.haikuFloorExecutor("k-floor-b", shape, cache)].join(",");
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
rsj .pass_only | grep -qF 'estimate: about $0.51 (range $0.16-$0.86), ' && rsj .pass_only | grep -qF ', from 10 finished runs of this pipeline (P) and shape ts-lib'  && ok "quote with ten verified runs: numbers unchanged, now worded 'finished runs'" || bad "pass-only quote: $rs"
rsj .all | grep -q 'from 12 finished runs of this pipeline (P) and shape ts-lib' && [ "$(rsj .all | grep -c 'range \$0.16-\$5.42)')" = "1" ] && ok "two not_proven runs (\$4.65, \$5.42) are counted: 12 finished runs, upper bound \$5.42" || bad "quote with not_proven rows: $rs"
rsj .need | grep -q '0 finished runs for shape ts-lib, need 3' && ok "too-few-runs reason says finished runs" || bad "need wording: $rs"
[ "$(rsj '.partial|[.verdict,.owner,.escalated,.usd,.wallS,.wallKind]|@json')" = '["not_proven",null,false,5.42,1972,"total-v1"]' ] && [ "$(rsj .spec_conflict)" = "null" ] && [ "$(rsj .already)" = "null" ] && ok "outcomeFor: PARTIAL is a not_proven row; SPEC_CONFLICT and ALREADY_SATISFIED write none" || bad "outcomeFor: $rs"
[ "$(rsj .router_same)" = "true" ] && [ "$(rsj .loss_same)" = "true" ] && [ "$(rsj .floor)" = "sonnet,sonnet" ] && ok "not_proven rows leave routeScore, isCodeLoss and haikuFloorExecutor unchanged" || bad "router with not_proven rows: $rs"
[ "$(rsj '.pipe|length')" = "7" ] && [ "$(rsj '.pipe[0]')" = "[implement] implementing  0s  run 0s  spend not measured yet" ] && [ "$(rsj '.pipe[1]|startswith("[implement] turn 2 started  run 2s  spend not measured yet")')" = "true" ] && [ "$(rsj '.pipe[2]')" = "[implement] Loki ran the proof: 30 passed, 0 failed" ] && [ "$(rsj '.pipe[3]')" = "[implement] acceptance check, round 1: 6 of 8 lines met" ] && [ "$(rsj '.pipe[4]')" = "[implement] independent review: block, 12 findings" ] && [ "$(rsj '[.pipe[5],.pipe[6]]|map(startswith("[implement] implementing"))|all')" = "true" ] && ok "piped LiveLine: one stage line, a line per turn, proof, acceptance round and review, two repeats in 130 s of silence" || bad "piped LiveLine: $rs"
[ "$(rsj '.tty_events|length')" = "0" ] && [ "$(rsj .tty_newline)" = "false" ] && ok "terminal LiveLine: the same events add no line" || bad "terminal LiveLine: $rs"

# #694 quote-size. A quote is drawn from finished runs of the same size, says so when it has none, and is restated once the run has
# sized the task. (1) three PARTIAL large runs give the median/range line; (2) another size has none and says so with the largest
# finished run; (3) FAILED, no-receipt, NOT RECORDED and zero-time directories are skipped without a throw; (4) the released start
# line is byte-identical on ten pass rows; (5) the supervisor's decision prints nothing with the preview off, under --json, with no
# size, after the first print or on another event. Planted defects: mean in place of the median (cell 1); FAILED receipts counted (cell 3).
QSJS="$T/quote-size.ts"
cat > "$QSJS" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const SRC = process.argv[2]!, base = process.argv[3]!;
const cp = await import(`${SRC}/runner/router/cost_preview.ts`);
const hist = await import(`${SRC}/runner/router/history.ts`);
const out: Record<string, unknown> = {};
const mk = (dir: string, id: string, receipt: unknown, size: string | null) => {
  const d = join(dir, id); mkdirSync(d, { recursive: true });
  if (receipt !== null) writeFileSync(join(d, "receipt.json"), JSON.stringify(receipt));
  if (size !== null) writeFileSync(join(d, "events.jsonl"), `{"type":"run.started","data":{}}\n{"type":"variant","data":{"size":"${size}"}}\n`);
};
const rc = (verdict: string, usd: unknown, total_s: number) => ({ verdict, cost: { usd }, time: { total_s } });
const runs = join(base, "runs"); mkdirSync(runs, { recursive: true });
mk(runs, "r1", rc("PARTIAL", 4.65, 1270), "large"); mk(runs, "r2", rc("PARTIAL", 5.42, 1972), "large"); mk(runs, "r3", rc("PARTIAL", 7.22, 2511), "large");
const rows = cp.rowsFromReceipts(runs);
out.large = cp.sizedText(rows, "large");
out.small = cp.sizedText(rows, "small");
out.none = cp.sizedText([], "large");
// #694: fewer than 3 finished runs of the size: the carried start quote (here the benchmark prior), then the count
const prior = { ok: false, reason: "0 finished runs for shape ts-lib, need 3", prior: cp.priorFor("claude-opus-4-1", {}) };
out.small_prior = cp.sizedText(rows, "small", prior);
out.large_cap = cp.sizedText(rows, "large", undefined, 5);
out.after = [cp.quoteAfterSizing({}, runs), cp.quoteAfterSizing({ LOKI_COST_CONFIRM: "1" }, runs), cp.quoteAfterSizing({ LOKI_COST_PREVIEW: "0" }, runs), cp.quoteAfterSizing({}, join(base, "nope"))];
const skipDir = join(base, "skip"); mkdirSync(skipDir, { recursive: true });
mk(skipDir, "b1", rc("FAILED", 3, 100), "large"); mk(skipDir, "b2", null, "large"); mk(skipDir, "b3", rc("VERIFIED", "NOT RECORDED", 100), "large"); mk(skipDir, "b4", rc("PARTIAL", 2, 0), "large");
let threw = false, skipRows: unknown[] = [];
try { skipRows = cp.rowsFromReceipts(skipDir); } catch { threw = true; }
out.skip_rows = skipRows.length; out.skip_threw = threw; out.missing_dir = cp.rowsFromReceipts(join(base, "nope")).length;
const cache = join(base, "cache");
for (const u of [0.16, 0.25, 0.31, 0.40, 0.47, 0.55, 0.62, 0.70, 0.78, 0.86]) hist.appendRunOutcome("k-ten", { shape: "ts-lib", executor: "sonnet", verdict: "pass", owner: null, escalated: false, usd: u, wallS: 100, wallKind: hist.WALL_KIND, pipeline: "P" }, cache);
out.start = cp.startText(cp.estimateFromHistory("ts-lib", "k-ten", cache, { env: {}, pipeline: "P" }));
const line = (env: Record<string, string>, json: boolean, printed: boolean, type: unknown, size: unknown) => cp.sizedQuoteLine(env, json, printed, type, size, runs);
out.off = line({ LOKI_COST_PREVIEW: "0" }, false, false, "variant", "large");
out.nosize = line({}, false, false, "variant", undefined);
out.json = line({}, true, false, "variant", "large");
out.again = line({}, false, true, "variant", "large");
out.other = line({}, false, false, "stage.started", "large");
out.on = line({}, false, false, "variant", "large");
out.on_small = cp.sizedQuoteLine({}, false, false, "variant", "small", runs, JSON.stringify({ ...prior, road: "issue" }));
console.log(JSON.stringify(out));
TS
QS="$(cd "$ROOT/loki-ts" && bun "$QSJS" "$ROOT/loki-ts/src" "$T/qs" 2>&1)"
qsj() { printf '%s' "$QS" | jq -r "$1" 2>/dev/null; }
[ "$(qsj .large)" = 'estimate: about $5.42 (range $4.65-$7.22), about 33 min (range 21-42 min), from 3 finished large runs in this repository' ] && ok "sizedText: three finished large runs give the one estimate: median, range and minutes" || bad "sizedText large: $QS"
[ "$(qsj .small)" = 'estimate: NOT AVAILABLE (no estimate carried from the run start); 0 finished small runs in this repository, 3 needed for a small estimate' ] && ok "sizedText: a size with too few finished runs and no carried quote says NOT AVAILABLE and the count" || bad "sizedText small: $QS"
[ "$(qsj .small_prior)" = "estimate: about \$0.21 (range \$0.13-\$0.41), about 1 min (range 1-6 min), prior (loki-opus): 0 of 3 runs of this shape here; 0 finished small runs in this repository, 3 needed for a small estimate" ] && [ "$(qsj .on_small)" = "$(qsj .small_prior)" ] && ok "sizedText: too few finished runs of the size quote the carried prior, say it is a prior, and give the count (FireLater#101 printed a prior and a 5-run quote)" || bad "sizedText small prior: $QS"
[ "$(qsj .large_cap)" = "$(qsj .large); WARNING estimate high \$7.22 exceeds cap \$5.00" ] && ok "sizedText: the size quote carries the cap warning the start line had" || bad "sizedText cap: $QS"
[ "$(qsj '.after|@json')" = '[true,false,false,false]' ] && ok "quoteAfterSizing: finished runs on record hold the quote for the sized line; LOKI_COST_CONFIRM=1, the preview off or no finished run keep it on the start line" || bad "quoteAfterSizing: $QS"
[ "$(qsj .none)" = "" ] && ok "sizedText: no finished run on record prints nothing" || bad "sizedText none: $QS"
[ "$(qsj '[.skip_rows,.skip_threw,.missing_dir]|@json')" = "[0,false,0]" ] && ok "rowsFromReceipts: FAILED, no receipt, NOT RECORDED cost and zero time are skipped; a missing dir reads empty; no throw" || bad "rowsFromReceipts skips: $QS"
[ "$(qsj .start)" = 'estimate: about $0.51 (range $0.16-$0.86), about 2 min (range 2-2 min), from 10 finished runs of this pipeline (P) and shape ts-lib' ] && ok "start line on ten pass rows: the released numbers, now naming the pipeline" || bad "start line: $QS"
[ "$(qsj '[.off,.nosize,.json,.again,.other]|@json')" = '["","","","",""]' ] && [ "$(qsj .on)" = "$(qsj .large)" ] && ok "sizedQuoteLine: nothing with the preview off, no size, --json, a repeat or another event; the sized line otherwise" || bad "sizedQuoteLine: $QS"

# RM9 begin
# The start estimate quotes a median only from finished runs that ran the same steps (the pipeline), so a run that ran fewer steps
# cannot set the quote for one that runs more (FireLater#101: about $0.82, 6 min quoted, $10.41 and 60 min spent). Cells: (1) six rows
# without the field plus a new run print the NOT AVAILABLE line with the range and never the prior; (2) one and two matching rows print
# "no median yet" with the range of the matching rows only; (3) three print the median from matching rows only (a cheap row of another
# pipeline does not move it); (4) the receipt block carries history_thin and history_other_pipeline, with no usd_mid; (5) quoteAccuracy
# counts them for within-range and leaves them out of the median error; (6) pipelineKey equals the implement gate per switch combination
# and the gate text in implement.ts is unchanged; (7) observedPipeline and stampRun read the run's own session.started events, and a row
# that cannot be read gets no key; (8) LOKI_COST_PIPELINE_KEY=0 prints today's shape-only line; (9) a row with a bad pipeline is dropped.
# Planted defects: (a) estimateFromHistory drops the pipeline filter; (b) the under-three case falls to the prior.
RM9JS="$T/rm9.ts"
cat > "$RM9JS" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const SRC = process.argv[2]!, base = process.argv[3]!;
const cp = await import(`${SRC}/runner/router/cost_preview.ts`);
const hi = await import(`${SRC}/runner/router/history.ts`);
const { PROVIDER_DEFAULT_MODEL } = await import(`${SRC}/util/claude_model.ts`);
const out: Record<string, unknown> = {}, cache = join(base, "cache"), W = hi.WALL_KIND, shape = "multi-root:vitest";
const K = "issue: author + proof writer", OTHER = "issue: author";
const row = (usd: number, wallS: number, pipeline?: string, verdict = "pass") => ({ shape, executor: "sonnet", verdict, owner: null, escalated: false, usd, wallS, wallKind: W, ...(pipeline ? { pipeline, run: "r" } : {}) });
const put = (k: string, rows: unknown[]) => { for (const r of rows) hi.appendRunOutcome(k, r, cache); };
const opts = { model: PROVIDER_DEFAULT_MODEL, env: {}, pipeline: K };
const old6 = [0.24, 0.5, 0.82, 0.9, 1.2, 2.56].map((u, i) => row(u, i === 0 ? 180 : i === 5 ? 59940 : 400));
put("k1", old6);
out.na = cp.startText(cp.estimateFromHistory(shape, "k1", cache, opts));
out.na_cap = cp.startText(cp.estimateFromHistory(shape, "k1", cache, opts), 1);
put("k2", [...old6, row(10.41, 3584, K)]);
out.one = cp.startText(cp.estimateFromHistory(shape, "k2", cache, opts));
out.one_cap = cp.startText(cp.estimateFromHistory(shape, "k2", cache, opts), 5);
put("k3", [...old6, row(10.41, 3584, K), row(8, 3000, K)]);
out.two = cp.startText(cp.estimateFromHistory(shape, "k3", cache, opts));
const three = [row(10.41, 3584, K), row(8, 3000, K), row(9, 3300, K)];
put("k4", [...old6, ...three]); put("k5", [...old6, row(0.1, 30, OTHER), ...three]);
out.three = cp.startText(cp.estimateFromHistory(shape, "k4", cache, opts));
out.three_cheap_other = cp.startText(cp.estimateFromHistory(shape, "k5", cache, opts));
put("k6", []);
out.none = cp.startText(cp.estimateFromHistory(shape, "k6", cache, opts));
out.knob_off = cp.startText(cp.estimateFromHistory(shape, "k1", cache, { ...opts, env: { LOKI_COST_PIPELINE_KEY: "0" } }));
out.knob_off_ok = JSON.stringify(cp.estimateFromHistory(shape, "k1", cache, { ...opts, env: { LOKI_COST_PIPELINE_KEY: "0" } }).est?.runs);
// receipt block
const carried = (key: string) => JSON.stringify(cp.estimateFromHistory(shape, key, cache, opts));
const blk = (key: string) => cp.receiptBlock({ LOKI_E10_COST_ESTIMATE: carried(key) }, 10.41, false, 3584).cost_preview;
const b1 = blk("k1"), b2 = blk("k2"), b4 = blk("k4");
out.rb = { other: [b1.estimate_source, b1.estimate.pipeline, b1.estimate.matched_runs, b1.estimate.usd_low, b1.estimate.usd_high, "usd_mid" in b1.estimate], thin: [b2.estimate_source, b2.estimate.pipeline, b2.estimate.matched_runs, b2.estimate.usd_low, b2.estimate.usd_high, "usd_mid" in b2.estimate], hist: [b4.estimate_source, b4.estimate.pipeline, b4.estimate.prior_runs, "usd_mid" in b4.estimate] };
// quoteAccuracy
const runs = join(base, "runs"); mkdirSync(runs, { recursive: true });
const mk = (id: string, source: string, est: Record<string, unknown>, usd: number) => { const d = join(runs, id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "receipt.json"), JSON.stringify({ cost_preview: { estimate_source: source, estimate: est, actual: { usd, wall_s: 10 } } })); };
mk("q1", "history_thin", { usd_low: 8, usd_high: 11, matched_runs: 1 }, 10);
mk("q2", "history_other_pipeline", { usd_low: 0.24, usd_high: 2.56, matched_runs: 0 }, 10);
mk("q3", "history", { usd_low: 1, usd_high: 3, usd_mid: 2 }, 4);
const qa = cp.quoteAccuracy(runs);
out.qa = [qa.n, qa.within_range, Math.round((qa.median_abs_pct_error ?? -1) * 1000), qa.by_source.history, qa.by_source.history_thin, qa.by_source.history_other_pipeline];
// key function per switch combination (the implement gate: thinRoute && !routed && !patchOn && proofRerunOn; the router is not active in an empty env)
const keyOf = (road: string, provider: string, model: string | undefined, env: Record<string, string>) => cp.pipelineKey(road, provider, model, env);
const combos: [string, string, string | undefined, Record<string, string>][] = [
  ["issue", "claude", "sonnet", {}], ["issue", "claude", "claude-opus-4", {}], ["issue", "claude", "haiku", {}], ["issue", "opencode", "x/y", {}], ["text", "claude", "sonnet", {}], ["work", "claude", "sonnet", {}],
  ["issue", "claude", "sonnet", { LOKI_E10_THIN_WRAP: "0" }], ["issue", "claude", "sonnet", { LOKI_E10_PROOF_RERUN: "0" }], ["issue", "claude", "sonnet", { LOKI_E10_PATCH: "1" }], ["issue", "claude", "sonnet", { LOKI_ROUTER: "auto" }], ["issue", "claude", "sonnet", { LOKI_E10_PROVE_BY_RUNNING: "0" }],
];
out.keys = combos.map(([r, p, m, e]) => keyOf(r, p, m, e));
// observed from events + stampRun
const ev = (stages: string[]) => stages.map((s) => JSON.stringify({ v: 1, seq: 0, type: "session.started", stage: s, data: { session_id: `x-${s}` } })).join("\n") + "\n";
const mkRun = (name: string, text: string | null) => { const d = join(base, name); mkdirSync(d, { recursive: true }); if (text !== null) writeFileSync(join(d, "events.jsonl"), text); return d; };
const dFull = mkRun("full", ev(["intake", "implement", "prove", "implement"])), dAuth = mkRun("auth", ev(["implement", "implement"])), dNone = mkRun("none", null), dNoAuthor = mkRun("noauth", ev(["prove"]));
const stamp = (dir: string, road: unknown) => cp.stampRun(row(1, 10), road === undefined ? {} : { LOKI_E10_COST_ESTIMATE: JSON.stringify({ ok: false, reason: "x", road }) }, { runDir: dir, runId: "run-9" });
const sFull = stamp(dFull, "issue"), sAuth = stamp(dAuth, "issue"), sNone = stamp(dNone, "issue"), sNoRoad = stamp(dFull, undefined), sNoAuthor = stamp(dNoAuthor, "issue");
out.stamp = [sFull.pipeline, sFull.run, sAuth.pipeline, sNone.pipeline ?? null, sNone.run, sNoRoad.pipeline ?? null, sNoAuthor.pipeline ?? null];
// round trip: the field survives the store, a non-string pipeline drops the row
hi.appendRunOutcome("k7", sFull, cache);
hi.appendRunOutcome("k7", { ...row(1, 10), pipeline: 7 }, cache);
const back = hi.readRunHistory("k7", cache);
out.store = [back.length, back[0]?.pipeline, back[0]?.run];
console.log(JSON.stringify(out));
TS
RM9="$(cd "$ROOT/loki-ts" && bun "$RM9JS" "$ROOT/loki-ts/src" "$T/rm9" 2>&1)"
rm9j() { printf '%s' "$RM9" | jq -r "$1" 2>/dev/null; }
KEY='issue: author + proof writer'
[ "$(rm9j .na)" = "estimate: NOT AVAILABLE for this pipeline ($KEY): 0 of 3 finished runs; 6 earlier runs of shape multi-root:vitest ran other steps and cost \$0.24-\$2.56, minutes range too wide to quote" ] && ok "RM9: six old rows and a new run print NOT AVAILABLE for this pipeline with the range, not the benchmark prior" || bad "RM9 NOT AVAILABLE line: $RM9"
rm9j .na | grep -q 'benchmark prior\|about \$' && bad "RM9: the NOT AVAILABLE line fell to a number or the prior: $RM9" || ok "RM9: the NOT AVAILABLE line carries no 'about \$' and no benchmark prior"
[ "$(rm9j .na_cap | grep -c WARNING)" = "0" ] && ok "RM9: no cap warning from rows that ran other steps" || bad "RM9 cap on other rows: $RM9"
[ "$(rm9j .one)" = "estimate: no median yet, 1 of 3 finished runs of this pipeline ($KEY): \$10.41-\$10.41, 60-60 min" ] && ok "RM9: one matching run prints 'no median yet, 1 of 3' with its own range" || bad "RM9 one matching: $RM9"
[ "$(rm9j .two)" = "estimate: no median yet, 2 of 3 finished runs of this pipeline ($KEY): \$8.00-\$10.41, 50-60 min" ] && ok "RM9: two matching runs print 'no median yet, 2 of 3' from the matching rows only" || bad "RM9 two matching: $RM9"
rm9j .one_cap | grep -q 'WARNING estimate high \$10.41 exceeds cap \$5.00' && ok "RM9: the cap warning uses the range of matching rows" || bad "RM9 cap on thin: $RM9"
[ "$(rm9j .three)" = "estimate: about \$9.00 (range \$8.00-\$10.41), about 55 min (range 50-60 min), from 3 finished runs of this pipeline ($KEY) and shape multi-root:vitest" ] && ok "RM9: three matching runs print the median from matching rows, naming the pipeline" || bad "RM9 three matching: $RM9"
[ "$(rm9j .three_cheap_other)" = "$(rm9j .three)" ] && ok "RM9: a cheap row of another pipeline does not move the median" || bad "RM9 cheap other row moved the quote: $RM9"
rm9j .none | grep -q "prior (loki-default): 0 of 3 runs of this shape here\$" && ok "RM9: no rows at all keeps the benchmark prior line, named as a prior with the count it found" || bad "RM9 no rows: $RM9"
rm9j .knob_off | grep -q '^estimate: about \$0.86 (range \$0.24-\$2.56), .*, from 6 finished runs of shape multi-root:vitest$' && ok "RM9: LOKI_COST_PIPELINE_KEY=0 prints today's shape-only line" || bad "RM9 knob off: $RM9"
[ "$(rm9j '.rb.other|@json')" = '["history_other_pipeline","issue: author + proof writer",0,0.24,2.56,false]' ] && [ "$(rm9j '.rb.thin|@json')" = '["history_thin","issue: author + proof writer",1,10.41,10.41,false]' ] && [ "$(rm9j '.rb.hist|@json')" = '["history","issue: author + proof writer",3,true]' ] && ok "RM9: the receipt block carries history_thin and history_other_pipeline with pipeline, matched_runs, the range and no usd_mid" || bad "RM9 receipt block: $RM9"
[ "$(rm9j '.qa|@json')" = '[3,1,500,1,1,1]' ] && ok "RM9: quoteAccuracy counts thin and other-pipeline quotes for within-range and keeps them out of the median error" || bad "RM9 quoteAccuracy: $RM9"
EXPECT_KEYS='["issue: author + proof writer","issue: author + proof writer","issue: author","issue: author","text: author","work: author + proof writer","issue: author","issue: author","issue: author","issue: author","issue: author"]' # RELEASE A: a text task on the work road takes the thin route, so its prover is counted
[ "$(rm9j '.keys|@json')" = "$EXPECT_KEYS" ] && ok "RM9: pipelineKey adds the proof writer exactly when the implement gate starts it (11 switch combinations)" || bad "RM9 pipelineKey per combination: $RM9"
IMPL="$ROOT/loki-ts/src/engine10/stages/implement.ts"
grep -qF 'const thin = thinRoute(ctx.provider, prior.intake?.source, statedLineCount(prior.intake, prior.plan), plan, implModel ?? ctx.model) && !routed && !patchOn && scratch !== null && proofRerunOn();' "$IMPL" && grep -qF 'const routed = routerActive() && !devPin;' "$IMPL" && grep -qF 'const patchOn = patchEnabled() && !plan && !routed && !resumeId && ctx.provider === "claude"' "$IMPL" && ok "RM9: implement.ts still gates the proof writer on thinRoute, no router, no patch call and the proof re-run (what pipelineKey mirrors)" || bad "RM9: the implement.ts thin gate changed; update pipelineKey"
[ "$(rm9j '.stamp|@json')" = '["issue: author + proof writer","run-9","issue: author",null,"run-9",null,null]' ] && ok "RM9: stampRun records the key seen in the run's own events and the run id; unreadable events, no road or no author session give no key" || bad "RM9 stampRun: $RM9"
[ "$(rm9j '.store|@json')" = '[1,"issue: author + proof writer","run-9"]' ] && ok "RM9: pipeline and run survive the history store; a non-string pipeline drops the row" || bad "RM9 store round trip: $RM9"
# RM9 end

# loki improve TRIAGE: the causes view. The driver (tests/min/fixtures/improve/causes.ts) writes 21 run folders worked out by hand (8 cause
# groups, 6 skipped runs, one corrupt events file, one corrupt receipt) and holds B1 to B8: groups, counts, distinct tasks, cost with its priced
# count and rank (B1), "not measured" for an unpriced group (B2), fix place, subjects and the many-tasks note (B3), skipped runs in no group and
# the unknown groups last (B4), `loki improve --json` equal to GET /v1/improve/causes?repo= over the same runs ingested into an in-memory
# control plane (B5), broken input and the plain text (B6), and a route that never opens the path an event names (B8). B7 (the view) is in
# control-ui.sh. Planted defects, each run against this driver on 2026-12-07 and restored: (2) add a null cost as 0: B1, B2 and B6 fail.
# (3) count a cancelled run as finished: B4 fails. (5) merge unknown into model: B1, B2, B3, B4, B6 and B8 fail. (9) read the receipt at the
# path an event names: both B8 legs fail. (1) rank by cost first: B1 and B3 fail. (4) print the first group's fix place on every group: B6 fails.
# (6) ignore ?repo=: both B5 legs fail. (8) count tasks by run id: B1 and B3 fail. (10) set the note on repeats of one task: B3 fails.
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
# owner-only scope (D10), no GitHub text stored (D11), the per-pass bound at 5000 Changes (D12), and `loki trust` and `loki outcomes` with
# LOKI_OUTCOMES_SOURCE=control (D13, D14; the real bin/loki, committed bundle), the 0013 migration (D15), a full revert pull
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

# #760 (c), (a), (e), (d) on the FireLater#101 run (fixtures/display-label-run.json). Planted defects, each turned its leg red on the final F2 commit:
# hostStage returns null (the "inside implement" leg); the other-sessions part dropped (the run-total leg); WIDE_RANGE check removed (the 1-999 leg);
# carriedQuoteLine returns "" (the carried-estimate leg); improve.ts cost_usd back to runCostUsd only (the improve total leg).
F2M="$(cd "$ROOT/loki-ts" && FX="$ROOT/tests/min/fixtures/display-label-run.json" bun -e '
const cb = await import("./src/util/cost_breakdown.ts"), cp = await import("./src/runner/router/cost_preview.ts"), im = await import("./src/metrics/improve.ts");
const fx = JSON.parse(require("node:fs").readFileSync(process.env.FX, "utf8"));
console.log("spend=" + cb.stageShareText(fx.events, fx.run_usd).split(";").slice(0, 2).join(";"));
console.log("stageonly=" + cb.stageShareText(fx.events.filter((e) => e.stage !== "prove" || e.type !== "cost")).split(";")[0]);
const wide = { ok: true, est: { shape: "ts", runs: 5, usd: [0.1, 9], usd_mid: 0.88, wall_s: [30, 59940], wall_mid_s: 1140 } };
console.log("wide=" + cp.startText(wide));
console.log("carried=" + cp.carriedQuoteLine({}, false, JSON.stringify(wide)) + " | off=" + JSON.stringify(cp.carriedQuoteLine({ LOKI_COST_PREVIEW: "0" }, false, JSON.stringify(wide))) + " json=" + JSON.stringify(cp.carriedQuoteLine({}, true, JSON.stringify(wide))));
const ev = (type, data, stage = null) => ({ v: 1, seq: 0, ts: "2026-12-09T15:51:06Z", run: "e10-x", type, stage, data });
const rec = im.recordOf({ run_id: "e10-x", events: [ev("run.started", {}), ev("cost", { usd: 1.6 }, "implement"), ev("run.completed", { verdict: "PARTIAL", cost_usd: 2.05 })], receipt: null, applied: [], alive: false, discarded: false });
console.log("improve=" + rec.cost_usd);
' 2>&1)"
has "#760 (c): Spend names the proof session as inside implement and counts child sessions in the run total" "$F2M" "spend=intake 2%, implement 9%, prove 67% (inside implement), other sessions 22%; top: prove"
has "#760 (c): with no run total and no nested session the Spend line is as before" "$F2M" "stageonly=intake 13%, implement 87%"
has "#760 (a): a minutes range wider than 10x (1-999 min) is dropped, the median kept; the dollar range stays" "$F2M" "wide=estimate: about \$0.88 (range \$0.10-\$9.00), about 19 min (range too wide to quote), from 5 finished runs of shape ts"
has "#760 (e): a run that never sizes prints the carried estimate once; nothing with the preview off or under --json" "$F2M" 'carried=estimate: about $0.88 (range $0.10-$9.00), about 19 min (range too wide to quote), from 5 finished runs of shape ts; the run did not size its task | off="" json=""'
has "#760 (d): loki improve reads a finished run's recorded total, not the stage events alone" "$F2M" "improve=2.05"


# COST-SIZE: the quote before a run is sized by the issue (cost_preview.ts sizeForIssue, applySize, issueEstimate, issuesEstimate; issues_run.ts passes the issues).
# Measured case: a large issue quoted about $2.03 unsized cost $9.95. Planted defects, each turns a leg red: applySize returns r as is (hist, prior, run);
# sizedText scales nothing (late); sizeForIssue ignores labels (size epic); issuesEstimate returns the unsized quote (run total).
CSZ="$(cd "$ROOT/loki-ts" && bun -e 'const cp = await import("./src/runner/router/cost_preview.ts"), ir = await import("./src/commands/issues_run.ts");
const big = { title: "SLA timers", body: "## Acceptance criteria\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n\nAdd an API endpoint and a dashboard page.", labels: [] };
const small = { title: "fix typo", body: "The README says teh.", labels: [] };
console.log("size=" + JSON.stringify(cp.sizeForIssue(big.title, big.body, big.labels)) + " small=" + JSON.stringify(cp.sizeForIssue(small.title, small.body, small.labels)) + " epic=" + JSON.stringify(cp.sizeForIssue("x", "", ["Epic"])));
const hist = { ok: true, est: { shape: "ts", runs: 5, pipeline: "issue: author + proof writer", usd: [1.2, 3.1], usd_mid: 2.03, wall_s: [600, 1500], wall_mid_s: 900 } };
const sz = cp.sizeForIssue(big.title, big.body, big.labels);
console.log("hist=" + cp.startText(cp.applySize(hist, sz, [])));
const prior = cp.estimateFromHistory(null, "k", "/nonexistent-cost-size", { model: "claude-sonnet-5-5", env: {} });
console.log("prior=" + cp.startText(cp.applySize(prior, sz, [])));
const rows = [{ usd: 9.95, wallS: 2400, size: "large" }, { usd: 14.79, wallS: 3000, size: "large" }, { usd: 8, wallS: 2000, size: "large" }, { usd: 1, wallS: 300, size: "normal" }];
console.log("sizedhist=" + cp.startText(cp.applySize(hist, sz, rows)));
console.log("unsized=" + (cp.applySize(hist, null, rows) === hist));
console.log("na=" + cp.startText(cp.applySize({ ok: false, reason: "no model" }, sz, [])));
console.log("late=" + cp.sizedText([{ usd: 1, wallS: 60, size: "normal" }], "large", hist));
console.log("latenormal=" + cp.sizedText([{ usd: 1, wallS: 60, size: "normal" }], "normal", hist));
console.log("enc=" + JSON.parse(cp.encodeEstimate({ LOKI_COST_PREVIEW: "1" }, "/nonexistent-cost-size", "/nonexistent-cost-size", "claude-sonnet-5-5", undefined, big)).sized?.basis);
let out = "";
const gh = (a) => ({ rc: 0, stdout: JSON.stringify(a[2] === "1" ? { number: 1, title: big.title, body: big.body, labels: [] } : { number: 2, title: small.title, body: small.body, labels: [] }), stderr: "" });
const d = { repoDir: "/nonexistent-cost-size", lokiDir: "/nonexistent-cost-size/.loki", gh, triage: async () => ({ decision: "actionable", reason: "" }), decompose: async () => "", runner: async () => ({ rc: 0, output: "" }), estimate: (is) => cp.issuesEstimate(hist, "/nonexistent-cost-size", is), confirm: async () => false, isTTY: false, worktree: { create: () => "", remove: () => {} }, sleep: async () => {}, now: () => new Date(0), out: (s) => { out += s; }, err: (s) => { out += s; } };
await ir.issuesRun({ slug: "o/r", label: null, milestone: null, limit: 10, parallel: 1, draft: false, dryRun: true, yes: false, comment: false, split: false, triage: false, json: false, fromStart: false, noPr: true, numbers: [1, 2] }, d);
console.log("run=" + out.split("\n").filter((l) => l.includes("estimate")).join(" || "));
console.log("one=" + cp.startText(cp.issuesEstimate(hist, "/nonexistent-cost-size", [big])) + " | none=" + (cp.issuesEstimate(hist, "/nonexistent-cost-size", [small, small]) === hist));
' 2>&1)"
has "COST-SIZE: an issue that deliverables() sizes large is large (structure or an epic label); a small one is not" "$CSZ" 'size={"size":"large","why":"structure: 0 solution part(s), 4 acceptance criteria, backend and frontend"} small=null epic={"size":"large","why":"label epic"}'
has "COST-SIZE: a large issue with no large runs here is quoted 4.5x-7.5x the usual quote (\$2.03 becomes \$9.13-\$15.22), says large issue and keeps the usual line" "$CSZ" 'hist=estimate for a large issue: about $12.18 (range $9.13-$15.22), 4.5x-7.5x the quote for a usual run here, time not estimated; usual run: about $2.03 (range $1.20-$3.10)'
has "COST-SIZE: the benchmark prior is multiplied the same way and names itself" "$CSZ" 'prior=estimate for a large issue: about $0.89 (range $0.67-$1.12), 4.5x-7.5x the quote for a usual run here, time not estimated; usual run: about $0.15 (range $0.07-$0.22), about 1 min (range 1-5 min), prior (loki-sonnet)'
has "COST-SIZE: three finished large runs here replace the multiplier with their own median and range" "$CSZ" 'sizedhist=estimate for a large issue: about $9.95 (range $8.00-$14.79), about 40 min (range 33-50 min), from 3 finished large runs in this repository'
has "COST-SIZE: an unsized task keeps its quote object as is; NOT AVAILABLE still names the size" "$CSZ" 'unsized=true'
has "COST-SIZE: NOT AVAILABLE for a large issue says so" "$CSZ" 'na=estimate for a large issue: NOT AVAILABLE (no model)'
has "COST-SIZE: a run the engine sizes large after an unsized start quote is quoted large on its sized line; a normal one is unchanged" "$CSZ" 'late=estimate for a large issue: about $12.18 (range $9.13-$15.22)'
has "COST-SIZE: the sized line of a normal run is byte for byte as before" "$CSZ" 'latenormal=estimate: about $2.03 (range $1.20-$3.10), about 15 min (range 10-25 min), from 5 finished runs of this pipeline (issue: author + proof writer) and shape ts; 1 finished normal run in this repository, 3 needed for a normal estimate'
has "COST-SIZE: the supervisor's carried estimate (encodeEstimate) is sized by the fetched issue" "$CSZ" 'enc=factor'
has "COST-SIZE: loki issues run quotes the batch as the sum of each issue's own quote (one large, one usual: \$10.33-\$18.32)" "$CSZ" 'run=estimated total: $10.33-$18.32 for 2 issues ('
has "COST-SIZE: the batch line names how many issues are large and how each large one was quoted" "$CSZ" 'per issue, 1 of 2 issues large (each large one quoted at 4.5x-7.5x the usual quote): about $7.10 (range $5.17-$9.16), time not estimated; usual run: about $2.03'
has "COST-SIZE: a batch of one large issue is that issue's own quote" "$CSZ" 'one=estimate for a large issue: about $12.18 (range $9.13-$15.22)'
has "COST-SIZE: a batch with no large issue keeps its quote object" "$CSZ" '| none=true'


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

finish
