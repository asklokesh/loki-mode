// The secrets broker (#1007): values a deploy, a migration or a service test needs, kept outside every agent session. New file: util/credential_env.ts
// decides which names a session may see; nothing owned values a person hands to Loki.
//   ~/.loki/secrets/<repository>/<target>.<environment>.json   0600, each value encrypted with the key in ~/.loki/keys/secrets.key
// (where the sealed document is kept is ship/secret_stores.ts: a file by default, or the keychain, Kubernetes or a company vault, LOKI_SECRET_STORE)
// Both folders are on the credential list every session is refused (util/credential_env.ts HOME_CREDENTIAL_STORES). A person types values into a form
// on this machine's loopback address, or pipes one in; a value is never an argument, never printed, and never written to a record, an event or a log.
// Each value names the steps it is for, and only those steps get it, in the environment of the one child they start, with that child's output masked.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { maskOutbound } from "../util/redact.ts";
import { recordDir as recordDirOf, repoId, withGate, writeAtomic } from "../util/repo_record.ts";
import type { Environment } from "./ledger.ts";
import { offSentence, partOff } from "../util/parts_off.ts";
import { fileKeyPath, lokiHome, namedSecretValues, secretStore } from "./secret_stores.ts";
import { productionPolicy, type SecretsFromSpec } from "./targets.ts";

export const STEPS = ["deploy", "migrations", "tests", "checks"] as const;
export type Step = (typeof STEPS)[number];
export const isStep = (v: unknown): v is Step => (STEPS as readonly unknown[]).includes(v);

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const DAY_S = 86_400;
/** A shorter value cannot be masked in output without breaking the words around it. */
const MASK_MIN = 4;
/** The longest a production credential may live: a standing one is refused, so Loki never holds lasting production access. */
export const PRODUCTION_MAX_S = DAY_S;
/** Names a child needs to run at all or that would change what runs: a stored secret may not take one over. */
const RESERVED = new Set(["PATH", "HOME", "SHELL", "USER", "TMPDIR", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "BASH_ENV", "ENV"]);

export interface Place { recordDir: string; target: string; environment: Environment }
interface Entry { value: string; steps: Step[]; by: string; set_at: string; expires_at: string | null }
interface Store { v: 1; entries: Record<string, Entry> }
/** What may be shown of a secret: everything but its value. */
export interface SecretView { name: string; steps: Step[]; by: string; set_at: string; expires_at: string | null }

const keyFile = (env: NodeJS.ProcessEnv): string => join(lokiHome(env), "keys", "secrets.key");
/** The record folder below ~/.loki/repos as one name, so a value belongs to one repository. */
const repoPart = (recordDir: string): string => encodeURIComponent(recordDir.split("/.loki/repos/").pop()!);
const keyOf = (p: Place): string => `${repoPart(p.recordDir)}/${p.target}.${p.environment}`;
/** Where the document of a place is kept by the file store; also the name of its gate, whichever store holds the document. */
export const storeFile = (p: Place, env: NodeJS.ProcessEnv = process.env): string => fileKeyPath(keyOf(p), env);

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function storeKey(env: NodeJS.ProcessEnv): Buffer {
  const file = keyFile(env);
  privateDir(dirname(file));
  return withGate(`${file}.gate`, () => {
    if (!existsSync(file)) writeAtomic(file, randomBytes(32).toString("hex"));
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
    if (key.length !== 32) throw new Error(`${file} is not a secrets key; remove it and set the secrets again`);
    return key;
  });
}

export function seal(value: string, name: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}

export function unseal(sealed: string, name: string, key: Buffer): string {
  const [iv, tag, body] = sealed.split(".").map((s) => Buffer.from(s, "base64"));
  const d = createDecipheriv("aes-256-gcm", key, iv!);
  d.setAAD(Buffer.from(name));
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
}

function parseStore(doc: string, where: string): Store {
  const j = JSON.parse(doc) as Store;
  if (j.v !== 1 || typeof j.entries !== "object") throw new Error(`${where} is not a secrets document Loki can read`);
  return j;
}

