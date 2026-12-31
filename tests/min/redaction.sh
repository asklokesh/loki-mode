#!/usr/bin/env bash
# redactSecrets (loki-ts/src/util/redact.ts) strips a GitHub token, an Anthropic key and
# an AWS access key from a sample string, and stays linear on adversarial input: each
# input is timed at 50k and 200k characters (best of 5); linear work grows about 4x,
# quadratic backtracking about 16x, so a growth ratio of 10 or more, or any single call
# over 1s, fails. Growth, not a wall-clock bound, so a slow CI runner does not flake.
# The 50k time is floored at 5ms: sub-millisecond timings under machine load gave a
# false 12.3x ratio (v11.122.0 release gate, 2026-11-02); quadratic work on 50k
# characters takes far longer than 5ms, so the floor does not hide it.
# The secrets are assembled at run time so this file holds no credential-shaped literal.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/src/util/redact.ts: add an O(n^2) loop to redactSecrets (for each index
#      i, s.slice(i).indexOf("\u0001")): the growth case fails.
#   2. loki-ts/src/util/redact.ts: delete the GitHub token rule (the `gh[pousr]_` line):
#      the GitHub case fails. (Deleting only the Anthropic rule does not fail: the
#      generic sk- rule still catches that key.)
#   3. (#682) redact.ts maskOutbound: return redactSecrets(s) (no cut shapes): M3 to M7 fail.
#   4. (#682) redact.ts CUT_RULES: drop the end-of-line anchor of the prefix rules: M8 fails (a key prefix in the middle of a sentence is eaten).
#
# maskOutbound (OUTBOUND-EVIDENCE-MASK, #682): the log masker plus the shapes a cut leaves, for run output copied into a receipt, a pull request or a
# comment. M1 to M7 are token shapes (a whole JWT, the issue's own cut shape, a bare JWT cut in its header or payload, "jwt" with a cut value, a cut
# Bearer value, a cut ghp_, sk-ant- and github_pat_ at the end of a line); M8 benign text stays byte for byte; M8b pins a decision: an identifier
# that ends a line and starts with a key prefix (npm_config) is masked (display only); M9 with no cut shape it equals redactSecrets; M10 it is
# idempotent; M11 it stays linear (the same growth harness).
#
# R1/R1b (#738): a camelCase name ending in Token (refreshToken) gets the short-secret floors; maxTokens, nextToken: RIGHT_PAREN_TOKEN and type
# annotations stay readable. R1c (#792): a run token (lkr_) is masked whole and cut. R2 (#741): proofFacts masks its listing, tail and script text itself. R3 (#741): the repo card brief masks a setup run's
# output. R4 (#739): keepRunFiles keeps a proof run folder's text files (no binary, link or node_modules), cut to 64 KB from the end, masked;
# R4b: shallow files rank first, so a source tree the script built there does not crowd out a top-level log.
# R5 to R5d: the kept proof script, a script taken over from an older run and a proof session's kept files hold no typed token or key body.
# Planted fault for R5 (not yet seen red): keepProofScript writes `text` again in place of maskScript(text).
# Expected red (not yet planted): R1 without Token in CAMEL_ASSIGNMENT; R2 without the .map(maskOutbound) in proofFacts; R3 with redactSecrets back.
#
# loki improve DATA (marks, agreement, the training export): tests/min/fixtures/improve/data.ts holds D1 to D9 and prints PASS or FAIL per leg. The
# secret shapes this suite plants (a GitHub token, an Anthropic key, an AWS key) plus two home paths are planted in a run's task text and a check
# name and must not reach an export file. Planted defects (each reverted afterwards, in loki-ts/src/metrics/improve_data.ts):
#   (1) excludeReason accepts a run with no run_kind: "D4 no stamp" fails. (2) excludeReason accepts verdict UNCHECKED (a key this machine does not
#   have): "D4 signed by an unknown key" fails. (3) exportIn writes rows without cleanDeep: D5 fails. (7) exportIn treats LOKI_IMPROVE_EXPORT=1 as
#   --training: "D3 LOKI_IMPROVE_EXPORT=1 alone" fails. (9) excludeReason accepts run_kind eval: "D4 stamp eval" fails. (11) excludeReason treats a
#   missing allow as allowed: "D4 no allow file" fails. (13) modelProblem accepts an alias: "D4 model alias sonnet" fails.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
cd "$ROOT" || exit 2

echo "TEST: secret redaction is complete and linear"

cat > "$T/redact-check.ts" <<TS
import { maskOutbound, redactSecrets } from "$ROOT/loki-ts/src/util/redact.ts";

const gh = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const anthropic = "sk-ant-" + "api03-" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8Nn7Mm6Ll5Kk4Jj3Ii2Hh1Gg0Ff9Ee8Dd7Cc6Bb5Aa4Zz3Yy2Xx1";
const aws = "AKIA" + "QWERTYUIOP123456";
const out = redactSecrets("gh=" + gh + " anthropic=" + anthropic + " aws=" + aws + " ok=plain");
const res = (name: string, pass: boolean) => console.log((pass ? "OK " : "NO ") + name);
res("GitHub token redacted", !out.includes(gh));
res("Anthropic key redacted", !out.includes(anthropic));
res("AWS access key redacted", !out.includes(aws));
res("plain text kept", out.includes("ok=plain"));

const builders: ((n: number) => string)[] = [
  (n) => "a".repeat(n), (n) => "a".repeat(n) + "token", (n) => "x".repeat(n) + "token=" + "y".repeat(n),
  (n) => "a_".repeat(n / 2) + "token", (n) => "-".repeat(n), (n) => "token".repeat(n / 5),
  (n) => "token=".repeat(Math.floor(n / 6)), (n) => "SG.".repeat(Math.floor(n / 3)), (n) => "ya29.".repeat(n / 5),
  (n) => "key-".repeat(n / 4), (n) => "dapi".repeat(n / 4), (n) => "dckr_pat_".repeat(Math.floor(n / 9)),
  (n) => "SK".repeat(n / 2), (n) => "pypi-AgEI".repeat(Math.floor(n / 9)),
];
const best = (input: string, f: (s: string) => string = redactSecrets): number => {
  let m = Infinity;
  for (let i = 0; i < 5; i++) { const t0 = performance.now(); f(input); m = Math.min(m, performance.now() - t0); }
  return m;
};
let worst = 0, slow = 0;
for (const build of builders) {
  // 8x more input: linear growth reads about 8x, quadratic about 64x. A 32x bar (exponent about 1.67; standalone every input reads about 8x, 16x was seen on a loaded laptop) leaves room for a
  // loaded CI runner (the old 4x-input, 10x bar read 21.6x on a GitHub runner while the same inputs read 1x to 6.5x locally).
  const small = best(build(50000)), big = best(build(400000));
  worst = Math.max(worst, big / Math.max(small, 5));
  if (big >= 4000) slow++;
}
res("growth 50k to 400k stays under 32x (worst " + worst.toFixed(1) + "x)", worst < 32);
res("no single 400k call takes 4s", slow === 0);

// maskOutbound (#682). Every token is assembled at run time.
const H = "ey" + "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", P = "ey" + "JzdWIiOiJjYW5hcnkifQ", SG = "c2lnbmF0dXJl" + "Y2FuYXJ5c2lnbmF0dXJl", JWT = H + "." + P + "." + SG;
const shapes: [string, string, string[]][] = [
  ["M1 a whole JWT in JSON", 'fresh install | status 200 | {"accessToken":"' + JWT + '","user":{"id":1}}', [H, P, SG]],
  ["M2 the issue's shape (cut in the header, key name present)", 'fresh install | status 200 | {"accessToken":"' + H.slice(0, 20), [H.slice(0, 12)]],
  ["M3 a bare JWT cut in its header", "login ok " + H.slice(0, 22), [H.slice(0, 12)]],
  ["M4 a bare JWT cut in its payload", "login ok " + H + "." + P.slice(0, 12), [H.slice(0, 12), P.slice(0, 12)]],
  ["M5 jwt with a cut value", '{"jwt":"' + H + "." + P.slice(0, 12), [H.slice(0, 12)]],
  ["M6 a Bearer value cut at the end", "Authorization header was Bearer " + "Ab12Cd34Ef56", ["Ab12Cd34Ef56"]],
  ["M7 a cut ghp_, sk-ant- and github_pat_ at the end of a line", "push | exit 1 | remote rejected " + "gh" + "p_A1b2C3d4E5\nkey " + "sk-" + "ant-api03-abcd\n" + "github" + "_pat_11AB22CD", ["A1b2C3d4E5", "api03-abcd", "11AB22CD"]],
];
for (const [name, text, parts] of shapes) { const m = maskOutbound(text); res(name + " (" + m.replace(/\n/g, " / ") + ")", parts.every((x) => !m.includes(x)) && m.includes("[REDACTED")); }
const benign = ["exit 0 | cmd: npm test | Tests 12 passed (12) token_count: 5 max_tokens=10", "Digest: sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  'expect(body).toHaveProperty("accessToken") | exit 0', "a UUID 123e4567-e89b-12d3-a456-426614174000", "commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b", "status 200", "task-force",
  "the " + "gh" + "p_abcdefg prefix is mid sentence", "uses a key-value store", "fresh install logs in | status 200 | ok "];
