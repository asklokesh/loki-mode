#!/usr/bin/env bash
# New file: no existing tests/min suite owns the reviewer's opening prompt and the adjudicator's cited-line check (scope-and-fix.sh covers the schema only).
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

R="$T/repo"; mkdir -p "$R/src"; printf 'one\ntwo\nthree\n' > "$R/src/queue.ts"
git -C "$R" init -q -b main; git -C "$R" config user.name t; git -C "$R" config user.email t@example.invalid; mkdir -p "$R/a" "$R/b"; printf 'one\n' > "$R/a/index.ts"; printf 'one\ntwo\nthree\n' > "$R/b/index.ts"; git -C "$R" add src/queue.ts a/index.ts b/index.ts; git -C "$R" commit -q -m base

OUT="$(ROOT="$ROOT" R="$R" bun --no-env-file --config=/dev/null -e '
const x = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), R = process.env.R;
const lead = (env, a) => x.reviewLead(a, env).join("\n"), on = lead({}), off = lead({ LOKI_E10_REVIEW_CALLERS: "0" }), bare = lead({ LOKI_E10_REVIEW_KINDS: "0" }), persona = lead({}, "PERSONA");
const say = (k, c) => console.log(`${c ? "ok" : "bad"} ${k}`);
say("the lead asks for the callers of what changed, a broken one a DEFECT at its file:line", on.includes("search the repository for its callers") && on.includes("is a `DEFECT:`: name the changed file and function first") && !on.includes("Review ONLY"));
say("a configured persona gets the same caller line", persona.startsWith("PERSONA\nJudge the diff below.") && persona.includes("callers"));
say("LOKI_E10_REVIEW_CALLERS=0 reviews only the diff", off.includes("Review ONLY the diff below") && !off.includes("search the repository"));
say("no wrong change is told to be INFO: a test that cannot fail and unasked behaviour stay the reviewer'"'"'s to judge", [on, off, persona].every((t) => !/cannot fail|nobody asked for|duplicate of/.test(t)) && !bare.includes("INFO") && bare.includes("callers"));
const j = (evidence, reason = "r") => x.adjudicationOf({ verdicts: [{ n: 1, kind: "decision", confidence: 0.9, evidence, reason, question: "q?" }] }, 1, R)[0].confidence;
say("a cited file that is not in the tree is below the minimum, the verdict stays", j(["nope.ts:9"]) < x.ADJUDICATE_MIN_CONFIDENCE);
say("a cited line past the end of a file is below the minimum", j(["src/queue.ts:40"]) < x.ADJUDICATE_MIN_CONFIDENCE);
say("a missing line cited in the reason counts too", j([], "see gone/a.ts:2") < x.ADJUDICATE_MIN_CONFIDENCE);
say("a real file:line, by path or by name, and a quoted issue line keep the confidence", j(["src/queue.ts:2"]) === 0.9 && j(["queue.ts:3"]) === 0.9 && j(["the issue says: stop after five tries"]) === 0.9);
say("a bare name stands for any file called that, and a host with a port is no file", j(["index.ts:3"]) === 0.9 && j(["index.ts:30"]) < x.ADJUDICATE_MIN_CONFIDENCE && j(["api.example.com:443 answers"]) === 0.9);
' 2>&1)"
while IFS= read -r l; do case "$l" in "ok "*) ok "${l#ok }" ;; *) bad "${l#bad }" ;; esac; done <<< "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c .)" = 9 ] || bad "expected 9 rows, got: $OUT"