/** Reads the document from the store, drops every value whose time is over, applies f, and writes it back when anything changed. */
function change<T>(p: Place, env: NodeJS.ProcessEnv, now: Date, f: (s: Store) => T): T {
  const file = storeFile(p, env), key = keyOf(p), store = secretStore(env);
  privateDir(join(lokiHome(env), "secrets"));
  privateDir(dirname(file));
  return withGate(`${file}.gate`, () => {
    const doc = store.read(key);
    const s: Store = doc === null ? { v: 1, entries: {} } : parseStore(doc, `The ${store.name} secret store's document for ${p.target}.${p.environment}`);
    const before = JSON.stringify(s);
    for (const [name, e] of Object.entries(s.entries)) {
      if (e.expires_at && Date.parse(e.expires_at) <= now.getTime()) delete s.entries[name];
    }
    const out = f(s);
    if (JSON.stringify(s) !== before) {
      if (Object.keys(s.entries).length) store.write(key, `${JSON.stringify(s)}\n`);
      else if (doc !== null) store.remove(key);
    }
    return out;
  });
}

/** "90s", "30m", "8h", "2d" in seconds, or null. */
export function lifetimeS(text: string): number | null {
  const m = /^(\d{1,5})([smhd])$/.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]) * { s: 1, m: 60, h: 3600, d: DAY_S }[m[2] as "s" | "m" | "h" | "d"];
  return n > 0 ? n : null;
}

/** Why a secret may not be stored as asked, or null. */
export function secretProblem(a: { name: string; environment: Environment; steps: readonly Step[]; lifetime_s: number | null }): string | null {
  if (!NAME.test(a.name)) return "a secret's name is 1 to 64 capital letters, digits and _, starting with a letter";
  if (RESERVED.has(a.name)) return `${a.name} is a name the step itself needs, so a secret may not use it`;
  if (a.steps.length === 0) return `say which step it is for: ${STEPS.join(", ")}`;
  if (a.environment !== "production") return null;
  if (a.steps.includes("tests")) return "a production secret is never given to tests: store a preview or staging one for them";
  if (a.lifetime_s === null) return "a production secret needs an end: --expires 1h (at most 24h), so Loki never holds standing production access";
  return a.lifetime_s > PRODUCTION_MAX_S ? "a production secret may live at most 24h" : null;
}

export function putSecret(p: Place, a: { name: string; value: string; steps: Step[]; by: string; lifetime_s: number | null }, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): void {
  const why = secretProblem({ ...a, environment: p.environment });
  if (why) throw new Error(why);
  if (!a.value || a.value.length > 16_384 || a.value.includes("\0")) throw new Error(`${a.name} is empty or longer than 16 KB, so it was not stored`);
  if (a.value.trim().length < MASK_MIN) throw new Error(`${a.name} is shorter than ${MASK_MIN} characters, so it could not be told from other text and masked: it was not stored`);
  const key = storeKey(env);
  const expires_at = a.lifetime_s === null ? null : new Date(now.getTime() + a.lifetime_s * 1000).toISOString();
  change(p, env, now, (s) => {
    s.entries[a.name] = { value: seal(a.value, a.name, key), steps: [...a.steps], by: a.by, set_at: now.toISOString(), expires_at };
  });
}

export function removeSecret(p: Place, name: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): boolean {
  return change(p, env, now, (s) => {
    const had = name in s.entries;
    delete s.entries[name];
    return had;
  });
}

export function listSecrets(p: Place, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): SecretView[] {
  return change(p, env, now, (s) => Object.entries(s.entries).map(([name, e]) => ({ name, steps: e.steps, by: e.by, set_at: e.set_at, expires_at: e.expires_at })));
}