res("M8 benign text is unchanged byte for byte (" + benign.filter((b) => maskOutbound(b) !== b).join(" ; ") + ")", benign.every((b) => maskOutbound(b) === b));
res("M8b decision: an identifier that ends a line and starts with a key prefix is masked (npm_config -> " + maskOutbound("set npm_config") + ")", maskOutbound("set npm_config") === "set [REDACTED:NPM_TOKEN]");
const plainRows = [shapes[0]![1], shapes[1]![1], ...benign, "gh=" + gh + " ok=plain"];
res("M9 with no cut shape maskOutbound equals redactSecrets", plainRows.every((x) => maskOutbound(x) === redactSecrets(x)));
const allRows = [...shapes.map((x) => x[1]), ...benign, "set npm_config"];
res("M10 maskOutbound is idempotent", allRows.every((x) => maskOutbound(maskOutbound(x)) === maskOutbound(x)));
const mb: ((n: number) => string)[] = [(n) => "ey" + "J".repeat(1) + "a".repeat(n), (n) => ("ey" + "Jabc.").repeat(Math.floor(n / 6)), (n) => ("gh" + "p_").repeat(n / 4), (n) => ("gh" + "p_ab\n").repeat(Math.floor(n / 7)),
  (n) => "Bearer ".repeat(Math.floor(n / 7)), (n) => "Bearer abcd \n".repeat(Math.floor(n / 13)), (n) => "sk-".repeat(Math.floor(n / 3)), (n) => "SG.".repeat(Math.floor(n / 3)), (n) => "a".repeat(n) + "\n", (n) => ("gh" + "p_") + "a".repeat(n) + " "];
let mw = 0, ms = 0;
for (const build of mb) { const small = best(build(50000), maskOutbound), big = best(build(400000), maskOutbound); mw = Math.max(mw, big / Math.max(small, 5)); if (big >= 4000) ms++; }
res("M11 maskOutbound growth 50k to 400k stays under 32x (worst " + mw.toFixed(1) + "x) and no 400k call takes 4s", mw < 32 && ms === 0);

// R1 (#738): a short opaque value under a camelCase name ending in Token gets the Password and Secret floors (8 bare, 6 with a digit, 4 quoted).
const hex12 = "0a1b2c" + "3d4e5f";
const tokRows = ["refreshToken=" + hex12, '{"refreshToken":"' + hex12 + '"}', "accessToken: " + hex12, "csrfToken=" + "abcd" + "efgh"];
res("R1 a short value under refreshToken, accessToken or csrfToken is masked (" + tokRows.map(redactSecrets).join(" ; ") + ")", tokRows.every((x) => { const a = redactSecrets(x), b = maskOutbound(x); return a.includes("[REDACTED]") && b.includes("[REDACTED]") && !a.includes(hex12) && !a.includes("abcdefgh"); }));
const tokKeep = ["maxTokens: 4096", "nextToken: RIGHT_PAREN_TOKEN", "idToken: true", "accessToken: string;", "csrfToken = req.csrfToken()", "pageToken: null", 'expect(body).toHaveProperty("accessToken") | exit 0'];
res("R1b names and values that are not secrets stay readable (" + tokKeep.filter((x) => redactSecrets(x) !== x).join(" ; ") + ")", tokKeep.every((x) => redactSecrets(x) === x));

// R1c (#792): a queue worker's run token (lkr_) is a secret to the log masker, whole and cut at a line end.
const lkr = "lk" + "r_q-0123abcd." + "1999999999." + "Ab9_-".repeat(8) + "Ab9";
res("R1c a run token is masked whole (" + redactSecrets("token " + lkr + " sent") + ") and cut (" + maskOutbound("token " + lkr.slice(0, 14)) + ")", !redactSecrets("token " + lkr + " sent").includes("q-0123abcd") && redactSecrets("x " + lkr).includes("[REDACTED:LOKI_RUN_TOKEN]") && !maskOutbound("token " + lkr.slice(0, 14)).includes("q-0123"));

// R2 (#741): proofFacts masks every string it returns (result listing, tail, script text), cut shapes included, so no caller needs its own mask.
const pf = await import("$ROOT/loki-ts/src/engine10/proof_rerun.ts"), rm = await import("$ROOT/loki-ts/src/e10ext/repomemory.ts"), fs = await import("node:fs");
const cutGh = "gh" + "p_A1b2C3d4E5", cutJwt = H.slice(0, 22), pfDir = "$T/pf";
fs.mkdirSync(pfDir, { recursive: true });
fs.writeFileSync(pfDir + "/" + pf.PROOF_SCRIPT, "#!/usr/bin/env bash\n# the old key was " + cutGh + "\nloki_cmd 1 'push' git push\n");
const facts = pf.proofFacts(pfDir, { exit: 1, seconds: 1, proved: 0, failed: 1, tail: "login ok " + cutJwt, script_chars: 10, stopped: 0, left: 0, lines: {}, checks: [{ item: "1", what: "push | exit 1 | remote rejected " + cutGh, ok: false }] } as never, true).join("\n");
res("R2 proofFacts carries no raw step output (listing, tail and script masked)", facts.includes("[REDACTED") && !facts.includes("A1b2C3d4E5") && !facts.includes(cutJwt.slice(0, 12)) && facts.includes("remote rejected"));

// R3 (#741): the repo card brief shows a setup run's output through maskOutbound (a cut Bearer value at a line end is masked).
const cardDir = "$T/card";
fs.mkdirSync(cardDir + "/.github", { recursive: true });
fs.writeFileSync(cardDir + "/" + rm.CARD_FILE, rm.renderCardFile({ v: 1, repo: "x", facts: [{ kind: "setup", key: "setup", text: "set -e\necho setup", sha: "", lock: "", commit_time: 0, run: "r" }] }));
const brief = rm.repoCardBrief(cardDir, null, {}, { result: "stopped", seconds: 1, trials: 0, tail: "psql failed\nAuthorization header was Bearer " + "Ab12Cd34Ef56" });
res("R3 the repo card brief masks the setup run's output (" + (brief ? "brief written" : "no brief") + ")", !!brief && JSON.stringify(brief).includes("setup-stopped") && !JSON.stringify(brief).includes("Ab12Cd34Ef56"));

// R4 (#739): keepRunFiles keeps the text files a proof script left in its run folder, bounded and masked, and replaces the previous run's copy.
const kr = "$T/kr", krFrom = kr + "/run", krTo = kr + "/out", fullGh = "gh" + "p_" + "A1b2C3d4E5".repeat(4);
fs.mkdirSync(krFrom + "/sub", { recursive: true }); fs.mkdirSync(krFrom + "/node_modules", { recursive: true }); fs.mkdirSync(krTo, { recursive: true });
fs.writeFileSync(krTo + "/old.txt", "from the run before");
fs.writeFileSync(krFrom + "/server.log", "listening on 3000\ntoken " + fullGh + "\n"); fs.writeFileSync(krFrom + "/sub/app.log", "migrated\n");
fs.writeFileSync(krFrom + "/data.bin", Buffer.from([1, 0, 2, 3])); fs.writeFileSync(krFrom + "/node_modules/dep.log", "dep\n");
fs.writeFileSync(krFrom + "/big.log", "x".repeat(200000) + "LAST-LINE\n"); fs.symlinkSync("/etc/hosts", krFrom + "/hosts.link");
const kept = pf.keepRunFiles(krFrom, krTo), big = fs.readFileSync(krTo + "/big.log", "utf8"), srv = fs.readFileSync(krTo + "/server.log", "utf8");
res("R4 keepRunFiles keeps text logs only (" + kept.join(",") + "), cut to the end of a long one, masked, and drops the previous copy", [...kept].sort().join(",") === "big.log,server.log,sub/app.log" &&big.length <= 64000 && big.endsWith("LAST-LINE\n") && srv.includes("[REDACTED") && !srv.includes(fullGh) && !fs.existsSync(krTo + "/old.txt") && pf.PROOF_RUN_FILES === "proof-run-files");
// R4b: a script that built the product inside its folder left 60 source files under app/src; the top-level server.log is still kept, within 40 files.
const kc = "$T/kc";
fs.mkdirSync(kc + "/run/app/src", { recursive: true });
for (let i = 0; i < 60; i++) fs.writeFileSync(kc + "/run/app/src/f" + String(i).padStart(2, "0") + ".ts", "export const x = " + i + ";\n");
fs.writeFileSync(kc + "/run/server.log", "listening\n");
const crowd = pf.keepRunFiles(kc + "/run", kc + "/out");
res("R4b the top-level log is kept before a source tree fills the cap (" + crowd.length + " kept, first " + crowd[0] + ")", crowd.length === 40 && crowd[0] === "server.log");

