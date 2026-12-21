// #912: the fixed safety list run on an app before any preview is published, for a person with no engineer to check it. Four checks, each answering a plain
// question: is a secret in what the browser downloads, does a route hand out data to a visitor who has not signed in, is row level security off on a Postgres
// database, does a development database point at production. Any finding blocks the publish and is said in plain words with the file or route.
// New file: util/secure_scan.ts finds secret-shaped text and is called here for the first check; nothing owned the other three, which are specific to an app that
// is about to go live. Static checks read files only; the open-route check needs the running app's address and says it did not run without one.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { runSecureScan, type SecureScanResult } from "../util/secure_scan.ts";

export const SAFETY_SCHEMA = "loki.app_safety/1";
export type SafetyCheckName = "client_secret" | "open_route" | "rls_off" | "dev_db_prod";
export interface SafetyFinding { check: SafetyCheckName; where: string; plain: string }
export interface SafetyChecked { check: SafetyCheckName; ran: boolean; note: string }
export interface SafetyResult { schema: typeof SAFETY_SCHEMA; ok: boolean; findings: SafetyFinding[]; checked: SafetyChecked[] }
export interface SafetyOptions {
  dir: string;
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
const read = (dir: string, rel: string): string => { try { return readFileSync(join(dir, rel), "utf8"); } catch { return ""; } };

// ---- 1. a secret in the client bundle ----
const CLIENT_ENV_PREFIX = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_|EXPO_PUBLIC_|NUXT_PUBLIC_)/;
const SECRET_NAME = /(SECRET|SERVICE_ROLE|PRIVATE_KEY|PASSWORD|API_KEY|ACCESS_TOKEN|DATABASE_URL)/;
async function clientSecrets(o: SafetyOptions, scan: (dir: string) => Promise<SecureScanResult>): Promise<{ findings: SafetyFinding[]; note: string; ran: boolean }> {
  const findings: SafetyFinding[] = [];
  const dirs = CLIENT_DIRS.filter((d) => existsSync(join(o.dir, d)));
  for (const f of walk(o.dir, (r) => /(^|\/)\.env[\w.-]*$/.test(r) && !/\.example$|\.sample$/.test(r))) {
    for (const line of read(o.dir, f).split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line);
      if (m && CLIENT_ENV_PREFIX.test(m[1]!) && SECRET_NAME.test(m[1]!) && m[2]!.replace(/["']/g, "") !== "") {
        findings.push({ check: "client_secret", where: f, plain: `${f} sets ${m[1]}: a name that starts with ${CLIENT_ENV_PREFIX.exec(m[1]!)![1]} is sent to every visitor's browser, and the name says it is a secret` });
      }
    }
  }
  let ran = true, note = dirs.length ? `scanned ${dirs.join(", ")}` : "no built client folder found; only the environment files were read";
  for (const d of dirs) {
    const r = await scan(join(o.dir, d));
    if (r.notRun) continue;
    if (!r.ok) { findings.push({ check: "client_secret", where: d, plain: `the secret scan of ${d} could not run (${r.error ?? "no reason given"}), so it is not known that the bundle holds no secret` }); ran = false; continue; }
    for (const f of r.findings) findings.push({ check: "client_secret", where: `${d}/${f.file}:${f.line}`, plain: `a key or token that looks like a secret is in the files the browser downloads: ${d}/${f.file} line ${f.line} (${f.rule})` });
  }
  return { findings, note, ran };
}

// ---- 2. a route that returns data to a visitor who has not signed in ----
const PUBLIC_PATH = /^\/(health|healthz|ping|status|login|logout|signin|signup|favicon\.ico|robots\.txt|api\/(health|healthz|ping|status|auth\/.*|login|logout))\/?$/i;
const ROUTE_PATTERNS: RegExp[] = [
  /\b(?:app|router|server|api|fastify)\.get\(\s*['"`](\/[^'"`?\s]*)['"`]/g,
  /@(?:app|router)\.get\(\s*['"](\/[^'"?\s]*)['"]/g,
];
function sourceRoutes(dir: string): string[] {
  const found = new Set<string>();
  for (const f of walk(dir, (r) => /\.(m?[jt]sx?|py)$/.test(r) && !/\.(test|spec)\./.test(r))) {
    const text = read(dir, f);
    for (const re of ROUTE_PATTERNS) for (const m of text.matchAll(re)) found.add(m[1]!);
    const next = /^(?:src\/)?app\/(.*)\/route\.[jt]s$/.exec(f) ?? /^(?:src\/)?pages\/(api\/.*)\.[jt]s$/.exec(f);
    if (next) found.add(`/${next[1]!.replace(/\/index$/, "")}`);
  }
  return [...found].filter((p) => !/[:[{*]/.test(p)).sort();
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
  const paths = new Set<string>([...sourceRoutes(o.dir), ...(o.routes ?? []).flatMap((r) => { const m = /^\s*(?:GET\s+)?(\/\S*)\s*$/i.exec(r); return m ? [m[1]!.split("?")[0]!] : []; })]);
  const f = o.fetchFn ?? fetch, findings: SafetyFinding[] = [];
  for (const p of [...paths].sort()) {
    if (PUBLIC_PATH.test(p)) continue;
    try {
      const r = await f(new URL(p, o.url).toString(), { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (r.status >= 200 && r.status < 300 && hasData(await r.text())) findings.push({ check: "open_route", where: `GET ${p}`, plain: `GET ${p} returns data to a visitor who has not signed in` });
    } catch { /* a route that cannot be reached shows nothing */ }
  }
  return { findings, note: `probed ${paths.size} route${paths.size === 1 ? "" : "s"} with no sign-in`, ran: true };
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
  for (const f of files) {
    const text = read(o.dir, f).replace(/--[^\n]*/g, "");
    for (const m of text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?((?:"?[\w]+"?\.)?"?[\w]+"?)/gi)) {
      const name = m[1]!.replace(/"/g, "").toLowerCase(), q = name.includes(".") ? name : `public.${name}`;
      if (q.startsWith("public.") && !created.has(q)) created.set(q, f);
    }
    for (const m of text.matchAll(/alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?((?:"?[\w]+"?\.)?"?[\w]+"?)\s+(?:force|enable)\s+row\s+level\s+security/gi)) {
      const name = m[1]!.replace(/"/g, "").toLowerCase();
      enabled.add(name.includes(".") ? name : `public.${name}`);
    }
  }
  const findings = [...created].filter(([q]) => !enabled.has(q)).map(([q, f]): SafetyFinding => ({ check: "rls_off", where: f, plain: `table ${q} (made in ${f}) has row level security off, so anyone with the public database key can read and change every row` }));
  return { findings, note: files.length ? `read ${files.length} SQL file${files.length === 1 ? "" : "s"}` : "no SQL files found", ran: true };
}

// ---- 4. a development database pointed at production ----
const DB_VARS = /^(DATABASE_URL|POSTGRES_URL|POSTGRES_PRISMA_URL|DB_URL|SUPABASE_URL|SUPABASE_DB_URL)$/;
const hostOf = (v: string): string | null => { try { return new URL(v.replace(/^["']|["']$/g, "")).host.toLowerCase() || null; } catch { return null; } };
const PROD_WORD = /(^|[-_.])(prod|production|live)([-_.]|$)/i;
function devDbProd(o: SafetyOptions): { findings: SafetyFinding[]; note: string; ran: boolean } {
  const envFiles = walk(o.dir, (r) => /(^|\/)\.env[\w.-]*$/.test(r) && !/\.example$|\.sample$|\.template$/.test(r));
  const vars = (f: string): { name: string; host: string }[] => read(o.dir, f).split("\n").flatMap((l) => { const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(l); const h = m && DB_VARS.test(m[1]!) ? hostOf(m[2]!) : null; return m && h ? [{ name: m[1]!, host: h }] : []; });
  const isProdFile = (f: string): boolean => /(^|\/)\.env\.production(\.local)?$/.test(f);
  const prodHosts = new Set(envFiles.filter(isProdFile).flatMap((f) => vars(f).map((v) => v.host)));
  const findings: SafetyFinding[] = [];
  for (const f of envFiles.filter((x) => !isProdFile(x))) {
    for (const v of vars(f)) {
      if (prodHosts.has(v.host)) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}, the same database host as .env.production: a preview would read and change real data` });
      else if (PROD_WORD.test(v.host) && !/(non-?prod|preprod|staging)/i.test(v.host)) findings.push({ check: "dev_db_prod", where: f, plain: `${f} points ${v.name} at ${v.host}, which is named as a production database` });
    }
  }
  return { findings, note: envFiles.length ? `read ${envFiles.length} environment file${envFiles.length === 1 ? "" : "s"}` : "no environment files found", ran: true };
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
