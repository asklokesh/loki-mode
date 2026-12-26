// Signing in on this machine, and opening the Hub to a network. New file: no route file owns the door (auth.ts holds the guards only).
//  - GET /auth/door tells the sign-in page what it can offer; POST /open/ask and GET /open/ask/:id let a new browser (or a computer) ask a person to let it in.
//  - share.json may name a carrier program (server/carrier.ts) that brings the listener to an outside address; this computer only sets it.
//  - /v1/open/asks is where the person answers; /v1/sessions lists and ends sign-ins; /v1/share turns the network door on and off (loopback app, owner only).
// A browser never gets the Hub's own token: an allowed ask mints its own lkb_ sign-in (auth.ts mintBrowser).
import { createHash, randomBytes, randomInt, X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { and, desc, eq, isNull, like, or } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { apiTokens, hubBrowsers } from "../../db/schema.ts";
import { createToken, ROLE_SCOPES, type Scope } from "../../db/tenancy.ts";
import { companies, domainsSet } from "../../db/people.ts";
import { nearIp } from "../../../../../loki-ts/src/integrations/a2a.ts";
import { audit } from "../audit.ts";
import { carrierArgv, commandCarrier, type Carrier } from "../carrier.ts";
import { browserIdOf, browserLabel, hostName, mintBrowser, OPEN_LINK_MS, peerIp, peerIsLoopback, phoneLink, requiredScope, tokenMatches } from "../auth.ts";
import { awayStore, currentActor } from "../actor.ts";
import { peerOf, screenPossible, askOnScreen, type PeerResult } from "../peer.ts";
import type { RouteCtx } from "./index.ts";

/** The port the network listener takes when the share file names none. */
export const SHARE_PORT = 47822;

// ---- the share file: share.json beside the Hub token (0600) ----
export interface ShareFile { on: boolean; port: number; names: string[]; cert_file: string | null; key_file: string | null; public_url: string | null; carrier: string | null; /** the address the owner gave for the carrier */ away_address: string | null; away_url: string | null; away_pid: number | null; away_since: string | null; /** the address before, so away_since moves only when it changes */ away_last: string | null }
const NO_SHARE: ShareFile = { on: false, port: SHARE_PORT, names: [], cert_file: null, key_file: null, public_url: null, carrier: null, away_address: null, away_url: null, away_pid: null, away_since: null, away_last: null };
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
/** The share file as it is on disk; a missing or unreadable file is "off". */
export function readShare(file: string | null | undefined): ShareFile {
  if (!file) return { ...NO_SHARE };
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const port = Number(j.port);
    return { on: j.on === true, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : SHARE_PORT, names: Array.isArray(j.names) ? j.names.filter((n): n is string => typeof n === "string") : [], cert_file: str(j.cert_file), key_file: str(j.key_file), public_url: str(j.public_url), carrier: str(j.carrier), away_address: str(j.away_address), away_url: str(j.away_url), away_pid: typeof j.away_pid === "number" && j.away_pid > 1 ? j.away_pid : null, away_since: str(j.away_since), away_last: str(j.away_last) };
  } catch { return { ...NO_SHARE }; }
}
function writeShare(file: string, s: ShareFile): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
/** The IPv4 addresses of this machine other machines may use, never loopback or link-local. */
const machineAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) out.push(a.address);
  return [...new Set(out)];
};
const shortName = (): string => hostname().split(".")[0]!.toLowerCase();
// ---- away from home: the one carrier of this process. Both apps of the process read its host from here ----
// carries: a carrier was started here and none was turned off since; a program that ended may have left one of its own behind
let carried: { run: Carrier; pid: number | null; port: number; host: string | null } | null = null, exitHooked = false, carries = false;
const hostOf = (url: string): string | null => { try { return hostName(new URL(url).host); } catch { return null; } };
/** True when a request to the network listener is taken as one from outside: this Hub started a carrier and the connection is from this computer, where the carrier runs. No header takes part. */
export const cameAway = (c: Context): boolean => carries && fromHere(c);
const fromHere = (c: Context): boolean => peerIsLoopback(c) || Object.values(networkInterfaces()).some((l) => l?.some((a) => a.address.replace(/%.*$/, "") === (peerIp(c) ?? "").replace(/^::ffff:|%.*$/g, "")));
/** Whether that request came over https: the carrier's address is an https one, which the Hub read from the carrier it started or its owner gave. A forwarded header can only say no. */
export const awaySecure = (c: Context): boolean => cameAway(c) && !!carried?.host && hostName(c.req.header("host")) === carried.host && (c.req.header("x-forwarded-proto") ?? "https") === "https";
/** The page, its files, the sign-in page's one read and the one-time link: all that is answered through the away address without a sign-in, with a station's signed answer (auth.ts STATION_CALL). */
const AWAY_OPEN = /^\/(?:index\.html|manifest\.webmanifest|sw\.js|assets\/[^/]+|icons\/[^/]+|auth\/door|open\/[^/]+)?$/;
/** Settings with no administrator's scope of their own; the administrator's writes are all settings but the few that steer work. */
const HOME_ROUTES = /^\/v1\/(share|backup|config|keys|workspace|orgs|setup|service|import|edge|events\/out|audit\/streams|queue\/settings|runners|open\/asks|knowledge\/connect|org\/sign-in|repos\/add|repo\/instructions|connections|providers)(\/|$)/;
const AWAY_WORK = /^\/v1\/(stop\/[^/]+\/lift|stations\/asks\/[^/]+\/lift|backlog\/(sort|take)|org\/ready(\/(scan|stop))?|ship\/journeys\/(confirm|remove))\/?$/;
/** The door of the away address, before every other route of the network app: signed in, or one of the few things above. `guard` is the app's own sign-in check. */
export const awayDoor = (guard: MiddlewareHandler): MiddlewareHandler => async (c, next) => {
  if (!cameAway(c)) return next();
  const p = c.req.path, read = c.req.method === "GET" || c.req.method === "HEAD";
  return awayStore.run(true, () => (/^\/v1\//.test(p) || (read && AWAY_OPEN.test(p)) ? next() : guard(c, next)));
};
/** After the sign-in: what only the owner changes at this computer stays there. */
export const awayKeeps: MiddlewareHandler = async (c, next) => {
  const p = c.req.path, read = c.req.method === "GET" || c.req.method === "HEAD";
  const home = /^\/(scim|v1\/(share|config|keys|service))(\/|$)/.test(p) || (!read && !AWAY_WORK.test(p) && (HOME_ROUTES.test(p) || requiredScope(c.req.method, p) === "org:admin"));
  return home && cameAway(c) ? c.json({ error: "This is changed on the computer that runs this Hub, not through its away address.", code: "home_only" }, 403) : next();
};
function endCarried(): void {
  const was = carried;
  carried = null;
  if (was?.pid) was.run.stop(was.pid);
}
/** A carrier left by a Hub that was killed: ended only when that process id still runs this very command. */
function endLeft(s: ShareFile): void {
  if (!s.away_pid || !s.carrier) return;
  const r = spawnSync("ps", ["-p", String(s.away_pid), "-o", "command="], { encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim() === carrierArgv(s.carrier, s.port).join(" ")) { try { process.kill(s.away_pid); } catch { /* gone */ } }
}
const awayState = (s: ShareFile): "unset" | "on" | "waiting" | "stopped" => (!s.carrier ? "unset" : s.away_url ? "on" : carried?.pid ? "waiting" : "stopped");
/** Ends the carrier that runs and starts the one share.json names, when the listener it carries is up in this process. Never waits for the address. */
function carry(file: string, listening: number | null, note: (result: "intent" | "ok" | "failed", detail: string) => void): void {
  endCarried();
  carries = false;
  const write = (change: Partial<ShareFile>): void => { try { writeShare(file, { ...readShare(file), ...change }); } catch { /* the folder is gone */ } };
  const s = readShare(file);
  if (s.away_url || s.away_pid) write({ away_url: null, away_pid: null });
  if (!s.on || !s.carrier || s.port !== listening) return;
  note("intent", "start the carrier");
  const mine: NonNullable<typeof carried> = { run: null as unknown as Carrier, pid: null, port: s.port, host: s.away_address ? hostOf(s.away_address) : null };
  mine.run = commandCarrier(s.carrier, {
    address: s.away_address,
    onStart: (pid) => { mine.pid = pid; write({ away_pid: pid }); },
    onExit: (_pid, last) => {
      if (carried !== mine) return;
      carried = null;
      write({ away_url: null, away_pid: null });
      note("failed", `the carrier ended${last ? `: ${last.slice(0, 300)}` : ""}`);
    },
  });
  carried = mine;
  carries = true;
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", endCarried);
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => { endCarried(); process.kill(process.pid, sig); });
  }
  mine.run.start(s.port).then(({ url }) => {
    if (carried !== mine) return;
    mine.host = hostOf(url);
    const now = readShare(file);
    write({ away_url: url, away_last: url, away_since: url === now.away_last && now.away_since ? now.away_since : new Date().toISOString() });
    note("ok", `on at ${url}`);
  }).catch((e: Error) => {
    if (carried !== mine) return; // ended on purpose, or onExit has written it down
    carried = null;
    write({ away_url: null, away_pid: null });
    note("failed", e.message.slice(0, 300));
  });
}
/** The names the second listener answers to: this machine's addresses, its host name, host name.local, the names the owner added and the public address. A function, so a changed address is followed. */
export const farHosts = (share: Pick<ShareFile, "names" | "public_url">): ((c: Context) => ReadonlySet<string>) => (c) => {
  const set = new Set<string>(["127.0.0.1", "localhost", "::1", hostname().toLowerCase(), shortName(), `${shortName()}.local`, ...share.names.map((n) => n.toLowerCase())]);
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) set.add(a.address.replace(/%.*$/, "").toLowerCase());
  const pub = share.public_url ? hostName(new URL(share.public_url).host) : null;
  if (pub) set.add(pub);
  if (carried?.host && cameAway(c)) set.add(carried.host); // named by another machine, or with no carrier running, the away address is refused
  return set;
};

