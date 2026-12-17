// E-04: repo map for Intake (ENGINE.md section 3 "repomap.ts: file list + top level symbols, size-capped"). Deterministic, no LLM: `git ls-files` plus a best-effort regex scan (Python methods are Class.method). Caps files, bytes and symbols per file so a huge repo cannot blow up Intake's 15s/60s limit.
import { closeSync, openSync, readSync } from "node:fs";
import { safeGit } from "../util/safe_git.ts";
import { join } from "node:path"; import { excludedPaths } from "../project_model/linguist.ts"; import { NEW_LANG_EXT, langSymbols } from "../util/context_pack.ts";
export interface RepoMapEntry {
  path: string;
  symbols: string[]; // exported names, best effort
}
export interface RepoMap {
  files: string[];
  entries: RepoMapEntry[];
  truncated: boolean; // true when the file cap was hit
}
// LOKI_E10_REPOMAP_MAX_FILES overrides, default 2000; a set but invalid value notes on stderr
const maxFilesCap = (): number => {
  const raw = process.env.LOKI_E10_REPOMAP_MAX_FILES, n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  if (raw) process.stderr.write(`loki: ignoring invalid LOKI_E10_REPOMAP_MAX_FILES=${JSON.stringify(raw)}; using default 2000\n`);
  return 2000;
};
const MAX_SCAN_BYTES = 256_000; // per file, for symbol extraction only
const MAX_SYMBOLS = 300; // per file
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|kt|kts|cs|go|rs)$/; // L020: Java, Kotlin, C#, Go and Rust symbols come from util/context_pack.ts
const SYMBOL_RE = /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+([A-Za-z0-9_$]+)/gm;
const PY_SYMBOL_RE = /^(?:(?:async\s+)?def\s+(\w+)|class\s+(\w+))|^([ \t]+)(?:async\s+)?def\s+(\w+)/gm;
const noted = new Set<string>();
const insideWorkTree = (repoDir: string): boolean => { try { return safeGit(repoDir, ["rev-parse", "--is-inside-work-tree"], { timeout: 10_000 }).trim() === "true"; } catch { return false; } };
/** git ls-files -z (NUL separated, so a name with a newline or a quote survives), capped. Never throws. Outside a git repository: quietly empty. Inside one that git cannot list (output past the read limit, a timeout, a broken index): one note on stderr per folder and command and `failed: true`, so a caller never takes the empty list for a repository with no files. */
export function listRepoFiles(repoDir: string, maxFiles: number = maxFilesCap()): { files: string[]; truncated: boolean; failed?: true } {
  let out: string;
  try { out = safeGit(repoDir, ["ls-files", "-z"], { stdio: ["ignore", "pipe", "pipe"] }); } catch (e) {
    if (!insideWorkTree(repoDir)) return { files: [], truncated: false };
    if (!noted.has(`${repoDir}\0ls-files`) && (e as { code?: string }).code !== "ENOBUFS") { noted.add(`${repoDir}\0ls-files`); const x = e as { code?: string; stderr?: unknown; message?: string }; process.stderr.write(`loki: could not read the file list of ${repoDir} (${x.code ?? String(x.stderr || x.message || "git failed").trim().split("\n")[0]}); continuing without a repository map\n`); }
    return { files: [], truncated: false, failed: true };
  }
  let all = out.split("\0").filter((l) => l.length > 0); if (all.length > maxFiles) { const lg = excludedPaths(repoDir, all); const junk = (f: string): boolean => lg.has(f) || /(^|\/)(vendor|node_modules|dist|build|third_party)\//.test(f); all = [...all.filter((f) => !junk(f)), ...all.filter(junk)]; } // vendored, generated, documentation and build-dir files sort last
  return { files: all.slice(0, maxFiles), truncated: all.length > maxFiles };
}
function topLevelSymbols(absPath: string, re: RegExp): string[] {
  let text: string, fd = -1;
  try { const buf = Buffer.allocUnsafe(MAX_SCAN_BYTES); fd = openSync(absPath, "r"); text = buf.toString("utf8", 0, readSync(fd, buf, 0, MAX_SCAN_BYTES, 0)); } catch { return []; } finally { if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ } }
  const names: string[] = [];
  let cls = "", indent = "";
  for (const m of text.matchAll(re)) {
    if (names.length >= MAX_SYMBOLS) break;
    if (re !== PY_SYMBOL_RE) { if (m[1]) names.push(m[1]); continue; }
    if (m[1] || m[2]) { cls = m[2] ?? ""; indent = ""; names.push((m[1] ?? m[2])!); continue; }
    if (cls && (indent ||= m[3]!) === m[3]) names.push(`${cls}.${m[4]}`);
  }
  return names;
}
export function buildRepoMap(repoDir: string, maxFiles: number = maxFilesCap()): RepoMap {
  const { files, truncated, failed } = listRepoFiles(repoDir, maxFiles);
  if (failed) throw new Error("repository map not built: git could not list the files of this repository"); // the caches store only what this returns, so an empty map of a repository that has files is never stored
  const entries: RepoMapEntry[] = [];
  for (const rel of files) {
    if (!SOURCE_EXT.test(rel)) continue;
    const symbols = NEW_LANG_EXT.test(rel) ? langSymbols(join(repoDir, rel), MAX_SYMBOLS) : topLevelSymbols(join(repoDir, rel), rel.endsWith(".py") ? PY_SYMBOL_RE : SYMBOL_RE);
    if (symbols.length > 0) entries.push({ path: rel, symbols });
  }
  return { files, entries, truncated };
}