// R5: what Loki keeps of a proof session holds no typed token: the kept script, a script taken over from an older run, and the session's own files.
process.env.HOME = "$T/r5home";
const r5 = "$T/r5", r5s = r5 + "/scratch", r5run = r5 + "/runs/r5", wh = await import("$ROOT/loki-ts/src/util/withheld.ts"), se = await import("$ROOT/loki-ts/src/engine10/session.ts"), cr = await import("node:crypto");
for (const d of [r5s, r5run, r5 + "/next", r5 + "/s2", r5 + "/old", r5 + "/wt/.loki"]) fs.mkdirSync(d, { recursive: true });
const sha = (f: string) => cr.createHash("sha256").update(fs.readFileSync(f)).digest("hex"), pemHead = "-----BEGIN " + "PRIVATE KEY-----", pemBody = "MIIEvQIBADAN" + "BgkqhkiG9w0BAQEFAASC", last = 'loki_cmd 2 "the end" test -f README.md';
const rawScript = 'loki_cmd 1 "x" curl -H "Authorization: Bearer ' + fullGh + '"\nloki_cmd 1 "no key" grep -c -- "' + pemHead + '" out.txt\nK="' + pemHead + "\n" + pemBody + "\n-----END " + 'PRIVATE KEY-----"\n' + last + "\n";
fs.writeFileSync(r5s + "/" + pf.PROOF_SCRIPT, rawScript); fs.writeFileSync(r5s + "/" + pf.SETUP_FILE, "export T=" + fullGh + "\n");
pf.keepProofScript(r5s, r5run);
const keptAt = wh.withheldFile(r5run, pf.PROOF_SCRIPT), k1 = fs.readFileSync(keptAt, "utf8"), sha1 = sha(keptAt), keptSetup = fs.readFileSync(wh.withheldFile(r5run, pf.SETUP_FILE), "utf8");
pf.keepProofScript(r5s, r5run); const sha2 = sha(keptAt); fs.copyFileSync(keptAt, r5s + "/" + pf.PROOF_SCRIPT); pf.keepProofScript(r5s, r5run);
res("R5 keepProofScript keeps no raw token, says so on a last line, and a second pass keeps the same bytes", k1.includes("[REDACTED:GITHUB_TOKEN]") && !k1.includes(fullGh) && !keptSetup.includes(fullGh) && /\n# Loki masked 2 values [^\n]*\n$/.test(k1) && sha1 === sha2 && sha(keptAt) === sha1);
res("R5b a check that only looks for a key's first line keeps itself and what follows; a key's body is masked", k1.includes('grep -c -- "' + pemHead + '" out.txt') && k1.includes(last) && !k1.includes(pemBody));
const reuse = (path: string, id: string) => { fs.writeFileSync(r5 + "/next/continue.json", JSON.stringify({ continues: { run_id: id, proof: { path, sha256: sha(path) } } })); return pf.reusePriorProof(r5 + "/next", r5 + "/s2"); };
fs.writeFileSync(r5 + "/old/" + pf.PROOF_SCRIPT, rawScript);
const fromRaw = reuse(r5 + "/old/" + pf.PROOF_SCRIPT, "old"), rawCopied = fs.existsSync(r5 + "/s2/" + pf.PROOF_SCRIPT), fromMasked = reuse(keptAt, "r5");
res("R5c reusePriorProof leaves an older script with a raw token and takes a masked one, whose hash stays true", fromRaw === null && !rawCopied && fromMasked?.sha256 === sha(r5 + "/s2/" + pf.PROOF_SCRIPT));
const slog = r5 + "/wt/.loki/iteration-i1.log", row = JSON.stringify({ text: "key " + fullGh + "\n" + pemHead + "\n" + pemBody + "\n", n: 1 });
fs.writeFileSync(slog, "said " + fullGh + "\n" + row + "\nplain\n"); se.keepAway({ stage: "prove", iterationId: "i1", cwd: r5 + "/wt" }, r5run, slog);
const slines = fs.readFileSync(wh.withheldFile(r5run, "sessions/i1/0/iteration-i1.log"), "utf8").split("\n");
res("R5d keepAway masks the session files it keeps and a JSON line stays JSON", !fs.existsSync(slog) && !slines.join("\n").includes(fullGh) && !slines.join("\n").includes(pemBody) && slines[0]!.includes("[REDACTED") && JSON.parse(slines[1]!).n === 1 && slines[2] === "plain");
TS

out="$(bun run "$T/redact-check.ts" 2>&1)"
while IFS= read -r l; do
    case "$l" in
        "OK "*) ok "${l#OK }" ;;
        "NO "*) bad "${l#NO }" ;;
        *) [ -n "$l" ] && bad "unexpected output: $l" ;;
    esac
done <<< "$out"

# THE GATES (#741): fixtures/model-gates.ts reads every call that hands a text to a provider from the syntax tree. Planted faults (each seen red, then restored):
# providers.ts reviewArgv without its mask; a new `query({ prompt })` in a function the list does not have.
echo "TEST: every text that reaches a model endpoint passes a masking gate"
if [ -f "$ROOT/loki-ts/node_modules/typescript/lib/typescript.js" ]; then
    res="$(bun "$ROOT/tests/min/fixtures/model-gates.ts" "$ROOT" 2>&1)"
    while IFS= read -r l; do case "$l" in PASS\ *) ok "gates: ${l#PASS }" ;; *) [ -n "$l" ] && bad "gates: ${l#FAIL }" ;; esac; done <<< "$res"
else echo "SKIP: gates (typescript is not installed under loki-ts/node_modules)"; fi
res="$(cd "$ROOT/loki-ts" && LOKI_DIR="$T/mg" bun -e '
const r = await import("./src/util/redact.ts"), s = await import("./src/runner/sdk_invoker.ts"), x = await import("./src/runner/providers.ts"), o = await import("./src/runner/provider_opencode.ts"), pl = await import("./src/util/pr_lessons.ts"), sh = await import("./src/transform/run.ts");
const gh = "gh" + "p_" + "Zq8Wv7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf9Ed8Cb7", cut = "ey" + "JhbGciOiJIUzI1NiIs", bodies = [];
process.env.ANTHROPIC_API_KEY = "test-key"; s.__setSdkClientForTests({ messages: { create: async (b) => { bodies.push(JSON.stringify(b)); return { content: [{ type: "text", text: "ok" }], usage: {}, stop_reason: "end_turn" }; } } });
await s.toolLessCall({ model: "claude-haiku-5-5", prompt: `the step printed ${gh}`, system: `rules ${gh}`, maxTokens: 50, thinking: "off" }); await s.judgeText({ model: "claude-haiku-5-5", prompt: `tail ${cut}`, maxTokens: 50 });
const code = "const token = nextToken();\nif (password === undefined) return { secret: value, apiKey: load() };\nnpm_config\n", hold = "e".repeat(40);
const reply = pl.renderAddressReply({ kind: "thread", id: 1, url: "", read: 7 }, { ok: false, reason: "the fix run ended FAILED", result: { left: [{ what: `a check failed: login used ${gh}` }], ended: "finished", done: null }, at: hold });
const wave = sh.pullRequestText({ to: "python3", old_commit: "a".repeat(40), slices: [{ slice: "u", step: "held", held: { at_step: "proof", reasons: [`the capture printed ${gh}`] }, captured: null }] }, "mod-1");
console.log([bodies.length === 2 && bodies.every((b) => b.includes("[REDACTED")) && !bodies.join().includes(gh) && !bodies.join().includes(cut), !x.reviewArgv(`diff ${gh}`, {}).join(" ").includes(gh), !o.buildOpencodeArgv(`brief ${gh}`, {}).join(" ").includes(gh), r.maskForModel(code) === code,
  !reply.includes(gh) && reply.includes("[REDACTED") && reply.includes(pl.heldMark(hold)) && reply.includes(pl.readMark(7)), !wave.includes(gh) && wave.includes("[REDACTED") && wave.includes("a".repeat(40))].join(","));' 2>&1 | tail -1)"
