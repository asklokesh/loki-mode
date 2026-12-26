#!/usr/bin/env bash
# No existing file owns the trim hook (loki-ts/src/runner/trim.ts): a trimmed Read, Grep or Bash result says what was left out, an untrimmed one is not rewritten.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cat > "$T/trim.ts" <<'TS'
const { trimToolOutput, createTrimHook, outputKeeper } = await import(process.env.TRIM_SRC!);
const { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, existsSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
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

// A shortened Bash result is kept whole in the run folder of a building session.
const W = process.env.W!, repo = `${W}/repo`, run = `${repo}/.loki/runs/r1`, dir = `${run}/output`; mkdirSync(run, { recursive: true });
const today = "[loki trimmed 140 of 300 lines; rerun with a narrower filter to see them]", ghp = "ghp_" + "a1B2".repeat(9), pw = "hunter2hunter2";
const stdout = many(300).map((l, i) => (i === 100 ? `token ${ghp}` : i === 101 ? `DB_PASSWORD=${pw}` : l)).join("\n") + "\n";
const env = (more = {}) => ({ LOKI_E10_RUN_DIR: run, LOKI_E10_STAGE: "implement", ...more });
const marker = async (e: Record<string, string>, more = {}): Promise<string> => { const r: any = await createTrimHook(outputKeeper?.(e) ?? null)({ tool_name: "Bash", tool_response: { stdout, stderr: "", ...more } }); return r.hookSpecificOutput.updatedToolOutput.stdout.split("\n")[40]; };
const m = await marker(env()), at = /are in (\S+): Read it with offset and limit/.exec(m)?.[1] ?? "", kept = at && existsSync(at) ? readFileSync(at, "utf8") : "";
check("a shortened Bash result is kept whole in the run folder and the notice names the file", at.startsWith(`${dir}/bash-`) && kept.split("\n").length === 301 && kept.includes("\nl150\n") && m.startsWith("[loki trimmed 140 of 300 lines; "));
check("secrets are masked in the kept file", kept !== "" && !kept.includes(ghp) && !kept.includes(pw) && kept.includes("[REDACTED"));
check("the kept file is 0600 in a 0700 folder", kept !== "" && (statSync(at).mode & 0o777) === 0o600 && (statSync(dir).mode & 0o777) === 0o700);
const before = kept === "" ? -1 : readdirSync(dir).length;
await createTrimHook(outputKeeper?.(env()) ?? null)({ tool_name: "Bash", tool_response: { stdout: many(200).join("\n"), stderr: "" } });
check("a result that is not shortened writes no file", before === 1 && readdirSync(dir).length === 1);
const others = [await marker(env({ LOKI_E10_STAGE: "prove" })), await marker(env({ LOKI_E10_BLIND_FOLDER: "/x" })), await marker({ LOKI_E10_STAGE: "fix" }), await marker(env(), { persistedOutputPath: "/x" })];
check("a session that is not building, one with no run folder, and output the agent already kept read as before", before === 1 && others.every((x) => x === today) && readdirSync(dir).length === 1);
const r2 = `${W}/r2`, r3 = `${W}/r3`; mkdirSync(r2); mkdirSync(r3); mkdirSync(`${W}/away`); writeFileSync(`${r2}/output`, ""); symlinkSync(`${W}/away`, `${r3}/output`);
const failed = [await marker(env({ LOKI_E10_RUN_DIR: r2 })), await marker(env({ LOKI_E10_RUN_DIR: r3 })), await marker(env({ LOKI_E10_RUN_DIR: `${W}/none` }))];
check("when the file cannot be written the notice reads as before", kept !== "" && failed.every((x) => x === today) && readdirSync(`${W}/away`).length === 0 && !existsSync(`${W}/none`));
// the commit stage's own drop list, on a repository that does not ignore .loki
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "base"); git("add", "-A", "--", ".");
const staged = git("diff", "--cached", "--name-only", "--no-renames").split("\n").filter(Boolean).map((f) => ({ st: "A", f }));
const { dropSet } = await import(process.env.TRIM_SRC!.replace("runner/trim.ts", "e10ext/commit_filter.ts"));
const drop = (dropSet(repo, staged) as { f: string }[]).map((d) => d.f);
check("the commit leaves the kept file out", staged.length === 1 && staged[0]!.f.startsWith(".loki/runs/r1/output/bash-") && drop.length === 1);
TS
mkdir -p "$T/w"
res="$(W="$T/w" TRIM_SRC="$ROOT/loki-ts/src/runner/trim.ts" bun "$T/trim.ts" 2>&1)" || bad "trim probe did not run: $res"
n=0
while IFS= read -r line; do
    case "$line" in
        "PASS "*) ok "${line#PASS }"; n=$((n + 1)) ;;
        *) bad "${line#FAIL }"; n=$((n + 1)) ;;
    esac
done <<< "$res"
[ "$n" -eq 14 ] || bad "expected 14 trim cases, got $n"

finish