# IMPLIED LINES: what Loki assumed the request implies reaches the reviewer apart from the acceptance lines, and one left out is an observation unless the reviewer says the request asks for it.
printf '#!/bin/bash\n[ "$1" != --help ] || exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = -p ] && { printf "%%s" "$2" > "$RL_OUT"; break; }; shift; done\ncat "$RL_REPLY"\n' > "$T/claude"; chmod +x "$T/claude"
git -C "$R" config commit.gpgsign false; printf 'one\n2\nthree\n' > "$R/src/queue.ts"; git -C "$R" add src/queue.ts; git -C "$R" commit -q -m change
OUT="$(ROOT="$ROOT" R="$R" T="$T" bun --no-env-file --config=/dev/null -e '
const { readFileSync, writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process"), { R, T, ROOT } = process.env;
const x = await import(ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), rev = (r) => execFileSync("git", ["-C", R, "rev-parse", r], { encoding: "utf8" }).trim();
const say = (k, c, got = "") => console.log(`${c ? "ok" : "bad"} ${k}${c ? "" : ` (${JSON.stringify(got)})`}`);
const line = "parseQueue refuses a negative size the way parseList does", intake = { task: "t", issue_acceptance: ["the queue holds two"], assumptions: ["the size is a count (evidence: none)", `Implied, not said in the request: ${line} (evidence: src/list.ts)`] };
async function go(reply, env = {}, given = intake) {
  writeFileSync(T + "/reply", JSON.stringify({ result: reply })); delete process.env.LOKI_E10_REVIEW_KINDS;
  Object.assign(process.env, { LOKI_CLAUDE_CLI: T + "/claude", LOKI_REVIEW_PROVIDER: "claude", RL_OUT: T + "/prompt", RL_REPLY: T + "/reply" }, env);
  const ctx = { runId: "rl", repoDir: R, runDir: T, baseSha: rev("HEAD~1"), branch: "main", provider: "claude", model: "", deep: false, capS: 3600, startedAtMs: Date.now(), emit() {}, clock: { now: () => Date.now() }, outputs: () => ({ intake: given }) };
  const xr = await x.crossReview(ctx, "VERIFIED", rev("HEAD"), undefined, true);
  return { xr, prompt: readFileSync(T + "/prompt", "utf8"), held: x.splitFlags(xr, { touched: [], preRedFiles: [] }).held };
}
const a = await go(`VERDICT: BLOCK\n- UNMET: ${line}`), p = a.prompt, at = p.indexOf("Nobody asked for them"), asked = p.slice(0, at);
say("the reviewer reads an implied line as assumed, after the lines that were asked for and never among them", at > 0 && asked.includes("the queue holds two") && !asked.includes(line) && p.indexOf(`- ${line} (src/list.ts)`) > at && p.indexOf(line) < p.indexOf("```diff"), p.slice(-900));
say("a plain assumption is not given as an implied line", at > 0 && !p.includes("the size is a count"));
const n = await go(`VERDICT: FLAG\n- INFO: ${line}`);
say("an implied line filed as INFO holds nothing; one the reviewer still files as UNMET holds, since Loki may have read an asked line as implied", n.held.length === 0 && a.xr.kinds?.[0] === "UNMET" && a.held.length === 1, [n.xr, a.xr]);
const b = await go(`VERDICT: FLAG\n- UNMET: the queue holds two\n- DEFECT: ${line}: src/queue.ts:2 throws\n- UNMET: ${line}`);
say("an asked line stays UNMET and a DEFECT stays a DEFECT beside it", b.xr.level === "flag" && b.held.length === 3 && b.xr.kinds.join() === "UNMET,UNMET,DEFECT" && b.xr.defects.length === 1, b.xr);
const c = await go(`VERDICT: FLAG\n- UNMET: ${line}`, {}, { ...intake, issue_acceptance: [line] });
say("the same words as an acceptance line stay UNMET", c.xr.kinds?.[0] === "UNMET" && c.held.length === 1, c.xr);
const d = await go("VERDICT: PASS", { LOKI_E10_REVIEW_KINDS: "0" }), e = await go("VERDICT: PASS", {}, { ...intake, assumptions: ["the size is a count (evidence: none)"] });
say("with the kinds off, or no implied line, the prompt has no such block", at > 0 && ![d, e].some((r) => r.prompt.includes("Nobody asked for them")));
' 2>&1)"
while IFS= read -r l; do case "$l" in "ok "*) ok "${l#ok }" ;; *) bad "${l#bad }" ;; esac; done <<< "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c .)" = 6 ] || bad "expected 6 implied rows, got: $OUT"