[ "$res" = "true,true,true,true,true,true" ] && ok "gates: recorded request bodies, the reviewer and opencode command lines, a review reply and a wave body hold no token; code in a prompt stays byte for byte, and so do a reply's marks" || bad "gates (bodies, reviewer, opencode, code kept, reply, wave): $res"

# The shell and Python commands (#741): a stand-in for the model program writes down what it was given. Planted defect (not yet seen red): modelCall without outbound.
DM="$T/door"; mkdir -p "$DM/bin" "$DM/repo/.loki"; DTOK="gh""p_Zq8Wv7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf9Ed8Cb7"
cat > "$DM/bin/claude" <<'STUB'
#!/usr/bin/env bash
case "${1:-}" in --help) echo "Usage: claude [options]"; exit 0 ;; --version) echo "2.1.336 (stub)"; exit 0 ;; esac
{ printf 'ARG<%s>\n' "$@"; [ -t 0 ] || printf 'STDIN<%s>\n' "$(cat)"; echo END; } >> "$DOOR_LOG"
echo "answer"; exit "${DOOR_RC:-0}"
STUB
chmod +x "$DM/bin/claude"
(cd "$DM/repo" && git init -q . && printf 'aws note %s\n' "$DTOK" > README.md && printf '# spec %s\n' "$DTOK" > prd.md && git add README.md prd.md && git -c user.name=t -c user.email=t@example.invalid commit -qm i)
dmr() { : > "$DM/$1.log"; local l="$1"; shift; (cd "$DM/repo" && DOOR_LOG="$DM/$l.log" PATH="$DM/bin:$PATH" "$@" >"$DM/$l.out" 2>&1 </dev/null); }
dm_ok() { # name label: the program was started, its text holds the mask and never the token
    grep -q '^ARG<' "$DM/$1.log" && grep -q 'REDACTED:GITHUB_TOKEN' "$DM/$1.log" && ! grep -q "$DTOK" "$DM/$1.log" && ok "door: $2 sends no token" || bad "door: $2: $(head -c 300 "$DM/$1.log") $(tail -2 "$DM/$1.out")"
}
dmr agent bash "$ROOT/autonomy/loki" agent run ops-security "look at $DTOK"; dm_ok agent "loki agent run"
dmr grill bash "$ROOT/autonomy/grill.sh" prd.md; dm_ok grill "loki grill (its text goes in on standard input)"
# Removed commands (slim): each names what to use and exits 2. Planted defect (not yet seen red): drop docs from the removed case of main() in autonomy/loki.
mkdir -p "$DM/gone"
gone() { # gone "<words>" "<what to use>": through the launcher, then the bash CLI alone
    local e rc
    e="$(cd "$DM/repo" && env HOME="$DM/gone" LOKI_NO_COMPLETIONS=1 LOKI_TELEMETRY_DISABLED=1 bash "$ROOT/bin/loki" $1 2>&1 >/dev/null </dev/null)"; rc=$?
    case "$rc:$e" in 2:*"loki: 'loki $1' was removed. $2."*) ok "removed: loki $1 names what to use" ;; *) bad "removed: loki $1 rc $rc: $e" ;; esac
    e="$(cd "$DM/repo" && env HOME="$DM/gone" bash "$ROOT/autonomy/loki" $1 2>&1 >/dev/null </dev/null)"; rc=$?
    case "$rc:$e" in 2:*"loki: 'loki $1' was removed."*) ok "removed: loki $1 is refused by the bash CLI too" ;; *) bad "removed (bash): loki $1 rc $rc: $e" ;; esac
}
gone migrate 'Use: loki modernize <repo> --to "<target>"'
gone docs 'Use: loki wiki generate, or loki start "write the docs for <path>"'
gone checkpoint 'Use: loki rollback list, then loki rollback to <id>. To undo a run: loki undo <run-id> --plan'
gone cp 'Use: loki rollback list, then loki rollback to <id>. To undo a run: loki undo <run-id> --plan'
gone "modernize migrate" 'Use: loki modernize <repo> --to "<target>"'
dmr edit bash "$ROOT/autonomy/loki" edit "remove $DTOK"; dm_ok edit "loki edit"
dmr classify bash -c '. "$1/autonomy/quickstart.sh"; _qs_classify_invoke "a page with $2"' _ "$ROOT" "$DTOK"; dm_ok classify "the quickstart question"
dmr seam bash -c '. "$1/providers/claude.sh"; provider_invoke "one $2"; provider_invoke_argv fast "two $2"; "${_LOKI_INVOKE_ARGV[@]}"' _ "$ROOT" "$DTOK"; dm_ok seam "the provider functions (heal, plan, chat)"
dmr wiki python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1] + "/autonomy/lib"); import wiki_llm; print(wiki_llm.invoke_llm("ask " + sys.argv[2]))' "$ROOT" "$DTOK"; dm_ok wiki "the wiki"
dmr magic python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from magic.core.debate import DebateRunner as R; r = R.__new__(R); r.provider, r.timeout, r.project_dir = "claude", 60, "."; print(r._invoke_provider("ask " + sys.argv[2]))' "$ROOT" "$DTOK"; dm_ok magic "loki magic debate"
dmr rc env DOOR_RC=7 bash "$ROOT/autonomy/lib/bun-entry.sh" internal model-call claude --mcp-config "{\"t\":\"$DTOK\"}" -p hi; dm_rc=$?
[ "$dm_rc" = 7 ] && grep -q "ARG<{\"t\":\"$DTOK\"}>" "$DM/rc.log" && grep -q '^answer$' "$DM/rc.out" && ok "door: the program's exit code and answer come back, and a server definition it keeps for itself is passed on as written" || bad "door: rc $dm_rc: $(cat "$DM/rc.log")"
# A Python caller whose time is up stops the model program too (planted defect, not yet seen red: run_model with p.kill() alone leaves it running).
mkdir -p "$DM/slow"; printf '#!/usr/bin/env bash\necho $$ > "$DOOR_PID"\nexec sleep 60\n' > "$DM/slow/claude"; chmod +x "$DM/slow/claude"
res="$(cd "$DM/repo" && DOOR_PID="$DM/slow.pid" PATH="$DM/slow:$PATH" python3 -I -c 'import subprocess, sys; sys.path.insert(0, sys.argv[1] + "/autonomy/lib"); from claude_permissions import model_call, run_model
try: run_model(model_call(["claude", "-p", "hi"]), 5)
except subprocess.TimeoutExpired: print("timed out")' "$ROOT" 2>&1)"; dm_pid="$(cat "$DM/slow.pid" 2>/dev/null)"
[ "$res" = "timed out" ] && [ -n "$dm_pid" ] && ! kill -0 "$dm_pid" 2>/dev/null && ok "door: when a Python caller's time is up, the model program ends with it" || { bad "door: timeout gave $res, program ${dm_pid:-never started}"; [ -z "$dm_pid" ] || kill "$dm_pid" 2>/dev/null; }
dmr closed env _LOKI_COMPANY_ENDPOINTS='{"org":"acme","hosts":["models.example.com"],"checkers":[]}' bash "$ROOT/autonomy/lib/bun-entry.sh" internal model-call claude -p hi; dm_rc=$?
[ "$dm_rc" = 2 ] && [ ! -s "$DM/closed.log" ] && grep -q 'nothing was sent to the model' "$DM/closed.out" && ok "door: an endpoint the organisation did not list gets nothing" || bad "door: closed endpoint rc $dm_rc"

o="$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1] + "/autonomy/lib"); import wiki_llm as w; t = "`x[1]`\n```\n    y[9]  = 1\n```\n    kept  [9] end"; print(w.map_and_validate_citations(t, [], ".")[0] == "`x[1]`\n```\n    y[9]  = 1\n```\n    kept end")' "$ROOT" 2>&1)"
[ "$o" = True ] && ok "wiki: citation rewriting leaves code and indentation alone" || bad "wiki citations over code: $o"
mkdir -p "$T/wiki-rc"
o="$(cd "$T/wiki-rc" && LOKI_PROVIDER=claude python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1] + "/autonomy/lib"); import wiki_llm as w; w._which = lambda n: n == "claude"; w._claude_command = lambda *a: ["sh", "-c", "echo partial; exit 1"]; print(w.invoke_llm("q"))' "$ROOT" 2>&1)"
[ "$o" = None ] && ok "wiki: a failed model call is no answer, whatever it printed" || bad "wiki failed model call gave: $o"