/** The values one step gets. Nothing outside this folder reads them, and every caller passes them to runStep or to one request header. */
export function secretsFor(p: Place, step: Step, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Record<string, string> {
  return change(p, env, now, (s) => {
    const mine = Object.entries(s.entries).filter(([, e]) => e.steps.includes(step));
    if (!mine.length) return {};
    const key = storeKey(env);
    return Object.fromEntries(mine.map(([name, e]) => [name, unseal(e.value, name, key)]));
  });
}

/** The values one step gets: the keys of the Secret a target named for it (secrets_from, read only; its steps default to deploy), then the stored values on top,
 *  so a value a person stored wins. A production place never gives tests a value, as secretProblem says. Throws one plain sentence when the Secret cannot be read
 *  or holds a name a step may not take or a value too short to mask, so a step never runs with half its keys. */
export function stepSecrets(p: Place, target: { secrets_from?: SecretsFromSpec } | null, step: Step, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Record<string, string> {
  const stored = secretsFor(p, step, env, now);
  const from = target?.secrets_from;
  if (!from || !(from.steps ?? ["deploy"]).includes(step) || (p.environment === "production" && step === "tests")) return stored;
  if (partOff("secrets/kubernetes-secret", env)) throw new Error(offSentence("secrets/kubernetes-secret"));
  const named = namedSecretValues({ name: from.kubernetes_secret, ...(from.namespace ? { namespace: from.namespace } : {}), ...(from.context ? { context: from.context } : {}) }, env);
  const taken: Record<string, string> = {};
  for (const [name, value] of Object.entries(named)) {
    if (!NAME.test(name)) continue; // a key that cannot be an environment variable, such as tls.crt, is not a value for a step
    if (RESERVED.has(name)) throw new Error(`the Secret ${from.kubernetes_secret} holds a key named ${name}, which the step itself needs, so no value was given; rename the key`);
    if (value !== "" && value.trim().length < MASK_MIN) throw new Error(`the key ${name} of the Secret ${from.kubernetes_secret} is shorter than ${MASK_MIN} characters, so it could not be kept out of what a step prints and no value was given; make it longer, or take it out of the Secret`);
    taken[name] = value;
  }
  return { ...taken, ...stored };
}

/** The values stored for step "tests" in the preview and staging places of this repository's record, for the checks that need a service. Never production
 *  (secretProblem refuses a production secret for tests). A store that cannot answer throws, and the caller gives the checks nothing. */
export function testValues(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Record<string, string> {
  let targets: string[] = [];
  try { targets = productionPolicy(repoDir).targets.map((t) => t.name); } catch { /* no readable policy: no targets, so no values */ }
  if (!targets.length) return {};
  const recordDir = recordDirOf(repoId(repoDir), env), out: Record<string, string> = {};
  for (const environment of ["preview", "staging"] as const) {
    for (const target of targets) Object.assign(out, secretsFor({ recordDir, target, environment }, "tests", env, now));
  }
  return out;
}

/** The text with every given value, also without the spaces and the newline around it, each line of a value of several lines (not the frame lines of a PEM key), and their common encodings, replaced by
 *  [NAME], the longest first, so a value that begins with another one leaves no tail; nothing else is changed. */
export function maskExact(text: string, values: Record<string, string>): string {
  const named = new Map<string, string>();
  for (const [name, v] of Object.entries(values)) {
    const lines = v.includes("\n") ? v.split(/\r?\n/).filter((l) => l.length >= 8 && !/^-----(BEGIN|END) [A-Z0-9 ]+-----$/.test(l)) : [];
    const forms = [v, v.trim(), ...lines].flatMap((x) => [x, encodeURIComponent(x), Buffer.from(x).toString("base64"), Buffer.from(x).toString("base64").replace(/=+$/, ""), Buffer.from(x).toString("base64url"), JSON.stringify(x).slice(1, -1)]);
    for (const f of forms) if (f.length >= MASK_MIN && !named.has(f)) named.set(f, name);
  }
  let out = text;
  for (const [f, name] of [...named].sort((a, b) => b[0].length - a[0].length)) out = out.split(f).join(`[${name}]`);
  return out;
}
/** maskExact, then the general secret rules (util/redact.ts). */
export function maskValues(text: string, values: Record<string, string>): string {
  return maskOutbound(maskExact(text, values));
}

export interface StepRun { code: number; stdout: string; stderr: string }
const OUTPUT_MAX = 2_000_000;
/** Runs one child with only what it needs from this environment plus the step's values, and returns its output masked. Never throws. */
export function runStep(argv: readonly string[], o: { cwd: string; secrets: Record<string, string>; extra?: Record<string, string>; timeoutMs: number; env?: NodeJS.ProcessEnv; /** stdout as printed, for a caller that only compares it: never show or keep it */ raw?: boolean }): Promise<StepRun> {
  const base = o.env ?? process.env;
  const plain = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"].flatMap((k) => (base[k] ? [[k, base[k]!]] : [])));
  return new Promise((done) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const p = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: { ...plain, ...o.extra, ...o.secrets }, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs);
    const keep = (to: Buffer[]) => (b: Buffer) => {
      size += b.length;
      if (size <= OUTPUT_MAX) to.push(b);
    };
    const end = (code: number, note = ""): void => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString("utf8");
      done({ code, stdout: o.raw ? text : maskValues(text, o.secrets), stderr: maskValues(Buffer.concat(err).toString("utf8") + note, o.secrets) });
    };
    p.stdout.on("data", keep(out));
    p.stderr.on("data", keep(err));
    p.stdin.on("error", () => undefined);
    p.stdin.end();
    p.on("error", (e) => end(127, e.message));
    p.on("close", (code) => end(code ?? 1));
  });
}