/** The address the page that sent this request was opened at: its Origin when that names this same host (behind a proxy that ends TLS only the Origin knows it is https), else the request's. */
export function cameTo(c: Context): string {
  const own = new URL(c.req.url).origin;
  try { const o = new URL(c.req.header("origin") ?? ""); return o.host === (c.req.header("host") ?? "").toLowerCase() ? o.origin : own; } catch { return own; }
}
/** Where people reach this Hub, for links it hands out: the address its owner named, else where it is open on the network, else where this request came. */
export function hubAddress(ctx: Pick<RouteCtx, "publicUrl" | "shareFile" | "loopback">, c: Context): { url: string; /** only this computer can open it */ here: boolean } {
  const share = readShare(ctx.shareFile), named = ctx.publicUrl ?? (share.on ? share.public_url : null);
  if (named) return { url: named, here: false };
  const at = share.on ? networkAddresses(share)[0] : undefined;
  return at ? { url: at.url, here: false } : { url: cameTo(c), here: !!ctx.loopback };
}
/** True when an address works on this network only (a private number address, a .local name, a bare name), so a service on the internet cannot send to it. */
export function onlyNear(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return isIP(host) ? nearIp(host) : !host.includes(".") || host.endsWith(".local");
}
/** The addresses the network listener answers at: a name the owner added first when there is a certificate (it is made for a name), then this machine's addresses and its .local name. */
export function networkAddresses(s: ShareFile): { url: string; kind: "ip" | "name" }[] {
  const secure = !!(s.cert_file && s.key_file), at = (n: string, kind: "ip" | "name") => ({ url: `${secure ? "https" : "http"}://${n}:${s.port}`, kind });
  const own = s.names.map((n) => at(n, "name")), ips = machineAddresses().map((n) => at(n, "ip")), local = s.names.includes(`${shortName()}.local`) ? [] : [at(`${shortName()}.local`, "name")];
  return secure ? [...own, ...ips, ...local] : [...ips, ...own, ...local];
}