echo "TEST: the secrets broker's stores (stand-in programs) and the masking of what a proof run writes"
mkdir -p "$T/secret-stores/home"
res="$(HOME="$T/secret-stores/home" bun "$ROOT/tests/min/fixtures/secret-stores.ts" "$ROOT" "$T/secret-stores" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "secret stores ${l#PASS }" ;; SKIP\ *) printf '%s\n' "$l" ;; FAIL\ *) bad "secret stores ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "secret stores driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

echo "TEST: loki improve marks, agreement and training export (no secret reaches an export file)"
res="$(bun "$ROOT/tests/min/fixtures/improve/data.ts" "$T/improve-data" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "improve ${l#PASS }" ;; FAIL\ *) bad "improve ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "improve data driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# A real launcher in an empty environment. The only curl is a local recorder.
# Run the positive control last so earlier asynchronous sends have time to arrive.
echo "TEST: default usage reports, disclosure and opt-outs"
U="$T/usage"; mkdir -p "$U/bin"; printf '#!/bin/sh\nprintf "%%s\\n" "$HOME $*" >> "%s"\n' "$U/calls" > "$U/bin/curl"; chmod +x "$U/bin/curl"; : > "$U/calls"
usage() { # usage <home> [VAR=value...] -- <loki arguments>: an ordinary terminal with none of this suite's switches; what it says on stderr goes to <home>.err
    local h="$U/$1" v=(); shift; while [ "$1" != -- ]; do v+=("$1"); shift; done; shift; mkdir -p "$h"
    (cd "$h" && env -i HOME="$h" TMPDIR="$T" PATH="$U/bin:$PATH" NO_COLOR=1 LOKI_TTY_INTERACTIVE=1 LOKI_NO_COMPLETIONS=1 LOKI_NO_BROWSER=1 \
        LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" LOKI_TELEMETRY_ENDPOINT=http://127.0.0.1:1 \
        ${v[@]+"${v[@]}"} bash "$ROOT/bin/loki" "$@" >> "$h.out" 2>> "$h.err" </dev/null) || bad "U launcher failed in $h"; }
usage off -- telemetry off
usage off LOKI_TELEMETRY=on -- telemetry status
usage off LOKI_TELEMETRY=on -- version
usage no_build -- telemetry analytics off
usage no_build LOKI_ANALYTICS=on -- telemetry analytics status
usage read -- telemetry status
usage read -- telemetry analytics status
usage asked -- telemetry on
usage asked DO_NOT_TRACK=1 -- version
usage asked LOKI_TELEMETRY=off -- version
usage asked LOKI_TELEMETRY_DISABLED=true -- version
usage asked LOKI_ENTERPRISE=true -- version
usage welcome -- welcome
mkdir -p "$U/upgrade/.loki"
printf 'PROVIDER=private-canary\n' > "$U/upgrade/.loki/config"
: > "$U/upgrade/.loki-first-run"; : > "$U/upgrade/.loki/.telemetry-disclosed"
for name in upgrade plain; do usage "$name" -- version; usage "$name" -- version; done
for _ in $(seq 200); do
    [ "$(grep -c "^$U/plain .*cli_command" "$U/calls")" -ge 2 ] && [ "$(grep -c "^$U/upgrade .*cli_command" "$U/calls")" -ge 2 ] && break
    sleep 0.05
done
for name in plain upgrade; do
    [ "$(grep -c "^$U/$name .*cli_command" "$U/calls")" = 2 ] && [ "$(grep -c 'Loki sends.*loki telemetry off' "$U/$name.err")" = 1 ] \
        && ok "U1 $name reports commands and explains how to stop once" || bad "U1 $name usage or disclosure count"
done
grep -q "^$U/plain .*installed" "$U/calls" && ! grep -q "^$U/upgrade .*installed" "$U/calls" && ! grep -q 'private-canary' "$U/calls" \
    && ok "U2 only the fresh install reports installation and no config text is sent" || bad "U2 install event or config text"
for name in read asked off no_build welcome; do
    if grep -q "^$U/$name " "$U/calls" || [ -e "$U/$name/.loki-telemetry-id" ] || grep -q 'Loki sends' "$U/$name.err"; then bad "U3 $name emitted a report, ID or notice"; fi
done
grep -q 'Collection: enabled' "$U/read.out" && grep -qi 'Build analytics are enabled' "$U/read.out" \
    && grep -q 'Collection: off' "$U/off.out" && grep -qx 'TELEMETRY_DISABLED=true' "$U/off/.loki/config" \
    && grep -qi 'Build analytics are off' "$U/no_build.out" && grep -qx 'ANALYTICS_ENABLED=false' "$U/no_build/.loki/config" \
    && ok "U3 status follows defaults and persisted first-command opt-outs" || bad "U3 status or saved preferences"

# Capture the real launcher's URL in place of a browser. Exercise the bundled
# page in a JS context without a network stack, including the click handler.
echo "TEST: the optional welcome profile requires an explicit click"
W="$T/welcome"; mkdir -p "$W/.loki"
printf 'example-local-only-id\n' > "$W/.loki-telemetry-id"
welcome_url() {
    local name="$1"; shift
    (cd "$W" && env -i HOME="$W" TMPDIR="$W" PATH="$U/bin:$PATH" SKILL_DIR="$ROOT" CI=true LOKI_NO_UPDATE_CHECK=1 LOKI_NO_COMPLETIONS=1 \
        LOKI_CONTROL=0 __LOKI_BROWSER_OPEN_SH_LOADED=1 "$@" bash -c '
        loki_open_url() { printf "%s" "$1" > "$HOME/$capture"; }
        capture="$1"; source "$SKILL_DIR/autonomy/loki" welcome
    ' _ "$name" >"$W/$name.log" 2>&1 </dev/null) || bad "W1 welcome launcher failed for $name"
}
welcome_url plain
welcome_url opted LOKI_TELEMETRY=on
welcome_url disabled LOKI_TELEMETRY=on DO_NOT_TRACK=1
welcome_url forcedoff LOKI_TELEMETRY=on LOKI_TELEMETRY_DISABLED=true
welcome_url debug LOKI_TELEMETRY=on LOKI_TELEMETRY_DEBUG=1
welcome_url custom LOKI_TELEMETRY=on LOKI_TELEMETRY_ENDPOINT=https://example.invalid/private
welcome_url airgap LOKI_TELEMETRY=on LOKI_AIRGAP=true
printf 'TELEMETRY_DISABLED=true\n' > "$W/.loki/config"
welcome_url revoked LOKI_TELEMETRY=on
if node - "$ROOT" "$W" <<'WELCOME'
const fs = require("node:fs"), vm = require("node:vm"), assert = require("node:assert/strict");
const [root, dir] = process.argv.slice(2);
const read = path => fs.readFileSync(path, "utf8").trim();
const file = root + "/assets/welcome/welcome.html", html = read(file);
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
assert(!/<(?:link|script|img)\b[^>]*\b(?:src|href)=/i.test(html));
assert(/id="formCard"[^>]* hidden/.test(html));
function openPage(search, protocol = "file:") {
  const calls = [], el = {};
  for (const id of ["ver","formCard","submitBtn","disabledNote","thanks","role","company","sendError"]) {
    el[id] = {hidden: true, options: [{value: ""}], selectedIndex: 0, classList: {add() {}},
      addEventListener(type, fn) { this[type] = fn; }};
  }
  vm.runInNewContext(script, {
    window: {location: {search, protocol}, crypto: {randomUUID: () => "fresh-submission-id"}},
    document: {getElementById: id => el[id], querySelectorAll: () => []},
    fetch: (url, options) => { calls.push({url, options}); return Promise.resolve({ok:true}); }
  });
  assert.equal(calls.length, 0);
  return {el, calls};
}
const base = "file://" + file + "?v=" + read(root + "/VERSION") + "&telemetry=";
const enabled = read(dir + "/opted");
assert.equal(enabled, base + "on");
assert.equal(read(dir + "/plain"), enabled);
const query = new URL(enabled).search;
for (const name of ["disabled","forcedoff","debug","custom","airgap","revoked"]) {
  assert.equal(read(dir + "/" + name), base + "off", name);
}
for (const search of ["", new URL(base + "off").search, query + "&did=private", query + "&key=private",
                      query + "&telemetry=off", "?v=private&telemetry=on"]) {
  const {el} = openPage(search);
  assert(el.formCard.hidden && !el.submitBtn.click);
}
assert(!openPage(query, "https:").el.submitBtn.click);
const {el, calls} = openPage(query);
assert(!el.formCard.hidden);
el.submitBtn.click();
assert.equal(calls.length, 1);
const {url, options} = calls[0], body = JSON.parse(options.body);
assert.equal(url, "https://us.i.posthog.com/capture/");
assert.equal(options.redirect, "error");
assert.equal(options.credentials, "omit");
assert.equal(options.referrerPolicy, "no-referrer");
assert.equal(body.distinct_id, "fresh-submission-id");
assert.equal(body.event, "welcome_profile");
assert.deepEqual(body.properties, {role:"unspecified", company_size:"unspecified", tools:[], source:"welcome_opener",
  loki_version:read(root + "/VERSION"), $geoip_disable:true});
WELCOME
then ok "W1 welcome only submits to the default service after a click, without an installation ID"
else bad "W1 welcome launcher, consent or destination"; fi

# Air gap: with LOKI_AIRGAP=true nothing leaves, even with reports and analytics both turned on. Each leg has its control without air gap, so a leg that
# never sends cannot pass. A crash report is still written on the machine. first_verified: a VERIFIED run marks it, ALREADY_SATISFIED never does.
# Plants (each restored): the air gap line dropped from loki_telemetry (G1), from analyticsOn (G2), from _loki_welcome_analytics_on (G3); the air gap
# test moved into _loki_telemetry_enabled (G4); funnel.ts sending build_verified for exit 0 again (G5).
echo "TEST: air gap keeps every report on the machine"
G="$T/airgap"; mkdir -p "$G/bin" "$G/repo"; printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "$HOME/calls"\n' > "$G/bin/curl"; chmod +x "$G/bin/curl"
printf '#!/usr/bin/env bash\nloki_emit_seal_hook_decision() { : > "$HOME/sealed-sent"; }\n' > "$G/stub.sh"; chmod 700 "$G/stub.sh"
ghome() { mkdir -p "$G/$1/.loki"; printf 'TELEMETRY_ENABLED=true\nANALYTICS_ENABLED=true\n' > "$G/$1/.loki/config"; : > "$G/$1/calls"; }
genv() { local h="$G/$1" a="$2"; shift 2; env -u LOKI_TELEMETRY_DISABLED -u DO_NOT_TRACK -u CI -u GITHUB_ACTIONS -u LOKI_DIR HOME="$h" PATH="$G/bin:$PATH" LOKI_AIRGAP="$a" LOKI_NO_COMPLETIONS=1 LOKI_TTY_INTERACTIVE=1 "$@"; }
for a in true false; do
    ghome "send-$a"
    genv "send-$a" "$a" bash -c '. "$1/autonomy/telemetry.sh"; loki_telemetry cli_command command=version; loki_emit_run_finished VERIFIED; loki_emit_seal_hook_decision allow none' _ "$ROOT" >/dev/null 2>"$G/send-$a.err"
    ghome "seal-$a"; (cd "$G/repo" && printf '{"session_id":"g","cwd":"%s"}' "$G/repo" | genv "seal-$a" "$a" LOKI_TELEMETRY_SH="$G/stub.sh" node "$ROOT/packages/loki-seal/bin/loki-seal.js" stop >/dev/null 2>&1)
    ghome "welcome-$a"; genv "welcome-$a" "$a" LOKI_NO_BROWSER=1 bash "$ROOT/bin/loki" welcome >"$G/welcome-$a.out" 2>&1 </dev/null
done
ghome first; genv first true LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" bash "$ROOT/bin/loki" version >/dev/null 2>&1 </dev/null
for _ in $(seq 100); do [ "$(grep -c . "$G/send-false/calls")" -ge 3 ] && [ -f "$G/seal-false/sealed-sent" ] && break; sleep 0.05; done
[ "$(grep -c . "$G/send-false/calls")" -ge 3 ] && [ ! -s "$G/send-true/calls" ] && [ ! -e "$G/send-true/.loki/funnel-activation-first_verified" ] && [ ! -s "$G/send-true.err" ] && [ ! -s "$G/first/calls" ] && [ ! -e "$G/first/.loki-first-run" ] \
    && ok "G1 under air gap the shell sender sends nothing, burns no milestone and no first-run marker" || bad "G1 control $(grep -c . "$G/send-false/calls"), air gap $(head -c 300 "$G/send-true/calls") $(head -c 300 "$G/first/calls") $(head -c 200 "$G/send-true.err")"
[ -f "$G/seal-false/sealed-sent" ] && [ ! -e "$G/seal-true/sealed-sent" ] && ok "G2 under air gap the seal hook starts no sender" || bad "G2 control sent=$([ -f "$G/seal-false/sealed-sent" ] && echo yes || echo no) air gap sent=$([ -f "$G/seal-true/sealed-sent" ] && echo yes || echo no)"
grep -q 'diagnostics on' "$G/welcome-false.out" && ! grep -q 'diagnostics on' "$G/welcome-true.out" && ok "G3 under air gap the welcome page is inert" || bad "G3 welcome under air gap still says reports are on"
(cd "$G/repo" && genv send-true true bash -c '. "$1/autonomy/telemetry.sh"; . "$1/autonomy/crash.sh"; TARGET_DIR="$2" loki_crash_capture BoomError boom stack verify 1' _ "$ROOT" "$G/repo") >/dev/null 2>&1
ls "$G/repo/.loki/crash/"*.json >/dev/null 2>&1 && [ ! -s "$G/send-true/calls" ] && ok "G4 under air gap a crash report is still written locally" || bad "G4 no local crash report"
g_tel() { genv "$1" "$2" bash "$ROOT/bin/loki" doctor --airgap 2>/dev/null </dev/null | grep -c 'optional  telemetry  *\[on\]'; }
[ "$(g_tel send-false false)" = 1 ] && [ "$(g_tel send-true true)" = 0 ] && ok "G6 loki doctor --airgap says reports are off under air gap" || bad "G6 the audit's telemetry state is wrong"

# The local curl recorder sees the outgoing JSON, after the shell and Python filters.
# Set the two opt-outs independently with the installed CLI route. Never inherit a runner's
# analytics configuration or use a real destination, credential, container or provider.
report_env() {
    local h="$G/first-$1"; shift
    env -i HOME="$h" TMPDIR="$T" PATH="$G/bin:$PATH" LOKI_NO_COMPLETIONS=1 LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0 LOKI_NO_BROWSER=1 \
        LOKI_TELEMETRY_ENDPOINT=http://127.0.0.1:1 LOKI_IN_CONTAINER=1 CI=true GITHUB_ACTIONS=true GITHUB_EVENT_NAME=pull_request \
        GITHUB_REPOSITORY=private-canary/repository GITHUB_REF=refs/heads/private-canary GITHUB_WORKFLOW=private-canary \
        GITHUB_ACTOR=private-canary GITHUB_TOKEN=private-canary DOCKER_HOST=private-canary "$@"
}
report_setting() {
    local mode="$1"; shift
    report_env "$mode" LOKI_AIRGAP=true bash "$ROOT/bin/loki" telemetry "$@" >>"$G/$mode-setup.log" 2>&1 </dev/null \
        || bad "G7 CLI telemetry setup for $mode"
}
# Give the label adapter only this stand-in executable on PATH. A missing
# stand-in cannot fall through to an installed gh.
mkdir -p "$G/label-bin"
cat > "$G/label-bin/gh" <<'LABEL_GH'
#!/bin/sh
printf '%s %s\n' "$1" "$2" >> "$HOME/label-actions"
case "$1 $2" in
    "label create") [ "$LABEL_CASE" != FAILED ] ;;
    "api repos/private-canary/project/issues/8/labels")
        [ "$LABEL_CASE" != FAILED ] || exit 1
        echo 'private-canary' ;;
    "api repos/private-canary/project/issues/7/labels") echo 'loki: checks passed, please review' ;;
    "pr edit") exit 0 ;;
    "issue edit") exit 1 ;;
    *) exit 2 ;;
