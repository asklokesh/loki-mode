#!/usr/bin/env bash
# New file: no existing tests/min suite owns the reviewer's opening prompt and the adjudicator's cited-line check (scope-and-fix.sh covers the schema only).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

R="$T/repo"; mkdir -p "$R/src"; printf 'one\ntwo\nthree\n' > "$R/src/queue.ts"
git -C "$R" init -q -b main; git -C "$R" config user.name t; git -C "$R" config user.email t@example.invalid; git -C "$R" add src/queue.ts; git -C "$R" commit -q -m base

OUT="$(ROOT="$ROOT" R="$R" bun --no-env-file --config=/dev/null -e '
const x = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), R = process.env.R;
const lead = (env, a) => x.reviewLead(a, env).join("\n"), on = lead({}), off = lead({ LOKI_E10_REVIEW_CALLERS: "0" }), bare = lead({ LOKI_E10_REVIEW_KINDS: "0" }), persona = lead({}, "PERSONA");
const say = (k, c) => console.log(`${c ? "ok" : "bad"} ${k}`);
say("the lead asks for the callers of what changed, a broken one a DEFECT at its file:line", on.includes("search the repository for its callers") && on.includes("is a `DEFECT:`: give the caller") && !on.includes("Review ONLY"));
say("a configured persona gets the same caller line", persona.startsWith("PERSONA\nJudge the diff below.") && persona.includes("callers"));
say("LOKI_E10_REVIEW_CALLERS=0 reviews only the diff", off.includes("Review ONLY the diff below") && !off.includes("search the repository"));
say("duplicates, unasked additions and tests that cannot fail are INFO with kinds on only", on.includes("a test that cannot fail is `INFO:`") && !bare.includes("cannot fail") && !bare.includes("INFO") && bare.includes("callers"));
const j = (evidence, reason = "r") => x.adjudicationOf({ verdicts: [{ n: 1, kind: "decision", confidence: 0.9, evidence, reason, question: "q?" }] }, 1, R)[0].confidence;
say("a cited file that is not in the tree is below the minimum, the verdict stays", j(["nope.ts:9"]) < x.ADJUDICATE_MIN_CONFIDENCE);
say("a cited line past the end of a file is below the minimum", j(["src/queue.ts:40"]) < x.ADJUDICATE_MIN_CONFIDENCE);
say("a missing line cited in the reason counts too", j([], "see gone/a.ts:2") < x.ADJUDICATE_MIN_CONFIDENCE);
say("a real file:line, by path or by name, and a quoted issue line keep the confidence", j(["src/queue.ts:2"]) === 0.9 && j(["queue.ts:3"]) === 0.9 && j(["the issue says: stop after five tries"]) === 0.9);
' 2>&1)"
while IFS= read -r l; do case "$l" in "ok "*) ok "${l#ok }" ;; *) bad "${l#bad }" ;; esac; done <<< "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c .)" = 8 ] || bad "expected 8 rows, got: $OUT"
finish
