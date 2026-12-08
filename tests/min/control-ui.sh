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

finish
