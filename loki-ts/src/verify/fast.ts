// `loki verify --fast`, the `loki_verify_fast` MCP tool and `loki edit --verify`: the checks that call no model and no network, so anyone
// with the same commit gets the same answer. One listing of the files (git's index), one pass over them, and a file whose content, path and
// rules have not changed is not read again. New file: it replaces a Python script, and no TypeScript file owned these rules.
import { estateUnchecked } from "../engine10/testmap.ts";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { producerFingerprint } from "../util/producer_fingerprint.ts";

export interface FastFinding {
  rule: string;
  path: string;
  line: number;
  message: string;
  severity: "high" | "medium";
}
export interface FastResult {
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
  findings: FastFinding[];
  files_scanned: number;
  files_unreadable?: number;
  /** Changed files no check here reads, one line per kind; they keep the verdict off PASS. */
  not_checked?: string[];
  files_from_cache: number;
  elapsed_ms: number;
  schema_version: 1;
  /** Always true: no model answer is admitted here. */
  exogenous: true;
}

const CODE_EXT: ReadonlySet<string> = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".rb", ".java", ".sh"]);
const TEST_FILE = /(^|\/)(test_[^/]+\.py|[^/]+\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs))$/;
/** Vendored and generated trees, left out even when git tracks them: nobody can act on a finding there. */
const EXCLUDED = /(^|\/)(node_modules|dist|build|vendor|\.venv|coverage|__pycache__)(\/|$)/;

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

