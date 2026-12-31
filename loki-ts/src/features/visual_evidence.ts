// D62-VIS: visual evidence for PRs, on by default (LOKI_VISUAL_EVIDENCE=0 turns it off). Screenshots of changed pages (Loki's own browser road, util/own_browser.ts)
// or an HTTP transcript for API repos. Capture never throws and never fails a run: a skip is recorded.
// Each screenshot's sha256 goes into receipt.evidence_screens; `loki verify` rechecks it when present.
// R2: with @playwright/test installed, each screenshotted page also gets a short video beside its screenshot (LOKI_VISUAL_VIDEO=0 opts out; the trace stays).
import { execFile, spawn } from "node:child_process";
import { isMultiRoot, loadProjectApi } from "../project_model/resolve.ts";
import { findBrowser, NO_BROWSER, visit, type OwnBrowser, type PageReading } from "../util/own_browser.ts";
import { quoteSafe } from "../engine10/hold_labels.ts";
import { changedPages } from "./page_routes.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { filesAtRef } from "../e10ext/knowledge_facts.ts";
import { OWNER_ENV, lostSight, stillRunning, stopMarked, watchStarted, type Started } from "../runner/worker_proc.ts";
import { maskExact } from "../ship/secrets.ts";
import { secretShapedName } from "../util/credential_env.ts";
import { maskOutbound } from "../util/redact.ts";
import { resolveBase } from "../util/base_guard.ts";
import { inContainer, runOwnerAlive } from "../util/run_pid.ts";
import { safeGit } from "../util/safe_git.ts";
import { yamlKey } from "../util/yaml_key.ts";

