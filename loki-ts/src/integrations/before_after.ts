// T8: Before / After proof. Boot the app on the base tree (a temp git worktree) and on the changed tree, screenshot the changed
// route(s) with the existing visual-evidence capture, and render a "Before / After" PR section. The dev command comes from the
// Project Model (or the dev/preview/start script the capture already resolves); the harness executes it, no repo-shape regex.
// Never throws and never fails a run: every cause of a missing picture is one plain sentence (plainWhy). LOKI_BEFORE_AFTER=0 renders nothing.
// A change that touched no page gets the web answers of both trees instead. Every run writes before_after/seen.json, which the Hub reads; no label reads it.
// R2: when the capture also saved a page's video (LOKI_VISUAL_VIDEO, on by default), its cell lists the video under the screenshot.
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isMultiRoot, loadProjectApi } from "../project_model/resolve.ts";
import { safeGit } from "../util/safe_git.ts";
import { NO_BROWSER } from "../util/own_browser.ts";
import { maskOutbound } from "../util/redact.ts";
import { captureVisualEvidence, hasPickableScript, isPageFile, routeFor, screenName, visualEvidenceEnabled, type CaptureOpts, type EvidenceResult, type EvidenceScreen } from "../features/visual_evidence.ts";

export const beforeAfterEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_BEFORE_AFTER"] !== "0";
export interface BeforeAfterResult { before: EvidenceScreen[]; after: EvidenceScreen[]; reason: string | null; routes: string[]; beforeVideos?: EvidenceScreen[]; afterVideos?: EvidenceScreen[]; answers?: SeenAnswer[] }
export interface SeenBody { status: number; body: string }
export interface SeenAnswer { method: string; path: string; before: SeenBody | null; after: SeenBody | null }
export interface SeenRecord { schema: "loki.seen/1"; run_id: string; base_sha: string; head_sha: string; made_at: string; pictures: { route: string; before: EvidenceScreen | null; after: EvidenceScreen | null }[]; answers: SeenAnswer[]; why: string | null }
type Row = { method: string; path: string; status: number; body: string };
export interface BeforeAfterDeps {
  capture: (tree: string, runDir: string, changed: string[], o: CaptureOpts) => Promise<EvidenceResult>;
  worktreeAdd: (repoDir: string, path: string, ref: string) => void;
  worktreeRemove: (repoDir: string, path: string) => void;
}
const git = (cwd: string, args: string[]): void => { safeGit(cwd, args, { stdio: "ignore", timeout: 60_000 }); };
export const realDeps: BeforeAfterDeps = {
  capture: captureVisualEvidence,
  worktreeAdd: (repo, path, ref) => git(repo, ["worktree", "add", "--detach", path, ref]),
  worktreeRemove: (repo, path) => git(repo, ["worktree", "remove", "--force", path]),
};
const alive = (pgid: number): boolean => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const DEFAULT_BOOT_MS = 30_000;

/** The Project Model's UI boot command or the manifest script, whichever the existing capture would run. */
function hasDevCommand(repoDir: string): boolean {
  try {
    const api = loadProjectApi(repoDir);
    if (isMultiRoot(api) && api.uiBoot()) return true;
    return hasPickableScript(repoDir);
  } catch { return false; }
}