/** The https address a phone on the network opens: the public address when it is https, else a number address with a certificate made here (a name may not be known on the phone) or the name the owner's own is for. */
function phoneAddress(file: string, s: ShareFile): string | null {
  if (s.public_url?.startsWith("https://")) return s.public_url;
  if (!s.cert_file || !s.key_file) return null;
  const all = networkAddresses(s);
  return ((madeHere(file, s) ? all.find((a) => a.kind === "ip") : undefined) ?? all[0])?.url ?? null;
}

// ---- the certificate this computer makes for itself (loki dashboard share --phone): loki-made-cert.pem and its key (0600) beside share.json ----
const CERT_DAYS = 397, RENEW_MS = 30 * 86_400_000, HOST_NAME = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const madeCert = (file: string) => ({ cert_file: join(dirname(file), "loki-made-cert.pem"), key_file: join(dirname(file), "loki-made-key.pem") });
export const madeHere = (file: string | null, s: Pick<ShareFile, "cert_file">): boolean => !!file && s.cert_file === madeCert(file).cert_file;
const NO_OPENSSL = "This computer has no openssl, so Loki cannot make a certificate. Give one of your own: loki dashboard share --phone --cert FILE --key FILE";
/** Makes the certificate of this computer (again) when share uses it and it is missing, ends within 30 days or lacks an address or name of now. True when it was made. Any other certificate is never touched. */
export function freshCert(file: string, s: ShareFile): boolean {
  if (!madeHere(file, s)) return false;
  const { cert_file, key_file } = madeCert(file), own = shortName();
  const want = [...new Set([...machineAddresses(), `${own}.local`, ...s.names.map((n) => n.toLowerCase())])].filter((n) => n.length <= 253 && HOST_NAME.test(n));
  try {
    const x = new X509Certificate(readFileSync(cert_file)), has = new Set((x.subjectAltName ?? "").split(/,\s*/).map((n) => n.replace(/^(DNS|IP Address):/, "").toLowerCase()));
    if (existsSync(key_file) && Date.parse(x.validTo) - Date.now() > RENEW_MS && want.every((n) => has.has(n))) return false;
  } catch { /* none yet, or unreadable: made below */ }
  const dir = mkdtempSync(join(dirname(file), "making-cert-")), at = (n: string): string => join(dir, n); // 0700, on the same disk as the final names
  try {
    // the names go in a config file: LibreSSL of macOS has no -addext in every version
    const alt = want.map((n, i) => `${isIPv4(n) ? "IP" : "DNS"}.${i + 1} = ${n}`).join("\n");
    writeFileSync(at("req.cnf"), `[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = ext\n[dn]\nO = Loki Hub, made by this computer\nCN = Loki Hub\n[ext]\nbasicConstraints = critical, CA:FALSE\nkeyUsage = critical, digitalSignature, keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = @alt\n[alt]\n${alt}\n`, { mode: 0o600 });
    writeFileSync(at("key.pem"), "", { mode: 0o600 });
    const args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", String(CERT_DAYS), "-config", at("req.cnf"), "-keyout", at("key.pem"), "-out", at("cert.pem")];
    let r = spawnSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") r = spawnSync("/usr/bin/openssl", args, { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    if (r.error) throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? NO_OPENSSL : `openssl could not run: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`openssl did not make the certificate: ${(r.stderr ?? "").trim().split("\n").at(-1)?.slice(0, 200) || `it ended with ${r.status}`}`);
    new X509Certificate(readFileSync(at("cert.pem")));
    chmodSync(at("key.pem"), 0o600);
    renameSync(at("key.pem"), key_file);
    renameSync(at("cert.pem"), cert_file);
    return true;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** True when this credential may make a sign-in for somebody (an invite, a sign-in link): the owner, or one that holds all its role does and is no connected computer's. */
export function mayMakeSignIn(db: RouteCtx["db"], a: ReturnType<typeof currentActor>): boolean {
  if (!a || a.kind === "owner") return true;
  return ROLE_SCOPES[a.role].every((s) => a.scopes.includes(s)) && !db.select({ n: apiTokens.name }).from(apiTokens).where(eq(apiTokens.id, a.tokenId)).get()?.n.startsWith("computer-");
}

// ---- asks: a browser (or a computer) asks a person to let it in. In memory, ten minutes. One browser waits at a time, because its question opens a window on
// the person's screen; computers wait side by side, each found by its own code, so nobody without a sign-in can keep another person waiting ----
interface Ask { id: string; kind: "browser" | "computer"; /** the browser that asks; 0 for a computer */ pid: number; code: string; program: string; name: string; asked_at: string; expires: number; secret: string; state: "waiting" | "allowed" | "refused" | "ended"; token?: string; stop?: AbortController; /** answers that named another code */ wrong?: number }
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeCode = (): string => { const p = (): string => Array.from({ length: 3 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join(""); return `${p()}-${p()}`; };
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const tidy = (v: unknown, fallback: string): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>"`\\]/g, "").trim().slice(0, 60) : "") || fallback;
const FORWARDED = ["forwarded", "x-forwarded-for", "x-real-ip", "via"];

/** The person whose sign-in answers a computer's ask. */
interface Person { orgId: string; userId: string; scopes: Scope[]; expiresAt: string | null }

/** Per app: the browser asks waiting on its owner, for the event stream (routes/stream.ts). */
export const waitingBrowsers = new WeakMap<object, () => string>();

/** What the tests may replace: the lookup of the process on the other end, and the window of the operating system. */
export interface DoorSeams { peer?: (c: Context) => Promise<PeerResult>; screen?: { possible: () => Promise<boolean>; ask: (text: string, stop: AbortSignal) => Promise<boolean> | null } }

export function mount(ctx: RouteCtx): void {
  const { app, act, db, sqlite } = ctx, loopback = !!ctx.loopback, owner = ctx.owner ?? "owner";
  const seam = ctx.door ?? {};
  const peer = seam.peer ?? peerOf, screenOk = seam.screen?.possible ?? screenPossible, screenAsk = seam.screen?.ask ?? askOnScreen;
  const shareFile = ctx.shareFile ?? null;
  const asks = new Map<string, Ask>();
  const note = (result: "intent" | "ok" | "failed", detail: string): void => { try { audit(db, { actor: "service:door", kind: "away.start", result, detail }); } catch { /* the store is closed */ } };
  // the port of the listener this process opens (serve.ts reads the same file at start); null: there is none to carry
  const first = !ctx.far && shareFile ? readShare(shareFile) : null;
  const listening = first?.on ? first.port : null;
  const carryNow = (): void => carry(shareFile!, ctx.shareState?.problem ? null : listening, note);
  if (first?.carrier) {
    endLeft(first);
    setTimeout(carryNow, 0); // after serve.ts has said whether the listener is up
  }
  /** The asks a person can still answer. One past its ten minutes ends here and is forgotten ten minutes later. */
  const live = (kind: Ask["kind"]): Ask[] => {
    for (const [id, a] of asks) {
      if (a.state === "waiting" && Date.now() > a.expires) { a.stop?.abort(); a.state = "ended"; }
      if (Date.now() > a.expires + OPEN_LINK_MS) asks.delete(id);
    }
    return [...asks.values()].filter((a) => a.kind === kind && a.state === "waiting");
  };
  waitingBrowsers.set(app, () => live("browser").map((x) => x.id).join());
  const liveBrowser = (): boolean => { try { return !!db.select({ id: hubBrowsers.id }).from(hubBrowsers).where(isNull(hubBrowsers.revokedAt)).limit(1).get(); } catch { return false; } };
  const ownPort = (c: Context): number | undefined => { const p = (c.env as { port?: unknown } | undefined)?.port; return typeof p === "number" ? p : undefined; };

  // ---- what the sign-in page may offer ----
  app.get("/auth/door", async (c) => {
    if (ctx.far && cameAway(c)) return c.json({ here: false, ways: [], setup: false, shared: true, company: [], discover: false, hub: null }, 200, { "cache-control": "no-store" }); // no name to a stranger
    const here = loopback && ctx.peerIsLoopback(c);
    const ways: ("tab" | "screen")[] = [];
    if (here) { if (liveBrowser()) ways.push("tab"); if (await screenOk()) ways.push("screen"); }
    let company: { org: string; name: string; url: string }[] = [], discover = false, setup = false;
    try {
      company = companies(db).map((r) => ({ ...r, url: `/auth/login?org=${encodeURIComponent(r.org)}` }));
      discover = domainsSet(db);
      setup = !loopback && !ctx.far && !!ctx.tenancy && company.length === 0 && !sqlite!.query("select 1 from memberships limit 1").get();
    } catch { /* a store without these tables answers an empty door */ }
    const share = readShare(shareFile);
    return c.json({ here, ways, setup, shared: !!ctx.far || share.on, company, discover, hub: ctx.publicUrl ?? share.public_url }, 200, { "cache-control": "no-store" });
  });

  // ---- an ask ----
  app.post("/open/ask", async (c) => {
    const no = (status: 403 | 409, code: string, audited = loopback): Response => { if (audited) audit(db, { actor: "service:door", kind: "open.refuse", result: "refused", detail: code }); return c.json({ error: code === "ask_waiting" ? "another request is waiting" : "this request was refused", code }, status); };
    type AskBody = { kind?: unknown; name?: unknown };
    let body: AskBody | null = null;
    if ((c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) { try { body = JSON.parse(await c.req.text()) as AskBody; } catch { body = null; } }
    if (!body || typeof body !== "object") return no(403, "not_this_machine");
    const kind = body.kind === "browser" || body.kind === "computer" ? body.kind : null;
    if (!kind) return c.json({ error: "kind is browser or computer", code: "bad_request" }, 400);
    let program = tidy(body.name, kind === "browser" ? "A browser" : "A computer"), pid = 0;
    if (kind === "browser") {
      if (!loopback) return no(403, "not_this_machine");
      if (FORWARDED.some((h) => c.req.header(h) !== undefined)) return no(403, "not_this_machine");
      const host = c.req.header("host") ?? "", port = /:(\d+)$/.exec(host)?.[1], mine = ownPort(c);
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host) || (mine === undefined ? !seam.peer : Number(port) !== mine)) return no(403, "not_this_machine");
      const origin = c.req.header("origin");
      if (origin !== undefined) { let oh = ""; try { oh = new URL(origin).host.toLowerCase(); } catch { /* refused below */ } if (oh !== host.toLowerCase()) return no(403, "not_this_machine"); }
      const site = c.req.header("sec-fetch-site");
      if (site !== undefined && site !== "same-origin") return no(403, "not_this_machine");
      const p = await peer(c);
      if (!p.ok) return no(403, p.code);
      program = p.program; pid = p.pid;
    }
    // this computer already uses its own Hub, and nobody but its owner signs in here, so there is no person to answer
    if (kind === "computer" && loopback) return c.json({ error: "this is the Hub of this computer; it needs no connection", code: "not_this_machine" }, 403);
    // one question at a time: the same browser asking again (its page was read again) takes the place of its own; another program waits
    const before = kind === "browser" ? live("browser") : [];
    if (before.some((a) => a.pid !== pid)) return no(409, "ask_waiting", false);
    for (const a of before) { a.stop?.abort(); a.state = "ended"; }
    const secret = randomBytes(24).toString("base64url"), id = randomBytes(8).toString("hex");
    const ask: Ask = { id, kind, pid, code: makeCode(), program, name: tidy(body.name, program), asked_at: new Date().toISOString(), expires: Date.now() + OPEN_LINK_MS, secret: sha(secret), state: "waiting", stop: new AbortController() };
    live("computer"); // forgets the old ones
    asks.set(id, ask);
    const ways: ("tab" | "screen")[] = [];
    if (kind === "browser") {
      if (liveBrowser()) ways.push("tab");
      if (await screenOk()) {
        ways.push("screen");
        const asked = screenAsk(`${program} asks to open your Loki Hub on this computer. Allow only if the browser shows this code: ${ask.code}`, ask.stop!.signal);
        asked?.then((yes) => { if (ask.state === "waiting") settle(ask, yes, "allowed_screen", owner); }).catch(() => undefined);
      }
    }
    // a computer's question comes from anyone who reaches the address, so only its answer is recorded: strangers do not fill the audit log
    if (kind === "browser") audit(db, { actor: owner, kind: "open.ask", target: id, result: "ok", detail: `browser ${program}` });
    return c.json({ id, code: ask.code, secret, expires_at: new Date(ask.expires).toISOString(), ways });
  });

  /** Ends a waiting ask. Allowed: a browser gets its own lkb_ sign-in, a computer a token of the person who pressed Allow, with no more scopes and no later end than the sign-in they pressed it with. */
  function settle(ask: Ask, allow: boolean, how: "allowed_tab" | "allowed_screen", by: string, person?: Person): void {
    ask.stop?.abort();
    if (!allow) { ask.state = "refused"; audit(db, { actor: by, kind: "open.refuse", target: ask.id, result: "ok", detail: `${ask.kind} ${ask.program}` }); return; }
    if (ask.kind === "browser") {
      ask.token = mintBrowser(db, { label: ask.name, how }).token;
      audit(db, { actor: by, kind: "open.allow", target: ask.id, result: "ok", detail: `browser ${ask.program} by ${how === "allowed_screen" ? "the window of this computer" : "a signed-in tab"}` });
    } else {
      const slug = ask.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "computer";
      const { orgId, userId, scopes, expiresAt } = person!, at = new Date();
      const made = (name: string) => createToken(db, { orgId, name, userId, scopes, at, ...(expiresAt ? { expiresMs: Math.max(1, Date.parse(expiresAt) - at.getTime()) } : {}) });
      try { ask.token = made(`computer-${slug}`).token; } catch { ask.token = made(`computer-${slug}-${randomBytes(3).toString("hex")}`).token; }
      audit(db, { actor: by, kind: "computer.connect", target: ask.id, result: "ok", detail: ask.name });
    }
    ask.state = "allowed";
  }

  app.get("/open/ask/:id", (c) => {
    live("browser");
    const ask = asks.get(c.req.param("id"));
    if (!ask) return c.json({ state: "ended" });
    const given = c.req.header("x-ask-secret") ?? "";
    if (!given || sha(given) !== ask.secret) return c.json({ error: "this is not your request", code: "not_yours" }, 403);
    if (ask.state === "allowed" && ask.token) {
      const token = ask.token;
      ask.token = undefined; ask.state = "ended"; // handed once
      return c.json({ state: "allowed", token, url: hubAddress(ctx, c).url }, 200, { "cache-control": "no-store" });
    }
    return c.json({ state: ask.state }, 200, { "cache-control": "no-store" });
  });

  // the page that asked goes away or its person presses Cancel: the question ends, and its window closes
  app.delete("/open/ask/:id", (c) => {
    const ask = asks.get(c.req.param("id"));
    if (ask && sha(c.req.header("x-ask-secret") ?? "") === ask.secret && ask.state === "waiting") { ask.stop?.abort(); ask.state = "ended"; }
    return c.json({ ok: true });
  });

  // ---- the person answers (signed in): browser asks are the owner's; computer asks are a person's of this Hub ----
  /** Who may answer: the owner, or a person at a sign-in of their own. An API token and a connected computer are not one. A person's answer needs the ask's code. */
  const answerer = (): { owner: true } | ({ owner: false } & Person) | null => {
    const a = currentActor();
    if (!a) return null;
    if (a.kind === "owner") return { owner: true };
    if (a.kind !== "user" || !a.userId || !a.orgId) return null;
    const t = db.select({ name: apiTokens.name, expiresAt: apiTokens.expiresAt }).from(apiTokens).where(eq(apiTokens.id, a.tokenId)).get();
    return t?.name.startsWith("signin-") ? { owner: false, orgId: a.orgId, userId: a.userId, scopes: a.scopes, expiresAt: t.expiresAt } : null;
  };
  const sameCode = (ask: Ask, code: unknown): boolean => typeof code === "string" && code.toUpperCase() === ask.code;
  const notAnswerer = (c: Context): Response => c.json({ error: "only the owner or a person at their own sign-in answers these", code: "not_a_person" }, 403);
  app.get("/v1/open/asks", (c) => {
    const who = answerer();
    if (!who) return notAnswerer(c);
    const waiting = who.owner ? live("browser") : live("computer").filter((ask) => sameCode(ask, c.req.query("code"))); // nobody lists another's computer: its code names it
    const mine = waiting.map((ask) => ({ id: ask.id, kind: ask.kind, code: ask.code, program: ask.program, name: ask.name, asked_at: ask.asked_at }));
    return c.json({ asks: mine }, 200, { "cache-control": "no-store" });
  });
  app.post("/v1/open/asks/:id", async (c) => {
    const who = answerer();
    if (!who) return notAnswerer(c);
    let body: { allow?: unknown; code?: unknown } | null = null;
    try { body = JSON.parse(await c.req.text()) as { allow?: unknown; code?: unknown }; } catch { body = null; }
    if (!body || typeof body.allow !== "boolean") return c.json({ error: "allow is true or false", code: "bad_request" }, 400);
    const gone = (): Response => c.json({ error: "this request ended", code: "ask_gone" }, 404);
    const ask = [...live("browser"), ...live("computer")].find((a) => a.id === c.req.param("id"));
    if (!ask) return gone();
    if (who.owner ? ask.kind !== "browser" : ask.kind !== "computer") return c.json({ error: "this request is not yours to answer", code: "not_yours" }, 403);
    // a wrong code reads exactly as an ask that ended, and a few of them end it
    if (!who.owner && !sameCode(ask, body.code)) { if ((ask.wrong = (ask.wrong ?? 0) + 1) >= 5) ask.state = "ended"; return gone(); }
    settle(ask, body.allow, "allowed_tab", currentActor()?.label ?? owner, who.owner ? undefined : who);
    return c.json({ ok: true });
  });

  // ---- sessions ----
  const bearerId = (c: Context): string | null => browserIdOf(c.req.header("authorization"));
  const person = (): { orgId: string; userId: string; tokenId: string } | null => { const a = currentActor(); return a && a.kind === "user" && a.userId && a.orgId ? { orgId: a.orgId, userId: a.userId, tokenId: a.tokenId } : null; };
  const named = or(like(apiTokens.name, "signin-%"), like(apiTokens.name, "computer-%"));
  app.get("/v1/sessions", (c) => {
    const a = currentActor();
    if (a?.kind === "owner") {
      const here = bearerId(c);
      return c.json({ sessions: db.select().from(hubBrowsers).where(isNull(hubBrowsers.revokedAt)).orderBy(desc(hubBrowsers.createdAt)).all().map((r) => ({ id: r.id, kind: "browser" as const, label: r.label, how: r.how, created_at: r.createdAt, last_used_at: r.lastUsedAt, current: r.id === here })) });
    }
    const p = person();
    if (!p) return c.json({ error: "this is for a signed-in person", code: "not_a_person" }, 403);
    const rows = db.select().from(apiTokens).where(and(eq(apiTokens.orgId, p.orgId), eq(apiTokens.userId, p.userId), isNull(apiTokens.revokedAt), named)).orderBy(desc(apiTokens.createdAt)).all()
      .filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > Date.now());
    return c.json({ sessions: rows.map((r) => ({ id: r.id, kind: r.name.startsWith("computer-") ? "computer" as const : "sign_in" as const, label: r.name.startsWith("computer-") ? r.name.slice(9) : "A browser", how: r.name.startsWith("computer-") ? "computer" : /^signin-(invite|setup)-/.exec(r.name)?.[1] ?? (r.name.startsWith("signin-link-") ? "invite" : "company"), created_at: r.createdAt, last_used_at: r.lastUsedAt, current: r.id === p.tokenId })) });
  });
  const endMany = (c: Context, only: string | null): Response => {
    const a = currentActor(), at = new Date().toISOString();
    if (a?.kind === "owner") {
      const n = only ? sqlite!.query("update hub_browsers set revoked_at = ? where id = ? and revoked_at is null").run(at, only).changes : sqlite!.query("update hub_browsers set revoked_at = ? where revoked_at is null").run(at).changes;
      if (only && n === 0) return c.json({ error: "no such sign-in", code: "session_not_found" }, 404);
      audit(db, { kind: only ? "session.end" : "session.end_all", target: only ?? "browsers", result: "ok", detail: `${n} browser sign-in${n === 1 ? "" : "s"}` });
      return c.json({ ok: true, ended: n });
    }
    const p = person();
    if (!p) return c.json({ error: "this is for a signed-in person", code: "not_a_person" }, 403);
    const mine = sqlite!.query("select id from api_tokens where org_id = ? and user_id = ? and revoked_at is null and (name like 'signin-%' or name like 'computer-%')").all(p.orgId, p.userId) as { id: string }[];
    const ids = mine.map((r) => r.id).filter((id) => !only || id === only);
    if (only && ids.length === 0) return c.json({ error: "no such sign-in", code: "session_not_found" }, 404);
    for (const id of ids) sqlite!.query("update api_tokens set revoked_at = ? where id = ?").run(at, id);
    audit(db, { kind: only ? "session.end" : "session.end_all", target: only ?? p.userId, result: "ok", detail: `${ids.length} sign-in${ids.length === 1 ? "" : "s"}` });
    return c.json({ ok: true, ended: ids.length });
  };
  app.delete("/v1/sessions/:id", (c) => endMany(c, c.req.param("id")));
  app.delete("/v1/sessions", (c) => endMany(c, null));
  // a tab that still holds the Hub's own token swaps it for a browser sign-in of its own (the token is then dropped from the tab); this machine only
  act.post("/v1/sessions", async (c) => {
    if (!ctx.token || !tokenMatches(c.req.header("authorization"), ctx.token)) return c.json({ error: "only the Hub's own token moves a tab", code: "owner_token_only" }, 403);
    if (!ctx.peerIsLoopback(c) || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(c.req.header("host") ?? "")) return c.json({ error: "this machine only", code: "loopback_only" }, 403);
    const b = mintBrowser(db, { label: browserLabel(c.req.header("user-agent")), how: "moved" });
    audit(db, { actor: owner, kind: "open.allow", target: b.id, result: "ok", detail: "moved from a tab that held the Hub's token" });
    return c.json({ token: b.token });
  });

  // ---- the network door (this machine's Hub only, the owner's) ----
  const certOf = (file: string | null): { subject: string; ends_at: string } | null => {
    if (!file) return null;
    try { const x = new X509Certificate(readFileSync(file)); return { subject: x.subject.replace(/\n/g, ", "), ends_at: new Date(x.validTo).toISOString() }; } catch { return null; }
  };
  const shown = (): Record<string, unknown> => {
    const s = readShare(shareFile), encrypted = !!(s.cert_file && s.key_file), problem = s.on ? ctx.shareState?.problem ?? null : null;
    let company = false;
    try { company = companies(db).length > 0; } catch { /* no table */ }
    return { on: s.on, port: s.port, /** why nothing answers on the network although the switch is on, or null */ problem, addresses: s.on && !problem ? networkAddresses(s) : [], names: s.names, encrypted, /** this computer made the certificate, so a browser warns once */ made_here: encrypted && madeHere(shareFile, s), cert: certOf(s.cert_file), sign_in: company ? "company" : "invite", public_url: s.public_url, away: { through: s.carrier, url: s.away_url, since: s.away_since, state: awayState(s) } };
  };
  const ownerOnly = (c: Context): Response | null => (currentActor()?.kind === "owner" ? null : c.json({ error: "only the owner of this machine changes this", code: "owner_only" }, 403));
  act.get("/v1/share", (c) => ownerOnly(c) ?? c.json(shown(), 200, { "cache-control": "no-store" }));
  act.put("/v1/share", async (c) => {
    const no = ownerOnly(c);
    if (no) return no;
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only", code: "loopback_only" }, 403);
    if (!shareFile) return c.json({ error: "this Hub keeps no share file", code: "no_share_file" }, 409);
    type ShareBody = { on?: unknown; /** true: https for a phone, with a certificate made here when there is none */ phone?: unknown; names?: unknown; cert?: unknown; public_url?: unknown; port?: unknown; /** { through, address? } or "off"; this computer only */ away?: unknown };
    let b: ShareBody | null = null;
    try { b = JSON.parse(await c.req.text()) as ShareBody; } catch { b = null; }
    if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "send a JSON object", code: "bad_request" }, 400);
    const was = readShare(shareFile), next: ShareFile = { ...was, names: [...was.names] };
    const bad = (error: string, code: string): Response => c.json({ error, code }, 400);
    if (b.on !== undefined) { if (typeof b.on !== "boolean") return bad("on is true or false", "bad_request"); next.on = b.on; }
    if (b.port !== undefined) { if (!Number.isInteger(b.port) || (b.port as number) < 1 || (b.port as number) > 65535) return bad("port is a number from 1 to 65535", "bad_request"); next.port = b.port as number; }
    if (b.names !== undefined) {
      if (!Array.isArray(b.names) || !b.names.every((n) => typeof n === "string" && /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(n) && n.length <= 253)) return bad("names are host names such as hub.example.com", "bad_name");
      next.names = [...new Set((b.names as string[]).map((n) => n.toLowerCase()))];
    }
    if (b.cert !== undefined) {
      if (b.cert === null) { next.cert_file = null; next.key_file = null; } else {
        const cf = (b.cert as { cert_file?: unknown } | null)?.cert_file, kf = (b.cert as { key_file?: unknown } | null)?.key_file;
        if (typeof cf !== "string" || typeof kf !== "string" || !cf || !kf) return bad("give cert_file and key_file", "bad_cert");
        if (!existsSync(cf) || !existsSync(kf)) return bad("a certificate file or its key was not found on this machine", "bad_cert");
        try { new X509Certificate(readFileSync(cf)); } catch { return bad("that file is not a certificate", "bad_cert"); }
        next.cert_file = cf; next.key_file = kf;
      }
    }
    if (b.public_url !== undefined) {
      if (b.public_url === null || b.public_url === "") next.public_url = null;
      else { try { const u = new URL(String(b.public_url)); if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme"); next.public_url = u.origin; } catch { return bad("public_url is an address such as https://hub.example.com", "bad_url"); } }
    }
    if (b.away !== undefined) {
      if (b.away === "off") { next.carrier = null; next.away_address = null; } else {
        const { through, address } = (b.away ?? {}) as { through?: unknown; address?: unknown };
        if (typeof through !== "string" || !through.trim() || through.length > 4000) return bad("away is off, or through: the command that carries the Hub, with {port} in it", "bad_carrier");
        let at: string | null = null;
        if (address !== undefined && address !== null && address !== "") {
          try { const u = new URL(String(address)); if (u.protocol !== "https:") throw new Error("scheme"); at = u.origin; } catch { return bad("the away address is an https address such as https://hub.example.com", "bad_url"); }
        }
        next.carrier = through.trim(); next.away_address = at;
      }
    }
    let made = false;
    if (b.phone === true && !next.public_url?.startsWith("https://")) { // a proxy that ends TLS at the public address speaks http to this listener
      if (!next.cert_file) Object.assign(next, madeCert(shareFile));
      try { made = freshCert(shareFile, next); } catch (e) { return c.json({ error: (e as Error).message.split("\n")[0], code: "no_cert" }, 409); }
    }
    const changed = made || JSON.stringify(next) !== JSON.stringify(was);
    if (changed) {
      writeShare(shareFile, next);
      if (next.carrier !== was.carrier) audit(db, { kind: next.carrier ? "away.set" : "away.off", result: "ok", detail: next.carrier ? "a carrier command was saved" : "no carrier" });
      audit(db, { kind: next.on ? "share.on" : "share.off", result: "ok", detail: next.on ? `port ${next.port}${next.cert_file ? ", encrypted" : ""}${next.names.length ? `, names ${next.names.join(" ")}` : ""}` : "closed" });
    }
    const svc = ctx.service, restarting = changed && typeof svc?.keeperPid === "number" && !svc.leaving?.();
    // the owner saving the same command again starts a stopped carrier; a restart starts it in the new process
    if (!restarting && (b.away !== undefined || next.on !== was.on || next.port !== was.port)) carryNow();
    if (restarting) setTimeout(() => svc!.exit(75), 250); // after the answer has gone out; the wrapper starts the Hub again, now with the share file read
    return c.json({ ok: true, restarting });
  });
  // a link that signs one phone in as the owner, once, for ten minutes, on the network listener (auth.ts phoneRoute); made here only, by the owner
  act.post("/v1/share/link", (c) => {
    const no = ownerOnly(c);
    if (no) return no;
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only", code: "loopback_only" }, 403);
    const s = readShare(shareFile), at = shareFile && s.on && !ctx.shareState?.problem ? phoneAddress(shareFile, s) : null;
    const away = ctx.token && s.on && s.away_url ? { url: s.away_url, link: phoneLink(s.away_url, ctx.token) } : null;
    if (away) audit(db, { kind: "open.phone_link", result: "ok", detail: "a one-time link for the away address, ten minutes" });
    if (away && !at) return c.json({ ...away, others: [], made_here: false, fingerprint: null, away }, 200, { "cache-control": "no-store" });
    if (!ctx.token || !at) return c.json({ error: ctx.shareState?.problem ?? "This Hub is not open to a phone over https yet. Run: loki dashboard share --phone", code: "not_shared" }, 409);
    let fingerprint: string | null = null;
    if (at !== s.public_url) try { fingerprint = new X509Certificate(readFileSync(s.cert_file!)).fingerprint256; } catch { /* the page of the certificate says it */ }
    audit(db, { kind: "open.phone_link", result: "ok", detail: "a one-time link for a phone, ten minutes" });
    return c.json({ url: at, link: phoneLink(at, ctx.token), others: at === s.public_url ? [] : networkAddresses(s).map((a) => a.url).filter((u) => u !== at), made_here: at !== s.public_url && madeHere(shareFile, s), fingerprint, ...(away ? { away } : {}) }, 200, { "cache-control": "no-store" });
  });
  // a phone that is the owner still does not open or close the network door: said plainly instead of a 404
  if (ctx.far) for (const p of ["/v1/share", "/v1/share/link"]) app.all(p, (c) => c.json({ error: "Who can reach this Hub is changed on its own computer only.", code: "loopback_only" }, 403));
}
