// Accessibility of the live app after a deploy: the pages its journeys and its app proof go to, checked for what a program can decide, and compared with the build
// before. New file: own_browser.ts drives the browser and reads one page; nothing owns which pages, what was found before, or what is left to a person.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { proofOfRun } from "../features/app_proof.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { findBrowser, visitForAccess, type AccessFinding, type AccessPage, type OwnBrowser } from "../util/own_browser.ts";

export const CANNOT_JUDGE: readonly string[] = [
  "whether the text of a picture or the name of a control says the right thing",
  "whether everything can be reached and used with a keyboard alone, in a sensible order, with a visible focus",
  "what a screen reader announces as the page changes",
  "captions and transcripts, meaning carried by colour alone, motion, and plain wording",
  "contrast of text over pictures, gradients or layers",
  "what appears only after a click or typing, content inside frames or closed components, and pages behind a sign-in",
];

export interface PageFinding extends AccessFinding { page: string }
/** read: checked. not_a_page: the address answers with something else than a web page. not_read: nothing is known about it. */
export interface PageChecked { page: string; state: "read" | "not_a_page" | "not_read"; note: string; unjudged: number; unstyled: boolean }
export interface AccessComparison { build: string | null; at: string; new: PageFinding[]; gone: PageFinding[]; not_compared: string[] }
export interface AccessibilityResult {
  /** checked: every page was read. partial: some were not. not_checked: none was, so nothing is known. */
  state: "checked" | "partial" | "not_checked";
  build: string | null;
  pages: PageChecked[];
  findings: PageFinding[];
  /** null: there is no earlier reading of another build to compare with. */
  compared: AccessComparison | null;
  cannot_judge: readonly string[];
  note: string;
}

interface Reading { build: string | null; at: string; pages: PageChecked[]; findings: PageFinding[] }
interface Kept { v: 1; last: Reading; before: Reading | null }

/** The GET addresses named by routes. A route with a changing part names no one page, so it is listed instead. */
export function pagesOf(routes: readonly string[]): { pages: string[]; skipped: string[] } {
  const pages = new Set(["/"]), skipped = new Set<string>();
  for (const route of routes) {
    const path = /^(?:GET\s+)?(\/(?![\/\\])\S*)$/.exec(route)?.[1];
    if (!path) continue;
    if (/\/:id(?:\/|$)/.test(path)) skipped.add(path);
    else if (!/\.(?:js|mjs|css|map|json|xml|png|jpe?g|gif|svg|webp|ico|woff2?|ttf)$/i.test(path)) pages.add(path);
  }
  return { pages: [...pages], skipped: [...skipped] };
}

async function routesOf(repoDir: string, proof: { runDir: string; head: string } | null, env: NodeJS.ProcessEnv): Promise<string[]> {
  const routes: string[] = [];
  try {
    const { journeysState } = await import("./journeys.ts");
    for (const j of journeysState(repoDir, env).journeys) routes.push(...j.routes);
  } catch { /* no journeys that can be read */ }
  try {
    for (const l of (proof && proofOfRun(proof.runDir, proof.head)?.lines) || []) routes.push(...l.routes);
  } catch { /* no app proof that can be read */ }
  return routes;
}

const keyOf = (f: PageFinding): string => JSON.stringify([f.page, f.rule, f.element]);
/** Compares only the pages both readings read, and contrast only where both judged it. */
export function compareReadings(now: Omit<Reading, "at">, before: Reading): AccessComparison {
  const read = (r: Omit<Reading, "at">) => new Map(r.pages.filter((p) => p.state === "read").map((p) => [p.page, p]));
  const a = read(now), b = read(before);
  const both = (f: PageFinding): boolean => {
    const x = a.get(f.page), y = b.get(f.page);
    return !!x && !!y && !(f.rule === "contrast" && (x.unstyled || y.unstyled));
  };
  const had = new Set(before.findings.map(keyOf)), has = new Set(now.findings.map(keyOf));
  return {
    build: before.build, at: before.at,
    new: now.findings.filter((f) => both(f) && !had.has(keyOf(f))),
    gone: before.findings.filter((f) => both(f) && !has.has(keyOf(f))),
    not_compared: [...new Set([...a.keys(), ...b.keys()])].filter((p) => !a.has(p) || !b.has(p)),
  };
}

function kept(file: string): Kept | null {
  try {
    const k = JSON.parse(readFileSync(file, "utf8")) as Kept;
    return k?.v === 1 && Array.isArray(k.last?.pages) && Array.isArray(k.last.findings) ? k : null;
  } catch {
    return null;
  }
}

/** Where the readings of one address are kept, so the next build has something to be compared with. */
export const accessibilityFile = (recordDir: string, of: string): string => join(recordDir, "accessibility", `${createHash("sha256").update(of).digest("hex").slice(0, 16)}.json`);

/** The kept reading of one place, for the Hub to draw. null when there is none or it cannot be read: nothing is known then. */
export function keptAccessibility(recordDir: string, targetName: string, environment: string): { last: Reading; before: Reading | null; compared: AccessComparison | null; cannot_judge: readonly string[] } | null {
  const k = kept(accessibilityFile(recordDir, JSON.stringify([targetName, environment])));
  if (!k || ![...k.last.pages, ...k.last.findings].every((x) => !!x && typeof x === "object")) return null;
  try {
    return { last: k.last, before: k.before ?? null, compared: k.before ? compareReadings(k.last, k.before) : null, cannot_judge: CANNOT_JUDGE };
  } catch {
    return null;
  }
}