/** The sentence a person reads when there is nothing to see: the cause, and what to do. */
export function plainWhy(reason: string): string {
  if (reason.includes("LOKI_VISUAL_EVIDENCE is 0")) return "Pictures are turned off on the computer that ran this (LOKI_VISUAL_EVIDENCE=0).";
  if (/no openapi routes|no changed UI route/.test(reason)) return "This change touched no page and the repository describes no web answers, so there is nothing to see.";
  if (/no dev or start command|no dev, preview or start script|no (root )?package\.json/.test(reason)) return "No picture: Loki found no command that starts this app. Name one in the manifest (dev, preview or start).";
  if (reason.includes(NO_BROWSER)) return "No picture: no browser on this computer. Name one with LOKI_BROWSER, or install one that is built on Chromium.";
  if (reason.includes("did not answer")) return "No picture: the app did not answer after it was started.";
  if (reason.startsWith("base worktree failed")) return "No picture of before: the earlier version could not be checked out.";
  return `No picture: ${maskOutbound(reason)}`;
}
/** Rows of the two sides paired by method and path. A side that has no such row is null. Bodies are masked. */
export function pairAnswers(before: Row[], after: Row[]): SeenAnswer[] {
  const key = (r: Row): string => `${r.method} ${r.path}`;
  const side = (r: Row | undefined): SeenBody | null => (r ? { status: r.status, body: maskOutbound(String(r.body)) } : null);
  const b = new Map(before.map((r) => [key(r), r]));
  const a = new Map(after.map((r) => [key(r), r]));
  return [...new Set([...b.keys(), ...a.keys()])].map((k) => {
    const one = (a.get(k) ?? b.get(k))!;
    return { method: one.method, path: one.path, before: side(b.get(k)), after: side(a.get(k)) };
  });
}
export function seenRecord(at: { run_id: string; base_sha: string; head_sha: string; made_at: string }, r: BeforeAfterResult): SeenRecord {
  const before = new Map(r.before.map((s) => [basename(s.path), s]));
  const after = new Map(r.after.map((s) => [basename(s.path), s]));
  const pictures = [...new Set([...before.keys(), ...after.keys()])].map((n) => ({
    route: r.routes.find((x) => `${screenName(x)}.png` === n) ?? `/${n.replace(/\.png$/, "")}`,
    before: before.get(n) ?? null,
    after: after.get(n) ?? null,
  }));
  const answers = r.answers ?? [];
  const why = pictures.length > 0 || answers.length > 0 ? null : plainWhy(r.reason ?? "no screenshot produced");
  return { schema: "loki.seen/1", ...at, pictures, answers, why };
}
const DESCRIPTIONS = ["openapi.json", "openapi.yaml", "openapi.yml", "swagger.json"]; // the files the capture reads its paths from
const evidenceDirs = (sub: string): string[] => { try { return readdirSync(join(sub, "evidence")); } catch { return []; } };
/** The rows of the http.json this capture added under sub. The file is written back with its bodies masked. */
function newRows(sub: string, had: Set<string>): Row[] {
  for (const d of evidenceDirs(sub)) {
    if (had.has(d)) continue;
    const file = join(sub, "evidence", d, "http.json");
    if (!existsSync(file)) continue;
    const rows = (JSON.parse(readFileSync(file, "utf8")) as Row[]).map((r) => ({ ...r, body: maskOutbound(String(r.body)) }));
    writeFileSync(file, JSON.stringify(rows, null, 2) + "\n");
    return rows;
  }
  return [];
}

export async function captureBeforeAfter(repoDir: string, runDir: string, changed: string[], baseRef: string, o: { env?: NodeJS.ProcessEnv; deps?: BeforeAfterDeps; bootMs?: number; signal?: AbortSignal } = {}): Promise<BeforeAfterResult> {
  const result = await captureSides(repoDir, runDir, changed, baseRef, o);
  if (beforeAfterEnabled(o.env ?? process.env)) {
    try {
      let head = "";
      try { head = String(safeGit(repoDir, ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 })).trim(); } catch { /* not a git tree */ }
      mkdirSync(join(runDir, "before_after"), { recursive: true });
      const record = seenRecord({ run_id: basename(runDir), base_sha: baseRef, head_sha: head, made_at: new Date().toISOString() }, result);
      writeFileSync(join(runDir, "before_after", "seen.json"), JSON.stringify(record, null, 2) + "\n");
    } catch { /* the record is best effort */ }
  }
  return result;
}

async function captureSides(repoDir: string, runDir: string, changed: string[], baseRef: string, o: { env?: NodeJS.ProcessEnv; deps?: BeforeAfterDeps; bootMs?: number; signal?: AbortSignal }): Promise<BeforeAfterResult> {
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), LOKI_NO_BROWSER: "1", BROWSER: "none" };
  const deps = o.deps ?? realDeps;
  const none = (reason: string, routes: string[] = []): BeforeAfterResult => ({ before: [], after: [], reason, routes });
  if (!visualEvidenceEnabled(env)) return none("LOKI_VISUAL_EVIDENCE is 0");
  const routes = [...new Set(changed.filter(isPageFile).map(routeFor))];
  const web = routes.length === 0; // no page changed: the web answers are what there is to see
  if (web && !DESCRIPTIONS.some((f) => existsSync(join(repoDir, f)))) return none("no changed UI route identified");
  if (!hasDevCommand(repoDir)) return none("no dev or start command in the Project Model", routes);
  const pgids: number[] = [];
  const bootMs = o.bootMs ?? DEFAULT_BOOT_MS;
  const base = join(runDir, "before_after");
  const wt = join(base, "base-tree");
  let added = false;
  const cap = (tree: string, side: "before" | "after"): Promise<EvidenceResult> => {
    const sub = join(base, side);
    mkdirSync(sub, { recursive: true });
    const own = web ? { ...env, LOKI_VISUAL_EVIDENCE: "1" } : env; // the API transcript needs an explicit 1, in this capture only
    return deps.capture(tree, sub, changed, { env: own, budgetMs: bootMs, signal: o.signal, onServer: (p) => { pgids.push(p); } });
  };
  const rel = (side: string, s: EvidenceScreen[], ext = /\.png$/): EvidenceScreen[] => s.filter((x) => ext.test(x.path)).map((x) => ({ path: join("before_after", side, x.path), sha256: x.sha256 }));
  try {
    mkdirSync(base, { recursive: true });
    try { deps.worktreeAdd(repoDir, wt, baseRef); added = true; } catch (e) { return none(`base worktree failed: ${String((e as Error)?.message ?? e).slice(0, 100)}`, routes); }
    try { const nm = join(repoDir, "node_modules"); if (existsSync(nm) && !existsSync(join(wt, "node_modules"))) symlinkSync(nm, join(wt, "node_modules")); } catch { /* best effort */ }
    if (web) {
      const hadBefore = new Set(evidenceDirs(join(base, "before")));
      const hadAfter = new Set(evidenceDirs(join(base, "after")));
      const wb = await cap(wt, "before");
      const rb = newRows(join(base, "before"), hadBefore);
      const wa = await cap(repoDir, "after");
      const answers = pairAnswers(rb, newRows(join(base, "after"), hadAfter));
      const reason = answers.length > 0 ? null : (wa.skipped ?? wb.skipped ?? "no answer recorded");
      return { before: [], after: [], reason, routes, answers };
    }
    const b = await cap(wt, "before");
    const bs = rel("before", b.screens);
    if (bs.length === 0) return none(`base tree: ${b.skipped ?? "no screenshot produced"}`, routes);
    const a = await cap(repoDir, "after");
    const as = rel("after", a.screens);
    if (as.length === 0) return none(`changed tree: ${a.skipped ?? "no screenshot produced"}`, routes);
    return { before: bs, after: as, reason: null, routes, beforeVideos: rel("before", b.screens, /\.webm$/), afterVideos: rel("after", a.screens, /\.webm$/) };
  } catch (e) {
    return none(`capture failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`, routes);
  } finally {
    for (const p of pgids) { if (alive(p)) { try { process.kill(-p, "SIGKILL"); } catch { /* gone */ } } } // only the recorded groups
    if (added) { try { deps.worktreeRemove(repoDir, wt); } catch { /* already gone */ } }
  }
}