// ---- made-up data shown as if it were real ----
const INLINE_COLLECTION = /(?:const|let|var)\s+(\w+)\s*=\s*\[\s*\{/gm;
const RENDER_MAP = /\{?\s*(\w+)\s*(?:\?\.)?\.map\s*\(/g;
const DATA_SOURCE = /\b(fetch|axios|useQuery|useSWR|supabase|prisma|createClient)\b/;
/** Names that are fixed content of a page, not a stand-in for a backend. */
const STATIC_NAME = /^(features?|benefits?|faqs?|steps?|tabs?|nav|navigation|menu|links?|routes?|columns?|options?|plans?|pricing|tiers?|testimonials?|stats?|socials?|icons?)$/i;

function mockRender(path: string, text: string): FastFinding[] {
  const declared = new Map<string, number>();
  for (const m of text.matchAll(INLINE_COLLECTION)) declared.set(m[1]!, lineAt(text, m.index));
  // A data source in the same file makes the array a likely fallback. A false stop on a correct build costs more than a missed warning.
  if (declared.size === 0 || DATA_SOURCE.test(text)) return [];
  const out: FastFinding[] = [];
  for (const m of text.matchAll(RENDER_MAP)) {
    const name = m[1]!;
    const line = declared.get(name);
    if (line === undefined || STATIC_NAME.test(name)) continue;
    out.push({ rule: "mock_render", path, line, message: `'${name}' is a hardcoded collection rendered directly; no data source found in this file`, severity: "high" });
  }
  return out;
}

// ---- tests that cannot fail ----
const SKIPPED = /\b(it|test|describe)\.(skip|todo)\s*\(|@(unittest\.)?skip\b/g;
const ASSERTS = /\b(expect|assert|should|chai|sinon\.assert)\b/;
const TEST_BLOCK = /\b(?:it|test)\s*\(\s*['"`]([^'"`]{1,120})['"`]/g;

function toothlessTest(path: string, text: string): FastFinding[] {
  const out: FastFinding[] = [];
  for (const m of text.matchAll(SKIPPED))
    out.push({ rule: "skipped_test", path, line: lineAt(text, m.index), message: "test is skipped; it cannot fail and cannot verify anything", severity: "medium" });
  // `re.test("abc")` (one argument) is a method call, not a test; `t.test("name", fn)` is a subtest
  const blocks = [...text.matchAll(TEST_BLOCK)].filter((m) => !(text[m.index - 1] === "." && /^\s*\)/.test(text.slice(m.index + m[0].length))));
  blocks.forEach((m, i) => {
    const body = text.slice(m.index + m[0].length, blocks[i + 1]?.index ?? text.length);
    if (ASSERTS.test(body)) return;
    out.push({ rule: "assertionless_test", path, line: lineAt(text, m.index), message: `test '${m[1]!.slice(0, 60)}' contains no assertion; it always passes`, severity: "high" });
  });
  return out;
}

// ---- which files ----
function git(args: string[], cwd: string): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20_000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout : null;
}
/** A -z listing: no name is put in quotes, so every file is found. Null when git failed. */
const names = (args: string[], cwd: string): string[] | null => git(args, cwd)?.split("\0").filter(Boolean) ?? null;

const scannable = (rel: string): boolean => CODE_EXT.has(extname(rel)) && !EXCLUDED.test(rel);

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name);
      if (e.isDirectory()) {
        if (!EXCLUDED.test(e.name) && !e.name.startsWith(".")) visit(at);
      }
      else if (scannable(relative(root, at))) out.push(relative(root, at));
    }
  };
  visit(root);
  return out;
}

/** The files to read: what changed against `diffBase`, else what git tracks, else (no repository) every file under the folder. */
/** Every name the change holds, before the filter for what this scan reads. */
let changedNames: string[] = [];
export function discover(root: string, diffBase = ""): string[] {
  changedNames = [];
  if (diffBase) {
    // The merge-base against the working tree, so committed, uncommitted and untracked work are all read; names start at `root`.
    // A git call that fails lists nothing, which is INCONCLUSIVE: never a pass, and never the whole folder in place of the change.
    const mergeBase = git(["merge-base", diffBase, "HEAD"], root)?.trim();
    const changed = mergeBase ? names(["diff", "--name-only", "--relative", "-z", mergeBase, "--"], root) : null;
    const untracked = changed ? names(["ls-files", "-z", "--others", "--exclude-standard"], root) : null;
    changedNames = changed && untracked ? [...new Set([...changed, ...untracked])] : [];
    return changedNames.filter(scannable);
  }
  const tracked = names(["ls-files", "-z"], root);
  return tracked?.length ? tracked.filter(scannable) : walk(root);
}

// ---- answers kept per file ----
// The key covers the rules, the path (it picks the rules) and the content, never a time. Anyone can work a key out, so an entry the agent
// under check wrote could hide a finding: each one carries a MAC under a secret of this user, kept outside every repository, and an entry
// whose MAC does not hold is read again. Without a secret nothing is kept.
const cacheDir = (): string => process.env["LOKI_FAST_VERIFY_CACHE_DIR"] || join(process.env["HOME"] || homedir(), ".loki", "cache", "fast-verify");

function privateDir(path: string): boolean {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
    return true;
  }
  catch {
    return false; // a folder this user cannot chmod is not theirs
  }
}

/** Written beside its place first, so no reader sees half a file. replace false: a file that is already there stays. */
function writePrivate(path: string, data: string | Buffer, replace: boolean): void {
  const tmp = join(dirname(path), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  }
  finally {
    rmSync(tmp, { force: true });
  }
}

function readSecret(path: string): Buffer | null {
  try {
    const st = statSync(path);
    if ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) return null; // a key others can read or write proves nothing
    const key = readFileSync(path);
    return key.length >= 32 ? key : null;
  }
  catch {
    return null;
  }
}

function cacheSecret(): Buffer | null {
  if (!privateDir(cacheDir())) return null;
  const path = join(cacheDir(), "key");
  const had = readSecret(path);
  if (had) return had;
  try {
    writePrivate(path, randomBytes(32), false);
  }
  catch {
    // another run made it first, or it cannot be made: the read below tells the two apart
  }
  return readSecret(path);
}

type Kept = Omit<FastFinding, "path">;
class Cache {
  hits = 0;
  private entries: Record<string, { findings?: unknown; mac?: unknown }> = {};
  private readonly secret = cacheSecret();
  private readonly producer = producerFingerprint();
  private readonly path: string;

  constructor(root: string) {
    this.path = join(cacheDir(), `${createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 16)}.json`);
    if (!this.secret) return;
    try {
      const blob = JSON.parse(readFileSync(this.path, "utf8")) as { producer?: unknown; entries?: unknown };
      if (blob.producer === this.producer && blob.entries && typeof blob.entries === "object") this.entries = blob.entries as typeof this.entries;
    }
    catch {
      // nothing kept yet, or not readable: every file is read
    }
  }

  key(rel: string, raw: Buffer): string {
    return createHash("sha256").update(`${this.producer}\0${rel}\0`).update(raw).digest("hex");
  }

  private mac(key: string, findings: unknown): string {
    return createHmac("sha256", this.secret!).update(JSON.stringify([this.producer, key, findings])).digest("hex");
  }

  get(key: string): Kept[] | null {
    const e = this.entries[key];
    if (!this.secret || !e || !Array.isArray(e.findings) || typeof e.mac !== "string") return null;
    const want = Buffer.from(this.mac(key, e.findings));
    const got = Buffer.from(e.mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    this.hits++;
    return e.findings as Kept[];
  }

  put(key: string, findings: Kept[]): void {
    if (this.secret) this.entries[key] = { findings, mac: this.mac(key, findings) };
  }

  save(): void {
    if (!this.secret) return;
    try {
      writePrivate(this.path, JSON.stringify({ producer: this.producer, entries: this.entries }), true);
    }
    catch {
      // answers that cannot be kept never change a verdict
    }
  }
}

export function verifyFast(folder = ".", diffBase = "", useCache = true): FastResult {
  const started = performance.now();
  const root = resolve(folder);
  const cache = useCache ? new Cache(root) : null;
  const findings: FastFinding[] = [];
  let scanned = 0, unreadable = 0;
  for (const rel of discover(root, diffBase)) {
    let raw: Buffer;
    try {
      raw = readFileSync(join(root, rel));
    }
    catch (e) {
      // a deleted file is nothing to read; any other file that cannot be read was not checked
      if (!["ENOENT", "EISDIR", "ENOTDIR"].includes((e as { code?: string }).code ?? "")) unreadable++;
      continue;
    }
    scanned++;
    const key = cache?.key(rel, raw) ?? "";
    const kept = cache?.get(key);
    if (kept) {
      findings.push(...kept.map((f) => ({ rule: f.rule, path: rel, line: f.line, message: f.message, severity: f.severity })));
      continue;
    }
    const text = raw.toString("utf8");
    const got = TEST_FILE.test(rel) ? toothlessTest(rel, text) : mockRender(rel, text);
    cache?.put(key, got.map(({ path: _path, ...f }) => f));
    findings.push(...got);
  }
  cache?.save();
  const unchecked = estateUnchecked(changedNames, root); // only a change has names here: a whole folder scan claims nothing about them
  const blocked = findings.some((f) => f.severity === "high");
  return {
    verdict: blocked ? "FAIL" : scanned && !unreadable && !unchecked.length ? "PASS" : "INCONCLUSIVE",
    findings,
    files_scanned: scanned,
    ...(unreadable ? { files_unreadable: unreadable } : {}),
    ...(unchecked.length ? { not_checked: unchecked } : {}),
    files_from_cache: cache?.hits ?? 0,
    elapsed_ms: Math.round((performance.now() - started) * 100) / 100,
    schema_version: 1,
    exogenous: true,
  };
}

export const FAST_EXIT = { PASS: 0, FAIL: 1, NO_ROOT: 2, INCONCLUSIVE: 3, USAGE: 64 } as const;
const USAGE = `usage: loki verify --fast [ROOT] [--path DIR] [--diff-base REF] [--no-cache] [--json] [-h|--help]
exit codes: 0 PASS, 1 FAIL, 2 root not found, 3 INCONCLUSIVE, 64 unknown option`;

/** The arguments of `loki verify` with --fast taken out. */
export function runVerifyFast(args: readonly string[]): number {
  let root = ".";
  let base = "";
  let useCache = true;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--diff-base" && i + 1 < args.length) base = args[++i]!;
    else if (a === "--path" && i + 1 < args.length) root = args[++i]!;
    else if (a === "-h" || a === "--help") {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    else if (a === "--no-cache") useCache = false;
    else if (a === "--json") json = true;
    else if (!a.startsWith("-")) root = a;
    else {
      process.stderr.write(`loki verify --fast: unknown option: ${a}\n`);
      return FAST_EXIT.USAGE;
    }
  }
  if (base.startsWith("-")) { // git would read it as an option, and --output=<file> writes that file
    process.stderr.write(`loki verify --fast: not a git ref: ${base}\n`);
    return FAST_EXIT.USAGE;
  }
  let folder = false;
  try {
    folder = statSync(root).isDirectory();
  }
  catch {
    // not there
  }
  if (!folder) {
    process.stderr.write(`loki verify --fast: root not found: ${root}\n`);
    return FAST_EXIT.NO_ROOT;
  }
  const r = verifyFast(root, base, useCache);
  if (json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  else {
    process.stdout.write(`${r.verdict} in ${r.elapsed_ms}ms (${r.files_scanned} files, ${r.files_from_cache} cached)\n`);
    if (r.files_unreadable) process.stdout.write(`  ${r.files_unreadable} file(s) could not be read, so they were not checked\n`);
    if (base && r.files_scanned === 0 && !r.files_unreadable) process.stdout.write(`  nothing was read: no changed file to scan against ${base}, or git could not compare with it\n`);
    for (const l of r.not_checked ?? []) process.stdout.write(`  ${l}\n`);
    for (const f of r.findings.slice(0, 20)) process.stdout.write(`  [${f.severity}] ${f.rule} ${f.path}:${f.line} - ${f.message}\n`);
    if (r.findings.length > 20) process.stdout.write(`  ... and ${r.findings.length - 20} more\n`);
  }
  return FAST_EXIT[r.verdict];
}
