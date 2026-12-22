// #912: the fixed safety list run on an app before any preview is published, for a person with no engineer to check it. Four checks, each answering a plain
// question: is a secret in what the browser downloads, does a route hand out data to a visitor who has not signed in, is row level security off on a Postgres
// database, does a development database point at production. Any finding blocks the publish and is said in plain words with the file or route.
// New file: util/secure_scan.ts finds secret-shaped text and is called here for the first check; nothing owned the other three, which are specific to an app that
// is about to go live. Static checks read files only; the open-route check needs the running app's address and says it did not run without one.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runSecureScan, type SecureScanResult } from "../util/secure_scan.ts";

export const SAFETY_SCHEMA = "loki.app_safety/1";
export type SafetyCheckName = "client_secret" | "open_route" | "rls_off" | "dev_db_prod";
export interface SafetyFinding { check: SafetyCheckName; where: string; plain: string }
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
/** Where environment files are read: the app's folder, and the person's own when that is another one. */
const envRoots = (o: SafetyOptions): string[] => [...new Set([o.dir, ...(o.envDir ? [o.envDir] : [])])];
const read = (dir: string, rel: string): string => { try { return readFileSync(join(dir, rel), "utf8"); } catch { return ""; } };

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
async function clientSecrets(o: SafetyOptions, scan: (dir: string) => Promise<SecureScanResult>): Promise<{ findings: SafetyFinding[]; note: string; ran: boolean }> {
  const findings: SafetyFinding[] = [];
  const roots = [o.dir, ...(o.builtDir ? [o.builtDir] : [])], dirs = roots.flatMap((root) => CLIENT_DIRS.filter((d) => existsSync(join(root, d))).map((d) => ({ d, at: join(root, d) })));
  const live = o.url ? await downloaded(o.url, o.fetchFn ?? fetch) : null;
  if (live) dirs.push({ d: "what the running app sends to the browser", at: live });
  for (const [root, f] of envRoots(o).flatMap((root) => walk(root, (r) => /(^|\/)\.env[\w.-]*$/.test(r) && !/\.example$|\.sample$/.test(r)).map((x) => [root, x] as const))) {
    for (const line of read(root, f).split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line);
      if (m && CLIENT_ENV_PREFIX.test(m[1]!) && SECRET_NAME.test(m[1]!) && m[2]!.replace(/["']/g, "") !== "") {
        findings.push({ check: "client_secret", where: f, plain: `${f} sets ${m[1]}: a name that starts with ${CLIENT_ENV_PREFIX.exec(m[1]!)![1]} is sent to every visitor's browser, and the name says it is a secret` });
      }
    }
  }
  let ran = true, scanned = false;
  try {
    for (const { d, at } of dirs) {
      const r = await scan(at);
      if (r.notRun) continue; // an empty folder: nothing in it to leak
      if (!r.ok) {
        findings.push({ check: "client_secret", where: d, plain: `the secret scan of ${d} could not run (${r.error ?? "no reason given"}), so it is not known that the bundle holds no secret` });
        ran = false;
        continue;
      }
      scanned = true;
      for (const f of r.findings) findings.push({ check: "client_secret", where: `${d}/${f.file}:${f.line}`, plain: `a key or token that looks like a secret is in the files the browser downloads: ${d}/${f.file} line ${f.line} (${f.rule})` });
    }
  } finally {
    if (live) rmSync(live, { recursive: true, force: true });
  }
  if (!scanned && ran && hasClient(o.dir)) {
    findings.push({ check: "client_secret", where: "the client bundle", plain: "this app has a page but no built client folder was found and no running address answered, so it is not known whether what the browser downloads holds a secret" });
    ran = false;
  }
  return { findings, note: scanned ? `scanned ${[...new Set(dirs.map((x) => x.d))].join(", ")}` : "nothing the browser downloads was found", ran };
}

/** The source has a web page, so there is something for a browser to download. */
const hasClient = (dir: string): boolean => walk(dir, (r) => /\.(html?|jsx|tsx|vue|svelte)$/i.test(r)).length > 0;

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
interface SourceRoutes { paths: string[]; mounts: string[]; server: boolean }
function sourceRoutes(dir: string): SourceRoutes {
  const found = new Set<string>(), mounts = new Set<string>();
  let server = false;
  for (const f of walk(dir, (r) => /\.(m?[jt]sx?|cjs|py|rb|go|php|java|kt|rs|cs|exs?)$/.test(r) && !/\.(test|spec)\./.test(r))) {
    const text = read(dir, f);
    if (SERVER_SOURCE.test(text)) server = true;
    for (const re of ROUTE_PATTERNS) for (const m of text.matchAll(re)) found.add(m[1]!);
    for (const re of MOUNT_PATTERNS) for (const m of text.matchAll(re)) mounts.add(m[1]!.replace(/\/+$/, ""));
    const next = /(?:^|\/)app\/(.*)\/route\.[jt]s$/.exec(f) ?? /(?:^|\/)pages\/(api\/.*)\.[jt]s$/.exec(f);
    if (next) { server = true; found.add(`/${next[1]!.replace(/\([^/]*\)\//g, "").replace(/\/index$/, "")}`); }
  }
  return { paths: [...found].filter((p) => !p.includes("*")).sort(), mounts: [...mounts].filter(Boolean).sort(), server };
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
async function openRoutes(o: SafetyOptions): Promise<{ findings: SafetyFinding[]; note: string; ran: boolean }> {
  if (!o.url) return { findings: [{ check: "open_route", where: "the running app", plain: "the app's address was not given, so it is not known whether any route hands out data to a visitor who has not signed in" }], note: "no running app address given", ran: false };
  const src = sourceRoutes(o.dir), named = (o.routes ?? []).flatMap((r) => { const m = /^\s*(?:GET\s+)?(\/\S*)\s*$/i.exec(r); return m ? [m[1]!.split("?")[0]!] : []; });
  const f = o.fetchFn ?? fetch, findings: SafetyFinding[] = [], base = o.url;
  const blind = (plain: string): { findings: SafetyFinding[]; note: string; ran: boolean } => ({ findings: [...findings, { check: "open_route", where: "the running app", plain }], note: plain, ran: false });
  if (src.server && src.paths.length === 0 && named.length === 0) return blind("this app has a server but no route could be read from its source, so it is not known whether any route hands out data to a visitor who has not signed in");
  let asked = 0, answered = 0, silent = 0;
  for (const p of [...new Set([...src.paths, ...named])].sort()) {
    if (PUBLIC_PATH.test(p)) continue;
    for (const prefix of ["", ...src.mounts]) { // a route written on a router answers under the part the router is mounted at
      const at = `${prefix}${p}`.replace(/(.)\/$/, "$1");
      if (prefix && (p.startsWith(`${prefix}/`) || PUBLIC_PATH.test(at))) continue;
      asked++;
      try {
        const r = await f(new URL(at.replace(PARAM, "1"), base).toString(), { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
        const text = await r.text();
        answered++;
        if (r.status >= 200 && r.status < 300 && hasData(text)) findings.push({ check: "open_route", where: `GET ${at}`, plain: `GET ${at} returns data to a visitor who has not signed in` });
      } catch { silent++; }
    }
  }
  if (silent > 0) return blind(answered === 0 ? `the app did not answer at ${base}, so it is not known whether any route hands out data to a visitor who has not signed in` : `${silent} of ${asked} routes did not answer, so it is not known whether they hand out data to a visitor who has not signed in`);
  if (asked === 0) { try { await f(base, { signal: AbortSignal.timeout(8000) }); } catch { return blind(`the app did not answer at ${base}, so it is not known whether any route hands out data to a visitor who has not signed in`); } }
  return { findings, note: `asked ${asked} route${asked === 1 ? "" : "s"} with no sign-in`, ran: true };
}

// ---- 3. row level security off on the database ----
function postgresApp(dir: string): boolean {
  if (existsSync(join(dir, "supabase"))) return true;
  const pkg = read(dir, "package.json"), py = read(dir, "requirements.txt") + read(dir, "pyproject.toml");
  if (/"(pg|postgres|@supabase\/supabase-js|@neondatabase\/serverless)"/.test(pkg) || /psycopg|asyncpg|supabase/i.test(py)) return true;
  if (walk(dir, (r) => /(^|\/)schema\.prisma$/.test(r)).some((r) => /provider\s*=\s*"postgresql"/.test(read(dir, r)))) return true;
  return walk(dir, (r) => /(^|\/)\.env[\w.-]*$/.test(r)).some((r) => /postgres(ql)?:\/\//i.test(read(dir, r)));
}
function rlsOff(o: SafetyOptions): { findings: SafetyFinding[]; note: string; ran: boolean } {
  if (!postgresApp(o.dir)) return { findings: [], note: "no Postgres database found in this app", ran: true };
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
  if (files.length === 0) return { findings: [{ check: "rls_off", where: "the database", plain: "this app uses a Postgres database but no SQL file says how its tables are made, so it is not known whether row level security is on" }], note: "no SQL files found", ran: false };
  const findings = [...created].filter(([q]) => !enabled.has(q)).map(([q, f]): SafetyFinding => ({ check: "rls_off", where: f, plain: `table ${q} (made in ${f}) has row level security off, so anyone with the public database key can read and change every row` }));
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
function devDbProd(o: SafetyOptions): { findings: SafetyFinding[]; note: string; ran: boolean } {
  const read = envRoots(o).map(devDbProdIn), files = read.reduce((n, r) => n + r.files, 0), said = new Set<string>();
  const findings = read.flatMap((r) => r.findings).filter((f) => !said.has(f.plain) && said.add(f.plain));
  return { findings, note: files ? `read ${files} environment file${files === 1 ? "" : "s"}` : "no environment files found", ran: true };
}
function devDbProdIn(dir: string): { findings: SafetyFinding[]; files: number } {
  const envFiles = walk(dir, ENV_FILE), vars = (f: string): ReturnType<typeof databaseVars> => databaseVars(dir, f);
  const isProdFile = (f: string): boolean => /(^|\/)\.env\.production(\.local)?$/.test(f);
  const prodHosts = new Set(envFiles.filter(isProdFile).flatMap((f) => vars(f).map((v) => v.host)).filter((h) => !LOCAL_HOST.test(h)));
  const findings: SafetyFinding[] = [];
  for (const f of envFiles.filter((x) => !isProdFile(x))) {
    for (const v of vars(f)) {
      if (prodHosts.has(v.host)) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}, the same database host as .env.production: a preview would read and change real data` });
      else if ([v.host, v.db].some((n) => PROD_WORD.test(n) && !/(non-?prod|pre-?prod|staging)/i.test(n))) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}${v.db ? `/${v.db}` : ""}, which is named as a production database` });
    }
  }
  return { findings, files: envFiles.length };
}

/** All four checks. ok is true only when every check ran and none found anything: a check that could not run is a finding, never a pass. */
export async function safetyCheck(o: SafetyOptions): Promise<SafetyResult> {
  const scan = o.scan ?? ((d: string) => runSecureScan(d, { secretsEverywhere: true, diffBase: false }));
  const parts: [SafetyCheckName, { findings: SafetyFinding[]; note: string; ran: boolean }][] = [
    ["client_secret", await clientSecrets(o, scan)], ["open_route", await openRoutes(o)], ["rls_off", rlsOff(o)], ["dev_db_prod", devDbProd(o)],
  ];
  const findings = parts.flatMap(([, p]) => p.findings);
  return { schema: SAFETY_SCHEMA, ok: findings.length === 0, findings, checked: parts.map(([check, p]) => ({ check, ran: p.ran, note: p.note })) };
}

/** The result in plain words, one finding per line, for the terminal and the proof page. */
export function safetyText(r: SafetyResult): string[] {
  if (r.ok) return ["Safety list: nothing found. " + r.checked.map((c) => `${c.check}: ${c.note}`).join("; ")];
  return ["Safety list: the preview is NOT published until these are fixed.", ...r.findings.map((f) => `  - ${f.plain}`)];
}