const notChecked = (build: string | null, note: string): AccessibilityResult => ({ state: "not_checked", build, pages: [], findings: [], compared: null, cannot_judge: CANNOT_JUDGE, note: `accessibility was not checked: ${note}` });

/** Every page of the journeys and the app proof on the live address. Never throws: a deploy that is out already must still be recorded. pageMs: how long one page
 *  may take, the caller's limit. */
export async function checkAccessibility(a: { repoDir: string; live: string | null; proof: { runDir: string; head: string } | null; build: string | null; keep: string; pageMs: number; env?: NodeJS.ProcessEnv; browser?: OwnBrowser | null; visit?: typeof visitForAccess }): Promise<AccessibilityResult> {
  const env = a.env ?? process.env;
  try {
    if (!a.live) return notChecked(a.build, "there is no live address");
    const found = a.browser === undefined ? findBrowser(env) : null;
    const browser = found ? found.browser : a.browser;
    if (!browser) return notChecked(a.build, found?.say ?? "no browser");
    const base = new URL(a.live);
    const { pages: asked, skipped } = pagesOf(await routesOf(a.repoDir, a.proof, env));
    const pages: PageChecked[] = skipped.map((page) => ({ page, state: "not_read", note: "the address has a changing part, so no one page could be opened", unjudged: 0, unstyled: false }));
    const findings: PageFinding[] = [];
    for (const page of asked) {
      const say = (state: PageChecked["state"], note: string, seen?: AccessPage): void => void pages.push({ page, state, note, unjudged: seen?.unjudged ?? 0, unstyled: seen?.unstyled ?? false });
      const url = page === "/" ? a.live : base.origin + base.pathname.replace(/\/$/, "") + page;
      let why = "";
      const seen = await (a.visit ?? visitForAccess)(browser, url, a.pageMs, (w) => { why = w; });
      if (!seen) say("not_read", why || "the page could not be read");
      else if (seen.status === null || seen.status >= 400) say("not_read", seen.status === null ? "the address did not answer" : `the address answered ${seen.status}`);
      else if (!/html/i.test(seen.type)) say("not_a_page", `it answers with ${seen.type}`);
      else if (page !== "/" && !seen.at.replace(/\/$/, "").endsWith(new URL(url).pathname.replace(/\/$/, ""))) say("not_read", `the browser was sent to ${seen.at}, so this page was not seen`);
      else {
        say("read", [
          seen.unstyled ? "a style sheet was not loaded, so contrast is unknown" : seen.unjudged ? `contrast of ${seen.unjudged} text(s) could not be judged` : "",
          seen.refused ? `${seen.refused} file(s) from other hosts were not loaded, so a visitor may see more` : "",
          seen.writes ? `${seen.writes} request(s) that would change something were refused` : "",
        ].filter(Boolean).join("; "), seen);
        findings.push(...seen.findings.map((f) => ({ page, ...f })));
      }
    }
    const read = pages.filter((p) => p.state === "read").length;
    const unread = pages.filter((p) => p.state === "not_read").length;
    if (!read) return { ...notChecked(a.build, "no page could be read"), pages };
    const reading: Reading = { build: a.build, at: new Date().toISOString(), pages, findings };
    const old = kept(a.keep);
    // The same build deployed again is still compared with the build before it. A build that is not known counts as a new one.
    const before = old ? (a.build !== null && old.last.build === a.build ? old.before : old.last) : null;
    const compared = before ? compareReadings(reading, before) : null;
    let unsaved = "";
    try {
      mkdirSync(dirname(a.keep), { recursive: true });
      atomicWriteJson(a.keep, { v: 1, last: reading, before } satisfies Kept);
    } catch {
      unsaved = "; this reading could not be kept for the next build";
    }
    const note = `accessibility: ${findings.length} finding(s) on ${read} page(s) read${unread ? `, ${unread} not read` : ""}; ${compared ? `${compared.new.length} new and ${compared.gone.length} no longer found since the build before` : "no earlier build to compare with"}${unsaved}`;
    return { state: unread ? "partial" : "checked", build: a.build, pages, findings, compared, cannot_judge: CANNOT_JUDGE, note };
  } catch (e) {
    return notChecked(a.build, String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 160));
  }
}

/** What a person reads: every finding with its page and element, the pages that were not read, and what stays for a person to judge. */
export function accessibilityLines(r: AccessibilityResult): string[] {
  const added = new Set((r.compared?.new ?? []).map(keyOf));
  return [
    r.note,
    ...r.findings.map((f) => `${f.page} ${f.element}: ${f.detail}${added.has(keyOf(f)) ? " (new)" : ""}`),
    ...r.pages.filter((p) => p.note && p.state !== "not_a_page").map((p) => `${p.page}: ${p.note}`),
    ...(r.state === "not_checked" ? [] : [`An automatic check cannot judge: ${r.cannot_judge.join("; ")}.`]),
  ];
}