/** PR section. "" when opted out; otherwise a Before / After table or one sentence that says why there is none. */
export function beforeAfterSection(r: BeforeAfterResult | null): string {
  if (r === null || r.routes.length === 0) return ""; // no UI route changed: nothing to show, body stays byte-identical
  if (r.reason !== null || r.before.length === 0) return `\n## Before / After\n${plainWhy(r.reason ?? "no screenshot produced")}\n`;
  const name = (p: string): string => p.split("/").pop() ?? p;
  const byName = new Map(r.after.map((s) => [name(s.path), s]));
  const vid = (vs: EvidenceScreen[] | undefined, png: string): string => { const v = (vs ?? []).find((x) => name(x.path) === name(png).replace(/\.png$/, ".webm")); return v ? `<br>video: ${v.path} (sha256:${v.sha256})` : ""; }; // no video: the cell bytes are unchanged
  const rows = r.before.map((b) => { const a = byName.get(name(b.path)); return `| ${name(b.path).replace(/\.png$/, "")} | ${b.path} (sha256:${b.sha256})${vid(r.beforeVideos, b.path)} | ${a ? `${a.path} (sha256:${a.sha256})${vid(r.afterVideos, a.path)}` : "not captured"} |`; });
  const after = new Set(r.after.map((x) => name(x.path))), before = new Set(r.before.map((x) => name(x.path)));
  const taken = r.routes.map((x, i) => {
    const route = `\`${maskOutbound(x).replace(/[`\u0000-\u001f\u007f]/g, "")}\``, png = `${screenName(x)}.png`;
    const said = before.has(png) && after.has(png) ? `Opened ${route} in the change and in the version before it. Took a picture of each.`
      : before.has(png) ? `Opened ${route} in the version before it and took a picture. No picture of the change was made.`
      : after.has(png) ? `Opened ${route} in the change and took a picture. No picture of the version before it was made.`
      : `No picture of ${route} was made.`;
    return `${i + 1}. ${said}`;
  });
  const steps = `\nSteps Loki took:\n${taken.join("\n")}\n\nA picture shows the change. It is not what the label rests on.\n`;
  return `\n## Before / After\n| Route | Before | After |\n| --- | --- | --- |\n${rows.join("\n")}\n${steps}`;
}
/** PR hook: "" when opted out (byte-identical body), never throws. */
export async function beforeAfterBlock(repoDir: string, runDir: string, changed: string[], baseRef: string, o: Parameters<typeof captureBeforeAfter>[4] = {}): Promise<string> {
  if (!beforeAfterEnabled(o.env ?? process.env)) return "";
  try { return beforeAfterSection(await captureBeforeAfter(repoDir, runDir, changed, baseRef, o)); } catch (e) { return beforeAfterSection({ before: [], after: [], reason: `capture failed: ${String((e as Error)?.message ?? e).slice(0, 100)}`, routes: [] }); }
}
