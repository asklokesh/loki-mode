// Hostile inputs are run, not read (#689). Four reviews read a sanitizer that let a script URL through when a tab sat inside the scheme word; none said so,
// and one run input shows it. So when a change adds or rewrites code whose job is to refuse or rewrite hostile input, the proof session is asked for a table
// of such inputs with the expected result, Loki runs the table, tries each hostile row again in the shapes a reader misses, and a reviewer may add rows.
// A row that fails is a failed check of its acceptance line, like any other. A change of this kind with no table is only disclosed: how often a table would
// have caught something has not been measured on stored changes (loki-ts/scripts/hostile-replay.ts counts how often such code is written at all).
// New file: proof_rerun.ts runs any proof and xreview.ts asks any reviewer; nothing owned what a hostile input is.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { withheldFile, withheldPath } from "../util/withheld.ts";
import { join } from "node:path";
import { safeGit } from "../util/safe_git.ts";
import { isTestSidePath } from "../util/test_file_text.ts";

/** Rows a reviewer asked for, in the run's folder; Loki hands the file to its own run of the proof script. */
export const HOSTILE_ROWS = "loki-hostile-rows.tsv";
export const HOSTILE_RULES = ["absent", "refused", "kept"] as const;
const MAX_ROWS = 20;

const NOUN = "(?:html|xml|sql|shell|css|markup|url|uri|href|link|path|file_?name|host|origin|redirect|upload|input|attr(?:ibute)?s?)";
/** Names and literals of code that refuses or rewrites input it does not trust. Wide on purpose: a hit only adds a request to the proof, never a hold. */
const FILTER_RE = new RegExp([
  "saniti[sz]", "purif(?:y|ier)", `(?:un)?escape_?${NOUN}`, `strip_?(?:tags?|scripts?|control|${NOUN})`, `(?:clean|scrub|filter|neutrali[sz]e)_?${NOUN}`,
  `is_?(?:safe|valid|allowed|trusted)_?${NOUN}`, `(?:validate|check|assert)_?(?:safe_?)?${NOUN}\\b`, "(?:allow|block|deny)(?:ed)?_?(?:list|tags|attrs|attributes|schemes|protocols|hosts|origins)",
].join("|"), "i");
const LITERAL_RE = /(?:java|vb)script\s*:|<\s*\/?script|(?:includes|startsWith|indexOf|contains|has)\(\s*["'`]\.\.|["'`]\.\.\/?["'`]\s+in\s/i;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|php|cs|swift|scala|ex|exs)$/;

/** The files of one unified diff whose added code refuses or rewrites hostile input; tests and prose never count. */
export function hostileFilesOf(diff: string): string[] {
  const hits = new Set<string>();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "").trim();
    else if (line.startsWith("+") && file && CODE_FILE.test(file) && !isTestSidePath(file) && !/^\+\s*(?:\/\/|\/?\*|#|import\b|from\b)/.test(line) && (FILTER_RE.test(line) || LITERAL_RE.test(line))) hits.add(file);
  }
  return [...hits].sort();
}
/** The same for a run's change; empty when it cannot be read. */
export function hostileFiles(repoDir: string, baseSha: string | undefined, head?: string): string[] {
  if (!baseSha) return [];
  try { return hostileFilesOf(safeGit(repoDir, ["diff", "--no-color", "--no-ext-diff", "-U0", baseSha, ...(head ? [head] : []), "--", ".", ":(exclude).loki"], { maxBuffer: 64 * 1024 * 1024 })); } catch { return []; }
}

const ROW_WORDS = "one row per line: a rule, a tab, a pattern, a tab, the input. Rules: `absent` (what the code gives back must not match the pattern, a grep -E pattern), `refused` (the code must refuse the input; write `-` as the pattern), `kept` (harmless input that must come through and match the pattern). Write a tab, newline or carriage return inside an input as \\t, \\n, \\r";
/** What the proof session is told when the change holds such code. */
export const hostileProofLine = (files: readonly string[]): string => `This change adds or rewrites code that refuses or rewrites input nobody can trust (${files.slice(0, 6).join(", ")}). Reading it does not show that it holds, so run hostile inputs through it. Write a table inside $LOKI_SCRATCH, ${ROW_WORDS}. Put in at least eight hostile inputs that a person attacking this code would try (split or mixed-case words, nested and doubled forms, encodings, missing or odd punctuation) and at least two harmless ones. Then call \`loki_hostile <item number> "hostile input: <what must hold>" <table file> <command>\` from loki-check.sh: the command reads one input on standard input, passes it to the changed function or endpoint itself, prints what that gives back, and exits with a code other than 0 when the input was refused. Take each expected result from what the issue asks for and from what is safe, never from what the code does now.`;
/** What the reviewer is told: the rows it may add, and that a hand-written filter beside an existing library is a defect. */
export const hostileReviewLine = (files: readonly string[]): string => `This change holds code that refuses or rewrites input nobody can trust (${files.slice(0, 6).join(", ")}). You cannot run it, and Loki can: for any input you suspect gets through, add a line \`HOSTILE ROW: <rule> :: <pattern> :: <input>\` after your reasons, at most ${MAX_ROWS}, and Loki runs it. The rules are \`absent\` (what the code gives back must not match the pattern) and \`refused\` (pattern \`-\`). Write a tab, newline or carriage return as \\t, \\n, \\r. If this repository already depends on a library for that format and the change matches the input by hand instead, that is a DEFECT.`;

const ROW_LINE = /^[\s>*_`-]*HOSTILE ROW\s*:\s*`?(absent|refused)\s*::\s*(.+?)\s*::\s*(.+?)`?\s*$/i;
export const isHostileRow = (line: string): boolean => /^[\s>*_`-]*HOSTILE ROW\s*:/i.test(line);
/** Whether grep -E, which the helper matches with, can read a pattern. */
const grepReads = (pattern: string): boolean => (spawnSync("grep", ["-Eiq", "--", pattern], { input: "", timeout: 5000 }).status ?? 2) <= 1;
/** The rows of a review reply as table lines. One that does not parse, carries a raw control character or has a pattern grep cannot read is left out. */
export function hostileRowsOf(reply: string): string[] {
  const rows = reply.split("\n").flatMap((l) => {
    const m = ROW_LINE.exec(l.replace(/\r$/, ""));
    return m && m[2]!.length <= 200 && m[3]!.length <= 2000 && !/[\x00-\x1f\x7f]/.test(m[2]! + m[3]!) && grepReads(m[2]!) ? [`${m[1]!.toLowerCase()}\t${m[2]!}\t${m[3]!}`] : [];
  });
  return [...new Set(rows)].slice(0, MAX_ROWS);
}
/** Keeps a reviewer's rows for Loki's next run of the proof. Returns how many are new. */
export function saveHostileRows(runDir: string, reply: string): number {
  const file = withheldFile(runDir, HOSTILE_ROWS);
  let had: string[] = [];
  try { had = readFileSync(file, "utf8").split("\n").filter(Boolean); } catch { /* none yet */ }
  const fresh = hostileRowsOf(reply).filter((r) => !had.includes(r)).slice(0, Math.max(0, 2 * MAX_ROWS - had.length));
  if (fresh.length) { try { writeFileSync(withheldPath(runDir, HOSTILE_ROWS), `${[...had, ...fresh].join("\n")}\n`, { mode: 0o600 }); } catch { return 0; } }
  return fresh.length;
}

/** The rows a reviewer asked for that Loki's own run left out: asked for after it began (`ran`: the rows it was given), or the script has several tables. */
export function unrunRows(runDir: string, ran: string, script: string): string[] {
  let rows: string[] = [];
  try { rows = readFileSync(withheldFile(runDir, HOSTILE_ROWS), "utf8").split("\n").filter(Boolean); } catch { /* none */ }
  const tables = script.split("\n").filter((l) => !/^\s*#/.test(l) && /loki_hostile\s/.test(l)).length;
  const given = new Set(tables > 1 ? [] : ran.split("\n"));
  return rows.filter((r) => !given.has(r));
}
/** The disclosure for a change of this kind when Loki ran no hostile input, or not all a reviewer asked for. `ran`: what each check of Loki's own run was for. */
export function hostileNote(files: readonly string[], ran: readonly string[], unrun: readonly string[] = []): string | null {
  if (files.length === 0) return null;
  if (ran.some((w) => /hostile input/i.test(w))) {
    if (unrun.length === 0) return null;
    return `hostile input: ${unrun.length} input${unrun.length === 1 ? "" : "s"} a reviewer asked for ${unrun.length === 1 ? "was" : "were"} not run (${unrun.slice(0, 3).map((r) => r.split("\t").slice(2).join(" ").slice(0, 80)).join("; ")}); try ${unrun.length === 1 ? "it" : "them"} by hand before you rely on this (disclosed, does not cap)`;
  }
  return `hostile input: ${files.slice(0, 5).join(", ")} ${files.length === 1 ? "refuses or rewrites" : "refuse or rewrite"} input nobody can trust, and no hostile input was run through ${files.length === 1 ? "it" : "them"}; try some by hand before you rely on it (disclosed, does not cap)`;
}

/** The function the proof script calls, part of loki-check.sh (proof_rerun.ts PROOF_HELPER_SH). bash 3.2, no jq. */
export const HOSTILE_HELPER_SH = `
# loki_hostile <item number> "<what is proved>" <table file> <command...>
#   Runs the command once for each row of the table, with the row's input on standard input. ${ROW_WORDS.replace(/`/g, "")}.
#   absent reads the output with control characters taken out, in any case. Each absent and refused row is also tried with a tab, a newline and a carriage
#   return inside its first long word, and in mixed case. Every row is one check. A table with no kept row fails: a command that drops everything would pass it.
#   So does a table with no absent or refused row (nothing hostile ran), and a line with any other rule; blank lines and lines starting with # are skipped.
#   A pattern grep cannot read fails its row. Inputs a reviewer asked for are run too, when the script calls loki_hostile on one line only: with more, nothing says which command they are for.
_lhv() {  # the shapes of one input: itself, then the ones a reader misses
  printf '%s\\n' "$2"
  [ "$1" = kept ] && return 0
  local c
  for c in t n r; do printf '%s\\n' "$2" | sed -E "s/([A-Za-z]{2})([A-Za-z]{2,})/\\\\1\\\\\\\\$c\\\\2/"; done
  printf '%s\\n' "$2" | awk '{ o = ""; k = 0; for (i = 1; i <= length($0); i++) { c = substr($0, i, 1); if (c == "\\\\") { o = o c substr($0, i + 1, 1); i++; continue } if (c ~ /[A-Za-z]/ && k++ % 2) c = toupper(c); o = o c } print o }'
}
loki_hostile() {
  local n="$1" what="$2" table="$3" rule pat input v out flat rc bad shown hostile=0 fails=0 kept=0 all vs
  shift 3
  what="\${what//|//}"
  local cmdline; cmdline="$(printf '%s ' "$@" | tr '\\n' ' ' | cut -c1-200)"; cmdline="\${cmdline//|/%7C}"
  all="$(mktemp "\${TMPDIR:-/tmp}/lph.XXXXXX")" || return 1
  { cat "$table"; echo; } > "$all" 2>/dev/null
  if [ "$(grep -v '^[[:space:]]*#' "$0" 2>/dev/null | grep -c 'loki_hostile[[:space:]]')" -le 1 ]; then cat "$(dirname "\${BASH_SOURCE[0]}")/${HOSTILE_ROWS}" >> "$all" 2>/dev/null; fi
  _lstep "start $n $(date +%s) $(printf '%s' "$what" | tr '\\n' ' ')"
  while IFS="$(printf '\\t')" read -r rule pat input <&3 || [ -n "$rule" ]; do
    case "$rule" in absent|refused|kept) ;; *)
      shown="\${rule#"\${rule%%[![:space:]]*}"}"
      case "$shown" in ''|'#'*) ;; *) fails=$((fails + 1)); shown="$(printf '%s' "$shown" | cut -c1-120)"; _lp FAILED "$n" "$what | exit 1 | cmd: $cmdline| unknown rule in the table (absent, refused or kept, then a tab): \${shown//|//}" ;; esac
      rule=""; continue ;; esac
    printf '' | grep -Eiq -- "$pat" 2>/dev/null; rc=$?
    bad=""; [ "$rc" -le 1 ] || bad="grep -E cannot read the pattern: $pat"
    if [ "$rule" = kept ]; then kept=1; else hostile=1; fi
    shown="$(printf '%s' "$input" | cut -c1-120)"; shown="\${shown//|//}"
    vs="$(_lhv "$rule" "$input")"
    while IFS= read -r v <&4; do
      [ -z "$bad" ] || break
      out="$(printf '%b' "$v" | "$@" 2>&1; exit "\${PIPESTATUS[1]}")"; rc=$?
      flat="$(printf '%s' "$out" | LC_ALL=C tr -d '\\000-\\037\\177')"
      if [ "$rc" = 126 ] || [ "$rc" = 127 ]; then bad="the command did not start (exit $rc)"
      elif [ "$rule" = refused ]; then [ "$rc" != 0 ] || bad="accepted: $v"
      elif [ "$rule" = kept ]; then { [ "$rc" = 0 ] && printf '%s' "$out" | grep -Eq -- "$pat"; } || bad="harmless input did not come through (exit $rc)"
      elif printf '%s' "$flat" | grep -Eiq -- "$pat"; then bad="got through: $v"; fi
      [ -z "$bad" ] || break
    done 4<<EOF
$vs
EOF
    if [ -z "$bad" ]; then _lp PROVED "$n" "$what, $rule: $shown | exit 0 | cmd: $cmdline| "
    else fails=$((fails + 1)); _lp FAILED "$n" "$what, $rule: $shown | exit 1 | cmd: $cmdline| \${bad//|//}"; fi
    rule=""
  done 3< "$all"
  rm -f "$all"
  _lstep "end $n $fails 0"
  if [ "$kept" = 0 ]; then _lp FAILED "$n" "$what | exit 1 | cmd: $cmdline| the table has no harmless row (kept), so a command that drops everything would pass it"; return 1; fi
  if [ "$hostile" = 0 ]; then _lp FAILED "$n" "$what | exit 1 | cmd: $cmdline| the table has no absent or refused row, so no hostile input ran"; return 1; fi
  [ "$fails" = 0 ]
}
`;
