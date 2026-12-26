#!/usr/bin/env bash
# No existing file owns the trim hook (loki-ts/src/runner/trim.ts): a trimmed Read, Grep or Bash result says what was left out, an untrimmed one is not rewritten.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cat > "$T/trim.ts" <<'TS'
const { trimToolOutput, createTrimHook } = await import(process.env.TRIM_SRC!);
const many = (n: number, p = "l") => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);
const out = (tool_name: string, tool_response: unknown, call = 1): any => trimToolOutput({ tool_name, tool_response }, call).hookSpecificOutput?.updatedToolOutput;
const check = (name: string, cond: boolean) => console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
const read = (n: number, more = {}) => ({ type: "text", file: { filePath: "/a", content: many(n).join("\n") + "\n", numLines: n, startLine: 1, totalLines: n, ...more } });

const r = out("Read", read(500)).file;
check("Read says lines shown, total and how to read on", r.content.split("\n").slice(399).join("|") === "l400|[loki: lines 1-400 of 500 shown; Read again with offset and limit]" && r.numLines === 400 && r.totalLines === 500);
const o = out("Read", read(450, { startLine: 101, totalLines: 900 })).file;
check("Read from an offset names the real range", o.content.endsWith("\n[loki: lines 101-500 of 900 shown; Read again with offset and limit]"));
check("Read limit halves at call 25", out("Read", read(500), 25).file.content.endsWith("[loki: lines 1-200 of 500 shown; Read again with offset and limit]"));
const f = out("Grep", { mode: "files_with_matches", numFiles: 130, filenames: many(130, "f") });
check("Grep files says so in the last entry", f.filenames.length === 101 && f.filenames[99] === "f100" && f.filenames[100] === "[loki: 100 of 130 files shown; narrow the pattern, path or glob to see the rest]" && f.numFiles === 130);
const c = out("Grep", { mode: "content", numFiles: 0, filenames: [], content: many(120).join("\n"), numLines: 120 });
check("Grep content says so in the last line", c.content.endsWith("l100\n[loki: 100 of 120 lines shown; narrow the pattern, path or glob to see the rest]") && c.numLines === 120);
const b = out("Bash", { stdout: many(300).join("\n") + "\n", stderr: "", interrupted: false });
check("Bash marker gives a way back", b.stdout.split("\n")[40] === "[loki trimmed 140 of 300 lines; rerun with a narrower filter to see them]" && b.stdout.endsWith("l300"));
const small: Array<[string, unknown]> = [["Read", read(400)], ["Read", { type: "image", file: { base64: "x" } }], ["Grep", { filenames: many(100) }],
  ["Grep", { filenames: [], content: many(100).join("\n") + "\n" }], ["Bash", { stdout: many(200).join("\n"), stderr: "" }], ["Edit", { content: many(999).join("\n") }]];
const hook = createTrimHook();
let same = true;
for (const [tool_name, tool_response] of small) {
  const before = JSON.stringify(tool_response);
  if (JSON.stringify(await hook({ tool_name, tool_response })) !== "{}" || JSON.stringify(tool_response) !== before) same = false;
}
check("untrimmed results are not rewritten", same);
TS
res="$(TRIM_SRC="$ROOT/loki-ts/src/runner/trim.ts" bun "$T/trim.ts" 2>&1)" || bad "trim probe did not run: $res"
n=0
while IFS= read -r line; do
    case "$line" in
        "PASS "*) ok "${line#PASS }"; n=$((n + 1)) ;;
        *) bad "${line#FAIL }"; n=$((n + 1)) ;;
    esac
done <<< "$res"
[ "$n" -eq 7 ] || bad "expected 7 trim cases, got $n"

finish