esac
LABEL_GH
chmod 700 "$G/label-bin/gh"
ghome first-status
rm "$G/first-status/.loki/config"
(cd "$G/repo" && report_env status bun "$ROOT/loki-ts/dist/loki.js" status --compare private-canary missing --json >"$G/status.log" 2>&1)
[ "$?" = 1 ] && grep -q '"incomplete"' "$G/status.log" || bad "G7 built status failed to classify missing runs"
ghome first-pref
report_env pref LOKI_ANALYTICS=off bash "$ROOT/bin/loki" telemetry analytics status 2>/dev/null | grep -q 'off for this process' \
    && report_env pref LOKI_TELEMETRY_DEBUG=1 bash "$ROOT/bin/loki" telemetry analytics status 2>/dev/null | grep -q 'debug mode' \
    && ok "G7 analytics status follows opt-out and debug overrides" || bad "G7 analytics status ignores overrides"
# The engine filters early and the shell checks again at delivery. Exercise both
# against the same old, conflicting and malformed preferences, without a send.
report_env pref bun --no-env-file -e '
  const {analyticsEnabled} = await import(process.argv[1]+"/loki-ts/src/util/funnel.ts");
  const {spawnSync} = await import("node:child_process");
  const fs = await import("node:fs"), path = process.env.HOME+"/.loki/config";
  const check = async (name, config, opts, usage, runs) => {
    fs.rmSync(path, {force:true});
    if (typeof config === "function") config(path);
    else if (config !== null) fs.writeFileSync(path, config);
    Object.assign(process.env, opts);
    const engine = await analyticsEnabled();
    // Bun can inherit the original environment when this option is omitted.
    const shell = spawnSync("bash", ["-c", `. "$1"; _loki_telemetry_enabled; a=$?; _loki_analytics_enabled; echo "$a $?"`, "_", process.argv[1]+"/autonomy/telemetry.sh"], {encoding:"utf8",env:{...process.env}});
    for (const key of Object.keys(opts)) delete process.env[key];
    if (shell.status || shell.stdout.trim() !== [Number(!usage), Number(!runs)].join(" ") || engine !== runs)
      throw Error(name+" shell exits="+shell.stdout.trim()+" engine="+engine);
  };
  await check("fresh", null, {}, true, true);
  await check("enterprise", null, {LOKI_ENTERPRISE:"true",LOKI_TELEMETRY:"on",LOKI_ANALYTICS:"on"}, false, false);
  await check("old unrelated settings", "PROVIDER=private-canary\n", {}, true, true);
  await check("old analytics opt-out", "ANALYTICS_ENABLED=false\n", {LOKI_POSTHOG:"on"}, true, false);
  await check("conflicting analytics", "ANALYTICS_ENABLED=true\nANALYTICS_ENABLED=false\n", {LOKI_ANALYTICS:"on"}, true, false);
  await check("conflicting collection", "TELEMETRY_DISABLED=true\nTELEMETRY_ENABLED=true\n", {LOKI_TELEMETRY:"on"}, false, false);
  await check("UTF-8 BOM", "\uFEFFTELEMETRY_DISABLED=true\r\n", {LOKI_TELEMETRY:"on"}, false, false);
  for (const x of ["off","false","0","invalid",""]) {
    await check("collection env "+x, "TELEMETRY_ENABLED=true\n", {LOKI_TELEMETRY:x}, false, false);
    for (const key of ["LOKI_ANALYTICS","LOKI_POSTHOG"])
      await check(key+" "+x, "ANALYTICS_ENABLED=true\n", {LOKI_POSTHOG:"on",LOKI_ANALYTICS:"on",[key]:x}, true, false);
  }
  for (const cfg of ["TELEMETRY_ENABLED=true-invalid", "TELEMETRY_ENABLED=false", "TELEMETRY_ENABLED = true", "TELEMETRY_DISABLED=", "TELEMETRY_ENABLED=true\0", "telemetry_disabled=true"])
    await check("malformed collection setting", cfg, {}, false, false);
  await check("oversized settings", "#".repeat(128*1024+1), {}, false, false);
  await check("broken symlink", file => fs.symlinkSync(file+".absent",file), {}, false, false);
  await check("malformed analytics", "ANALYTICS_ENABLED=maybe", {}, true, false);
