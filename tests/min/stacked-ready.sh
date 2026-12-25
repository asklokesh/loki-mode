#!/usr/bin/env bash
# Own file: no tests/min file owns the review queue (receipt-roundtrip.sh owns receipt verdicts and runs it as one leg of them).
# A PR stacked on another loki/* branch, or whose base gh did not report, carries a reason that keeps it from READY. Stub gh, no network.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need python3

echo "TEST: review queue holds a stacked pull request"

cat > "$T/q.ts" <<'TS'
const { runReviewQueue } = await import(`${process.env.ROOT_DIR}/loki-ts/src/commands/review_queue.ts`);
const pr = (n: number, head: string, base?: string) => ({ number: n, title: `PR ${n}`, url: `u${n}`, headRefName: head, headRefOid: "a".repeat(40), isDraft: false, ...(base === undefined ? {} : { baseRefName: base }) });
const rows = [pr(1, "loki/a", "main"), pr(2, "loki/b", "loki/a"), pr(3, "loki/c", "loki/gone"), pr(4, "loki/d")];
let out = "", asked = "";
const gh = (a: readonly string[]) => {
  if (a[1] === "list") { asked = a[a.indexOf("--json") + 1] ?? ""; return { rc: 0, stdout: JSON.stringify(rows), stderr: "" }; }
  return { rc: 0, stdout: "", stderr: "" };
};
const rc = await runReviewQueue(["--json"], { gh, out: (s: string) => { out += s; }, err: () => {}, cwd: process.env.HOME! });
console.log(`rc=${rc} asked=${asked.split(",").includes("baseRefName")}`);
for (const e of JSON.parse(out).sort((a: any, b: any) => a.number - b.number)) console.log(`pr${e.number} ready=${e.ready} base=[${e.reasons.filter((r: string) => /stacked|base branch/.test(r)).join("|")}]`);
TS
got="$(ROOT_DIR="$ROOT" bun "$T/q.ts" 2>&1)"

row() { # row <name> <whole expected line>
    printf '%s\n' "$got" | grep -qxF -- "$2" && ok "$1" || bad "$1: $got"
}
row "the list call asks for the base branch" "rc=0 asked=true"
row "a base that is not a loki/* branch adds no reason" "pr1 ready=false base=[]"
row "a stacked PR names the PR to merge first" "pr2 ready=false base=[stacked on loki/a: merge #1 first]"
row "a parent with no open PR is named by its branch" "pr3 ready=false base=[stacked on loki/gone, which has no open PR in this list: get loki/gone into the default branch first, then change this PR's base]"
row "a missing base field neither crashes nor passes" "pr4 ready=false base=[gh did not report the base branch, so what this merges into is not known]"

finish