// ---------- the form ----------

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, body: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#111;background:#fff}label{display:block;margin:1.25rem 0 .25rem;font-weight:600}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem;border:1px solid #767676;border-radius:6px}button{margin-top:1.5rem;font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#111;color:#fff}:focus-visible{outline:3px solid #2563eb;outline-offset:2px}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

export interface FormAsk { place: Place; names: string[]; steps: Step[]; by: string; lifetime_s: number | null }
/** Serves one form at a one-time address on 127.0.0.1, stores what the person submits and ends. `done` is the names stored, or null when nobody
 *  answered in time. A request that names another host, comes from another page or does not know the address is refused. */
export function openForm(a: FormAsk, o: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): { url: string; done: Promise<string[] | null>; close: () => void } {
  const env = o.env ?? process.env;
  for (const name of a.names) {
    const why = secretProblem({ name, environment: a.place.environment, steps: a.steps, lifetime_s: a.lifetime_s });
    if (why) throw new Error(why);
  }
  const path = `/${randomBytes(24).toString("hex")}`;
  let finish: (v: string[] | null) => void = () => undefined;
  const done = new Promise<string[] | null>((r) => {
    finish = r;
  });
  const reply = (status: number, title: string, body: string): Response => new Response(page(title, body), { status, headers: HEADERS });
  const where = `${a.place.target}, ${a.place.environment}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 400_000,
    async fetch(req) {
      const own = `127.0.0.1:${server.port}`;
      if (req.headers.get("host") !== own || new URL(req.url).pathname !== path) return reply(404, "Not found", "<p>There is nothing here.</p>");
      if (req.method === "GET") {
        const fields = a.names.map((n) => `<label for="${esc(n)}">${esc(n)}</label><input id="${esc(n)}" name="${esc(n)}" type="password" autocomplete="off" required>`).join("");
        return reply(200, "Secrets for Loki", `<p>For ${esc(where)}. Used only by: ${esc(a.steps.join(", "))}.${a.lifetime_s ? ` Removed after ${Math.round(a.lifetime_s / 60)} minutes.` : ""}</p><p>No agent session, record or log ever holds these values.</p><form method="post" action="${path}">${fields}<button type="submit">Save</button></form>`);
      }
      const origin = req.headers.get("origin");
      if (req.method !== "POST" || (origin !== null && origin !== "null" && origin !== `http://${own}`)) return reply(405, "Not saved", "<p>Open the form again and submit it from there.</p>");
      const form = new URLSearchParams(await req.text());
      const missing = a.names.filter((n) => !form.get(n));
      if (missing.length) return reply(400, "Not saved", `<p>Still empty: ${esc(missing.join(", "))}. Go back and fill them in.</p>`);
      try {
        for (const name of a.names) putSecret(a.place, { name, value: form.get(name)!, steps: a.steps, by: a.by, lifetime_s: a.lifetime_s }, env);
      } catch (e) {
        return reply(400, "Not saved", `<p>${esc((e as Error).message)}</p>`);
      }
      finish(a.names);
      return reply(200, "Saved", "<p>You can close this page.</p>");
    },
  });
  const timer = setTimeout(() => finish(null), o.timeoutMs ?? 600_000);
  const close = (): void => {
    clearTimeout(timer);
    finish(null);
    void server.stop();
  };
  void done.then(() => {
    clearTimeout(timer);
    setTimeout(() => void server.stop(), 200);
  });
  return { url: `http://127.0.0.1:${server.port}${path}`, done, close };
}