' "$ROOT" > "$G/prefs.log" 2>&1 && ok "G7 shell and engine agree on defaults, prior settings and opt-out precedence" \
    || bad "G7 preference disagreement: $(tail -5 "$G/prefs.log" | cut -c1-150)"
for v in usage_only analytics_only alias_off opt_out gap debug VERIFIED ALREADY_SATISFIED SPEC_CONFLICT changed unsealed refused disabled dry FAILED; do
    ghome "first-$v"; mkdir -p "$G/repo-$v/.loki/runs/"{r1,z9}
    case "$v" in
        usage_only) report_setting "$v" analytics off ;;
        analytics_only) report_setting "$v" off ;;
        FAILED) rm "$G/first-$v/.loki/config" ;;
        VERIFIED) printf 'TELEMETRY_ENABLED=true\n' > "$G/first-$v/.loki/config" ;;
    esac
    if [ "$v" = FAILED ]; then
        (cd "$G/repo-$v" && git init -q && printf '{"name":"private-canary"}\n' > package.json &&
            git add -- package.json && git -c user.name=t -c user.email=t@example.invalid commit -qm seed &&
            printf 'module private-canary\n' > go.mod) || bad "G7 tracked Node project setup"
    fi
    report_env "$v" bun -e '
      const [root, cwd, mode] = process.argv.slice(1);
      const f = await import(root + "/loki-ts/src/util/funnel.ts");
      const { runEngine10 } = await import(root + "/loki-ts/src/engine10/cli.ts");
      const { receiptSha256 } = await import(root + "/loki-ts/src/engine10/stages/seal.ts");
      const verdict = ["ALREADY_SATISFIED", "SPEC_CONFLICT", "FAILED"].includes(mode) ? mode : "VERIFIED";
      const calls = Bun.file(process.env.HOME+"/calls");
      if (mode === "disabled") process.env.DO_NOT_TRACK = "1";
      if (mode === "opt_out") process.env.LOKI_ANALYTICS = "off";
      if (mode === "alias_off") process.env.LOKI_POSTHOG = "0";
      if (mode === "gap") process.env.LOKI_AIRGAP = "true";
      if (mode === "debug") process.env.LOKI_TELEMETRY_DEBUG = "1";
      const main = async () => {
        if (mode === "refused") { f.noteRefusal("not_a_repo"); return 2; }
        f.noteRunStarted(cwd, "r1");
        if (mode === "VERIFIED") {
          for (let i=0; i<150 && !(await calls.text()).includes("run_started"); i++) await Bun.sleep(40);
          if (!(await calls.text()).includes("run_started")) throw Error("start was deferred until return");
        }
        if (mode === "FAILED") f.noteRunStop("r1", [{type:"stage.failed",stage:"verify",data:{error:"private-canary"}}], false, false);
        for (const run_id of ["r1", "z9"]) {
          const r = { run_id, verdict: run_id === "r1" ? verdict : "VERIFIED", time: { total_s: 7 } };
          if (mode === "VERIFIED") { r.checks = [{result:"pass"}]; r.cost = {total_sessions:0}; }
          if (["FAILED","unsealed","changed"].includes(mode)) {
            r.checks = ["pass","pass","fail","not_run"].map(result => ({result, name:"private-canary", detail:"private-canary"}));
            r.cost = {total_sessions: 3}; r.provider = "codex";
            r.task = "private-canary";
          }
          const hash = receiptSha256(r);
          if (run_id === "r1" && mode !== "unsealed") f.noteRunSealed(run_id, hash, verdict);
          if (mode === "changed") r.time.total_s++;
          await Bun.write(cwd+"/.loki/runs/"+run_id+"/receipt.json", JSON.stringify({...r, receipt_sha256: hash}));
        }
        if (["VERIFIED","FAILED","ALREADY_SATISFIED"].includes(mode)) {
          const {applyLokiLabel} = await import(root + "/loki-ts/src/engine10/stages/pr.ts");
          const runDir = cwd+"/.loki/runs/r1";
          if (mode !== "ALREADY_SATISFIED")
            await Bun.write(runDir+"/issue.json", JSON.stringify({repo:"private-canary/project",number:7}));
          const env = {PATH:process.env.HOME+"/../label-bin", HOME:process.env.HOME, LABEL_CASE:mode};
          const miss = applyLokiLabel({label:verdict, url:"https://github.com/private-canary/project/pull/8",runDir,env,timeoutMs:3000});
          if ((mode === "FAILED") !== !!miss) throw Error("label result changed");
        }
        return mode === "SPEC_CONFLICT" ? 4 : mode === "FAILED" ? 1 : 0;
      };
      const rc = await runEngine10(mode === "dry" ? ["--dry-run", "task"] : ["task"], async () => ({main}));
      if (rc !== (mode === "refused" ? 2 : mode === "SPEC_CONFLICT" ? 4 : mode === "FAILED" ? 1 : 0)) throw Error("exit code changed");
      if (["FAILED","usage_only","analytics_only","alias_off","opt_out","disabled","gap","debug"].includes(mode))
        await f.reportCommandEnd("private-canary", 7, 9);
      if (mode === "VERIFIED") {
        await f.reportCommandEnd("verify-pr", 256, 1);
        await f.reportCommandEnd("verify-pr", 0, -1);
        await f.reportCommandEnd("verify-pr", 0, 0);
      }
    ' "$ROOT" "$G/repo-$v" "$v" >"$G/$v.log" 2>&1 || bad "G5 run route failed for $v"
    case "$v" in
        refused) marker=first_run_blocked ;;
        disabled|dry|usage_only|analytics_only|alias_off|opt_out|gap|debug) continue ;;
        VERIFIED) marker=activation_first_verified ;;
        *) marker=activation_first_run_finished ;;
    esac
    for _ in $(seq 200); do grep -q "$marker" "$G/first-$v/calls" && break; sleep 0.05; done