export interface EvidenceScreen { path: string; sha256: string } // path is relative to the run dir
export interface EvidenceResult { screens: EvidenceScreen[]; http: boolean; skipped: string | null; e2eSkipped?: string | null; pages?: PageLook[] }
/** What no text read from a page may show: the values of the .env files the version holds, and those of the environment the app gets, that are named or look like a secret. */
export function pageSecrets(tree: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}, random = (v: string): boolean => /^(?=.*\d)(?=.*[A-Za-z])[^\s/]{16,}$/.test(v), add = (k: string, v: string): void => { if (v.length >= 4 && (secretShapedName(k, v) || random(v))) out[k in out && out[k] !== v ? `${k}_${Object.keys(out).length}` : k] = v; };
  let files: string[] = []; try { files = safeGit(tree, ["ls-files", "-z", "--", ":(glob)**/.env*", ":(glob)**/*.env"]).split("\0").filter(Boolean); } catch { /* no git here: the environment is what there is */ }
  for (const f of files) { try { for (const l of readFileSync(join(tree, f), "utf8").split(/\r?\n/)) { const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(l); if (m) add(m[1]!, m[2]!.replace(/^(["'`])(.*?)\1.*$/, "$2").replace(/\s+#.*$/, "")); } } catch { /* not readable */ } }
  for (const [k, v] of Object.entries(env)) if (v && secretShapedName(k, v)) add(k, v);
  return out;
}
/** Whether a value is made of words a person writes, up to four digits aside ("changeme-please", "password123"): each of its words has vowels and no long run of consonants. */
function madeOfWords(v: string): boolean {
  let rest = 0; for (const w of v.match(/[A-Z]?[a-z]+|[A-Z]+|\d/g) ?? []) if (!/[aeiouy]/i.test(w) || /[^aeiouy]{4}|[aeiouy]{4}/i.test(w) || w.length < 2) rest += w.length;
  return rest <= 4;
}
const WORD = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/; // letters only: on a page that is a word, not a part of a value made of words
const PART = 6; // a page can show a value cut short: this many of its characters in a row are taken for a part of it
/** One text of a page without those values: whole or encoded (maskExact), any part of one (of a value made of words, a part that is more than a word), and every token known by its shape, also cut. */
export const maskText = (text: string, secrets: Record<string, string>): string => maskOutbound(maskValues(text, secrets));
/** Whether a page's text holds anything maskText takes out, also a value that stands in pieces, or in capitals. */
export function holdsMasked(text: string, secrets: Record<string, string>): boolean {
  if (maskText(text, secrets) !== text) return true;
  const flat = (t: string): string => t.replace(/\s+/g, "").toLowerCase(), t = flat(text), low = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.length >= 12 || !madeOfWords(v)).map(([k, v]) => [k, flat(v)]));
  return maskValues(t, low, secrets) !== t;
}
function maskValues(text: string, secrets: Record<string, string>, asWritten = secrets): string {
  let t = maskExact(text, secrets);
  for (const [name, v] of Object.entries(secrets)) {
    if (v.length < PART) continue;
    const words = madeOfWords(asWritten[name]!);
    for (let i = 0; i + PART <= t.length; i++) {
      if (!v.includes(t.slice(i, i + PART))) continue;
      let n = PART; while (i + n < t.length && v.includes(t.slice(i, i + n + 1))) n++;
      if (words && WORD.test(t.slice(i, i + n))) { i += n - 1; continue; }
      t = `${t.slice(0, i)}[${name}]${t.slice(i + n)}`; i += name.length + 1;
    }
  }
  return t;
}
/** Every text of a reading, masked. It runs where a page is read, before anything is kept or compared. */
export const maskPage = (r: PageReading, secrets: Record<string, string> = {}): PageReading => {
  const all = (x: unknown): unknown => (typeof x === "string" ? maskText(x, secrets) : Array.isArray(x) ? x.map(all) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, all(v)])) : x);
  return all(r) as PageReading;
};
/** Why there is no picture of such a page. */
export const MASKED = "the text of the page held something Loki masks, such as a key or a token";
/** What one address showed. null: the browser gave no reading in the time a page gets. */
export interface PageLook { route: string; reading: PageReading | null; again?: PageReading | null; why?: string; masked?: true /* the page held a text Loki masks, on this version or the other: no picture of it is kept */ } // why: the reason a reading is null. again: the same address opened a second time, after all the others, in the same start; absent when the first reading of the change shows nothing to confirm

export const visualEvidenceEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_VISUAL_EVIDENCE"] !== "0"; // D70: on unless set to 0
/** LOKI_VISUAL_GATE=1 (opt-in): a visual evidence capture failure is recorded in the receipt and fails `loki verify`. */
export const visualGateEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_VISUAL_GATE"] === "1";
/** R2: a short Playwright video per screenshotted page, on unless LOKI_VISUAL_VIDEO=0. */
export const visualVideoEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_VISUAL_VIDEO"] !== "0";
/** What an evidence file is, by extension, so a verify message names it right. */
export const evidenceKind = (p: string): "video" | "trace" | "screenshot" => (/\.webm$/.test(p) ? "video" : /\.zip$/.test(p) ? "trace" : "screenshot");
const PAGE_RE = /^(?:.*\/)?(?:app|pages|src|public)\/.*\.(?:html|jsx|tsx|vue|svelte)$/;
export const isPageFile = (p: string): boolean => PAGE_RE.test(p) && !/\.(?:tests?|spec|stories)\.\w+$/i.test(p); // a test or a story of a page is no page of the app
/** Best-effort route for a changed page file (Next, Nuxt, SvelteKit and plain html layouts). */
export function routeFor(file: string): string {
  let r = file.replace(/^(?:.*?\/)?(?:app|pages|src|public)\//, "").replace(/^(?:routes|pages)\//, "");
  r = r.replace(/\.(?:html|jsx|tsx|vue|svelte)$/, "").replace(/\/?(?:page|index|\+page)$/, "");
  return `/${r}`.replace(/\/+/g, "/");
}
export const screenName = (route: string): string => (route === "/" ? "index" : route.slice(1).replace(/[^A-Za-z0-9._-]+/g, "_")) || "index";

export const sha256File = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");
/** Hash files (paths relative to runDir) into the receipt shape; unreadable files are dropped. */
export function hashScreens(runDir: string, rels: string[]): EvidenceScreen[] {
  const out: EvidenceScreen[] = [];
  for (const rel of rels) { try { out.push({ path: rel, sha256: sha256File(join(runDir, rel)) }); } catch { /* skipped */ } }
  return out;
}
/** Verify side: null when every recorded screen still hashes to its recorded value, else a clear message. */
export function checkScreens(runDir: string, screens: unknown): string | null {
  if (!Array.isArray(screens)) return "evidence_screens is not a list";
  for (const s of screens as { path?: unknown; sha256?: unknown }[]) {
    if (typeof s?.path !== "string" || typeof s.sha256 !== "string") return "evidence_screens entry is malformed";
    const k = evidenceKind(s.path);
    if (isAbsolute(s.path) || normalize(s.path).startsWith("..")) return `evidence ${k} path escapes the evidence dir: ${s.path}`;
    const file = join(runDir, s.path);
    let cur = runDir;
    for (const seg of normalize(s.path).split(sep)) { cur = join(cur, seg); if (isSymlink(cur)) return `evidence ${k} path is a symlink: ${s.path}`; }
    if (!existsSync(file)) return `evidence ${k} is missing: ${s.path}`;
    if (!isRegularFile(file)) return `evidence ${k} is not a regular file: ${s.path}`;
    let digest: string;
    try { digest = sha256File(file); } catch { return `evidence ${k} is not readable as a regular file: ${s.path}`; }
    if (digest !== s.sha256) return `evidence ${k} was altered: ${s.path}`;
  }
  return null;
}
export function pickScript(pkg: Record<string, unknown>): string | null {
  const s = (pkg["scripts"] ?? {}) as Record<string, string>;
  return ["dev", "preview", "start"].find((k) => typeof s[k] === "string") ?? null;
}
/** True when the repo manifest has a dev, preview or start script; never throws. */
export const hasPickableScript = (repoDir: string): boolean => {
  try { const p = join(repoDir, "package.json"); return existsSync(p) && pickScript(JSON.parse(readFileSync(p, "utf8"))) !== null; } catch { return false; }
};
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as { port: number }).port; srv.close(() => res(p)); });
  });
}
/** The addresses the started command's own processes listen on. Empty when this computer cannot say. */
const groupAddresses = (pgid: number, signal: AbortSignal, ms: number): Promise<string[]> => new Promise((res) => {
  execFile("lsof", ["-nP", "-a", "-g", String(pgid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { signal, timeout: Math.max(1, ms), killSignal: "SIGKILL" }, (e, out) => res(e ? [] : [...new Set([...String(out ?? "").matchAll(/^n(.+):(\d+)$/gm)].map((m) => `http://${m[1] === "*" ? "127.0.0.1" : m[1]}:${m[2]}`))]));
});
/** The address the app answers on: the port it was given, else the one it chose itself, when that one gives a page. A command that ended ends the wait.
 *  failing: an app that still answers 500 and up when the time is over counts as up, so its pages can be read. */
async function waitUp(url: string, child: ReturnType<typeof spawn>, ms: number, signal?: AbortSignal, failing = false): Promise<string | null> {
  const end = Date.now() + ms;
  const stop = new AbortController(), done = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  let sick: string | null = null, ownAt = Date.now() + 1000, addresses: string[] = [];
  const ask = (u: string): Promise<Response> => fetch(u, { headers: { accept: "text/html,*/*" }, signal: AbortSignal.any([done, AbortSignal.timeout(Math.max(1, Math.min(2000, end - Date.now())))]) });
  try {
    while (Date.now() < end && !done.aborted) {
      try { if ((await ask(url)).status < 500) return url; sick = url; } catch { /* not up yet */ }
      if (done.aborted || (child.exitCode !== null && !(child.pid && groupAlive(child.pid)))) return null;
      // A slow listing of other ports must not block the port we gave the app. Only one listing at a time.
      if (!sick && child.pid && Date.now() >= ownAt) {
        ownAt = Infinity;
        void groupAddresses(child.pid, done, end - Date.now()).catch(() => []).then((found) => { addresses = found; ownAt = Date.now() + 1000; });
      }
      if (!sick) for (const own of addresses.splice(0)) {
        if (done.aborted || Date.now() >= end) break;
        try { const r = await ask(own); if (r.status < 500 && /html/.test(r.headers.get("content-type") ?? "")) return own; } catch { /* not a page */ }
      }
      await new Promise((r) => setTimeout(r, Math.max(1, Math.min(250, end - Date.now()))));
    }
    return failing && !done.aborted ? sick : null;
  } finally { stop.abort(); }
}
const playwrightBin = (repoDir: string): string | null => {
  const bin = join(repoDir, "node_modules", ".bin", "playwright");
  return existsSync(bin) ? bin : null;
};
function openapiPaths(repoDir: string): string[] {
  for (const f of ["openapi.json", "openapi.yaml", "openapi.yml", "swagger.json"]) {
    const p = join(repoDir, f);
    if (!existsSync(p)) continue;
    try {
      const txt = readFileSync(p, "utf8");
      const paths = f.endsWith(".json") ? Object.keys((JSON.parse(txt).paths ?? {}) as object) : [...txt.matchAll(/^ {2}(\/[^\s:]*):\s*$/gm)].map((m) => m[1]!);
      return paths.filter((x) => !x.includes("{")).slice(0, 10);
    } catch { return []; }
  }
  return [];
}
/** Playwright test library resolvable in the repo (never downloaded). */
export const playwrightTestPkg = (repoDir: string): string | null => {
  const d = join(repoDir, "node_modules", "@playwright", "test");
  return existsSync(join(d, "package.json")) ? d : null;
};
/** Spec source: one test per page, each saving its own short video to the path given (shots are [route, absolute .webm]); the config sets use.video and use.trace. Everything is JSON-encoded, never interpolated raw. */
export const e2eSpecSource = (pkgDir: string, base: string, shots: [string, string][]): string =>
  `const { test } = require(${JSON.stringify(pkgDir)});\nfor (const [r, out] of ${JSON.stringify(shots)}) {\n  test("loki e2e " + r, async ({ page }) => {\n    await page.goto(${JSON.stringify(base)} + r); await page.waitForLoadState("load"); await page.waitForTimeout(500);\n    const v = page.video(); if (v) { await page.close(); try { await Promise.race([v.saveAs(out), new Promise((r) => setTimeout(r, 5000))]); } catch { /* no video for this page */ } }\n  });\n}\n`;
export const e2eConfigSource = (video: boolean): string =>
  `module.exports = { testDir: ".", testMatch: "walk.spec.cjs", outputDir: "./out", reporter: "null", workers: 1, use: { video: ${JSON.stringify(video ? "on" : "off")}, trace: "on" } };\n`;
/** Run-dir relative video path per route, beside its screenshot (<relDir>/<screenName>.webm). */
export const videoRels = (relDir: string, routes: string[]): string[] => routes.map((r) => join(relDir, `${screenName(r)}.webm`));
/** The NOT PROVEN line for an e2e media skip; the video-on text is the one shipped since 10.7. */
export const e2eSkipNote = (video: boolean, why: string): string => `playwright e2e ${video ? "video and trace" : "trace"} skipped: ${why}`;
/** Which e2e files go into the receipt. saved: per-page videos that exist; outFiles: run-dir relative files under e2e/out. With no saved page video, the runner's own
 *  out/ copies are kept (the shipped walkthrough behavior), so the worst case equals the pre-R2 capture. */
export function e2eRels(video: boolean, saved: string[], outFiles: string[]): { rels: string[]; skipped: string | null } {
  const zips = outFiles.filter((f) => /\.zip$/.test(f)), vids = !video ? [] : saved.length > 0 ? saved : outFiles.filter((f) => /\.webm$/.test(f));
  const rels = [...vids, ...zips];
  if (rels.length === 0) return { rels, skipped: e2eSkipNote(video, `no ${video ? "video or trace" : "trace"} was produced`) };
  return { rels, skipped: video && vids.length === 0 ? "playwright e2e video skipped: no video was produced" : null };
}
/** Record a short video per page (beside its screenshot) and a trace. Never throws. rels are run-dir relative. A skip is a clear one-line reason. */
async function recordE2eMedia(dirs: string[], runDir: string, relDir: string, base: string, routes: string[], ms: number, signal: AbortSignal | undefined, video: boolean): Promise<{ rels: string[]; skipped: string | null }> {
  const home = dirs.find((d) => playwrightBin(d) !== null && playwrightTestPkg(d) !== null); // app dir first, then the repo root (hoisted node_modules); the CLI and the library from one install
  const pw = home ? playwrightBin(home) : null, pkg = home ? playwrightTestPkg(home) : null;
  if (!pw || !pkg) return { rels: [], skipped: e2eSkipNote(video, "@playwright/test is not installed in the repo") };
  try {
    const dir = join(runDir, relDir, "e2e"), vids = videoRels(relDir, routes);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "walk.spec.cjs"), e2eSpecSource(pkg, base, routes.map((r, i) => [r, join(runDir, vids[i]!)])));
    writeFileSync(join(dir, "playwright.config.cjs"), e2eConfigSource(video));
    if (!(await shoot(pw, ["test", "--config", join(dir, "playwright.config.cjs")], dirs[0]!, ms, signal))) return { rels: [], skipped: e2eSkipNote(video, "the run failed or timed out") };
    const saved = video ? vids.filter((v) => !isSymlink(join(runDir, v)) && isRegularFile(join(runDir, v))) : [], outFiles: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && /\.(webm|zip)$/.test(e.name)) outFiles.push(join(relDir, "e2e", relative(dir, full)));
      }
    };
    if (existsSync(join(dir, "out"))) walk(join(dir, "out"));
    return e2eRels(video, saved, outFiles);
  } catch (e) { return { rels: [], skipped: e2eSkipNote(video, String((e as Error)?.message ?? e).slice(0, 120)) }; }
}
export interface CaptureOpts { budgetMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onServer?: (pgid: number) => void; beforeStop?: () => void /* right before the app is stopped, while all it started still has its parent */; modelDir?: string; linked?: boolean; routes?: readonly string[]; also?: string[]; confirm?: boolean } // onServer: the dev server's own process group, so a supervisor can reap it on a hard kill. modelDir: the folder whose Project Model says how the app starts, when repoDir is a copy of it. linked: the copy's packages are links into that folder (openCopy). routes: the pages to open, when the caller knows them. also: addresses that are read without a picture. confirm: only a page that shows something wrong is read a second time
/** Copies a folder so that the two share nothing a write can reach: blocks shared until one side writes, or a plain copy where macOS cannot share them. False where this disk cannot. */
const cloneDir = (from: string, to: string, signal?: AbortSignal): Promise<boolean> => new Promise((res) => {
  execFile("cp", process.platform === "darwin" ? ["-cR", from, to] : ["-a", "--reflink=always", from, to], { signal }, (e) => { if (e) rmSync(to, { recursive: true, force: true }); res(!e); });
});
/** A packages folder of links, for a disk with no such copy: emptying it takes away links only. Hidden entries (a tool's cache) are left out; a member of the
 *  workspace keeps its own relative link, so it is the copy's. */