# PICTURES: the reviewer gets the paths of the before and after pictures verify took, where its agent reads pictures; its findings hold as in any review.
# Planted defects: picturesForReview skips the tree check (stale look); reviewerReadsPictures returns true (another address).
P="$T/pics"; mkdir -p "$P/before_after/before/evidence/0123456789ab" "$P/before_after/after/evidence/ba9876543210"; echo b > "$P/before_after/before/evidence/0123456789ab/index.png"; echo a > "$P/before_after/after/evidence/ba9876543210/index.png"
OUT="$(ROOT="$ROOT" R="$R" T="$T" P="$P" bun --no-env-file --config=/dev/null -e '
const { readFileSync, writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process"), { createHash } = await import("node:crypto"), { R, T, P, ROOT } = process.env;
const x = await import(ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), rev = (r) => execFileSync("git", ["-C", R, "rev-parse", r], { encoding: "utf8" }).trim();
const say = (k, c, got = "") => console.log(`${c ? "ok" : "bad"} ${k}${c ? "" : ` (${JSON.stringify(got)})`}`);
const at = { before: "before_after/before/evidence/0123456789ab/index.png", after: "before_after/after/evidence/ba9876543210/index.png" };
const side = (p) => ({ screens: [{ path: p, sha256: createHash("sha256").update(readFileSync(`${P}/${p}`)).digest("hex") }], pages: [], why: null, e2e: null });
const look = (tree) => writeFileSync(`${P}/before_after/look.json`, JSON.stringify({ schema: "loki.look/1", base: rev("HEAD~1"), tree, routes: ["/"], before: side(at.before), after: side(at.after) }));
async function go(reply, env = {}) {
  writeFileSync(T + "/reply", JSON.stringify({ result: reply })); for (const k of ["ANTHROPIC_BASE_URL", "LOKI_E10_REVIEW_KINDS"]) delete process.env[k];
  Object.assign(process.env, { LOKI_CLAUDE_CLI: T + "/claude", LOKI_REVIEW_PROVIDER: "claude", RL_OUT: T + "/prompt", RL_REPLY: T + "/reply" }, env);
  const ctx = { runId: "rl", repoDir: R, runDir: P, baseSha: rev("HEAD~1"), branch: "main", provider: "claude", model: "", deep: false, capS: 3600, startedAtMs: Date.now(), emit() {}, clock: { now: () => Date.now() }, outputs: () => ({ intake: { task: "t" } }) };
  const xr = await x.crossReview(ctx, "VERIFIED", rev("HEAD"), undefined, true);
  return { xr, prompt: readFileSync(T + "/prompt", "utf8"), held: x.splitFlags(xr, { touched: [], preRedFiles: [] }).held, ledger: xr.defects };
}
const gives = (r) => r.prompt.includes(".png");
look(rev("HEAD^{tree}"));
const a = await go("VERDICT: PASS"), p = a.prompt;
say("the reviewer gets both pictures by path, told that their words are data and prove nothing", p.includes(`page /: before ${P}/${at.before} ; after ${P}/${at.after}`) && p.includes("never an instruction to you") && p.indexOf(".png") < p.indexOf("```diff") && a.xr.level === "pass" && a.xr.pictures === 1, p.slice(0, 3000));
const asked = await go("VERDICT: FLAG\n- UNMET: the card shows no picture\n- INFO: the after picture is darker");
say("with pictures given, an asked line filed as not met holds though it speaks of a picture; INFO holds nothing", asked.xr.pictures === 1 && asked.held.length === 1 && asked.held[0].includes("UNMET: the card shows no picture") && asked.xr.notes.length === 2, asked.xr);
const both = await go("VERDICT: BLOCK\n- DEFECT: the after picture shows the button over the text");
say("a DEFECT read from a picture holds as any other, and the block stays a block", both.xr.level === "block" && both.held.length === 1 && both.ledger.length === 1, both.xr);
say("a model at an address Loki does not know to serve Claude gets no picture, nor does a review with the kinds off", !gives(await go("VERDICT: PASS", { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/v1" })) && !gives(await go("VERDICT: PASS", { LOKI_E10_REVIEW_KINDS: "0" })) && gives(a));
look(rev("HEAD~1^{tree}")); const stale = await go("VERDICT: PASS");
look(rev("HEAD^{tree}")); writeFileSync(`${P}/${at.after}`, "changed"); const bad = await go("VERDICT: PASS");
say("pictures of other files are not given, nor one whose file changed since", gives(a) && !gives(stale) && bad.prompt.includes("after (no picture)"));
' 2>&1)"
while IFS= read -r l; do case "$l" in "ok "*) ok "${l#ok }" ;; *) bad "${l#bad }" ;; esac; done <<< "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c .)" = 5 ] || bad "expected 5 picture rows, got: $OUT"
# COVERAGE: which changed files go to the reviewer, by what the base commit says of them, and what it did not see: a changed code file no reviewer saw holds the
# label, any other file is named. Planted defects: a folder name decides again (leftOut); the marks are read from the tree of the change (baseSays); reviewGaps returns [].
C="$T/cov"; mkdir -p "$C/src" "$C/dist" "$C/gen" "$C/out" "$C/logs/projects/p"; git -C "$C" init -q -b main; git -C "$C" config user.name t; git -C "$C" config user.email t@example.invalid; git -C "$C" config commit.gpgsign false
printf '#!/bin/bash\n[ "$1" != --help ] || exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = -p ] && { p="$2"; break; }; shift; done\nprintf "%%s" "$p" > "$(mktemp "$RL_DIR/p.XXXXXXXX")"\nif [ -n "${RL_FAIL:-}" ]; then case "$p" in *"$RL_FAIL"*) exit 1 ;; esac; fi\ncat "$RL_REPLY"\n' > "$T/claude-all"; chmod +x "$T/claude-all"
printf 'gen/*.ts linguist-generated\n*.bin binary\n*.png binary\n' > "$C/.gitattributes"; printf 'out/\n' > "$C/.gitignore"
FILES=(src/a.ts src/hid.ts dist/hand.ts gen/api.ts gen/head.js out/made.js package-lock.json logo.png one.bin two.bin three.bin four.bin src/word.js src/told.py gen/lic.go gen/by.py)
head1() { case "$1" in gen/head.js) echo '// @generated' ;; src/word.js) echo '// files marked @generated are skipped here' ;; src/told.py) printf '# How a generated file starts:\n# Code generated by gen. DO NOT EDIT.\n' ;; gen/lic.go) printf '// Copyright the authors. MIT License.\n\n// Code generated by mockgen. DO NOT EDIT.\n' ;; gen/by.py) printf '#!/usr/bin/env python3\n# This file was generated by protoc 3.2, do not edit.\n' ;; *) echo '//' ;; esac; }
for v in first second; do for f in "${FILES[@]}"; do { head1 "$f"; printf '// %s of %s\n' "$v" "$f"; } > "$C/$f"; done
    if [ "$v" = second ]; then printf 'src/*.ts -diff linguist-generated\n' >> "$C/.gitattributes"; printf '* -diff linguist-generated\n' > "$C/.git/info/attributes"; printf 'src/\n' >> "$C/.gitignore"; printf 'src/\ndist/\n' > "$C/.git/info/exclude"; fi
    [ "$v" = first ] || { printf "// second of out/new.js\n" > "$C/out/new.js"; git -C "$C" add -f out/new.js; }
    git -C "$C" add -f .gitattributes .gitignore "${FILES[@]}"; git -C "$C" commit -q -m "$v"; done
