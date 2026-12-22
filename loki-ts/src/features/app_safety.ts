// #912: the fixed safety list run on an app before any preview is published, for a person with no engineer to check it. Four checks, each answering a plain
// question: is a secret in what the browser downloads, does a route hand out data to a visitor who has not signed in, is row level security off on a Postgres
// database, does a development database point at production. Any finding blocks the publish and is said in plain words with the file or route, until it is
// fixed or a named person accepts that one finding on purpose (withAccepted; the yes itself is a signed line of ship/ledger.ts).
// New file: util/secure_scan.ts finds secret-shaped text and is called here for the first check; nothing owned the other three, which are specific to an app that
// is about to go live. Static checks read files only; the open-route check needs the running app's address and says it did not run without one.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { keyedDigest } from "../util/receipt_signer.ts";
import { runSecureScan, type SecureScanResult } from "../util/secure_scan.ts";

export const SAFETY_SCHEMA = "loki.app_safety/1";
export type SafetyCheckName = "client_secret" | "open_route" | "rls_off" | "dev_db_prod";
/** One finding as a check makes it. of: a digest of what it was read from, null when there is no key to make one; it never tells a file's content. */
interface RawFinding { check: SafetyCheckName; where: string; plain: string; of: string | null }
/** id: the same for the same finding of the next reading. accepted: a named person took it on purpose. changed: one did, and what it was read from changed since,
 *  so it counts again. */
export interface SafetyFinding extends RawFinding { id: string; accepted?: Yes; changed?: Pick<Yes, "by" | "at"> }
export interface Yes { by: string; at: string; reason: string }
/** A person's yes to one finding, as the ship record holds it. */
export interface Acceptance extends Yes { id: string; of: string }
export interface SafetyChecked { check: SafetyCheckName; ran: boolean; note: string }
export interface SafetyResult { schema: typeof SAFETY_SCHEMA; ok: boolean; findings: SafetyFinding[]; checked: SafetyChecked[] }
export interface SafetyOptions {
  dir: string;
  /** A second folder whose built client folders are read too: the clean checkout the app was started and built in. */
  builtDir?: string;
  /** The person's own folder, when `dir` is a clean checkout: its environment files are read too, for they are in no commit. */
  envDir?: string;
  /** The running app's address; without it the open-route check says it did not run, and that blocks. */
  url?: string | null;
  /** Routes the acceptance-line scripts named ("GET /api/todos"), probed with the ones found in the source. */
  routes?: readonly string[];
  fetchFn?: typeof fetch;
  scan?: (dir: string) => Promise<SecureScanResult>;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".loki", ".next", ".venv", "venv", "__pycache__", "coverage"]);
const CLIENT_DIRS = ["dist", "build", "out", ".next/static", "public", "static", "www"];
const MAX_FILES = 4000, MAX_BYTES = 1_000_000;