function linkDir(from: string, to: string): void {
  mkdirSync(to);
  for (const n of readdirSync(from)) {
    const own = join(from, n), at = join(to, n);
    if (n === ".bin" || n.startsWith("@")) { linkDir(own, at); continue; }
    if (n.startsWith(".")) continue;
    const text = isSymlink(own) ? readlinkSync(own) : "", member = text !== "" && !isAbsolute(text) && !resolve(from, text).split(sep).includes("node_modules");
    symlinkSync(member ? text : own, at);
  }
}
/** One version of the project in a folder of its own, for its app to run in: `ref`, with the files of `tree` when one is given. It is a repository by itself that only reads
 *  the objects of the person's, and it has its own packages, so nothing the app or its scripts do there (an install, a clean, a hook setup) reaches the person's
 *  folder. Files git ignores are not in it. Throws when git cannot make it. linked: the packages are links, because this disk cannot copy without the full cost. */
export async function openCopy(repoDir: string, dir: string, ref: string, tree: string | null = null, signal?: AbortSignal, clone = cloneDir): Promise<{ linked: boolean }> {
  dropCopy(dir);
  mkdirSync(dir, { recursive: true });
  const ask = (a: string[]): string => safeGit(repoDir, a).trim(), sha = ask(["rev-parse", "--verify", `${ref}^{commit}`]);
  safeGit(dir, ["init", "-q", "--template=", `--object-format=${ask(["rev-parse", "--show-object-format"])}`]);
  mkdirSync(join(dir, ".git", "objects", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "objects", "info", "alternates"), `${resolve(repoDir, ask(["rev-parse", "--git-path", "objects"]))}\n`);
  safeGit(dir, ["update-ref", "--no-deref", "HEAD", sha]);
  safeGit(dir, ["read-tree", "--reset", "-u", tree ?? sha]);
  let linked = false;
  for (const f of new Set(["package.json", ...safeGit(dir, ["ls-files", "-z", "--", "package.json", "**/package.json"]).split("\0").filter(Boolean)])) {
    const own = join(repoDir, dirname(f), "node_modules"), at = join(dir, dirname(f), "node_modules");
    if (signal?.aborted || !existsSync(own) || existsSync(at) || !existsSync(dirname(at))) continue;
    const from = realpathSync(own); // a run's worktree can have the person's packages linked in; the link itself is never copied
    if (!(await clone(from, at, signal)) && !signal?.aborted) { linkDir(from, at); linked = true; }
  }
  return { linked };
}
export const NO_COPY = "no copy of the project could be made";
export const dropCopy = (dir: string): void => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the next copy at this place tries again */ } };
const CHANGES_PACKAGES = /(?:^|[\s;&|()"'`:/])(?:i|ci|install|add|update|upgrade|link|dedupe|prune|clean\w*|rm|rmdir|rimraf|del|unlink|generate|patch[\w-]*)(?=$|[\s;&|()"'`:])/i;
/** What a start command runs, read from the manifest: the script with its pre and post scripts, every script it names, and the shell files it names. */
function startText(dir: string, start: { script: string } | { cmd: string }): string {
  let scripts: Record<string, unknown> = {};
  try { scripts = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* no manifest here */ }
  const seen = new Set<string>(), out: string[] = [];
  const read = (text: string): void => {
    out.push(text);
    for (const w of text.split(/[\s;&|()"'`]+/)) {
      if (Object.hasOwn(scripts, w)) follow(w);
      else if (/\.(?:ba|z)?sh$/.test(w) && !seen.has(w)) { seen.add(w); try { out.push(readFileSync(join(dir, w), "utf8")); } catch { /* not a file of this folder */ } }
    }
  };
  const follow = (name: string): void => { for (const n of [`pre${name}`, name, `post${name}`]) if (typeof scripts[n] === "string" && !seen.has(n)) { seen.add(n); read(scripts[n] as string); } };
  if ("script" in start) follow(start.script); else read(start.cmd);
  return out.join("\n");
}
/** The environment of an app that runs in a copy: without what a package manager or git left about the folder Loki itself was started from. */
const copyEnv = (env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^(?:npm_(?:package|lifecycle|command|config_local_prefix)|INIT_CWD$|PROJECT_CWD$|OLDPWD$|GIT_)/i.test(k))), PWD: cwd });
const DEFAULT_BUDGET_MS = 25_000; // well under the 60s seal stage limit
const MAX_ROUTES = 5;
/** Async run of the repository's own tool (the video) with a hard timeout and kill; resolves true on exit 0. Honors the abort signal. */
function shoot(pw: string, args: string[], cwd: string, ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((res) => {
    if (ms <= 0 || signal?.aborted) return res(false);
    const c = spawn(pw, args, { cwd, env: { ...process.env }, stdio: "ignore" });
    const done = (ok: boolean): void => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); res(ok); };
    const kill = (): void => { try { c.kill("SIGKILL"); } catch { /* gone */ } };
    const t = setTimeout(() => { kill(); done(false); }, ms);
    const onAbort = (): void => { kill(); done(false); };
    signal?.addEventListener("abort", onAbort);
    c.on("error", () => done(false));
    c.on("exit", (code) => done(code === 0));
  });
}
const isSymlink = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const isRegularFile = (p: string): boolean => { try { return lstatSync(p).isFile(); } catch { return false; } };
const groupAlive = (pid: number): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const SHUTDOWN_GRACE_MS = 2000;
/** SIGTERM the recorded process group, wait a bounded grace, then SIGKILL it if any member survives. Never throws. */
async function stopServer(c: ReturnType<typeof spawn> | null, graceMs: number, signal?: AbortSignal): Promise<void> {
  const pid = c?.pid;
  if (!c || !pid) return;
  try { process.kill(-pid, "SIGTERM"); } catch { try { c.kill("SIGTERM"); } catch { /* already gone */ } }
  const until = Date.now() + Math.max(0, graceMs);
  while (groupAlive(pid) && !signal?.aborted && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  if (groupAlive(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { try { c.kill("SIGKILL"); } catch { /* gone */ } } }
  for (let i = 0; i < 10 && groupAlive(pid); i++) await new Promise((r) => setTimeout(r, 50)); // let the kernel reap
}
/** Skip reason for a monorepo with no root manifest: subs have a package.json, lacking are those without a dev, preview or start script. */
function noRootReason(subs: string[], lacking: string[]): string {
  const list = (xs: string[]): string => xs.map((d) => `${d}/`).join(" or ");
  if (subs.length === 0) return "no package.json";
  if (lacking.length === subs.length) return `no dev, preview or start script in ${list(lacking)} (no root package.json)`;
  if (lacking.length === 0) return `no root package.json (${list(subs)} have a dev, preview or start script but no UI boot was resolved)`;
  return `no root package.json; no dev, preview or start script in ${list(lacking)} (${list(subs.filter((d) => !lacking.includes(d)))} has one)`;
}
/** The app gave no page here: no connection, "not there" or a fault of its own. 401 and 403 are answers an app chooses. */
export const notOpened = (r: PageReading): boolean => !r.opened || r.status === 404 || (r.status ?? 0) >= 500;
/** What one look at both versions left (integrations/before_after.ts writes it), for every later step that shows the same pages. */
export interface PageSide { screens: EvidenceScreen[]; pages: PageLook[]; why: string | null; e2e: string | null }
export interface KeptLook { schema: "loki.look/1"; base: string; tree: string; routes: string[]; before: PageSide; after: PageSide; found?: { route: string; keys: string[]; text: string }[]; not_looked_at?: string[]; line?: string; left?: string[] /* what the app started and Loki did not end */; answers?: { method: string; path: string; before: { status: number; body: string } | null; after: { status: number; body: string } | null }[] }
export const LOOK_FILE = join("before_after", "look.json");
export function readLook(runDir: string): KeptLook | null {
  try { const k = JSON.parse(readFileSync(join(runDir, LOOK_FILE), "utf8")) as KeptLook; return k.schema === "loki.look/1" ? k : null; } catch { return null; }
}
/** The files of two trees are the same, .loki aside: a commit in between does not make a look an old one. */
export function sameFiles(repoDir: string, a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  try { return a === b || safeGit(repoDir, ["diff", "--name-only", a, b, "--", ".", ":(exclude).loki"]).trim() === ""; } catch { return false; }
}
/** Why the app was not started for pictures: one line, with the one setting that allows it. */
export const NOT_ALLOWED = "the app was not started, so no page was looked at: verify.start_app: true in loki.yaml on the default branch allows it";
/** The branch a pull request goes into, as intake recorded it for a run that works on the pull request's own branch (`loki address`), or undefined. */
export const settingsTarget = (intake: Record<string, unknown> | undefined): string | undefined => { const m = intake?.["merge_source"] as { target_sha?: unknown } | undefined; return m ? String(m.target_sha ?? "") : undefined; };
/** A start script runs with the person's rights and can write anywhere, so Loki starts the app only inside a container or when loki.yaml says
 *  verify.start_app: true where the run's base commit and the default branch meet. The base commit alone can be a pull request's own. When the two are not known to
 *  meet (a clone of depth 1, a default branch this clone does not have) nothing is allowed. A local main or master counts only in a repository with no remote.
 *  `target`: the commit of the branch a pull request goes into, which then stands for the default branch. */
export function mayStartApp(repoDir: string, baseSha: string | null | undefined, env: NodeJS.ProcessEnv = process.env, target?: string): boolean {
  if (inContainer(env)) return true;
  if (!baseSha || !/^[0-9a-f]{7,64}$/i.test(baseSha)) return false;
  const git = (...a: string[]): string | null => { try { return safeGit(repoDir, a, { stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const main = target === undefined ? resolveBase(repoDir, "", false) : null, known = target !== undefined ? (/^[0-9a-f]{7,64}$/i.test(target) ? target : null) : main && (main.source === "remote-default" || git("remote") === "") ? git("rev-parse", "--verify", "-q", `${main.ref}^{commit}`) : null;
  const at = known ? git("merge-base", baseSha, known) : null;
  if (!at) return false;
  const files = filesAtRef(repoDir, at, ["loki.yaml", "loki.yml"]), said = ["loki.yaml", "loki.yml"].flatMap((n) => files.filter((f) => f.path === n)).map((f) => yamlKey(f.text, "verify", "start_app")).find((v) => v !== null);
  return /^(true|yes|on)$/i.test(said ?? "");
}
/** How the app of this folder starts and what there is to see of the change, or the reason why nothing is started. Starts nothing. */
function startOf(repoDir: string, changed: string[], opts: Pick<CaptureOpts, "env" | "modelDir" | "routes">): string | { boot: { cwd: string; cmd: string } | null; appDir: string; script: string | null; pages: readonly string[]; apiPaths: string[]; browser: OwnBrowser | null } {
  if (!visualEvidenceEnabled(opts.env)) return "LOKI_VISUAL_EVIDENCE is 0";
  // FC-01: with a multi-root Project Model the UI boots with the model's own command in the UI package's directory.
  const api = loadProjectApi(opts.modelDir ?? repoDir), boot = isMultiRoot(api) ? api.uiBoot()?.boot ?? null : null;
  const appDir = boot ? join(repoDir, boot.cwd) : repoDir;
  const pkgPath = join(appDir, "package.json");
  let script: string | null = null;
  if (!boot) {
    if (!existsSync(pkgPath)) { // monorepo without a root manifest: name the packages checked
      const subs = ["backend", "frontend"].filter((d) => existsSync(join(repoDir, d, "package.json")));
      const has = (d: string): boolean => { try { return pickScript(JSON.parse(readFileSync(join(repoDir, d, "package.json"), "utf8"))) !== null; } catch { return false; } };
      return noRootReason(subs, subs.filter((d) => !has(d)));
    }
    script = pickScript(JSON.parse(readFileSync(pkgPath, "utf8")));
    if (!script) return "no dev, preview or start script";
  }
  const pages = opts.routes ?? changedPages(repoDir, changed).routes;
  const explicitOn = (opts.env ?? process.env)["LOKI_VISUAL_EVIDENCE"] === "1"; // the API transcript needs an explicit =1; the default only acts on changed pages
  const apiPaths = pages.length === 0 && explicitOn ? openapiPaths(repoDir) : [];
  if (pages.length === 0 && apiPaths.length === 0) return explicitOn ? "no changed page files and no openapi routes" : "no changed page files (set LOKI_VISUAL_EVIDENCE=1 for the API transcript)";
  const browser = pages.length > 0 ? findBrowser(opts.env ?? process.env).browser : null;
  return pages.length > 0 && !browser ? NO_BROWSER : { boot, appDir, script, pages, apiPaths, browser };
}
/** Never throws. repoDir is a copy of the project (openCopy), never the person's folder: the app writes where it runs. runDir is the run directory; evidence goes to a fresh dir under it. changed is repo-relative paths. */
export async function captureVisualEvidence(repoDir: string, runDir: string, changed: string[], opts: CaptureOpts = {}): Promise<EvidenceResult> {
  const skip = (why: string): EvidenceResult => ({ screens: [], http: false, skipped: why });
  const signal = opts.signal;
  let child: ReturnType<typeof spawn> | null = null;
  const startedAt = Date.now(), budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  try {
    const how = startOf(repoDir, changed, opts);
    if (typeof how === "string") return skip(how);
    const { boot, appDir, script, pages, apiPaths, browser } = how;
    if (opts.linked && CHANGES_PACKAGES.test(startText(appDir, boot ? { cmd: boot.cmd } : { script: script! }))) return skip("the app was not started: its start command installs, cleans or generates files, and this disk cannot give it a copy of node_modules of its own");
    const budget = opts.budgetMs ?? DEFAULT_BUDGET_MS, end = Date.now() + budget, left = (): number => end - Date.now();
    const aborted = (): boolean => signal?.aborted === true;
    const port = await freePort(), given = `http://127.0.0.1:${port}`;
    const [bc, ba] = boot ? (["bash", ["-c", boot.cmd]] as const) : (["npm", ["run", script!, "--silent"]] as const);
    child = spawn(bc, [...ba], { cwd: appDir, detached: true, env: { ...copyEnv(opts.env ?? process.env, appDir), PORT: String(port), HOST: "127.0.0.1", BROWSER: "none" }, stdio: "ignore" });
    child.on("error", () => undefined);
    if (child.pid) { try { opts.onServer?.(child.pid); } catch { /* registration is best effort */ } }
    const base = await waitUp(given, child, left(), signal, pages.length > 0);
    if (!base) return skip(aborted() ? "aborted" : left() > 0 ? `the start command (${script ?? boot!.cmd}) ended and the app did not answer` : `${script ?? boot!.cmd} server did not answer within ${Math.round(budget / 1000)}s`);
    const secrets = pageSecrets(repoDir, opts.env ?? process.env), evRoot = join(runDir, "evidence");
    if (isSymlink(evRoot)) return skip("evidence dir is a symlink");
    mkdirSync(evRoot, { recursive: true });
    if (pages.length > 0) {
      const rel0 = join("evidence", randomBytes(6).toString("hex")), home = join(runDir, BROWSER_DIR);
      mkdirSync(join(runDir, rel0)); // non-recursive: refuses an existing path
      mkdirSync(home, { recursive: true });
      const shots: [string, string][] = [], rels: string[] = [], shotRoutes: string[] = [], read: PageLook[] = [], routes = pages, most = MAX_ROUTES;
      const masked = new Set<string>(), unquiet = new Set<string>(), whys = new Map<string, string>(); // masked: pages whose text held a secret; unquiet: those where anything read did, an address or the console too
      const open = async (route: string, file: string | null): Promise<PageReading | null> => { // each page has the whole wait to itself
        const r = await visit(browser!, `${base}${route}`, file, budget, signal, home, (why) => whys.set(route, maskText(why, secrets)), (text) => { if (!masked.has(route) && holdsMasked(text, secrets)) masked.add(route); }), clean = r && maskPage(r, secrets);
        if (masked.has(route) || JSON.stringify(r) !== JSON.stringify(clean)) unquiet.add(route);
        return clean;
      };
      for (const [n, route] of [...new Set([...routes, ...(opts.also ?? [])])].entries()) {
        if (aborted()) break;
        const shot = n < Math.min(most, routes.length) ? join(home, `${screenName(route)}.png`) : null, reading = await open(route, shot); // with the browser's own files until every reading of the page is done
        read.push({ route, reading });
        if (shot && reading && !aborted()) shots.push([route, shot]);
      }
      if (!read.some((p) => p.route === "/") && read.some((p) => p.reading && notOpened(p.reading))) read.push({ route: "/", reading: await open("/", null) });
      const clean = (x: PageReading): boolean => x.opened && (x.status ?? 200) < 400 && x.errors.length + x.failed.length + (x.absent?.length ?? 0) === 0 && [x.desktop, x.phone].every((w) => w !== null && !w.wide && !w.empty && w.cut.length === 0);
      for (const p of read) if (p.reading && !aborted() && !(opts.confirm && clean(p.reading))) p.again = await open(p.route, null);
      for (const p of read) if (whys.has(p.route)) p.why = whys.get(p.route)!;
      for (const p of read) if (masked.has(p.route)) p.masked = true;
      if (aborted()) return skip("aborted");
      for (const [route, shot] of shots) {
        const rel = join(rel0, basename(shot));
        if (masked.has(route) || isSymlink(shot) || !existsSync(shot)) continue;
        renameSync(shot, join(runDir, rel)); rels.push(rel); if (!unquiet.has(route)) shotRoutes.push(route); // a trace holds the console and the addresses too
      }
      const media = shotRoutes.length > 0 ? await recordE2eMedia([appDir, repoDir], runDir, rel0, base, shotRoutes, budget, signal, visualVideoEnabled(opts.env)) : { rels: [] as string[], skipped: null }; // R2: only the pages that were screenshotted get a video
      if (aborted()) return skip("aborted");
      return { screens: hashScreens(runDir, [...rels, ...media.rels]), http: false, skipped: null, e2eSkipped: media.skipped, pages: read }; // video and trace are hashed like screenshots so `loki verify` rechecks them
    }
    const rows: unknown[] = [];
    for (const p of apiPaths) {
      if (aborted() || left() <= 0) break;
      try { const r = await fetch(`${base}${p}`, { signal: AbortSignal.timeout(Math.max(1, left())) }); rows.push({ method: "GET", path: p, status: r.status, body: maskText((await r.text()).slice(0, 2048), secrets) }); } catch { rows.push({ method: "GET", path: p, status: 0, body: "" }); }
    }
    if (aborted()) return skip("aborted");
    const hdir = join(evRoot, randomBytes(6).toString("hex"));
    mkdirSync(hdir);
    writeFileSync(join(hdir, "http.json"), JSON.stringify(rows, null, 2) + "\n");
    return { screens: [], http: true, skipped: null };
  } catch (e) {
    return skip(`capture failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  } finally {
    opts.beforeStop?.();
    await stopServer(child, Math.min(SHUTDOWN_GRACE_MS, Math.max(250, startedAt + budgetMs - Date.now())), signal);
  }
}
/** Where a browser keeps its own files while it looks at one version, under that version's evidence. */
const BROWSER_DIR = "browser";
/** The two copies of a look, under before_after. Only the look works in them. */
const COPIES = ["base-tree", "head-tree"];
/** What a look puts on disk only while it runs: the two copies and the browser's own files. For a process that ends in the middle of one, and for the next start after one was killed. */
export const dropLook = (runDir: string): void => { for (const d of [...COPIES, join("before", BROWSER_DIR), join("after", BROWSER_DIR)]) dropCopy(join(runDir, "before_after", d)); };
/** The mark of one look, in the environment of the app and of all it starts, kept in the run while the look goes on: with it the next start finds what a killed run left. */
const MARK_FILE = join("before_after", "started.json");
export function markLook(runDir: string): Record<string, string> {
  const mark = `look${randomBytes(12).toString("hex")}`;
  writeFileSync(join(runDir, MARK_FILE), JSON.stringify({ mark, since: Math.floor(Date.now() / 1000) - 1 }), { mode: 0o600 });
  return { [OWNER_ENV]: mark };
}
/** Watches what the app of a look starts, and keeps the list beside the look's mark, for a run that is killed. */
export const watchLook = (runDir: string, root: number): (() => void) => watchStarted(root, (seen) => {
  try { const at = join(runDir, MARK_FILE); if (existsSync(at)) writeFileSync(at, JSON.stringify({ ...JSON.parse(readFileSync(at, "utf8")) as object, seen }), { mode: 0o600 }); } catch { /* the mark and the folder still tell */ }
});
const LOST = "a program whose parent ended before Loki saw whose child it was, if it is the app's";
/** The plain sentence about what Loki did not end, or "". */
export const leftLine = (left: readonly string[] | undefined): string => (left?.length ? `Something the app started may still run, and Loki did not end it: ${left.join(", ")}.` : "");
/** Ends what a look of this run started and left, by its mark and by the copy folder it stands in, and then takes its copies away. What the app was seen to start and
 *  is neither is not ended: the look's record names it. */
export function endLook(runDir: string): void {
  try { const r = JSON.parse(readFileSync(join(runDir, MARK_FILE), "utf8")) as { mark?: unknown; since?: unknown; seen?: Started[] };
    if (typeof r.mark === "string" && typeof r.since === "number") {
      const found = [...new Map([...(r.seen ?? []), ...stopMarked(r.mark, r.since, COPIES.map((d) => join(runDir, "before_after", d)))].map((x) => [x.pid, x])).values()], up = stillRunning(found);
      // Linux ps gives a start as boot time and time since boot, each cut to whole seconds, so it can read a second early: there the mark's since (the second before it) is the bound.
      const from = process.platform === "linux" ? r.since : r.since + 1;
      const left = [...up.map((x) => `${x.name || "a program"} (pid ${x.pid})`), ...(lostSight(from, found) ? [LOST] : [])], k = left.length ? readLook(runDir) : null;
      if (k) writeFileSync(join(runDir, LOOK_FILE), `${JSON.stringify({ ...k, left: [...new Set([...(k.left ?? []), ...left])] }, null, 2)}\n`);
    }
    rmSync(join(runDir, MARK_FILE), { force: true }); } catch { /* no look was going on */ }
  dropLook(runDir);
}
/** The looks of runs that were killed in the middle of one, at the start of the next run. */
export function endDeadLooks(runs: string): void {
  let ids: string[] = []; try { ids = readdirSync(runs); } catch { return; }
  for (const id of ids) { const d = join(runs, id); if (existsSync(join(d, "before_after")) && !runOwnerAlive(d)) endLook(d); }
}
/** One capture of one version, in a copy that is gone when it returns. */
export async function captureInCopy(repoDir: string, dir: string, ref: string, tree: string | null, signal: AbortSignal | undefined, capture: (dir: string, linked: boolean) => Promise<EvidenceResult>, open: typeof openCopy = openCopy): Promise<EvidenceResult> {
  try {
    let linked = false;
    try { linked = (await open(repoDir, dir, ref, tree, signal)).linked; } catch (e) { return { screens: [], http: false, skipped: `${NO_COPY}: ${String((e as Error)?.message ?? e).slice(0, 100)}` }; }
    return signal?.aborted ? { screens: [], http: false, skipped: "aborted" } : await capture(dir, linked);
  } finally { dropCopy(dir); }
}
/** Seal hook: returns `{ evidence_screens }` to spread into the receipt body, or `{}`: the pictures of the one look at both versions (before_after.ts lookAtBoth), which is read back when verify took it of
 *  these same files. pages_seen: what a changed page shows and did not before, for the receipt and the pull request; it holds nothing. Records a skip in notProven. Throws only if the stage was aborted, so nothing is written after a limit kill. */
export async function sealEvidence(repoDir: string, runDir: string, o: { verify?: Record<string, unknown>; intake?: Record<string, unknown>; until?: number /* when a look has to be over, whatever it did */ }, notProven: Set<string>, signal?: AbortSignal, emit?: (type: "app.started", stage: "seal", data: Record<string, unknown>) => void, baseSha = "HEAD"): Promise<{ evidence_screens?: EvidenceScreen[]; evidence_failed?: string; pages_seen?: string[]; pages_looked_at?: string }> {
  const line = (o.verify?.["page_check"] as { line?: unknown } | undefined)?.line, said = typeof line === "string" && line ? { pages_looked_at: line } : {}; // verify's own sentence (before_after.ts pagesLine); the pull request reads it back from the receipt
  if (!visualEvidenceEnabled()) return said;
  const cf = Array.isArray(o.verify?.["changed_files"]) ? (o.verify["changed_files"] as unknown[]).map(String) : [];
  const found = (o.verify?.["page_check"] as { found?: { route: string; text: string }[] } | undefined)?.found ?? [], seen = found.length ? { pages_seen: found.map((f) => `${f.route}: ${f.text}`) } : {};
  const over = new AbortController(), end = (): void => over.abort(), timer = setTimeout(end, Math.max(0, Math.min(DEFAULT_BUDGET_MS, (o.until ?? Infinity) - Date.now()))); // a look of its own, when verify took none, never takes the receipt's time
  signal?.addEventListener("abort", end);
  const look = async (): Promise<EvidenceResult> => {
    const why = startOf(repoDir, cf, {}), target = settingsTarget(o.intake);
    if ((typeof why !== "string" || why === NO_BROWSER) && !mayStartApp(repoDir, baseSha, process.env, target)) return { screens: [], http: false, skipped: NOT_ALLOWED };
    if (typeof why === "string") return { screens: [], http: false, skipped: why };
    const { lookAtBoth } = await import("../integrations/before_after.ts"), k = await lookAtBoth(repoDir, runDir, cf, baseSha, { routes: why.pages, signal: over.signal, target, onServer: (pgid) => emit?.("app.started", "seal", { pgid }) }); // the supervisor reaps announced groups on a hard kill
    if (typeof k === "string") return { screens: [], http: false, skipped: k };
    const hid = k.after.pages.filter((p) => p.masked && why.pages.includes(p.route)).map((p) => p.route);
    if (hid.length) notProven.add(`No picture is kept of ${hid.map((r) => maskOutbound(r)).join(", ")}: ${MASKED}`);
    return { screens: k.after.screens, http: false, skipped: k.after.why ?? (why.pages.length > 0 && k.after.screens.length === 0 ? (hid.length ? MASKED : "screenshots failed") : null), e2eSkipped: k.after.e2e };
  };
  const ev = await look().catch((e): EvidenceResult => ({ screens: [], http: false, skipped: `capture failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` })).finally(() => { clearTimeout(timer); signal?.removeEventListener("abort", end); });
  const left = leftLine(readLook(runDir)?.left); if (left && !String(line ?? "").includes(left)) notProven.add(left);
  if (signal?.aborted) throw new Error("seal aborted: visual evidence discarded");
  const noUi = ev.skipped !== null && ev.skipped !== undefined && /^no package\.json$|^no dev, preview or start script$/.test(ev.skipped) && process.env["LOKI_VISUAL_EVIDENCE"] !== "1" && !cf.some(isPageFile); // FC-VISUAL-EVIDENCE-NA-READ-AS-NOT-PROVEN: nothing to boot and no changed page file means there is nothing to show, which is not a gap
  if (ev.skipped && !noUi) notProven.add(`visual evidence skipped: ${ev.skipped}`);
  if (ev.e2eSkipped) notProven.add(ev.e2eSkipped);
  if (visualGateEnabled() && ev.skipped && !noUi && !/^no changed page files/.test(ev.skipped)) return { ...said, ...seen, evidence_failed: ev.skipped }; // a repo with no pages has nothing to fail
  return ev.screens.length > 0 ? { ...said, ...seen, evidence_screens: ev.screens } : { ...said, ...seen };
}
/** Verify hook: null when the receipt has no evidence_screens or all still match, else a message. */
export function receiptScreensProblem(receiptPath: string, receipt: Record<string, unknown>): string | null {
  if (visualGateEnabled() && typeof receipt["evidence_failed"] === "string") return `visual evidence failed (LOKI_VISUAL_GATE=1): ${receipt["evidence_failed"]}`;
  return receipt["evidence_screens"] === undefined ? null : checkScreens(dirname(receiptPath), receipt["evidence_screens"]);
}
/** Over what a changed page showed: the reader is told what it is worth. */
export const SEEN_NOT_PROVEN = "Seen in Loki's browser on this change and not on the version before, not proven. It can come from the copy Loki ran (no ignored files, no data, no sign-in):";
/** PR hook: an "Evidence" markdown section read from the sealed receipt, or "" when there are no screens, no sentence about the pages and nothing was seen on one. */
export function evidenceSection(receiptPath: string | undefined | null): string {
  try {
    const r = JSON.parse(readFileSync(receiptPath ?? "", "utf8")) as { evidence_screens?: EvidenceScreen[]; pages_seen?: unknown; pages_looked_at?: unknown };
    const seen = Array.isArray(r.pages_seen) && r.pages_seen.length > 0 ? `\n${SEEN_NOT_PROVEN}\n${r.pages_seen.map((x) => `- ${quoteSafe(String(x))}`).join("\n")}\n` : "";
    const said = typeof r.pages_looked_at === "string" ? `\n${quoteSafe(r.pages_looked_at)}\n` : "";
    if (!Array.isArray(r.evidence_screens) || r.evidence_screens.length === 0) return (said || seen) && `\n## Evidence${said}${seen}`;
    const stem = (p: string): string => p.replace(/\.[^./]+$/, ""), line = (s: EvidenceScreen): string => `${evidenceKind(s.path) === "video" ? "video: " : evidenceKind(s.path) === "trace" ? "trace: " : ""}${s.path} (sha256:${s.sha256})`;
    const shots = new Set(r.evidence_screens.filter((s) => evidenceKind(s.path) === "screenshot").map((s) => stem(s.path)));
    const nested = (s: EvidenceScreen): boolean => evidenceKind(s.path) === "video" && shots.has(stem(s.path)); // R2: a page's video sits under its screenshot
    const out = r.evidence_screens.filter((s) => !nested(s)).flatMap((s) => [`- ${line(s)}`, ...r.evidence_screens!.filter((v) => nested(v) && evidenceKind(s.path) === "screenshot" && stem(v.path) === stem(s.path)).map((v) => `  - ${line(v)}`)]);
    return `\n## Evidence\n${said && `${said.slice(1)}\n`}${out.join("\n")}\n${seen}`;
  } catch { return ""; }
}