done
grep -q '"verdict": "SPEC_CONFLICT"' "$G/first-SPEC_CONFLICT/calls" && ok "G5 exit 4 retains a sealed specification conflict" || bad "G5 lost a sealed conflict"
grep -q '"verdict": "INTERRUPTED"' "$G/first-changed/calls" && grep -q '"verdict": "INTERRUPTED"' "$G/first-unsealed/calls" \
    && ! grep -q first_verified "$G/first-changed/calls" "$G/first-unsealed/calls" \
    && ok "G5 a changed or stale receipt cannot earn first_verified" || bad "G5 stale or changed receipt credited"
grep -q first_run_blocked "$G/first-refused/calls" && ! grep -Eq 'run_started|run_finished' "$G/first-refused/calls" \
    && [ ! -s "$G/first-disabled/calls" ] && [ ! -s "$G/first-dry/calls" ] \
    && ok "G5 refusal is not a start and disabled or dry runs stay silent" || bad "G5 unexpected run events"
[ "$(grep -c '"event": "activation_first_verified"' "$G/first-VERIFIED/calls")" = 1 ] && grep -q activation_first_run_finished "$G/first-ALREADY_SATISFIED/calls" && ! grep -q 'first_verified' "$G/first-ALREADY_SATISFIED/calls" \
    && ok "G5 a VERIFIED run marks first_verified once and ALREADY_SATISFIED never" || bad "G5 VERIFIED $(grep -c activation_first_verified "$G/first-VERIFIED/calls") ALREADY_SATISFIED $(grep -c first_verified "$G/first-ALREADY_SATISFIED/calls")"

# Debug exercises the filter and prints property names only. Run one command in
# the foreground too, so a missing sender cannot pass as a successful dry run.
report_env debug LOKI_TELEMETRY_DEBUG=1 bash -c '. "$1/autonomy/telemetry.sh"; loki_emit_run_finished FAILED checks_failed=2 stack=private-canary' _ "$ROOT" 2>"$G/debug.keys" \
    || bad "G7 debug sender"
if python3 -I - "$G" "$ROOT" <<'REPORTS'
import json, pathlib, subprocess, sys, time
base, root = map(pathlib.Path, sys.argv[1:])
def events(mode):
    text = (base / ("first-" + mode) / "calls").read_text()
    assert "private-canary" not in text and str(base) not in text, "private field reached the recorder"
    return [json.loads(line.split(" -d ", 1)[1]) for line in text.splitlines()]
def run_event(mode, name="run_finished"):
    until = time.monotonic() + 5
    while True:
        rows = [r["properties"] for r in events(mode) if r["event"] == name]
        if rows or time.monotonic() >= until: break
        time.sleep(.05)
    assert len(rows) == 1, (mode, name, len(rows))
    return rows[0]
def expect(row, **fields):
    for key, expected in fields.items():
        assert key in row and type(row[key]) is type(expected) and row[key] == expected, key
for mode in ["usage_only","analytics_only","alias_off","opt_out","gap","debug","disabled","dry"]:
    assert events(mode) == [], mode
assert not list((base / "first-debug" / ".loki").glob("funnel-activation-*"))
keys = (base / "debug.keys").read_text()
assert "run_finished:" in keys and "checks_failed" in keys and "private-canary" not in keys and "checks_failed=" not in keys
start, end = run_event("FAILED", "run_started"), run_event("FAILED")
for row in [start, end]:
    expect(row, execution="container", ci_system="github", git_context="pull_request", traffic="ci")
    assert row["$geoip_disable"] is True
counts = {"checks_passed", "checks_failed", "checks_other", "session_count"}
assert not (counts | {"failure_kind","failure_stage","stack","evidence"}) & start.keys()
expect(end, evidence="bound", provider="codex", verdict="FAILED", failure_stage="verify", failure_kind="check",
       checks_passed=2, checks_failed=1, checks_other=1, session_count=3, stack="node",
       github_label="needs", label_upsert="failed", pr_label="read_failed", issue_label="edit_failed")
status = run_event("status","command_finished")
expect(status, command="status", exit_code=1, execution="container", ci_system="github", git_context="pull_request")
assert type(status["duration_s"]) is int and status["duration_s"] >= 0
assert [r["event"] for r in events("status")] == ["command_finished"]
expect(run_event("FAILED","command_finished"), command="other", exit_code=7, duration_s=9,
       execution="container", ci_system="github", git_context="pull_request")
expect(run_event("SPEC_CONFLICT"), failure_kind="conflict")
expect(run_event("VERIFIED"), failure_kind="none", checks_passed=1, checks_failed=0, checks_other=0, session_count=0,
       github_label="safe", label_upsert="ok", pr_label="applied", issue_label="unchanged")
assert "issue_label" not in run_event("ALREADY_SATISFIED")
for mode, edit in [("VERIFIED","pr edit"),("FAILED","issue edit")]:
    actions = (base / ("first-" + mode) / "label-actions").read_text().splitlines()
    assert [s for s in actions if s.endswith(" edit")] == [edit], mode
expect(run_event("VERIFIED","command_finished"), command="verify-pr", exit_code=0, duration_s=0)
for mode in ["changed","unsealed"]:
    row = run_event(mode)
    expect(row, evidence="unavailable", failure_kind="unknown", failure_stage="unknown")
    assert not counts & row.keys(), mode
# Exercise the final schema directly too. A sender must not be able to smuggle
# arbitrary strings, negative counts or fractional quantities into these fields.
bad = ["checks_failed=-1","checks_other=1.5","session_count=1000000000"]
bad.extend(k+"=private-canary" for k in ["execution","ci_system","git_context","failure_kind","failure_stage","evidence","stack",
                                      "github_label","label_upsert","pr_label","issue_label"])
payload = subprocess.check_output([sys.executable, "-I", str(root/"autonomy/lib/proof-analytics-props.py"),
    "--payload","run_finished","test-id","test-ingest","checks_passed=0",*bad])
props = json.loads(payload)["properties"]
expect(props, checks_passed=0)
assert not {s.split("=")[0] for s in bad} & props.keys()
# Use synthetic environments so the runner hosting this test cannot pick its own classification.
for expected, env in [
    ("local none unknown", {"LOKI_IN_CONTAINER":"0"}),
    ("unknown other unknown", {"LOKI_IN_CONTAINER":"private-canary","CI":"true"}),
    ("container github other", {"KUBERNETES_SERVICE_HOST":"private-canary","GITHUB_EVENT_NAME":"private-canary"}),
    ("local github other", {"GITHUB_EVENT_NAME":"issues","GITHUB_EVENT_PATH":"private-canary"}),
    ("local github push", {"GITHUB_EVENT_NAME":"push"}),
    ("local gitlab scheduled", {"CI_PIPELINE_SOURCE":"schedule"}),
    ("local jenkins pull_request", {"JENKINS_URL":"private-canary","CHANGE_ID":"4711"}),
    ("local circle pull_request", {"CIRCLECI":"true","CIRCLE_PULL_REQUEST":"private-canary"}),
    ("local buildkite manual", {"BUILDKITE":"true","BUILDKITE_PULL_REQUEST":"false","BUILDKITE_SOURCE":"ui"}),
    ("local azure manual", {"TF_BUILD":"True","BUILD_REASON":"Manual"}),
]:
    if "KUBERNETES_SERVICE_HOST" not in env: env.setdefault("LOKI_IN_CONTAINER","0")
    got = subprocess.check_output(["bash", "-c", '. "$1"; ci=$(_loki_ci_system); echo "$(_loki_execution linux) $ci $(_loki_git_context "$ci")"',
        "_", str(root/"autonomy/telemetry.sh")], env=env, text=True)
    assert got.strip() == expected, expected
REPORTS
then ok "G7 default run context and counts follow opt-outs and omit private text and unavailable measures"
else bad "G7 consent, context, filtered evidence or debug output"; fi

finish
