// Which pages of the app a change reaches: the changed pages themselves, and the pages that use a changed component or stylesheet.
// A new file because no module knows the addresses an app has: visual_evidence.ts turns one file name into one address, dependents.ts knows only who imports whom.
// Read from the files alone, nothing is started. An address with a part that is filled in is opened only with a value the project's own tests, fixtures or seed name.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMultiRoot, loadProjectApi } from "../project_model/resolve.ts";
import { escapeRegex } from "../util/regex_escape.ts";
import { isTestFile, isTestSidePath } from "../util/test_file_text.ts";
import { importGraph, type ImportGraph } from "./dependents.ts";
import { isPageFile, routeFor } from "./visual_evidence.ts";

/** routes: every address to open. now: those the change still has. left: what is not opened (an address, or the files no page was found for) and why. */
export interface ChangedPages { routes: string[]; now: string[]; left: { route: string; why: string }[] }
const NOT_SHOWN = /\.(?:stories|story)\.\w+$|\.d\.ts$/;
const SHOWS = /\.(?:jsx|tsx|vue|svelte|html|css|s[ac]ss|less|pcss)$|\.component\.ts$/;
const shows = (f: string): boolean => SHOWS.test(f) && !NOT_SHOWN.test(f) && !isTestSidePath(f);
const ROUTER = /["'](?:react-router(?:-dom)?|vue-router|@angular\/router|@tanstack\/[\w-]+-router|wouter|@reach\/router)["']/;
const FILE_ROUTER = /^(?:next|nuxt\d?|@sveltejs\/kit|astro|gatsby|vike|vite-plugin-pages|unplugin-vue-router)$/;

/** Comments out, strings kept, so a route that is commented out is none. */
const code = (t: string): string => t.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_m, s?: string) => s ?? " ");
/** The index just past the bracket that closes the one at `at`, strings skipped. */
function closeOf(t: string, at: number): number {
  let depth = 0;
  for (let i = at; i < t.length; i++) {
    const c = t[i]!;
    if (c === '"' || c === "'" || c === "`") { const end = t.indexOf(c, i + 1), line = t.indexOf("\n", i + 1); if (end > 0 && (c === "`" || line < 0 || end < line)) i = end; }
    else if (c === "{" || c === "[" || c === "(") depth++;
    else if ((c === "}" || c === "]" || c === ")") && --depth === 0) return i + 1;
  }
  return t.length;
}
interface Listed { path: string | null; uses: string[]; from: number; to: number }
const NAMES = /<([A-Z][\w$]*)/g, COMPONENT = /\b(?:component|Component|element)\s*[=:]\s*\{?\s*([A-Z][\w$]*)/g, INLINE = /\bimport\(\s*["']([^"']+)["']/g;
const usesIn = (t: string): string[] => [...[...t.matchAll(NAMES), ...t.matchAll(COMPONENT)].map((m) => m[1]!), ...[...t.matchAll(INLINE)].map((m) => `import:${m[1]!}`)];
/** Every route a router file writes down, as a tag or as an object, each with the span of text its own children stand in. */
function listedIn(t: string): Listed[] {
  const out: Listed[] = [], open: { r: Listed; body: number }[] = [];
  for (const m of t.matchAll(/<Route\b(?!s)|<\/Route>/g)) {
    if (m[0] === "</Route>") {
      const o = open.pop();
      if (o) { o.r.to = m.index; if (!/<Route\b/.test(t.slice(o.body, m.index))) o.r.uses.push(...usesIn(t.slice(o.body, m.index))); }
      continue;
    }
    let i = m.index + 6;
    while (i < t.length && t[i] !== ">") i = t[i] === "{" ? closeOf(t, i) : i + 1;
    const own = t.slice(m.index + 6, i), r: Listed = { path: /\bpath=\{?\s*["'`]([^"'`$]*)["'`]/.exec(own)?.[1] ?? (/\bpath=/.test(own) ? null : ""), uses: usesIn(own), from: m.index, to: i };
    out.push(r);
    if (!own.trimEnd().endsWith("/")) open.push({ r, body: i + 1 });
  }
  for (let i = t.indexOf("{"); i >= 0; i = t.indexOf("{", i + 1)) {
    const end = closeOf(t, i), kids = /\bchildren\s*:\s*\[/.exec(t.slice(i, end)), kidsAt = kids ? i + kids.index + kids[0].length - 1 : end;
    const whole = kids ? `${t.slice(i + 1, kidsAt)} ${t.slice(closeOf(t, kidsAt), end - 1)}` : t.slice(i + 1, end - 1);
    let own = whole; // its own keys: what stands in braces inside it is another object's
    for (let b = own.indexOf("{"); b >= 0; b = own.indexOf("{", b + 1)) own = `${own.slice(0, b)} ${own.slice(closeOf(own, b))}`;
    const path = /(?:^|[,\s])path\s*:\s*["'`]([^"'`$]*)["'`]/.exec(own), index = /(?:^|[,\s])index\s*:\s*true/.test(own);
    if (!/^\s*(?:\w+\s*:|\.\.\.)/.test(own) || (!path && !index && !(kids && usesIn(whole).length)) || /getParentRoute\s*:(?!\s*\(\)\s*=>\s*\w*[rR]oot)/.test(own)) continue;
    if (usesIn(whole).length || kids) out.push({ path: path?.[1] ?? "", uses: usesIn(whole), from: i, to: end });
  }
  return out;
}

/** One address of the app. files: every file its route names, the frames around it too. frames: those of them that only stand around it. from: the router file that lists it. */
interface AppPage { route: string; files: string[]; frames: string[]; from: string }
interface AppMap { pages: AppPage[]; listed: boolean; skip: Set<string>; behindHash: boolean }
/** The names a file imports, each with the path it is written with. */
function importsOf(t: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of t.matchAll(/\bimport\s+([^;"'()]+?)\s+from\s*["']([^"']+)["']/g)) for (const n of m[1]!.replace(/[{}]/g, ",").split(",")) { const name = n.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""); if (/^[\w$]+$/.test(name)) out.set(name, m[2]!); }
  for (const m of t.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:[\w$.]+\(\s*)?(?:async\s*)?\(\s*\)\s*=>\s*import\(\s*["']([^"']+)["']/g)) out.set(m[1]!, m[2]!);
  return out;
}
/** The pages the app's own router lists. skip: "<router file> <file>" where the router imports a file only to list it, so a page does not lead to the whole app. */
function routerPages(g: ImportGraph): AppMap {
  const out: AppMap = { pages: [], listed: false, skip: new Set(), behindHash: false };
  for (const rel of g.files) {
    if (!/\.(?:[cm]?[jt]sx?|vue)$/.test(rel) || isTestSidePath(rel) || !ROUTER.test(g.text(rel))) continue;
    const t = code(g.text(rel)), own = /\bcreate(?:Lazy)?FileRoute\(\s*["']([^"']+)["']/.exec(t);
    if (/\b(?:createHashRouter|HashRouter|createWebHashHistory)\b/.test(t)) out.behindHash = true;
    if (own) { out.pages.push({ route: address("", own[1]!.replace(/\/_[^/]+/g, "")), files: [rel], frames: [], from: rel }); out.listed = true; continue; }
    const all = listedIn(t), names = importsOf(t), prefix = /\bbasename\s*[=:]\s*\{?\s*["'`]([^"'`]+)/.exec(t)?.[1] ?? "", listedNames = new Set(all.flatMap((r) => r.uses));
    const fileOf = (use: string): string | null => {
      const spec = use.startsWith("import:") ? use.slice(7) : names.get(use), f = spec === undefined ? rel : g.resolve(rel, spec);
      if (!f || !/(?:^|\/)index\.\w+$/.test(f) || spec === undefined) return f;
      for (const m of g.text(f).matchAll(/export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) if (new RegExp(`(?:^|[\\s,])${escapeRegex(use)}\\s*(?:,|$)`).test(m[1]!)) return g.resolve(f, m[2]!) ?? f; // a folder's index that only hands the page on
      return f;
    };
    for (const r of all) {
      const around = all.filter((x) => x !== r && x.from < r.from && r.to <= x.to).sort((a, b) => a.from - b.from), chain = [...around, r];
      if (r.uses.length === 0 || chain.some((x) => x.path === null) || all.some((x) => x !== r && x.from > r.from && x.to <= r.to && x.path === "" && x.uses.length > 0) || r.path === "*" || r.path === "**" || r.path === "/*") continue; // a frame whose first page stands at the same address is that page's
      out.listed = true;
      out.pages.push({ route: chain.reduce((base, x) => address(base, x.path!), address("", prefix)), files: [...new Set(chain.flatMap((x) => x.uses).map(fileOf).filter((f): f is string => f !== null && (f !== rel || r.uses.some((u) => fileOf(u) === rel))))], frames: [...new Set(around.flatMap((x) => x.uses).map(fileOf).filter((f): f is string => f !== null && !r.uses.some((u) => fileOf(u) === f)))], from: rel });
    }
    const bySpec = new Map<string, string[]>();
    for (const [n, spec] of names) bySpec.set(spec, [...(bySpec.get(spec) ?? []), n]);
    for (const [spec, ns] of bySpec) { const f = g.resolve(rel, spec); if (f && ns.every((n) => listedNames.has(n))) out.skip.add(`${rel} ${f}`); }
    for (const u of listedNames) if (u.startsWith("import:")) { const f = g.resolve(rel, u.slice(7)); if (f) out.skip.add(`${rel} ${f}`); }
  }
  // a page that holds routes of its own: they stand under its address
  const above = (p: AppPage, seen: readonly string[]): string => { const q = seen.includes(p.from) ? undefined : out.pages.find((x) => x.from !== p.from && x.files.includes(p.from)); return q ? address(above(q, [...seen, p.from]), p.route.slice(1)) : p.route; };
  out.pages = out.pages.map((p) => ({ ...p, route: above(p, []) }));
  return out;
}
/** A route's path put under the one around it, a rest sign at its end and parts that may be left out dropped. */
function address(base: string, path: string): string {
  const p = path.replace(/\/?\*+$/, "").replace(/\/:\w+(?:\([^)]*\))?\?/g, "").replace(/\/\[\[[^\]]*\]\]/g, "");
  return `/${p.startsWith("/") ? p : `${base}/${p}`}`.replace(/\/+/g, "/").replace(/(?<=.)\/$/, "");
}
/** The address the folder layout gives a file, or null when the file is no page by itself. byFolder: tags and components in `pages` are pages. */
function folderRoute(rel: string, appDir: string, byFolder: boolean): string | null {
  const segs = (d: string | undefined): string => address("", (d ?? "").split("/").filter((s) => !/^\([^.)]*\)$/.test(s) && !s.startsWith("@")).join("/"));
  if (/\.html$/.test(rel)) return /\.component\.html$/.test(rel) ? null : rel === join(appDir, "index.html") ? "/" : isPageFile(rel) ? routeFor(rel) : null;
  if (!byFolder) return null;
  const next = /(?:^|\/)app\/(.*\/)?page\.[jt]sx?$/.exec(rel), kit = /(?:^|\/)routes\/(.*\/)?\+page(?:@[\w-]*)?\.svelte$/.exec(rel);
  if (next || kit) return /\(\.+\)/.test(rel) ? null : segs((next ?? kit)![1]);
  const page = /(?:^|\/)pages\/(.+)\.(?:jsx|tsx|vue|svelte|astro)$/.exec(rel);
  return !page || /(?:^|\/)_|^api\/|(?:^|\/)components\//.test(page[1]!) ? null : segs(page[1]!.replace(/(?:^|\/)index$/, ""));
}

const PARAM = /^(?::(\w+)(?:\([^)]*\))?|\$(\w+)|\[(\.\.\.)?([\w-]+)(?:=\w+)?\])$/;
const paramOf = (seg: string): { name: string; rest: boolean } | null => { const m = PARAM.exec(seg); return m ? { name: (m[1] ?? m[2] ?? m[4])!, rest: !!m[3] } : null; };
const HOLDS_ROWS = /(?:^|\/)(?:tests?|__tests__|e2e|cypress|specs?|__?fixtures__?|fixtures?|seeds?|seeders?|mocks?|__mocks__)\/|(?:seed|fixture|mock)[^/]*$/i;
const NO_SUCH = /404|not.?found|missing|invalid|unknown|non.?exist|does.?n.t|does not|no.such|bogus|undefined|\bnull\b|\bnan\b/i;
/** The address with every part filled in from the project's own tests, fixtures or seed: an address one of them writes out, the one most of them use, else, when one
 *  part is open, that field of the first row named like the part before it. Null when none has it: no value is made up. */
function filled(route: string, texts: readonly { file: string; text: string }[], known: ReadonlySet<string>): string | null {
  const segs = route.split("/").slice(1), params = segs.map(paramOf);
  const shape = segs.map((s, i) => (params[i] ? (params[i]!.rest ? "[\\w.~-]+(?:/[\\w.~-]+)*" : "[\\w.~-]+") : escapeRegex(s))).join("/"), seen = new Map<string, number>();
  for (const { text } of texts) for (const m of text.matchAll(new RegExp(`["'\`](?:https?://[^/"'\`\\s]+|\\$\\{[\\w.]+\\})?(/${shape})/?(?=["'\`?#])`, "g"))) {
    const before = text.lastIndexOf("\n", text.lastIndexOf("\n", m.index) - 1), end = text.indexOf("\n", m.index);
    if (known.has(m[1]!) || NO_SUCH.test(text.slice(Math.max(0, before), end < 0 ? undefined : end))) continue;
    seen.set(m[1]!, (seen.get(m[1]!) ?? 0) + 1);
  }
  const best = [...seen].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  const at = params.findIndex(Boolean), name = params[at]!.name, of = at > 0 ? segs[at - 1]! : "";
  if (params.filter(Boolean).length !== 1 || !/^[\w-]+$/.test(of) || params[at]!.rest) return null;
  const one = of.replace(/ies$/, "y").replace(/(?<=[sxz]|ch|sh)es$|(?<!s)s$/, ""), field = name.toLowerCase().replace(/[_-]/g, "") === `${one.toLowerCase()}id` ? `(?:${escapeRegex(name)}|id)` : escapeRegex(name);
  const row = new RegExp(`(?:\\b|create|make|insert|_)(?:${escapeRegex(of)}|${escapeRegex(one)})\\b["']?[\\s:=(\\[\\]\\w<>.,-]*\\{(?:\\s*(?:data|create|where)\\s*:\\s*\\[?\\s*\\{)?[^;{}]*?(?<![\\w$.-])["']?${field}["']?\\s*:\\s*(?:["']([\\w.~-]+)["']|(\\d+)\\b)`, "i");
  for (const { file, text } of texts) { const m = row.exec(`${basename(file)} ${text}`), v = m?.[1] ?? m?.[2]; if (v && !NO_SUCH.test(v)) return `/${segs.map((s, i) => (i === at ? v : s)).join("/")}`; }
  return null;
}

/** The pages a change reaches. Only pages, components and stylesheets are followed; a change with none of them reads no file. */
export function changedPages(repoDir: string, changed: readonly string[]): ChangedPages {
  const mine = changed.filter(shows);
  if (mine.length === 0) return { routes: [], now: [], left: [] };
  const api = loadProjectApi(repoDir), appDir = isMultiRoot(api) ? api.uiBoot()?.boot.cwd ?? "." : ".", g = importGraph(repoDir, appDir), map = routerPages(g);
  const deps = new Set([".", appDir].flatMap((d) => { try { const p = JSON.parse(readFileSync(join(repoDir, d, "package.json"), "utf8")) as Record<string, object | undefined>; return Object.keys({ ...p["dependencies"], ...p["devDependencies"] }); } catch { return []; } }));
  const byFolder = !map.listed || [...deps].some((d) => FILE_ROUTER.test(d)), folder = (f: string): string | null => folderRoute(f, appDir, byFolder);
  const folderPages = g.files.filter((f) => folder(f) !== null && !isTestSidePath(f)), there = (f: string): boolean => existsSync(join(repoDir, f));
  /** The addresses a file is a page of, or the frame around: nothing above such a page is looked for. */
  const at = (f: string): string[] => {
    const own = folder(f); if (own !== null) return [own];
    if (!byFolder) return [];
    if (/(?:^|\/)(?:layout|template)\.[jt]sx?$|\/\+layout(?:@[\w-]*)?\.svelte$/.test(f)) return folderPages.filter((p) => p.startsWith(`${dirname(f)}/`)).map((p) => folder(p)!);
    return /(?:^|\/)pages\/_(?:app|document)\.\w+$/.test(f) || f === join(appDir, "app.vue") ? folderPages.filter((p) => !/\.html$/.test(p)).map((p) => folder(p)!) : [];
  };
  const entry = (f: string): boolean => dirname(f) === join(appDir, "src") && /^(?:index|main)\.[jt]sx?$/.test(basename(f)) && [join(appDir, "index.html"), join(appDir, "public/index.html")].some((h) => g.files.includes(h));
  const known = new Set([...map.pages.map((p) => p.route), ...folderPages.map((f) => folder(f)!)]);
  /** The layout or router file a page stands in: pages with the same one show a shared file the same way. */
  const layoutOf = (route: string): string => {
    const listed = map.pages.find((p) => p.route === route); if (listed) return listed.frames[listed.frames.length - 1] ?? listed.from;
    const file = folderPages.find((f) => folder(f) === route) ?? "";
    for (let d = dirname(file); d !== "."; d = dirname(d)) { const l = g.files.find((f) => dirname(f) === d && /^(?:layout\.[jt]sx?|\+layout(?:@[\w-]*)?\.svelte)$/.test(basename(f))); if (l) return l; }
    return "the app's own frame";
  };
  // shared: the page is reached only through a file around many pages (a layout) or one that every page of the app uses
  const found = new Map<string, { now: boolean; shared: boolean }>(), none: string[] = [], add = (r: string, now: boolean, shared = false): void => { const had = found.get(r); found.set(r, { now: now || !!had?.now, shared: shared && (had?.shared ?? true) }); };
  for (const f of [...mine].sort((a, b) => Number(folder(b) !== null) - Number(folder(a) !== null))) {
    if (!there(f)) { const own = folder(f); if (own !== null) add(own, false); continue; }
    const seen = new Set([f]), reached = new Map<string, boolean>();
    for (const x of seen) {
      const listed = map.pages.filter((p) => p.files.includes(x)), frame = folder(x) === null;
      for (const [r, around] of [...at(x).map((r) => [r, frame] as const), ...listed.map((p) => [p.route, p.frames.includes(x)] as const), ...(entry(x) ? [["/", false] as const] : [])]) reached.set(r, around && (reached.get(r) ?? true));
      if (at(x).length === 0) for (const up of g.importers.get(x) ?? []) if (!map.skip.has(`${up} ${x}`)) seen.add(up);
    }
    const own = new Set([...(folder(f) !== null ? [folder(f)!] : []), ...map.pages.filter((p) => p.files.includes(f) && !p.frames.includes(f)).map((p) => p.route)]), every = known.size > 1 && [...known].every((r) => reached.has(r));
    for (const [r, around] of reached) add(r, true, !own.has(r) && (around || every));
    if (reached.size === 0) none.push(f);
  }
  const out: ChangedPages = { routes: [], now: [], left: [] }, layouts = new Set<string>(), alike: string[] = [];
  let texts: { file: string; text: string }[] | null = null;
  const order = ([route, x]: [string, { shared: boolean }]): number => (!x.shared ? 0 : route === "/" ? 1 : 2);
  for (const [route, { now, shared }] of [...found].sort((a, b) => order(a) - order(b))) {
    if (shared && route !== "/" && layouts.has(layoutOf(route))) { alike.push(route); continue; }
    const open = route.split("/").map(paramOf).filter((p) => p !== null);
    let to: string | null = route;
    if (map.behindHash && !byFolder && route !== "/") { out.left.push({ route, why: "its address stands behind a #, which Loki does not open" }); continue; }
    if (open.length > 0) {
      texts ??= g.all.filter((f) => (HOLDS_ROWS.test(f) || isTestFile(f)) && /\.(?:[cm]?[jt]sx?|json|ya?ml|py|rb|php|go|java|cs|exs?|csv|feature)$/.test(f)).map((file) => ({ file, text: g.text(file) }));
      to = filled(route, texts, known);
    }
    if (to === null) { if (now) out.left.push({ route, why: `its address needs a value for ${open.map((p) => p.name).join(" and ")}, and the project's own tests, fixtures and seed name none` }); continue; }
    if (now) layouts.add(layoutOf(route));
    if (!out.routes.includes(to)) out.routes.push(to);
    if (now && !out.now.includes(to)) out.now.push(to);
  }
  if (alike.length > 0) out.left.push({ route: alike.join(", "), why: "the change reaches it only through a file many pages share, and a page of the same layout was opened" });
  if (none.length > 0) out.left.push({ route: none.join(", "), why: "no page of the app was found that uses it" });
  return out;
}