/** Files under dir whose name passes `want`, relative paths, bounded in count and size. */
function walk(dir: string, want: (rel: string) => boolean, skip: ReadonlySet<string> = SKIP_DIRS): string[] {
  const out: string[] = [];
  const go = (d: string): void => {
    if (out.length >= MAX_FILES) return;
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names.sort()) {
      const p = join(d, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!skip.has(n)) go(p); } else if (st.isFile() && st.size <= MAX_BYTES && want(relative(dir, p))) out.push(relative(dir, p));
    }
  };
  go(dir);
  return out;
}
interface Part { findings: RawFinding[]; note: string; ran: boolean }
/** Where environment files are read: the app's folder, and the person's own when that is another one. */
const envRoots = (o: SafetyOptions): string[] => [...new Set([o.dir, ...(o.envDir ? [o.envDir] : [])])];
const read = (dir: string, rel: string): string => { try { return readFileSync(join(dir, rel), "utf8"); } catch { return ""; } };
/** What a finding was read from, as one digest: another one as soon as any of these files changes. */
const madeOf = (dir: string, files: readonly string[]): string | null => keyedDigest([...new Set(files)].sort().flatMap((f) => [f, read(dir, f)]));
const CODE = /\.(m?[jt]sx?|cjs|vue|svelte|py|rb|go|php|java|kt|rs|cs|exs?|sql|prisma|html?)$/;
/** For a check that could not find out: the files that could have told it, or all of the app's code when none is named for it. */
const couldTell = (dir: string, which: (rel: string) => boolean): string[] => {
  const code = walk(dir, (r) => CODE.test(r), new Set([...SKIP_DIRS, "dist", "build", "out"]));
  const some = code.filter(which);
  return some.length ? some : code;
};
const IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`](\.{1,2}\/[^'"`]+)['"`]/g;
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
/** These files and every file of the app they import by a relative path: a route's answer changes with them. */
function withImports(dir: string, files: readonly string[]): string[] {
  const all = [...files];
  for (const f of all) { // grows while it is read
    for (const m of read(dir, f).matchAll(IMPORT)) {
      const base = join(dirname(f), m[1]!);
      const names = [base, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.js"].map((x) => base + x), base.replace(/\.js$/, ".ts")];
      const hit = names.find((n) => !n.startsWith("..") && isFile(join(dir, n)));
      if (hit && !all.includes(hit)) all.push(hit);
    }
  }
  return all;
}

// ---- 1. a secret in the client bundle ----
const CLIENT_ENV_PREFIX = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_|EXPO_PUBLIC_|NUXT_PUBLIC_)/;
const SECRET_NAME = /(SECRET|SERVICE_ROLE|PRIVATE_KEY|PASSWORD|API_KEY|ACCESS_TOKEN|DATABASE_URL)/;
/** The page and the script files it names, as a visitor's browser downloads them, saved for the scan. Null when the page did not answer. */
async function downloaded(url: string, f: typeof fetch): Promise<string | null> {
  const get = async (u: string): Promise<string | null> => {
    try {
      const r = await f(u, { signal: AbortSignal.timeout(8000) });
      return r.ok ? await r.text() : null;
    } catch { return null; }
  };
  const page = await get(url);
  if (page === null) return null;
  const dir = mkdtempSync(join(tmpdir(), "loki-client-"));
  writeFileSync(join(dir, "page.html"), page);
  const origin = new URL(url).origin;
  const scripts = [...page.matchAll(/<script[^>]*\ssrc=["']?([^"'\s>]+)/gi)].map((m) => URL.parse(m[1]!, url)).filter((u) => u?.origin === origin).slice(0, 50);
  for (const [i, u] of scripts.entries()) writeFileSync(join(dir, `script-${i + 1}.js`), (await get(String(u))) ?? "");
  return dir;
}
async function clientSecrets(o: SafetyOptions, scan: (dir: string) => Promise<SecureScanResult>): Promise<Part> {
  const findings: RawFinding[] = [];
  const roots = [o.dir, ...(o.builtDir ? [o.builtDir] : [])], dirs = roots.flatMap((root) => CLIENT_DIRS.filter((d) => existsSync(join(root, d))).map((d) => ({ d, at: join(root, d) })));
  const live = o.url ? await downloaded(o.url, o.fetchFn ?? fetch) : null;
  if (live) dirs.push({ d: "what the running app sends to the browser", at: live });
  for (const [root, f] of envRoots(o).flatMap((root) => walk(root, (r) => /(^|\/)\.env[\w.-]*$/.test(r) && !/\.example$|\.sample$/.test(r)).map((x) => [root, x] as const))) {
    for (const line of read(root, f).split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line);
      if (m && CLIENT_ENV_PREFIX.test(m[1]!) && SECRET_NAME.test(m[1]!) && m[2]!.replace(/["']/g, "") !== "") {
        findings.push({ check: "client_secret", where: f, plain: `${f} sets ${m[1]}: a name that starts with ${CLIENT_ENV_PREFIX.exec(m[1]!)![1]} is sent to every visitor's browser, and the name says it is a secret`, of: madeOf(root, [f]) });
      }
    }
  }
  let ran = true, scanned = false;
  try {
    for (const { d, at } of dirs) {
      const r = await scan(at);
      if (r.notRun) continue; // an empty folder: nothing in it to leak
      if (!r.ok) {
        findings.push({ check: "client_secret", where: d, plain: `the secret scan of ${d} could not run (${r.error ?? "no reason given"}), so it is not known that the bundle holds no secret`, of: madeOf(at, walk(at, () => true)) });
        ran = false;
        continue;
      }
      scanned = true;
      for (const f of r.findings) {
        const of = at === live ? keyedDigest([read(at, f.file).split("\n")[f.line - 1] ?? ""]) : madeOf(at, [f.file]); // a served page may differ in other lines each time it is asked
        findings.push({ check: "client_secret", where: `${d}/${f.file}:${f.line}`, plain: `a key or token that looks like a secret is in the files the browser downloads: ${d}/${f.file} line ${f.line} (${f.rule})`, of });
      }
    }
  } finally {
    if (live) rmSync(live, { recursive: true, force: true });
  }
  if (!scanned && ran && hasClient(o.dir)) {
    findings.push({ check: "client_secret", where: "the client bundle", plain: "this app has a page but no built client folder was found and no running address answered, so it is not known whether what the browser downloads holds a secret", of: madeOf(o.dir, couldTell(o.dir, isPage)) });
    ran = false;
  }
  return { findings, note: scanned ? `scanned ${[...new Set(dirs.map((x) => x.d))].join(", ")}` : "nothing the browser downloads was found", ran };
}

/** The source has a web page, so there is something for a browser to download. */
const isPage = (r: string): boolean => /\.(html?|jsx|tsx|vue|svelte)$/i.test(r);
const hasClient = (dir: string): boolean => walk(dir, isPage).length > 0;

// ---- 2. a route that returns data to a visitor who has not signed in ----
const PUBLIC_PATH = /^\/(health|healthz|ping|status|login|logout|signin|signup|favicon\.ico|robots\.txt|api\/(health|healthz|ping|status|auth\/.*|login|logout))\/?$/i;
const ROUTE_PATTERNS: RegExp[] = [
  /\b(?:app|router|server|api|fastify)\.get\(\s*['"`](\/[^'"`?\s]*)['"`]/g,
  /@\w+\.(?:get|route)\(\s*['"](\/[^'"?\s]*)['"]/g,
  /\b(?:url|pathname|path|u)\s*={2,3}\s*['"`](\/[^'"`?\s]*)['"`]/g,
];
/** The part a router is mounted under: app.use("/api", ...), include_router(..., prefix="/api"), register(..., { prefix: "/api" }). */
const MOUNT_PATTERNS: RegExp[] = [/\.use\(\s*['"`](\/[^'"`?\s:*]+)['"`]\s*,/g, /\bprefix\s*[=:]\s*['"`](\/[^'"`?\s:*]+)['"`]/g, /\.route\(\s*['"`](\/[^'"`?\s:*]+)['"`]\s*,/g];
/** Source that answers requests, in any language a small app is written in. */
const SERVER_SOURCE = /\b(createServer|express|fastify|koa|hono|Bun\.serve|Deno\.serve|flask|fastapi|django|http\.server|sinatra|rails|gin\.|net\/http|laravel|slim|spring|actix|axum)\b/i;
const PARAM = /:[^/]+|\{[^/]+\}|\[[^/]+\]|<[^/]+>/g;
/** paths: each route with the files that hold it. server: the files that answer requests. */
interface SourceRoutes { paths: Map<string, string[]>; mounts: string[]; server: string[] }
function sourceRoutes(dir: string): SourceRoutes {
  const found = new Map<string, string[]>(), mounts = new Set<string>(), server = new Set<string>();
  const add = (path: string, f: string): void => { if (!path.includes("*")) found.set(path, [...(found.get(path) ?? []), f]); };
  for (const f of walk(dir, (r) => /\.(m?[jt]sx?|cjs|py|rb|go|php|java|kt|rs|cs|exs?)$/.test(r) && !/\.(test|spec)\./.test(r))) {
    const text = read(dir, f);
    if (SERVER_SOURCE.test(text)) server.add(f);
    for (const re of ROUTE_PATTERNS) for (const m of text.matchAll(re)) add(m[1]!, f);
    for (const re of MOUNT_PATTERNS) for (const m of text.matchAll(re)) mounts.add(m[1]!.replace(/\/+$/, ""));
    const next = /(?:^|\/)app\/(.*)\/route\.[jt]s$/.exec(f) ?? /(?:^|\/)pages\/(api\/.*)\.[jt]s$/.exec(f);
    if (next) { server.add(f); add(`/${next[1]!.replace(/\([^/]*\)\//g, "").replace(/\/index$/, "")}`, f); }
  }
  return { paths: found, mounts: [...mounts].filter(Boolean).sort(), server: [...server] };
}
const hasData = (body: string): boolean => {
  const t = body.trim();
  if (t === "") return false;
  try {
    const v: unknown = JSON.parse(t);
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === "object") return Object.entries(v as Record<string, unknown>).some(([k, x]) => !/^(ok|status|healthy|health|message|error|version|uptime)$/i.test(k) && x !== null && x !== "" && !(Array.isArray(x) && x.length === 0));
    return false;
  } catch { return false; }
};
async function openRoutes(o: SafetyOptions): Promise<Part> {
  const src = sourceRoutes(o.dir);
  const app = (): string[] => (src.server.length ? withImports(o.dir, src.server) : couldTell(o.dir, () => true)); // what decides about a route nobody could ask, or one no file names
  if (!o.url) return { findings: [{ check: "open_route", where: "the running app", plain: "the app's address was not given, so it is not known whether any route hands out data to a visitor who has not signed in", of: madeOf(o.dir, app()) }], note: "no running app address given", ran: false };
  const named = (o.routes ?? []).flatMap((r) => { const m = /^\s*(?:GET\s+)?(\/\S*)\s*$/i.exec(r); return m ? [m[1]!.split("?")[0]!] : []; });
  const f = o.fetchFn ?? fetch, findings: RawFinding[] = [], base = o.url;
  const blind = (plain: string, where = "the running app"): Part => ({ findings: [...findings, { check: "open_route", where, plain, of: madeOf(o.dir, app()) }], note: plain, ran: false });
  if (src.server.length && src.paths.size === 0 && named.length === 0) return blind("this app has a server but no route could be read from its source, so it is not known whether any route hands out data to a visitor who has not signed in");
  let asked = 0, answered = 0;
  const silent: string[] = [];
  for (const p of [...new Set([...src.paths.keys(), ...named])].sort()) {
    if (PUBLIC_PATH.test(p)) continue;
    for (const prefix of ["", ...src.mounts]) { // a route written on a router answers under the part the router is mounted at
      const at = `${prefix}${p}`.replace(/(.)\/$/, "$1");
      if (prefix && (p.startsWith(`${prefix}/`) || PUBLIC_PATH.test(at))) continue;
      asked++;
      try {
        const r = await f(new URL(at.replace(PARAM, "1"), base).toString(), { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
        const text = await r.text();
        answered++;
        if (r.status >= 200 && r.status < 300 && hasData(text)) {
          const files = src.paths.get(p);
          findings.push({ check: "open_route", where: `GET ${at}`, plain: `GET ${at} returns data to a visitor who has not signed in`, of: madeOf(o.dir, files ? withImports(o.dir, files) : app()) });
        }
      } catch { silent.push(`GET ${at}`); }
    }
  }
  if (silent.length > 0) return answered === 0 ? blind(`the app did not answer at ${base}, so it is not known whether any route hands out data to a visitor who has not signed in`) : blind(`${silent.length} of ${asked} routes did not answer (${silent.join(", ")}), so it is not known whether they hand out data to a visitor who has not signed in`, silent.join(", ")); // which ones: a yes to one route that is silent is none to another
  if (asked === 0) { try { await f(base, { signal: AbortSignal.timeout(8000) }); } catch { return blind(`the app did not answer at ${base}, so it is not known whether any route hands out data to a visitor who has not signed in`); } }
  return { findings, note: `asked ${asked} route${asked === 1 ? "" : "s"} with no sign-in`, ran: true };
}

// ---- 3. row level security off on the database ----
function postgresApp(dir: string, envDirs: readonly string[] = [dir]): boolean {
  if (existsSync(join(dir, "supabase"))) return true;
  const pkg = read(dir, "package.json"), py = read(dir, "requirements.txt") + read(dir, "pyproject.toml");
  if (/"(pg|postgres|@supabase\/supabase-js|@neondatabase\/serverless)"/.test(pkg) || /psycopg|asyncpg|supabase/i.test(py)) return true;
  if (walk(dir, (r) => /(^|\/)schema\.prisma$/.test(r)).some((r) => /provider\s*=\s*"postgresql"/.test(read(dir, r)))) return true;
  return envDirs.some((d) => walk(d, (r) => /(^|\/)\.env[\w.-]*$/.test(r)).some((r) => /postgres(ql)?:\/\//i.test(read(d, r)))); // the person's own folder holds environment files the clean checkout has not (envRoots)
}
function rlsOff(o: SafetyOptions): Part {
  if (!postgresApp(o.dir, envRoots(o))) return { findings: [], note: "no Postgres database found in this app", ran: true };
  const files = walk(o.dir, (r) => r.endsWith(".sql")), created = new Map<string, string>(), enabled = new Set<string>();
  const nameOf = (raw: string): string => { const name = raw.replace(/"/g, "").toLowerCase(); return name.includes(".") ? name : `public.${name}`; };
  for (const f of files) {
    const text = read(o.dir, f).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, "");
    for (const m of text.matchAll(/create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:"?[\w]+"?\.)?"?[\w]+"?)|drop\s+table\s+(?:if\s+exists\s+)?((?:"?[\w]+"?\.)?"?[\w]+"?)|alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?((?:"?[\w]+"?\.)?"?[\w]+"?)\s+(enable|disable)\s+row\s+level\s+security/gi)) {
      if (m[1]) { const q = nameOf(m[1]); if (q.startsWith("public.") && !created.has(q)) created.set(q, f); }
      else if (m[2]) { created.delete(nameOf(m[2])); enabled.delete(nameOf(m[2])); }
      else if (m[4]!.toLowerCase() === "enable") enabled.add(nameOf(m[3]!));
      else enabled.delete(nameOf(m[3]!)); // the last statement about a table is the one in force
    }
  }
  if (files.length === 0) return { findings: [{ check: "rls_off", where: "the database", plain: "this app uses a Postgres database but no SQL file says how its tables are made, so it is not known whether row level security is on", of: madeOf(o.dir, couldTell(o.dir, (r) => /schema|models?\b|migration|entit(y|ies)|drizzle|prisma/i.test(r))) }], note: "no SQL files found", ran: false };
  const naming = (table: string): string[] => files.filter((f) => new RegExp(`\\b${table.split(".").pop()!}\\b`, "i").test(read(o.dir, f))); // a column added in another file changes the table too
  const findings = [...created].filter(([q]) => !enabled.has(q)).map(([q, f]): RawFinding => ({ check: "rls_off", where: f, plain: `table ${q} (made in ${f}) has row level security off, so anyone with the public database key can read and change every row`, of: madeOf(o.dir, naming(q)) }));
  return { findings, note: `read ${files.length} SQL file${files.length === 1 ? "" : "s"}`, ran: true };
}

// ---- 4. a development database pointed at production ----
const DB_VARS = /^(DATABASE_URL|POSTGRES_URL|POSTGRES_PRISMA_URL|DB_URL|SUPABASE_URL|SUPABASE_DB_URL)$/;
const hostOf = (v: string): string | null => { try { return new URL(v.replace(/^["']|["']$/g, "")).host.toLowerCase() || null; } catch { return null; } };
const PROD_WORD = /(^|[-_.])(prod|production|live)([-_.]|$)/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)(:\d+)?$/;
const ENV_FILE = (r: string): boolean => /(^|\/)\.env[\w.-]*$/.test(r) && !/\.example$|\.sample$|\.template$/.test(r);
const databaseVars = (dir: string, f: string): { name: string; host: string; db: string }[] => read(dir, f).split("\n").flatMap((l) => {
  const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(l), h = m && DB_VARS.test(m[1]!) ? hostOf(m[2]!) : null;
  return m && h ? [{ name: m[1]!, host: h, db: new URL(m[2]!.replace(/^["']|["']$/g, "")).pathname.slice(1) }] : [];
});
/** The databases a folder's environment files name, for a caller that must say whether an app started there has a database of its own. */
export const databaseHostsOf = (dir: string): { file: string; host: string }[] => walk(dir, ENV_FILE).flatMap((file) => databaseVars(dir, file).map((v) => ({ file, host: v.host })));
function devDbProd(o: SafetyOptions): Part {
  const read = envRoots(o).map(devDbProdIn), files = read.reduce((n, r) => n + r.files, 0), said = new Set<string>();
  const findings = read.flatMap((r) => r.findings).filter((f) => !said.has(f.plain) && said.add(f.plain));
  return { findings, note: files ? `read ${files} environment file${files === 1 ? "" : "s"}` : "no environment files found", ran: true };
}
function devDbProdIn(dir: string): { findings: RawFinding[]; files: number } {
  const envFiles = walk(dir, ENV_FILE), vars = (f: string): ReturnType<typeof databaseVars> => databaseVars(dir, f);
  const isProdFile = (f: string): boolean => /(^|\/)\.env\.production(\.local)?$/.test(f);
  const prodHosts = new Set(envFiles.filter(isProdFile).flatMap((f) => vars(f).map((v) => v.host)).filter((h) => !LOCAL_HOST.test(h)));
  const findings: RawFinding[] = [];
  for (const f of envFiles.filter((x) => !isProdFile(x))) {
    const of = madeOf(dir, [f, ...envFiles.filter(isProdFile)]);
    for (const v of vars(f)) {
      if (prodHosts.has(v.host)) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}, the same database host as .env.production: a preview would read and change real data`, of });
      else if ([v.host, v.db].some((n) => PROD_WORD.test(n) && !/(non-?prod|pre-?prod|staging)/i.test(n))) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}${v.db ? `/${v.db}` : ""}, which is named as a production database`, of });
    }
  }
  return { findings, files: envFiles.length };
}

/** All four checks. ok is true only when every check ran and none found anything: a check that could not run is a finding, never a pass. */
export async function safetyCheck(o: SafetyOptions): Promise<SafetyResult> {
  const scan = o.scan ?? ((d: string) => runSecureScan(d, { secretsEverywhere: true, diffBase: false }));
  const parts: [SafetyCheckName, Part][] = [
    ["client_secret", await clientSecrets(o, scan)], ["open_route", await openRoutes(o)], ["rls_off", rlsOff(o)], ["dev_db_prod", devDbProd(o)],
  ];
  const findings = parts.flatMap(([, p]) => p.findings).map((f): SafetyFinding => ({ id: findingId(f), ...f }));
  return { schema: SAFETY_SCHEMA, ok: findings.length === 0, findings, checked: parts.map(([check, p]) => ({ check, ran: p.ran, note: p.note })) };
}

/** The name a person accepts a finding by: the same in the next reading, whatever port the app answered on and wherever it was checked out. */
export const findingId = (f: Pick<RawFinding, "check" | "where" | "plain">): string => createHash("sha256").update(JSON.stringify([f.check, f.where, f.plain.replace(/(https?:\/\/|\/)\S+/g, "")])).digest("hex").slice(0, 8);

/** The result with each person's yes put on the finding it was said to. A yes to a finding whose files changed since is none, and the finding says so. ok follows: no
 *  finding is left that nobody accepted. */
export function withAccepted(r: SafetyResult, list: readonly Acceptance[]): SafetyResult {
  const findings = r.findings.map((f): SafetyFinding => {
    const { accepted: _accepted, changed: _changed, ...bare } = f;
    const said = list.filter((x) => x.id === findingId(f));
    const yes = said.find((x) => x.of === f.of); // the same finding may be read in two folders, each with its own yes
    const old = said.at(-1);
    if (!old) return bare;
    if (!yes) return { ...bare, changed: { by: old.by, at: old.at } };
    return { ...bare, accepted: { by: yes.by, at: yes.at, reason: yes.reason } };
  });
  return { ...r, findings, ok: findings.every((f) => f.accepted) };
}
export const openFindings = (r: SafetyResult): SafetyFinding[] => r.findings.filter((f) => !f.accepted);
const acceptedBy = (y: Yes): string => `accepted on purpose by ${y.by} on ${y.at.slice(0, 10)}: ${y.reason}`;

/** What the list says, in one line, for a statement. */
export function safetyWords(r: SafetyResult | null): string {
  if (!r) return "not checked";
  const open = openFindings(r).length, yes = r.findings.filter((f) => f.accepted);
  if (r.findings.length === 0) return "nothing found";
  return [open ? `${open} open finding${open === 1 ? "" : "s"}` : "nothing open", ...yes.map((f) => `${f.plain} (${acceptedBy(f.accepted!)})`)].join("; ");
}

/** The result in plain words, one finding per line, for the terminal and the proof page. `where`: what else the accept command needs to find this reading again. */
export function safetyText(r: SafetyResult, where = ""): string[] {
  if (r.findings.length === 0) return ["Safety list: nothing found. " + r.checked.map((c) => `${c.check}: ${c.note}`).join("; ")];
  const of = (f: SafetyFinding): string[] => [
    `  - ${f.plain}`,
    ...(f.accepted ? [`    ${acceptedBy(f.accepted)}`] : []),
    ...(f.changed ? [`    ${f.changed.by} accepted it on ${f.changed.at.slice(0, 10)}, and what it was read from changed since, so it counts again`] : []),
    ...(f.accepted ? [] : [`    to accept it on purpose: loki app-proof accept ${f.id ?? findingId(f)}${where} --by "<name>" --reason "<why>"`]),
  ];
  return [r.ok ? "Safety list: nothing open. Each finding below was accepted by a named person." : "Safety list: the preview is NOT published until these are fixed, or a named person accepts them.", ...r.findings.flatMap(of)];
}
