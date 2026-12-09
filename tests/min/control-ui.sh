#!/usr/bin/env bash
# The dashboard UI (packages/control-plane/ui): its view logic, the Start route its New work dialog posts to (with a spawn stub, never a real
# run), and that it type-checks and builds from source into a scratch directory (the committed tree's ui/dist is never touched).
# New file: no existing tests/min file owns the dashboard UI; the CP server itself has no test here either.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. ui/src/lib/model.ts bucket(): drop the `blocked.has` line, the "holding a question" leg must fail.
#   2. ui/src/lib/model.ts money(): return "$0.00" for a null cost, the unpriced leg must fail.
#   3. ui/src/components/Spend.tsx: add the text "Sample data", the no-sample-data leg must fail.
#   4. server/spawn.ts planStart(): drop `...roleArgs` from the flags, the roles and check legs must fail.
#   5. server/app.ts detail(): drop `code: "run_not_found"`, the run-not-found leg must fail (#744).
#   6. ui/src/api.ts explainHttp(): return the out-of-date sentence when versions match, the uncoded-404 leg must fail (#744).
#   #746 (each fails its leg, run 2026-11-29): firstSentence splits on any period (C1); questionOf falls back to details.slice(0, 200) (C2);
#   app.ts answer route ignores decide (C3); answer.ts keeps the decide marker on a typed write (C3); hold_labels.ts gives an unknown line a fixed
#   sentence (C4); hold_labels.ts ignores the verdict in the tag (C4); QuestionCard renders details in the summary paragraph (C5); sentLine always
#   returns the success line (C6).
#   5. server/routes/service.ts: drop the not-supervised (409) check, the "each guard refuses in order" leg must fail.
#   6. server/routes/service.ts: drop originOk and the same-host rule, the same leg must fail.
#   loki improve B7 (run 2026-12-07): components/Causes.tsx renders Details open by default, the "causes view (B7): the plain sentence comes
#   first, Details are closed" leg fails.
#   Tenancy (lane A4, fixtures/control-tenancy.ts and the loki enterprise legs below; each committed first, then reverted by file): P1 to P24,
#   listed in fixtures/control-tenancy.ts.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
CP="$ROOT/packages/control-plane"
[ -d "$CP/node_modules" ] || { echo "control-ui: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }
[ -d "$CP/ui/node_modules" ] || (cd "$CP/ui" && bun install --frozen-lockfile >/dev/null 2>&1) || { echo "control-ui: bun install failed in packages/control-plane/ui" >&2; exit 2; }

echo "TEST: dashboard UI logic, Start route, build"

res="$(bun "$ROOT/tests/min/fixtures/control-ui.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

out="$(cd "$CP/ui" && bunx tsc --noEmit 2>&1)" && ok "the UI type-checks" || bad "UI tsc errors: $(head -3 <<< "$out" | tr '\n' ' ')"
out="$(cd "$CP/ui" && bunx vite build --outDir "$T/dist" --emptyOutDir 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -s "$T/dist/index.html" ] && ok "the UI builds into a scratch directory" || bad "vite build failed: $(tail -3 <<< "$out" | tr '\n' ' ')"
if grep -rqiE "sample data|loki-factory-v7" "$CP/ui/src" "$T/dist" 2>/dev/null; then bad "sample data text found in the UI source or build"; else ok "no sample data text in the UI"; fi
if grep -rqE "fonts.googleapis|cdn\." "$T/dist" 2>/dev/null; then bad "the build loads a remote font or script"; else ok "the build loads nothing remote"; fi

# ---- Control Plane tenancy (lane A4, LOKI_TENANCY=1): driver tests/min/fixtures/control-tenancy.ts, in-process, nothing bound or spawned ----
echo "TEST: control plane tenancy (organisations, roles, scoped tokens)"
mkdir -p "$T/tenancy"
res="$(bun "$ROOT/tests/min/fixtures/control-tenancy.ts" "$ROOT" "$T/tenancy" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "tenancy: ${l#PASS }" ;; FAIL\ *) bad "tenancy: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "tenancy driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# `loki enterprise`: with the switch off the old default (tokens.json) is kept; with LOKI_TENANCY=1 it writes the store through `loki control tenancy`.
ent() { (cd "$T" && env HOME="$T/home" LOKI_CONTROL=0 LOKI_CONTROL_DB="$T/tenancy/cli.db" "$@" </dev/null 2>&1); }
eo="$(ent bash "$ROOT/autonomy/loki" enterprise token generate old-style)"; e_rc=$?
[ "$e_rc" = 0 ] && grep -q '"old-style"' "$T/home/.loki/dashboard/tokens.json" 2>/dev/null && grep -qE '^  loki_' <<< "$eo" && [ ! -e "$T/tenancy/cli.db" ] \
    && ok "switch off: loki enterprise token generate keeps writing ~/.loki/dashboard/tokens.json and touches no store" || bad "switch off: rc $e_rc, $(head -c 300 <<< "$eo")"
ct="$(ent env -u LOKI_TENANCY bun "$ROOT/loki-ts/src/cli.ts" control tenancy org create sneaky)"; ct_rc=$?
[ "$ct_rc" = 2 ] && grep -q 'LOKI_TENANCY=1' <<< "$ct" && [ ! -e "$T/tenancy/cli.db" ] \
    && ok "switch off: loki control tenancy refuses (exit 2, names LOKI_TENANCY) and writes no store" || bad "switch off: loki control tenancy rc $ct_rc: $(head -c 300 <<< "$ct")"
ent env -u LOKI_TENANCY bun "$ROOT/loki-ts/src/cli.ts" control tenancy >/dev/null; na_rc=$?
ent env -u LOKI_TENANCY bun "$ROOT/loki-ts/src/cli.ts" control tenancy help >/dev/null; nh_rc=$?
[ "$na_rc" = 2 ] && [ "$nh_rc" = 0 ] && ok "loki control tenancy with no command exits 2; help exits 0" || bad "control tenancy no-command rc $na_rc, help rc $nh_rc"
rm -f "$T/home/.loki/dashboard/tokens.json"
L() { ent env LOKI_TENANCY=1 bash "$ROOT/autonomy/loki" enterprise "$@"; }
s1="$(L org create acme --name Acme)"; s2="$(L org repos acme --add acme/api)"; s3="$(L user create alice)"; s4="$(L member add acme alice --role member)"
to="$(L token generate laptop --org acme --user alice -e 30)"; t_rc=$?
tok="$(grep -oE 'lkt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}' <<< "$to" | head -1)"
[ "$t_rc" = 0 ] && [ -n "$tok" ] && grep -q 'shown only once' <<< "$to" && grep -q 'Expires:' <<< "$to" && [ ! -e "$T/home/.loki/dashboard/tokens.json" ] \
    && ok "LOKI_TENANCY=1: org, user, member and token create go to the store; the token is printed once; no tokens.json" || bad "tenancy CLI: rc $t_rc, $s1 / $s2 / $s3 / $s4 / $(head -c 300 <<< "$to")"
if [ -n "$tok" ]; then
    stored="$(python3 -I -c 'import sqlite3,sys,hashlib; c=sqlite3.connect(sys.argv[1]); h=c.execute("select secret_sha256 from api_tokens where name=?",("laptop",)).fetchone()[0]; print("hash-only" if h==hashlib.sha256(sys.argv[2][17:].encode()).hexdigest() else "other")' "$T/tenancy/cli.db" "$tok" 2>&1)"
    sec="${tok:17}"  # after lkt_<12 hex id>_ (the base64url secret may itself hold an underscore)
    if [ "$stored" = "hash-only" ] && ! grep -qF "$sec" "$T/tenancy/cli.db" "$T/tenancy/cli.db-wal" 2>/dev/null; then ok "the store holds only the sha256 of the secret, never the token"; else bad "token storage: $stored"; fi
    tl="$(L token list)"; ta="$(L token list --include-revoked --json)"
    if grep -q 'laptop' <<< "$tl" && ! grep -qF "$sec" <<< "$tl$ta" && ! grep -q 'secret_sha256' <<< "$ta"; then ok "token list shows the token without its secret or hash"; else bad "token list: $(head -c 300 <<< "$tl")"; fi
    rv="$(L token revoke laptop)"; tl2="$(L token list)"; ta2="$(L token list --include-revoked)"; dl="$(L token delete laptop)"; d_rc=$?
    grep -q '^Revoked' <<< "$rv" && ! grep -q 'laptop' <<< "$tl2" && grep -q 'REVOKED. laptop' <<< "$ta2" && [ "$d_rc" = 2 ] \
        && ok "token revoke keeps the record (listed with --include-revoked), and delete is refused under LOKI_TENANCY=1" || bad "revoke: $rv / $tl2 / $ta2 / delete rc $d_rc"
fi
cr="$(ent env LOKI_TENANCY=1 bash "$ROOT/autonomy/loki" control tenancy token revoke no-such-token)"; cr_rc=$?
cl="$(ent env LOKI_TENANCY=1 bash "$ROOT/autonomy/loki" control tenancy org list)"; cl_rc=$?
[ "$cr_rc" = 1 ] && grep -q 'no token no-such-token' <<< "$cr" && [ "$cl_rc" = 0 ] && grep -q '^acme' <<< "$cl" \
    && ok "LOKI_CONTROL=0: loki control tenancy still runs; a revoke of an unknown token exits 1" || bad "control tenancy under LOKI_CONTROL=0: revoke rc $cr_rc ($cr), list rc $cl_rc ($cl)"
st="$(ent env LOKI_TENANCY=1 bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
s0="$(ent env -u LOKI_TENANCY bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
grep -q 'Tenancy: *Enabled' <<< "$st" && grep -q 'Owner Token:' <<< "$st" && grep -q 'Token Auth: *Disabled' <<< "$s0" && ! grep -qE 'Tenancy|Owner Token|LOKI_TENANCY' <<< "$s0" \
    && ok "loki enterprise status shows the tenancy lines only with LOKI_TENANCY on; off it keeps the Token Auth line" || bad "status on: $(head -c 200 <<< "$st") / off: $(head -c 300 <<< "$s0")"
th0="$(ent env -u LOKI_TENANCY bash "$ROOT/autonomy/loki" enterprise --help | sed 's/\x1b\[[0-9;]*m//g')"
th1="$(ent env LOKI_TENANCY=1 bash "$ROOT/autonomy/loki" enterprise --help | sed 's/\x1b\[[0-9;]*m//g')"
tr0="$s0$th0" tr1="$st$th1"
! grep -q 'LOKI_ENTERPRISE_AUTH=true' <<< "$tr0$tr1" && ! grep -q 'requires LOKI_ENTERPRISE_AUTH' <<< "$tr0$tr1" && ! grep -q 'LOKI_OIDC_ISSUER=https' <<< "$tr0$tr1" \
    && grep -q 'export LOKI_CONTROL_TOKEN' <<< "$s0" && grep -q 'export LOKI_CONTROL_TOKEN' <<< "$st" && grep -q 'not read them' <<< "$th0" && ! grep -q 'LOKI_TENANCY' <<< "$tr0" \
    && grep -q 'export LOKI_TENANCY=1' <<< "$th1" && grep -q 'org|user|member|team|source' <<< "$th1" \
    && ok "truth fix: enterprise status and --help never say LOKI_ENTERPRISE_AUTH gives token auth or that OIDC works (switch off and on); tenancy text only when on" \
    || bad "enterprise status/help: off $(head -c 300 <<< "$tr0") / on $(head -c 300 <<< "$tr1")"
agree=1; for v in 1 true TRUE True tRuE yes 0 on; do
    ts="$(env LOKI_TENANCY="$v" bun -e 'const m = await import(process.argv[1]); console.log(m.tenancyOn(process.env) ? "on" : "off")' "$ROOT/packages/control-plane/src/db/tenancy.ts" 2>&1)"
    bs="$(ent env LOKI_TENANCY="$v" bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g' | grep -q 'Tenancy: *Enabled' && echo on || echo off)"
    [ "$ts" = "$bs" ] || { agree=0; bad "LOKI_TENANCY=$v: TypeScript $ts, bash $bs"; }
done
[ "$agree" = 1 ] && ok "LOKI_TENANCY means the same in TypeScript and bash for 1 true TRUE True tRuE yes 0 on"
so="$(ent env LOKI_OIDC_ISSUER=https://idp.example LOKI_OIDC_CLIENT_ID=x bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
grep -q 'OIDC/SSO: *Not implemented' <<< "$so" && ! grep -q 'idp.example' <<< "$so" && ! grep -q 'LOKI_OIDC_ISSUER=https' <<< "$so" \
    && ok "truth fix: loki enterprise status no longer reports OIDC as enabled or tells you to configure it" || bad "status with OIDC set: $(head -c 400 <<< "$so")"
eg="$(ent env LOKI_ENTERPRISE_AUTH=true bash "$ROOT/autonomy/loki" enterprise token generate truth-check | sed 's/\x1b\[[0-9;]*m//g')"
grep -q 'tokens.json are not read by the Control Plane' <<< "$eg" && ! grep -q 'LOKI_TENANCY' <<< "$eg" \
    && ok "truth fix: token generate says the token file is not read (even with LOKI_ENTERPRISE_AUTH=true) and names no tenancy switch" || bad "token generate warning: $(head -c 300 <<< "$eg")"

finish
