#!/usr/bin/env bash
# Receipt verdicts on the shipped demo receipt, through the real CLI:
#   VERIFIED (rc 0), TAMPERED when one hash digit changes (rc 1), TAMPERED when
#   events.jsonl changes, UNSIGNED when the attestation is stripped, UNCHECKED when
#   the key is absent.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/dist/loki.js: replace every `verdict:"TAMPERED"` with
#      `verdict:"VERIFIED"` (a verifier that never says TAMPERED); the
#      flipped-digit and appended-event cases must fail.
#
# FR08 legs (proof passport, review queue, merge gate) and the defects planted to prove them:
#   P1 buildPassport (receipt_bundle.ts): drop the run-outcome check; the NOT PROVEN leg fails.
#   P2 buildPassport: drop the local-path guard; the leaked-HOME leg fails.
#   P3 passportsIn (receipt_surface.ts): change a marker so it no longer matches what the renderer emits; the round-trip leg fails.
#   P4 review_queue.ts judgePassport: drop the commit == headRefOid comparison; PR 2 turns READY.
#   P5 review_queue.ts assess: drop the tier != low reason; PR 3 turns READY.
#   P6 review_queue.ts judgePassport: trust the envelope's embedded key instead of --pubkey; PR 7 turns READY.
#   P7 review_queue.ts assess: pass process.env to classifyRisk; PR 3 is no longer high (the test exports LOKI_RISK_TIER=low).
#   P8 autonomy/loki _merge_pr_gated: replace the receipt head_sha filter with `true`; the stale-head leg merges.
#   Q1 autonomy/loki cmd_merge run: drop --require-verified for a Loki pull request (gargs stays empty): the queue leg with no receipt merges.
#   Q2 autonomy/loki _pr_is_loki_own: return 1 for every branch: the queue legs for a Loki branch with no or a NOT PROVEN receipt merge.
#   Q3 autonomy/loki _pr_is_loki_own: return 1 when the branch cannot be read: the unreadable-branch leg merges.
#   Q4 autonomy/loki _pr_is_loki_own: return 0 for every branch: the non-Loki queue leg is refused and prints no "carries no Loki receipt" line.
#   Q5 autonomy/loki cmd_merge run: rebase every pull request before the gate (the old order): the two-entry legs call update-branch and the
#      queue no longer says the base moved.
#   Q6 autonomy/loki _pr_needs_update: return 1 always: the BEHIND and DIRTY legs merge or fail at gate: head instead of staying untouched.
#   Q7 autonomy/loki _merge_pr_gated: drop the jq check (the old if around the loop): the no-jq leg reports no receipt.
#   M1 (#682) receipt_surface.ts renderReceiptComment: pass the whole comment through maskOutbound (masking at the sink): the R1 canary leg fails on the passport.
#   H1 seal.ts: leave the "check fails" kind out of held_by; the F0 held_by leg fails (fails [] vs [...]).
#   V7a closure.ts ruleMode: read "observe" as enforce; S1 fails.
#   V7b closure.ts verificationStamp: drop the "none" fallback; S2j (proof true, no branch) fails.
#   V7c verificationStamp: drop the !i.proof test; S2h fails.
#   V7d verificationStamp: drop the wallPassed test; S2i fails.
#   V7e verificationStamp: read `there` before `alreadyOk`; S2a fails.
#   V7f seal.ts: write observed entries into notProven (shown red by the V2 W2 cell in run-safety.sh, which reads seal.ts).
#
#   The proof: rows of fixtures/receipt-card.ts hold publishProof (receipt_surface.ts): one comment by gh's own login with one entry per head commit, written only on the head the proof is of, off unless LOKI_PROOF_ON_PR=1.
#   F849a receipt_surface.ts buildProofFolder: copy the screens without checkScreens; the altered-picture leg copies a changed file.
#   F849b receipt_surface.ts plainFile: drop the link check; the linked-recording leg copies a file from outside the run.
#   F849c receipt_surface.ts renderProofPage: drop noLocalPaths; the secret and home-folder leg prints them in the page.
#   F849e receipt_surface.ts buildProofFolder take: drop the trace line; the trace leg copies a file that holds request headers.
#   F849f receipt_surface.ts pageText: return t; the markup leg finds a live image tag on the page.
#   F849g proof.ts filesProof: drop the TAMPERED check; the changed-receipt leg writes a page that says VERIFIED.
#   F849h autonomy/loki cmd_proof: drop files from the arm; the no-bun-on-PATH route leg says Unknown subcommand.
#   F849d receipt_surface.ts proofFilesNote: print the artifact link without LOKI_PROOF_ARTIFACT; the no-artifact leg claims an upload that is not there.
#
# R2 video evidence legs (loki-ts/src/features/visual_evidence.ts, loki-ts/src/integrations/before_after.ts) and the defects planted to prove them:
#   R2a visualVideoEnabled: return true whatever LOKI_VISUAL_VIDEO says; R2-1 and R2-3 fail.
#   R2b e2eSpecSource: interpolate the route list raw instead of JSON.stringify; R2-2 fails.
#   R2c checkScreens: `continue` on entries ending .webm; R2-5 fails (an altered video reads clean).
#   R2d evidenceSection: print every entry flat (drop the nesting); R2-6 fails.
#   R2e beforeAfterSection: drop the vid(...) suffix; the with-video R2-7 cell fails.
#   R2f videoRels: use the raw route instead of screenName; R2-4 fails.
#   R2g e2eRels: drop the out/ .webm fallback (keep only saved page videos); the second R2-8 case fails.
#
# C1 attestation bundle legs (loki-ts/src/features/receipt_dsse.ts buildAttestation, writeAttestation, verifyAttestation; contrib/index.ts
# hooks.sealed; engine10/verify_cmd.ts; util/receipt_bundle.ts --attest) and the defects planted to prove them (each reverted afterwards):
#   C1a contrib/index.ts: gate on LOKI_ATTEST !== "0" instead of === "1"; C1-1 (switch off writes nothing new) fails.
#   C1b buildAttestation: put receipt_sha256 where the receipt.json file sha256 goes; C1-2 and C1-3a fail.
#   C1c verifyAttestation: drop the ai-bom.cdx.json digest check; C1-3c fails (the rebuild still says TAMPERED, but not why).
#   C1d verifyAttestation: drop the signer kid == receipt kid test; C1-4c (signed by a second known key) reads VERIFIED.
#   C1e buildAttestation: count a decision outside the signed prefix (drop the i >= n branch); C1-5 late-only shows PO.4.2.
#   C1f buildAttestation: copy data.reason into each decision; C1-6 finds the canary.
#   C1g writeAttestation: print a second hint line when there is no key; C1-7 (one stderr line) fails. (A rethrow is not a usable plant:
#       contrib/index.ts wraps the call too, so the hook still returns with one line.)
#   C1h verifyAttestation: compare only the old field list (drop unsignedChangeEvents and the unknown-key test); C1-9 extra key reads VERIFIED.
#   C1j buildAttestation: drop the mappedIds test (rows from any framework); the C1-5 'source not read' build leg shows 2 rows.
#   S1a readRef: drop the regular-file test; C1-10 AI-BOM and log directories read UNCHECKED (EISDIR), not the named TAMPERED.
#   S1b verifyStatementSig: drop the null/array/scalar guard; C1-10 null payload is a stack trace again.
#   S2 verify_cmd.ts: dispatch on content only (drop the basename test); C1-11 empty, non-JSON, deleted and unreadable files are answered by the receipt verifier.
#   S3 verify_cmd.ts attestFileCmd: drop the sealDrift call; engine10-e2e-stub C1 E3b (checkout moved to main) reads VERIFIED.
#   S4 buildAttestation: digest JSON.stringify of the parsed mapping again; C1-12 shasum leg fails.
#   N2 receipt_dsse.ts: import the mapping statically again; C1-12 lazy-mapping leg fails.
#   S5 verifyAttestation: drop the absent list from the summary; the four C1-13 legs fail.
#   S6 buildAttestation: mask returns its input unchanged; C1-14 finds the raw tokens and home path.
#   S7 buildAttestation: name the event log events.jsonl again; C1-15 fails (and verify refuses its own bundles' name check).
#   S8 proof.ts: drop the --attest help lines; C1-16 fails.
#   K1 receipt_dsse.ts jwtKid: read the kid through idOf again (first character alphanumeric only); C1-17 says unsigned.
#   X1 buildAttestation: copy the mapping rows whole again; C1-5 finds nistCrossReference in a signed row.
#   7a buildAttestation: bind up to the last run.completed again; C1-18 binds the later prefix (lines differ).
#   N1 verifyAttestation: summary starts with attestation: again; C1-19 fails.
#   A4a verify_cmd.ts attestFileCmd: drop the run-outcome test; C1-20 exits 0 for a NOT PROVEN run.
#   A4b verify_cmd.ts: check a bundle beside a VERIFIED receipt only; C1-21 lets an unsigned receipt through (rc 3, no bundle check).
#   A4c verifyAttestation: drop the nested-too-deeply test; C1-22 reads TAMPERED (unknown key), not UNCHECKED with the reason.
#   C1l verifyAttestation: drop the unknown-mapping test; C1-9 unknown mapping reads TAMPERED (controls.mapping), not UNCHECKED.
#   C1k verifyAttestation: drop the controls comparison (M1); the C1-5 signed claim of a 'source not read' row and the C1-9 forged controls read VERIFIED.
#   C1i buildAttestation: count checks as evidence when any is listed (checks.length > 0); C1-5 not_run claims PW.8.2.
#   M1a verifyAttestation: drop the boundBy comparison (take the binding as the rebuild finds it without naming it); the C1-23 toreceipt and tolog legs
#       read "its eventLog does not match", not the binding named.
#   M1b verifyAttestation: count nothing past linesSeen (more = 0); the C1-23 reviewer's forgery reads "0 more since the bundle was written".
#   M1c buildAttestation: bind the end seal in export mode whatever linesSeen is (the old rule); the C1-23 honest seal-time bundle reads TAMPERED.
#   M1d verifyAttestation: drop the "entered the signed log after this bundle was written" note; the C1-23 honest seal-time and downgrade legs fail.
#   M1e verifyAttestation: print the bundle's own decision and approval counts, not the disk's under the strongest prefix; the C1-23 downgrade,
#       honest seal-time and export legs fail.
#   M2a verifyAttestation: drop the generator.version shape test; C1-24 soc2-compliant reads VERIFIED.
#   M2b verifyAttestation: drop the seal-bound loki_version test; C1-24 9.9.9 on a seal-bound bundle reads VERIFIED.
#   M2c buildAttestation: drop the version test; C1-24 unknown version builds.
#   M3a verifyAttestation: say only "no AI-BOM" again; C1-25 wording and C1-13 fail.
#   M3b receipt_bundle.ts auditVerifyScript: drop the AI-BOM file test; C1-25 archive without an AI-BOM reads RESULT: OK.
#   S1c verify_cmd.ts verifyReceipt: drop the catch around checkEventLog; C1-26 is a stack trace, rc 1, no verdict line.
#   N1a receipt_dsse.ts verifyStatementSig: drop the envelope key test; both C1-27 extra-key envelopes read VERIFIED.
#   N2a verify_cmd.ts verifyReceipt: one catch for the read and the parse again; C1-28 says "is not valid JSON".
#   Z1 verifyAttestation: print the mapping digest with String() again; C1-29 reads "sha256 undefined".

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need python3
cd "$ROOT" || exit 2

echo "TEST: receipt sign / verify round trip"

export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
FX="$ROOT/skills/fixtures/demo-receipt"
W="$T/r"
mkdir -p "$W"
cp "$FX/receipt.json" "$FX/events.jsonl" "$FX/pubkey.jwk" "$W/"

verdict() { # verdict <receipt> [extra args] -> prints "<rc> <verdict line>"
    local out rc
    out="$(bash "$ROOT/bin/loki" verify "$@" 2>&1)"; rc=$?
    printf '%s %s\n' "$rc" "$(printf '%s\n' "$out" | sed -n 's/^verdict: //p' | head -1)"
}

r="$(verdict --pubkey "$W/pubkey.jwk" "$W/receipt.json")"
[ "$r" = "0 VERIFIED" ] && ok "untouched receipt: VERIFIED rc 0" || bad "untouched receipt gave: $r"

r="$(verdict --require-prior-test --pubkey "$W/pubkey.jwk" "$W/receipt.json")"
[ "$r" = "4 NOT VERIFIED (prior test required)" ] && ok "a valid earlier receipt without a prior comparison is held only when requested" || bad "prior-test requirement on old receipt: $r"
r="$(verdict --require-prior-test --export-dsse "$W/receipt.json")"
[ "$r" = "2 " ] && ok "prior-test requirement cannot silently turn into an export" || bad "unsupported export request: $r"
printf 'not a key\n' > "$W/refused.pem"
r="$(LOKI_RECEIPT_SIGNING_KEY='' LOKI_RECEIPT_SIGNING_KEY_FILE="$W/refused.pem" bash "$ROOT/bin/loki" verify --export-dsse "$W/receipt.json" 2>&1)"; rc=$?
[ "$rc|$r" = "66|loki verify --export-dsse: signing key is not a valid PEM private key" ] && ok "export with a refused signing key says why it was refused, not that none was found (rc 66)" || bad "export with a refused key gave rc $rc: $r"
r="$(verdict "$W/receipt.json")"
[ "$r" = "2 UNCHECKED" ] && ok "no key available: UNCHECKED rc 2 (never VERIFIED)" || bad "keyless verify gave: $r"

python3 -I - "$W" <<'PY'
import json, sys
w = sys.argv[1]
raw = open(w + "/receipt.json").read()
d = json.loads(raw)
h = d["diff_sha256"]
last = "0" if h[-1] != "0" else "1"
open(w + "/flipped.json", "w").write(raw.replace(h, h[:-1] + last, 1))
d["verification"] = {"jwt": None, "kid": None}
json.dump(d, open(w + "/unsigned.json", "w"), indent=2)
PY
cp "$W/events.jsonl" "$W/events.orig"

r="$(verdict --pubkey "$W/pubkey.jwk" "$W/flipped.json")"
[ "$r" = "1 TAMPERED" ] && ok "one changed hash digit: TAMPERED rc 1" || bad "flipped receipt gave: $r"

# A name held twice: JSON.parse keeps the last value and other readers the first, so the file shows a value no hash covers. Any name, any depth, any spelling.
python3 -I - "$W" <<'PY'
import json, sys
w = sys.argv[1]
raw = open(w + "/receipt.json").read()
d = json.loads(raw)
at = raw.index("{") + 1
inner = raw.index("{", raw.index('"verification"')) + 1
forged = {
    "first": raw[:at] + '"verdict": "NOT_PROVEN",' + raw[at:],
    "same": raw[:at] + '"verdict": %s,' % json.dumps(d["verdict"]) + raw[at:],
    "escaped": raw[:at] + '"verd\\u0069ct" : "NOT_PROVEN",' + raw[at:],
    "other": raw[:at] + '"head_sha": "%s",' % ("0" * 40) + raw[at:],
    "nested": raw[:inner] + '"kid": "other",' + raw[inner:],
}
for name, text in forged.items():
    assert json.loads(text) == d, name  # the parsed receipt is the genuine one, so only the text gives it away
    open(w + "/twice-%s.json" % name, "w").write(text)
open(w + "/braces.json", "w").write(json.dumps(d, indent=1))
PY
for n in first same escaped other nested; do
    r="$(verdict --pubkey "$W/pubkey.jwk" "$W/twice-$n.json")"
    [ "$r" = "1 TAMPERED" ] && ok "a name held twice ($n): TAMPERED rc 1" || bad "a name held twice ($n) gave: $r"
done
r="$(verdict --pubkey "$W/pubkey.jwk" "$W/braces.json")"
[ "$r" = "0 VERIFIED" ] && ok "the same receipt laid out another way: VERIFIED rc 0" || bad "another layout gave: $r"

# unsigned and events edits are judged next to events.jsonl, so give each its own dir
mkdir -p "$W/u" "$W/e"
cp "$W/unsigned.json" "$W/u/receipt.json"; cp "$W/events.orig" "$W/u/events.jsonl"
r="$(verdict --pubkey "$W/pubkey.jwk" "$W/u/receipt.json")"
[ "$r" = "3 UNSIGNED" ] && ok "stripped attestation: UNSIGNED rc 3 (never VERIFIED)" || bad "unsigned receipt gave: $r"

cp "$W/receipt.json" "$W/e/receipt.json"
{ cat "$W/events.orig"; echo '{"v":1,"type":"forged"}'; } > "$W/e/events.jsonl"
r="$(verdict --pubkey "$W/pubkey.jwk" "$W/e/receipt.json")"
[ "$r" = "1 TAMPERED" ] && ok "appended event: TAMPERED rc 1" || bad "edited events gave: $r"

# CRASH-FREE: a git that cannot answer is never "no drift". The receipt sits in a checkout's .loki/runs; the git on PATH fails as a broken or missing one does.
# Planted defect: util/seal_drift.ts sealDrift, return null when rev-parse fails; the first leg reads "0 VERIFIED".
mkdir -p "$W/co/.git" "$W/co/.loki/runs/r1" "$W/alone/.loki/runs/r1" "$W/nogit"
cp "$W/receipt.json" "$W/events.orig" "$W/co/.loki/runs/r1/"; mv "$W/co/.loki/runs/r1/events.orig" "$W/co/.loki/runs/r1/events.jsonl"
cp "$W/co/.loki/runs/r1/receipt.json" "$W/co/.loki/runs/r1/events.jsonl" "$W/alone/.loki/runs/r1/"
printf '#!/bin/sh\nexit 127\n' > "$W/nogit/git"; chmod +x "$W/nogit/git"
r="$(PATH="$W/nogit:$PATH" verdict --pubkey "$W/pubkey.jwk" "$W/co/.loki/runs/r1/receipt.json")"
[ "$r" = "2 UNCHECKED" ] && ok "git cannot run in a checkout: UNCHECKED rc 2 (never VERIFIED)" || bad "verify with a git that cannot run gave: $r"
r="$(PATH="$W/nogit:$PATH" verdict --pubkey "$W/pubkey.jwk" "$W/alone/.loki/runs/r1/receipt.json")"
[ "$r" = "0 VERIFIED" ] && ok "receipt handed over in no checkout: VERIFIED as before" || bad "a receipt in no checkout gave: $r"
mkdir -p "$W/lost/packages/app/src"; cp -R "$W/alone/.loki" "$W/lost/"; echo 'export const a = 1;' > "$W/lost/packages/app/src/calc.ts"
r="$(verdict --pubkey "$W/pubkey.jwk" "$W/lost/.loki/runs/r1/receipt.json")"
[ "$r" = "2 UNCHECKED" ] && ok "a project folder that lost its .git: UNCHECKED rc 2 (never VERIFIED)" || bad "a project folder with no .git gave: $r"
# a .loki that links to a store elsewhere: the head check still reads the checkout it is reached through
mkdir -p "$W/linked"; cp -R "$W/alone/.loki" "$W/store"; ln -s ../store "$W/linked/.loki"; git -C "$W/linked" init -q; git -C "$W/linked" -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m x
r="$(verdict --pubkey "$W/pubkey.jwk" "$W/linked/.loki/runs/r1/receipt.json")"
[ "$r" = "2 UNCHECKED" ] && ok "a linked .loki in a checkout at another commit: UNCHECKED rc 2 (never VERIFIED)" || bad "a linked .loki gave: $r"

# a passed merge check stands while the target is where it was, or once the very tree that was checked landed on it
# Planted defect: util/seal_drift.ts sealDrift without targetDrift: the moved target reads null.
cat > "$W/target.ts" <<'TS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, repo] = process.argv.slice(2) as [string, string];
const { sealDrift } = await import(`${root}/loki-ts/src/util/seal_drift.ts`);
const g = (...a: string[]): string => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a]).stdout.toString().trim();
mkdirSync(join(repo, ".loki", "runs", "r1"), { recursive: true });
g("init", "-q", "-b", "main"); g("commit", "-q", "--allow-empty", "-m", "base"); const base = g("rev-parse", "HEAD");
g("checkout", "-q", "-b", "work"); writeFileSync(join(repo, "a.txt"), "a\n"); g("add", "a.txt"); g("commit", "-q", "-m", "change"); const head = g("rev-parse", "HEAD");
const r = { run_id: "r1", head_sha: head, base_sha: base, tree: g("rev-parse", "HEAD^{tree}"), merge_check: { target: "main", target_sha: base, state: "same", result: "pass" } };
const read = (): string => { const d = sealDrift(join(repo, ".loki", "runs", "r1", "receipt.json"), r, {}); return d ? `${d.verdict} ${d.reason.split(":")[0]}` : "none"; };
const at = (from: string): void => { g("update-ref", "refs/heads/main", from); };
const still = read();
g("checkout", "-q", "-b", "other", base); g("commit", "-q", "--allow-empty", "-m", "someone else"); writeFileSync(join(repo, "b.txt"), "b\n"); g("add", "b.txt"); g("commit", "-q", "-m", "b"); at(g("rev-parse", "HEAD")); g("checkout", "-q", "work");
const moved = read();
at(head); g("checkout", "-q", "-b", "later", head); g("commit", "-q", "--allow-empty", "-m", "later"); at(g("rev-parse", "HEAD")); g("checkout", "-q", "work");
console.log([still, moved, read()].join("|"));
TS
r="$(bun --no-env-file "$W/target.ts" "$ROOT" "$W/target-repo" 2>&1)"
[ "$r" = "none|UNCHECKED target drift|none" ] && ok "a moved target voids a passed merge check; the checked tree landing on it does not" || bad "target drift gave: $r"

# ---- proof line: from a code line to the run, the request and its lines ----
# Planted defects: LN1 drop the trailer read: the first row says no run wrote the line. LN2 print lines from a receipt that reads TAMPERED: the changed-receipt
# row shows them. LN3 take any comment on the pull request: the unknown-key row shows another key's lines.
LN="$T/line"
mkdir -p "$LN/repo" "$LN/bin" "$LN/home"
cat > "$LN/mk.ts" <<'TS'
// Signs a copy of the demo receipt as run e10-line-r1 with two acceptance lines; writes its run folder and the pull request comment that carries it.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, [out, id] = process.argv.slice(2) as [string, string];
const v = await import(`${root}/loki-ts/src/engine10/verify_cmd.ts`), sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`), d = await import(`${root}/loki-ts/src/features/receipt_dsse.ts`), s = await import(`${root}/loki-ts/src/util/receipt_surface.ts`);
const fx = `${root}/skills/fixtures/demo-receipt`, run = `${out}/.loki/runs/${id}`;
mkdirSync(run, { recursive: true });
const r = JSON.parse(readFileSync(`${fx}/receipt.json`, "utf8"));
r.run_id = id; delete r.log_seal; delete r.verification; delete r.receipt_sha256;
r.repo = "o/r";
r.issue_acceptance = [{ line: "add returns the sum", status: "met" }, { line: "add refuses text", status: "unmet" }];
r.receipt_sha256 = v.computeReceiptHash(r);
const k = sg.signReceipt(id, r.receipt_sha256); r.verification = { jwt: k.jwt, kid: k.kid };
writeFileSync(`${run}/receipt.json`, JSON.stringify(r, null, 2));
copyFileSync(`${fx}/events.jsonl`, `${run}/events.jsonl`);
writeFileSync(`${run}/issue.json`, JSON.stringify({ provider: "github", repo: "o/r", number: 4, title: "add", body: "" }));
const env = JSON.stringify(d.signEnvelope(r, sg.loadSigningKey(false)!, k.kid));
writeFileSync(`${out}/comment.json`, `${JSON.stringify(s.renderReceiptComment({ verdict: r.verdict, draft: false, draftReason: null, notProven: [], receiptSha256: null, runId: id, passport: { envelope: env, jwk: "{}", kid: k.kid, head: r.head_sha } }))}\n`);
TS
lnmk() { (cd "$ROOT/loki-ts" && HOME="$1" RT_ROOT="$ROOT" bun --no-env-file "$LN/mk.ts" "$2" "$3") 2>&1; }
lnmk "$LN/home" "$LN/repo" e10-line-r1
lnmk "$LN/home" "$LN/pr" e10-line-pr
lnmk "$LN/otherhome" "$LN/other" e10-line-other
printf '#!/bin/sh\ncase "$*" in *comments*) cat "$LN_COMMENT" ;; *) echo o/r ;; esac\n' > "$LN/bin/gh"; chmod +x "$LN/bin/gh"
lngit() { git -C "$LN/repo" -c user.name=t -c user.email=t@t.invalid "$@" >/dev/null 2>&1; }
lngit init -q
printf 'one\n' > "$LN/repo/a.txt"; lngit add a.txt; lngit commit -q -m "by hand"
printf 'one\ntwo\n' > "$LN/repo/a.txt"; lngit commit -q -am "loki: add" -m "Loki-Run: e10-line-r1"
printf 'one\ntwo\nthree\n' > "$LN/repo/a.txt"; lngit commit -q -am "add (#7)"
printf 'one\ntwo\nthree\nfour\n' > "$LN/repo/a.txt"
ln_run() { lno="$(cd "$LN/repo" && HOME="${LN_HOME:-$LN/home}" LN_COMMENT="${LN_COMMENT:-$LN/pr/comment.json}" PATH="$LN/bin:$PATH" LOKI_CONTROL=0 bun --no-env-file "$ROOT/loki-ts/src/cli.ts" proof line "$@" 2>&1)"; lnc=$?; }
lnrow() { # lnrow <name> <exit> <text the output holds> [text it must not hold]
    if [ "$lnc" = "$2" ] && grep -qF -- "$3" <<< "$lno" && { [ -z "${4:-}" ] || ! grep -qF -- "$4" <<< "$lno"; }; then ok "proof line: $1"; else bad "proof line: $1: rc=$lnc $lno"; fi
}
ln_run a.txt:2; lnrow "a trailer and a stored receipt give the run" 0 "run: e10-line-r1"
lnrow "the request is linked" 0 "https://github.com/o/r/issues/4"
lnrow "the run's lines are printed, met and unmet" 0 "unmet  add refuses text"
lnrow "the link is said to be at the level of the run" 0 "not of this code line"
ln_run a.txt:1; lnrow "no trailer and no pull request" 0 "no Loki run on record wrote this line"
ln_run a.txt:3; lnrow "a squash subject reads the receipt comment of its pull request" 0 "run: e10-line-pr"
LN_COMMENT="$LN/other/comment.json" ln_run a.txt:3; lnrow "a comment signed by a key not on this machine gives no lines" 0 "no Loki run on record wrote this line" "add returns the sum"
ln_run a.txt:4; lnrow "an uncommitted line says so" 0 "not committed yet"
ln_run a.txt:9; lnrow "a line that is not there is refused" 2 "a.txt"
ln_run --contents=/etc/hosts:1; lnrow "a path that reads like an option is a path" 2 "git cannot read line 1"
lngit remote add origin https://github.com/acme/mine.git
LOKI_DIR="$LN/repo/.loki" ln_run a.txt:2; lnrow "a folder named by LOKI_DIR gives nothing of another repository" 0 "another repository" "add returns the sum"
mkdir -p "$LN/nokey"; LN_HOME="$LN/nokey" ln_run a.txt:2; lnrow "a receipt that cannot be checked gives no lines" 0 "nothing in it is repeated" "add returns the sum"
sed -i.bak 's/add returns the sum/add returns anything/' "$LN/repo/.loki/runs/e10-line-r1/receipt.json"
ln_run a.txt:2; lnrow "a changed receipt gives no lines" 0 "TAMPERED" "add returns anything"

# ---- FR08: proof passport, review queue, merge gate ----
PP="$T/pp"
mkdir -p "$PP/bin" "$PP/gh" "$PP/out"
export RT_ROOT="$ROOT" PP
cat > "$PP/mk.ts" <<'TS'
// Re-signs a copy of the demo receipt under <out>/.loki/runs/e10-fr08-r1 with the key in LOKI_RECEIPT_SIGNING_KEY_FILE.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, out = process.argv[2]!;
const v = await import(`${root}/loki-ts/src/engine10/verify_cmd.ts`), sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`);
const fx = `${root}/skills/fixtures/demo-receipt`;
mkdirSync(`${out}/.loki/runs/e10-fr08-r1`, { recursive: true });
const r = JSON.parse(readFileSync(`${fx}/receipt.json`, "utf8"));
r.run_id = "e10-fr08-r1"; delete r.log_seal; delete r.verification; delete r.receipt_sha256;
if (process.env.MK_VERDICT) r.verdict = process.env.MK_VERDICT;
r.proof = (await import(`${root}/tests/min/fixtures/proof.ts`)).PROOF;
if (process.env.MK_LEAK) r.evidence = [process.env.MK_LEAK];
if (process.env.MK_CANARY) { // R1 (#682): the evidence fields seal masks (acceptance rows, the proof tail, the own proof) built by seal's own helpers from output that held a token
  const sl = await import(`${root}/loki-ts/src/engine10/stages/seal.ts`), jwt = "ey" + "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.ey" + "JzdWIiOiJjYW5hcnkifQ." + "c2lnbmF0dXJlY2FuYXJ5", gh = "gh" + "p_" + "A1b2C3d4E5".repeat(4);
  r.issue_acceptance = sl.maskRows([{ line: "login works", status: "met", evidence: `Loki's own run: 1 passing check; first: login | status 200 | {"accessToken":"${jwt}"}` }, { line: "push works", status: "met", evidence: `push | exit 0 | key ${gh.slice(0, 14)}` }]);
  r.proof_rerun = { exit: 0, seconds: 1, proved: 2, failed: 0, stopped: 0, left: 0, script_chars: 10, tail: sl.receiptTail(`PROVED 1: login | status 200 | ${jwt}\nPROVED 2: push | exit 0 | key ${gh.slice(0, 14)}\n`) };
  r.own_proof = sl.maskOwnProof({ ok: true, steps: ["login works"], cmds: [""], seconds: 1, checks_without: 1, checks_control: 1, before: [{ step: "login works", lines: [`status 401 ${jwt}`] }] });
}
r.receipt_sha256 = v.computeReceiptHash(r);
const s = sg.signReceipt("e10-fr08-r1", r.receipt_sha256); r.verification = { jwt: s.jwt, kid: s.kid };
writeFileSync(`${out}/.loki/runs/e10-fr08-r1/receipt.json`, JSON.stringify(r, null, 2));
copyFileSync(`${fx}/events.jsonl`, `${out}/.loki/runs/e10-fr08-r1/events.jsonl`);
TS
cat > "$PP/pp.ts" <<'TS'
// pp.ts <runDir> <outDir>: build a passport, render the receipt comment, parse it back, and write the two files an auditor would save.
import { writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, [runDir, outDir] = process.argv.slice(2) as [string, string];
const b = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`), s = await import(`${root}/loki-ts/src/util/receipt_surface.ts`);
const p = await b.buildPassport(runDir);
if ("missing" in p) { console.log(`MISSING ${p.missing}`); process.exit(0); }
const comment = s.renderReceiptComment({ verdict: "VERIFIED", draft: false, draftReason: null, notProven: [], receiptSha256: null, runId: "e10-fr08-r1", passport: p });
writeFileSync(`${outDir}/comment.md`, comment);
const f = s.passportsIn(comment);
console.log(`OK n=${f.length} head=${p.head}`);
if (f.length === 1) { writeFileSync(`${outDir}/receipt.dsse.json`, f[0]!.envelope); writeFileSync(`${outDir}/pubkey.jwk`, f[0]!.jwk ?? ""); }
TS
cat > "$PP/keys.ts" <<'TS'
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, pp = process.env.PP!;
const { publicJwk } = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`);
for (const n of ["k", "k2"]) {
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(`${pp}/${n}.pem`, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  writeFileSync(`${pp}/${n === "k" ? "pub" : "pub2"}.jwk`, `${publicJwk(createPublicKey(privateKey))}\n`);
}
TS
(cd "$ROOT/loki-ts" && bun "$PP/keys.ts")
mk() { # mk <outDir> <keyfile> [VAR=val...]
    local out="$1" key="$2"; shift 2
    (cd "$ROOT/loki-ts" && env LOKI_RECEIPT_SIGNING_KEY_FILE="$key" "$@" bun "$PP/mk.ts" "$out")
}
pp() { # pp <outDir> <keyfile> [VAR=val...] -> first output line of pp.ts
    local out="$1" key="$2"; shift 2
    (cd "$ROOT/loki-ts" && env LOKI_RECEIPT_SIGNING_KEY_FILE="$key" "$@" bun "$PP/pp.ts" "$out/.loki/runs/e10-fr08-r1" "$out" 2>&1 | head -1)
}
HEAD_SHA="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["head_sha"])' "$FX/receipt.json")"
mkdir -p "$PP/good" "$PP/bad" "$PP/leak" "$PP/off" "$PP/other"
mk "$PP/good" "$PP/k.pem"; mk "$PP/bad" "$PP/k.pem" MK_VERDICT=NOT_PROVEN; mk "$PP/leak" "$PP/k.pem" "MK_LEAK=ran in $HOME/work"; mk "$PP/other" "$PP/k2.pem"

# A valid deployment or transform record can point to a signed run without a prior comparison.
# Selecting a strict run check must never switch to the record verifier, even for a file named receipt.json.
mkdir -p "$PP/prior-docs/.loki/deploys"
cp -R "$PP/good/.loki/runs" "$PP/prior-docs/.loki/"
(cd "$ROOT/loki-ts" && env LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bun -e '
import { signDeployRecord, DEPLOY_SCHEMA, TRANSFORM_SCHEMA } from "./src/util/receipt_signer.ts";
const root = process.env.PP + "/prior-docs/.loki", { receipt_sha256 } = await Bun.file(root + "/runs/e10-fr08-r1/receipt.json").json();
for (const schema of [DEPLOY_SCHEMA, TRANSFORM_SCHEMA]) {
  const name = schema === DEPLOY_SCHEMA ? "deploy" : "transform";
  await Bun.write(root + "/deploys/" + name + ".json", JSON.stringify(signDeployRecord({ schema, receipt_sha256 })));
}')
for kind in deploy transform; do
    doc="$PP/prior-docs/.loki/deploys/$kind.json"
    r="$(verdict --pubkey "$PP/pub.jwk" "$doc")"
    [ "$r" = "0 VERIFIED" ] && ok "normal verification of a signed $kind record" || bad "invalid $kind control: $r"
    r="$(verdict --require-prior-test --pubkey "$PP/pub.jwk" "$doc")"
    [ "$r" = "2 " ] && ok "$kind is not a prior-test request for a run" || bad "$kind verification ignored the prior-test requirement: $r"
    cp "$doc" "$PP/prior-docs/.loki/deploys/receipt.json"
    r="$(verdict --require-prior-test --pubkey "$PP/pub.jwk" "$PP/prior-docs/.loki/deploys/receipt.json")"
    [ "$r" = "1 TAMPERED" ] && ok "a $kind record named receipt.json cannot count as a run" || bad "strict check on renamed $kind record: $r"
done

r="$(pp "$PP/good" "$PP/k.pem")"
case "$r" in "OK n=1 head=$HEAD_SHA") ok "passport: built for a VERIFIED run, one block parsed back out of the rendered comment" ;; *) bad "passport leg gave: $r" ;; esac
r="$(verdict --pubkey "$PP/good/pubkey.jwk" "$PP/good/receipt.dsse.json")"
[ "$r" = "0 VERIFIED" ] && ok "passport: the real CLI verifies the saved envelope offline with the saved key" || bad "passport verify gave: $r"
python3 -I - "$PP/good/receipt.dsse.json" "$PP/good/flip.dsse.json" <<'PY'
import json, sys
e = json.load(open(sys.argv[1]))
p = e["payload"]; i = len(p) // 2
e["payload"] = p[:i] + ("B" if p[i] != "B" else "C") + p[i + 1:]
json.dump(e, open(sys.argv[2], "w"))
PY
r="$(verdict --pubkey "$PP/good/pubkey.jwk" "$PP/good/flip.dsse.json")"
[ "$r" = "1 TAMPERED" ] && ok "passport: one changed payload character is TAMPERED" || bad "flipped passport gave: $r"
r="$(pp "$PP/bad" "$PP/k.pem")"
case "$r" in MISSING*"not issued"*) ok "passport: a NOT PROVEN run gets none ($r)" ;; *) bad "NOT_PROVEN passport leg gave: $r" ;; esac
# A filesystem with no hard links (linkSync gives EPERM): the signing key is still created, private, with no temp left behind.
r="$(cd "$ROOT/loki-ts" && env -u LOKI_RECEIPT_SIGNING_KEY LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/nolink/k.pem" bun -e 'const fs = require("node:fs"); fs.linkSync = () => { throw Object.assign(new Error("no hard links"), { code: "EPERM" }); }; const s = await import("./src/util/receipt_signer.ts"); const made = s.loadSigningKey() !== null; console.log([made, made && (fs.statSync(process.env.LOKI_RECEIPT_SIGNING_KEY_FILE).mode & 0o777).toString(8), fs.readdirSync(process.env.PP + "/nolink").join("+")].join(","));' 2>&1 | tail -1)"
[ "$r" = "true,600,k.pem" ] && ok "signing key: created where the filesystem has no hard links" || bad "signing key with no hard links gave: $r"
r="$(cd "$ROOT/loki-ts" && env RUN="$T/old-passport/.loki/runs/e10-old" bun -e 'const fs = await import("node:fs"), b = await import("./src/util/receipt_bundle.ts"); fs.mkdirSync(process.env.RUN, { recursive: true }); fs.copyFileSync("../tests/min/fixtures/receipt-without-proof/receipt.json", process.env.RUN + "/receipt.json"); const p = await b.buildPassport(process.env.RUN, process.env); console.log(p.missing ?? "issued");' 2>&1 | tail -1)"
case "$r" in "not issued: run outcome NOT_PROVEN (its receipt holds no record of a check that fails without the change"*) ok "passport: a run sealed VERIFIED with no proof record is told why it gets none" ;; *) bad "passport reason for an older VERIFIED run: $r" ;; esac
r="$(pp "$PP/leak" "$PP/k.pem")"
case "$r" in MISSING*"local paths"*) ok "passport: a receipt holding \$HOME is not published" ;; *) bad "leaked-path passport leg gave: $r" ;; esac
r="$(pp "$PP/good" "$PP/k.pem" LOKI_PR_PASSPORT=0)"
case "$r" in MISSING*"LOKI_PR_PASSPORT=0"*) ok "passport: LOKI_PR_PASSPORT=0 turns it off" ;; *) bad "disabled passport leg gave: $r" ;; esac

# ADR-0007 receipt record (receipt_record.ts, receipt_surface.ts): the per-run marker, cost only on a private repository, the trust
# classification against receipts.trusted_keys, the loki.yaml switches, the remote run list with a fake gh, and anyVerdict passports.
cat > "$PP/rr.ts" <<'TS'
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const root = process.env.RT_ROOT!, pp = process.env.PP!;
const s = await import(`${root}/loki-ts/src/util/receipt_surface.ts`), rr = await import(`${root}/loki-ts/src/util/receipt_record.ts`), b = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`);
const out: string[] = [], say = (k: string, v: unknown): void => { out.push(`${k}=${String(v)}`); };
const base = { verdict: "VERIFIED", draft: false, draftReason: null, notProven: [], receiptSha256: null, runId: "e10-fr08-r1" };
const c0 = s.renderReceiptComment({ ...base, costUsd: 1.5, publicRepo: false }), c1 = s.renderReceiptComment({ ...base, costUsd: 1.5, publicRepo: true }), c2 = s.renderReceiptComment({ ...base, costUsd: 1.5, publicRepo: null });
say("line1", c0.split("\n")[0]); say("line2", c0.split("\n")[1]); say("runid", s.runIdOfComment(c0));
say("costPrivate", c0.includes("- Cost: $1.50")); say("costPublic", c1.includes("Cost")); say("costUnknown", c2.includes("Cost"));
say("badIdNoMark", s.renderReceiptComment({ ...base, runId: "a b\"c" }).includes("loki-receipt-run"));
const pub = readFileSync(`${pp}/pub.jwk`, "utf8").trim(), pub2 = readFileSync(`${pp}/pub2.jwk`, "utf8").trim();
const good = readFileSync(`${pp}/good/comment.md`, "utf8");
const k1 = rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n    - '${pub}'\n`]).keys, k2 = rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n    - '${pub2}'\n`]).keys;
say("verified", rr.classifyReceiptComment(good, k1).trust); say("unchecked", rr.classifyReceiptComment(good, k2).trust);
say("noEnvelope", rr.classifyReceiptComment(c0, k1).trust);
const env = s.passportsIn(good)[0]!.envelope, e = JSON.parse(env), i = Math.floor(e.payload.length / 2);
e.payload = e.payload.slice(0, i) + (e.payload[i] === "B" ? "C" : "B") + e.payload.slice(i + 1);
say("tampered", rr.classifyReceiptComment(good.replace(env, JSON.stringify(e)), k1).trust);
say("otherRun", rr.classifyReceiptComment(good.replace("<!-- loki-receipt-run: e10-fr08-r1 -->", "<!-- loki-receipt-run: other-run -->"), k1).trust);
const j = JSON.parse(pub) as { x: string };
const flow = rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n    - {kty: OKP, crv: Ed25519, x: ${j.x}}\n    - {kty: OKP, crv: Ed25519, x: ${j.x}, d: secret}\n    - not a key\n`]);
say("flowKeys", flow.keys.size); say("flowBad", flow.bad.length);
// A double-quoted key split with a trailing backslash (what a YAML rewrite emits), and dashes at the key's own indent.
const dq = JSON.stringify(pub), cut = dq.indexOf(",") + 1;
say("splitKey", rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n    - ${dq.slice(0, cut)}\\\n      ${dq.slice(cut)}\n`]).keys.size);
say("flatDash", rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n  - '${pub}'\n`]).keys.size);
const yd = `${pp}/yaml`; mkdirSync(yd, { recursive: true });
say("defaults", `${rr.receiptCommentOn(yd)}`);
writeFileSync(`${yd}/loki.yaml`, "receipts:\n  pr_comment: false\npr:\n  draft_early: false\n");
say("off", `${rr.receiptCommentOn(yd)}`);
// The switches are read at the run's base commit: an edit in the working tree (what the run's agent can make) does not count; no base reads the tree.
const gy = (...a: string[]): string => String(spawnSync("git", ["-C", yd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).stdout ?? "").trim();
gy("init", "-q"); writeFileSync(`${yd}/README`, "r\n"); gy("add", "README"); gy("commit", "-qm", "base"); const base0 = gy("rev-parse", "HEAD");
say("atBaseTreeOff", `${rr.receiptCommentOn(yd, base0)}`);
gy("add", "loki.yaml"); gy("commit", "-qm", "off"); const base1 = gy("rev-parse", "HEAD");
writeFileSync(`${yd}/loki.yaml`, "receipts:\n  pr_comment: true\npr:\n  draft_early: true\n");
say("atBaseOff", `${rr.receiptCommentOn(yd, base1)}`);
say("noBaseTree", `${rr.receiptCommentOn(yd, null)}`);
const gh = (args: string[]): { ok: boolean; out: string } => args[1]!.startsWith("repos/o/r/pulls") ? { ok: true, out: "7\thttps://github.com/o/r/pull/7\topen\ttrue\t\tloki/issue-3\t2026-12-10T00:00:00Z\n8\thttps://github.com/o/r/pull/8\tclosed\tfalse\t2026-12-09T00:00:00Z\tloki/e10-x\t2026-12-09T00:00:00Z\n" }
  : args[1]!.startsWith("repos/o/r/issues/7/") ? { ok: true, out: `${JSON.stringify(good)}\n` } : { ok: true, out: "" };
const lr = rr.listRemoteRuns("o/r", k1, gh);
say("remote", "error" in lr ? lr.error : lr.runs.map((r: { pr: number; state: string; runId: string | null; trust: string }) => `${r.pr}:${r.state}:${r.runId}:${r.trust}`).join(","));
const down = rr.listRemoteRuns("o/r", k1, () => ({ ok: false, out: "" }));
say("down", "error" in down);
const pa = await b.buildPassport(`${pp}/bad/.loki/runs/e10-fr08-r1`, process.env, { anyVerdict: true });
say("anyVerdict", "missing" in pa ? `missing:${pa.missing}` : `ok:${pa.verdict}`);
if (!("missing" in pa)) say("recordHead", s.renderReceiptComment({ ...base, verdict: "NOT_PROVEN", passport: pa }).includes("It shows what the run reported, not that the change works."));
// A public repository: the summary leaves cost out, the signed envelope keeps it, and the comment says so in one line naming receipts.pr_comment: false.
if (!("missing" in pa)) say("envelopeCostNote", [true, false, null].map((pr) => s.renderReceiptComment({ ...base, costUsd: 1.5, publicRepo: pr, passport: pa }).includes("includes this run's cost figures")).join(","));
say("noEnvelopeNoNote", c1.includes("cost figures"));
console.log(out.join("\n"));
TS
r="$(cd "$ROOT/loki-ts" && env PP="$PP" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bun "$PP/rr.ts" 2>&1)"
want='line1=<!-- loki-receipt -->
line2=<!-- loki-receipt-run: e10-fr08-r1 -->
runid=e10-fr08-r1
costPrivate=true
costPublic=false
costUnknown=false
badIdNoMark=false
verified=verified
unchecked=unchecked
noEnvelope=unverified
tampered=unverified
otherRun=unverified
flowKeys=1
flowBad=2
splitKey=1
flatDash=1
defaults=true
off=false
atBaseTreeOff=true
atBaseOff=false
noBaseTree=true
remote=7:draft:e10-fr08-r1:verified,8:merged:null:unverified
down=true
anyVerdict=ok:NOT_PROVEN
recordHead=true
envelopeCostNote=true,false,false
noEnvelopeNoNote=false'
[ "$r" = "$want" ] && ok "receipt record: per-run marker, private-only cost, verified/unchecked/unverified, loki.yaml switches, remote list, signed record for NOT_PROVEN" || bad "receipt record legs gave: $r"
# The push script keys the receipt upsert on the run marker and has a pr-close mode (static: the gh calls need a network).
grep -qF '_e10_key="$_e10_rk"' "$ROOT/autonomy/lib/engine10-push.sh" && grep -qF 'select(.body | contains(\"$_e10_key\"))' "$ROOT/autonomy/lib/engine10-push.sh" && grep -qE '^    pr-close\)$' "$ROOT/autonomy/lib/engine10-push.sh" \
    && ok "push script: receipt upsert keyed on the run marker; pr-close mode present" || bad "push script: run-keyed receipt upsert or pr-close missing"
# R1 (#682, OUTBOUND-EVIDENCE-MASK): a receipt whose evidence fields were built from proof output holding a JWT and a GitHub-shaped token. The fields are masked
# (no canary in the receipt), the receipt still verifies (the passport is issued only for a receipt that verifies locally), receipt_sha256 recomputes, the
# signature is still a JWT, and the passport in the rendered comment verifies offline and decodes to the same receipt. Plant M1 above.
mkdir -p "$PP/canary"; mk "$PP/canary" "$PP/k.pem" MK_CANARY=1
r="$(pp "$PP/canary" "$PP/k.pem")"
case "$r" in "OK n=1 head=$HEAD_SHA") ok "R1 canary: the masked receipt verifies and its passport is built and parsed back ($r)" ;; *) bad "R1 canary passport gave: $r" ;; esac
r="$(verdict --pubkey "$PP/canary/pubkey.jwk" "$PP/canary/receipt.dsse.json")"
[ "$r" = "0 VERIFIED" ] && ok "R1 canary: the passport from the rendered comment verifies offline" || bad "R1 canary passport verify gave: $r"
r="$(cd "$ROOT/loki-ts" && RC_DIR="$PP/canary" bun -e 'const { readFileSync } = await import("node:fs"); const v = await import("./src/engine10/verify_cmd.ts"); const d = process.env.RC_DIR!, text = readFileSync(d + "/.loki/runs/e10-fr08-r1/receipt.json", "utf8"), r = JSON.parse(text); const { verification, receipt_sha256, ...rest } = r; const env = JSON.parse(readFileSync(d + "/receipt.dsse.json", "utf8")), pl = JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")); const can = ["JhbGciOiJIUzI1NiIs", "A1b2C3d4E5"]; console.log([can.filter((c) => JSON.stringify(rest).includes(c)).length, v.computeReceiptHash({ ...rest }) === receipt_sha256, String(verification.jwt).startsWith("eyJ"), JSON.stringify(pl.predicate) === JSON.stringify(r), r.issue_acceptance.length, r.own_proof.before[0].lines.length].join(","));' 2>&1 | tail -1)"
[ "$r" = "0,true,true,true,2,1" ] && ok "R1 canary: no token in the receipt outside its signature, receipt_sha256 recomputes, verification.jwt is a JWT, the passport payload is the receipt ($r)" || bad "R1 canary receipt check gave: $r"

# IF1 (PR receipt comment, 11.215.0 to 11.216.1): the pr stage builds the comment while the run is still publishing. Its log ends
# receipt.sealed, the signed checkpoint log.sealed, stage.started pr, pr.opened, with no run.completed yet. The FR08 legs above copy
# the demo log and delete log_seal, so the seal check never ran and the real runs' crash ("undefined is not an object (evaluating
# '$.type')", verify_cmd.ts checkLogSeal reading events[-1]) and the UNCHECKED that followed it were never seen. Here each verdict gets
# a run directory in that exact state, signed with a throwaway key; the comment must carry an envelope that verifyEnvelopeWith accepts and
# that classifyReceiptComment reads as unchecked (key not listed) and verified (key listed). Plain verify of that log stays UNCHECKED.
#   IF1a verify_cmd.ts checkLogSeal: drop the `done >= 0 &&` guard; every IF1 verdict reads "passport not issued: undefined is not an object".
#   IF1b verify_cmd.ts checkLogSeal: drop the in-flight return; every IF1 verdict reads "receipt is UNCHECKED locally".
#   IF1c receipt_surface.ts passportLines: say "not signed" for a comment that carries no copy; the IF1 signed leg fails.
#   IF1d stages/pr.ts: drop the notProvenOut.push(unsigned); the IF1 pr-stage wiring leg fails.
cat > "$PP/inflight.ts" <<'TS'
// inflight.ts <out> <verdict>: a run directory as the pr stage sees it, then the comment built from it, checked as a reader would.
import { createHash, createPublicKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, pp = process.env.PP!, [out, verdict] = process.argv.slice(2) as [string, string];
const v = await import(`${root}/loki-ts/src/engine10/verify_cmd.ts`), sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`);
const b = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`), s = await import(`${root}/loki-ts/src/util/receipt_surface.ts`), rr = await import(`${root}/loki-ts/src/util/receipt_record.ts`);
const fx = `${root}/skills/fixtures/demo-receipt`, runId = `e10-if1-${verdict.toLowerCase()}`, dir = `${out}/.loki/runs/${runId}`;
mkdirSync(dir, { recursive: true });
const r = JSON.parse(readFileSync(`${fx}/receipt.json`, "utf8"));
r.run_id = runId; r.verdict = verdict; r.log_seal = true; delete r.verification; delete r.receipt_sha256;
r.proof = (await import(`${root}/tests/min/fixtures/proof.ts`)).PROOF;
r.receipt_sha256 = v.computeReceiptHash(r);
const sig = sg.signReceipt(runId, r.receipt_sha256); r.verification = { jwt: sig.jwt, kid: sig.kid };
writeFileSync(`${dir}/receipt.json`, JSON.stringify(r, null, 2));
const key = sg.loadSigningKey(false)!, kid = sg.kidOf(createPublicKey(key)), h = createHash("sha256"), lines: string[] = [];
const add = (e: Record<string, unknown>): void => { const l = JSON.stringify(e); lines.push(l); h.update(`${l}\n`); };
const demo = readFileSync(`${fx}/events.jsonl`, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
let seq = 0;
const ev = (type: string, stage: string | null, data: Record<string, unknown>): Record<string, unknown> => ({ v: 1, seq: seq++, ts: "2026-12-10T00:00:00.000Z", run: runId, type, stage, data });
const checkpoint = (): void => { const sha = h.copy().digest("hex"); add(ev("log.sealed", null, { kid, events_sha256: sha, tampered: false, sig: sign(null, Buffer.from(`${sha}:false`), key).toString("base64url") })); };
for (const e of demo) { // the demo log up to the end of seal, with this receipt's hash on its receipt.sealed and the supervisor's signed checkpoint right after it (Supervisor.checkpoint)
  if (e["type"] === "run.completed") break;
  if (e["type"] === "log.sealed") continue; // signed by the demo's own key: checkpoint() writes this run's
  add({ ...e, seq: seq++, ...(e["type"] === "receipt.sealed" ? { data: { ...(e["data"] as object), receipt_sha256: r.receipt_sha256 } } : {}) });
  if (e["type"] === "receipt.sealed") checkpoint();
}
add(ev("stage.started", "pr", {})); add(ev("pr.opened", "pr", { url: "https://github.com/o/r/pull/1", draft: verdict !== "VERIFIED", existing: false }));
writeFileSync(`${dir}/events.jsonl`, `${lines.join("\n")}\n`);
const pub = createPublicKey(key), k1 = new Map([[kid, pub]]), k2 = rr.trustedKeysFrom([`receipts:\n  trusted_keys:\n    - '${readFileSync(`${pp}/pub2.jwk`, "utf8").trim()}'\n`]).keys;
let plain: string; try { plain = (await v.verifyReceipt(`${dir}/receipt.json`, { pubkey: pub })).verdict; } catch (e) { plain = `threw ${(e as Error).message}`; }
const p = await b.buildPassport(dir, process.env, { anyVerdict: true, inFlight: true });
if ("missing" in p) { console.log(`plain=${plain} MISSING ${p.missing}`); process.exit(0); }
const body = s.renderReceiptComment({ verdict, draft: verdict !== "VERIFIED", draftReason: null, notProven: [], receiptSha256: r.receipt_sha256, runId, passport: p });
const found = s.passportsIn(body);
const env = found.length === 1 ? v.verifyEnvelopeWith(JSON.parse(found[0]!.envelope), pub).verdict : `blocks=${found.length}`;
console.log(`plain=${plain} envelope=${env} unlisted=${rr.classifyReceiptComment(body, k2).trust} listed=${rr.classifyReceiptComment(body, k1).trust} verdict=${p.verdict}`);
TS
for V in VERIFIED NOT_PROVEN FAILED; do
    mkdir -p "$PP/if1-$V"
    r="$(cd "$ROOT/loki-ts" && env PP="$PP" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bun "$PP/inflight.ts" "$PP/if1-$V" "$V" 2>&1 | tail -1)"
    [ "$r" = "plain=UNCHECKED envelope=VERIFIED unlisted=unchecked listed=verified verdict=$V" ] \
        && ok "IF1 $V run at the pr stage (checkpoint sealed, no run.completed yet): the comment carries an envelope that verifies; unchecked unlisted, verified listed" \
        || bad "IF1 $V in-flight comment gave: $r"
done
r="$(cd "$ROOT/loki-ts" && bun -e 'const s = await import("./src/util/receipt_surface.ts"); const c = (signed, missing) => s.renderReceiptComment({ verdict: "VERIFIED", draft: false, draftReason: null, notProven: [], receiptSha256: "ab".repeat(32), runId: "e10-if1", signed, passport: { missing } }); const no = c(false, "no receipt signing key on this machine; passport not issued"), yes = c(true, "receipt holds local paths; passport not published"); console.log([no.includes("The record of this run is not signed (no signing key was found where it ran)"), yes.includes("The record of this run is signed"), yes.includes("not signed"), yes.includes("it names folders of the machine the run worked on, and those stay there"), s.unsignedReceiptNote({ missing: "why" }), s.unsignedReceiptNote({ envelope: "e", jwk: "j", kid: "k", head: "h" })].join(","));' 2>&1 | tail -1)"
[ "$r" = "true,true,false,true,the receipt comment carries no copy of the signed record: why," ] && ok "IF1 signed: the comment says not signed only for a record with no signature; a signed record whose copy stays home is said to be signed, with why the copy is missing" || bad "IF1 signed comment gave: $r"
# The pr stage puts that line in the run's not-proven list and a receipt.unsigned event whenever a comment is posted to a pull request (static: runPr needs a forge).
PRS="$ROOT/loki-ts/src/engine10/stages/pr.ts"
grep -qF 'const unsigned = commentOn && !localOk ? unsignedReceiptNote(passport) : null;' "$PRS" && grep -qF 'if (unsigned) { notProvenOut.push(unsigned); ctx.emit("receipt.unsigned", "pr", { reason: unsigned }); }' "$PRS" && grep -qF 'buildPassport(ctx.runDir, process.env, { anyVerdict: true, inFlight: true })' "$PRS" && grep -qF '"receipt.unsigned",' "$ROOT/loki-ts/src/engine10/types.ts" \
    && ok "IF1 pr stage: verifies in flight, and an unsigned comment adds the not-proven line and a receipt.unsigned event" || bad "IF1 pr stage wiring for an unsigned comment is missing"

# Review queue: a fake gh serves 7 loki/* PRs and 1 other PR; the real CLI (from source) judges them.
cat > "$PP/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
G="$GH_FIX"; args=(); skip=0
for x in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; if [ "$x" = --repo ]; then skip=1; continue; fi; args+=("$x"); done
set -- "${args[@]}"
case "$1 $2" in
    "pr list") cat "$G/list.json" ;;
    "pr checks")
        if [ -s "$G/next-trust" ]; then
            mv "$G/next-trust" "$PP/registered/loki.yaml" || exit 1
            exit 8
        fi
        rc="$(cat "$G/checks-$3" 2>/dev/null || echo 0)"; [ "$rc" = 1 ] && echo "ci fail"; exit "$rc" ;;
    "pr diff") cat "$G/diff-$3.patch" ;;
    "pr view") case "$*" in *comments*) cat "$G/comments-$3.txt" 2>/dev/null ;; *headRefOid*) cat "$G/head-$3" ;; *isDraft*) echo false ;; *headRefName*) cat "$G/branch-$3" 2>/dev/null ;; *mergeStateStatus*) cat "$G/mstate-$3" 2>/dev/null ;; esac ;;
    "pr update-branch") [ -s "$G/head-after-$3" ] && cp "$G/head-after-$3" "$G/head-$3"; exit 0 ;;
    "pr edit"|"pr merge"|"label create") exit 0 ;;
    *) exit 1 ;;
esac
GH
chmod +x "$PP/bin/gh"
export GH_FIX="$PP/gh" GH_LOG="$PP/gh.log"
printf 'diff --git a/src/greet.js b/src/greet.js\nindex 111..222 100644\n--- a/src/greet.js\n+++ b/src/greet.js\n@@ -1,1 +1,2 @@\n old\n+new line\ndiff --git a/tests/greet.test.js b/tests/greet.test.js\nnew file mode 100644\n--- /dev/null\n+++ b/tests/greet.test.js\n@@ -0,0 +1,2 @@\n+test\n+x\n' > "$PP/gh/diff-low.patch"
printf 'diff --git a/src/auth/login.ts b/src/auth/login.ts\nindex 111..222 100644\n--- a/src/auth/login.ts\n+++ b/src/auth/login.ts\n@@ -1,1 +1,2 @@\n old\n+new line\n' > "$PP/gh/diff-auth.patch"
OTHER_SHA="cccccccccccccccccccccccccccccccccccccccc"
python3 -I - "$PP/gh" "$HEAD_SHA" "$OTHER_SHA" <<'PY'
import json, shutil, sys
g, h, o = sys.argv[1:4]
def pr(n, oid=h, draft=False, head=None):
    return {"number": n, "title": f"PR {n}", "url": f"https://github.com/o/r/pull/{n}", "headRefName": head or f"loki/r{n}", "headRefOid": oid,
            "baseRefName": "main", "baseRefOid": "b" * 40, "isDraft": draft, "labels": [], "additions": 3, "deletions": 0, "changedFiles": 2}
rows = [pr(1), pr(2, oid=o), pr(3), pr(4), pr(5, draft=True), pr(6), pr(7), pr(8, head="feature/x")]
json.dump(rows, open(g + "/list.json", "w"))
for n in range(1, 9):
    shutil.copy(g + ("/diff-auth.patch" if n == 3 else "/diff-low.patch"), f"{g}/diff-{n}.patch")
open(g + "/checks-6", "w").write("1")
PY
cp "$PP/good/comment.md" "$PP/gh/comments-1.txt"
for n in 2 3 5 6; do cp "$PP/good/comment.md" "$PP/gh/comments-$n.txt"; done
printf '## Loki receipt\n- Passport: not issued: run outcome NOT_PROVEN\n' > "$PP/gh/comments-4.txt"
pp "$PP/other" "$PP/k2.pem" >/dev/null; cp "$PP/other/comment.md" "$PP/gh/comments-7.txt"
queue() { (cd "$PP/good" && env PATH="$PP/bin:$PATH" LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" LOKI_RISK_TIER=low LOKI_RISK_OVERRIDE_REASON=x bash "$ROOT/bin/loki" review queue "$@"); }
: > "$GH_LOG"
queue --help >/dev/null 2>&1; [ ! -s "$GH_LOG" ] && ok "review queue: --help makes no gh call" || bad "review queue --help called gh: $(cat "$GH_LOG")"
qout="$(queue --repo o/r --pubkey "$PP/pub.jwk" --json --mark 2>"$PP/queue.err")"; qrc=$?
[ "$qrc" = 0 ] && ok "review queue: exit 0" || bad "review queue exit $qrc: $(cat "$PP/queue.err")"
facts="$(printf '%s' "$qout" | python3 -I -c '
import json, sys
d = json.load(sys.stdin); by = {e["number"]: e for e in d}
rk = lambda n: by[n]["rank"]
print("ready=" + ",".join(str(e["number"]) for e in d if e["ready"]))
print("count=%d absent8=%s" % (len(d), 8 not in by))
print("r2=" + ";".join(by[2]["reasons"])); print("r4=" + ";".join(by[4]["reasons"])); print("r5=" + ";".join(by[5]["reasons"])); print("r6=" + ";".join(by[6]["reasons"]))
print("tier3=%s first=%s" % (by[3]["risk"]["tier"], rk(3) < min(rk(n) for n in (2, 4, 5, 6, 7))))
print("p7=" + by[7]["passport"]["status"] + " p1=" + by[1]["passport"]["status"] + " p2=" + by[2]["passport"]["status"])
print("rank1=%d" % rk(1))
' 2>&1)"
has "review queue: only PR 1 is READY" "$facts" "ready=1
"
has "review queue: 7 Loki PRs listed, the non-Loki PR is absent" "$facts" "count=7 absent8=True"
has "review queue: a passport for another commit names both commits" "$facts" "r2=passport is for commit ${HEAD_SHA:0:7}, PR head is ccccccc"
has "review queue: no passport is said plainly" "$facts" "r4=no proof passport"
has "review queue: a draft is named" "$facts" "r5=PR is a draft"
has "review queue: red CI is named" "$facts" "r6=CI checks failing"
has "review queue: the auth PR is high risk and outranks the low-risk needs-review rows (LOKI_RISK_TIER=low in the env is ignored)" "$facts" "tier3=high first=True"
has "review queue: a passport from an untrusted key is unchecked, not verified" "$facts" "p7=unchecked"
has "review queue: a wrong-commit passport is stale" "$facts" "p2=stale"
has "review queue: READY ranks first" "$facts" "rank1=1"
nadd="$(grep -c -- "--add-label loki-ready" "$GH_LOG")"
grep -q "^pr edit 1 --repo o/r --add-label loki-ready$" "$GH_LOG" && [ "$nadd" = 1 ] && ok "review queue: --mark labels only the READY PR" || bad "review queue --mark log: $(grep -- 'label' "$GH_LOG")"
qtxt="$(queue --repo o/r --pubkey "$PP/pub.jwk" 2>/dev/null)"
has "review queue: READY text carries the 60-second summary and the next step" "$qtxt" "Next: gh pr review 1 --approve && loki merge pr 1 --require-verified"
has "review queue: READY text says what is not proven" "$qtxt" "Not proven: "
has "review queue: a needs-review row is one line" "$qtxt" "#3 NEEDS REVIEW high risk: "
case "$qtxt" in *"risk: risk tier"*) bad "review queue: a row says its risk twice: $qtxt" ;; *) ok "review queue: a row says its risk once" ;; esac

# Merge gate: --require-verified accepts a Loki 10 run receipt whose head_sha is the PR head, judged by `loki verify`.
gate() { # gate <repoDir> <PR head sha> -> merge output
    printf '%s' "$2" > "$PP/gh/head-1"; : > "$GH_LOG"
    (cd "$1" && env PATH="$PP/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bash "$ROOT/bin/loki" merge pr 1 --require-verified 2>&1)
}
out="$(gate "$PP/good" "$HEAD_SHA")"
has "merge gate: a verified Loki 10 receipt for the PR head merges" "$out" "1: merged"
grep -q "^pr merge 1 --squash --match-head-commit $HEAD_SHA$" "$GH_LOG" && ok "merge gate: gh pr merge is pinned to the PR head" || bad "merge gate log: $(cat "$GH_LOG")"
# back on main after a run, the checkout does not hold the PR head: the merge names the commit, so it still merges, and only at that head
mkdir -p "$PP/onmain"; cp -R "$PP/good/.loki" "$PP/onmain/"; git -C "$PP/onmain" init -q; git -C "$PP/onmain" -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m x
out="$(gate "$PP/onmain" "$HEAD_SHA")"
grep -q "^pr merge 1 --squash --match-head-commit $HEAD_SHA$" "$GH_LOG" && ok "merge gate: from a checkout on another commit it merges, pinned to the PR head" || bad "merge gate from another commit: $out"
out="$(gate "$PP/good" "$OTHER_SHA")"
has "merge gate: a PR head the receipt does not name is refused" "$out" "gate: head"
grep -q "^pr merge" "$GH_LOG" && bad "merge gate: merged a PR head with no receipt" || ok "merge gate: no gh pr merge for a stale head"
out="$(gate "$PP/bad" "$HEAD_SHA")"
has "merge gate: a NOT PROVEN run receipt is refused as a verdict" "$out" "gate: verdict"
grep -q "^pr merge" "$GH_LOG" && bad "merge gate: merged a NOT PROVEN run" || ok "merge gate: no gh pr merge for a NOT PROVEN run"

# The merge queue (loki merge run): a Loki pull request (head branch loki/<run id>) needs the same VERIFIED receipt as `merge pr --require-verified`;
# any other pull request keeps merging on green checks alone and the queue says it carries no Loki receipt; an unreadable branch counts as Loki's.
mkdir -p "$PP/norcpt/.loki"
qrun() { # qrun <repoDir> <branch or empty> [--dry-run] -> queue output
    printf '%s' "$HEAD_SHA" > "$PP/gh/head-1"; printf '%s' "$2" > "$PP/gh/branch-1"; : > "$GH_LOG"
    (cd "$1" && printf '1\n' > .loki/merge-queue && env PATH="$PP/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bash "$ROOT/bin/loki" merge run ${3:+"$3"} 2>&1)
}
nomerge() { grep -q "^pr merge" "$GH_LOG" && bad "$1: merged" || ok "$1: no gh pr merge"; }
out="$(qrun "$PP/good" loki/e10-q1)"
has "merge queue: a Loki pull request with a VERIFIED receipt for its head merges" "$out" "#1: merged"
grep -q "^pr merge 1 --squash --match-head-commit $HEAD_SHA$" "$GH_LOG" && ok "merge queue: gh pr merge is pinned to the PR head" || bad "merge queue log: $(cat "$GH_LOG")"
case "$out" in *"carries no Loki receipt"*) bad "merge queue: a Loki pull request was called receipt-less: $out" ;; *) ok "merge queue: a Loki pull request is not called receipt-less" ;; esac
out="$(qrun "$PP/norcpt" loki/e10-q2)"
has "merge queue: a Loki pull request with no receipt is refused at gate: head" "$out" "#1: not merged, gate: head"
has "merge queue: the refused Loki pull request stays queued" "$out" "#1: left in queue"
nomerge "merge queue: Loki pull request with no receipt"
out="$(qrun "$PP/bad" loki/e10-q3)"
has "merge queue: a Loki pull request whose run is NOT PROVEN is refused at gate: verdict" "$out" "gate: verdict"
nomerge "merge queue: Loki pull request with a NOT PROVEN receipt"
# A CLI success is not by itself a signed VERIFIED run for this exact head.
mk "$PP/already" "$PP/k.pem" MK_VERDICT=ALREADY_SATISFIED
mk "$PP/unsigned" "$PP/k.pem"
python3 -I - "$PP/unsigned/.loki/runs/e10-fr08-r1/receipt.json" <<'PY'
import json,sys
with open(sys.argv[1]) as f:
    r=json.load(f)
r["verification"]={"jwt": None, "kid": None}
with open(sys.argv[1],"w") as f:
    json.dump(r,f)
PY
out="$(LOKI_VERIFY_ALLOW_UNSIGNED=1 qrun "$PP/unsigned" loki/e10-q3)"
has "merge queue: allowing unsigned inspection cannot authorize a merge" "$out" "gate: verdict"
nomerge "merge queue: unsigned"
out="$(qrun "$PP/already" loki/e10-q3)"
has "merge queue: ALREADY_SATISFIED is distinct from a VERIFIED change" "$out" "gate: verdict"
nomerge "merge queue: already satisfied"
out="$(LOKI_DIR="$PP/good/.loki" qrun "$PP/bad" loki/e10-q3)"
has "merge queue: a receipt in another run store cannot verify the local receipt" "$out" "gate: verdict"
nomerge "merge queue: different run store"
mkdir -p "$PP/copied/.loki/runs"
cp -R "$PP/good/.loki/runs/e10-fr08-r1" "$PP/copied/.loki/runs/e10-copy"
out="$(qrun "$PP/copied" loki/e10-q3)"
has "merge queue: the signed run must match the folder" "$out" "gate: verdict"
nomerge "merge queue: copied receipt"
mkdir -p "$PP/linked/.loki/runs"
ln -s "$PP/good/.loki/runs/e10-fr08-r1" "$PP/linked/.loki/runs/e10-fr08-r1"
out="$(qrun "$PP/linked" loki/e10-q3)"
has "merge queue: a link to another run store cannot verify a local receipt" "$out" "gate: verdict"
nomerge "merge queue: linked receipt"
out="$(LOKI_DIR="$PP/bad/.loki" qrun "$PP/good" loki/e10-q3)"
has "merge queue: another store does not displace the actual local receipt" "$out" "#1: merged"
cp -R "$PP/good/.loki/runs/e10-fr08-r1" "$PP/copied/.loki/runs/"
out="$(qrun "$PP/copied" loki/e10-q3)"
has "merge queue: a good receipt cannot hide a conflicting receipt" "$out" "disagree"
nomerge "merge queue: conflicting local receipts"
mkdir -p "$PP/registered"
cp -R "$PP/good/.loki" "$PP/registered/"
printf 'receipts:\n  trusted_keys:\n    - %s\n' "$(cat "$PP/pub2.jwk")" > "$PP/registered/loki.yaml"
out="$(qrun "$PP/registered" loki/e10-q3)"
has "merge queue: signature outside the repository trust list" "$out" "gate: verdict"
nomerge "merge queue: unregistered key"
printf 'receipts:\n  trusted_keys:\n    - %s\n' "$(cat "$PP/pub.jwk")" > "$PP/registered/loki.yaml"
out="$(qrun "$PP/registered" loki/e10-q3)"
has "merge queue: the registered signing key counts" "$out" "#1: merged"
# Pending once, then green. The registered key changed during the wait.
printf 'receipts:\n  trusted_keys:\n    - %s\n' "$(cat "$PP/pub2.jwk")" > "$PP/gh/next-trust"
out="$(LOKI_MERGE_POLL_S=0 LOKI_MERGE_MAX_POLLS=2 qrun "$PP/registered" loki/e10-q3)"
[ "$(grep -c '^pr checks 1$' "$GH_LOG")" = 2 ] && ok "merge queue: the fixture observed pending then green" || bad "merge queue: missing pending check"
has "merge queue: signer removed while the checks were pending" "$out" "gate: verdict"
nomerge "merge queue: authority changed while waiting"
mkdir -p "$PP/onmain/inside"
out="$(gate "$PP/onmain/inside" "$HEAD_SHA")"
has "merge gate: a subdirectory still uses the repository root" "$out" "1: merged"

out="$(qrun "$PP/norcpt" '')"
has "merge queue: a branch that cannot be read is treated as Loki's and refused" "$out" "gate: head"
nomerge "merge queue: unreadable branch"
out="$(qrun "$PP/norcpt" feature/hand-written)"
has "merge queue: a pull request that is not Loki's merges on green checks" "$out" "#1: merged"
has "merge queue: and the queue says it carries no Loki receipt" "$out" "#1: not a Loki pull request, it carries no Loki receipt; merging on green checks alone"
out="$(qrun "$PP/norcpt" loki/e10-q5 --dry-run)"
has "merge queue --dry-run: names the receipt rule for a Loki pull request that needs no update" "$out" "#1: Loki pull request, needs no update, would merge only with a VERIFIED receipt for its current head"
nomerge "merge queue --dry-run"

# Two entries: PR 1 merges, and the base moves under PR 2. The stub's update-branch changes PR 2's head to OTHER_SHA, so a rebase would leave
# the receipt naming a head the pull request no longer has. A Loki pull request is checked at its current head and never rebased.
qrun2() { # qrun2 <repoDir> <branch of PR 2> <mergeStateStatus of PR 2> [--dry-run] -> queue output
    printf '%s' "$HEAD_SHA" > "$PP/gh/head-1"; printf '%s' "$HEAD_SHA" > "$PP/gh/head-2"; printf '%s' "$OTHER_SHA" > "$PP/gh/head-after-2"
    printf '%s' loki/e10-qa > "$PP/gh/branch-1"; printf '%s' "$2" > "$PP/gh/branch-2"; printf '%s' "$3" > "$PP/gh/mstate-2"; : > "$GH_LOG"
    (cd "$1" && printf '1\n2\n' > .loki/merge-queue && env PATH="$PP/bin:$PATH" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bash "$ROOT/bin/loki" merge run ${4:+"$4"} 2>&1; echo "queue file: $(tr '\n' ' ' < .loki/merge-queue)")
}
noupdate() { grep -q "^pr update-branch" "$GH_LOG" && bad "$1: the branch was updated" || ok "$1: the branch was not updated"; }
out="$(qrun2 "$PP/good" loki/e10-qb BEHIND)"
has "merge queue: the first Loki pull request merges" "$out" "#1: merged"
has "merge queue: a Loki pull request behind the base says the base moved and a fresh receipt is needed" "$out" "#2: the base moved and this Loki pull request needs an update to merge; its receipt names the old head, so the branch is left untouched and queued, and a fresh receipt for the updated head is needed"
has "merge queue: for a branch that is only behind it says no loki command writes a receipt" "$out" "#2: no loki command writes a receipt for a pull request that is only behind"
has "merge queue: the behind Loki pull request stays queued" "$out" "queue file: 2"
case "$out" in *"gate: head"*) bad "merge queue: the base-moved case was reported as a missing receipt: $out" ;; *) ok "merge queue: the base-moved case is not reported as a missing receipt" ;; esac
grep -q "^pr merge 2" "$GH_LOG" && bad "merge queue: merged the pull request that needs an update" || ok "merge queue: the pull request that needs an update was not merged"
noupdate "merge queue: Loki pull request behind the base"
out="$(qrun2 "$PP/good" loki/e10-qb DIRTY)"
has "merge queue: a conflicting Loki pull request is pointed at loki address" "$out" "#2: it conflicts with the base: run 'loki address <owner/repo#2> --post' on the branch"
noupdate "merge queue: conflicting Loki pull request"
out="$(qrun2 "$PP/good" loki/e10-qb CLEAN)"
has "merge queue: a second Loki pull request that needs no update merges at its head" "$out" "#2: merged"
grep -q "^pr merge 2 --squash --match-head-commit $HEAD_SHA$" "$GH_LOG" && ok "merge queue: the second merge is pinned to the verified head" || bad "merge queue log: $(cat "$GH_LOG")"
noupdate "merge queue: Loki pull request that needs no update"
out="$(qrun2 "$PP/good" feature/hand-written BEHIND)"
has "merge queue: a pull request that is not Loki's is still rebased behind a merged one" "$out" "#2: rebased onto new base"
has "merge queue: and then merges on green checks" "$out" "#2: merged"
out="$(qrun2 "$PP/good" loki/e10-qb BEHIND --dry-run)"
has "merge queue --dry-run: a Loki pull request behind the base would stay untouched and queued" "$out" "#2: Loki pull request, would not merge: it needs an update and its receipt names the old head; the branch stays untouched and queued"
nomerge "merge queue --dry-run (two entries)"
noupdate "merge queue --dry-run (two entries)"

# No jq: the gate cannot read a receipt and says so, not "no receipt".
mkdir -p "$PP/nojq"
for d in $(printf '%s' "$PATH" | tr ':' ' '); do for f in "$d"/*; do [ -x "$f" ] && [ -f "$f" ] && [ "${f##*/}" != jq ] && ln -s "$f" "$PP/nojq/${f##*/}" 2>/dev/null; done; done
printf '%s' "$HEAD_SHA" > "$PP/gh/head-1"; : > "$GH_LOG"
out="$(cd "$PP/good" && env PATH="$PP/bin:$PP/nojq" LOKI_RECEIPT_SIGNING_KEY_FILE="$PP/k.pem" bash "$ROOT/bin/loki" merge pr 1 --require-verified 2>&1)"
has "merge gate: a missing jq is named as the cause" "$out" "gate: head (jq is not installed"
case "$out" in *"no receipt in .loki/runs records"*) bad "merge gate: a missing jq was reported as no receipt: $out" ;; *) ok "merge gate: a missing jq is not reported as no receipt" ;; esac
nomerge "merge gate: no jq"


# --- F0 held_by: seal's reasons (the holds that keep the verdict below VERIFIED) are written into the receipt as held_by; a VERIFIED receipt has none ---
# Two engine runs on the stub provider: "wrong" (multiply() adds, calc.test.ts fails, no fix lands) and "done" (VERIFIED).
FIX="$ROOT/tests/min/fixtures/e2e"
hb_run() { # hb_run <name> <mode> -> prints the run's receipt path
    local d="$T/hb-$1"; mkdir -p "$d"; cp -R "$FIX/repo" "$d/repo"
    git -C "$d/repo" init -q -b main; git -C "$d/repo" config user.name e2e; git -C "$d/repo" config user.email e2e@example.invalid
    git -C "$d/repo" add calc.ts calc.test.ts bunfig.toml; git -C "$d/repo" commit -q -m base
    (cd "$d/repo" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" \
        E2E_STUB_MODE="$2" E2E_STUB_LOG="$d/stub.log" LOKI_RECEIPT_SIGNING_KEY_FILE="$d/k.pem" bash "$ROOT/bin/loki" "add a multiply(a, b) function to calc.ts" --no-pr >"$d/out" 2>&1)
    ls "$d"/repo/.loki/runs/*/receipt.json 2>/dev/null | head -1
}
HBW="$(hb_run wrong wrong)"; HBD="$(hb_run done done)"
HB="$(python3 -I - "$HBW" "$HBD" <<'PY'
import json, sys
def load(p):
    try: return json.load(open(p))
    except Exception: return None
w, d = load(sys.argv[1]), load(sys.argv[2])
if not w or not d: print("no receipt: wrong=%s done=%s" % (bool(w), bool(d))); sys.exit()
hb = w.get("held_by")
failing = sorted(c["name"] for c in w.get("checks", []) if c.get("result") == "fail")
held_fail = sorted(h["detail"] for h in (hb or []) if h.get("kind") == "check fails")
print("|".join([w["verdict"], "list" if isinstance(hb, list) and hb and all({"kind", "detail", "cause", "rule"} <= set(h) and isinstance(h.get("cause"), str) and h["cause"] for h in hb) else "none", "fails-match" if failing and held_fail == failing else "fails %s vs %s" % (held_fail, failing), d["verdict"], "absent" if "held_by" not in d else "present", "v%s,v%s" % (w.get("label_definition_version"), d.get("label_definition_version"))]))
PY
)"
case "$HB" in "FAILED|list|fails-match|VERIFIED|absent|v1,v1"|"NOT_PROVEN|list|fails-match|VERIFIED|absent|v1,v1") ok "F0 held_by: a run held below VERIFIED by a failing check carries held_by [{kind, detail, cause}] (cause a non-empty string) with one 'check fails' entry per failing check in the receipt; a VERIFIED receipt has no held_by; both name label definition version 1" ;; *) bad "F0 held_by gave: $HB" ;; esac
# The sealed line carries the same holds as kinds and causes ([] on VERIFIED), and `loki improve why` and `loki improve causes` read them back through
# the user's command without writing into the run folder. The outside record (a reviewed pull request merged as delivered that stood) is seeded here.
if [ -n "$HBW" ] && [ -n "$HBD" ]; then
HBE="$(python3 -I - "$HBW" "$HBD" <<'PY'
import json, os, sys
out = []
for p in sys.argv[1:]:
    r = json.load(open(p))
    ev = [json.loads(l) for l in open(os.path.join(os.path.dirname(p), "events.jsonl"))]
    d = [e for e in ev if e["type"] == "receipt.sealed"][-1]["data"]
    want = [{"kind": h["kind"], "cause": h["cause"]} for h in r.get("held_by", [])]
    out.append("same" if d.get("held_by") == want else "differs %s" % d.get("held_by"))
    out.append("empty" if d.get("held_by") == [] else "held")
    # no line was added for it: one receipt.sealed line, held_by on that line alone, and no key on it beside the known ones
    known = {"path", "receipt_sha256", "signed", "kid", "verdict", "not_proven", "held_by", "text_only", "route_line"}
    out.append("one" if [e["type"] for e in ev if "held_by" in e["data"]] == ["receipt.sealed"] and sum(e["type"] == "receipt.sealed" for e in ev) == 1 and set(d) <= known else "more %s" % sorted(set(d) - known))
print("|".join(out))
PY
)"
[ "$HBE" = "same|held|one|same|empty|one" ] && ok "held_by on the sealed line: the receipt's kinds and causes, no detail; [] on VERIFIED; no event line was added for it" || bad "held_by on the sealed line: $HBE"
HBR="$(dirname "$(dirname "$(dirname "$(dirname "$HBW")")")")"; HBID="$(basename "$(dirname "$HBW")")"
hb_sum() { find "$(dirname "$HBW")" -type f -exec shasum {} + | sort | shasum; }
hb_loki() { (cd "$HBR" && env LOKI_CONTROL=0 LOKI_NO_COMPLETIONS=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/hb-wrong/k.pem" bash "$ROOT/bin/loki" improve "$@" 2>&1); }
HB0="$(hb_sum)"; HBY="$(hb_loki why "$HBID")"
grep -q 'from the sealed record' <<<"$HBY" && grep -q 'stages: .*verify ' <<<"$HBY" && [ "$(hb_sum)" = "$HB0" ] && ok "loki improve why prints the time and rounds of a sealed run and leaves its folder as it was" || bad "improve why facts: $HBY"
# The packed package, its bundle built beside it (the worktree's own dist is left alone) and no source in it: the user's command prints the same facts.
if (cd "$T" && npm pack "$ROOT" --ignore-scripts --silent >"$T/hb-pack.name" 2>"$T/hb-pack.err") && mkdir -p "$T/hb-pkg" && tar -xzf "$T/$(tail -n 1 "$T/hb-pack.name")" -C "$T/hb-pkg"; then
    rm -rf -- "$T/hb-pkg/package/loki-ts/src" "$T/hb-pkg/package/loki-ts/dist"
    (cd "$ROOT/loki-ts" && bun build src/cli.ts --target=bun --splitting --outdir="$T/hb-pkg/package/loki-ts/dist" --entry-naming=loki.js >"$T/hb-build.out" 2>&1)
    HBP="$(cd "$HBR" && env LOKI_CONTROL=0 LOKI_NO_COMPLETIONS=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/hb-wrong/k.pem" bash "$T/hb-pkg/package/bin/loki" improve why "$HBID" 2>&1)"
    [ "$HBP" = "$HBY" ] && ok "the packed package prints the same facts as the checkout" || bad "packed improve why: $HBP"
else
    bad "npm pack: $(tail -n 3 "$T/hb-pack.err")"
fi
git -C "$HBR" remote add origin https://github.com/e2e/held.git
cat > "$T/hb-seed.ts" <<'TS'
const [root, repo, run] = process.argv.slice(2) as [string, string, string];
const r = await import(`${root}/loki-ts/src/util/repo_record.ts`);
const id = r.repoId(repo), dir = r.recordDir(id), url = "https://github.com/e2e/held/pull/1", at = "2026-01-01T00:00:00Z";
(await import("node:fs")).mkdirSync(dir, { recursive: true });
(await import("node:fs")).writeFileSync(`${dir}/record.json`, "{}\n", { flag: "a" });
r.appendRun(dir, { ev: "start", run_id: run, host_id: "h", source_id: "0000000000000000", path: repo, kind: "user", issue: null, branch: "b", started_at: at });
r.appendRun(dir, { ev: "end", run_id: run, host_id: "h", ended_at: at, verdict: "NOT_PROVEN", pr_url: url, pushed: true, worktree: "none", kept_reason: null, copy: null });
r.appendOutcome(dir, { v: 1, run_id: run, pr_url: url, read_at: "2026-03-01T00:00:00Z", verdict: "NOT_PROVEN", state: "merged", merged_at: at, delivered_head: null, final_head: null, edit: { kind: "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] }, reverted: false, checks: { sha: "a", passed: 1, failed: 0, pending: 0, other: 0 }, review: { others: 1, approvals: 1, asked: 1, rounds: 1, own: 0, open_minutes: 5 }, later_fix: false });
TS
bun "$T/hb-seed.ts" "$ROOT" "$HBR" "$HBID"
HBC="$(hb_loki causes)"
grep -q 'merged as delivered, reviewed, and stood' <<<"$HBC" && grep -Eq '\(Loki [^)]+\): 1 of 1 judged held a good change' <<<"$HBC" && ok "loki improve causes cuts the contradicted holds by Loki version and hold kind" || bad "improve causes cut: $HBC"
# A line added after the seal takes the run out of that cut; the log is put back for the rows below.
HBL="$(dirname "$HBW")/events.jsonl"; cp "$HBL" "$T/hb-events.jsonl"
python3 -I -c 'import json,sys; L=open(sys.argv[1]).read().splitlines(); e=json.loads(L[-1]); e.update(seq=e["seq"]+1, type="fix.round", stage="fix", data={"round": 1}); open(sys.argv[1],"a").write(json.dumps(e)+"\n")' "$HBL"
HBC="$(hb_loki causes)"; HBY="$(hb_loki why "$HBID")"; cp "$T/hb-events.jsonl" "$HBL"
grep -q 'the record does not check out' <<<"$HBY" && ! grep -q 'judged held a good change' <<<"$HBC" && ok "a run with a line added after its seal reads unknown and is left out of the cut" || bad "forged line: $HBY | $HBC"
fi

# --- #337 / #916 statement blocks and the published schema (util/statement_blocks.ts, schemas/statement.schema.json) ---
# Real receipts from the two stub runs above ($HBW wrong, $HBD done). Legs: S1 the five new keys are on both receipts and say what ran; S2 both validate against the
# schema (ajv), and so do a receipt with every block unknown and one that drops a required block fails; S3 the receipt sealed before this change (the pinned
# fixture, whose file hash is pinned here) has no new block and still verifies; S4 changing any new block in a signed receipt reads TAMPERED; S5 unknown blocks
# carry a reason, an override is printed, an external run names no model; S6 receipt.md prints the lines; S7 the schema's version, the version constant and the
# recorded hash agree.
# Plants: seal.ts: drop the statementBlocks spread (S1 and S2 fail); statement_blocks.ts: leave `override` empty (S5 fails); change one word in the schema
# without bumping version (S7 fails); statement_blocks.ts startedModels: return i.model (S5 started models); run_outputs.ts sealRefusal: drop the statementBlocks spread (S8); statement_blocks.ts endpointHost: return "api.anthropic.com" for every provider (S5 fails).
R337="$T/r337"; mkdir -p "$R337"; export R337
cat > "$R337/chk.ts" <<'TS'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { dirname, join } from "node:path";
const root = process.env.RT_ROOT!, out = process.env.R337!, [hbw, hbd] = process.argv.slice(2) as [string, string];
const Ajv = (await import(`${root}/loki-ts/node_modules/ajv/dist/2020.js`)).default, sb = await import(`${root}/loki-ts/src/util/statement_blocks.ts`);
const schema = JSON.parse(readFileSync(`${root}/schemas/statement.schema.json`, "utf8")), ajv = new Ajv({ strict: false, allErrors: true }), validate = ajv.compile(schema);
const say = (k: string, v: unknown) => console.log(`${k} ${typeof v === "string" ? v : JSON.stringify(v)}`);
const D = JSON.parse(readFileSync(hbd, "utf8")), W = JSON.parse(readFileSync(hbw, "utf8"));
const keys = ["adapter", "model_used", "isolation", "checker_roles"];
say("S1a", keys.every((k) => k in D && k in W));
say("S1b", [D.adapter.name, D.model_used.id === D.model, typeof D.isolation.tier === "string" && D.isolation.tier.length > 0, D.label_definition_version, D.checker_roles.override.length].join("|"));
say("S1d", JSON.stringify(D.checker_roles));
say("S1c", [typeof D.adapter.checksum === "string" && /^[0-9a-f]{64}$/.test(D.adapter.checksum), D.model_used.endpoint_host].join("|"));
say("S2a", [validate(D), validate(W)].join("|") + (validate.errors ? " " + JSON.stringify(validate.errors.slice(0, 2)) : ""));
const unk = sb.statementBlocks({ provider: "opencode", model: "m", external: true, events: [], wallRan: false, lineMappingModel: null, env: {}, agentVersion: () => null, root: "/nonexistent" });
const allUnknown = { ...D, ...unk };
say("S2b", validate(allUnknown));
const missing = { ...D }; delete (missing as Record<string, unknown>).adapter;
say("S2c", validate(missing));
const emptyReason = { ...D, adapter: { ...D.adapter, version: { unknown: "" } } };
say("S2d", validate(emptyReason));
// S3 the fixture sealed before this change
const fx = readFileSync(`${root}/tests/min/fixtures/receipt-without-proof/receipt.json`);
const F = JSON.parse(fx.toString());
say("S3", [createHash("sha256").update(fx).digest("hex"), keys.some((k) => k in F)].join("|"));
// S4 tamper each new block in a signed receipt: the signing key of the run is the one in the run's folder
const kp = join(dirname(dirname(dirname(dirname(hbd)))), "..", "k.pem");
const pub = createPublicKey(createPrivateKey(readFileSync(kp)));
const jwk = pub.export({ format: "jwk" }) as { x: string };
const { publicJwk } = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`);
writeFileSync(`${out}/pub.jwk`, `${publicJwk(pub)}\n`);
const muts: Record<string, (r: Record<string, any>) => void> = {
  adapter: (r) => { r.adapter.name = "other"; }, model_used: (r) => { r.model_used.endpoint_host = "evil.example"; }, isolation: (r) => { r.isolation.tier = "container"; },
  label_definition_version: (r) => { r.label_definition_version = 2; }, checker_roles: (r) => { r.checker_roles.override = ["LOKI_MODELS=x"]; },
};
for (const [k, f] of Object.entries(muts)) {
  const d = `${out}/t-${k}`; mkdirSync(d, { recursive: true });
  const r = JSON.parse(readFileSync(hbd, "utf8")); f(r);
  writeFileSync(`${d}/receipt.json`, JSON.stringify(r, null, 2)); copyFileSync(join(dirname(hbd), "events.jsonl"), `${d}/events.jsonl`);
}
say("S4keys", Object.keys(muts).join(","));
void jwk;
// S5 unit cases
const host = (p: string, e: Record<string, string>) => sb.endpointHost(p, e);
const h = (x: any) => (typeof x === "string" ? x : "unknown:" + x.unknown.slice(0, 8));
say("S5a", [host("claude", {}), host("claude", { ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1" }), host("claude", { LOKI_MODEL_ROUTE: "ollama/qwen3" }), host("opencode", {}), host("claude", { ANTHROPIC_BASE_URL: "not a url" })].map(h).join("|"));
say("S5a2", ["BEDROCK", "VERTEX", "FOUNDRY"].map((c) => h(host("claude", { HOME: "/nonexistent", [`CLAUDE_CODE_USE_${c}`]: "true" }))).join("|"));
const ss = (stage: string, model: string | null, session_id = "x") => ({ type: "session.started", stage, data: { model, session_id } });
const o = sb.statementBlocks({ provider: "claude", model: "m1", external: false, events: [ss("implement", "m1"), ss("prove", "p1", "x-prv"), ss("wall", "haiku-x", "x-wall"), ss("wall", "judge-y", "x-wa"), ss("fix", "m2")], wallRan: true, lineMappingModel: "judge-x", env: { LOKI_E10_WALL_TIER: "haiku", LOKI_MODEL_OVERRIDE: "sonnet" }, agentVersion: () => "2.9.9", root });
say("S5b", [o.checker_roles.override.join(","), o.checker_roles.blind_test_writer.source, o.checker_roles.line_mapping.model, o.checker_roles.proof_session.source, o.adapter.version].join("|"));
say("S5b2", [o.model_used.id, o.checker_roles.proof_session.model, o.checker_roles.blind_test_writer.model].join("|"));
const { sealRefusal } = await import(`${root}/loki-ts/src/util/run_outputs.ts`);
mkdirSync(`${out}/plain`, { recursive: true });
const rf = await sealRefusal({ repoDir: `${out}/plain`, task: "x", reason: "not a git repository" }), RF = JSON.parse(readFileSync(rf.receiptPath, "utf8"));
say("S8", [validate(RF), RF.model_used.id.unknown, RF.isolation.tier].join("|") + (validate.errors ? " " + JSON.stringify(validate.errors.slice(0, 2)) : ""));
say("S5c", [JSON.stringify(unk.model_used.id), JSON.stringify(unk.adapter.version).slice(0, 60), JSON.stringify(unk.checker_roles.proof_session).slice(0, 60), JSON.stringify(unk.adapter.checksum).slice(0, 60)].join("|"));
say("S5d", sb.statementLines({ ...o, label_definition_version: 1 }).join(" // "));
say("S5e", sb.statementLines({}).length);
// S7
const pin = readFileSync(`${root}/schemas/statement.schema.sha256`, "utf8").split("\n").map((l: string) => l.trim().split(/\s+/)).find((p: string[]) => p[0] === String(schema.version));
say("S7", [schema.version === sb.STATEMENT_SCHEMA_VERSION, !!pin && pin[1] === createHash("sha256").update(readFileSync(`${root}/schemas/statement.schema.json`)).digest("hex")].join("|"));
void existsSync;
TS
r337="$(cd "$ROOT/loki-ts" && RT_ROOT="$ROOT" bun "$R337/chk.ts" "$HBW" "$HBD" 2>&1)"
g337() { sed -n "/^$1 /{s/^$1 //p;q;}" <<< "$r337"; }
[ "$(g337 S1a)" = true ] && [ "$(g337 S1b)" = "claude-cli|true|true|1|0" ] && [[ "$(g337 S1c)" == "true|api.anthropic.com" ]] && ok "S1 a real receipt carries adapter, model_used, isolation, label_definition_version and checker_roles, and says what ran" || bad "S1 statement blocks: $(g337 S1a) / $(g337 S1b) / $(g337 S1c) / ${r337:0:300}"
[ "$(g337 S2a)" = "true|true" ] && [ "$(g337 S2b)" = true ] && [ "$(g337 S2c)" = false ] && [ "$(g337 S2d)" = false ] && ok "S2 both stub receipts validate against schemas/statement.schema.json, a receipt with every block unknown validates, one without a block or with an empty reason does not" || bad "S2 schema: $(g337 S2a) / $(g337 S2b) / $(g337 S2c) / $(g337 S2d)"
S3v="$(g337 S3)"; verdict --pubkey "$ROOT/tests/min/fixtures/receipt-without-proof/pubkey.jwk" "$ROOT/tests/min/fixtures/receipt-without-proof/receipt.json" > "$R337/s3.out"
[ "$S3v" = "fb3c4c7b59eb951286108df9ee77dad9e2fbe6086542dcf26fba871cda2e5a1f|false" ] && [ "$(cat "$R337/s3.out")" = "4 NOT VERIFIED (run outcome NOT_PROVEN; receipt integrity intact)" ] && ok "S3 the receipt sealed before this change (pinned fixture, file hash pinned) has none of the new blocks: its integrity still checks, and with no proof record it reads NOT PROVEN rc 4" || bad "S3 pinned fixture: $S3v / $(cat "$R337/s3.out")"
S3w="$(bash "$ROOT/bin/loki" verify --pubkey "$ROOT/tests/min/fixtures/receipt-without-proof/pubkey.jwk" "$ROOT/tests/min/fixtures/receipt-without-proof/receipt.json" 2>&1)"; S3rc=$?
[ "$S3rc" = 4 ] && grep -qF "why: its receipt holds no record of a check that fails without the change" <<< "$S3w" && ok "S3 loki verify says why a run sealed VERIFIED with no proof record does not count" || bad "S3 no reason given: rc $S3rc: $S3w"
s4_bad=""
for k in $(g337 S4keys | tr ',' ' '); do
    r="$(verdict --pubkey "$R337/pub.jwk" "$R337/t-$k/receipt.json")"
    [ "$r" = "1 TAMPERED" ] || s4_bad="$s4_bad $k=$r"
done
r="$(cd "$(dirname "$HBD")/../../.." && LOKI_VERIFY_ALLOW_HEAD_DRIFT=1 verdict --pubkey "$R337/pub.jwk" "$HBD")" # the stub run leaves its repository on another head than the sealed one: the drift check is not what this leg is about
[ -z "$s4_bad" ] && [ "$r" = "0 VERIFIED" ] && ok "S4 changing the adapter, model, isolation, label version or checker roles block of a signed receipt reads TAMPERED rc 1; the untouched one reads VERIFIED" || bad "S4 tamper: [$s4_bad] untouched: $r"
[ "$(g337 S5a)" = 'api.anthropic.com|openrouter.ai|localhost|unknown:opencode|unknown:the sign' ] && ok "S5 the endpoint host is the one the run was sent to (base URL, route, provider default); opencode and a bad URL say unknown with a reason" || bad "S5 endpoint host: $(g337 S5a)"
[ "$(g337 S5b)" = "LOKI_E10_WALL_TIER=haiku|named by LOKI_E10_WALL_TIER|judge-x|pinned by Loki|2.9.9" ] && ok "S5 a checker model override is listed with its setting, and each role names where its model came from" || bad "S5 override: $(g337 S5b)"
[ "$(g337 S5a2)" = "unknown:the sign|unknown:the sign|unknown:the sign" ] && ok "S5 a cloud sign-in (Bedrock, Vertex, Foundry) names no Anthropic host" || bad "S5 cloud endpoint: $(g337 S5a2)"
[ "$(g337 S5b2)" = "m1, m2|p1|haiku-x" ] && ok "S5 the builder, proof session and blind test writer models are the ones the run's events say were started, not the settings (the conflict referee writes no test)" || bad "S5 started models: $(g337 S5b2)"
[ "$(g337 S8)" = "true|the run was refused before an agent was started|none: no session ran" ] && ok "S8 the receipt of a refused run carries the blocks, says why they are unknown, and validates" || bad "S8 refusal receipt: $(g337 S8)"
case "$(g337 S5c)" in '{"unknown":"no Loki session wrote this code, so no model received it"}|{"unknown":"opencode --version printed nothing us'*'|{"unknown":"no proof session ran in this run"}|{"unknown":"providers/opencode.sh is not in th'*) ok "S5 a block that cannot be filled says unknown with its reason (an external run names no model; a missing agent and a missing adapter file say why)" ;; *) bad "S5 unknown reasons: $(g337 S5c)" ;; esac
case "$(g337 S5d)" in *"- Adapter: claude-"*", version 2.9.9, checksum "*"- Model: m1, m2, sent to api.anthropic.com // - Isolation: "*"Label definition: version 1"*"Checker models: proof session p1 (pinned by Loki); blind test writer "*"line mapping judge-x (pinned by Loki) // - Checker model override: LOKI_E10_WALL_TIER=haiku // - Checker model not calibrated: p1, judge-x has no held-out count of 60 wrong changes with none read as VERIFIED") ok "S6 the receipt text prints the adapter, model and endpoint, isolation, label version, checker models and any override; a receipt without the blocks prints none" ;; *) bad "S6 lines: $(g337 S5d)" ;; esac
[ "$(g337 S5e)" = 0 ] || bad "S6 an older receipt printed statement lines"
HBMD="$(dirname "$HBD")/receipt.md"
grep -q '^- Adapter: claude' "$HBMD" && grep -q '^- Checker models: ' "$HBMD" && ok "S6 receipt.md of a real run holds the statement lines" || bad "S6 receipt.md lacks the statement lines: $(head -c 400 "$HBMD")"
[ "$(g337 S7)" = "true|true" ] && ok "S7 the schema's version equals STATEMENT_SCHEMA_VERSION and the file hash equals the one recorded for that version (a schema change needs a bump and a new line in schemas/statement.schema.sha256)" || bad "S7 schema version and hash: $(g337 S7)"

# --- VERIFY-PLAN V7: ruleMode (S1), verificationStamp (S2, one cell per proved_by branch in order), and the seal's stamp on real receipts (S3) ---
S12="$(cd "$ROOT/loki-ts" && bun -e '
import { ruleMode, verificationStamp } from "./src/engine10/closure.ts";
const m = (v: string | undefined, d: "off" | "observe" | "enforce") => ruleMode("K", d, v === undefined ? {} : { K: v });
console.log("S1", [m("", "observe"), m("0", "enforce"), m("OFF ", "enforce"), m("observe", "off"), m(" Observe", "off"), m("1", "off"), m("enforce", "off"), m("garbage", "enforce"), m(undefined, "off")].join(","));
const base = { verdict: "VERIFIED", unchanged: false, checks: [{ name: "test:calc.test.ts", result: "pass", n: 2 }, { name: "full suite (bun test)", result: "pass" }, { name: "lint:eslint", result: "pass" }], wallFiles: 0, proofRun: null, ownProof: null, ftp: null, alreadyOk: false, there: false, by: null };
const c = (reading: string, author: string) => ({ id: "tests/old.test.ts", reading, author, before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null });
const s = (o: object) => verificationStamp({ ...base, ...o } as never).proved_by;
const present = { verdict: "ALREADY_SATISFIED", unchanged: true, there: true };
console.log("S2a", s({ ...present, alreadyOk: true, ftp: { ok: true, files: ["x"] } }));
console.log("S2b", s({ by: c("wall", "separate"), wallFiles: 1 }));
console.log("S2c", s(present));
console.log("S2d", s({ by: c("own-test", "change"), ftp: { ok: true, files: ["a.test.ts", "b.test.ts"] } }));
console.log("S2e", s({ by: c("own-step", "change"), ownProof: { ok: true, steps: 2 } }));
console.log("S2f", s({ by: c("old-test", "old") }));
const none = verificationStamp({ ...base, checks: [] } as never);
console.log("S2g", none.proved_by, JSON.stringify(none.ran));
console.log("S2h", s({ ftp: { ok: true, files: ["x"] }, ownProof: { ok: true, steps: 2 } }));
console.log("S2i", s({ ...present, wallFiles: 1 }));
console.log("S2j", s({ there: true }), s({ ...present, unchanged: false }), ...["FAILED", "NOT_PROVEN", "SPEC_CONFLICT"].map(verdict =>
  s({ ...present, verdict, alreadyOk: true, by: c("old-test", "old") })));
for (const reading of ["task-check", "app-script", "scan"]) console.log("S2k", s({ by: c(reading, "separate") }));
console.log("S2ran", JSON.stringify(verificationStamp(base as never).ran));
' 2>&1)"
has "V7 S1 ruleMode: empty is the default, 0/OFF off, observe in any case observe, 1/enforce enforce, anything else the default" "$S12" "S1 observe,off,off,observe,observe,enforce,enforce,enforce,off"
has "V7 S2: Loki's own re-run of the kept proof on an unchanged tree wins over every other branch" "$S12" "S2a Loki's re-run of the kept proof script on the unchanged tree"
has "V7 S2: a Wall that ran and passed is the Wall line" "$S12" "S2b a Wall test written from the issue before the code"
has "V7 S2: work that was already there: an agent-independent pass" "$S12" "S2c an agent-independent passing test"
has "V7 S2: a fail-then-pass test names its files" "$S12" "S2d a test that fails on the base commit and passes on the change: a.test.ts, b.test.ts"
has "V7 S2: an own-proof step" "$S12" "S2e a proof script step that fails without the change and passes with it"
has "V7 S2: a test the change left alone that fails on the base commit is named" "$S12" "S2f a test the change did not touch, which fails on the base commit and passes on the change: tests/old.test.ts"
has "V7 S2: nothing ran and nothing proved gives none and ran [none]" "$S12" 'S2g none ["none"]'
has "V7 S2: with no check that stands for the last rule it says none, whatever the own test and the proof script records say" "$S12" "S2h none"
has "V7 S2: a Wall that did not pass never reads as the Wall line" "$S12" "S2i an agent-independent passing test"
has "V7 S2: a changed tree or a held verdict cannot claim proof from a green check" "$S12" "S2j none none none none none"
has "V7 S2: a task check is not called an unchanged test" "$S12" "S2k a task check: tests/old.test.ts"
has "V7 S2: the application check names its evidence" "$S12" "S2k an application check: tests/old.test.ts"
has "V7 S2: the scan names its evidence" "$S12" "S2k a dependency scan: tests/old.test.ts"
has "V7 S2: ran lists targeted files, the full suite and static checks" "$S12" 'S2ran ["1 targeted test file(s)","full suite (bun test)","1 static check(s)"]'
S3="$(python3 -I -c '
import json, sys
def load(p):
    try: return json.load(open(p))
    except Exception: return {}
w, d = load(sys.argv[1]), load(sys.argv[2])
vb = lambda r: (r.get("verified_by") or {}).get("proved_by")
print("S3", d.get("verdict"), "proved" if vb(d) not in (None, "none") else "proved=%s" % vb(d), "observe-absent" if "observe" not in d else "observe-present", w.get("verdict"), vb(w))
' "$HBW" "$HBD")"
has "V7 S3: a VERIFIED receipt carries verified_by with a proof and no observe key; a run with no proof carries proved_by none" "$S3" "S3 VERIFIED proved observe-absent FAILED none"
# A pre-existing test passes on both sides. The changed code has no independent proof.
HBN="$(E2E_STUB_PROVER=off E2E_STUB_PROOF=off hb_run unproved done)"
if python3 -IB - "$HBN" "$HBD" <<'PY'
import json, sys
from pathlib import Path
held, good = map(Path, sys.argv[1:])
r = json.loads(held.read_text())
m = held.with_name("receipt.md").read_text()
assert r["verification"]["jwt"] and r["verdict"] == "NOT_PROVEN" and not r["proof"]["stands"]
assert any(c["result"] == "pass" and c["provenance"] == "exogenous" for c in r["checks"])
assert r["verified_by"]["proved_by"] == "none" and "targeted test" in str(r["verified_by"]["ran"])
assert "Verified by:" not in m and "Checks run:" in m
d = json.loads(good.read_text())
assert d["proof"]["stands"] and d["verification"]["jwt"]
assert "Verified by: " + d["verified_by"]["proved_by"] in good.with_name("receipt.md").read_text()
PY
then ok "V7 S3: signed receipts distinguish running a test from proving the change"
else bad "V7 S3: proof credit disagrees with the final outcome or its rendered receipt"; fi


# --- R2 video evidence: knob, per-page video spec, verify recheck of a video hash, PR Evidence nesting, Before / After cell ---
mkdir -p "$T/r2"
R2OUT="$(cd "$ROOT/loki-ts" && R2D="$T/r2" bun -e '
import { visualVideoEnabled, e2eSpecSource, e2eConfigSource, videoRels, e2eSkipNote, e2eRels, receiptScreensProblem, evidenceSection, sha256File } from "./src/features/visual_evidence.ts";
import { beforeAfterSection, pairAnswers, plainWhy, seenRecord } from "./src/integrations/before_after.ts";
import { mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
const D = String(process.env.R2D);
console.log("R2-1", [visualVideoEnabled({}), visualVideoEnabled({ LOKI_VISUAL_VIDEO: "0" }), visualVideoEnabled({ LOKI_VISUAL_VIDEO: "1" }), visualVideoEnabled({ LOKI_VISUAL_VIDEO: "" })].join(","));
const q = String.fromCharCode(34), bt = String.fromCharCode(96), odd = "/a" + q + "b" + bt + "c";
const shots: [string, string][] = [["/", "/run/evidence/ab/index.webm"], [odd, "/run/evidence/ab/a_b_c.webm"]];
const src = e2eSpecSource("/pkg", "http://127.0.0.1:9", shots);
let parses = "parses"; try { new Function("require", src); } catch { parses = "syntax-error"; }
console.log("R2-2", [src.includes(JSON.stringify(shots)) ? "pairs" : "nopairs", src.includes("/a" + q + "b") ? "raw" : "encoded", /for \(const \[r, out\] of /.test(src) ? "per-route" : "single", src.includes("v.saveAs(out)") ? "saves" : "nosave", parses].join(","));
const cfg = (v: boolean) => { const m = { exports: {} as { workers?: number; use?: { video?: string; trace?: string } } }; new Function("module", e2eConfigSource(v))(m); return [m.exports.use?.video, m.exports.use?.trace, m.exports.workers].join(","); };
console.log("R2-3", cfg(true) + "|" + cfg(false) + "|" + cfg(visualVideoEnabled({ LOKI_VISUAL_VIDEO: "0" })));
console.log("R2-4", videoRels("evidence/ab", ["/", "/about", "/a/b"]).join(","), "|", e2eSkipNote(true, "x"), "|", e2eSkipNote(false, "x"));
const run = join(D, "run"), ev = join(run, "evidence", "ab"); mkdirSync(ev, { recursive: true });
writeFileSync(join(ev, "index.png"), "png"); writeFileSync(join(ev, "index.webm"), "webm");
const rc = { evidence_screens: [{ path: "evidence/ab/index.png", sha256: sha256File(join(ev, "index.png")) }, { path: "evidence/ab/index.webm", sha256: sha256File(join(ev, "index.webm")) }] };
const rp = join(run, "receipt.json"); writeFileSync(rp, JSON.stringify(rc));
const clean = receiptScreensProblem(rp, rc);
writeFileSync(join(ev, "index.webm"), "webm2"); const altered = receiptScreensProblem(rp, rc);
rmSync(join(ev, "index.webm")); symlinkSync(join(ev, "index.png"), join(ev, "index.webm")); const linked = receiptScreensProblem(rp, rc);
console.log("R2-5", String(clean), "|", String(altered), "|", String(linked));
const sp = join(D, "sec.json");
writeFileSync(sp, JSON.stringify({ evidence_screens: [{ path: "evidence/ab/index.png", sha256: "h1" }, { path: "evidence/ab/about.png", sha256: "h2" }, { path: "evidence/ab/index.webm", sha256: "h3" }, { path: "evidence/ab/e2e/out/t/trace.zip", sha256: "h4" }] }));
const want6 = "\n## Evidence\n- evidence/ab/index.png (sha256:h1)\n  - video: evidence/ab/index.webm (sha256:h3)\n- evidence/ab/about.png (sha256:h2)\n- trace: evidence/ab/e2e/out/t/trace.zip (sha256:h4)\n";
const got6 = evidenceSection(sp); console.log("R2-6", got6 === want6 ? "nested" : "got " + JSON.stringify(got6));
const bb = { before: [{ path: "before_after/before/evidence/x/index.png", sha256: "p1" }], after: [{ path: "before_after/after/evidence/y/index.png", sha256: "p2" }], reason: null, routes: ["/"] };
const head = "\n## Before / After\n| Route | Before | After |\n| --- | --- | --- |\n";
const tail = "\nSteps Loki took:\n1. Opened `/` in the change and in the version before it. Took a picture of each.\n\nA picture shows the change. It is not what the label rests on.\n";
const want7a = head + "| index | before_after/before/evidence/x/index.png (sha256:p1)<br>video: before_after/before/evidence/x/index.webm (sha256:v1) | before_after/after/evidence/y/index.png (sha256:p2)<br>video: before_after/after/evidence/y/index.webm (sha256:v2) |\n" + tail;
const want7b = head + "| index | before_after/before/evidence/x/index.png (sha256:p1) | before_after/after/evidence/y/index.png (sha256:p2) |\n" + tail;
const got7a = beforeAfterSection({ ...bb, beforeVideos: [{ path: "before_after/before/evidence/x/index.webm", sha256: "v1" }], afterVideos: [{ path: "before_after/after/evidence/y/index.webm", sha256: "v2" }] });
const got7b = beforeAfterSection(bb);
const e8 = (v: boolean, sv: string[], of: string[]) => { const r = e2eRels(v, sv, of); return r.rels.join(",") + ">" + String(r.skipped); }, outs = ["e/e2e/out/t/video.webm", "e/e2e/out/t/trace.zip"];
console.log("R2-8", [e8(true, ["e/a.webm"], outs), e8(true, [], outs), e8(false, [], outs), e8(true, [], ["x.zip"]), e8(true, [], [])].join(" | "));
console.log("R2-7", got7a === want7a ? "with-video" : "got " + JSON.stringify(got7a), got7b === want7b ? "unchanged" : "got " + JSON.stringify(got7b));
const whys = ["LOKI_VISUAL_EVIDENCE is 0", "no changed UI route identified", "base tree: no dev, preview or start script", "changed tree: no browser on this computer", "base tree: dev server did not answer within 30s", "base tree: no copy of the project could be made: x", "capture failed: y"].map(plainWhy);
console.log("SEEN-1", new Set(whys).size, whys.some((w) => w.includes("CAPTURED")) ? "captured" : "plain", whys[6]);
const none = seenRecord({ run_id: "r", base_sha: "b", head_sha: "h", made_at: "t" }, { before: [], after: [], reason: "no changed UI route identified", routes: [] });
console.log("SEEN-2", none.pictures.length, none.answers.length, none.why === whys[1] ? "why" : "nowhy");
const pair = pairAnswers([], [{ method: "GET", path: "/a", status: 200, body: "ok" }]);
console.log("SEEN-3", JSON.stringify(pair));
console.log("SEEN-4", plainWhy("x: no browser on this computer").includes("Name one with LOKI_BROWSER, or install one") ? "names both ways out" : "no", /browser test tool|Add it to the repository/.test(whys.join()) ? "old" : "gone", beforeAfterSection({ ...bb, reason: "x" }).includes("Steps Loki took") ? "steps on a miss" : "no steps on a miss");
const b = await import("./src/util/own_browser.ts"), pick = (named: string | undefined, places: string[], there: boolean) => { const a = b.pickBrowser(named, places, () => there); return [a.browser?.from ?? "none", a.say].join(" "); };
console.log("SIGHT-1", [pick("/n", ["/i"], true), pick(undefined, [], false), pick(undefined, ["/i"], true)].join(" | "));
const vis = await Bun.file("./src/features/visual_evidence.ts").text(), shotCall = q + "screenshot" + q + ",", foreign = b.DRIVER_SOURCE.split("\n").filter((l: string) => l.startsWith("import ") && !l.includes("from " + q + "node:"));
console.log("SIGHT-3", [vis.includes("playwright not resolvable"), vis.includes(shotCall), vis.includes("ensureBrowser"), foreign.length].join(","));
const env4 = { HOME: join(D, "home") }, f4 = b.driverFile(env4), drv = await import(f4), app4 = "http://127.0.0.1:1";
console.log("SIGHT-4", [drv.sameOrigin(app4 + "/a", app4), drv.sameOrigin("http://127.0.0.1:2/a", app4), drv.sameOrigin("http://localhost:1/a", app4), drv.routeOf("GET", "/orders/123?x=1") === "GET /orders/:id", b.driverFile(env4) === f4].join(","));
console.log("SIGHT-5", [Object.keys(drv.browserEnv({ PATH: "/b", HOME: "/h", GH_TOKEN: "x", DATABASE_URL: "y", LOKI_CONTROL_TOKEN: "z" })).join("+"), b.DRIVER_SOURCE.includes("env: browserEnv(process.env)"), b.DRIVER_SOURCE.includes("Browser.setDownloadBehavior")].join(","));
' 2>&1)"
has "R2-1 LOKI_VISUAL_VIDEO: on when unset, empty or 1; 0 turns it off" "$R2OUT" "R2-1 true,false,true,true"
has "R2-2 the e2e spec is one test per page from a JSON-encoded [route, video path] list, saves each page video, and parses" "$R2OUT" "R2-2 pairs,encoded,per-route,saves,parses"
has "R2-3 the e2e config records video only when the knob is on; the trace and one worker stay" "$R2OUT" "R2-3 on,on,1|off,on,1|off,on,1"
has "R2-4 each page video sits beside its screenshot under the screen name; the skip line names what was skipped" "$R2OUT" "R2-4 evidence/ab/index.webm,evidence/ab/about.webm,evidence/ab/a_b.webm | playwright e2e video and trace skipped: x | playwright e2e trace skipped: x"
has "R2-5 verify rechecks a video hash: untouched passes, a changed byte or a symlinked video is named" "$R2OUT" "R2-5 null | evidence video was altered: evidence/ab/index.webm | evidence video path is a symlink: evidence/ab/index.webm"
has "R2-6 the PR Evidence section lists each page video under its screenshot; a trace stays top-level" "$R2OUT" "R2-6 nested"
has "R2-8 receipt files: saved page videos win, the runner's own out/ video is the fallback, video off keeps only traces, a missing video is named" "$R2OUT" "R2-8 e/a.webm,e/e2e/out/t/trace.zip>null | e/e2e/out/t/video.webm,e/e2e/out/t/trace.zip>null | e/e2e/out/t/trace.zip>null | x.zip>playwright e2e video skipped: no video was produced | >playwright e2e video and trace skipped: no video or trace was produced"
has "SEEN-1 each cause of no picture reads as its own plain sentence" "$R2OUT" "SEEN-1 7 plain No picture: capture failed: y"
has "SEEN-2 a record with no picture and no answer has two empty lists and says why" "$R2OUT" "SEEN-2 0 0 why"
has "SEEN-3 an answer with one side missing keeps before null" "$R2OUT" 'SEEN-3 [{"method":"GET","path":"/a","before":null,"after":{"status":200,"body":"ok"}}]'
has "SEEN-4 no browser names the two ways out, the old advice is gone, steps stand only under real pictures" "$R2OUT" "SEEN-4 names both ways out gone no steps on a miss"
# Planted defects: an installed browser ranked before the named one (SIGHT-1); a run that asks for a download (SIGHT-3); hosts compared without the port (SIGHT-4).
has "SIGHT-1 the named browser comes first, then an installed one; none says the two ways out" "$R2OUT" "SIGHT-1 named Loki uses the browser at /n. | none No browser on this computer. Name one with LOKI_BROWSER, or install one that is built on Chromium. | installed Loki uses the browser at /i."
has "SIGHT-3 a run's picture calls no tool of the repository and no download, and the driver imports node builtins only" "$R2OUT" "SIGHT-3 false,false,false,0"
has "SIGHT-4 the driver counts another port and another host as foreign, writes a changing part as :id, and is written once" "$R2OUT" "SIGHT-4 true,false,false,true,true"
has "SIGHT-5 the browser is started without Loki's keys and tokens and may save no file" "$R2OUT" "SIGHT-5 PATH+HOME,true,true"
# An immediately closed debugger pipe used to leave Bun alive after every result was printed.
if (cd "$ROOT/loki-ts" && python3 -I - <<'PY'
import subprocess
try:
    subprocess.run(["bun", "-e", """
        import { visit } from "./src/util/own_browser.ts";
        for (let i = 0; i < 5; i++) {
            let why = "";
            const page = await visit({ path: "false", from: "named" }, "http://127.0.0.1:1/", null, 2000, undefined, undefined, (w) => { why = w; });
            if (page || !why.includes("failed twice")) throw Error(why || "unexpected reading");
        }
    """], timeout=8, check=True)
except subprocess.TimeoutExpired:
    raise SystemExit("the browser helper did not exit")
PY
); then ok "SIGHT-6 the browser helper exits on its own when the browser immediately closes its pipes"; else bad "SIGHT-6 browser helper did not finish cleanly"; fi
has "R2-7 Before / After cells carry each side video; with no video the table bytes are unchanged" "$R2OUT" "R2-7 with-video unchanged"

# ---- PAGE: a changed page is opened after the build and before the fix stage (loki-ts/src/integrations/before_after.ts withPageCheck) ----
# Defects planted to prove the rows (each reverted): newProblems keeps a problem the version before has too (PAGE-1); pageProblems drops the phone width (PAGE-1);
# newProblems takes a problem of one reading (PAGE-2); lookForProblems gives no reason for a missing browser (PAGE-3); lookAtBoth starts the version before again (PAGE-22);
# the look leaves its copies when the process ends (PAGE-23); the fix loop has no end of its own for a round that was given only page problems and left the files alone (PAGE-29).
# pagesLine drops the reasons (PAGE-11); sealEvidence leaves the line out (PAGE-12); dropLook takes the pictures too (PAGE-33);
# lookAtBoth starts the version before in every round (PAGE-34). PAGE-30 to PAGE-32 were red on the code before them, which gave no reason for a second reading or a browser that ended early.
# PAGE-40 to PAGE-44 were red on the code before them: the version before and the change each waited for, the seal looking again, no receipt under a short limit, parts of a key kept, a server left running.
# PAGE-45 and PAGE-46 were red on the code before them: every page with the key kept its picture, and all three programs ran on unnamed.
# PAGE-47, 48, 50 and 51 and the later rows of PAGE-45 were red on the code before them too; PAGE-49 was green there and stays so.
PG="$T/page"; mkdir -p "$PG/app/public" "$PG/stub/public" "$PG/runs"
cat > "$PG/app/server.cjs" <<'JS'
const http = require("node:http"), fs = require("node:fs");
let onces = 0;
http.createServer((q, s) => {
  if (q.url === "/poll-api") return; // never answered
  if (q.url.startsWith("/api/")) { s.writeHead(q.url === "/api/sum" ? 500 : 404); return void s.end(); }
  const f = "public" + (q.url === "/" ? "/index" : q.url) + ".html", there = fs.existsSync(f), t = there ? fs.readFileSync(f, "utf8") : "not here";
  s.writeHead(!there ? 404 : t.includes("BROKEN") ? 500 : 200, { "content-type": "text/html" });
  s.end("<!doctype html><meta name=viewport content='width=device-width'>" + t + (t.includes("NEW") && onces++ === 0 ? "<script>console.error('late once')</script>" : "")); // the first of the two readings only
}).listen(process.env.PORT, "127.0.0.1");
JS
echo '{"name":"shop","scripts":{"start":"node server.cjs"}}' > "$PG/app/package.json"
for p in index same wide cut empty broken call host once list poll; do echo "<p>$p</p>" > "$PG/app/public/$p.html"; done
echo "<p>same</p><script>console.error('old trouble 17')</script>" > "$PG/app/public/same.html"
cp "$PG/app/package.json" "$PG/stub/package.json"; echo a > "$PG/stub/public/index.html"
for d in app stub; do git -C "$PG/$d" init -q -b main; git -C "$PG/$d" config user.name t; git -C "$PG/$d" config user.email t@example.invalid; git -C "$PG/$d" add .; git -C "$PG/$d" commit -q -m base; done
echo b > "$PG/stub/public/index.html"; echo c | tee "$PG/stub/public/card.stories.jsx" > "$PG/stub/public/card.test.jsx"
cp -R "$PG/stub" "$PG/lacks"; printf '.env\npublic/config.js\n' > "$PG/lacks/.gitignore"; echo A=1 > "$PG/lacks/.env"
(
    cd "$PG/app/public" || exit 1
    echo "<p>index</p><script>console.error('cart total is missing')</script>" > index.html
    echo "<p>same page</p><script>console.error('old trouble 18')</script>" > same.html
    echo "<table style='width:900px'><tr><td>wide</table>" > wide.html
    echo "<div style='width:80px;overflow:hidden;white-space:nowrap'>a long name that ends too soon</div><b style='display:block;width:80px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis'>a long name with dots</b>" > cut.html
    echo "<div></div>" > empty.html; echo BROKEN > broken.html; echo "<p>NEW</p>" > once.html
    echo "<p>call</p><script>fetch('/api/none'); fetch('/api/sum')</script>" > call.html; echo BROKEN > added.html
    echo "<div style='overflow-x:auto'><table style='width:900px'><tr><td>rows</table></div><div style='overflow:hidden'><p style='width:900px'>a banner made wider than its box, as banners are</p></div>" > list.html
    echo "<p>poll</p><script>fetch('/poll-api')</script>" > poll.html
    echo "<p>host</p><script src='https://cdn.invalid/x.js'></script><script>chart()</script>" > host.html
)
mkdir -p "$PG/styled"; cp -R "$PG/app/server.cjs" "$PG/app/package.json" "$PG/styled/"; mkdir "$PG/styled/public"
sed -i.bak 's#^  const f = #  if (q.url === "/shared.css") { s.writeHead(200, { "content-type": "text/css" }); return s.end(fs.readFileSync("public/shared.css")); }\n&#' "$PG/styled/server.cjs"; rm "$PG/styled/server.cjs.bak"
for p in index cart; do echo "<link rel=stylesheet href='/shared.css'><p>$p</p>" > "$PG/styled/public/$p.html"; done; echo "<p>plain</p>" | tee "$PG/styled/public/plain.html" > "$PG/styled/public/once.html"; echo "p{color:red}" > "$PG/styled/public/shared.css"
git -C "$PG/styled" init -q -b main; git -C "$PG/styled" config user.name t; git -C "$PG/styled" config user.email t@example.invalid; git -C "$PG/styled" add .; git -C "$PG/styled" commit -q -m base; echo "p{width:900px}" > "$PG/styled/public/shared.css"
cp -R "$PG/stub" "$PG/gaps"; printf 'data/\ndist/\n' > "$PG/gaps/.gitignore"; mkdir "$PG/gaps/data" "$PG/gaps/dist"; echo 1 > "$PG/gaps/data/orders.csv"; echo 1 > "$PG/gaps/dist/app.js"
cp -R "$PG/stub" "$PG/unbuilt"; echo dist/ > "$PG/unbuilt/.gitignore"; echo 'serve("dist")' > "$PG/unbuilt/server.js"; git -C "$PG/unbuilt" add server.js .gitignore; git -C "$PG/unbuilt" commit -q -m server
# Apps that are started for real, with no browser: one that never answers, and one that answers and starts a server of its own outside its process group.
mkdir "$PG/slow" "$PG/away"; echo '{"name":"slow","scripts":{"start":"echo x >> \"$PAGE_STARTS\"; exec sleep 60"}}' > "$PG/slow/package.json"
echo '{"name":"away","scripts":{"start":"node server.cjs"}}' > "$PG/away/package.json"
# Detached children with an empty environment can outlive their parent. They
# exit on their own when this test removes its marker. Never signal an old PID.
export PAGE_CHILD="$T/page-child.cjs"
cat > "$PAGE_CHILD" <<'JS'
const fs = require("node:fs");
setInterval(() => { if (!fs.existsSync(__filename)) process.exit(0); }, 100);
JS
cat > "$PG/away/server.cjs" <<'JS'
const c = require("node:child_process").spawn(process.execPath, [process.env.PAGE_CHILD], { detached: true, stdio: "ignore" }); c.unref();
require("node:fs").appendFileSync(process.env.PAGE_STARTS, `${c.pid}\n${process.pid}\n`);
require(process.env.PAGE_CHILD);
if (!process.env.PAGE_HANG) require("node:http").createServer((q, s) => s.end("ok")).listen(process.env.PORT, "127.0.0.1");
JS
for d in slow away; do echo a > "$PG/$d/index.html"; git -C "$PG/$d" init -q -b main; git -C "$PG/$d" config user.name t; git -C "$PG/$d" config user.email t@example.invalid; git -C "$PG/$d" add .; git -C "$PG/$d" commit -q -m base; echo b > "$PG/$d/index.html"; done
# A secret in a committed .env that the change puts on a page: cut in a narrow box, in the title, in an address and in the console.
mkdir -p "$PG/secret/public"; cp "$PG/app/server.cjs" "$PG/app/package.json" "$PG/secret/"; echo 'API_KEY="zq81Hidden-Wv5tKeyOfTheShop"' > "$PG/secret/.env"; echo "<p>home</p>" > "$PG/secret/public/index.html"
git -C "$PG/secret" init -q -b main; git -C "$PG/secret" config user.name t; git -C "$PG/secret" config user.email t@example.invalid; git -C "$PG/secret" add .; git -C "$PG/secret" commit -q -m base
echo "<title>zq81Hidden-Wv5t</title><div style='width:60px;overflow:hidden;white-space:nowrap'>key zq81Hidden-Wv5tKey</div><script>console.error('no answer for zq81Hidden-Wv5tKeyOfTheShop'); fetch('/api/sum?k=zq81Hidden-Wv5tKeyOfTheShop')</script><img src='/pic/Wv5tKeyOfTheShop.png'>" > "$PG/secret/public/index.html"
# The same key as plain text that nothing cuts: on the change, on the version before only, in capitals, in pieces, in a field, in a shadow root and in a frame; "plain" holds none.
cp -R "$PG/secret" "$PG/shown"; git -C "$PG/shown" checkout -q -- .
( cd "$PG/shown/public" || exit 1; K=zq81Hidden-Wv5tKeyOfTheShop
    for p in now caps parts field shadow frame plain hint area pick alt tip drawn open same button; do echo "<p>$p</p>" > "$p.html"; done; echo "<p>$K</p>" > was.html; git add . ; git commit -q -m pages
    echo "<p>$K</p>" > now.html; echo "<p>gone</p>" > was.html; echo "<p style='text-transform:uppercase'>$K</p>" > caps.html; echo "<div>zq8</div><div>1Hi</div><div>dden</div><b>-Wv</b>" > parts.html
    echo "<input value='$K'>" > field.html; echo "<p>s</p><div id=d></div><script>d.attachShadow({ mode: 'closed' }).innerHTML = '<i>$K</i>'</script>" > shadow.html; echo "<p>f</p><iframe sandbox srcdoc='<p>$K</p>'></iframe>" > frame.html; echo "<p>plain text</p>" > plain.html
    echo "<input placeholder='$K'>" > hint.html; echo "<textarea>$K</textarea>" > area.html; echo "<select><option>a<option label='$K'>b</select>" > pick.html; echo "<img src='/none.png' alt='$K' width=300 height=40>" > alt.html; echo "<p title='$K'>t</p>" > tip.html
    echo "<style>p::after{content:'$K'}</style><p>d</p>" > drawn.html; echo "<div id=d></div><script>d.attachShadow({ mode: 'open' }).innerHTML = '<input placeholder=\"$K\">'</script>" > open.html; echo "<iframe src='/now'></iframe>" > same.html; echo "<input type=submit value='$K'>" > button.html )
# Three programs the app leaves in sessions of their own: one that sets a title of its own, one started with an empty one, and one that has also gone to another folder.
mkdir "$PG/odd"; cp "$PG/away/package.json" "$PG/odd/"
cat > "$PG/odd/server.cjs" <<'JS'
const run = (code, o) => { const c = require("node:child_process").spawn(process.execPath, ["-e", `${code}; require(${JSON.stringify(process.env.PAGE_CHILD)})`], { detached: true, stdio: "ignore", ...o }); c.unref(); return c.pid; };
require("node:fs").appendFileSync(process.env.PAGE_STARTS, [run("process.title = 'odd'", {}), run("0", { env: {} }), ...(process.env.PAGE_LOSE ? [] : [run("0", { env: {}, cwd: "/" })])].join(" ") + "\n");
if (process.env.PAGE_LOSE) require("node:child_process").spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, [process.env.PAGE_CHILD], { detached: true, stdio: "ignore", env: {}, cwd: "/" }); require("node:fs").appendFileSync(process.env.PAGE_LOSE, c.pid + "\\n"); process.exit(0)`], { stdio: "ignore" }); require("node:fs").writeFileSync(`${process.env.PAGE_STARTS}.app`, String(process.pid));
require(process.env.PAGE_CHILD);
if (!process.env.PAGE_HANG) require("node:http").createServer((q, s) => s.end("ok")).listen(process.env.PORT, "127.0.0.1");
JS
echo a > "$PG/odd/index.html"; git -C "$PG/odd" init -q -b main; git -C "$PG/odd" config user.name t; git -C "$PG/odd" config user.email t@example.invalid; git -C "$PG/odd" add .; git -C "$PG/odd" commit -q -m base; echo b > "$PG/odd/index.html"
cat > "$PG/rows.ts" <<'TS'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const root = process.env.ROOT!, pg = process.env.PG!, src = `${root}/loki-ts/src`;
const m = await import(`${src}/integrations/before_after.ts`), fx = await import(`${src}/engine10/stages/fix.ts`), vis = await import(`${src}/features/visual_evidence.ts`), own = await import(`${src}/util/own_browser.ts`);
const verify = (files: string[]) => ({ status: "completed", data: { changed_files: files, failures_grouped: [], not_proven: [], checks: [] } });
const ctxOf = (repo: string, run: string, outputs: Record<string, unknown> = {}) => { mkdirSync(`${pg}/runs/${run}`, { recursive: true }); return { repoDir: `${pg}/${repo}`, runDir: `${pg}/runs/${run}`, baseSha: "HEAD", emit: () => {}, outputs: () => outputs }; };
const never = new AbortController().signal, width = { width: 390, wide: null, cut: [], empty: false };
const page = (over: Record<string, unknown> = {}) => ({ opened: true, said: "", status: 200, errors: [], failed: [], refused: [], desktop: { ...width, width: 1280 }, phone: width, ...over });
// deps that start nothing: each side gives its readings in turn (two for each start), the last one again and again
const stub = (before: unknown[], after: unknown[]) => { const left: Record<string, unknown[]> = { before: [...before], after: [...after] }, asked: string[] = []; return { asked, copy: async () => ({ linked: false }), capture: async (_t: string, sub: string, changed: string[]) => { const side = sub.split("/").pop()!, q = left[side]!; asked.push(side); return { screens: [], http: false, skipped: null, pages: ["/", ...changed.filter((f) => f.includes("two")).map(() => "/two")].map((route) => ({ route, reading: q.length > 1 ? q.shift() : q[0], again: q.length > 1 ? q.shift() : q[0] })) }; } }; };
let n = 0;
const run = async (before: unknown[], after: unknown[], outputs = {}) => { const d = stub(before, after), r = await m.withPageCheck(ctxOf("stub", `s${++n}`, outputs), verify(["public/index.html"]), never, d); return { d: r.data, asked: d.asked.join("+") }; };
const texts = (r: { d: { page_check: { found: { text: string }[] } } }) => r.d.page_check.found.map((f) => f.text).join(";") || "none";
if (process.argv[2] === "stub") {
  process.env.LOKI_BROWSER = "/bin/sh"; // a program that is there; the stub never starts it
  const err = page({ errors: ["cart 7 is missing"] });
  const same = await run([page({ errors: ["cart 9 is missing"] })], [err]), wide = await run([page()], [page({ phone: { ...width, wide: { name: "table", to: 900 } } })]);
  console.log("PAGE-1", texts(await run([page()], [err])), "|", texts(same), "|", texts(wide), "|", same.d.failures_grouped.length, wide.d.failures_grouped.length, wide.d.checks.length);
  const once = await run([page()], [err, page()]), flakyBase = await run([page(), err], [err]), quiet = await run([page()], [page()]);
  console.log("PAGE-2", texts(once), once.d.not_applicable.length, once.d.not_proven.length, "|", texts(flakyBase), flakyBase.d.not_proven.length, "|", quiet.asked);
  const first = await run([page()], [err]), after = await run([page()], [err], { verify: first.d, fix: { round: 1 } }), left = m.pagesLeftOpen(first.d), other = m.pagesLeftOpen({ ...first.d, failures_grouped: [...first.d.failures_grouped, { signature: "bun:a.test.ts x" }] });
  console.log("PAGE-4", first.d.failures_grouped.length, after.d.failures_grouped.length, after.d.not_proven.length, after.d.not_applicable.join(), "|", left.failures_grouped.length, left.independent_reds.length, other.failures_grouped.map((g: { signature: string }) => g.signature).join());
  const cut = await run([page()], [err, null]), cutBase = await run([page(), null], [err]), cutAll = await run([page()], [null, null]), over = new AbortController(); over.abort();
  const late = (await m.withPageCheck(ctxOf("stub", "late"), verify(["public/index.html"]), over.signal, stub([page()], [err]))).data, broke = (await m.withPageCheck({ ...ctxOf("stub", "broke"), baseSha: null }, verify(["public/index.html"]), never, { ...stub([page()], [err]), capture: null })).data;
  let why = ""; const died = await own.visit({ path: "/usr/bin/false", from: "named" }, "http://127.0.0.1:9/", null, 20000, never, undefined, (w: string) => { why = w; });
  for (const [name, x] of [["change", cut.d], ["before", cutBase.d], ["both", cutAll.d], ["stopped", late], ["capture", broke]] as const) console.log("PAGE-30", name, x.page_check?.found.length, x.not_applicable?.join() ?? "nothing said"); console.log("PAGE-31", died, why);
  const plain = verify(["src/a.ts"]), shut = await run([page()], [page({ refused: [{ host: "cdn.invalid", type: "Script" }], errors: ["x is not defined"] })]);
  console.log("PAGE-5", (await m.withPageCheck(ctxOf("stub", "p"), plain, never)) === plain, "|", texts(shut), shut.d.not_applicable.join());
  const seenAt = (route: string, over: Record<string, unknown> = {}) => ({ route, reading: page({ at: route, ...over }) }), rows = (n: number) => ({ desktop: { ...width, width: 1280, rows: n } }), sides = (pages: unknown[]) => ({ screens: [], pages, why: null, e2e: null });
  const said = m.pagesLine({ routes: ["/", "/orders", "/account", "/team", "/new", "/none"], before: sides([seenAt("/"), seenAt("/orders"), seenAt("/account"), seenAt("/team"), seenAt("/new", { status: 404 }), seenAt("/none", { status: 404 })]),
    after: sides([seenAt("/", rows(3)), seenAt("/orders", rows(0)), seenAt("/account", { status: 401 }), seenAt("/team", { at: "/login" }), seenAt("/new"), seenAt("/none", { status: 404 })]) }, [{ route: "/none", why: "the app answers 404 there" }, { route: "/map", why: "it needs cdn.invalid" }]);
  console.log("PAGE-11", said);
  const words = (v: string, t: string, k = "API_KEY") => `${vis.holdsMasked?.(t, { [k]: v })} ${vis.maskText(t, { [k]: v })}`, real = "zq81Hidden-Wv5tKeyOfTheShop";
  console.log("PAGE-48", [words("changeme-please", "Save changes, please"), words("password123", "Forgot your Password"), words("ChangeMePlease", "Change the name")].join(" | "));
  console.log("PAGE-49", [words("changeme-please", "x changeme-please"), words("changeme-please", "x changeme-pl"), words(real, "x zq81Hi"), words(real, "x ofthesho").split(" ")[0], words("qwrtpsdfgkxbvnmz", "x tpsdfg"), words("correct-horse-battery", "x correct-ho")].join(" | "));
  const lead = m.pagesLine({ routes: ["/", "/cart"], before: sides([seenAt("/"), seenAt("/cart")]), after: sides([seenAt("/", rows(3)), seenAt("/cart", { errors: ["x"] })]) }, [], undefined, [{ route: "/cart", keys: ["console x"], text: "the browser console shows an error: x" }, { route: "/cart", keys: ["cut phone x"], text: 'text is cut off at phone width: "x" in p' }]); console.log("PAGE-50", lead);
  { const hl = await import(`${src}/engine10/hold_labels.ts`), at = `${root}/skills/fixtures/demo-receipt`, receipt = JSON.parse(readFileSync(`${at}/receipt.json`, "utf8")), events = readFileSync(`${at}/events.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l)), one = ["/cart: the browser console shows an error: x is not defined"];
    const res = (o: object) => { const r = hl.runResultOf({ runId: "r", events, receipt: { ...receipt, ...o } }); return `${r.label} ${hl.fourLines(r)[1][1]}`; }; console.log("PAGE-51", [res({ pages_seen: one }), res({})].join(" | ")); }
  { const w = await import(`${src}/runner/worker_proc.ts`), row = (ppid: number, command: string) => ({ ppid, command }); console.log("PAGE-52", w.orphansOf([row(1, "/usr/local/bin/node x"), row(77, "node y"), row(1, "/System/Library/a"), row(1, "/usr/libexec/b"), row(9, "sleep 5")], [9]).map((x: { command: string }) => x.command).join()); }
  const seal = async (d: Record<string, unknown>, run: string) => { const s = await vis.sealEvidence(`${pg}/stub`, `${pg}/runs/${run}`, { verify: d }, new Set<string>(), never); writeFileSync(`${pg}/runs/${run}/sealed.json`, JSON.stringify(s)); return vis.evidenceSection(`${pg}/runs/${run}/sealed.json`); };
  process.env.LOKI_VISUAL_EVIDENCE = "0"; const off = await run([page()], [page()]); console.log("PAGE-12", JSON.stringify(await seal(off.d, `s${n}`)), "|", JSON.stringify(await seal(plain.data, `s${n}`))); delete process.env.LOKI_VISUAL_EVIDENCE;
  const side = (o: Record<string, unknown>) => ({ screens: [], why: null, e2e: null, pages: Object.entries(o).map(([route, x]) => ({ route, reading: x, again: x })) }), none = page({ status: 404 }), e = ["x is not defined"];
  const tell = (name: string, was: Record<string, unknown>, now: unknown, gone: string[] = [], files: string[] = [], hidden = "") => { const t = m.newProblems(side(was), side({ "/x": now }), ["/x"], gone, { files, ignored: (p: string) => p === hidden }); console.log("PAGE-21", name, t.found.map((f: { text: string }) => f.text).join(";") || "none", t.not.length); };
  tell("new page", { "/x": none, "/": page() }, page({ status: 500 }));
  tell("env", { "/x": none, "/": page() }, page({ status: 500 }), [], [".env"]);
  tell("env call", { "/x": page() }, page({ failed: ["GET /api/a answered 500"], errors: e }), [], [".env"]);
  { const t = m.newProblems(side({ "/x": page() }), side({ "/x": page({ status: 500 }) }), ["/x"], [], { files: [], unread: true, ignored: () => false }); console.log("PAGE-21", "git silent", t.found.length, t.not.length); }
  tell("generated", { "/x": page() }, page({ absent: ["/config.js"], errors: e }), [], [], "/config.js");
  tell("own file", { "/x": page() }, page({ absent: ["/pic.png"] }));
  tell("socket", { "/x": page() }, page({ refused: [{ host: "127.0.0.1", type: "WebSocket" }], errors: e }));
  tell("leads to", { "/x": page(), "/login": page({ errors: e }) }, page({ at: "/login", errors: e }));
  tell("leads away", { "/x": page() }, page({ at: "/login", errors: e }));
  tell("renamed", { "/x": none, "/": page(), "/old": page({ errors: e }) }, page({ errors: e }), ["/old"]);
  tell("asked 404", { "/x": page() }, none);
  tell("still waiting", { "/x": page() }, page({ waiting: true, desktop: { ...width, empty: true } }));
  { // one start of each version, the older one first, over the look, the look after a fix round and the pull request; a page first changed in the round is not opened on the version before
    const d = stub([page()], [page()]), c = ctxOf("stub", "order"), was = readFileSync(`${pg}/stub/public/index.html`, "utf8"), two = `${pg}/stub/public/two.html`;
    await m.withPageCheck(c, verify(["public/index.html"]), never, d); writeFileSync(`${pg}/stub/public/index.html`, "again"); writeFileSync(two, "two");
    const files = ["public/index.html", "public/two.html"], r = await m.withPageCheck(c, verify(files), never, d); await m.captureBeforeAfter(c.repoDir, c.runDir, files, "HEAD", { deps: d });
    console.log("PAGE-22", d.asked.join("+"), "|", r.data.not_applicable.join()); writeFileSync(`${pg}/stub/public/index.html`, was); rmSync(two);
  }
  const story = verify(["public/card.stories.jsx", "public/card.test.jsx"]); console.log("PAGE-25", (await m.withPageCheck(ctxOf("stub", "t"), story, never)) === story, vis.isPageFile("src/latest.tsx"));
  const w: string[] = []; for (const [name, now] of [["env", page({ status: 500 })], ["generated", page({ absent: ["/config.js"], errors: e })]] as const) { const d = stub([page()], [now]); w.push(`${name} ${texts({ d: (await m.withPageCheck(ctxOf("lacks", name), verify(["public/index.html"]), never, d)).data })}`); } console.log("PAGE-26", w.join(", "));
  { // what the copy lacks, or what Loki's browser refused, is no finding of the change
    const p = (over: Record<string, unknown>) => page(over), at = (type: string) => ({ refused: [{ host: "pics.invalid", type }] }), was = page(at("Image"));
    for (const [name, now, before, app] of [["data", p({ status: 500 })], ["dist", p({ absent: ["/app.js"], errors: e })], ["dist prefix", p({ absent: ["/static/app.js"] })], ["picture", p({ ...at("Image"), errors: e })], ["font", p({ ...at("Font"), phone: { ...width, wide: { name: "h1", to: 420 } } })], ["same picture before", p({ ...at("Image"), errors: e }), was], ["picture, no fault", p(at("Image"))], ["own file", p({ absent: ["/new.png"] })], ["not built", p({ absent: ["/app.js"], errors: e }), undefined, "unbuilt"]] as const) {
      const x = (await m.withPageCheck(ctxOf(app ?? "gaps", `g-${name}`), verify(["public/index.html"]), never, stub([before ?? page()], [now]))).data; console.log("PAGE-43", `${name}:`, texts({ d: x }), "|", (x.not_applicable ?? []).join().split("fix stage: ")[1] ?? "-");
    }
  }
} else if (process.argv[2] === "once") { // one look in a run, on an app that never answers; `sh` stands in for the browser, which is never reached
  process.env.LOKI_BROWSER = "/bin/sh"; const { readFileSync: rd, existsSync } = await import("node:fs");
  const deps = { ...m.realDeps, capture: (t: string, s: string, c: string[], o: Record<string, unknown>) => vis.captureVisualEvidence(t, s, c, { ...o, budgetMs: 2000 }) };
  const one = async (name: string, at: Record<string, unknown>, between = () => {}, app = "slow") => {
    const file = `${pg}/starts-${name}`, c = { ...ctxOf(app, `one-${name}`), ...at }, notes = new Set<string>(), n = () => (existsSync(file) ? rd(file, "utf8").trim().split("\n").length : 0); process.env.PAGE_STARTS = file;
    const r = (await m.withPageCheck(c, verify(["index.html"]), never, deps)).data, after = n(); between(); const t = Date.now();
    await vis.sealEvidence(c.repoDir, c.runDir, { verify: { changed_files: ["index.html"] } }, notes, never, undefined, "HEAD"); await m.captureBeforeAfter(c.repoDir, c.runDir, ["index.html"], "HEAD", { deps });
    // PAGE-47 checks process ownership. Keep its diagnostic visible without making unrelated starts change PAGE-40.
    const warning = vis.leftLine(["a program whose parent ended before Loki saw whose child it was, if it is the app's"]);
    console.log("PAGE-40", name, after, n() - after, Date.now() - t < 1500 ? "no wait" : "waited", "|", [...notes].filter((n) => n !== warning).join(), "|", (r.not_applicable ?? []).join());
    if (notes.has(warning)) console.log("PAGE-40 process observation", name, warning);
  };
  await one("never", {}); await one("stopped", { verifyDeadlineMs: Date.now() + 5000 + 1500 }); await one("no time", { lookUntilMs: Date.now() - 1 });
  await one("changed", {}, () => writeFileSync(`${pg}/away/index.html`, "c"), "away"); // two lines for each start
} else if (process.argv[2] === "away" || process.argv[2] === "killed") {
  const run = process.argv[3] ? `${process.argv[2]}-${process.argv[3]}` : process.argv[2], c = ctxOf(process.argv[3] ?? "away", run); process.env.LOKI_BROWSER = "/bin/sh"; process.env.PAGE_STARTS = `${pg}/pids-${run}`; if (process.argv[2] === "killed") process.env.PAGE_HANG = "1";
  await m.captureBeforeAfter(c.repoDir, c.runDir, ["index.html"], "HEAD", { bootMs: 20000 });
} else if (process.argv[2] === "lost") { // its parent ends at once, so no reading of the processes shows whose child it is
  const c = ctxOf("odd", "lost"); process.env.LOKI_BROWSER = "/bin/sh"; process.env.PAGE_STARTS = `${pg}/pids-shown`; process.env.PAGE_LOSE = `${pg}/pids-lost`;
  const line = (await m.withPageCheck(c, verify(["index.html"]), never)).data.page_check.line as string, pids = readFileSync(`${pg}/pids-lost`, "utf8").trim().split("\n");
  console.log("PAGE-47", pids.filter((p) => { try { process.kill(Number(p), 0); return true; } catch { return false; } }).length, line.includes("may still run"), pids.some((p) => line.includes(p)));
} else if (process.argv[2] === "odd") {
  const c = ctxOf("odd", "odd"), notes = new Set<string>(), up = (p: string) => { try { process.kill(Number(p), 0); return 1; } catch { return 0; } }; process.env.LOKI_BROWSER = "/bin/sh"; process.env.PAGE_STARTS = `${pg}/pids-odd`;
  const line = (await m.withPageCheck(c, verify(["index.html"]), never)).data.page_check.line as string, starts = readFileSync(`${pg}/pids-odd`, "utf8").trim().split("\n").map((l) => l.split(" "));
  await vis.sealEvidence(c.repoDir, c.runDir, { verify: { changed_files: ["index.html"] } }, notes, never, undefined, "HEAD");
  const names = (t: string) => starts.map((x) => x.map((p) => (t.includes(`pid ${p}`) ? 1 : 0)).join("")).join(","); console.log("PAGE-46", starts.map((x) => x.map(up).join("")).join(","), "|", names(line), line.includes("may still run"), "|", names([...notes].join()));
} else if (process.argv[2] === "shown") {
  if (!own.findBrowser().browser) { console.log("NOBROWSER"); process.exit(0); }
  const { readdirSync } = await import("node:fs"), { picturesForReview } = m; for (const names of [["now", "was", "caps", "parts", "plain"], ["field", "shadow", "frame", "plain"], ["hint", "area", "pick", "alt", "plain"], ["tip", "drawn", "open", "same", "plain"], ["button", "plain"]]) { // five pictures at most in a look
  const c = ctxOf("shown", `shown-${names[0]}`), files = names.map((x) => `public/${x}.html`), notes = new Set<string>();
  c.baseSha = (await Bun.$`git -C ${c.repoDir} rev-parse HEAD`.text()).trim(); const line = (await m.withPageCheck(c, verify(files), never)).data.page_check.line as string;
  const left = [...new Set((readdirSync(`${c.runDir}/before_after`, { recursive: true }) as string[]).filter((f) => /\.(png|webm|zip)$/.test(f)).map((f) => f.split("/").pop()!))].join(), told = names.filter((x) => new RegExp(`No picture is kept of [^:]*/${x}\\b`).test(line)).join();
  const pics = picturesForReview(c.repoDir, c.runDir, c.baseSha, (await import(`${src}/util/safe_git.ts`)).resultTree(c.repoDir)).map((x: { route: string }) => x.route).join(), body = await m.beforeAfterBlock(c.repoDir, c.runDir, files, c.baseSha);
  const sealed = await vis.sealEvidence(c.repoDir, c.runDir, { verify: { changed_files: files } }, notes, never, undefined, c.baseSha);
  console.log("PAGE-45", left, "|", told, "|", pics, "|", sealed.evidence_screens?.map((x: { path: string }) => x.path.split("/").pop()).join(), "|", names.filter((x) => new RegExp(`No picture of \`/${x}\` is kept`).test(body)).join(), "|", names.filter((x) => [...notes].some((t) => t.includes(`No picture is kept of`) && t.includes(`/${x}`))).join()); }
} else if (process.argv[2] === "clean") { // the first thing the next start does
  vis.endDeadLooks(`${pg}/runs`);
} else if (process.argv[2] === "secret") {
  if (!own.findBrowser().browser) { console.log("NOBROWSER"); process.exit(0); }
  const r = (await m.withPageCheck(ctxOf("secret", "secret"), verify(["public/index.html"]), never)).data, kept = readFileSync(`${pg}/runs/secret/before_after/look.json`, "utf8") + JSON.stringify(r), key = "zq81Hidden-Wv5tKeyOfTheShop";
  const parts = Array.from({ length: key.length - 5 }, (_, i) => key.slice(i, i + 6)).filter((x) => kept.includes(x)); console.log("PAGE-41", parts.length, r.page_check.found.length >= 3, kept.includes("[API_KEY]"));
} else if (process.argv[2] === "cut") { // stopped in the middle of a look
  process.on("SIGTERM", () => process.exit(143)); const c = ctxOf("app", "cut");
  await m.captureBeforeAfter(c.repoDir, c.runDir, ["public/poll.html", "public/index.html"], "HEAD", { onServer: (g: number) => console.log("APP", g) });
} else if (process.argv[2] === "nobrowser") {
  delete process.env.LOKI_BROWSER; for (const k of ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]) delete process.env[k];
  Object.defineProperty(process, "platform", { value: "win32" }); // the places of another system: none of them is on this computer
  const r = await m.withPageCheck(ctxOf("stub", "nb"), verify(["public/index.html"]), never);
  console.log("PAGE-3", r.data.not_applicable.join(), r.data.failures_grouped.length, r.data.not_proven.length, r.data.checks.length);
} else {
  if (!own.findBrowser().browser) { console.log("NOBROWSER"); process.exit(0); }
  const names = ["index", "same", "wide", "cut", "empty", "broken", "call", "host", "once", "list", "poll", "added"], groups: number[] = [];
  const ctx = { ...ctxOf("app", "real"), emit: (_t: string, _s: string, d: { pgid: number }) => { groups.push(d.pgid); } }, r = (await m.withPageCheck(ctx, verify(names.map((x) => `public/${x}.html`)), never)).data;
  for (const f of r.page_check.found) console.log("REAL", f.route, f.text);
  for (const l of r.not_applicable) console.log("NOT", l);
  console.log("LINE", r.page_check.line);
  const poll = (await m.withPageCheck(ctxOf("app", "poll"), verify(["public/poll.html"]), never)).data; console.log("POLL", poll.page_check.found.length, poll.not_applicable?.length ?? 0, poll.page_check.seconds < 25);
  console.log("POLL-DETAIL", JSON.stringify([poll.page_check.seconds, poll.not_applicable, poll.page_check.line]));
  { // a browser that ends by itself the first time (a busy computer), and the real one the second
    const real = own.findBrowser().browser, mark = `${pg}/first`, shim = `${pg}/shim`; writeFileSync(shim, `#!/bin/sh\nif [ ! -e "${mark}" ]; then : > "${mark}"; exit 1; fi\nexec "${real.path}" "$@"\n`, { mode: 0o755 });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<p>shop</p><script>console.error('cart total is missing')</script>", { headers: { "content-type": "text/html" } }) });
    console.log("AGAIN", (await own.visit({ path: shim, from: "named" }, `http://127.0.0.1:${srv.port}/`, null, 60000))?.errors.join() ?? "no reading"); srv.stop(true);
  }
  console.log("BRIEF", fx.buildFixBrief("t", r.failures_grouped, null).includes("the browser console shows an error: cart total is missing"));
  const css = (await m.withPageCheck({ ...ctxOf("styled", "css"), emit: ctx.emit }, verify(["public/shared.css"]), never)).data; console.log("CSS", css.page_check.found.map((f: { route: string }) => f.route).join(), "|", /: ([^:]*\(seen, not proven\)\.)/.exec(css.page_check.line)?.[1] ?? css.page_check.line);
  const alive = groups.filter((g) => { try { process.kill(-g, 0); return true; } catch { return false; } }).length, started = groups.length;
  const notProven = new Set<string>(), sealed = await vis.sealEvidence(ctx.repoDir, ctx.runDir, { verify: { changed_files: r.changed_files } }, notProven, never, ctx.emit), both = await m.captureBeforeAfter(ctx.repoDir, ctx.runDir, r.changed_files, "HEAD", { onServer: (g: number) => groups.push(g) });
  { const { resultTree } = await import(`${src}/util/safe_git.ts`), pics = m.picturesForReview(ctx.repoDir, ctx.runDir, "HEAD", resultTree(ctx.repoDir)), paths = pics.flatMap((p: { before: string | null; after: string | null }) => [p.before, p.after]).filter(Boolean); vis.dropLook(ctx.runDir); console.log("KEPT", pics.length, paths.length, paths.filter((p: string) => readFileSync(p).length > 0).length); }
  console.log("ONE", started, alive, groups.length - started, sealed.evidence_screens?.length, both.before.length, both.after.length, vis.checkScreens(ctx.runDir, sealed.evidence_screens), JSON.parse(readFileSync(`${ctx.runDir}/before_after/seen.json`, "utf8")).pictures.length);
}
TS
# LOKI_IN_CONTAINER=1: these rows are about the look, which Loki takes only where it may start the app (START-1 to START-7).
pgrow() {
    local -a runner=(bun)
    if [ "$1" = real ] && command -v timeout >/dev/null; then runner=(timeout 240 bun); fi
    (cd "$ROOT/loki-ts" && ROOT="$ROOT" PG="$PG" PAGE_MARK="$PG/mark" LOKI_IN_CONTAINER=1 "${runner[@]}" "$PG/rows.ts" "$1" 2>&1)
}
hasl() { case "$2" in *"$3"*) ok "$1" ;; *) bad "$1 (wanted: $3 | got: $(printf '%s\n' "$2" | awk -v p="$4" 'index($0, p) == 1' | tr '\n' ' ' | grep . || echo "no line starting $4"))" ;; esac; }
PG1="$(pgrow stub)"
has "PAGE-1 a new console error is found, the same one on the version before is not, and a page too wide for a phone is; each new one goes to the fix stage and none adds a check" "$PG1" "PAGE-1 the browser console shows an error: cart 7 is missing | none | the page is wider than the window at phone width: the window is 390 pixels wide and the page 900 (table reaches furthest) | 0 1 0"
has "PAGE-2 a problem one of two readings shows does not count, nor does one the version before shows in one of its two; each version starts once" "$PG1" "PAGE-2 none 1 0 | none 0 | before+after"
has "PAGE-4 the builder gets a problem once; one that stays is on the record as seen, not proven, holds nothing, and never hides another failure" "$PG1" "PAGE-4 1 0 0 seen on the changed page /, not proven: the browser console shows an error: cart 7 is missing | 0 0 bun:a.test.ts x"
has "PAGE-5 a change with no page gets its result back untouched, and a page that needs code of another host is not judged by its errors" "$PG1" "PAGE-5 true | none page / not looked at before the fix stage: it needs cdn.invalid, which Loki's browser does not open"
has "PAGE-11 one line says which pages were opened and what was seen there (status, address, rows, windows), which were opened and cannot be judged, and which were not opened, with the reason" "$PG1" "PAGE-11 Seen, not proven: pages Loki opened in the version before and in the change, not signed in, with no data added by Loki, in windows 1280 and 390 pixels wide: / (3 rows or list items in sight); /orders (no rows or list items in sight); /account (answered 401); /team (led to /login); /new (answered 404 in the version before). Opened, but nothing can be said of: /none (the app answers 404 there). Not looked at: /map (it needs cdn.invalid)."
has "PAGE-48 a plain word of a page is no part of a secret that is made of words" "$PG1" "PAGE-48 false Save changes, please | false Forgot your Password | false Change the name"
has "PAGE-49 a whole value, a part that is more than one word, and any part of a key that is no words are masked as before" "$PG1" "PAGE-49 true x [API_KEY] | true x [API_KEY] | true x [API_KEY] | true | true x [API_KEY] | true x [API_KEY]"
has "PAGE-50 what broke comes first: the page and what it is; pages that were fine come after, short" "$PG1" "PAGE-50 /cart: a new console error, text cut off (seen, not proven). Opened too, with nothing new: /."
has "PAGE-51 the Left line names it, and holds nothing by it" "$PG1" "PAGE-51 VERIFIED /cart: a new console error (seen, not proven) | VERIFIED nothing"
has "PAGE-52 only a program that lost its parent leaves it open what it belongs to; one with a parent and the system's own do not" "$PG1" "PAGE-52 /usr/local/bin/node x,sleep 5"
has "PAGE-12 the receipt carries that line and the pull request reads it back, also when no picture was taken; a change with no page says nothing" "$PG1" 'PAGE-12 "\n## Evidence\nNot looked at: / (LOKI_VISUAL_EVIDENCE is 0).\n" | ""'
has "PAGE-21 told: a new page that answers 500, a file of the page that is not there. Not told: what an ignored file, a socket, a page it leads to or was renamed from, a 404 or an open request can explain" "$(printf '%s\n' "$PG1" | grep '^PAGE-21')" "PAGE-21 new page the page did not load: the app answered 500 0
PAGE-21 env none 1
PAGE-21 env call none 1
PAGE-21 git silent 0 1
PAGE-21 generated none 1
PAGE-21 own file a file of the page is not there: /pic.png 0
PAGE-21 socket none 1
PAGE-21 leads to none 0
PAGE-21 leads away none 1
PAGE-21 renamed none 0
PAGE-21 asked 404 none 1
PAGE-21 still waiting none 1"
SAID="page / not looked at before the fix stage:" LOST="so this does not count: the browser console shows an error: cart 7 is missing"
has "PAGE-30 a look that ends early names the reason on the record: a second reading that did not end, no reading at all, a stop, a capture that fails" "$(printf '%s\n' "$PG1" | grep '^PAGE-30')" "PAGE-30 change 0 $SAID the second reading of the change did not end (no reason was given), $LOST
PAGE-30 before 0 $SAID the second reading of the version before the change did not end (no reason was given), $LOST
PAGE-30 both 0 $SAID the change: the page did not finish loading in the browser
PAGE-30 stopped 0 $SAID the run was stopped or its time limit came before the look was over
PAGE-30 capture 0 $SAID"
has "PAGE-31 a browser that ends by itself is named with its own reason" "$PG1" "PAGE-31 null Loki's browser failed twice: "
has "PAGE-22 each version starts once and the older one first, also over a fix round and the pull request; a page the round added is not opened on the version before, and it is said why" "$PG1" "PAGE-22 before+after+after | page /two not looked at before the fix stage: the version before the change: it ran before the change did, without this page, and is not started again"
has "PAGE-25 a change of only tests and stories starts nothing" "$PG1" "PAGE-25 true true"
has "PAGE-26 a server fault with an ignored .env and an error after an ignored script are not told, read from the repository's own ignore rules" "$PG1" "PAGE-26 env none, generated none"
G43="$(printf '%s\n' "$PG1" | grep '^PAGE-43')"
has "PAGE-43 not told as a problem of the change: a 500 with an ignored data folder, a script served from an ignored dist, and what can follow from a picture or a font Loki's browser refused; each names its reason. Still told: the same picture was refused before, and a file nothing ignores" "$G43" "PAGE-43 data: none | the page answers 500, and the copy Loki ran has no data/, dist/, which git ignores, so the cause cannot be told
PAGE-43 dist: none | it needs /app.js, which git ignores, so it is not in the copy Loki ran
PAGE-43 dist prefix: none | it needs /static/app.js, which git ignores, so it is not in the copy Loki ran
PAGE-43 picture: none | it shows a picture, a font or another file of pics.invalid, which Loki's browser does not open, and what looks wrong on it can come from that
PAGE-43 font: none | it shows a picture, a font or another file of pics.invalid, which Loki's browser does not open, and what looks wrong on it can come from that
PAGE-43 same picture before: the browser console shows an error: x is not defined | -
PAGE-43 picture, no fault: none | -
PAGE-43 own file: a file of the page is not there: /new.png | -
PAGE-43 not built: none | it needs /app.js, which git ignores, so it is not in the copy Loki ran"
PG3="$(pgrow once)" LATE="the run was stopped or its time limit came before the look was over"
hasl "PAGE-40 an app that never answers is waited for once: the change is not started for the same wait, and neither the seal nor the pull request starts anything again" "$PG3" "PAGE-40 never 1 0 no wait | visual evidence skipped: it was not started, because the version before it gave no answer (start server did not answer within 2s) |" "PAGE-40 never "
hasl "PAGE-40 a look that was stopped keeps its reason, and no later step takes it up again" "$PG3" "PAGE-40 stopped 1 0 no wait | visual evidence skipped: $LATE | page / not looked at before the fix stage: $LATE" "PAGE-40 stopped "
hasl "PAGE-40 with no time to spare nothing is started, by verify or by the seal, and it is said why" "$PG3" "PAGE-40 no time 0 0 no wait | visual evidence skipped: $LATE | page / not looked at before the fix stage: $LATE" "PAGE-40 no time "
hasl "PAGE-40 files changed after the look: the app is not started again" "$PG3" "PAGE-40 changed 4 0 no wait | visual evidence skipped: the files changed after Loki looked at the pages, and it looks once in a run |" "PAGE-40 changed "
# What an app starts outside its own process group, found by the mark the look gave it; a process of the same program that is not the look's stays.
gone() { local n=0 p; for p in $(cat "$1"); do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done; echo "$(grep -c . "$1") $n"; }
_min_check_job_control || exit 2
node "$PAGE_CHILD" & otherpid=$!
pgrow away > "$PG/away.out"; r="$(gone "$PG/pids-away")"; kill -0 "$otherpid" 2>/dev/null && r="$r kept"
[ "$r" = "4 0 kept" ] && ok "PAGE-42 a server the app put in a session of its own ends with the look, and another program like it is left alone" || bad "PAGE-42 gave: $r $(cat "$PG/away.out")"
(cd "$ROOT/loki-ts" && ROOT="$ROOT" PG="$PG" LOKI_IN_CONTAINER=1 exec bun "$PG/rows.ts" killed) > "$PG/killed.out" 2>&1 & killedpid=$!
for _ in $(seq 1 200); do [ -s "$PG/pids-killed" ] && break; sleep 0.05; done; sleep 0.2; _min_signal_job "$killedpid" KILL; _min_reap_stopped "$killedpid" || exit 1; r="$(gone "$PG/pids-killed")"
pgrow clean; r="$r then $(gone "$PG/pids-killed") $(find "$PG/runs/killed/before_after" -maxdepth 1 \( -name '*-tree' -o -name started.json \) | wc -l | tr -d ' ')"; kill -0 "$otherpid" 2>/dev/null && r="$r kept"
[ "$r" = "2 2 then 2 0 0 kept" ] && ok "PAGE-42 what a killed run left running is ended at the next start, and its copy is gone" || bad "PAGE-42 after a kill gave: $r $(cat "$PG/killed.out")"
has "PAGE-46 what an app leaves in its copy folder ends with the look, also with its environment gone; what has left that folder too is not ended, and the line and the receipt name it" "$(pgrow odd)" "PAGE-46 001,001 | 001,001 true | 001,001"
has "PAGE-47 a server started through a parent that ends at once, with an empty environment in another folder: nothing is guessed or ended, and the line says something may still run" "$(pgrow lost)" "PAGE-47 2 true false"
kill -0 "$otherpid" 2>/dev/null && ok "PAGE-46 a program like it in another folder is left alone" || bad "PAGE-46 ended a program that is not the look's"
(cd "$ROOT/loki-ts" && ROOT="$ROOT" PG="$PG" LOKI_IN_CONTAINER=1 exec bun "$PG/rows.ts" killed odd) > "$PG/killed.out" 2>&1 & killedpid=$!
at="$PG/runs/killed-odd/before_after"; for _ in $(seq 1 200); do grep -q '"seen"' "$at/started.json" 2>/dev/null && break; sleep 0.05; done; sleep 0.7; _min_signal_job "$killedpid" KILL; _min_reap_stopped "$killedpid" || exit 1; kill -KILL "$(cat "$PG/pids-killed-odd.app")"; sleep 0.2; pgrow clean # with the app gone too, nothing says whose child they were
r=""; for p in $(cat "$PG/pids-killed-odd"); do kill -0 "$p" 2>/dev/null && r="$r up" || r="$r ended"; grep -q "pid $p)" "$at/look.json" && r="$r named"; done
[ "$r" = " ended ended up named" ] && ok "PAGE-46 after a killed run the next start does the same, and the record of the look names the one that may still run" || bad "PAGE-46 after a kill gave: $r $(cat "$PG/killed.out")"
rm -f -- "$PAGE_CHILD"; wait "$otherpid" 2>/dev/null; unset PAGE_CHILD
has "PAGE-3 with no browser the page reads not looked at, with the reason, and nothing is held" "$(pgrow nobrowser)" "PAGE-3 page / not looked at before the fix stage: no browser on this computer 0 0 0"
# Which pages a change reaches (features/page_routes.ts, no browser). Defects planted to prove the rows (each reverted): the router file's import of a page is
# followed like any other (PAGE-14 vars); a shared file opens every page it reaches (PAGE-15 frame, PAGE-16 globals); the address search takes any test line (PAGE-15 999); filled gives "1" when nothing is found (PAGE-15 team).
mkdir -p "$PG/vue/src/views" "$PG/vue/src/parts" "$PG/vue/fixtures" "$PG/spa/src/pages" "$PG/spa/src/ui" "$PG/spa/src/styles" "$PG/spa/tests" "$PG/next/app/(shop)/products/[slug]" "$PG/next/app/about" "$PG/next/app/blog/[id]" "$PG/next/app/admin/logs" "$PG/next/components" "$PG/next/prisma"
(
    cd "$PG/spa" || exit 1
    echo '{"name":"spa","scripts":{"dev":"vite"}}' > package.json; echo '{"compilerOptions":{"baseUrl":".","paths":{"#ui/*":["src/ui/*"]}}}' > tsconfig.json
    echo '<div id=root></div><script type="module" src="/src/main.tsx"></script>' > index.html
    printf 'import "./styles/base.css";\nimport { App } from "./App";\n' > src/main.tsx
    cat > src/App.tsx <<'TSX'
import { lazy } from "react";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { Frame } from "./ui/Frame";
import { Cart, Home } from "./pages";
import Banner from "./ui/Banner";
const Orders = lazy(() => import("./pages/Orders"));
import Order from "./pages/Order";
import Team from "./pages/Team";
// <Route path="/old" element={<Cart />} />
export const App = () => <BrowserRouter><Banner /><Routes>
  <Route path="/" element={<Frame wide={{ a: 1 }} />}>
    <Route index element={<Home />} />
    <Route path="cart" element={<Cart />} />
    <Route path="orders"><Route index element={<Orders />} /><Route path=":orderId" element={<Order />} /></Route>
    <Route path="team/:member" element={<Team />} />
    <Route path="*" element={<Home />} />
  </Route>
</Routes></BrowserRouter>;
TSX
    printf 'export { Home } from "./Home";\nexport { Cart } from "./Cart";\n' > src/pages/index.ts
    echo 'import { Total } from "#ui/Total"; export const Home = () => null;' > src/pages/Home.tsx; echo 'import { Total } from "#ui/Total"; import "../styles/cart.scss"; export const Cart = () => null;' > src/pages/Cart.tsx
    echo 'import { Row } from "../ui/Row"; export default () => null;' | tee src/pages/Orders.tsx > src/pages/Order.tsx; echo 'export default () => null;' | tee src/pages/Team.tsx src/ui/Banner.tsx src/ui/Alone.tsx > /dev/null
    echo 'export const Total = 1;' > src/ui/Total.tsx; echo 'export const Row = 1;' > src/ui/Row.tsx; echo 'export const Frame = 1;' > src/ui/Frame.tsx
    echo '@use "vars";' > src/styles/cart.scss; echo '$a: 1;' > src/styles/_vars.scss; echo 'a{}' > src/styles/base.css
    printf 'test("no such order", () => {\n  visit("/orders/999"); // 404\n});\n\n\ntest("an order", () => { visit("http://localhost:5173/orders/A-17?x=1"); });\n' > tests/orders.e2e.ts
    cd "$PG/vue" || exit 1
    echo '{"name":"v","scripts":{"dev":"vite"}}' > package.json; echo '<script type="module" src="/src/main.ts"></script>' > index.html; echo 'import { router } from "./router"; import App from "./App.vue";' > src/main.ts; echo '<template><RouterView/></template>' > src/App.vue
    cat > src/router.ts <<'JS'
import { createRouter } from "vue-router";
import Shell from "./views/Shell.vue";
const About = () => import("./views/About.vue");
export const router = createRouter({ routes: [
  { path: "/", component: Shell, meta: { path: "/wrong" }, children: [
    { path: "", component: () => import("./views/Start.vue") },
    { path: "users/:userId", name: "user", component: () => import("./views/User.vue"), props: (r) => ({ id: r.params.userId }) },
    { path: "about", component: About },
  ] },
  { path: "/:rest(.*)*", component: Shell },
] });
JS
    for v in Shell About Start; do echo '<template>x</template>' > "src/views/$v.vue"; done; printf '<script setup>\nimport Badge from "@/parts/Badge.vue"\n</script>\n' > src/views/User.vue; echo '<template>b</template>' > src/parts/Badge.vue
    echo '{"users":[{"name":"Ann","id":41},{"id":42}]}' > fixtures/db.json
    cd "$PG/next" || exit 1
    echo '{"name":"n","dependencies":{"next":"15"},"scripts":{"dev":"next dev"}}' > package.json
    echo 'import "./globals.css"; export default (p) => p.children;' > app/layout.tsx; echo 'a{}' > app/globals.css
    echo 'import { Card } from "@/components/Card"; export default () => null;' | tee "app/(shop)/products/[slug]/page.tsx" "app/blog/[id]/page.tsx" > app/about/page.tsx; echo 'export default () => null;' | tee app/page.tsx app/admin/page.tsx > app/admin/logs/page.tsx; echo 'export default (p) => p.children;' > app/admin/layout.tsx; echo 'export const Card = 1;' > components/Card.tsx
    printf 'await prisma.author.create({ data: { slug: "ann" } });\nawait prisma.product.create({ data: { name: "Blue", slug: "blue-shirt" } });\n' > prisma/seed.ts
)
cat > "$PG/reach.ts" <<'TS'
const { changedPages } = await import(`${process.env.ROOT}/loki-ts/src/features/page_routes.ts`), pg = process.env.PG!;
const say = (n: string, repo: string, ...files: string[]) => { const r = changedPages(`${pg}/${repo}`, files); console.log(n, r.routes.join(" ") || "-", "|", r.left.map((x: { route: string; why: string }) => `${x.route}: ${x.why}`).join("; ") || "-"); };
say("total", "spa", "src/ui/Total.tsx"); say("vars", "spa", "src/styles/_vars.scss"); say("row", "spa", "src/ui/Row.tsx"); say("team", "spa", "src/pages/Team.tsx"); say("banner", "spa", "src/ui/Banner.tsx"); say("base", "spa", "src/styles/base.css");
say("frame", "spa", "src/ui/Frame.tsx"); say("alone", "spa", "src/ui/Alone.tsx", "src/api.ts", "tests/x.test.tsx"); say("card", "next", "components/Card.tsx"); say("globals", "next", "app/globals.css"); say("badge", "vue", "src/parts/Badge.vue"); say("about", "vue", "src/views/About.vue"); say("app", "vue", "src/App.vue"); say("mixed", "next", "app/globals.css", "app/about/page.tsx", "app/admin/logs/page.tsx"); say("server", "next", "server/db.ts");
// The look itself on that repository, with a stand-in for the capture: which pages each start gets. Then a fix round that changes one more page.
process.env.LOKI_BROWSER = "/bin/sh"; const m = await import(`${process.env.ROOT}/loki-ts/src/integrations/before_after.ts`), fs = await import("node:fs"), asked: string[] = [], runDir = `${pg}/runs/layouts`; fs.mkdirSync(runDir, { recursive: true });
const w = { width: 1280, wide: null, cut: [], empty: false }, reading = { opened: true, said: "", status: 200, errors: [], failed: [], refused: [], desktop: w, phone: w };
const deps = { copy: async () => ({ linked: false }), capture: async (_t: string, sub: string, _c: string[], o: { routes: string[] }) => { asked.push(`${sub.split("/").pop()}: ${o.routes.join(" ")}`); return { screens: [], http: false, skipped: null, pages: o.routes.map((route) => ({ route, reading, again: reading })) }; } };
const look = async (...files: string[]) => { for (const f of files) fs.appendFileSync(`${pg}/next/${f}`, "\n"); return (await m.withPageCheck({ repoDir: `${pg}/next`, runDir, baseSha: "HEAD", emit: () => {}, outputs: () => ({}) }, { status: "completed", data: { changed_files: files } }, new AbortController().signal, deps)).data.page_check.line; };
const first = await look("app/globals.css"), then = await look("app/globals.css", "app/about/page.tsx"); console.log("starts", asked.join(", ")); console.log("said", first.split(": ").slice(2).join(": ")); console.log("later", then.split(". ").slice(1).join(". "));
TS
git -C "$PG/next" init -q -b main; git -C "$PG/next" config user.name t; git -C "$PG/next" config user.email t@example.invalid; git -C "$PG/next" add .; git -C "$PG/next" commit -q -m base
PGR1="$(ROOT="$ROOT" PG="$PG" LOKI_IN_CONTAINER=1 bun "$PG/reach.ts" 2>&1)" NOVAL="and the project's own tests, fixtures and seed name none"
row() { [ "$(printf '%s\n' "$PGR1" | grep "^$2 ")" = "$2 $3" ] && ok "$1" || bad "$1: got $(printf '%s\n' "$PGR1" | grep "^$2 " || head -5 <<< "$PGR1")"; }
row "PAGE-14 a component leads to the pages the router lists that use it, through an alias and a folder's index, and not to the whole app" total "/cart / | -"
row "PAGE-14 a style of a style leads to the page whose stylesheet uses it" vars "/cart | -"
row "PAGE-14 what stands beside the routes is on the page the app starts with" banner "/ | -"
row "PAGE-14 so is a stylesheet the entry file loads" base "/ | -"
row "PAGE-15 a part of an address is filled in with the one a test opens, not with the one a test expects to be missing" row "/orders/A-17 /orders | -"
row "PAGE-15 with no such value the page is named, not opened" team "- | /team/:member: its address needs a value for member, $NOVAL"
ALIKE="the change reaches it only through a file many pages share, and a page of the same layout was opened"
row "PAGE-15 the frame around the routes opens the front page and names the others of that frame" frame "/ | /cart, /orders, /orders/:orderId, /team/:member: $ALIKE"
row "PAGE-15 a component no page uses is named; code and tests that show nothing are not" alone "- | src/ui/Alone.tsx: no page of the app was found that uses it"
row "PAGE-16 pages by folder: a group is no part of the address, and a value comes from the seed's row of that name" card "/products/blue-shirt /about | /blog/[id]: its address needs a value for id, $NOVAL"
row "PAGE-16 a stylesheet every page uses opens the front page and one page of each other layout, and names the rest with the reason" globals "/ /admin/logs | /products/[slug], /about, /admin, /blog/[id]: $ALIKE"
row "PAGE-16 pages that are changed themselves are all opened beside it, and stand for their layout" mixed "/about /admin/logs / | /products/[slug], /admin, /blog/[id]: $ALIKE"
row "PAGE-16 routes written as objects: a child stands under the route around it, and a value comes from the fixture's row of that name" badge "/users/41 | -"
row "PAGE-16 a lazy page of its own name is found, and leads no further" about "/about | -"
row "PAGE-16 the app's frame is on the page it starts with" app "/ | -"
row "PAGE-16 a change of server code reaches no page" server "- | -"
row "PAGE-34 the look opens just those pages, each version started once and the older one first; a later round starts only the change" starts "before: / /admin/logs, after: / /admin/logs, after: /about / /admin/logs"
row "PAGE-34 and the line names the pages of a shared file it left out" said "/; /admin/logs. Not looked at: /products/[slug], /about, /admin, /blog/[id] ($ALIKE)."
row "PAGE-34 a page the later round added is named with the reason" later "Opened, but nothing can be said of: /about (the version before the change: it ran before the change did, without this page, and is not started again). Not looked at: /products/[slug], /admin, /blog/[id] ($ALIKE)."
# A worker can print every expected line and then hang. The process must finish too.
PG2="$(pgrow real)" || bad "real browser checks exited with status $?"
case "$PG2" in NOBROWSER) echo "  not run: PAGE-6 to PAGE-10, PAGE-23 and PAGE-24, no browser on this computer" ;; *)
    want="REAL / the browser console shows an error: cart total is missing
REAL /wide the page is wider than the window at phone width: the window is 390 pixels wide and the page 908 (table reaches furthest)
REAL /cut text is cut off at phone width: \"a long name that ends too soon\" in div
REAL /cut text is cut off at desktop width: \"a long name that ends too soon\" in div
REAL /empty the page is empty: no text, picture or field is on it
REAL /broken the page did not load: the app answered 500
REAL /call a request of the page failed: GET /api/sum answered 500
REAL /added the page did not load: the app answered 500"
    [ "$(printf '%s\n' "$PG2" | grep '^REAL')" = "$want" ] && ok "PAGE-6 a real browser finds each kind of problem on the changed pages, a new page that answers 500 too, and none where the error is old, a call is answered 404 or a wide part scrolls or is cut by its box" || bad "PAGE-6 gave: $PG2"
    [ "$(printf '%s\n' "$PG2" | grep -c '^NOT page')" = 2 ] && has "PAGE-7 the page that needs another host and the one that failed once are named, not held" "$PG2" "seen once and not again, so it does not count: the browser console shows an error: late once" || bad "PAGE-7 gave: $PG2"
    has "PAGE-32 a browser that ends by itself once is opened again, and the page's problem is seen" "$PG2" "AGAIN cart total is missing"
    has "PAGE-33 the reviewer's pictures of both versions are still there when the look, the seal and the pull request are over" "$PG2" "KEPT 5 10 10"
    has "PAGE-27 a page with a request the server never answers is read like any other, not waited out" "$PG2" "POLL 0 0 true"
    printf '%s\n' "$PG2" | grep -E '^POLL(-DETAIL)? ' | cut -c1-800
    has "PAGE-13 the line of a real look: the pages that broke first, the worst before the others, then the fine ones, then those that cannot be judged with the reason" "$(printf '%s\n' "$PG2" | grep '^LINE')" "LINE /broken: the page does not load; /added: the page does not load; /call: a request that fails; and 4 more pages (seen, not proven). Opened too, with nothing new: /same; /once; /list; /poll (a request was still open). Opened, but nothing can be said of: /host (it needs cdn.invalid, which Loki's browser does not open)."
    hasl "PAGE-17 a change of one stylesheet opens the pages that use it and finds what it broke on them, and leaves the page that does not use it" "$PG2" "CSS /cart,/ | wider than the window (seen, not proven)." "CSS "
    has "PAGE-8 the fix stage's brief carries the finding" "$PG2" "BRIEF true"
    hasl "PAGE-9 every app started is gone, and the seal and the pull request show those pictures and start no app" "$PG2" "ONE 4 0 0 5 5 5 null 5" "ONE "
    has "PAGE-41 a key of a committed .env that a page shows whole, cut, in an address and in the console is in none of the kept texts, not even a part of it, and the problems are still told" "$(pgrow secret)" "PAGE-41 0 true true"
    SHOWN="$(pgrow shown)" A="now,was,caps,parts" B="field,shadow,frame"
    has "PAGE-45 a page whose text held the key, on either version, whole, in capitals or in pieces, keeps no picture on disk, for the reviewer, the receipt or the pull request, and each says so; the page beside it keeps its own" "$SHOWN" "PAGE-45 plain.png | $A | /plain | plain.png | $A | $A"
    has "PAGE-45 the same for a key in a field, a closed shadow root and a frame of its own" "$SHOWN" "PAGE-45 plain.png | $B | /plain | plain.png | $B | $B"
    for l in hint,area,pick,alt tip,drawn,open,same button; do hasl "PAGE-45 the same wherever else a page draws text: $l" "$SHOWN" "PAGE-45 plain.png | $l | /plain | plain.png | $l | $l" "PAGE-45 plain.png | $l "; done
    # Stopped in the middle of a look, by TERM: no copy, no worktree, no browser folder and no app stay.
    mkdir -p "$PG/tmp"; (cd "$ROOT/loki-ts" && ROOT="$ROOT" PG="$PG" PAGE_MARK="$PG/mark" TMPDIR="$PG/tmp" LOKI_IN_CONTAINER=1 exec bun "$PG/rows.ts" cut) > "$PG/cut.out" 2>&1 & cutpid=$!
    for _ in $(seq 1 200); do [ -n "$(find "$PG/runs/cut" "$PG/tmp" -name "loki-browser-*" 2>/dev/null)" ] && break; sleep 0.05; done; sleep 0.3
    _min_signal_job "$cutpid"; _min_wait_job "$cutpid"; r="$? $(find "$PG/runs/cut/before_after" -maxdepth 2 \( -name '*-tree' -o -name browser \) | wc -l | tr -d ' ') $(ls "$PG/tmp" | grep -c loki-browser) $(git -C "$PG/app" worktree list | wc -l | tr -d ' ')"
    pgid="$(sed -n 's/^APP //p' "$PG/cut.out" | head -1)"; sleep 0.3; [ -n "$pgid" ] && ! kill -0 -- "-$pgid" 2>/dev/null && r="$r gone"
    [ "$r" = "143 0 0 1 gone" ] && ok "PAGE-23 a look that is stopped by TERM leaves no copy, no worktree, no browser folder and no app" || bad "PAGE-23 gave: $r"
    # Three whole runs on the stub provider. The page breaks in the build and the fix stage is told: once it mends it, once it says the change is not the cause, once it changes nothing.
    pgrun() { # pgrun <name> <fix env...>
        local d="$T/page-$1"; shift; mkdir -p "$d"; cp -R "$FIX/repo" "$d/repo"; cp -R "$PG/app/server.cjs" "$PG/app/package.json" "$d/repo/"; mkdir "$d/repo/public"; echo "<p>home</p>" > "$d/repo/public/index.html"; printf 'verify:\n  start_app: true\n' > "$d/repo/loki.yaml"
        git -C "$d/repo" init -q -b main; git -C "$d/repo" config user.name e2e; git -C "$d/repo" config user.email e2e@example.invalid; git -C "$d/repo" add .; git -C "$d/repo" commit -q -m base
        mkdir -p "$d/repo/.loki/runs/killed/before_after/head-tree/x" "$d/repo/.loki/runs/killed/before_after/after/browser/y" # what a killed run left
        (cd "$d/repo" && env LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" E2E_STUB_MODE=done E2E_STUB_REVIEW=PASS \
            E2E_STUB_EDIT_FILE=public/index.html E2E_STUB_EDIT_FROM="<p>home</p>" E2E_STUB_EDIT_TO="<p>shop</p><script>console.error('cart total is missing')</script>" "$@" \
            E2E_STUB_PROMPT_LOG="$d/prompt" LOKI_RECEIPT_SIGNING_KEY_FILE="$d/k.pem" bash "$ROOT/bin/loki" "add a multiply(a, b) function to calc.ts" --no-pr >"$d/out" 2>&1)
        python3 -I - "$d" <<'PY'
import glob, json, os, sys
d = sys.argv[1]; run = [p for p in glob.glob(d + "/repo/.loki/runs/*") if not p.endswith("killed")][0]
ev = [json.loads(l) for l in open(run + "/events.jsonl")]
r = json.load(open(run + "/receipt.json"))
looks = [len(e["data"].get("page_check", {}).get("found", ["none"])) for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"]
told = any("the browser console shows an error: cart total is missing" in open(f).read() for f in glob.glob(d + "/prompt.*"))
left = [p for p in ("head-tree", "after/browser") if os.path.exists(d + "/repo/.loki/runs/killed/before_after/" + p)]
print(json.dumps([r["verdict"], r.get("held_by")]), file=open(d + "/held", "w")); print([n for n in r.get("not_applicable", []) if n.startswith("page ")], file=open(d + "/why", "w"))
if not looks: print("stopped at the run time cap" if any("run time cap" in x.get("detail", "") for x in r.get("held_by") or []) else "no verify stage completed"); sys.exit(0)
print(r["verdict"], looks[0], looks[-1], sum(e["type"] == "fix.round" for e in ev), "told" if told else "not told", len(r.get("evidence_screens", [])), r.get("pages_seen", []), sum(n.startswith("seen on the changed page /, not proven") for n in r.get("not_applicable", [])), len(left), r.get("pages_looked_at", "none").split(":")[0])
PY
    }
    PAGED="Seen, not proven" BROKE="/"
    r="$(pgrun mended E2E_STUB_FIX=replace E2E_STUB_FIX_FILE=public/index.html E2E_STUB_FIX_FROM="console.error('cart total is missing')" E2E_STUB_FIX_TO=0)"
    [ "$r" = "VERIFIED 1 0 1 told 1 [] 0 0 $PAGED" ] && ok "PAGE-10 a whole run: the new console error is handed to one fix round, and once mended nothing of it is on the record; what a killed run left of its look is gone" || bad "PAGE-10 gave: $r $(cat "$T/page-mended/held" "$T/page-mended/why")"
    r="$(pgrun kept E2E_STUB_FIX=conflict)"
    [ "$r" = "VERIFIED 1 1 1 told 1 ['/: the browser console shows an error: cart total is missing'] 1 0 $BROKE" ] && cmp -s "$T/page-mended/held" "$T/page-kept/held" && ok "PAGE-24 a problem the builder leaves alone holds nothing: the label and what holds it are those of the run that mended it, and the receipt shows it as seen, not proven" || bad "PAGE-24 gave: $r $(cat "$T/page-mended/held" "$T/page-kept/held" "$T/page-kept/why")"
    r="$(pgrun left E2E_STUB_FIX=stepback)"
    [ "$r" = "VERIFIED 1 1 1 told 1 ['/: the browser console shows an error: cart total is missing'] 1 0 $BROKE" ] && ok "PAGE-29 nor does it when the builder answers done and changes no file: one round, no stall on the record, VERIFIED" || bad "PAGE-29 gave: $r $(cat "$T/page-left/held" "$T/page-left/why")"
    mkdir -p "$T/page-late"; cp "$PG/app/package.json" "$T/page-late/keep.json"; echo '{"name":"shop","scripts":{"start":"exec sleep 300"}}' > "$PG/app/package.json"
    r="$(pgrun late E2E_STUB_FIX=conflict LOKI_E10_CAP_S=75)"; mv "$T/page-late/keep.json" "$PG/app/package.json"
    only="$(python3 -I -c 'import json,sys; v,h=json.load(open(sys.argv[1])); print("%s %s" % (v, ",".join(sorted({x["rule"] for x in h or []})) or "-"))' "$T/page-late/held" 2>&1)" # the limit may leave the reviewer no room, and a file no reviewer saw holds: that, and nothing about the pages
    case "$only" in "VERIFIED -" | "NOT_PROVEN review did not run") only=yes ;; esac
    [ "$only" = yes ] && [ "${r#* }" = "0 0 0 not told 0 [] 0 0 Not looked at" ] && ok "PAGE-44 an app that never gets ready, in a run with a limit of 75 s: the receipt is there, nothing about the pages holds it, and it says the pages were not looked at" || bad "PAGE-44 gave: $r $(cat "$T/page-late/held" "$T/page-late/why") $(tail -5 "$T/page-late/out")"
    has "PAGE-28 the pull request shows it too, with what it is worth" "$(cd "$ROOT/loki-ts" && bun -e 'const v = await import("./src/features/visual_evidence.ts"); console.log(v.evidenceSection(process.argv[1]))' "$(ls "$T"/page-kept/repo/.loki/runs/*/receipt.json | head -1)" 2>&1)" "Seen in Loki's browser on this change and not on the version before, not proven. It can come from the copy Loki ran (no ignored files, no data, no sign-in):
- /: the browser console shows an error: cart total is missing" ;;
esac

# ---- COPY: the app runs in a copy, and nothing it does there reaches the person's folder (loki-ts/src/features/visual_evidence.ts openCopy) ----
# Planted, each reverted: openCopy links the whole node_modules (COPY-1, COPY-3); startOf's folder is the person's in sealEvidence (COPY-2); the check of the start text is left out (COPY-3).
CP="$T/copy"; mkdir -p "$CP/shop/node_modules/dep" "$CP/shop/node_modules/.cache" "$CP/shop/packages/lib/node_modules/inner" "$CP/run"
cat > "$CP/shop/server.cjs" <<'JS'
const fs = require("node:fs"), dep = require("dep"), lib = require("lib");
fs.rmSync("node_modules", { recursive: true }); fs.writeFileSync("written.txt", "x");
require("node:http").createServer((q, s) => s.end(`${dep} ${lib} ${fs.readFileSync("word", "utf8").trim()}`)).listen(process.env.PORT, "127.0.0.1");
JS
echo '{"name":"shop","workspaces":["packages/*"],"scripts":{"prestart":"npm run --silent wipe","wipe":"git config core.hooksPath .hooks; rm -rf node_modules/kept packages/lib/node_modules/kept","start":"node server.cjs"}}' > "$CP/shop/package.json"
echo '{"openapi":"3.0.0","paths":{"/health":{}}}' > "$CP/shop/openapi.json"; printf 'node_modules\n.loki\n' > "$CP/shop/.gitignore"; echo old > "$CP/shop/word"; printf 'verify:\n  start_app: true\n' > "$CP/shop/loki.yaml"
echo 'module.exports = "dep"' > "$CP/shop/node_modules/dep/index.js"; echo '{"name":"lib","main":"i.js"}' > "$CP/shop/packages/lib/package.json"; echo 'module.exports = "lib-" + require("inner")' > "$CP/shop/packages/lib/i.js"
echo 'module.exports = 1' > "$CP/shop/packages/lib/node_modules/inner/index.js"; ln -s ../packages/lib "$CP/shop/node_modules/lib"; echo mine > "$CP/shop/node_modules/kept"; echo mine > "$CP/shop/packages/lib/node_modules/kept"
git -C "$CP/shop" init -q -b main; git -C "$CP/shop" config user.name t; git -C "$CP/shop" config user.email t@example.invalid; git -C "$CP/shop" add .; git -C "$CP/shop" commit -q -m base; echo new > "$CP/shop/word"
cat > "$CP/rows.ts" <<'TS'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
const cp = process.env.CP!, src = `${process.env.ROOT}/loki-ts/src`, m = await import(`${src}/integrations/before_after.ts`), vis = await import(`${src}/features/visual_evidence.ts`);
process.env.LOKI_VISUAL_EVIDENCE = "1"; process.env.npm_config_local_prefix = `${cp}/shop`;
const shop = (n: string) => { cpSync(`${cp}/shop`, `${cp}/${n}`, { recursive: true, verbatimSymlinks: true }); mkdirSync(`${cp}/run/${n}`, { recursive: true }); return [`${cp}/${n}`, `${cp}/run/${n}`] as const; };
const headOf = async (d: string) => (await Bun.$`git -C ${d} rev-parse HEAD`.text()).trim();
const whole = (d: string) => [existsSync(`${d}/node_modules/kept`), existsSync(`${d}/packages/lib/node_modules/kept`), !existsSync(`${d}/written.txt`), !readFileSync(`${d}/.git/config`, "utf8").includes("hooksPath"), !existsSync(`${d}/.git/worktrees`)].join(" ");
const said = (r: { answers?: { before: { body: string } | null; after: { body: string } | null }[]; reason: string | null }) => r.answers?.map((a) => `${a.before?.body} / ${a.after?.body}`).join() || r.reason;
// COPY-1 and COPY-2 are about a disk that can give the copy a packages folder of its own. ext4 cannot share blocks, so there this cp makes a whole one; COPY-3 is the disk that cannot.
await Bun.write(`${cp}/disk/cp`, '#!/bin/sh\nfor a; do shift; [ "$a" = --reflink=always ] && a=--reflink=auto; set -- "$@" "$a"; done\nPATH=/usr/bin:/bin exec cp "$@"\n'); await Bun.$`chmod +x ${cp}/disk/cp`;
const plainPath = process.env.PATH!; process.env.PATH = `${cp}/disk:${plainPath}`;
const [a, ra] = shop("a"); console.log("COPY-1", said(await m.captureBeforeAfter(a, ra, ["word"], await headOf(a))), "|", whole(a));
const [b, rb] = shop("b"), notes = new Set<string>(); await vis.sealEvidence(b, rb, { verify: { changed_files: ["word"] } }, notes, undefined, undefined, await headOf(b)); // Any program on the machine that loses its parent during a look adds this one sentence (lostSight): it says nothing about the copy. A leftover named by pid still fails the row.
notes.delete("Something the app started may still run, and Loki did not end it: a program whose parent ended before Loki saw whose child it was, if it is the app's.");
console.log("COPY-2", [...notes].join() || "none", "|", said(vis.readLook(rb) ?? { reason: "no picture" }), "|", whole(b));
process.env.PATH = plainPath;
if (vis.openCopy) {
  const deps = { capture: vis.captureVisualEvidence, copy: (p: string, d: string, ref: string, tree: string | null) => vis.openCopy(p, d, ref, tree, undefined, async () => false) }; // a disk that has no such copy
  const [c, rc] = shop("c"), first = said(await m.captureBeforeAfter(c, rc, ["word"], await headOf(c), { deps })); await Bun.write(`${c}/package.json`, JSON.stringify({ name: "shop", scripts: { start: "node server.cjs" } })); await Bun.$`git -C ${c} commit -qam plain`; rmSync(`${rc}/before_after`, { recursive: true });
  console.log("COPY-3", first, "|", said(await m.captureBeforeAfter(c, rc, ["word"], await headOf(c), { deps })), "|", whole(c), existsSync(`${rc}/before_after/base-tree`), existsSync(`${rc}/before_after/head-tree`));
}
{ // The app starts answering on its assigned port while the optional search for other listeners is stuck.
  const [d, run] = shop("ports"), path = process.env.PATH!, file = cp + "/scanning";
  await Bun.write(d + "/package.json", JSON.stringify({ name: "shop", scripts: { start: "node server.cjs" } }));
  await Bun.write(d + "/server.cjs", 'const t = setInterval(() => { if (require("node:fs").existsSync(process.env.SCAN)) { clearInterval(t); require("node:http").createServer((q, s) => s.end("ok")).listen(process.env.PORT, "127.0.0.1"); } }, 20);');
  await Bun.write(cp + "/lsof", '#!/bin/sh\necho $$ > "$SCAN"\nexec sleep 8\n');
  await Bun.$`chmod +x ${cp}/lsof`;
  process.env.PATH = cp + ":" + path; process.env.SCAN = file;
  try {
    const r = await vis.captureVisualEvidence(d, run, ["word"], { budgetMs: 5000 });
    let running = true;
    try { process.kill(Number(readFileSync(file, "utf8")), 0); } catch (e) { if (e.code === "ESRCH") running = false; }
    console.log("PAGE-53", r.http, r.skipped, running ? "still listed" : "ended");
  } finally { process.env.PATH = path; delete process.env.SCAN; }
}
// The switch: the start script writes a file outside the copy, which only a start can do. `at` is the loki.yaml of the base commit, `change` the one the change brings.
const start = async (n: string, at: string | null, change: string | null, env: Record<string, string> = {}) => {
  const [d, run] = shop(n), out = `${cp}/${n}.outside`, notes = new Set<string>(), old = { ...process.env };
  await Bun.write(`${d}/package.json`, JSON.stringify({ name: "shop", scripts: { start: `echo x >> '${out}'; node server.cjs` } }));
  if (at === null) await Bun.$`rm ${d}/loki.yaml`; else await Bun.write(`${d}/loki.yaml`, at);
  await Bun.$`git -C ${d} commit -qam base`; const base = await headOf(d);
  if (change !== null) { await Bun.write(`${d}/loki.yaml`, change); await Bun.$`git -C ${d} add loki.yaml`; await Bun.$`git -C ${d} commit -qm change`; }
  Object.assign(process.env, env);
  try {
    const pr = await m.captureBeforeAfter(d, run, ["word"], base); await vis.sealEvidence(d, run, { verify: { changed_files: ["word"] } }, notes, undefined, undefined, base);
    return [existsSync(out) ? `started ${readFileSync(out, "utf8").trim().split("\n").length}` : "not started", m.plainWhy(pr.reason ?? "").includes("verify.start_app: true in loki.yaml") ? "pull request says it" : "-", [...notes].some((x) => /^visual evidence skipped: .*verify\.start_app: true in loki\.yaml/.test(x)) ? "receipt says it" : "-"].join(", ");
  } finally { process.env = old; }
};
const yes = "verify:\n  start_app: true\n", no = "verify:\n  start_app: false\n";
console.log("START-1", await start("s1", null, null)); console.log("START-2", await start("s2", yes, no)); console.log("START-3", await start("s3", null, yes), "|", await start("s4", no, yes)); console.log("START-4", await start("s5", null, null, { LOKI_IN_CONTAINER: "1" }));
// Clones: the base commit is the tip of a pull request's branch that holds the setting. `main`: what the default branch says. `then`: what is done to the clone.
const clone = async (n: string, main: string | null, args: string[], then: (d: string) => Promise<unknown> = async () => {}) => {
  const [o] = shop(`${n}-origin`), d = `${cp}/${n}`, run = `${cp}/run/${n}`, out = `${cp}/${n}.outside`, notes = new Set<string>(); mkdirSync(run, { recursive: true });
  await Bun.write(`${o}/package.json`, JSON.stringify({ name: "shop", scripts: { start: `echo x >> '${out}'; node plain.cjs` } })); await Bun.write(`${o}/plain.cjs`, `require("node:http").createServer((q, s) => s.end("ok")).listen(process.env.PORT, "127.0.0.1")`); await Bun.$`git -C ${o} add plain.cjs`; if (main === null) await Bun.$`rm ${o}/loki.yaml`; else await Bun.write(`${o}/loki.yaml`, main);
  await Bun.$`git -C ${o} commit -qam main`; await Bun.$`git -C ${o} switch -qc theirs`; await Bun.write(`${o}/loki.yaml`, `# theirs\n${yes}`); await Bun.$`git -C ${o} add loki.yaml`; await Bun.$`git -C ${o} commit -qm theirs`; await Bun.$`git -C ${o} switch -q main`;
  await Bun.$`git clone -q ${args} file://${o} ${d}`.quiet(); await then(d); await Bun.write(`${d}/word`, "new");
  const base = await headOf(d); await m.captureBeforeAfter(d, run, ["word"], base); await vis.sealEvidence(d, run, { verify: { changed_files: ["word"] } }, notes, undefined, undefined, base);
  return existsSync(out) ? "started" : `not started${[...notes].some((x) => x.includes("verify.start_app: true in loki.yaml")) ? "" : " and not said"}`;
};
const known = async (d: string) => { await Bun.$`git -C ${d} fetch -q --depth 1 origin main:refs/remotes/origin/main`; await Bun.$`git -C ${d} remote set-head origin main`.quiet(); };
console.log("START-8", [await clone("c1", null, ["--depth", "1", "-b", "theirs"]), await clone("c2", null, ["--depth", "1", "-b", "theirs"], known), await clone("c3", null, ["-b", "theirs"]), await clone("c4", yes, ["-b", "theirs"]), await clone("c5", yes, ["-b", "theirs"], (d) => Bun.$`git -C ${d} remote set-head origin -d`.quiet())].join(" | "));
{ const [d, run] = shop("s6"), notes = new Set<string>(); await vis.sealEvidence(d, run, { verify: { changed_files: ["word"] } }, notes); console.log("START-5", said(await m.captureBeforeAfter(d, run, ["word"], "no-such-commit")), "|", [...notes].join()); }
// A run on the pull request's own branch (loki address): it starts from a commit of that pull request, which here holds the setting. `main`: what the target says.
const address = async (n: string, main: string | null) => {
  const [d, run] = shop(n), out = `${cp}/${n}.outside`, { intakeMergeSource } = await import(`${src}/util/base_guard.ts`), notes = new Set<string>();
  await Bun.write(`${d}/package.json`, JSON.stringify({ name: "shop", scripts: { start: `echo x >> '${out}'; node server.cjs` } })); if (main === null) await Bun.$`rm ${d}/loki.yaml`;
  await Bun.$`git -C ${d} commit -qam main`; await Bun.$`git -C ${d} update-ref refs/remotes/origin/main HEAD`; await Bun.$`git -C ${d} switch -qc theirs`;
  await Bun.write(`${d}/loki.yaml`, main === null ? yes : no); await Bun.$`git -C ${d} add loki.yaml`; await Bun.$`git -C ${d} commit -qm theirs`;
  const base = await headOf(d), intake = intakeMergeSource(d, { LOKI_ADDRESS_BASE: "main" });
  await m.captureBeforeAfter(d, run, ["word"], base, { target: vis.settingsTarget?.(intake) }); await vis.sealEvidence(d, run, { intake, verify: { changed_files: ["word"] } }, notes, undefined, undefined, base);
  return existsSync(out) ? "started" : "not started";
};
console.log("START-6", await address("s7", null), "|", await address("s8", yes));
{ // the page look of verify itself, on a page file: off, it starts nothing and gives verify's result back as it was
  const [d, run] = shop("s9"); await Bun.$`rm ${d}/loki.yaml`; await Bun.write(`${d}/index.html`, "a"); await Bun.$`git -C ${d} add -A`; await Bun.$`git -C ${d} commit -qm base`; await Bun.write(`${d}/index.html`, "b");
  const asked: string[] = [], deps = { copy: async () => ({ linked: false }), capture: async (_t: string, sub: string) => { asked.push(sub); return { screens: [], http: false, skipped: "x" }; } }, r = { status: "completed", data: { changed_files: ["index.html"] } };
  const got = await m.withPageCheck({ repoDir: d, runDir: run, baseSha: await headOf(d), emit: () => {}, outputs: () => ({}) }, r, new AbortController().signal, deps); console.log("START-7", asked.length, got === r);
}
TS
CP1="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" CP="$CP" bun "$CP/rows.ts" 2>&1)"
has "COPY-1 a start script that empties node_modules and sets up git hooks runs in a copy of each version: both answer, and the person's folder is as it was" "$CP1" "COPY-1 dep lib-1 old / dep lib-1 new | true true true true true"
has "COPY-2 the receipt's own pictures are taken in a copy too" "$CP1" "COPY-2 none | dep lib-1 old / dep lib-1 new | true true true true true"
printf '%s\n' "$CP1" | grep '^COPY-2 ' | cut -c1-800
has "COPY-3 a disk that cannot copy: an app whose start cleans is not started and it is said why; another one runs on links and empties only them" "$CP1" "COPY-3 the app was not started: its start command installs, cleans or generates files, and this disk cannot give it a copy of node_modules of its own | dep lib-1 new / dep lib-1 new | true true true true true false false"
has "PAGE-53 a slow search for other listeners ends as soon as the assigned port answers" "$CP1" "PAGE-53 true null ended"
has "START-1 without verify.start_app Loki starts nothing: a start script that writes outside the copy wrote nothing, and both places name the setting" "$CP1" "START-1 not started, pull request says it, receipt says it"
has "START-2 with verify.start_app: true at the base commit the app starts as before, once for each version" "$CP1" "START-2 started 2, -, -"
has "START-3 a change that turns the setting on does not turn it on for itself" "$CP1" "START-3 not started, pull request says it, receipt says it | not started, pull request says it, receipt says it"
has "START-4 inside a container the app starts without the setting" "$CP1" "START-4 started 2, -, -"
has "START-5 a base commit that cannot be read allows nothing, whatever the folder says" "$CP1" "START-5 the app was not started"
has "START-6 loki address reads the setting where the pull request left its target: one the pull request holds does not count, and one it takes out still does" "$CP1" "START-6 not started | started"
has "START-7 verify's look at the pages is behind the same setting: it starts nothing and leaves the result as it was" "$CP1" "START-7 0 true"
has "START-8 a setting only the pull request's branch holds starts nothing: in a clone of depth 1, in one that knows the default branch but not where the two meet, and in a whole clone; the default branch's own setting does, also with no origin/HEAD" "$CP1" "START-8 not started | not started | not started | started | started"

# ---- C1: attestation bundle (LOKI_ATTEST=1 at seal, loki proof bundle --attest after the fact) ----
C1="$T/c1"
mkdir -p "$C1"
export RT_ROOT="$ROOT" CANARY="canary-C1-7f3a9e"
cat > "$C1/keys.ts" <<'TS'
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
const { publicJwk } = await import(`${process.env.RT_ROOT}/loki-ts/src/util/receipt_bundle.ts`), d = process.argv[2]!;
for (const n of ["k", "k2"]) { const { privateKey } = generateKeyPairSync("ed25519"); const pub = createPublicKey(privateKey); writeFileSync(`${d}/${n}.pem`, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 }); writeFileSync(`${d}/${n}.jwk`, `${publicJwk(pub)}\n`); writeFileSync(`${d}/${n}.pub.pem`, pub.export({ type: "spki", format: "pem" }) as string); }
TS
cat > "$C1/mk.ts" <<'TS'
// mk.ts <out>: a signed run c1-run under <out>/.loki/runs from the demo receipt, signed with LOKI_RECEIPT_SIGNING_KEY_FILE.
// C1_DECISIONS=1: a policy.decided and an approval.recorded inside the signed prefix. C1_LATE=1: a policy.decided after it.
// C1_REVIEW=1: a review that ran. C1_NOTRUN=1: every check not_run. CANARY lands in the receipt's free text and in event data (actor, prompt, reason, inputs).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, out = process.argv[2]!, can = process.env.CANARY!;
const v = await import(`${root}/loki-ts/src/engine10/verify_cmd.ts`), sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`);
const fx = `${root}/skills/fixtures/demo-receipt`, rid = "c1-run", dir = `${out}/.loki/runs/${rid}`;
mkdirSync(dir, { recursive: true });
const all = readFileSync(`${fx}/events.jsonl`, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const at = all.findIndex((e) => e.type === "receipt.sealed"), pre = all.slice(0, at), post = [all[at], all.find((e, i) => i > at && e.type === "stage.completed"), all.find((e) => e.type === "run.completed")]; // no log.sealed: C1_SEALED writes its own
pre[0].data.change_id = process.env.C1_LEAKY === "1" ? "sk-ant-api03-" + "Z".repeat(30) : "CHG0030001"; pre[0].data.actor = can; pre.find((e) => e.type === "session.started").data.prompt = can;
const ev = (type: string, data: Record<string, unknown>) => ({ v: 1, seq: 0, ts: "2026-10-17T05:41:00.000Z", run: rid, type, stage: null, data });
if (process.env.C1_LEAKY === "1") pre.push(ev("policy.decided", { action: "ghp_" + "A1b2C3d4E5".repeat(4), decision: "allow" }), ev("approval.recorded", { action: "deploy", decision: "approved", approver: "alice@example.com" }));
if (process.env.C1_DECISIONS === "1") pre.push(ev("policy.decided", { action: "deploy", decision: "require_approval", reason: `because ${can}`, policy_revision: "a".repeat(64), inputs: { token: can } }), ev("approval.recorded", { action: "deploy", decision: "approved", approver: "alice@example.com", via: `cli ${can}`, reason: can }));
const tail = process.env.C1_LATE === "1" ? [ev("policy.decided", { action: "pr", decision: "allow", reason: can }), ...post] : post;
// C1_SEALED=1: log_seal true and a signed end seal after run.completed, as a real run writes. C1_MID=1: a decision and an approval between the
// receipt-bound prefix and run.completed (the end seal signs them). C1_AFTER=1: a change.linked after the end seal. C1_HOLD=1: events.jsonl stops
// before run.completed and the rest goes to <out>/rest.jsonl (the log as the seal hook sees it). C1_LOKIVER: the receipt's loki_version.
const sealed = process.env.C1_SEALED === "1";
const mid = sealed && process.env.C1_MID === "1" ? [ev("policy.decided", { action: "merge", decision: "deny" }), ev("approval.recorded", { action: "merge", decision: "approved", approver: "bob@example.com" })] : [];
const body = sealed ? [...tail.slice(0, -1), ...mid, tail[tail.length - 1]] : tail;
const lines = [...pre, ...body].map((e, i) => JSON.stringify({ ...e, seq: i, run: rid }));
const r = JSON.parse(readFileSync(`${fx}/receipt.json`, "utf8"));
r.run_id = rid; delete r.log_seal; delete r.verification; delete r.receipt_sha256;
r.evidence = [`ran with ${can}`]; r.not_proven = [...(r.not_proven ?? []), can];
r.events_sha256 = createHash("sha256").update(lines.slice(0, pre.length).join("\n") + "\n").digest("hex");
if (process.env.C1_LEAKY === "1") { r.checks = [{ name: "run /Users/bob/work/secret.test.ts", result: "fail" }]; }
if (process.env.C1_VERDICT) r.verdict = process.env.C1_VERDICT;
r.proof = (await import(`${root}/tests/min/fixtures/proof.ts`)).PROOF;
if (process.env.C1_NOTRUN === "1") r.checks = r.checks.map((c: Record<string, unknown>) => ({ ...c, result: "not_run" }));
if (process.env.C1_REVIEW === "1") r.review = { provider: "claude", vendor_differs: false, level: "light", ran: "reviewer (claude-sonnet-5-5)" };
if (sealed) r.log_seal = true;
if (process.env.C1_LOKIVER) r.loki_version = process.env.C1_LOKIVER;
if (process.env.C1_SEALACC) r.seal_accuracy = process.env.C1_SEALACC; // the signed Seal accuracy line (RELEASE A verify legs)
r.receipt_sha256 = v.computeReceiptHash(r);
const s = sg.signReceipt(rid, r.receipt_sha256); r.verification = { jwt: s.jwt, kid: s.kid };
if (!s.jwt) { console.error(`C1 FIXTURE: receipt not signed: ${sg.signingKeyProblem() ?? "no key"} (key file ${process.env.LOKI_RECEIPT_SIGNING_KEY_FILE})`); process.exit(3); }
writeFileSync(`${dir}/receipt.json`, JSON.stringify(r, null, 2) + "\n");
if (sealed) {
  const { createPrivateKey, sign } = await import("node:crypto");
  const rs = lines.findIndex((l) => JSON.parse(l).type === "receipt.sealed"), e0 = JSON.parse(lines[rs]!); e0.data = { ...e0.data, receipt_sha256: r.receipt_sha256, kid: s.kid }; lines[rs] = JSON.stringify(e0);
  const sha = createHash("sha256").update(lines.join("\n") + "\n").digest("hex"), sig = sign(null, Buffer.from(`${sha}:false`), createPrivateKey(readFileSync(process.env.LOKI_RECEIPT_SIGNING_KEY_FILE!))).toString("base64url");
  lines.push(JSON.stringify({ ...ev("log.sealed", { kid: s.kid, events_sha256: sha, tampered: false, sig }), seq: lines.length, run: rid }));
  if (process.env.C1_AFTER === "1") lines.push(JSON.stringify({ ...ev("change.linked", { rel: "pr", ref: "https://github.com/o/r/pull/7" }), seq: lines.length, run: rid }));
}
const hold = sealed && process.env.C1_HOLD === "1" ? lines.findIndex((l) => JSON.parse(l).type === "run.completed") : lines.length;
writeFileSync(`${dir}/events.jsonl`, lines.slice(0, hold).join("\n") + "\n");
if (hold < lines.length) writeFileSync(`${out}/rest.jsonl`, lines.slice(hold).join("\n") + "\n");
TS
cat > "$C1/hook.ts" <<'TS'
// hook.ts <runDir>: fill the hook slots as the CLI does, then call hooks.sealed with the sealed receipt, as seal.ts does.
import { readFileSync } from "node:fs";
const root = process.env.RT_ROOT!, dir = process.argv[2]!;
(await import(`${root}/loki-ts/src/contrib/index.ts`)).registerContrib();
const { hooks } = await import(`${root}/loki-ts/src/engine10/hooks.ts`);
try { hooks.sealed?.(dir, JSON.parse(readFileSync(`${dir}/receipt.json`, "utf8"))); console.log("HOOK returned"); } catch (e) { console.log(`HOOK threw ${(e as Error).message}`); }
TS
cat > "$C1/resign.ts" <<'TS'
// resign.ts <in> <out> <keyfile> <edit>: decode an attestation, apply one edit, sign it again with keyfile (edit "none": only the signer changes).
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, [inp, outp, keyf, edit] = process.argv.slice(2) as [string, string, string, string];
const d = await import(`${root}/loki-ts/src/features/receipt_dsse.ts`), sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`);
const st = JSON.parse(Buffer.from(JSON.parse(readFileSync(inp, "utf8")).payload, "base64").toString("utf8"));
if (edit === "nullpayload") { const k0 = createPrivateKey(readFileSync(keyf)); writeFileSync(outp, JSON.stringify(d.signStatement(null as never, k0, sg.kidOf(createPublicKey(k0)))) + "\n"); process.exit(0); }
if (edit === "deep") { let o: Record<string, unknown> = {}; const top = o; for (let i = 0; i < 300; i++) { const n = {}; o.x = n; o = n; } st.predicate.deep = top; }
if (edit === "nobom") { st.predicate.aiBom = null; st.predicate.evidence = st.predicate.evidence.filter((e: string) => e !== "aiBom"); }
if (edit === "compliant") { const c = st.predicate.controls; c.frameworks[1].status = "mapped"; c.rows.push({ id: "soc2-tsc:CC8.1", framework: "soc2-tsc", control: "CC8.1", controlText: "SOC 2 CC8.1 compliant", evidence: ["signedReceipt"], supports: "", doesNotShow: "" }); c.statement = "This change is SOC 2 and ISO 27001 compliant."; }
if (edit === "compliantflag") st.predicate.compliant = true;
if (edit === "zerodigest") st.predicate.controls.mapping.digest.sha256 = "0".repeat(64);
if (edit === "inventrow") st.predicate.controls.rows.push({ id: "nist-ssdf:PS.2.1", framework: "nist-ssdf", control: "PS.2.1", controlText: "x", evidence: [], supports: "x", doesNotShow: "x" });
if (edit === "statement") st.predicate.controls.statement = "This change is compliant.";
if (edit === "generator") st.predicate.generator = { name: "loki-mode", version: "1.0.0", note: "compliant" };
if (edit === "unsigned") st.predicate.unsignedChangeEvents = [];
if (edit === "dropreview") st.predicate.review = null;
if (edit === "soc2row") st.predicate.controls.rows.push({ id: "soc2-tsc:CC8.1", framework: "soc2-tsc", control: "CC8.1", evidence: ["signedReceipt"] });
if (edit === "addrow") st.predicate.controls.rows.push({ id: "nist-ssdf:PO.4.2", framework: "nist-ssdf", control: "PO.4.2", evidence: ["policyDecisions", "eventLog"] });
if (edit === "hideunsigned") { st.predicate.unsignedChangeEvents = []; st.predicate.eventLog.annotations.linesSeen = st.predicate.eventLog.annotations.lines; }
if (edit === "genver") st.predicate.generator.version = "soc2-compliant";
if (edit === "nodigest") delete st.predicate.controls.mapping.digest;
if (edit === "genver2") st.predicate.generator.version = "9.9.9";
if (edit === "genver3") st.predicate.generator.version = "99.0.0";
// toreceipt: an end-seal bundle re-bound to the receipt prefix, its later decisions moved to the listed events; downgrade: the same with linesSeen
// lowered to that prefix (a seal-time shape); tolog: a seal-time bundle re-bound to the end seal, linesSeen kept.
if (edit === "toreceipt" || edit === "downgrade" || edit === "tolog") {
  const { createHash } = await import("node:crypto"), dir = outp.slice(0, outp.lastIndexOf("/")), p = st.predicate, a = p.eventLog.annotations;
  const r = JSON.parse(readFileSync(`${dir}/receipt.json`, "utf8")), L = readFileSync(`${dir}/events.jsonl`, "utf8").split("\n").filter((l) => l.trim());
  const h = (k: number) => createHash("sha256").update(k ? L.slice(0, k).join("\n") + "\n" : "").digest("hex");
  let n = 0; while (n < L.length && h(n) !== r.events_sha256) n++;
  if (edit === "tolog") n = L.findIndex((l) => JSON.parse(l).type === "log.sealed");
  const seen = edit === "downgrade" ? n : a.linesSeen, all = L.map((l, i) => ({ i, e: JSON.parse(l), l })), C = ["policy.decided", "approval.recorded", "deploy.recorded", "change.linked"];
  const line = (x: { i: number; e: { data: Record<string, unknown> }; l: string }) => ({ seq: x.i, lineSha256: createHash("sha256").update(x.l).digest("hex"), changeId: null, action: x.e.data.action ?? null, decision: x.e.data.decision ?? null });
  p.policyDecisions = all.filter((x) => x.i < n && x.e.type === "policy.decided").map((x) => ({ ...line(x), policyRevision: x.e.data.policy_revision ?? null }));
  p.approvals = all.filter((x) => x.i < n && x.e.type === "approval.recorded").map((x) => ({ ...line(x), approver: x.e.data.approver ?? null, via: null }));
  p.unsignedChangeEvents = all.filter((x) => x.i >= n && x.i < seen && C.includes(x.e.type)).map((x) => ({ seq: x.i, type: x.e.type }));
  p.eventLog = { ...p.eventLog, name: `events.jsonl#lines=1-${n}`, digest: { sha256: h(n) }, annotations: { ...a, lines: n, linesSeen: seen, boundBy: edit === "tolog" ? "log.sealed" : "receipt.events_sha256" } };
}
const k = createPrivateKey(readFileSync(keyf));
writeFileSync(outp, JSON.stringify(d.signStatement(st, k, sg.kidOf(createPublicKey(k)))) + "\n");
TS
(cd "$ROOT/loki-ts" && bun "$C1/keys.ts" "$C1") || bad "C1 fixture: keys.ts exited $?"
[ -s "$C1/k.pem" ] && [ -s "$C1/k2.pem" ] || bad "C1 fixture: the test keys were not written"
c1mk() { # c1mk <name> [VAR=val...] -> a signed run at $C1/<name>/.loki/runs/c1-run
    local n="$1"; shift
    (cd "$ROOT/loki-ts" && env LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" "$@" bun "$C1/mk.ts" "$C1/$n") || bad "C1 fixture: mk.ts $n exited $? (see the C1 FIXTURE line above)"
}
c1hook() { # c1hook <name> [VAR=val...] -> the hook's own line; stderr in $C1/<name>.err
    local n="$1"; shift
    (cd "$ROOT/loki-ts" && env -u LOKI_ATTEST LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" "$@" bun "$C1/hook.ts" "$C1/$n/.loki/runs/c1-run" 2>"$C1/$n.err")
}
c1pred() { # c1pred <attestation file> <python expression over p (predicate) and st (statement)>
    python3 -I -c 'import json, base64, sys
st = json.loads(base64.b64decode(json.load(open(sys.argv[1]))["payload"])); p = st["predicate"]
print(eval(sys.argv[2]))' "$1" "$2" 2>&1
}
c1v() { # c1v <args...> -> "<rc> <verdict line>|<first indented reason>"
    local out rc
    out="$(cd "$C1" && bash "$ROOT/bin/loki" verify "$@" 2>&1)"; rc=$?
    printf '%s %s|%s\n' "$rc" "$(printf '%s\n' "$out" | sed -n 's/^verdict: //p' | head -1)" "$(printf '%s\n' "$out" | sed -n 's/^  //p' | head -1)"
}
RD() { printf '%s/%s/.loki/runs/c1-run' "$C1" "$1"; }

# C1-1: switch off writes exactly what writeAiBom writes (no new file, no stderr); switch on adds attestation.dsse.json.
c1mk off; c1mk on C1_DECISIONS=1 C1_REVIEW=1
r="$(c1hook off)"; offls="$(ls "$(RD off)" | tr '\n' ' ')"; offerr="$(cat "$C1/off.err")"
[ "$r" = "HOOK returned" ] && [ "$offls" = "ai-bom.cdx.json events.jsonl receipt.json " ] && [ -z "$offerr" ] && ok "C1-1 LOKI_ATTEST unset: the sealed hook writes only the AI-BOM, no attestation, no stderr" || bad "C1-1 switch off gave: $r | $offls | $offerr"
r="$(c1hook on LOKI_ATTEST=1)"; onls="$(ls "$(RD on)" | tr '\n' ' ')"
[ "$r" = "HOOK returned" ] && [ "$onls" = "ai-bom.cdx.json attestation.dsse.json events.jsonl receipt.json " ] && [ ! -s "$C1/on.err" ] && ok "C1-1 LOKI_ATTEST=1: the sealed hook adds attestation.dsse.json after the AI-BOM" || bad "C1-1 switch on gave: $r | $onls | $(cat "$C1/on.err")"
r="$(cd "$ROOT/loki-ts" && bun -e 'const a = await import("./src/contrib/ai_bom.ts"), d = await import("./src/features/receipt_dsse.ts"); console.log(a.AI_BOM_FILE === d.ATTEST_AI_BOM)' 2>&1)"
[ "$r" = true ] && ok "C1-1 the attestation names the file the AI-BOM writer writes" || bad "C1-1 AI-BOM file name differs: $r"

# C1-2: every digest in the predicate matches the file on disk; subject is the commit, tree and diff; both verify paths say VERIFIED.
A="$(RD on)/attestation.dsse.json"
want="$(python3 -I -c 'import hashlib, json, sys
d = sys.argv[1]; r = json.load(open(d + "/receipt.json"))
h = lambda b: hashlib.sha256(b).hexdigest()
print(h(open(d + "/receipt.json", "rb").read()), h(open(d + "/ai-bom.cdx.json", "rb").read()), r["events_sha256"], r["head_sha"], r["tree"], r["diff_sha256"], r["receipt_sha256"])' "$(RD on)")"
got="$(c1pred "$A" '" ".join([p["receipt"]["digest"]["sha256"], p["aiBom"]["digest"]["sha256"], p["eventLog"]["digest"]["sha256"], st["subject"][0]["digest"]["gitCommit"], st["subject"][0]["digest"]["gitTree"], st["subject"][1]["digest"]["sha256"], p["receipt"]["annotations"]["receiptSha256"]])')"
[ -n "$want" ] && [ "$got" = "$want" ] && ok "C1-2 every digest matches its file: receipt.json bytes, AI-BOM, the receipt-bound event log prefix, commit, tree, diff" || bad "C1-2 digests: want '$want' got '$got'"
r="$(c1pred "$A" '[st["_type"], st["predicateType"], p["changeId"], p["eventLog"]["annotations"]["boundBy"], len(p["policyDecisions"]), len(p["approvals"])]')"
[ "$r" = "['https://in-toto.io/Statement/v1', 'https://autonomi.dev/loki/attestation/v1', 'CHG0030001', 'receipt.events_sha256', 1, 1]" ] && ok "C1-2 an in-toto Statement v1 with Loki's own predicate type, the change id, and the decision and approval in the signed prefix" || bad "C1-2 statement shape: $r"
r="$(c1v --pubkey "$C1/k.jwk" "$A")"
case "$r" in "0 VERIFIED (head drift not checked: no checkout beside this file)|") ok "C1-2 loki verify <attestation file>: VERIFIED rc 0, and the verdict line says head drift was not checked (no checkout beside the file)" ;; *) bad "C1-2 attestation verify gave: $r" ;; esac
out="$(cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$(RD on)/receipt.json" 2>&1)"; rc=$?
[ "$rc" = 0 ] && grep -q '^  evidence bundle: VERIFIED (kid .*1 policy decision(s) and 1 approval(s) in the signed log on disk (lines 1-34, bound by receipt.events_sha256); 4 control row(s); absent: nothing; 0 change event(s) after its signed prefix listed, not counted; 0 more since the bundle was written, not counted; no rows, no coverage implied: AICPA 2017 Trust Services Criteria (With Revised Points of Focus, 2022) (source not read), ISO/IEC 27001:2022 Annex A (source not read)$' <<< "$out" && ok "C1-2 loki verify <receipt> checks the attestation beside it and says so" || bad "C1-2 receipt verify with attestation: rc $rc $(tr '\n' '|' <<< "$out")"

# C1-3: an altered or missing referenced file, or an altered bundle, fails closed with the reason.
c1copy() { rm -rf "${C1:?}/$1"; cp -R "$C1/on" "$C1/$1"; }
c1copy t1; printf '\n' >> "$(RD t1)/receipt.json" # same receipt_sha256 and signature, different bytes
r="$(c1v --pubkey "$C1/k.jwk" "$(RD t1)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: receipt.json changed after the bundle was signed"*) ok "C1-3a receipt.json re-written after the attestation: TAMPERED rc 1, named" ;; *) bad "C1-3a altered receipt gave: $r" ;; esac
c1copy t2; python3 -I -c 'import sys
p = sys.argv[1]; t = open(p).read(); assert "\"type\":\"cost\"" in t; open(p, "w").write(t.replace("\"type\":\"cost\"", "\"type\":\"cost\" ", 1))' "$(RD t2)/events.jsonl"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD t2)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: the receipt beside it is TAMPERED: events.jsonl"*) ok "C1-3b one line of the signed event log edited: TAMPERED rc 1, the event log named" ;; *) bad "C1-3b altered log gave: $r" ;; esac
c1copy t3; python3 -I -c 'import sys
p = sys.argv[1]; open(p, "w").write(open(p).read().replace("CycloneDX", "CycloneDx", 1))' "$(RD t3)/ai-bom.cdx.json"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD t3)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: ai-bom.cdx.json changed after the bundle was signed"*) ok "C1-3c the AI-BOM edited: TAMPERED rc 1, named" ;; *) bad "C1-3c altered AI-BOM gave: $r" ;; esac
c1copy t4; rm -f "$(RD t4)/ai-bom.cdx.json"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD t4)/receipt.json")"
case "$r" in "1 TAMPERED|evidence bundle: ai-bom.cdx.json, which it references, is missing") ok "C1-3d the AI-BOM deleted: loki verify <receipt> fails closed, TAMPERED rc 1, named" ;; *) bad "C1-3d missing AI-BOM gave: $r" ;; esac
c1copy t5; python3 -I -c 'import base64, json, sys
p = sys.argv[1]; e = json.load(open(p)); b = base64.b64decode(e["payload"]).replace(b"\"require_approval\"", b"\"allow\"", 1)
e["payload"] = base64.b64encode(b).decode(); json.dump(e, open(p, "w"))' "$(RD t5)/attestation.dsse.json"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD t5)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: DSSE signature does not verify") ok "C1-3e the bundle itself edited (require_approval to allow): TAMPERED rc 1" ;; *) bad "C1-3e altered bundle gave: $r" ;; esac

# C1-4: an unsigned bundle, or one signed by another key, never verifies.
c1copy u1; python3 -I -c 'import json, sys; p = sys.argv[1]; e = json.load(open(p)); e["signatures"] = []; json.dump(e, open(p, "w"))' "$(RD u1)/attestation.dsse.json"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD u1)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: DSSE signature does not verify") ok "C1-4a an unsigned attestation: TAMPERED rc 1" ;; *) bad "C1-4a unsigned bundle gave: $r" ;; esac
c1copy u2; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$A" "$(RD u2)/attestation.dsse.json" "$C1/k2.pem" none)
r="$(c1v --pubkey "$C1/k.jwk" "$(RD u2)/attestation.dsse.json")"
case "$r" in "2 UNCHECKED|evidence bundle: no key for keyid"*) ok "C1-4b signed by a key the verifier does not hold: UNCHECKED rc 2, never VERIFIED" ;; *) bad "C1-4b other-key bundle gave: $r" ;; esac
r="$(cd "$C1" && LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" LOKI_RECEIPT_RETIRED_PUBKEYS="$C1/k2.pub.pem" bash "$ROOT/bin/loki" verify "$(RD u2)/attestation.dsse.json" 2>&1 | sed -n 's/^verdict: //p;s/^  //p' | tr '\n' '|')"
case "$r" in "TAMPERED|evidence bundle: it is signed by key "*", the receipt by key "*) ok "C1-4c signed by a second known key, not the receipt's: TAMPERED, both kids named" ;; *) bad "C1-4c second-key bundle gave: $r" ;; esac

# C1-5: a control row appears only when its evidence is present; a decision outside the signed prefix is listed, never counted.
c1mk plain; c1hook plain LOKI_ATTEST=1 >/dev/null; c1mk late C1_LATE=1; c1hook late LOKI_ATTEST=1 >/dev/null
rows() { c1pred "$(RD "$1")/attestation.dsse.json" '",".join(r["control"] for r in p["controls"]["rows"])'; }
[ "$(rows plain)" = "PO.3.3,PW.8.2" ] && [ "$(rows on)" = "PO.3.3,PO.4.2,PW.7.2,PW.8.2" ] && ok "C1-5 no decision and no review: no PO.4.2 and no PW.7.2 row; with both in the signed log, both rows" || bad "C1-5 rows: plain '$(rows plain)' on '$(rows on)'"
r="$(c1pred "$(RD late)/attestation.dsse.json" '[len(p["policyDecisions"]), p["unsignedChangeEvents"], "policyDecisions" in p["evidence"]]')"
[ "$r" = "[0, [{'seq': $(grep -n '"type":"receipt.sealed"' "$FX/events.jsonl" | cut -d: -f1 | awk '{print $1 - 1}'), 'type': 'policy.decided'}], False]" ] && [ "$(rows late)" = "PO.3.3,PW.8.2" ] && ok "C1-5 a decision after the signed prefix is listed as unsigned, counted 0, and claims no row" || bad "C1-5 late decision: $r rows $(rows late)"
r="$(c1pred "$A" '[(f["id"], f["status"]) for f in p["controls"]["frameworks"]]')"
[ "$r" = "[('nist-ssdf', 'mapped'), ('soc2-tsc', 'source not read'), ('iso27001-2022', 'source not read')]" ] && ok "C1-5 the two frameworks whose official text was not read say 'source not read' in the bundle" || bad "C1-5 frameworks: $r"
r="$(cd "$ROOT/loki-ts" && bun -e 'const d = await import("./src/features/receipt_dsse.ts"); const m = JSON.parse(await Bun.file("data/control-mapping.json").text()); const notRead = m.frameworks.filter((f: { status: string }) => f.status !== "mapped").map((f: { id: string }) => f.id); const shipped = m.rows.filter((x: { framework: string }) => notRead.includes(x.framework)).length; const fake = { ...m, rows: [...m.rows, { id: "soc2-tsc:X", framework: "soc2-tsc", control: "X", controlText: "", evidence: ["signedReceipt"], supports: "", doesNotShow: "" }, { id: "nowhere:Y", framework: "nowhere", control: "Y", controlText: "", evidence: ["signedReceipt"], supports: "", doesNotShow: "" }] }; const b = d.buildAttestation(process.argv[1], "export", "0.0.0", { mapping: { mapping: fake, sha256: "f".repeat(64) } }); console.log(notRead.join("+"), shipped, b.ok ? b.statement.predicate.controls.rows.filter((x: { framework: string }) => x.framework !== "nist-ssdf").length : b.error)' "$(RD on)" 2>&1)"
[ "$r" = "soc2-tsc+iso27001-2022 0 0" ] && ok "C1-5 a framework with status 'source not read' (or one not listed) contributes no row to a bundle, even when a row for it is in the mapping and its evidence is present; the shipped file has 0 such rows" || bad "C1-5 source-not-read rows: $r"
rm -rf "${C1:?}/f2"; cp -R "$C1/plain" "$C1/f2"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$(RD plain)/attestation.dsse.json" "$(RD f2)/attestation.dsse.json" "$C1/k.pem" soc2row)
r="$(c1v --pubkey "$C1/k.jwk" "$(RD f2)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its controls.rows does not match this verifier's control mapping") ok "C1-5 a signed bundle that claims a row from a 'source not read' framework: TAMPERED rc 1" ;; *) bad "C1-5 source-not-read row claim gave: $r" ;; esac
r="$(c1pred "$A" '[any("nistCrossReference" in x for x in p["controls"]["rows"]), "crossReferenceNote" in p["controls"], "SP80053" in json.dumps(p)]')"
m="$(python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print([x["nistCrossReference"][0] for x in d["rows"]], "subset of NIST" in d["crossReferenceNote"], [c["reason"] for c in d["consideredNotMapped"] if c["control"] == "approvals"])' "$ROOT/loki-ts/data/control-mapping.json")"
[ "$r" = "[False, False, False]" ] && [ "$m" = "['SP80053: SA-15', 'SP80053: SA-15, SA-15(1), SA-15(11)', 'SP80053: SA-11, SA-11(1), SA-11(4), SA-15(7)', 'SP80053: SA-11, SA-11(5), SA-11(8), SA-15(7)'] True ['no SSDF task read here is an approval control']" ] && ok "C1-5 NIST's own cross-references stay in the mapping file, labelled a subset not verified by Loki, and never reach a signed row; the approvals note names no unread source" || bad "C1-5 cross-references: bundle $r, file $m"
rm -rf "${C1:?}/f1"; cp -R "$C1/plain" "$C1/f1"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$(RD plain)/attestation.dsse.json" "$(RD f1)/attestation.dsse.json" "$C1/k.pem" addrow)
r="$(c1v --pubkey "$C1/k.jwk" "$(RD f1)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its controls.rows does not match this verifier's control mapping") ok "C1-5 a signed bundle that claims PO.4.2 with no decision in the log: TAMPERED rc 1" ;; *) bad "C1-5 forged row gave: $r" ;; esac

c1mk notrun C1_NOTRUN=1; c1hook notrun LOKI_ATTEST=1 >/dev/null
[ "$(rows notrun)" = "PO.3.3" ] && [ "$(c1pred "$(RD notrun)/attestation.dsse.json" '[c["result"] for c in p["checks"]], "checks" in p["evidence"]')" = "(['not_run', 'not_run'], False)" ] && ok "C1-5 checks that never ran are listed but claim no testing row (no PW.8.2)" || bad "C1-5 not_run checks: rows $(rows notrun)"

# C1-6: no canary from the receipt's free text, event data (actor, prompt, reason, inputs) or the environment is in the bundle.
r="$(cd "$ROOT/loki-ts" && env SOME_SECRET="$CANARY" bun -e 'const d = await import("./src/features/receipt_dsse.ts"), b = d.buildAttestation(process.argv[1], "export", "0.0.0"); console.log(b.ok ? JSON.stringify(b.statement) : b.error)' "$(RD on)" 2>&1)"
n="$(cat "$(RD on)/receipt.json" "$(RD on)/events.jsonl" | grep -o "$CANARY" | grep -c .)"
[ "$n" -ge 6 ] && [ "$(c1pred "$A" 'p["approvals"][0]["via"]')" = None ] && case "$r" in *'"_type"'*) true ;; *) false ;; esac && ! grep -q "$CANARY" <<< "$r" && ! python3 -I -c 'import base64, json, sys; sys.exit(0 if sys.argv[2] in base64.b64decode(json.load(open(sys.argv[1]))["payload"]).decode() else 1)' "$A" "$CANARY" \
    && ok "C1-6 the canary sits in $n places of the run's receipt and log and in the environment; the bundle holds none of it (a non-id value such as the approval via is withheld as null; id-shaped values and check names are copied by design)" || bad "C1-6 canary: in run $n, bundle: $(grep -o "$CANARY" <<< "$r" | head -1) $(head -c 200 <<< "$r")"

# C1-7: a failure to write the bundle never fails the hook, the receipt or the AI-BOM: one stderr line.
c1mk nokey; before="$(shasum -a 256 "$(RD nokey)/receipt.json")"
r="$(c1hook nokey LOKI_ATTEST=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/absent.pem")"
[ "$r" = "HOOK returned" ] && [ "$(wc -l < "$C1/nokey.err" | tr -d ' ')" = 1 ] && grep -q '^evidence bundle skipped: ' "$C1/nokey.err" && [ -f "$(RD nokey)/ai-bom.cdx.json" ] && [ ! -e "$(RD nokey)/attestation.dsse.json" ] && [ "$(shasum -a 256 "$(RD nokey)/receipt.json")" = "$before" ] \
    && ok "C1-7 no signing key: the hook returns, one stderr line, AI-BOM written, receipt unchanged, no attestation" || bad "C1-7 no key gave: $r | $(cat "$C1/nokey.err") | $(ls "$(RD nokey)" | tr '\n' ' ')"
c1mk nolog; rm -f "$(RD nolog)/events.jsonl"; r="$(c1hook nolog LOKI_ATTEST=1)"
[ "$r" = "HOOK returned" ] && [ "$(cat "$C1/nolog.err")" = "evidence bundle skipped: events.jsonl is missing" ] && ok "C1-7 no event log: the hook returns and says why on one line" || bad "C1-7 no log gave: $r | $(cat "$C1/nolog.err")"

# C1-8: after the fact, loki proof bundle --attest writes the attestation and the AI-BOM it references into the bundle, and it verifies there;
# without --attest the bundle holds exactly the files it did before.
(cd "$C1/on" && LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" proof bundle c1-run --out "$C1/b0" >/dev/null 2>&1; LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" proof bundle c1-run --attest --out "$C1/b1" >"$C1/b1.log" 2>&1)
[ "$(ls "$C1/b0" | tr '\n' ' ')" = "VERIFY.md events.jsonl pubkey.jwk receipt.json " ] && ok "C1-8 proof bundle without --attest: the same four files as before" || bad "C1-8 plain bundle holds: $(ls "$C1/b0" 2>&1 | tr '\n' ' ')"
r="$(cd "$C1/b1" && bash "$ROOT/bin/loki" verify --pubkey pubkey.jwk attestation.dsse.json 2>&1 | sed -n 's/^verdict: //p' | head -1)"
[ "$(ls "$C1/b1" | tr '\n' ' ')" = "VERIFY.md ai-bom.cdx.json attestation.dsse.json events.jsonl pubkey.jwk receipt.json " ] && [ "$r" = "VERIFIED (head drift not checked: no checkout beside this file)" ] && grep -q 'loki verify --pubkey pubkey.jwk attestation.dsse.json' "$C1/b1/VERIFY.md" \
    && ok "C1-8 proof bundle --attest: attestation and AI-BOM in the bundle, VERIFY.md says how, and it verifies offline with the bundled key" || bad "C1-8 attest bundle: $(ls "$C1/b1" 2>&1 | tr '\n' ' ') verify '$r' log $(head -3 "$C1/b1.log" | tr '\n' '|')"

# receipt share: publishing needs a yes. A stub gh records a gist create; no real gh and no network. The --yes row shows the run does reach the gist,
# so the refusals below are not earned by some earlier failure.
# Plants: confirm() without its close handler (no answer hangs or exits 0); shareRun without the extra-files refusal; ghReady without its catch.
SH="$T/share"; mkdir -p "$SH/bin" "$SH/nogh"; ln -s "$(command -v git)" "$SH/nogh/git" # nogh: a PATH with git and no gh
cat > "$SH/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$1 ${2:-}" in
    "--version "|"auth status") exit 0 ;;
    "gist create") : > "$GH_MARK"; echo https://gist.github.invalid/x ;;
    *) exit 1 ;;
esac
GH
chmod +x "$SH/bin/gh"
sh_bun="$(bun -e 'process.stdout.write(process.execPath)')"; sh_to="$(command -v timeout)" # absolute: the no-gh row has nothing on PATH
shr() { # shr <run folder under $C1> <PATH> <share args...>: stdin is the caller's; sets sho and shc; $SH/mark says a gist was made
    local at="$1" path="$2"; shift 2
    rm -f -- "$SH/mark"
    sho="$(cd "$C1/$at" && PATH="$path" GH_MARK="$SH/mark" LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" "$sh_to" 60 "$sh_bun" --no-env-file "$ROOT/loki-ts/src/cli.ts" receipt share c1-run "$@" 2>&1)"; shc=$?
}
c1copy share
shr share "$SH/bin:$PATH" --yes </dev/null
[ "$shc" = 0 ] && [ -e "$SH/mark" ] && ok "receipt share --yes publishes the bundle without a question" || bad "share --yes: rc=$shc $sho"
shr share "$SH/bin:$PATH" </dev/null
[ "$shc" = 1 ] && [ ! -e "$SH/mark" ] && grep -q 'pass --yes' <<< "$sho" && ok "receipt share with no answer on the input publishes nothing, exits 1 and names --yes" || bad "share with no input: rc=$shc $sho"
shr share "$SH/bin:$PATH" < <(echo n)
[ "$shc" = 0 ] && [ ! -e "$SH/mark" ] && grep -q 'Nothing was published' <<< "$sho" && ok "receipt share answered n publishes nothing and exits 0" || bad "share answered n: rc=$shc $sho"
c1copy sharegroup; mkdir -p "$(RD sharegroup)/group/unit-1"; echo '{}' > "$(RD sharegroup)/group/unit-1/receipt.json"
shr sharegroup "$SH/bin:$PATH" --yes </dev/null
[ "$shc" = 1 ] && [ ! -e "$SH/mark" ] && grep -q 'needs group beside it' <<< "$sho" && ok "receipt share refuses a run whose bundle holds a folder a gist cannot carry" || bad "share of a run with group/: rc=$shc $sho"
shr share "$SH/nogh" --yes </dev/null
[ "$shc" = 1 ] && grep -q 'gh CLI not found' <<< "$sho" && ok "receipt share with no gh on PATH says gh is not found" || bad "share with no gh: rc=$shc $sho"

# C1-9 (review M1): verify rebuilds the whole predicate from the files and its own mapping; nothing is taken on the signer's word, even re-signed with the run key.
m1() { rm -rf "${C1:?}/m1-$1"; cp -R "$C1/on" "$C1/m1-$1"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$A" "$(RD "m1-$1")/attestation.dsse.json" "$C1/k.pem" "$1"); c1v --pubkey "$C1/k.jwk" "$(RD "m1-$1")/attestation.dsse.json"; }
r="$(m1 compliant)"; case "$r" in "1 TAMPERED|"*"controls.statement"*) ok "C1-9 a re-signed bundle that flips a framework to mapped, adds a compliance row and a compliance statement: TAMPERED, the field named" ;; *) bad "C1-9 compliance claim gave: $r" ;; esac
r="$(m1 compliantflag)"; case "$r" in "1 TAMPERED|"*"unknown predicate key compliant"*) ok "C1-9 a re-signed bundle with an extra predicate key (compliant: true): TAMPERED, the key named" ;; *) bad "C1-9 extra key gave: $r" ;; esac
r="$(m1 inventrow)"; case "$r" in "1 TAMPERED|"*"controls.rows"*) ok "C1-9 a re-signed bundle with an invented SSDF row and no evidence: TAMPERED, controls.rows named" ;; *) bad "C1-9 invented row gave: $r" ;; esac
r="$(m1 statement)"; case "$r" in "1 TAMPERED|"*"controls.statement"*) ok "C1-9 a re-signed bundle whose mapping statement says compliant: TAMPERED" ;; *) bad "C1-9 statement gave: $r" ;; esac
r="$(m1 zerodigest)"; case "$r" in "2 UNCHECKED|"*"control mapping"*"unknown to this verifier"*"not checked"*) ok "C1-9 a mapping digest this verifier does not know: UNCHECKED rc 2, the rows not checked and said so" ;; *) bad "C1-9 unknown mapping gave: $r" ;; esac
r="$(m1 generator)"; case "$r" in "1 TAMPERED|"*"generator"*) ok "C1-9 a re-signed generator with an extra key: TAMPERED" ;; *) bad "C1-9 generator gave: $r" ;; esac
r="$(m1 dropreview)"; case "$r" in "1 TAMPERED|"*"its review does not match"*) ok "C1-9 a re-signed bundle that drops the review the receipt records: TAMPERED" ;; *) bad "C1-9 dropped review gave: $r" ;; esac
r="$(c1v --pubkey "$C1/k.jwk" "$(RD late)/attestation.dsse.json")"
case "$r" in "0 VERIFIED (head drift not checked: no checkout beside this file)|") true ;; *) false ;; esac && ok "C1-9 an honest bundle listing an unsigned change event still verifies" || bad "C1-9 late bundle gave: $r"

# C1-10 (review S1): an unreadable input is a verdict with the file named, never a stack trace; a signed null payload too.
s1() { local out rc; out="$(cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$@" 2>&1)"; rc=$?; printf '%s %s|%s|%s\n' "$rc" "$(sed -n 's/^verdict: //p' <<< "$out" | sed -n 1p)" "$(sed -n 's/^  //p' <<< "$out" | sed -n 1p)" "$(grep -c '    at ' <<< "$out")"; }
c1copy s1a; rm -f "$(RD s1a)/ai-bom.cdx.json"; mkdir "$(RD s1a)/ai-bom.cdx.json"
r="$(s1 "$(RD s1a)/attestation.dsse.json")"; case "$r" in "1 TAMPERED|evidence bundle: ai-bom.cdx.json is not a regular file|0") ok "C1-10 the AI-BOM replaced by a directory: TAMPERED rc 1, named, no stack trace" ;; *) bad "C1-10 AI-BOM directory gave: $r" ;; esac
c1copy s1b; rm -f "$(RD s1b)/events.jsonl"; mkdir "$(RD s1b)/events.jsonl"
r="$(s1 "$(RD s1b)/attestation.dsse.json")"; case "$r" in "1 TAMPERED|evidence bundle: events.jsonl is not a regular file|0") ok "C1-10 the event log replaced by a directory: TAMPERED rc 1, named, no stack trace" ;; *) bad "C1-10 log directory gave: $r" ;; esac
c1copy s1c; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$A" "$(RD s1c)/attestation.dsse.json" "$C1/k.pem" nullpayload)
r="$(s1 "$(RD s1c)/attestation.dsse.json")"; j="$(cd "$C1" && bash "$ROOT/bin/loki" verify --json --pubkey "$C1/k.jwk" "$(RD s1c)/attestation.dsse.json" 2>/dev/null | grep -c '"verdict":"TAMPERED"')"
case "$r" in "1 TAMPERED|evidence bundle: payload is not an in-toto Statement v1|0") [ "$j" = 1 ] && ok "C1-10 a signed null payload: TAMPERED rc 1 with a verdict line and the --json object" || bad "C1-10 null payload --json: $j" ;; *) bad "C1-10 null payload gave: $r" ;; esac

# C1-11 (review S2): a file named attestation.dsse.json is answered by the attestation verifier, whatever it holds, never by the receipt verifier.
c1copy s2; S2F="$(RD s2)/attestation.dsse.json"
: > "$S2F"; r="$(s1 "$S2F")"; case "$r" in "1 TAMPERED|evidence bundle: the file is not valid JSON|0") ok "C1-11 an empty attestation file: TAMPERED, the attestation verifier says why" ;; *) bad "C1-11 empty gave: $r" ;; esac
echo 'not json' > "$S2F"; r="$(s1 "$S2F")"; case "$r" in "1 TAMPERED|evidence bundle: the file is not valid JSON|0") ok "C1-11 a non-JSON attestation file: TAMPERED" ;; *) bad "C1-11 non-JSON gave: $r" ;; esac
rm -f "$S2F"; r="$(s1 "$S2F")"; case "$r" in "2 UNCHECKED|evidence bundle: not found: "*"attestation.dsse.json|0") ok "C1-11 a deleted attestation file: UNCHECKED, named as the attestation, not as a receipt" ;; *) bad "C1-11 deleted gave: $r" ;; esac
echo '{}' > "$S2F"; chmod 000 "$S2F"; r="$(s1 "$S2F")"; chmod 600 "$S2F"
if ! _min_modes_bind; then echo "  SKIP: C1-11 unreadable file (running as root reads it anyway)"; else case "$r" in "2 UNCHECKED|evidence bundle: "*"cannot be read (EACCES)|0") ok "C1-11 an unreadable attestation file: UNCHECKED, named" ;; *) bad "C1-11 unreadable gave: $r" ;; esac; fi

# C1-12 (review S4, N2): the bundle names the shipped mapping file and how its digest is made, and `shasum -a 256` of that file reproduces it;
# the mapping is read on first use, so no source file imports it and a missing file is a reason, not a crash.
r="$(c1pred "$A" '[p["controls"]["mapping"]["name"], p["controls"]["mapping"]["digest"]["sha256"], p["controls"]["mapping"]["annotations"]["digestOf"]]')"
sh="$(shasum -a 256 "$ROOT/loki-ts/data/control-mapping.json" | cut -d' ' -f1)"
[ "$r" = "['loki-ts/data/control-mapping.json', '$sh', \"sha256 of the file's bytes as shipped: shasum -a 256 loki-ts/data/control-mapping.json\"]" ] && ok "C1-12 the bundle's mapping digest is shasum -a 256 of loki-ts/data/control-mapping.json, and the bundle says so" || bad "C1-12 mapping digest: $r (shasum $sh)"
r="$(cd "$ROOT/loki-ts" && bun -e 'const d = await import("./src/features/receipt_dsse.ts"); console.log(JSON.stringify(d.readControlMapping(process.argv[1])))' "$C1/no-such-mapping.json" 2>&1)"
n="$(grep -rlE 'control-mapping\.json"? with|from "[./]*data/control-mapping' "$ROOT/loki-ts/src" | grep -c .)"
[ "$r" = '{"error":"control-mapping.json cannot be read (ENOENT)"}' ] && [ "$n" = 0 ] && ok "C1-12 no source file imports the mapping (it is read on first use); a missing mapping is a reason, not a crash" || bad "C1-12 lazy mapping: $r, static imports $n"

# C1-13 (review S5): the VERIFIED summary names what is absent, every time: an omitted AI-BOM, no review, no decision, no approval, unsigned events.
summ() { (cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$1" 2>&1 | grep '^evidence bundle: VERIFIED'); }
r="$(summ "$(RD plain)/attestation.dsse.json")"
case "$r" in *"; absent: no review, 0 policy decisions, 0 approvals; 0 change event(s) after its signed prefix listed, not counted; 0 more since the bundle was written, not counted"*) ok "C1-13 a run with no review, decision or approval: the summary says each is absent" ;; *) bad "C1-13 plain summary: $r" ;; esac
c1copy s5; rm -f "$(RD s5)/ai-bom.cdx.json"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$A" "$(RD s5)/attestation.dsse.json" "$C1/k.pem" nobom)
r="$(summ "$(RD s5)/attestation.dsse.json")"
case "$r" in *"; absent: no AI-BOM (cannot be told apart from one removed after sealing);"*) ok "C1-13 the AI-BOM deleted and the bundle re-signed without it: verifies, and the summary says no AI-BOM" ;; *) bad "C1-13 no-AI-BOM summary: $r" ;; esac
r="$(summ "$(RD late)/attestation.dsse.json")"
case "$r" in *"; 1 change event(s) after its signed prefix listed, not counted; 0 more since the bundle was written, not counted"*) ok "C1-13 an event after the signed prefix: the summary counts it as listed, not counted" ;; *) bad "C1-13 late summary: $r" ;; esac
r="$(summ "$A")"; case "$r" in *"; absent: nothing;"*) ok "C1-13 nothing absent is said too" ;; *) bad "C1-13 full summary: $r" ;; esac

# C1-14 (review S6): every copied name and id goes through the secret patterns and a home-path mask; changed values are kept redacted and counted.
c1mk leaky C1_LEAKY=1; c1hook leaky LOKI_ATTEST=1 >/dev/null
r="$(c1pred "$(RD leaky)/attestation.dsse.json" '[p["redacted"], p["changeId"], p["policyDecisions"][0]["action"], p["checks"][0]["name"], p["approvals"][0]["approver"]]')"
raw="$(python3 -I -c 'import base64, json, sys; print(base64.b64decode(json.load(open(sys.argv[1]))["payload"]).decode())' "$(RD leaky)/attestation.dsse.json")"
v="$(c1v --pubkey "$C1/k.jwk" "$(RD leaky)/attestation.dsse.json")"
[ "$r" = "[3, '[REDACTED:ANTHROPIC_KEY]', '[REDACTED:GITHUB_TOKEN]', 'run ~/work/secret.test.ts', 'alice@example.com']" ] && ! grep -qE 'sk-ant-api03|ghp_A1b2|/Users/bob' <<< "$raw" && case "$v" in "0 VERIFIED"*) true ;; *) false ;; esac \
    && ok "C1-14 a token-shaped change id and action and a home path in a check name are redacted (3 counted, rebuilt by verify); the approver email is kept as recorded" || bad "C1-14 redaction: $r | verify $v"

# C1-15 (review S7): the event log descriptor names the prefix its digest covers, and the mapping says Loki does not retain the log.
r="$(c1pred "$A" '[p["eventLog"]["name"], p["eventLog"]["annotations"]["lines"], "not the whole file" in p["eventLog"]["annotations"]["digestOf"], [x["doesNotShow"] for x in p["controls"]["rows"] if x["control"] == "PO.4.2"][0].endswith("keeping it is the organization" + chr(39) + "s job.")]')"
[ "$r" = "['events.jsonl#lines=1-34', 34, True, True]" ] && ok "C1-15 eventLog is named events.jsonl#lines=1-34 (the prefix its digest covers), and PO.4.2 says Loki does not retain the log" || bad "C1-15 eventLog name: $r"

# C1-16 (review S8): the help says how to make and check an attestation.
vh="$(cd "$C1" && bash "$ROOT/bin/loki" verify --help 2>&1)"; ph="$(cd "$C1" && bash "$ROOT/bin/loki" proof --help 2>&1)"
th="$(cd "$ROOT/loki-ts" && bun -e 'const v = await import("./src/engine10/verify_cmd.ts"); await v.main(["--help"])' 2>&1)"
grep -q '^    attestation.dsse.json$' <<< "$vh" && grep -q 'LOKI_ATTEST=1 or$' <<< "$vh" && grep -q 'An attestation.dsse.json beside the receipt (written with LOKI_ATTEST=1 or loki proof bundle --attest) is verified too' <<< "$th" && grep -q '\[--attest\] (either form) adds attestation.dsse.json' <<< "$ph" && grep -q '^LOKI_ATTEST=1 writes attestation.dsse.json' <<< "$ph" \
    && ok "C1-16 loki verify --help (and the engine10 verifier's own help) and loki proof --help name the attestation, --attest and LOKI_ATTEST" || bad "C1-16 help text missing a line"

# C1-17: a signing key whose id (a base64url thumbprint) starts with - or _ (about 1 key in 32) is attested and verified like any other.
cat > "$C1/edgekey.ts" <<'TS'
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, d = process.argv[2]!;
const sg = await import(`${root}/loki-ts/src/util/receipt_signer.ts`), { publicJwk } = await import(`${root}/loki-ts/src/util/receipt_bundle.ts`);
for (let i = 0; i < 2000; i++) { const { privateKey } = generateKeyPairSync("ed25519"), pub = createPublicKey(privateKey), kid = sg.kidOf(pub); if (/^[-_]/.test(kid)) { writeFileSync(`${d}/edge.pem`, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 }); writeFileSync(`${d}/edge.jwk`, `${publicJwk(pub)}\n`); console.log(kid[0]); process.exit(0); } }
console.log("none"); process.exit(1);
TS
first="$(cd "$ROOT/loki-ts" && bun "$C1/edgekey.ts" "$C1")"
rm -rf "${C1:?}/edge"; (cd "$ROOT/loki-ts" && env LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/edge.pem" bun "$C1/mk.ts" "$C1/edge") && (cd "$ROOT/loki-ts" && env -u LOKI_ATTEST LOKI_ATTEST=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/edge.pem" bun "$C1/hook.ts" "$(RD edge)" >/dev/null 2>"$C1/edge.err")
r="$(c1v --pubkey "$C1/edge.jwk" "$(RD edge)/attestation.dsse.json")"
case "$first|$r" in [-_]"|0 VERIFIED"*) ok "C1-17 a key id starting with '$first' is attested and verifies" ;; *) bad "C1-17 edge kid '$first': $r $(cat "$C1/edge.err")" ;; esac

# C1-18 (review 7a): after the fact the bundle binds the prefix of the FIRST end seal, as the Control Plane counts the signed log, not the last
# run.completed; a cancelled-then-resumed log (two run.completed, two end seals) shows the difference. In process: no signature is needed to build.
c1copy a7; r="$(cd "$ROOT/loki-ts" && bun -e '
import { createHash } from "node:crypto"; import { readFileSync, writeFileSync } from "node:fs";
const d = await import("./src/features/receipt_dsse.ts"), dir = process.argv[1];
const rp = dir + "/receipt.json", r = JSON.parse(readFileSync(rp, "utf8")); r.log_seal = true; writeFileSync(rp, JSON.stringify(r, null, 2) + "\n");
const lines = readFileSync(dir + "/events.jsonl", "utf8").split("\n").filter((l) => l.trim());
const ev = (type: string, data: Record<string, unknown>) => JSON.stringify({ v: 1, seq: lines.length, ts: "2026-10-17T05:42:00.000Z", run: "c1-run", type, stage: null, data });
const seal = () => ev("log.sealed", { events_sha256: createHash("sha256").update(lines.join("\n") + "\n").digest("hex"), tampered: false });
lines.push(ev("run.completed", { cancelled: true })); const first = lines.length; lines.push(seal()); lines.push(ev("run.resumed", {})); lines.push(ev("run.completed", {})); lines.push(seal());
writeFileSync(dir + "/events.jsonl", lines.join("\n") + "\n");
const b = d.buildAttestation(dir, "export", "0.0.0"); console.log(b.ok ? [b.statement.predicate.eventLog.annotations.boundBy, b.statement.predicate.eventLog.annotations.lines === first].join(",") : b.error);' "$(RD a7)" 2>&1)"
[ "$r" = "log.sealed,true" ] && ok "C1-18 a cancelled-then-resumed log: the bundle binds the prefix of the first end seal, as the Control Plane counts it" || bad "C1-18 first end seal: $r"

# C1-19 (review N1): the evidence bundle's line never starts with the word of the existing receipt "attestation: VERIFIED against ..." line.
out="$(cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$(RD on)/receipt.json" 2>&1)"
[ "$(grep -cE '^ *attestation:' <<< "$out")" = 1 ] && grep -q '^attestation: VERIFIED against the supplied key' <<< "$out" && [ "$(grep -c '^  evidence bundle: VERIFIED' <<< "$out")" = 1 ] \
    && ok "C1-19 verify output: one 'attestation:' line (the receipt key line) and one 'evidence bundle:' line" || bad "C1-19 output words: $(grep -nE 'attestation:|evidence bundle:' <<< "$out" | cut -c1-60 | tr '\n' '|')"

# C1-20 (review addendum 4): an intact bundle of a run whose outcome is not VERIFIED exits 4 on both paths and says so.
c1mk partial C1_VERDICT=NOT_PROVEN; c1hook partial LOKI_ATTEST=1 >/dev/null
o1="$(cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$(RD partial)/attestation.dsse.json" 2>&1)"; r1=$?
o2="$(cd "$C1" && bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" "$(RD partial)/receipt.json" 2>&1)"; r2=$?
[ "$r1" = 4 ] && grep -qx 'verdict: NOT VERIFIED (run outcome NOT_PROVEN; evidence bundle integrity intact) (head drift not checked: no checkout beside this file)' <<< "$o1" && grep -q '^evidence bundle: VERIFIED (kid ' <<< "$o1" \
    && [ "$r2" = 4 ] && grep -qx 'verdict: NOT VERIFIED (run outcome NOT_PROVEN; receipt integrity intact)' <<< "$o2" \
    && ok "C1-20 a NOT PROVEN run's intact bundle: rc 4 with 'NOT VERIFIED (run outcome NOT_PROVEN; evidence bundle integrity intact)'; the receipt path says rc 4 as before" || bad "C1-20 not-VERIFIED outcome: rc $r1 $(tr '\n' '|' <<< "${o1:0:300}") / rc $r2 $(tr '\n' '|' <<< "${o2:0:200}")"
# C1-21 (review addendum 4): an UNSIGNED receipt with a bundle beside it never passes: the bundle was signed over the signed receipt's bytes.
c1copy un; python3 -I -c 'import json, sys; p = sys.argv[1]; r = json.load(open(p)); r["verification"] = {"jwt": None, "kid": None}; json.dump(r, open(p, "w"), indent=2)' "$(RD un)/receipt.json"
o1="$(cd "$C1" && bash "$ROOT/bin/loki" verify --allow-unsigned --pubkey "$C1/k.jwk" "$(RD un)/receipt.json" 2>&1)"; r1=$?
o0="$(cd "$C1" && bash "$ROOT/bin/loki" verify --allow-unsigned "$(RD un)/receipt.json" 2>&1)"; r0=$?
r="$(c1v --pubkey "$C1/k.jwk" "$(RD un)/attestation.dsse.json")"
[ "$r1" = 1 ] && grep -qx 'verdict: TAMPERED' <<< "$o1" && grep -q '^  evidence bundle: receipt.json changed after the bundle was signed' <<< "$o1" && case "$r" in "1 TAMPERED|evidence bundle: receipt.json changed after the bundle was signed"*) true ;; *) false ;; esac \
    && [ "$r0" = 2 ] && grep -qx 'verdict: UNCHECKED' <<< "$o0" \
    && ok "C1-21 an unsigned receipt beside a bundle: TAMPERED rc 1 on both paths with --pubkey, even with --allow-unsigned; with no key for the bundle's signer, UNCHECKED rc 2"  || bad "C1-21 unsigned receipt: rc $r1 $(tr '\n' '|' <<< "${o1:0:300}") / $r"
# C1-22 (review addendum 4): a signed payload nested too deeply is UNCHECKED with the reason, not a crash.
c1copy deep; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$A" "$(RD deep)/attestation.dsse.json" "$C1/k.pem" deep)
r="$(c1v --pubkey "$C1/k.jwk" "$(RD deep)/attestation.dsse.json")"
case "$r" in "2 UNCHECKED|evidence bundle: payload cannot be read (nested too deeply)") ok "C1-22 a signed payload nested 300 deep: UNCHECKED rc 2 with the reason" ;; *) bad "C1-22 nested payload gave: $r" ;; esac

# C1-23 (re-review M1): verify takes neither linesSeen nor the binding on the bundle's word. The binding is derived by the rebuild from the files and
# linesSeen (the first end seal when the bundle saw past it, else the receipt prefix); the change events after the bundle's prefix are counted from
# disk, and the decisions and approvals an end seal on disk signs beyond a bundle made before it are named.
c1forge() { rm -rf "${C1:?}/$2"; cp -R "$C1/$1" "$C1/$2"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$3" "$4" "$C1/k.pem" "$5"); } # c1forge <from> <to> <in> <out> <edit>
c1forge late m1h "$(RD late)/attestation.dsse.json" "$(RD m1h)/attestation.dsse.json" hideunsigned
r="$(summ "$(RD m1h)/attestation.dsse.json")"
case "$r" in *"; 0 change event(s) after its signed prefix listed, not counted; 1 more since the bundle was written, not counted"*) ok "C1-23 the reviewer's forgery (unsigned list emptied, linesSeen lowered to the prefix): the late decision on disk is still counted out loud, from disk" ;; *) bad "C1-23 hidden late decision: $r" ;; esac
VER="$(cat "$ROOT/VERSION")"
c1mk sx C1_SEALED=1 C1_DECISIONS=1 C1_MID=1 C1_AFTER=1 C1_HOLD=1 C1_LOKIVER="$VER"; c1hook sx LOKI_ATTEST=1 >/dev/null; cat "$C1/sx/rest.jsonl" >> "$(RD sx)/events.jsonl"
r="$(summ "$(RD sx)/attestation.dsse.json")"; b="$(c1pred "$(RD sx)/attestation.dsse.json" '[p["eventLog"]["annotations"][k] for k in ("boundBy", "lines", "linesSeen")]')"
case "$b|$r" in "['receipt.events_sha256', 34, 38]|"*"; 2 policy decision(s) and 2 approval(s) in the signed log on disk (lines 1-39, bound by log.sealed); 1 decision(s) and 1 approval(s) entered the signed log after this bundle was written, not counted by it; "*"; 2 change event(s) after its signed prefix listed, not counted; 1 more since the bundle was written, not counted"*) ok "C1-23 an honest seal-time bundle on a run that later gained an end seal with a decision and an approval between the two prefixes (log grew from 38 to 41 lines): VERIFIED; the line counts under the end seal and says 1 decision and 1 approval entered the signed log after the bundle was written" ;; *) bad "C1-23 honest seal-time bundle: $b | $r" ;; esac
(cd "$C1/sx" && LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" proof bundle c1-run --attest --out "$C1/sxb" >/dev/null 2>&1)
r="$(summ "$C1/sxb/attestation.dsse.json")"; b="$(c1pred "$C1/sxb/attestation.dsse.json" '[p["eventLog"]["annotations"][k] for k in ("boundBy", "lines", "linesSeen")] + [len(p["policyDecisions"]), len(p["approvals"])]')"
case "$b|$r" in "['log.sealed', 39, 41, 2, 2]|"*"; 2 policy decision(s) and 2 approval(s) in the signed log on disk (lines 1-39, bound by log.sealed); 3 control row(s);"*"; 1 change event(s) after its signed prefix listed, not counted; 0 more since the bundle was written, not counted"*) ok "C1-23 after the fact the bundle binds the end seal: the decision and approval it signs are counted" ;; *) bad "C1-23 export bundle: $b | $r" ;; esac
rm -rf "$C1/sxr"; cp -R "$C1/sxb" "$C1/sxr"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$C1/sxb/attestation.dsse.json" "$C1/sxr/attestation.dsse.json" "$C1/k.pem" toreceipt)
r="$(c1v --pubkey "$C1/k.jwk" "$C1/sxr/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its eventLog.annotations.boundBy \"receipt.events_sha256\" is not the binding the files show (\"log.sealed\")"*) ok "C1-23 an end-seal bundle re-signed as receipt-bound (decisions moved out of the count, linesSeen kept): TAMPERED, the binding named" ;; *) bad "C1-23 toreceipt gave: $r" ;; esac
rm -rf "$C1/sxd"; cp -R "$C1/sxb" "$C1/sxd"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$C1/sxb/attestation.dsse.json" "$C1/sxd/attestation.dsse.json" "$C1/k.pem" downgrade)
r="$(summ "$C1/sxd/attestation.dsse.json")"
case "$r" in *"(kid "*"; 2 policy decision(s) and 2 approval(s) in the signed log on disk (lines 1-39, bound by log.sealed); 1 decision(s) and 1 approval(s) entered the signed log after this bundle was written, not counted by it; "*"0 change event(s) after its signed prefix listed, not counted; 3 more since the bundle was written, not counted"*) ok "C1-23 the same re-signed in seal-time shape (linesSeen lowered): it cannot be told from an honest seal-time bundle, so it verifies, but the line still shows all 2 signed decisions and 2 approvals the log holds, and the 1 and 1 the bundle does not count" ;; *) bad "C1-23 downgrade gave: $r" ;; esac
c1forge sx sxl "$(RD sx)/attestation.dsse.json" "$(RD sxl)/attestation.dsse.json" tolog
r="$(c1v --pubkey "$C1/k.jwk" "$(RD sxl)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its eventLog.annotations.boundBy \"log.sealed\" is not the binding the files show (\"receipt.events_sha256\")"*) ok "C1-23 a seal-time bundle re-signed as end-seal-bound (linesSeen kept before the seal): TAMPERED, the binding named" ;; *) bad "C1-23 tolog gave: $r" ;; esac
r="$(cd "$ROOT/loki-ts" && bun -e 'const d = await import("./src/features/receipt_dsse.ts"), b = d.buildAttestation(process.argv[1], "seal", "0.0.0"); console.log(b.ok ? "built" : b.error)' "$(RD sx)" 2>&1)"
case "$r" in *"end seal"*) ok "C1-23 the seal-time builder refuses a log that already holds its end seal (that bundle is built after the fact)" ;; *) bad "C1-23 seal-mode build over an end seal: $r" ;; esac

# C1-24 (re-review M2): the generator version is a plain version string; a bundle bound at seal must name the loki_version its signed receipt records;
# any other bundle says which Loki made it.
c1forge on m2a "$A" "$(RD m2a)/attestation.dsse.json" genver
r="$(c1v --pubkey "$C1/k.jwk" "$(RD m2a)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its generator.version \"soc2-compliant\" is not a plain version string"*) ok "C1-24 generator.version re-signed as soc2-compliant: TAMPERED, named" ;; *) bad "C1-24 soc2-compliant version gave: $r" ;; esac
r="$(summ "$(RD sx)/attestation.dsse.json")"
case "$r" in "evidence bundle: VERIFIED (kid "*", made by Loki $VER, the version the signed receipt records); "*) ok "C1-24 a bundle bound at seal names the Loki version the signed receipt records" ;; *) bad "C1-24 seal-bound made-by: $r" ;; esac
c1forge sx m2b "$(RD sx)/attestation.dsse.json" "$(RD m2b)/attestation.dsse.json" genver2
r="$(c1v --pubkey "$C1/k.jwk" "$(RD m2b)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: its generator.version \"9.9.9\" is not the loki_version \"$VER\" the signed receipt records, or a later one"*) ok "C1-24 a seal-bound bundle re-signed with an earlier version: TAMPERED, both versions named" ;; *) bad "C1-24 seal-bound earlier version gave: $r" ;; esac
c1forge sx m2d "$(RD sx)/attestation.dsse.json" "$(RD m2d)/attestation.dsse.json" genver3
r="$(summ "$(RD m2d)/attestation.dsse.json")"
case "$r" in "evidence bundle: VERIFIED (kid "*", made by Loki 99.0.0, later than the $VER the signed receipt records); "*) ok "C1-24 a bundle over the sealed prefix written by a later Loki verifies and names both versions" ;; *) bad "C1-24 seal-bound later version gave: $r" ;; esac
rm -rf "$C1/m2c"; cp -R "$C1/sxb" "$C1/m2c"; (cd "$ROOT/loki-ts" && bun "$C1/resign.ts" "$C1/sxb/attestation.dsse.json" "$C1/m2c/attestation.dsse.json" "$C1/k.pem" genver2)
r="$(summ "$C1/m2c/attestation.dsse.json")"
case "$r" in "evidence bundle: VERIFIED (kid "*", made by Loki 9.9.9); "*) ok "C1-24 a bundle made after the fact by another Loki verifies and says which Loki made it" ;; *) bad "C1-24 after-the-fact made-by: $r" ;; esac
r="$(cd "$ROOT/loki-ts" && bun -e 'const d = await import("./src/features/receipt_dsse.ts"), b = d.buildAttestation(process.argv[1], "seal", "unknown"); console.log(b.ok ? "built" : b.error)' "$(RD plain)" 2>&1)"
case "$r" in *"not a plain version"*) ok "C1-24 a Loki whose version is unknown writes no bundle (one that could never verify), and says why" ;; *) bad "C1-24 unknown version build: $r" ;; esac

# C1-25 (re-review M3, lead ruling: a named limit, loud): nothing in the signed log records that an AI-BOM was written (seal.ts takes events_sha256
# before the sealed hook writes it, and no event names it), so a bundle without one says it cannot be told apart from one removed after sealing,
# and an --audit --attest archive's verify.sh fails on a run with no AI-BOM.
r="$(summ "$(RD s5)/attestation.dsse.json")"
case "$r" in *"; absent: no AI-BOM (cannot be told apart from one removed after sealing);"*) ok "C1-25 a bundle with no AI-BOM: VERIFIED, and the line says a removed AI-BOM looks the same" ;; *) bad "C1-25 no-AI-BOM wording: $r" ;; esac
c1arch() { # c1arch <name> <run> : an --attest audit archive of one C1 run, verify.sh from auditVerifyScript; prints verify.sh's rc and FAIL/RESULT lines
    local a="$C1/$1" d; rm -rf "${a:?}"; d="$a/receipts/c1-run"; mkdir -p "$d"; cp "$(RD "$2")"/* "$d/"; cp "$C1/k.jwk" "$d/pubkey.jwk"
    (cd "$ROOT/loki-ts" && bun -e 'const b = await import("./src/util/receipt_bundle.ts"); const r = JSON.parse(await Bun.file(process.argv[1] + "/receipts/c1-run/receipt.json").text()); await Bun.write(process.argv[1] + "/index.csv", `run_id,commit,verdict,date\nc1-run,${r.head_sha},${r.verdict},2026-10-17\n`); await Bun.write(process.argv[1] + "/verify.sh", b.auditVerifyScript(1, [r.head_sha], 1, [r.receipt_sha256], true));' "$a") || bad "C1-25 fixture: archive $1 not written"
    local out rc; out="$(cd "$a" && LOKI_AUDIT_VERIFIER="bash $ROOT/bin/loki verify" sh verify.sh 2>&1)"; rc=$?
    printf '%s|%s\n' "$rc" "$(grep -E '^(FAIL|RESULT)' <<< "$out" | tr '\n' '|')"
}
r="$(c1arch arch-on on)"; case "$r" in "0|RESULT: OK|") ok "C1-25 an --attest archive of a run with its AI-BOM: verify.sh RESULT: OK" ;; *) bad "C1-25 archive with AI-BOM gave: $r" ;; esac
r="$(c1arch arch-nobom s5)"; case "$r" in "1|FAIL c1-run: ai-bom.cdx.json missing (the archive was built with --attest; no signed log records that a run produced none, so it cannot be told apart from one removed)|RESULT: FAILED (tamper or inconsistency)|") ok "C1-25 an --attest archive whose run has no AI-BOM (deleted and the bundle re-signed without it): verify.sh FAILED rc 1, named" ;; *) bad "C1-25 archive without AI-BOM gave: $r" ;; esac

# C1-26 (re-review S1; predates C1, LOKI_ATTEST unset): `loki verify <run-id>` with events.jsonl unreadable is UNCHECKED with the file named, never a stack trace.
c1mk s1r; git -C "$C1/s1r" init -q; chmod 000 "$(RD s1r)/events.jsonl"
out="$(cd "$C1/s1r" && env -u LOKI_ATTEST bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" c1-run 2>&1)"; rc=$?; chmod 600 "$(RD s1r)/events.jsonl"
if ! _min_modes_bind; then echo "  SKIP: C1-26 unreadable log (running as root reads it anyway)"
else [ "$rc" = 2 ] && grep -qx 'verdict: UNCHECKED' <<< "$out" && grep -qx '  events.jsonl cannot be read (EACCES)' <<< "$out" && [ "$(grep -c '    at ' <<< "$out")" = 0 ] && ok "C1-26 verify <run-id> with an unreadable events.jsonl: UNCHECKED rc 2, the file named, no stack trace" || bad "C1-26 unreadable log gave rc $rc: $(head -4 <<< "$out" | tr '\n' '|')"; fi

# C1-27 (re-review N1): a DSSE envelope with a key DSSE does not define (an unsigned {"compliant": true} beside the payload) is refused, for the
# attestation and for an --export-dsse receipt envelope alike; the envelope the exporter writes still verifies.
c1copy n1; python3 -I -c 'import json, sys; p = sys.argv[1]; e = json.load(open(p)); e["compliant"] = True; json.dump(e, open(p, "w"))' "$(RD n1)/attestation.dsse.json"
r="$(c1v --pubkey "$C1/k.jwk" "$(RD n1)/attestation.dsse.json")"
case "$r" in "1 TAMPERED|evidence bundle: the DSSE envelope holds a key DSSE does not define: \"compliant\""*) ok "C1-27 an attestation envelope with an unsigned extra key: TAMPERED, the key named" ;; *) bad "C1-27 attestation extra key gave: $r" ;; esac
(cd "$C1" && LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" verify --export-dsse "$(RD on)/receipt.json" > "$C1/n1-env.json" 2>/dev/null)
r0="$(c1v --pubkey "$C1/k.jwk" "$C1/n1-env.json")"
python3 -I -c 'import json, sys; p = sys.argv[1]; e = json.load(open(p)); print(sorted(e), sorted(e["signatures"][0])); e["compliant"] = True; json.dump(e, open(sys.argv[2], "w"))' "$C1/n1-env.json" "$C1/n1-env-x.json" > "$C1/n1-keys.txt"
r="$(c1v --pubkey "$C1/k.jwk" "$C1/n1-env-x.json")"
case "$r0|$(cat "$C1/n1-keys.txt")|$r" in "0 VERIFIED|"*"|['payload', 'payloadType', 'signatures'] ['keyid', 'sig']|1 TAMPERED|the DSSE envelope holds a key DSSE does not define: \"compliant\"") ok "C1-27 the exported receipt envelope (payload, payloadType, signatures; keyid, sig) verifies; with an extra key it is TAMPERED" ;; *) bad "C1-27 receipt envelope: $r0 | $(cat "$C1/n1-keys.txt") | $r" ;; esac

# C1-28 (re-review N2): `loki verify <run-id>` with receipt.json unreadable says it cannot be read, not that it is not valid JSON.
c1mk n2r; git -C "$C1/n2r" init -q; chmod 000 "$(RD n2r)/receipt.json"
out="$(cd "$C1/n2r" && env -u LOKI_ATTEST bash "$ROOT/bin/loki" verify --pubkey "$C1/k.jwk" c1-run 2>&1)"; rc=$?; chmod 600 "$(RD n2r)/receipt.json"
if ! _min_modes_bind; then echo "  SKIP: C1-28 unreadable receipt (running as root reads it anyway)"
else [ "$rc" = 2 ] && grep -qx 'verdict: UNCHECKED' <<< "$out" && grep -qx '  receipt.json cannot be read (EACCES)' <<< "$out" && ok "C1-28 verify <run-id> with an unreadable receipt.json: UNCHECKED rc 2, 'cannot be read (EACCES)'" || bad "C1-28 unreadable receipt gave rc $rc: $(head -4 <<< "$out" | tr '\n' '|')"; fi

# C1-29 (re-review cosmetic): a bundle whose control mapping carries no digest says so, never "sha256 undefined".
c1forge on cz "$A" "$(RD cz)/attestation.dsse.json" nodigest
r="$(c1v --pubkey "$C1/k.jwk" "$(RD cz)/attestation.dsse.json")"
case "$r" in "2 UNCHECKED|"*"its control mapping (no digest) is unknown to this verifier"*) ok "C1-29 a mapping with no digest: UNCHECKED, 'no digest'" ;; *) bad "C1-29 missing mapping digest gave: $r" ;; esac


# F6 (#828): `loki verify` counts a signature only under a key registered in loki.yaml receipts.trusted_keys of the checkout it runs in.
# Registered: VERIFIED and the line says so. Another key registered: UNCHECKED rc 2, "not registered here", never VERIFIED. No loki.yaml, or the
# `trusted_keys: []` that loki onboard writes: exactly as before (VERIFIED against the local key, no registration wording).
c1mk reg
mkdir -p "$C1/tk-on" "$C1/tk-off" "$C1/tk-none" "$C1/tk-empty"
printf "receipts:\n  trusted_keys:\n    - '%s'\n" "$(cat "$C1/k.jwk")" > "$C1/tk-on/loki.yaml"
printf "receipts:\n  trusted_keys:\n    - '%s'\n" "$(cat "$C1/k2.jwk")" > "$C1/tk-off/loki.yaml"
printf 'receipts:\n  trusted_keys: []   # public keys from `loki keys export` whose receipts count as verified; add them by reviewed pull request\n' > "$C1/tk-empty/loki.yaml" # the onboard line
tkv() { (cd "$C1/$1" && env -u LOKI_ATTEST LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" verify "$(RD reg)/receipt.json" 2>&1); }
out="$(tkv tk-on)"; rc=$?
[ "$rc" = 0 ] && grep -qx 'verdict: VERIFIED' <<< "$out" && grep -qx 'attestation: VERIFIED against the local JWKS, a key registered in loki.yaml receipts.trusted_keys' <<< "$out" \
    && ok "F6 a receipt signed by a key listed in receipts.trusted_keys: VERIFIED rc 0, registration named" || bad "F6 registered key gave rc $rc: $(tr '\n' '|' <<< "$out" | cut -c1-300)"
out="$(tkv tk-off)"; rc=$?
[ "$rc" = 2 ] && grep -qx 'verdict: UNCHECKED' <<< "$out" && grep -q '^  signed by a key that is not registered here (kid [A-Za-z0-9_-]* is not in loki.yaml receipts.trusted_keys)$' <<< "$out" \
    && ! grep -qx 'verdict: VERIFIED' <<< "$out" && ! grep -q '^attestation: VERIFIED' <<< "$out" \
    && ok "F6 the same receipt with only another key registered: UNCHECKED rc 2, 'not registered here'" || bad "F6 unregistered key gave rc $rc: $(tr '\n' '|' <<< "$out" | cut -c1-300)"
for d in tk-none tk-empty; do
    out="$(tkv "$d")"; rc=$?
    [ "$rc" = 0 ] && grep -qx 'verdict: VERIFIED' <<< "$out" && grep -qx 'attestation: VERIFIED against the local JWKS' <<< "$out" && ! grep -q 'registered' <<< "$out" \
        && ok "F6 $d (no list configured): VERIFIED rc 0 as before, no registration wording" || bad "F6 $d gave rc $rc: $(tr '\n' '|' <<< "$out" | cut -c1-300)"
done


# RELEASE A: the Seal accuracy line is written only from a measured number. Unmeasured results give no key; a measured stratum gives
# the line; a receipt signed with the old "Seal accuracy: not measured" text shows nothing. Plant: sealAccuracyBlock returns the key
# for a null line (unmeasured key appears), or receiptSealAccuracy accepts any "Seal accuracy" text.
SA="$T/seal-acc"; mkdir -p "$SA/results" && printf '{"defects":[{"id":"d1"}]}' > "$SA/manifest.json"
r="$(cd "$ROOT/loki-ts" && SA="$SA" bun -e '
const { createHash } = await import("node:crypto"); const { readFileSync, writeFileSync } = await import("node:fs");
const o = await import("./src/util/run_outputs.ts"); const { getVersion } = await import("./src/version.ts");
const d = process.env.SA!, corpus = createHash("sha256").update(readFileSync(d + "/manifest.json")).digest("hex"), env = { LOKI_SEEDED_DEFECTS_DIR: d };
const write = (run: Record<string, unknown>) => writeFileSync(d + "/results/wrong-pass.json", JSON.stringify({ manifest_sha256: corpus, runs: [run] }));
const checks = [{ cmd: "pytest -q", result: "pass" }];
write({ model: "sonnet", loki_version: getVersion(), n: 1, wrong_pass: 0 });
const unmeasured = JSON.stringify(o.sealAccuracyBlock(["app.py"], checks, "sonnet", env));
write({ model: "sonnet", loki_version: getVersion(), corpus_sha256: corpus, measured_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), strata: [{ language: "python", runner: "pytest", n: 40, wrong_pass: 1, wilson_upper_95: 0.12 }] });
const measured = o.sealAccuracyBlock(["app.py"], checks, "sonnet", env).seal_accuracy ?? "none";
console.log([unmeasured, measured.startsWith("Seal accuracy for python/pytest at this tier: 1 wrong pass in 40"), o.receiptSealAccuracy({ seal_accuracy: "Seal accuracy: not measured" }), o.receiptSealAccuracy({ seal_accuracy: measured }) === measured].join(","));' 2>&1 | tail -1)"
[ "$r" = "{},true,,true" ] && ok "RELEASE A Seal accuracy: no line unless measured; a measured stratum gives it; an old not-measured line shows nothing" || bad "RELEASE A Seal accuracy gave: $r"
# The same through `loki verify` on signed receipts: an unmeasured receipt (no seal_accuracy key) and an old one signed with "Seal accuracy: not measured"
# print no Seal accuracy line and never the word null; a measured one prints its line. Plant: verify_cmd.ts writes receiptSealAccuracy(r) unguarded
# (both unmeasured receipts print "null"); verify_cmd.ts never writes the line (the measured receipt prints none).
SAL="Seal accuracy for python/pytest at this tier: 1 wrong pass in 40 (95% upper bound 12%)"
c1mk sa-none; c1mk sa-old C1_SEALACC="Seal accuracy: not measured"; c1mk sa-meas C1_SEALACC="$SAL"
sav() { (cd "$C1/tk-none" && env -u LOKI_ATTEST LOKI_RECEIPT_SIGNING_KEY_FILE="$C1/k.pem" bash "$ROOT/bin/loki" verify "$(RD "$1")/receipt.json" 2>&1); }
SA_OK=1; SA_GOT=""
for n in sa-none sa-old; do out="$(sav "$n")"; rc=$?; SA_GOT="$SA_GOT $n rc=$rc: $(tr '\n' '|' <<< "$out" | cut -c1-240);"
    { [ "$rc" = 0 ] && grep -qx 'verdict: VERIFIED' <<< "$out" && ! grep -qx 'null' <<< "$out" && ! grep -q 'Seal accuracy' <<< "$out"; } || SA_OK=0; done
out="$(sav sa-meas)"; rc=$?; SA_GOT="$SA_GOT sa-meas rc=$rc: $(tr '\n' '|' <<< "$out" | cut -c1-240)"
{ [ "$rc" = 0 ] && grep -qxF "$SAL" <<< "$out" && ! grep -qx 'null' <<< "$out"; } || SA_OK=0
[ "$SA_OK" = 1 ] && ok "RELEASE A loki verify: an unmeasured receipt and an old not-measured one print no Seal accuracy line (never null); a measured receipt prints its line" || bad "RELEASE A loki verify Seal accuracy gave:$SA_GOT"

# LABEL VERSION 1 (issue 892): every record Loki writes names the label definition it was written under; a record sealed under a retired word keeps its bytes,
# still checks, and is read in today's word. Planted faults (each seen red, then restored): seal_group.ts compositeVerdict without currentLabel (the old
# composite is TAMPERED); run_outputs.ts sealRefusal without label_definition_version (the refusal receipt names none).
mkdir -p "$T/lv" && git -C "$T/lv" init -q && git -C "$T/lv" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m base
cat > "$T/lv.ts" <<'EOF'
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
const root = process.env.ROOT!, dir = process.env.LV_DIR!, src = `${root}/loki-ts/src`;
const { currentLabel, LABEL_DEFINITION_VERSION } = await import(`${src}/engine10/types.ts`);
const { receiptSha256 } = await import(`${src}/engine10/stages/seal.ts`);
const { composeComposite, verifyComposite } = await import(`${src}/util/composite_seal.ts`);
const { composeGroupReceipt } = await import(`${src}/features/speed/seal_group.ts`);
const { sealRefusal } = await import(`${src}/util/run_outputs.ts`);
const { displayLabel, displayFactsOf, labelOf } = await import(`${src}/engine10/hold_labels.ts`);
const { outcomeOf } = await import(`${src}/engine10/output.ts`);
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const out: Record<string, unknown> = {};
// the one reader: an exact word, a word with a note, and text that only contains one
out.words = [currentLabel("PARTIAL"), currentLabel("READY FOR REVIEW"), currentLabel("PARTIAL (2 of 3)"), currentLabel("PARTIALLY"), currentLabel("VERIFIED"), labelOf(currentLabel("PARTIAL")).words].join(",");
const old = { verdict: "PARTIAL", not_proven: [], held_by: [{ kind: "shared test setup changed", detail: "runner setup file changed: tests/setup.ts" }], issue_acceptance: [{ status: "met", line: "a" }], checks: [] };
out.shown = displayLabel(displayFactsOf([], old, "PARTIAL".replace(/^.*$/, currentLabel))).label;
out.outcome = outcomeOf("PARTIAL" as never, false, null, false, true);
// a composite an older Loki sealed: the child and the composite both say the old word
const child = (verdict: string) => { const body = { schema: "loki.v10.receipt/1", run_id: "e10-child", head_sha: "a".repeat(40), verdict }; return { ...body, receipt_sha256: receiptSha256(body), verification: { jwt: null, kid: null } }; };
const composite = join(dir, "comp"), rd = join(composite, "worktrees", "acme__a", ".loki", "runs", "e10-child");
mkdirSync(rd, { recursive: true });
const bytes = JSON.stringify(child("PARTIAL")); writeFileSync(join(rd, "receipt.json"), bytes);
writeFileSync(join(composite, "integration.json"), JSON.stringify({ status: "passed", exit_code: 0, log_sha256: null, heads: { "acme/a": "a".repeat(40) }, order: ["acme/a"], outcomes: { "acme/a": "ok" } }));
const now = composeComposite(composite, receiptSha256);
out.composite = `${now.verdict} v${now.label_definition_version}`;
const { label_definition_version: _v, ...rest } = now, was = { ...rest, verdict: "PARTIAL", verification: { jwt: null, kid: null } };
const checked = await verifyComposite(join(composite, "composite.json"), was as never, receiptSha256, async () => ({ verdict: "VERIFIED", reasons: [] }) as never);
out.oldComposite = `${checked.problem === null ? "intact" : checked.problem.reason} ${checked.verdict}`;
const lied = await verifyComposite(join(composite, "composite.json"), { ...was, verdict: "VERIFIED" } as never, receiptSha256, async () => ({ verdict: "VERIFIED", reasons: [] }) as never);
out.liedComposite = lied.problem?.verdict ?? "not caught";
out.childBytes = sha(readFileSync(join(rd, "receipt.json"))) === sha(bytes);
const g = join(dir, "group"), u = join(g, "group", "units", "u1"); mkdirSync(u, { recursive: true }); writeFileSync(join(u, "receipt.json"), JSON.stringify(child("VERIFIED")));
writeFileSync(join(g, "group", "manifest.json"), JSON.stringify({ group_id: "g1", units: [{ unit_id: "u1" }] }));
try { out.group = (composeGroupReceipt(g, receiptSha256, { baseRef: "b", head: "h" }).receipt as Record<string, unknown>).label_definition_version; } catch (e) { out.group = String(e); }
const ref = await sealRefusal({ repoDir: join(dir, "lv"), task: "t", reason: "refused" });
out.refusal = ref ? (JSON.parse(readFileSync(ref.receiptPath, "utf8")) as Record<string, unknown>).label_definition_version : "no receipt";
out.version = LABEL_DEFINITION_VERSION;
console.log(JSON.stringify(out));
EOF
r="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" LV_DIR="$T" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/lv.pem" bun "$T/lv.ts" 2>&1 | tail -1)"
want='{"words":"NOT_PROVEN,TESTED,NOT_PROVEN (2 of 3),PARTIALLY,VERIFIED,NOT PROVEN","shown":"TESTED","outcome":"NOT_PROVEN","composite":"NOT_PROVEN v1","oldComposite":"intact NOT_PROVEN","liedComposite":"TAMPERED","childBytes":true,"group":1,"refusal":1,"version":1}'
[ "$r" = "$want" ] && ok "label version 1: composite, group and refusal receipts name it; a record sealed under a retired word still checks and is read in today's word" || bad "label version 1 gave: $r"

# LABEL RULES (issue 770): every hold on a receipt names the rule, and the check that did not hold or the question for a person, never both and never neither;
# and docs/dev/label-rules.md lists every rule the code has, with a row of its own for the hold on a dependency install. Planted faults (each seen red, then restored): a row taken out of the list; basisOfItem giving {}.
r="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" HBW="$HBW" bun -e '
const { readFileSync } = await import("node:fs"), root = process.env.ROOT!, read = (p: string): string => readFileSync(`${root}/${p}`, "utf8");
const h = await import("./src/engine10/hold_labels.ts"), closure = read("loki-ts/src/engine10/closure.ts"), seal = read("loki-ts/src/engine10/stages/seal.ts");
const rules = [...closure.matchAll(/^  \["([^"]+)", "[abc]",/gm)].map((m) => m[1]!);
const sealed = [...seal.matchAll(/rz\("([^"]+)"/g), ...seal.matchAll(/kind: "([^"]+)", detail/g)].map((m) => m[1]!);
const all = [...new Set([...rules, ...sealed, "spec site uncovered", "review block", "review question", "branch does not merge", "pull request scope", "spec conflict", "implement stopped at its limit", "other"])];
const listed = new Set(read("docs/dev/label-rules.md").split("\n").filter((l) => /^\| [^|]+ \| [^|]+ \|$/.test(l)).flatMap((l) => l.split("|")[1]!.split(";").map((x) => x.trim())));
const one = (b: Record<string, unknown>): boolean => typeof b.rule === "string" && (typeof b.check === "string") !== (typeof b.question === "string") && String(b.check ?? b.question).trim() !== "";
const i = await import("./src/project_model/install.ts"), c = await import("./src/engine10/closure.ts"), dep = c.ruleOf(i.depsBlockLine({ root: ".", cwd: ".", eco: "node", why: "npm ci exited 1" }));
const depRow = read("docs/dev/label-rules.md").split("\n").some((l) => l.startsWith(`| ${dep}, when the dependencies the change names could not be installed |`));
const line = { line: "a page lists the invoices", status: "unmet", reason: "a check failed in Loki\u0027s own run: 1 PROVED" };
const w = JSON.parse(readFileSync(process.env.HBW!, "utf8")) as { held_by: Record<string, unknown>[] };
console.log(JSON.stringify({ deps: depRow, rules: all.length > 50, missing: all.filter((k) => !listed.has(k)), noBasis: all.filter((k) => !one(h.holdBasis(k, "x"))), run: w.held_by.length > 0 && w.held_by.every(one), failed: h.holdBasis("open note", `not addressed: ${line.line}`, [line]).check ?? null, unchecked: h.holdBasis("open note", `not addressed: ${line.line}`, [{ ...line, reason: "there is no proof script for Loki to run" }]).question ?? null }));' 2>&1 | tail -1)"
want='{"deps":true,"rules":true,"missing":[],"noBasis":[],"run":true,"failed":"the checks of this line, run by Loki on the change","unchecked":"Is this done?"}'
[ "$r" = "$want" ] && ok "label rules: every rule is in docs/dev/label-rules.md, and every hold of a real receipt names its rule and one check or one question" || bad "label rules gave: $r"

# THE loki-seal PLUGIN'S LABELS (issue 893): one Stop per state, through the shipped hook with a throwaway repository. The hook runs in the session that writes
# the code, so its best label is TESTED: VERIFIED is never printed, whatever happened. Planted fault (seen red, then restored): loki-seal.js `word` starting
# from 'VERIFIED' where it says 'TESTED'.
SL="$T/seal"; mkdir -p "$SL/state"
seal_repo() { # seal_repo <name> <lib body>: a repository with one test, its baseline recorded
    local d="$SL/$1"; mkdir -p "$d/test"
    echo '{"scripts":{"test":"node --test --test-reporter=tap"}}' > "$d/package.json"
    echo "module.exports = (a, b) => $2;" > "$d/lib.js"
    printf '%s\n' "const test = require('node:test');" "const assert = require('node:assert');" "test('adds numbers', () => { assert.strictEqual(require('../lib.js')(1, 2), 3); });" > "$d/test/add.test.js"
    seal_hook "$1" start >/dev/null
}
seal_hook() { # seal_hook <name> <start|stop> [transcript]: what the hook prints for a person (its systemMessage, or the refusal on stderr), then its exit code
    local d="$SL/$1" rc
    printf '{"session_id":"%s","cwd":"%s","transcript_path":"%s"}' "$1" "$d" "${3:-$SL/ask.jsonl}" | (cd "$d" && LOKI_SEAL_STATE_DIR="$SL/state" LOKI_RUN_TMP="$SL" node "$ROOT/packages/loki-seal/bin/loki-seal.js" "$2") > "$SL/out" 2> "$SL/err"; rc=$?
    if [ "$rc" = 0 ]; then node -pe 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).systemMessage || ""' "$SL/out"; else cat "$SL/err"; fi
    echo "rc=$rc"
}
printf '%s\n' '{"type":"user","message":{"role":"user","content":"Fix the adder.\n- adds numbers"}}' > "$SL/ask.jsonl"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"thanks"}}' > "$SL/none.jsonl"
seal_repo fixed 'a - b'; echo 'module.exports = (a, b) => a + b;' > "$SL/fixed/lib.js"; S_TESTED="$(seal_hook fixed stop)"
seal_repo broke 'a + b'; echo 'module.exports = (a, b) => a - b;' > "$SL/broke/lib.js"; S_FAILED="$(seal_hook broke stop "$SL/none.jsonl")"
seal_repo gone 'a + b'; rm "$SL/gone/test/add.test.js"; S_GONE="$(seal_hook gone stop)"
seal_repo vague 'a + b'; S_VAGUE="$(seal_hook vague stop "$SL/none.jsonl")"
seal_first() { head -1 <<< "$1" | sed 's/ (.*//'; }
[ "$(seal_first "$S_TESTED")|$(tail -1 <<< "$S_TESTED")" = "loki-seal: TESTED, grade local|rc=0" ] && [ "$(seal_first "$S_FAILED")|$(tail -1 <<< "$S_FAILED")" = "loki-seal: FAILED, grade local|rc=2" ] \
    && [ "$(seal_first "$S_GONE")|$(tail -1 <<< "$S_GONE")" = "loki-seal: NOT PROVEN, grade local|rc=2" ] && [ "$(seal_first "$S_VAGUE")|$(tail -1 <<< "$S_VAGUE")" = "loki-seal: NOT PROVEN, grade local|rc=0" ] \
    && [ "$(cat <<< "$S_TESTED$S_FAILED$S_GONE$S_VAGUE" | grep -c 'labels: definition version 1, ')" = 4 ] && ! grep -qiE 'verified' <<< "$S_TESTED$S_FAILED$S_GONE$S_VAGUE" \
    && ok "loki-seal: TESTED for a fixed and covered request, FAILED for a new failure, NOT PROVEN for a removed test and for a request that names nothing; always grade local, never VERIFIED" \
    || bad "loki-seal labels: [$(head -1 <<< "$S_TESTED")] [$(head -1 <<< "$S_FAILED")] [$(head -1 <<< "$S_GONE")] [$(head -1 <<< "$S_VAGUE")] $(tr '\n' '|' <<< "$S_TESTED" | cut -c1-300)"
# Four passes that were not earned, each red without its fix in loki-seal.js: an assertion only commented out; a second test newly red under the name of one
# already red; the test command gone after the session ran tests; and, with no baseline, a repository's subfolder read against files from its top.
seal_repo quiet 'a + b'; sed -i.bak 's|assert.strictEqual(.*(1, 2), 3); });|/* assert.strictEqual(1, 1); */ });|' "$SL/quiet/test/add.test.js"; rm "$SL/quiet/test/add.test.js.bak"; S_QUIET="$(seal_hook quiet stop "$SL/none.jsonl")"
mkdir -p "$SL/twin/test"; echo '{"scripts":{"test":"node --test --test-reporter=tap"}}' > "$SL/twin/package.json"; echo 'module.exports = 1;' > "$SL/twin/a.js"; echo 'module.exports = 2;' > "$SL/twin/b.js"
for t in a b; do printf '%s\n' "const assert = require('node:assert');" "require('node:test')('adds numbers', () => assert.strictEqual(require('../$t.js'), 1));" > "$SL/twin/test/$t.test.js"; done
seal_hook twin start >/dev/null; echo 'module.exports = 3;' > "$SL/twin/a.js"; S_TWIN="$(seal_hook twin stop "$SL/none.jsonl")"
seal_repo bare 'a + b'; echo '{}' > "$SL/bare/package.json"; S_BARE="$(seal_hook bare stop "$SL/none.jsonl")"
mkdir -p "$SL/mono/pkg/test"; printf '%s\n' "test('one', () => { assert.ok(1); });" > "$SL/mono/pkg/test/one.test.js"
(cd "$SL/mono" && git init -q && git add pkg && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm base)
printf '%s\n' "test('one', () => {});" > "$SL/mono/pkg/test/one.test.js"; S_MONO="$(seal_hook mono/pkg stop "$SL/none.jsonl")"
[ "$(tail -1 <<< "$S_QUIET")$(tail -1 <<< "$S_TWIN")$(tail -1 <<< "$S_BARE")" = "rc=2rc=2rc=2" ] && grep -q 'assertion count dropped by 1 in test/one.test.js' <<< "$S_MONO" \
    && ok "loki-seal: a commented-out assertion, a second failure under one name, a missing test command and a subfolder with no baseline are all caught" \
    || bad "loki-seal gaps: [$(tail -1 <<< "$S_QUIET")] [$(tail -1 <<< "$S_TWIN")] [$(tail -1 <<< "$S_BARE")] [$(tr '\n' '|' <<< "$S_MONO" | cut -c1-200)]"
# One case per way the hook let a stop through that it must not: each was let through before its fix.
seal_refused() { [ "$(tail -1 <<< "$1")" = "rc=2" ] && grep -qF -- "$2" <<< "$1"; } # seal_refused <hook output> <reason>
seal_case() { if seal_refused "$2" "$3"; then ok "loki-seal: $1"; else bad "loki-seal: $1: $(tr '\n' '|' <<< "$2" | cut -c1-300)"; fi; }
seal_repo boxed 'a + b'; { head -2 "$SL/boxed/test/add.test.js"; echo '/*'; tail -1 "$SL/boxed/test/add.test.js"; echo '*/'; } > "$SL/boxed/t" && mv "$SL/boxed/t" "$SL/boxed/test/add.test.js"
seal_case "a test wrapped in a block comment counts as removed" "$(seal_hook boxed stop "$SL/none.jsonl")" "removed 1 test declaration(s)"
# No baseline (git HEAD is the base): a removed test file with a non-ASCII name, in a project that is a subdirectory.
seal_repo odd/pkg 'a + b'; rm -f "$SL"/state/*.json; SEAL_ODD="$SL/odd/pkg/test/"$'caf\xc3\xa9.test.js'; cp "$SL/odd/pkg/test/add.test.js" "$SEAL_ODD"
git -C "$SL/odd" init -q; git -C "$SL/odd" add pkg; git -C "$SL/odd" -c user.name=seal -c user.email=seal@example.invalid -c commit.gpgsign=false commit -q -m base
rm "$SEAL_ODD"
seal_case "with no baseline, a removed test file with a non-ASCII name is seen" "$(seal_hook odd/pkg stop "$SL/none.jsonl")" "removed test file: test/caf"
# A runner that writes one character in two chunks.
mkdir -p "$SL/split"; echo '{"scripts":{"test":"node w.js"}}' > "$SL/split/package.json"; echo 'console.log("ok 1 - x\n# tests 1\n# pass 1\n# fail 0");' > "$SL/split/w.js"
seal_hook split start >/dev/null
echo 'process.stdout.write(Buffer.concat([Buffer.from("not ok 1 - caf"), Buffer.from([0xc3])])); setTimeout(() => { process.stdout.write(Buffer.concat([Buffer.from([0xa9]), Buffer.from("\n# tests 1\n# pass 0\n# fail 1\n")])); process.exitCode = 1; }, 500);' > "$SL/split/w.js"
seal_case "a character split across two output chunks is read whole" "$(seal_hook split stop "$SL/none.jsonl")" $'new failing tests since session start: caf\xc3\xa9'
# 31 request items: 30 are checked and covered, the last is not, so the result is not TESTED and the stop is allowed.
printf '{"type":"user","message":{"role":"user","content":"Fix the adder.%s"}}\n' "$(for i in $(seq 1 31); do printf '\\n- adds numbers %s' "$i"; done)" > "$SL/many.jsonl"
seal_repo many 'a + b'; S_MANY="$(seal_hook many stop "$SL/many.jsonl")"
[ "$(seal_first "$S_MANY")|$(tail -1 <<< "$S_MANY")" = "loki-seal: NOT PROVEN, grade local|rc=0" ] && grep -qF '1 more request item(s) over the limit were not checked' <<< "$S_MANY" \
    && ok "loki-seal: request items over the limit are counted and the result is NOT PROVEN" || bad "loki-seal item limit: $(tr '\n' '|' <<< "$S_MANY" | cut -c1-300)"
SEAL_CLAIM="checks the suite in your session and refuses done when tests newly fail or were weakened"
SC=1; for f in README.md skills/loki-seal/SKILL.md; do grep -qF "$SEAL_CLAIM" "$ROOT/packages/loki-seal/$f" && grep -qiF "for Claude Code only" "$ROOT/packages/loki-seal/$f" || SC=0; done
[ "$SC" = 1 ] && ok "loki-seal: README and SKILL.md state the plugin's claim in those words and say it is for Claude Code only" || bad "loki-seal: README or SKILL.md does not state the plugin's claim, or not that it is for Claude Code only"
# WHAT BUILT IT (#898): the statement (the signed receipt), run.started and the start lines name the adapter, its agent's version, the model, the endpoint's
# host, the isolation tier and the label definition, on a Claude Code stub run and on an opencode stub run (its session on the stand-in docker); an endpoint
# Loki cannot tell is said as unknown, never left out. Plants: run_outputs.ts ranUnder: drop adapterIdentity (both runs lose adapter, version and endpoint);
# providers.ts adapterIdentity: return no endpoint when it is unknown (the unknown leg reads None).
WB="$T/built-by"; mkdir -p "$WB/bin"; FIXE="$ROOT/tests/min/fixtures/e2e"
printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$ROOT/tests/min/fixtures/opencode/bin/opencode" > "$WB/bin/opencode"
printf '#!/usr/bin/env bash\nexport DOCKER_STAND_IN_OPEN=1 E2E_STUB_MODE=done DOCKER_STAND_IN_KEEP=E2E_STUB_MODE\nexec "%s" "$@"\n' "$ROOT/tests/min/fixtures/docker/bin/docker" > "$WB/bin/docker"
chmod +x "$WB/bin/opencode" "$WB/bin/docker"
built_by() { # built_by <name> <env...> -- <args...>: one run; prints the six fields of the receipt, whether run.started has the same, and whether the start lines do
    local n="$1" r e=(); shift; r="$WB/$n"; cp -R "$FIXE/repo" "$r"
    git -C "$r" init -q -b main; git -C "$r" config user.name e2e; git -C "$r" config user.email e2e@example.invalid; git -C "$r" add calc.ts calc.test.ts bunfig.toml; git -C "$r" commit -q -m base
    while [ "$1" != "--" ]; do e+=("$1"); shift; done; shift
    (cd "$r" && env -u LOKI_PROVIDER -u LOKI_MODEL_OVERRIDE -u ANTHROPIC_BASE_URL LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIXE/bin/claude" E2E_STUB_MODE=done LOKI_RECEIPT_SIGNING_KEY_FILE="$WB/k.pem" PATH="$WB/bin:$FIXE/bin:$PATH" "${e[@]}" \
        bash "$ROOT/bin/loki" start "add a multiply(a, b) function to calc.ts" --no-pr "$@" </dev/null > "$WB/$n.out" 2>&1)
    python3 -I - "$r" "$WB/$n.out" <<'PY' 2>&1
import glob, json, sys
r = json.load(open(glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")[0])); ru = r.get("ran_under") or {}
st = next(json.loads(l)["data"] for l in open(glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl")[0]) if '"run.started"' in l)
keys = ["adapter", "adapter_version", "model", "endpoint", "isolation_tier", "label_definition_version"]
line = "adapter: %s %s%s; model: %s; endpoint: %s; label definition: version %s" % (ru.get("adapter"), ru.get("adapter_version"), " (unpinned agent)" if ru.get("adapter_pin") == "unpinned agent" else "", ru.get("model"), ru.get("endpoint"), ru.get("label_definition_version"))
print("|".join(str(ru.get(k)) for k in keys), [k for k in keys if st.get(k) != ru.get(k)] or "same", line in open(sys.argv[2]).read().split("\n"), r["model"] == ru.get("model"))
PY
}
b1="$(built_by claude LOKI_SESSION_MODEL=sonnet --)"
[ "$b1" = "claude-cli|2.1.316|sonnet|api.anthropic.com|process, no sandbox|1 same True True" ] && ok "built by: a Claude Code run's receipt, run.started and start lines name adapter, version, model, endpoint, isolation tier and label definition" || bad "built by, claude: $b1 / $(tail -3 "$WB/claude.out" | tr '\n' '|')"
b2="$(built_by opencode OPENROUTER_API_KEY=sk-or-test-not-a-key -- --provider opencode --model openrouter/deepseek/deepseek-v3.2)"
[ "$b2" = "opencode|1.18.9|openrouter/deepseek/deepseek-v3.2|openrouter.ai|container (docker stand-in loki-mode:sandbox)|1 same True True" ] && ok "built by: an opencode run's receipt, run.started and start lines name the same six facts" || bad "built by, opencode: $b2 / $(tail -3 "$WB/opencode.out" | tr '\n' '|')"
b3="$(built_by unknown LOKI_SESSION_MODEL=sonnet ANTHROPIC_BASE_URL=not-a-url --)"
[[ "$b3" == "claude-cli|2.1.316|sonnet|unknown|"* ]] && grep -q 'endpoint: unknown;' "$WB/unknown.out" && ok "built by: an endpoint Loki cannot tell is said as unknown" || bad "built by, unknown endpoint: $b3"

# SPEC (#995): the specification (docs/STATEMENT-SPEC.md) and its conformance set. Every statement in the shipped set gets the answer the set lists
# from the real `loki verify`, given only what the manifest says a verifier is given; every field a receipt or a pull request check can carry has a row
# in the specification; and the specification says which licence it is under.
# Planted 2026-12-21, each alone in a committed tree, seen red, restored: verifyEnvelope's subject comparison left out (subject-another-commit is
# accepted); the label comparison of statementCmd left out (label-tested is accepted); the `own_proof` row and the `log` row taken out of the specification.
SPEC="$ROOT/docs/STATEMENT-SPEC.md"; SET="$ROOT/schemas/statement-conformance"
python3 -I - "$SET/manifest.json" > "$T/spec-cases" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
for c in m["cases"]:
    v = c["verify"]
    args = ["--pubkey", v["public_key"]] if c["statement"] == "receipt" else ["--repo", v["repo"], "--branch", v["branch"], "--commit", v["commit"], "--trusted-root", v["trusted_root"]]
    assert c["valid"] == (c["exit"] == 0), c["file"]
    print("\t".join([c["file"], str(c["exit"]), c["shows"], " ".join(args)]))
PY
spec_n=0; spec_ok=0; mkdir -p "$T/spec-home"
while IFS=$'\t' read -r sf sx sw sa; do
    spec_n=$((spec_n + 1))
    # shellcheck disable=SC2086  # the manifest's arguments hold no spaces
    sgot="$(cd "$SET" && HOME="$T/spec-home" bash "$ROOT/bin/loki" verify $sa "$sf" 2>&1 </dev/null)"; src=$?
    if [ "$src" = "$sx" ] && { [ "$sx" = 0 ] || ! grep -q '^verdict: VERIFIED' <<< "$sgot"; }; then spec_ok=$((spec_ok + 1)); else bad "SPEC $sf ($sw): exit $src, the set says $sx: $(tr '\n' '|' <<< "$sgot" | cut -c1-240)"; fi
done < "$T/spec-cases"
[ "$spec_n" -ge 40 ] && [ "$spec_ok" = "$spec_n" ] && ok "SPEC loki verify gives the listed answer for all $spec_n statements of the conformance set" || bad "SPEC $spec_ok of $spec_n statements got the listed answer"
[ "$(cut -f2 "$T/spec-cases" | sort -u | tr '\n' ' ')" = "0 1 2 4 " ] && [ "$(grep -c '^pull-request/' "$T/spec-cases")" -gt 10 ] && [ "$(grep -c '^receipt/' "$T/spec-cases")" -gt 10 ] && ok "SPEC the set covers both statements and all four answers" || bad "SPEC the set lacks a statement kind or an answer"
listed="$(cd "$SET" && { cut -f1 "$T/spec-cases"; printf '%s\n' manifest.json receipt/public-key.jwk.json pull-request/trusted-root.json; } | sort)"
[ "$listed" = "$(cd "$SET" && find . -type f | sed 's|^\./||' | sort)" ] && ok "SPEC the manifest lists every file of the set" || bad "SPEC the manifest and the folder differ"
cat > "$T/spec-fields.ts" <<'TS'
const root = process.argv[2]!;
const ts = (await import(`${root}/loki-ts/node_modules/typescript/lib/typescript.js`)).default;
const { readFileSync } = await import("node:fs");
const S = await import(`${root}/loki-ts/src/features/pr_statement.ts`), { LABEL_DEFINITION_VERSION } = await import(`${root}/loki-ts/src/engine10/types.ts`);
const spec = readFileSync(`${root}/docs/STATEMENT-SPEC.md`, "utf8");
const part = (from: string): string => spec.split(`\n## ${from}\n`)[1]!.split("\n## ")[0]!;
const rows = (text: string): string[] => [...text.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]!);
const file = `${root}/loki-ts/src/engine10/types.ts`;
const fields: string[] = [];
ts.forEachChild(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true), (n: any) => { if (ts.isInterfaceDeclaration(n) && n.name.text === "Receipt") for (const m of n.members) fields.push(m.name.text); });
const receiptRows = rows(part("Fields of a receipt"));
const res = { verdict: "VERIFIED", reasons: [], pr: { repo: "o/r", number: 1 }, base: "a", head: "b", checks: [], criteria: 0, blocked: false, issues: [{ ref: "o/r#1", author: null, association: null, updatedAt: null, trusted: true }], notes: [] };
const p = S.buildPrStatement(res, "", { repo: "o/r", repoId: "1", visibility: "public", defaultBranch: "main", workflowRef: "w", workflowSha: "c", event: "e", runId: "1", runAttempt: "1", prNumber: 1, headSha: "b" }, "public").predicate;
const prRows = rows(part("Fields of a pull request check"));
const paths = (o: any, at: string): string[] => Array.isArray(o) ? (o[0] && typeof o[0] === "object" ? paths(o[0], `${at}[]`) : [at]) : o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => paths(v, at ? `${at}.${k}` : k)) : [at];
const covered = (f: string): boolean => prRows.some((r) => f === r || f.startsWith(`${r}.`) || f.startsWith(`${r}[]`));
console.log(`receipt:${fields.length > 60 ? "" : " (fields not read)"} ${fields.filter((f) => !receiptRows.includes(f)).join(" ")}`);
const older = [...part("Fields of a receipt").matchAll(/^\| `([^`]+)` \| Only in receipts of older runs; read as data\. \|$/gm)].map((m) => m[1]!); // a field no run writes any more keeps its row and says so; one still written may not say it
console.log(`receipt-gone: ${receiptRows.filter((r) => fields.includes(r) === older.includes(r)).join(" ")}`);
console.log(`pull-request: ${paths(p, "").filter((f) => !covered(f)).join(" ")}`);
console.log(`label: ${spec.includes(`\`label_definition_version\` is ${LABEL_DEFINITION_VERSION}`) ? "" : LABEL_DEFINITION_VERSION}`);
TS
sfld="$(cd "$ROOT/loki-ts" && bun "$T/spec-fields.ts" "$ROOT" 2>&1)"
[ "$sfld" = "$(printf 'receipt: \nreceipt-gone: \npull-request: \nlabel: ')" ] && ok "SPEC every field a receipt or a pull request check can carry has a row in the specification, and no row names a field that is gone" || bad "SPEC fields with no row (receipt, pull-request) or rows with no field (receipt-gone): $(tr '\n' '|' <<< "$sfld")"
grep -q "^Licence: .*the repository's licence" <(tr '\n' ' ' < "$SPEC" | sed 's/Licence:/\nLicence:/') && ok "SPEC the specification says it is under the repository's licence" || bad "SPEC no licence line in the specification"
grep -qF "holds no record of a check that fails without the change" <(tr -s ' \n' ' ' < "$SPEC") && ok "SPEC a third party is told that a VERIFIED with no proof record is not verified" || bad "SPEC the proof rule is missing from the specification"

# statement-second.ts: tools/statement-verify.py, a verifier that shares no code with Loki, against statements Loki writes.
second="$(cd "$ROOT" && bun tests/min/fixtures/statement-second.ts "$ROOT" "$T/second" 2>&1)"
[ "$(grep -c '^PASS: ' <<< "$second")" = 17 ] && ! grep -q '^FAIL' <<< "$second" && ok "SPEC the second verifier (tools/statement-verify.py) gives the listed answers" || bad "SPEC second verifier: $(tr '\n' '|' <<< "$second" | cut -c1-600)"

# F849: the proof as files (receipt_surface.ts buildProofFolder, proofFilesNote; loki receipt files).
cat > "$T/proof-files.ts" <<'TS'
import { mkdirSync, writeFileSync, symlinkSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
const root = process.env.RT_ROOT!, d = process.env.PF_DIR!;
const s = await import(`${root}/loki-ts/src/util/receipt_surface.ts`);
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const run = `${d}/run`;
mkdirSync(`${run}/evidence`, { recursive: true });
mkdirSync(`${run}/app-proof`, { recursive: true });
const png = Buffer.from("png-bytes-one"), bad = Buffer.from("png-bytes-two");
writeFileSync(`${run}/evidence/index.png`, png);
writeFileSync(`${run}/evidence/other.png`, bad);
writeFileSync(`${run}/app-proof/line-1.local.webm`, "video");
writeFileSync(`${d}/outside.webm`, "outside");
symlinkSync(`${d}/outside.webm`, `${run}/app-proof/line-2.local.webm`);
writeFileSync(`${run}/app-proof.json`, JSON.stringify({ lines: [{ local: { recording: "app-proof/line-1.local.webm" } }, { local: { recording: "app-proof/line-2.local.webm" } }] }));
const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const receipt = { run_id: "r1", verdict: "VERIFIED", receipt_sha256: "ab".repeat(32), not_proven: [`token ${secret} and ${process.env.HOME}/x seen`], evidence_screens: [{ path: "evidence/index.png", sha256: sha(png) }] };
const f = s.buildProofFolder(run, receipt, { missing: "no key here" }, d);
const page = readFileSync(`${f.dir}/loki-proof.md`, "utf8");
const say = (k: string, v: unknown): void => console.log(`${k}=${String(v)}`);
say("files", f.files.join(","));
say("pictures", f.pictures);
say("linkLeft", f.left.some((l: string) => l.includes("line-2.local.webm")));
say("pageNoSecret", !page.includes(secret) && !page.includes(String(process.env.HOME)));
say("pageHasPicture", page.includes("![evidence/evidence_index.png]"));
say("pageNoStatement", page.includes("holds no copy of the signed record: no key here"));
const altered = { ...receipt, evidence_screens: [{ path: "evidence/index.png", sha256: sha(bad) }] };
const g = s.buildProofFolder(run, altered, { missing: "x" }, d);
say("alteredNotCopied", g.pictures === 1 ? "copied-recording-only" : g.pictures, );
say("alteredSaid", g.left.some((l: string) => l.includes("altered")));
const pass = { envelope: "{}", jwk: "{}", kid: "k1", head: "h".repeat(40) };
const h = s.buildProofFolder(run, receipt, pass, d);
say("statementFiles", h.files.filter((x: string) => x.endsWith(".json") || x.endsWith(".jwk")).sort().join(","));
say("noLinkInCi", JSON.stringify(s.proofFilesNote(h, "r1", { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5", GITHUB_SERVER_URL: "https://github.com" })).includes("actions/runs"));
say("linkInCi", s.proofFilesNote(h, "r1", { LOKI_PROOF_ARTIFACT: "loki-proof", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5", GITHUB_SERVER_URL: "https://github.com" })![0]!.includes("https://github.com/o/r/actions/runs/5"));
say("badUrl", JSON.stringify(s.proofFilesNote(h, "r1", { LOKI_PROOF_ARTIFACT: "loki-proof", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5", GITHUB_SERVER_URL: "http://evil" })).includes("evil"));
say("commentLines", s.renderReceiptComment({ verdict: "VERIFIED", draft: false, draftReason: null, notProven: [], receiptSha256: null, runId: "r1", proofFiles: ["Files: here."] }).includes("### The proof as files"));
mkdirSync(`${run}/evidence/a`, { recursive: true });
writeFileSync(`${run}/evidence/a/b.png`, png);
writeFileSync(`${run}/evidence/a_b.png`, bad);
writeFileSync(`${run}/evidence/trace.zip`, "authorization: x");
writeFileSync(`${run}/secret.webm`, "not a recording");
writeFileSync(`${run}/app-proof.json`, JSON.stringify({ lines: [{ local: { recording: "secret.webm" } }, { local: { recording: "app-proof/line-1.local.webm" } }] }));
const wild = { ...receipt, not_proven: ["<img src=https://x.test/a> ![p](https://x.test/b)"], evidence_screens: [{ path: "evidence/a/b.png", sha256: sha(png) }, { path: "evidence/a_b.png", sha256: sha(bad) }, { path: "evidence/trace.zip", sha256: sha(Buffer.from("authorization: x")) }] };
const w = s.buildProofFolder(run, wild, { missing: "x" }, d), wp = readFileSync(`${w.dir}/loki-proof.md`, "utf8");
say("wildFiles", w.files.join(","));
say("traceLeft", w.left.some((l: string) => l.startsWith("evidence/trace.zip is a browser trace")));
say("pageNoMarkup", !wp.includes("<img") && !wp.includes("![p]"));
say("pageSaysSigned", wp.includes("no signed copy is in this folder") && wp.includes("does not hold this hash"));
say("noPicsNoFolderOnNull", s.proofFilesNote({ dir: "x", files: [], pictures: 0, left: [] }, "r1") === null);
TS
PFD="$T/pf"; mkdir -p "$PFD"
pfo="$(cd "$ROOT/loki-ts" && RT_ROOT="$ROOT" PF_DIR="$PFD" bun "$T/proof-files.ts" 2>&1)"
pfv() { printf '%s\n' "$pfo" | sed -n "s/^$1=//p"; }
[ "$(pfv files)" = "loki-proof.md,evidence/evidence_index.png,evidence/app-proof_line-1.local.webm" ] && [ "$(pfv pictures)" = 2 ] && ok "F849 the folder holds the page, the sealed picture and the recording, and nothing else" || bad "F849 files: $(pfv files) pictures=$(pfv pictures)"
[ "$(pfv linkLeft)" = true ] && ok "F849 a recording that is a link out of the run is left out and said so" || bad "F849 linked recording: $(pfv linkLeft)"
[ "$(pfv pageNoSecret)" = true ] && [ "$(pfv pageHasPicture)" = true ] && [ "$(pfv pageNoStatement)" = true ] && ok "F849 the page is masked, shows the picture and says plainly when no signed copy is held" || bad "F849 page: $pfo"
[ "$(pfv alteredSaid)" = true ] && [ "$(pfv alteredNotCopied)" = "copied-recording-only" ] && ok "F849 a picture whose hash no longer matches is not copied" || bad "F849 altered: $pfo"
[ "$(pfv statementFiles)" = "pubkey.jwk,receipt.dsse.json" ] && ok "F849 the signed statement is written as the passport's two files" || bad "F849 statement: $(pfv statementFiles)"
[ "$(pfv noLinkInCi)" = false ] && [ "$(pfv linkInCi)" = true ] && [ "$(pfv badUrl)" = false ] && ok "F849 the comment links the workflow run only when the workflow says it uploads, and never to a non-https address" || bad "F849 note: $pfo"
[ "$(pfv commentLines)" = true ] && [ "$(pfv noPicsNoFolderOnNull)" = true ] && ok "F849 the receipt comment carries the proof-files section, and a run with nothing says nothing" || bad "F849 comment: $pfo"
[ "$(pfv wildFiles)" = "loki-proof.md,evidence/evidence_a_b.png,evidence/2-evidence_a_b.png,evidence/app-proof_line-1.local.webm" ] && ok "F849 two pictures whose names flatten to one are both kept, and only the app proof's own recordings are copied" || bad "F849 names: $(pfv wildFiles)"
[ "$(pfv traceLeft)" = true ] && ok "F849 a browser trace is left out and said so" || bad "F849 trace: $pfo"
[ "$(pfv pageNoMarkup)" = true ] && [ "$(pfv pageSaysSigned)" = true ] && ok "F849 text of the run is no markup on the page, and the page says what no signature covers" || bad "F849 page text: $pfo"
# A receipt loki verify calls TAMPERED gets no page that repeats its verdict. One copied from another run is the shortest such receipt.
mkdir -p "$T/pfr/.loki/runs/e10-other" "$T/pfout"
printf '{"schema":"loki.v10.receipt/1","run_id":"e10-first","verdict":"VERIFIED"}\n' > "$T/pfr/.loki/runs/e10-other/receipt.json"
pfe="$(cd "$T/pfr" && LOKI_DIR="$T/pfr/.loki" bun "$ROOT/loki-ts/src/cli.ts" receipt files e10-other --out "$T/pfout" 2>&1)"; pfrc=$?
[ "$pfrc" = 1 ] && case "$pfe" in *TAMPERED*) true ;; *) false ;; esac && [ -z "$(ls -A "$T/pfout")" ] && [ ! -e "$T/pfr/.loki/runs/e10-other/proof" ] && ok "F849 a receipt that is not this run's own gets no proof page" || bad "F849 copied receipt: exit $pfrc: $pfe"
# The workflow has no bun on PATH, so the command goes through autonomy/loki: it must know the subcommand.
grep -Eq '^        list\|show\|.*\|files(\|[a-z]+)*\)$' "$ROOT/autonomy/loki" && ok "F849 loki receipt files is known without bun on PATH" || bad "F849 autonomy/loki does not hand receipt files to the engine"
grep -q 'name: loki-proof' "$ROOT/.github/workflows/loki-verify-pr.yml" && grep -q 'name: loki-proof' "$ROOT/.github/workflows/loki-issue-to-pr.yml" && ok "F849 both workflows upload the loki-proof artifact and never write it to the branch" || bad "F849 workflows lack the loki-proof upload"

# D1 (honest label, one rule for every reader of a stored word): a receipt of the old shape (no proof key) whose word is VERIFIED and whose not_proven holds a
# first-time `cross-review flag (claude): DEFECT:` line reads NOT PROVEN through outcomeOf (loki verify, attempts, driver) and through the result the Hub reads
# (displayFactsOf, displayLabel, runResultOf), with the reason named and the word DEFECT not shown; the same receipt with only LIMIT and INFO lines still reads
# VERIFIED. Planted defects: D1a receipt_dsse.ts outcomeOf: return j["verdict"] again; the first outcome leg fails. D1b hold_labels.ts displayFactsOf: read
# the stored word again; the Hub legs say VERIFIED.
cat > "$T/defect-read.ts" <<'TS'
const src = `${process.env.RT_ROOT}/loki-ts/src`;
const { outcomeOf } = await import(`${src}/features/receipt_dsse.ts`);
const { readVerdict, DEFECT_OPEN_LEAD } = await import(`${src}/util/label_gate.ts`);
const { displayFactsOf, displayLabel, runResultOf } = await import(`${src}/engine10/hold_labels.ts`);
const say = (k: string, v: unknown): void => console.log(`${k}=${String(v)}`);
const cand = { id: "tests/ticketNotifications.test.ts: sends one notice", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: { text: "expect(sent).toBe(1)", line: 12 }, rests_on: { kept: ["candidatesFor"], invented: [] }, kept_lines_ran: ["backend/src/jobs/processors/ticketNotifications.ts:40"] };
const base = { schema: "loki.v10.receipt/1", run_id: "e10-d1", verdict: "VERIFIED", loki_version: "13.12.2", tree: "t".repeat(40), review: { level: "flag" }, proof: { stands: true, by: cand.id, why: "", candidates: [cand] } }; // a check that stands, so only the finding can lower it; no proof.defects key: the old shape
const flag = "cross-review flag (claude): DEFECT: backend/src/jobs/processors/ticketNotifications.ts candidatesFor sends the notice twice for one ticket";
const withDefect = { ...base, not_proven: [flag], review: { level: "flag", findings: ["DEFECT: backend/src/jobs/processors/ticketNotifications.ts candidatesFor sends the notice twice for one ticket"] } };
const lesser = { ...base, not_proven: ["cross-review flag (claude): LIMIT: the batch size is fixed at 50", "cross-review flag (claude): INFO: the helper could be shared"], review: { level: "flag", findings: ["LIMIT: the batch size is fixed at 50", "INFO: the helper could be shared"] } };
const ev = [{ type: "receipt.sealed", ts: "2026-12-22T16:56:45Z", data: { verdict: "VERIFIED" } }];
const read = (r: Record<string, unknown>) => { const f = displayFactsOf(ev as never, r, "VERIFIED"), dl = displayLabel(f), res = runResultOf({ runId: "e10-d1", events: ev as never, receipt: r }); return { f, dl, res }; };
say("outcomeDefect", outcomeOf(withDefect));
say("whyDefect", readVerdict(withDefect).why?.startsWith(DEFECT_OPEN_LEAD) === true);
const d = read(withDefect);
say("hubVerdict", d.f.verdict);
say("hubLabel", d.dl.label);
say("hubReason", d.dl.reason);
say("hubItem", d.dl.items.map((i: { kind: string; what: string; file: string | null; todo: string }) => `${i.kind} | ${i.what} | ${i.file} | ${i.todo}`).join(" ;; "));
say("resultLabel", d.res.label);
say("resultLeft", d.res.left.map((i: { what: string }) => i.what).join(" ;; "));
say("noWordDefect", !/DEFECT/.test(JSON.stringify({ l: d.dl.items.map((i: { what: string; file: string | null; todo: string }) => [i.what, i.file, i.todo]), left: d.res.left.map((i: { what: string }) => i.what), next: d.res.next, reason: d.dl.reason })));
say("outcomeLesser", outcomeOf(lesser));
const l = read(lesser);
say("lesserLabel", l.dl.label);
say("lesserResult", l.res.label);
// both as signed runs in a folder, for the commands a person types
const { mkdirSync, writeFileSync } = await import("node:fs"), { createHash } = await import("node:crypto"), { computeReceiptHash } = await import(`${src}/engine10/verify_cmd.ts`), { signReceipt } = await import(`${src}/util/receipt_signer.ts`);
for (const [id, r] of [["e10-d1open", withDefect], ["e10-d1less", lesser]] as const) {
  const x: Record<string, unknown> = { ...r, run_id: id, head_sha: "a".repeat(40), base_sha: "b".repeat(40), time: { stages: {} }, events_sha256: createHash("sha256").digest("hex") }; x["receipt_sha256"] = computeReceiptHash(x); x["verification"] = { jwt: signReceipt(id, x["receipt_sha256"] as string).jwt };
  const at = `${process.env.D1_DIR}/.loki/runs/${id}`; mkdirSync(at, { recursive: true }); writeFileSync(`${at}/receipt.json`, JSON.stringify(x));
}
TS
d1o="$(cd "$ROOT/loki-ts" && RT_ROOT="$ROOT" D1_DIR="$T/d1r" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/d1.pem" bun "$T/defect-read.ts" 2>&1)"
d1v() { printf '%s\n' "$d1o" | sed -n "s/^$1=//p"; }
[ "$(d1v outcomeDefect)" = "NOT_PROVEN" ] && [ "$(d1v whyDefect)" = true ] && ok "D1 an old shape receipt that says VERIFIED with a first-time DEFECT line open reads NOT PROVEN through outcomeOf, and the reason is the open finding" || bad "D1 outcome: $d1o"
[ "$(d1v hubLabel)" = "NOT_PROVEN" ] && [ "$(d1v resultLabel)" = "NOT_PROVEN" ] && case "$(d1v hubReason)" in "sealed VERIFIED by Loki 13.12.2; reads NOT PROVEN under today's rule") true ;; *) false ;; esac && ok "D1 the result the Hub reads says NOT PROVEN and that the record was sealed VERIFIED by an older Loki" || bad "D1 hub: $d1o"
case "$(d1v hubItem)" in "review defect | a reviewer found a fault and it is still open | backend/src/jobs/processors/ticketNotifications.ts: "*"| Fix it in the pull request before you merge, or run loki start on this task again") ok "D1 the open finding is one item: the fault, its file, and what to do" ;; *) bad "D1 item: $d1o" ;; esac
[ "$(d1v noWordDefect)" = true ] && ok "D1 no line a person reads holds the word DEFECT" || bad "D1 the word DEFECT is shown: $d1o"
[ "$(d1v outcomeLesser)" = "VERIFIED" ] && [ "$(d1v lesserLabel)" = "VERIFIED" ] && [ "$(d1v lesserResult)" = "VERIFIED" ] && ok "D1 the same receipt with only LIMIT and INFO lines still reads VERIFIED" || bad "D1 lesser: $d1o"
case "$(d1v hubItem)" in *LIMIT*|*INFO*) bad "D1 a lesser note leaked into the defect item" ;; esac
d1c() { (cd "$T/d1r" && LOKI_DIR="$T/d1r/.loki" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/d1.pem" bun "$ROOT/loki-ts/src/cli.ts" receipt "$@" 2>&1); }
d1b="$(d1c card e10-d1open --out "$T/d1card-open")"; d1m="$(d1c md e10-d1open)"; d1g="$(d1c card e10-d1less --out "$T/d1card-less")"; d1n="$(d1c md e10-d1less)"; d1l="$(d1c list)"
case "$d1b" in "Loki receipt: NOT PROVEN"*) case "$d1m" in "**Loki receipt \`e10-d1open\`: NOT_PROVEN**"*) ok "D1 loki receipt card and md: a receipt sealed VERIFIED with a finding open reads NOT PROVEN on both" ;; *) bad "D1 md of the open one: $d1m" ;; esac ;; *) bad "D1 card of the open one: $d1b" ;; esac
case "$d1g" in "Loki receipt: VERIFIED"*) case "$d1n" in "**Loki receipt \`e10-d1less\`: VERIFIED**"*) ok "D1 loki receipt card and md: a sound receipt reads VERIFIED on both" ;; *) bad "D1 md of the sound one: $d1n" ;; esac ;; *) bad "D1 card of the sound one: $d1g" ;; esac
[ "$(ls "$T/d1card-less" | tr '\n' ' ')" = "card-tall.svg card.md card.pdf card.svg " ] && ok "loki receipt card writes the two pictures, the PDF and the text" || bad "card files: $(ls "$T/d1card-less" 2>&1)"
d1x="$(d1c badge e10-d1less)"; d1xc=$?; [ "$d1xc" = 64 ] && case "$d1x" in *"loki receipt card"*) true ;; *) false ;; esac && ok "loki receipt badge is removed and names loki receipt card" || bad "receipt badge: rc=$d1xc $d1x"
grep 'e10-d1open' <<< "$d1l" | grep -q 'NOT_PROVEN' && grep 'e10-d1less' <<< "$d1l" | grep -q 'VERIFIED' && ok "D1 loki receipt list shows the same words" || bad "D1 list: $d1l"

# A damaged signing key: the end of the run says beside its outcome that the receipt is not signed and how to mend the key; a signed one says nothing.
# Plant: util/receipt_signer.ts unsignedNote returns null.
mkdir -p "$T/badkey" && printf 'junk\n' > "$T/badkey/k.pem"
usg="$(cd "$ROOT/loki-ts" && env -u LOKI_RECEIPT_SIGNING_KEY LOKI_RECEIPT_SIGNING_KEY_FILE="$T/badkey/k.pem" bun --no-env-file -e 'const { unsignedNote } = await import("./src/util/receipt_signer.ts"); const { endOfRun } = await import("./src/engine10/output.ts"); const r = { v: 1, run_id: "r", at: "", label: "VERIFIED", verdict: "VERIFIED", ended: "finished", cause: null, done: "d", left: [], who: "you", next: { say: "s", command: null }, pr_url: null, tree: null, cost_usd: null }; const note = unsignedNote({ verification: { jwt: null } }); console.log(endOfRun(r, { unsigned: note }).slice(0, 2).join(" / ")); console.log(unsignedNote({ verification: { jwt: "a.b.c" } }) === null);' 2>&1)"
grep -q '^Outcome: *VERIFIED / Signed: *no: this receipt is not signed, so loki verify will not accept it (signing key is not a valid PEM private key). To mend the key, set LOKI_RECEIPT_SIGNING_KEY_FILE' <<< "$usg" && [ "$(tail -1 <<< "$usg")" = true ] \
    && ok "an unsigned receipt is said beside the outcome, with how to mend the key" || bad "unsigned note: $usg"

# loki receipt verify --pr: a supplier's receipt comment against the key they gave, with a stub gh.
# Plants: drop the head comparison (moved head passes); drop the repository test (the other repository's receipt passes).
RV="$T/rv"; mkdir -p "$RV/bin" "$RV/gh" "$RV/home" "$RV/mine" "$RV/other"
cat > "$RV/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
    "api repos/o/r/pulls/7") cat "$GH_FIX/pr.json" ;;
    "api repos/o/r/issues/7/comments"*) cat "$GH_FIX/comments" ;;
    *) exit 1 ;;
esac
GH
chmod +x "$RV/bin/gh"
cat > "$RV/mk.ts" <<'TS'
// mk.ts <out> <repo> [verdict]: a receipt for <repo> signed by LOKI_RECEIPT_SIGNING_KEY_FILE, as the comment line gh prints, and its public key.
import { readFileSync, writeFileSync } from "node:fs";
const root = process.env.RT_ROOT!, [out, repo, verdict = "VERIFIED"] = process.argv.slice(2) as [string, string, string?], src = `${root}/loki-ts/src`;
const v = await import(`${src}/engine10/verify_cmd.ts`), sg = await import(`${src}/util/receipt_signer.ts`), d = await import(`${src}/features/receipt_dsse.ts`), s = await import(`${src}/util/receipt_surface.ts`);
const r = JSON.parse(readFileSync(`${root}/skills/fixtures/demo-receipt/receipt.json`, "utf8"));
delete r.log_seal; delete r.verification; delete r.receipt_sha256;
r.proof = (await import(`${root}/tests/min/fixtures/proof.ts`)).PROOF;
r.repo = repo; r.run_id = "e10-rv-1"; r.verdict = verdict; r.receipt_sha256 = v.computeReceiptHash(r);
const k = sg.signReceipt(r.run_id, r.receipt_sha256); r.verification = { jwt: k.jwt, kid: k.kid };
const env = JSON.stringify(d.signEnvelope(r, sg.loadSigningKey(false)!, k.kid));
const body = s.renderReceiptComment({ verdict, draft: false, draftReason: null, notProven: [], receiptSha256: null, runId: r.run_id, passport: { envelope: env, jwk: "{}", kid: k.kid, head: r.head_sha } });
writeFileSync(`${out}/comment.json`, `${JSON.stringify(body)}\n`);
const e = JSON.parse(env), i = Math.floor(e.payload.length / 2);
e.payload = e.payload.slice(0, i) + (e.payload[i] === "A" ? "B" : "A") + e.payload.slice(i + 1);
writeFileSync(`${out}/changed.json`, `${JSON.stringify(body.replace(env, JSON.stringify(e)))}\n`);
TS
rvmk() { (cd "$ROOT/loki-ts" && HOME="$RV/home" RT_ROOT="$ROOT" LOKI_RECEIPT_SIGNING_KEY_FILE="$RV/$1.pem" bun --no-env-file "$RV/mk.ts" "$RV/$1" "$2" ${3:+"$3"} && HOME="$RV/home" LOKI_RECEIPT_SIGNING_KEY_FILE="$RV/$1.pem" bun --no-env-file src/cli.ts receipt key > "$RV/$1/key.jwk") 2>&1; }
rvmk mine o/r; rvmk other o/elsewhere
mkdir -p "$RV/low"; cp "$RV/mine.pem" "$RV/low.pem"; rvmk low o/r NOT_PROVEN
RV_HEAD="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["head_sha"])' "$FX/receipt.json")"
rvhead() { printf '{"head":{"sha":"%s","repo":{"full_name":"o/r"}},"base":{"repo":{"full_name":"o/r"}}}' "$1" > "$RV/gh/pr.json"; }
rv() { rvo="$(cd "$RV" && HOME="$RV/home" GH_FIX="$RV/gh" PATH="$RV/bin:$PATH" bun --no-env-file "$ROOT/loki-ts/src/cli.ts" receipt verify --pr https://github.com/o/r/pull/7 "$@" 2>&1)"; rvc=$?; }
rvrow() { # rvrow <name> <exit> <text the output holds> [text it must not hold]
    if [ "$rvc" = "$2" ] && grep -qF -- "$3" <<< "$rvo" && { [ -z "${4:-}" ] || ! grep -qF -- "$4" <<< "$rvo"; }; then ok "receipt verify --pr: $1"; else bad "receipt verify --pr: $1: rc=$rvc $rvo"; fi
}
rvhead "$RV_HEAD"; cp "$RV/mine/comment.json" "$RV/gh/comments"
rv --pubkey "$RV/mine/key.jwk"; rvrow "a good receipt is signed by that key for the head, label shown" 0 "Label in the receipt: VERIFIED"
rv --pubkey "$RV/mine/key.jwk" --json; rvrow "--json gives the same facts" 0 '"outcome": "signed"'
rv --pubkey "$RV/other/key.jwk"; rvrow "the wrong key does not check" 1 "not signed by the key you gave" "Label in the receipt"
rv; rvrow "without --pubkey it refuses and says why" 64 "A key on this machine says nothing"
cp "$RV/mine/changed.json" "$RV/gh/comments"
rv --pubkey "$RV/mine/key.jwk"; rvrow "a changed byte does not check" 1 "DOES NOT CHECK" "Label in the receipt"
python3 -I - "$RV/mine/comment.json" "$RV/gh/comments" <<'PY'
import json, re, sys
body = json.loads(open(sys.argv[1]).read())
new = re.sub(r'\{(?=[^{}]*"payload")', '{"payload":"e30=",', body, count=1)
assert new != body
open(sys.argv[2], "w").write(json.dumps(new) + "\n")
PY
rv --pubkey "$RV/mine/key.jwk"; rvrow "an envelope that holds a name twice does not check" 1 "DOES NOT CHECK" "Label in the receipt"
cp "$RV/mine/comment.json" "$RV/gh/comments"; rvhead "$(printf 'c%.0s' {1..40})"
rv --pubkey "$RV/mine/key.jwk"; rvrow "a moved head cannot be decided and names both commits" 2 "is for commit $RV_HEAD, and the head of the pull request is now cccccccc" "VERIFIED"
rvhead "$RV_HEAD"; cp "$RV/other/comment.json" "$RV/gh/comments"
rv --pubkey "$RV/other/key.jwk"; rvrow "another repository's valid receipt pasted in does not check" 1 "for the repository o/elsewhere" "Label in the receipt"
cp "$RV/low/comment.json" "$RV/gh/comments"
rv --pubkey "$RV/mine/key.jwk"; rvrow "a label that is not verified is shown and exits 4" 4 "Label in the receipt: NOT PROVEN"
cat "$RV/mine/comment.json" >> "$RV/gh/comments"
rv --pubkey "$RV/mine/key.jwk"; rvrow "two receipts for the head that disagree cannot be decided" 2 "they disagree" "Label in the receipt"
: > "$RV/gh/comments"
rv --pubkey "$RV/mine/key.jwk"; rvrow "no receipt comment cannot be decided" 2 "no receipt comment"

out="$(cd "$ROOT/loki-ts" && LOKI_CONTROL=0 bun --no-env-file "$ROOT/tests/min/fixtures/receipt-card.ts" "$ROOT" 2>&1)" && ok "receipt card rows" || bad "receipt card rows: $(printf '%s\n' "$out" | grep -v '^PASS' | head -3)"

# The AI-BOM keeps a model name with two slashes; a resumed run's restored stage time goes to the stages, not to setup.
mkdir -p "$T/bom-slash"
r="$(cd "$ROOT/loki-ts" && bun -e 'const a = await import("./src/contrib/ai_bom.ts"), d = process.argv[1]; a.writeAiBom(d, { run_id: "r1", provider: "opencode", model: "openrouter/deepseek/deepseek-v3.2", receipt_sha256: "a".repeat(64) }); console.log((await Bun.file(d + "/" + a.AI_BOM_FILE).json()).components.filter((c) => c.type === "machine-learning-model").map((c) => c.name).join())' "$T/bom-slash" 2>&1)"
[ "$r" = "openrouter/deepseek/deepseek-v3.2" ] && ok "AI-BOM keeps the model openrouter/deepseek/deepseek-v3.2" || bad "AI-BOM model name: $r"
r="$(cd "$ROOT/loki-ts" && bun -e 'const m = await import("./src/contrib/receipt_time.ts"); const t = m.buildTime({ startedAtMs: 200000, clock: { now: () => 210000 }, timeline: [{ stage: "wall", startMs: 200000, endMs: 200000 }] }, { plan: 60, implement: 120 }, 0); console.log([t.stages.setup, t.stages.plan, t.stages.implement, t.stage_s.implement, m.reconciledTotalS(t)].join())' 2>&1)"
[ "$r" = "20,60,120,120,210" ] && ok "receipt time: a resumed run gives restored stage time to the stages, not to setup" || bad "receipt time of a resumed run (setup,plan,implement,implement,total): $r"

# The writer of the conformance set above still writes one (into a scratch folder, never over the committed set).
mkdir -p "$T/sv/home" "$T/sv/scratch"
res="$(HOME="$T/sv/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/statement-vectors.ts" "$ROOT" "$T/sv/scratch" "$T/sv/out" 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ -s "$T/sv/out/manifest.json" ] && grep -q '^wrote [1-9][0-9]* statements to ' <<< "$res" && ok "statement vectors: the writer of the conformance set runs" || bad "statement vectors: rc $rc: $(tail -3 <<< "$res")"

finish