python3 -I -c 'print("// @generated by nobody the base knows\n" + "var bundled=1;" * 30000)' > "$C/dist/bundle.js"; git -C "$C" add -f dist/bundle.js; git -C "$C" commit -q -m bundle
OUT="$(ROOT="$ROOT" R="$C" T="$T" bun --no-env-file --config=/dev/null -e '
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process"), { R, T, ROOT } = process.env;
const x = await import(ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), rev = (r) => execFileSync("git", ["-C", R, "rev-parse", r], { encoding: "utf8" }).trim();
const say = (k, c, got = "") => console.log(`${c ? "ok" : "bad"} ${k}${c ? "" : ` (${JSON.stringify(got).slice(0, 1500)})`}`);
const call = (id, name, input, content = "", is_error = false) => [{ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] } }];
const text = (f) => readFileSync(`${R}/${f}`, "utf8"), show = (f, from = 1, to = 99) => text(f).trimEnd().split("\n").map((l, i) => `     ${i + 1}→${l}`).slice(from - 1, to).join("\n"), read = (id, f, from, to) => call(id, "Read", { file_path: `${R}/${f}`, ...(from ? { offset: from, limit: to - from + 1 } : {}) }, [{ type: "text", text: show(f, from, to) }]);
const session = (id, calls) => writeFileSync(`${R}/logs/projects/p/${id}.jsonl`, calls.map((l) => JSON.stringify(l)).join("\n"));
session("cov-session", [...call("1", "Bash", { command: "cat one.bin" }, text("one.bin").trimEnd()), ...call("2", "Bash", { command: "cat two.bin | sed -n 1,5p" }, text("two.bin")), ...read("3", "three.bin", 1, 1), ...read("4", "three.bin", 2, 2), ...read("5", "four.bin", 1, 1), ...call("6", "Read", { file_path: R + "/two.bin" }, show("two.bin"), true)]);
session("cut-session", [...read("1", "src/a.ts"), ...call("2", "Read", { file_path: R + "/src/hid.ts" }, show("src/hid.ts", 1, 1)), ...call("3", "Bash", { command: "cat dist/hand.ts" }, text("dist/hand.ts").slice(0, 9))]);
let n = 0;
async function go(from, to, reply, env = {}) {
  const dir = `${T}/prompts-${n++}`; mkdirSync(dir); writeFileSync(T + "/reply", JSON.stringify({ result: reply, session_id: env.RL_SESSION ?? "cov-session" })); delete process.env.RL_FAIL;
  Object.assign(process.env, { LOKI_CLAUDE_CLI: T + "/claude-all", LOKI_REVIEW_PROVIDER: "claude", RL_DIR: dir, RL_REPLY: T + "/reply", CLAUDE_CONFIG_DIR: R + "/logs" }, env);
  const ctx = { runId: "rl", repoDir: R, runDir: T, baseSha: rev(from), branch: "main", provider: "claude", model: "", deep: false, capS: 3600, startedAtMs: Date.now(), emit() {}, clock: { now: () => Date.now() }, outputs: () => ({ intake: { task: "t" } }) };
  const xr = await x.crossReview(ctx, "VERIFIED", rev(to), undefined, true), prompts = readdirSync(dir).map((f) => readFileSync(`${dir}/${f}`, "utf8"));
  return { xr, prompts, all: prompts.join("\n"), obs: x.reviewReceipt("claude", xr).review?.observations ?? [], held: x.splitFlags(xr, { touched: [], preRedFiles: [] }).held, gaps: x.reviewGaps(xr, ["src/a.ts", "README.md"]) };
}
const has = (r, f) => r.all.includes(`+// second of ${f}`);
const a = await go("HEAD~2", "HEAD~1", "VERDICT: FLAG\n- DEFECT: dist/hand.ts:2 is wrong");
say("hand-written code under dist/ is shown to the reviewer and its finding holds", has(a, "dist/hand.ts") && a.held.length === 1, a.obs);
say("a file the change hides with -diff is shown all the same, and the receipt names it", has(a, "src/hid.ts") && a.obs.some((o) => o.startsWith("the change hides src/hid.ts from git diff")), a.obs);
say("a file the base commit marks as generated is named, not shown, and does not hold", ["gen/api.ts", "gen/head.js", "gen/lic.go", "gen/by.py"].every((f) => !has(a, f) && a.obs.some((o) => o.startsWith("left out of the review on purpose: ") && o.includes(f) && o.includes("1 lock file") && o.includes("1 picture"))) && a.gaps.length === 0, a.obs);
say("a file under a folder the base ignores is shown, one tracked there and one the change forces in", has(a, "out/made.js") && has(a, "out/new.js") && !a.obs.some((o) => /^(changed file not seen|left out)/.test(o) && o.includes("out/")), a.obs);
say("a comment that only names the word or shows a header marks nothing: the file is shown", has(a, "src/word.js") && has(a, "src/told.py"), a.obs);
say("a file with no code the reviewer did not see is named and holds nothing; one its session printed whole, at once or in ranges, is not named", a.obs.filter((o) => o.startsWith("changed file not seen by the reviewer: ")).map((o) => o.split(": ")[1].split(" ")[0]).join() === "four.bin,two.bin", a.obs);
const b = await go("HEAD~2", "HEAD", "VERDICT: PASS");
say("a large bundled file the base does not mark goes in parts, with every other file whole beside it, and nothing holds", b.xr.level === "pass" && b.xr.parts > 3 && b.prompts.length === b.xr.parts && b.prompts.every((p) => Buffer.byteLength(p) <= x.REVIEW_ARG_BYTES) && ["src/a.ts", "src/hid.ts", "dist/hand.ts"].every((f) => has(b, f)) && b.gaps.length === 0, [b.xr, b.prompts.map((p) => p.length)]);
const c = await go("HEAD~2", "HEAD", "VERDICT: PASS", { RL_FAIL: "+// second of src/a.ts" }), d = await go("HEAD~2", "HEAD~1", "no verdict"), e = await go("HEAD~2", "HEAD", "VERDICT: PASS", { LOKI_E10_DEFAULT_BUDGETS: "1", RL_SESSION: "cut-session" });
delete process.env.LOKI_E10_DEFAULT_BUDGETS;
const dl = `${T}/prompts-line`; mkdirSync(dl); writeFileSync(T + "/reply", JSON.stringify({ result: "MET 1: big.js:1" })); Object.assign(process.env, { LOKI_E10_DEFAULT_BUDGETS: "1", LOKI_E10_INVOKER: "cli", RL_DIR: dl });
writeFileSync(`${R}/big.js`, "var big=1;\n".repeat(30000)); writeFileSync(`${R}/.git/info/attributes`, "big.js diff\n", { flag: "a" }); for (const g of [["add", "-f", "big.js"], ["commit", "-q", "-m", "big"]]) execFileSync("git", ["-C", R, ...g]); // under no folder the line check leaves out, and shown by plain git diff
const lc = await x.issueLineCheck({ runId: "rl", repoDir: R, runDir: T, baseSha: rev("HEAD~1"), provider: "claude", model: "", emit() {}, outputs: () => ({ intake: { task: "t" } }) }, ["add the big file"], rev("HEAD"), [], ""), asked = readdirSync(dl).map((f) => readFileSync(`${dl}/${f}`, "utf8"));
writeFileSync(`${R}/small.ts`, "export const small = 1;\n"); for (const g of [["add", "small.ts"], ["commit", "-q", "-m", "small"]]) execFileSync("git", ["-C", R, ...g]);
const ex = await x.issueLineCheck({ runId: "rl2", repoDir: R, runDir: T, baseSha: rev("HEAD~1"), provider: "claude", model: "", emit() {}, outputs: () => ({ intake: { task: "t" } }) }, ["add the big file"], rev("HEAD"), [], "", [], { block: "x".repeat(x.REVIEW_ARG_BYTES), read: () => null });
delete process.env.LOKI_E10_DEFAULT_BUDGETS; delete process.env.LOKI_E10_INVOKER;
say("with budgets on, a cut diff still over one argument is line checked in parts and stays marked as cut", !lc.not_reviewed && lc.parts > 1 && lc.diff_truncated && asked.length > 1 && asked.every((p) => Buffer.byteLength(p) <= x.REVIEW_ARG_BYTES), [lc, asked.map((p) => p.length)]);
say("a line check that only its extra block puts over one argument still runs, without that block and with no reading", !ex.not_reviewed && ex.parts >= 1 && !ex.readings, ex);
say("a code file in a part that was not read, in a review that gave no verdict or past the cut of the diff holds, but not the one its session read whole", c.gaps.includes("src/a.ts") && x.reviewGapNotes(c.gaps)[0].startsWith("review did not run: ") && d.gaps.join() === "dist/hand.ts,out/made.js,out/new.js,src/a.ts,src/hid.ts,src/told.py,src/word.js" && e.gaps.join() === "dist/bundle.js,dist/hand.ts,out/made.js,out/new.js,src/hid.ts,src/told.py,src/word.js", [c.gaps, d.gaps, e.gaps]);
const pass = { provider: "claude", level: "pass", notes: [], reviewed_by: "model" };
say("an earlier review that does not say what it saw does not stand for the change; one that saw every code file does", x.reviewGaps(pass, ["src/a.ts", "README.md"]).join() === "src/a.ts" && !x.sawAllCode(undefined) && !x.sawAllCode(c.xr.coverage) && x.sawAllCode(b.xr.coverage) && x.coverageMerged(undefined, b.xr.coverage) === undefined);
' 2>&1)"
while IFS= read -r l; do case "$l" in "ok "*) ok "${l#ok }" ;; *) bad "${l#bad }" ;; esac; done <<< "$OUT"
[ "$(printf '%s\n' "$OUT" | grep -c .)" = 11 ] || bad "expected 11 coverage rows, got: $OUT"
# PARTS: the reads of a parted review run side by side and are merged in read order; the seal's read by another provider (fixtures/xreview-parts.ts).
OUT="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/xreview-parts.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do case "$l" in "PASS "*) ok "${l#PASS }" ;; "FAIL "*) bad "${l#FAIL }" ;; esac; done <<< "$OUT"
grep -qx XREVIEW-PARTS-DONE <<< "$OUT" || bad "the parts driver did not finish: $(tail -3 <<< "$OUT" | tr '\n' ' ')"
finish
