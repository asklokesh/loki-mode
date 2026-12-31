// Contract before spending, from the Hub. POST /v1/contract previews a run: the same `loki start` plan the Start route would spawn (planStart),
// run once as `loki start ... --dry-run --json` (argv array, no shell, a 120 second limit, output capped), and its JSON kept for 24 hours under a
// server id. POST /v1/contract/:id/start starts exactly that plan through the Start route itself (POST /v1/start, dispatched in-process with the
// caller's own peer and credentials, so its guards, in-flight lock and audit row apply unchanged). GET /v1/contract/:id reads the preview back.
// New file: no route owns a stored preview; start.ts owns starting a run and is reused, not copied.
// Loopback only (registered on `act`, so a non-loopback bind never has these routes), JSON and same-origin for the two POSTs, every action audited.
// Tenancy: auth.ts ROUTE_SCOPES declares these routes machine (owner only), so a scoped API token is refused by the guard (scope_missing). Each preview
// also records who made it (the owner, or a token's organisation) and answers only that caller, so declaring the routes later keeps the isolation.
// Nothing here can change a verdict: it spawns nothing but the dry run, and the run it starts is the one /v1/start would start.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { makeAgreement } from "../../../../../loki-ts/src/plan/agreement.ts";
import { actorLabel, HUB_SERVICE } from "../actor.ts";
import { localRepos } from "../../db/schema.ts";
import { audit } from "../audit.ts";
import { commandFailed } from "../error_words.ts";
import { currentActor, isLoopbackHost } from "../auth.ts";
import { repoPathsByName } from "../repos.ts";
import { briefFileArgvOnce, childEnv, dropUnusedApp, makeAppFolder, planStart, registryRepos, START_BODY_MAX, TASK_MAX } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { originOk } from "./start.ts";

export const CONTRACT_TTL_MS = 24 * 60 * 60 * 1000;
/** After expiry a preview answers 410 for this long, then it is forgotten (404). */
export const CONTRACT_GRACE_MS = 60 * 60 * 1000;
export const DRY_RUN_TIMEOUT_MS = 120_000; // preflight, one bounded git fetch of the target (10 s) and, for an issue, the issue read (60 s)
export const MAX_PREVIEWS = 500;
/** Dry runs at once: MAX_PREVIEWS counts stored previews only, so concurrent requests are capped here (each dry run may take DRY_RUN_TIMEOUT_MS). */
export const MAX_DRY_RUNS = 2;
export const MAX_INPUT = TASK_MAX; // the same free-text limit /v1/start applies
const MAX_BODY = START_BODY_MAX, MAX_STDOUT = 256 * 1024, MAX_STDERR = 16 * 1024, MAX_REPO = 4096;
const OPTION_KEYS = ["provider", "model", "budget", "roles", "split"] as const;
const ID = /^ctr_[0-9a-f]{24}$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/; // tab and newline are text: a description may run over several lines
const SOURCES = new Set(["issue", "task", "contract", "spec"]);

export interface DryRunResult { exit: number | null; stdout: string; stderr: string; timedOut: boolean }
export type DryRunner = (argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number) => Promise<DryRunResult>;
export interface ContractSeams { runDryRun?: DryRunner; now?: () => number }

/** `loki start ... --dry-run --json` with no shell, the server's secrets stripped (childEnv), LOKI_CONTROL=0, and LOKI_CONTRACT_PREVIEW=1 (bin/loki then
 *  takes an issue ref's preview on the Bun path, which reads the issue's acceptance lines). stdout and stderr are kept apart and capped. Never rejects. */
export const runDryRun: DryRunner = (argv0, cwd, env, timeoutMs) => { const { argv, cleanup } = briefFileArgvOnce(argv0); return new Promise<DryRunResult>((done) => { // an oversize description is previewed from a temp file (spawn.ts)
  const [cmd, ...args] = argv;
  try {
    execFile(cmd!, args, { cwd, shell: false, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 20, env: { ...childEnv(), LOKI_CONTROL: "0", LOKI_CONTRACT_PREVIEW: "1", ...env } }, (e, stdout, stderr) => {
      const out = String(stdout ?? "").slice(0, MAX_STDOUT), err = String(stderr ?? "").slice(-MAX_STDERR);
      if (!e) return done({ exit: 0, stdout: out, stderr: err, timedOut: false });
      const ex = e as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
      done({ exit: typeof ex.code === "number" ? ex.code : null, stdout: out, stderr: err || `could not run loki: ${ex.message}`, timedOut: !!ex.killed });
    });
  } catch (e) { done({ exit: null, stdout: "", stderr: `could not run loki: ${(e as Error).message}`, timedOut: false }); }
}).finally(cleanup); };

type Plan = { argv: string[]; cwd: string; env: Record<string, string> };
type Options = Partial<Record<(typeof OPTION_KEYS)[number], unknown>>;
interface Preview {
  id: string; owner: string; created: number; expires: number;
  input: string; repoArg: string | undefined; newApp: string | undefined; options: Options; plan: Plan;
  view: Record<string, unknown>;
  state: "ready" | "starting" | "started";
  started?: { status: number; body: Record<string, unknown> };
}

/** Text from the child is data for the page: no control characters, cut to n characters. */
const plain = (v: unknown): string => typeof v === "string" ? v.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
const text = (v: unknown, n = 500): string => plain(v).replace(/\s+/g, " ").slice(0, n);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const lastLine = (s: string): string => s.split("\n").map((l) => text(l)).filter((l) => l !== "").pop() ?? "";
const samePlan = (a: Plan, b: Plan): boolean => JSON.stringify([a.argv, a.cwd, Object.entries(a.env).sort()]) === JSON.stringify([b.argv, b.cwd, Object.entries(b.env).sort()]);
/** Who made a preview: the owner (no tenancy, or the owner token), or a scoped token's organisation. */
const ownerKey = (): string => {
  const a = currentActor();
  return !a || a.kind === "owner" ? "owner" : JSON.stringify([a.orgId, a.kind, a.userId ?? a.tokenId]);
};

/** The dry run's JSON (the last stdout line), reduced to the fields the page reads, each bounded. Null when there is no such object. */
export function readDryRun(stdout: string): { ok: boolean; reason: string | null; acceptance: { line: string; source: string }[]; merges: Record<string, unknown> | null; estimate: { usd_low: number; usd_high: number; minutes: number | null; source: string; runs: number | null; size?: string } | null; estimate_line: string | null; cannot: string[]; raw: Record<string, unknown> } | null {
  const line = stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "").pop();
  let j: unknown;
  try { j = JSON.parse(line ?? ""); } catch { return null; }
  if (!isObj(j) || typeof j.ok !== "boolean" || !Array.isArray(j.acceptance) || !Array.isArray(j.cannot)) return null;
  const acceptance = j.acceptance.filter(isObj).map((a) => ({ line: a.source === "spec" ? plain(a.line).slice(0, 500) : text(a.line), source: text(a.source, 20) })).filter((a) => a.line !== "" && SOURCES.has(a.source)).slice(0, 100);
  const m = isObj(j.merges) ? j.merges : null;
  const merges = m ? { state: ["yes", "no", "unknown"].includes(String(m.state)) ? String(m.state) : "unknown", action: text(m.action, 40), target: typeof m.target === "string" ? text(m.target, 200) : null, line: typeof m.line === "string" ? text(m.line, 1000) : null } : null;
  const e = isObj(j.estimate) ? j.estimate : null;
  const estimate = e && num(e.usd_low) !== null && num(e.usd_high) !== null ? { usd_low: num(e.usd_low)!, usd_high: num(e.usd_high)!, minutes: num(e.minutes), source: text(e.source, 40), runs: num(e.runs), ...(typeof e.size === "string" && e.size !== "" ? { size: text(e.size, 40) } : {}) } : null; // size: the size the quote is for
  return { ok: j.ok, reason: typeof j.reason === "string" ? text(j.reason, 1000) : null, acceptance, merges, estimate, estimate_line: typeof j.estimate_line === "string" && j.estimate_line !== "" ? text(j.estimate_line, 500) : null, cannot: j.cannot.map((c) => text(c, 1000)).filter((c) => c !== "").slice(0, 20), raw: j };
}

export function registerContract(ctx: RouteCtx, seams: ContractSeams = {}): void {
  const { act, app, db, repoDir } = ctx;
  const bin = ctx.startBin ?? "loki", now = seams.now ?? Date.now, dry = seams.runDryRun ?? runDryRun;
  const store = new Map<string, Preview>();
  let dryRunning = 0;
  const reading = new Set<string>(); // folders a dry run reads now
  // A preview of a new app made its folder; when the preview goes without a start (replaced, changed, expired, pruned) the empty folder goes too, unless another
  // preview or a dry run still uses it or something was started in it (routes/start.ts records that folder as a repository).
  const dropFolder = (cwd: string, but?: Preview): void => {
    const t = now();
    if (reading.has(cwd) || [...store.values()].some((o) => o !== but && o.plan.cwd === cwd && (o.state !== "ready" || t <= o.expires))) return;
    let real = cwd;
    try { real = realpathSync(cwd); } catch { return; }
    if (!db.select({ s: localRepos.sourceId }).from(localRepos).where(eq(localRepos.realpath, real)).get()) dropUnusedApp(cwd);
  };
  const release = (p: Preview): void => { if (p.newApp !== undefined && p.state === "ready") dropFolder(p.plan.cwd, p); };
  const sweep = (): void => {
    const t = now();
    for (const [k, p] of store) {
      if (t > p.expires) release(p); // the preview itself is kept for the grace time, so a late press reads "expired"
      if (t > p.expires + CONTRACT_GRACE_MS) store.delete(k);
    }
  };

  // The plan /v1/start would make for this input: the repository resolved as start.ts resolves it (a known path, a unique known folder name, or a
  // name matched through the checkouts and origins this server has seen), then planStart, the Start route's own validator.
  const planFor = (input: string, repoArg: string | undefined, options: Options, newApp?: string): { plan: Plan; newApp?: string } | { error: string; status?: 400 | 409 } => {
    const known = [repoDir, ...registryRepos()];
    let repo = repoArg;
    if (repo !== undefined && repo !== "" && !repo.includes("/") && !known.some((k) => basename(resolve(k)) === repo)) {
      const hits = repoPathsByName(db, repo);
      if (hits.length > 1) return { error: `${hits.length} checkouts on this machine belong to ${repo}; preview the run from the one you mean with loki start --dry-run` };
      if (hits.length === 1) { known.push(hits[0]!); repo = hits[0]!; }
    }
    const p = planStart({ target: input, ...(repo !== undefined ? { repo } : {}), ...(newApp !== undefined ? { new_app: newApp } : {}), ...options }, known, bin);
    return p.ok ? { plan: { argv: p.argv, cwd: p.cwd, env: p.env }, ...(p.newApp !== undefined ? { newApp: p.newApp } : {}) } : { error: p.error, status: p.status };
  };
  const body = async (c: Context): Promise<{ v: unknown } | Response> => {
    const t = await c.req.text();
    if (t.length > MAX_BODY) return c.json({ error: "body too large", code: "body_too_large" }, 413);
    if (t.trim() === "") return { v: {} };
    try { return { v: JSON.parse(t) }; } catch { return c.json({ error: "invalid JSON", code: "invalid_json" }, 400); }
  };
  const lookup = (c: Context): Preview | Response => {
    sweep();
    const id = c.req.param("id") ?? "", p = ID.test(id) ? store.get(id) : undefined;
    if (!p || p.owner !== ownerKey()) return c.json({ error: "no contract preview with this id", code: "contract_not_found" }, 404);
    if (now() > p.expires) return c.json({ error: "this contract preview expired; preview the run again", code: "contract_expired" }, 410);
    return p;
  };
  const shown = (p: Preview): Record<string, unknown> => ({ ...p.view, state: p.state, ...(p.started ? { start: p.started.body } : {}) });

  act.post("/v1/contract", async (c) => {
    const refuse = (status: 400 | 403 | 409 | 413 | 422 | 429, error: string, code: string, detail?: string, extra: Record<string, unknown> = {}) => {
      audit(db, { kind: "contract.preview", result: status === 422 ? "failed" : "refused", detail: detail ?? error });
      return c.json({ ok: false, error, code, ...extra }, status);
    };
    if (!ctx.local(c)) return refuse(403, "loopback JSON requests only", "not_local");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed", "origin");
    const b = await body(c);
    if (b instanceof Response) return b;
    if (!isObj(b.v)) return refuse(400, "the body must be a JSON object { input, repo?, options? }", "bad_body");
    const extraKey = Object.keys(b.v).find((k) => !["input", "repo", "options", "new_app"].includes(k));
    if (extraKey !== undefined) return refuse(400, `unknown field '${text(extraKey, 40)}' (input, repo, new_app, options)`, "bad_body");
    const { input: rawInput, repo: rawRepo, options: rawOptions } = b.v;
    if (typeof rawInput !== "string" || rawInput.trim() === "") return refuse(400, "input must be an issue ref (owner/repo#N) or a description of the work", "bad_input");
    const input = rawInput.trim();
    if (input.length > MAX_INPUT) return refuse(400, `input must be at most ${MAX_INPUT} characters`, "bad_input");
    if (CONTROL.test(input)) return refuse(400, "input must have no control characters; paste it as plain text", "bad_input");
    if (rawRepo !== undefined && rawRepo !== null && (typeof rawRepo !== "string" || rawRepo.length > MAX_REPO || CONTROL.test(rawRepo))) return refuse(400, "repo must be a known project name or path", "bad_repo");
    const repoArg = typeof rawRepo === "string" && rawRepo !== "" ? rawRepo : undefined;
    const rawApp = b.v["new_app"];
    if (rawApp !== undefined && rawApp !== null && (typeof rawApp !== "string" || rawApp.length > 80 || CONTROL.test(rawApp))) return refuse(400, "The new app's name must be short plain text. Change the name and try again.", "bad_app");
    const appArg = typeof rawApp === "string" && rawApp !== "" ? rawApp : undefined;
    if (rawOptions !== undefined && rawOptions !== null && !isObj(rawOptions)) return refuse(400, "options must be an object", "bad_options");
    const options: Options = {};
    for (const [k, v] of Object.entries(isObj(rawOptions) ? rawOptions : {})) {
      if (!(OPTION_KEYS as readonly string[]).includes(k)) return refuse(400, k === "workspace" ? "a contract preview is not available for workspace runs" : `unknown option '${text(k, 40)}' (${OPTION_KEYS.join(", ")})`, "bad_options");
      options[k as (typeof OPTION_KEYS)[number]] = v;
    }
    const planned = planFor(input, repoArg, options, appArg);
    if ("error" in planned) return planned.status === 409 ? refuse(409, planned.error, "app_exists") : refuse(400, planned.error, "bad_plan");
    sweep();
    if (store.size >= MAX_PREVIEWS) return refuse(429, "too many open contract previews; start one or wait for them to expire", "too_many");
    const { plan } = planned;
    if (dryRunning >= MAX_DRY_RUNS) return refuse(429, `${MAX_DRY_RUNS} contract previews are already being prepared; try again when one finishes`, "dry_runs_busy");
    if (planned.newApp) { const made = await makeAppFolder(plan.cwd); if (!made.ok) return refuse(409, made.error, "app_exists"); } // the dry run needs a git folder to read
    dryRunning++;
    reading.add(plan.cwd);
    let r: DryRunResult;
    try { r = await dry([...plan.argv, "--dry-run", "--json"], plan.cwd, plan.env, DRY_RUN_TIMEOUT_MS); } finally { dryRunning--; reading.delete(plan.cwd); }
    const parsed = readDryRun(r.stdout);
    if (r.timedOut || !parsed || !parsed.ok || r.exit !== 0) {
      const reason = r.timedOut ? `the dry run took longer than ${DRY_RUN_TIMEOUT_MS / 1000} seconds and was stopped`
        : parsed && parsed.reason ? parsed.reason
        : parsed ? `the dry run exited ${r.exit ?? "without an exit code"}`
        : lastLine(r.stderr) || "the dry run printed no contract (this loki may predate `loki start --dry-run --json`)";
      if (planned.newApp) dropFolder(plan.cwd);
      const no = commandFailed(`${r.stdout}\n${r.stderr}`, "Loki could not prepare this start. Read what the command said, then try again.", reason);
      return refuse(422, no.error, "dry_run_failed", `exit ${r.exit ?? "none"}: ${reason}`, { reason, exit: r.exit, ...(no.command_said ? { command_said: no.command_said } : {}) });
    }
    const t = now(), id = `ctr_${randomBytes(12).toString("hex")}`;
    // What the start would be made under, read as routes/start.ts reads it for /v1/start/check: from the words (--brief). An issue is read by the run.
    const words = plan.argv.indexOf("--brief"), who = actorLabel();
    const agreed = words >= 0 ? { agreement: makeAgreement({ goal: plan.argv[words + 1]!, requester: who === HUB_SERVICE ? null : who }) }
      : { agreement: null, agreement_say: "The agreement is read from the issue when the run starts." };
    const view = { ...agreed, ok: true, id, created_at: new Date(t).toISOString(), expires_at: new Date(t + CONTRACT_TTL_MS).toISOString(), input, repo: basename(plan.cwd), ...(planned.newApp ? { new_app: planned.newApp, folder: plan.cwd } : {}), options, command: plan.argv.slice(1).join(" "), acceptance: parsed.acceptance, merges: parsed.merges, estimate: parsed.estimate, estimate_line: parsed.estimate_line, cannot: parsed.cannot, raw: parsed.raw };
    for (const [k, o] of store) if (o.owner === ownerKey() && o.newApp !== undefined && o.state === "ready") { store.delete(k); if (o.plan.cwd !== plan.cwd) release(o); } // a new preview of a new app replaces the one before it
    store.set(id, { id, owner: ownerKey(), created: t, expires: t + CONTRACT_TTL_MS, input, repoArg, newApp: appArg, options, plan, view, state: "ready" });
    audit(db, { kind: "contract.preview", target: id, result: "ok", detail: view.command });
    return c.json({ ...view, state: "ready" });
  });

  act.get("/v1/contract/:id", (c) => {
    if (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host"))) return c.json({ error: "loopback only", code: "not_local" }, 403);
    const p = lookup(c);
    return p instanceof Response ? p : c.json(shown(p));
  });

  act.post("/v1/contract/:id/start", async (c) => {
    const id = (c.req.param("id") ?? "").slice(0, 64);
    const done = (status: 200 | 400 | 403 | 404 | 409 | 410 | 413 | 500, result: string, payload: Record<string, unknown>, detail?: string) => {
      audit(db, { kind: "contract.start", target: id, result, detail: detail ?? (typeof payload.error === "string" ? payload.error : undefined) });
      return c.json(payload, status);
    };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "not_local" });
    if (!originOk(c.req.header("origin"))) return done(403, "refused", { error: "origin not allowed", code: "origin" });
    const b = await body(c);
    if (b instanceof Response) return b;
    if (!isObj(b.v)) return done(400, "refused", { error: "the body must be a JSON object or empty", code: "bad_body" });
    // The engine takes no acceptance list from the caller (intake reads it from the issue or task text), so an edit is refused, never dropped.
    if ("acceptance" in b.v) return done(400, "refused", { error: "editing acceptance lines is not supported: the engine reads them from the issue or the task itself; edit the issue and preview again", code: "acceptance_edit_unsupported" });
    const extraKey = Object.keys(b.v).find((key) => key !== "request_id");
    if (extraKey !== undefined) return done(400, "refused", { error: `unknown field '${text(extraKey, 40)}'; start takes no options, it starts the previewed run`, code: "bad_body" });
    const p = lookup(c);
    if (p instanceof Response) { audit(db, { kind: "contract.start", target: id, result: "refused", detail: `status ${p.status}` }); return p; }
    if (p.state === "started" && p.started) return done(200, "repeat", { ...p.started.body, contract_id: p.id, already_started: true }, "already started; the first start's result was returned");
    if (p.state === "starting") return done(409, "conflict", { error: "this contract is already starting", code: "contract_starting" });
    const again = planFor(p.input, p.repoArg, p.options, p.newApp);
    if ("error" in again) return done(409, "refused", { error: `the previewed run can no longer be planned: ${again.error}; preview it again`, code: "contract_changed" });
    if (!samePlan(again.plan, p.plan)) return done(409, "refused", { error: "the previewed options no longer plan the same run (the repository or its registration changed); preview it again", code: "contract_changed" });
    p.state = "starting";
    let status = 500, res: Record<string, unknown> = { error: "the start route gave no answer" };
    try {
      const headers: Record<string, string> = { "content-type": "application/json", host: c.req.header("host") ?? "127.0.0.1" };
      for (const h of ["authorization", "origin"]) { const v = c.req.header(h); if (v !== undefined) headers[h] = v; }
      const peer = c.env as { requestIP?: (r: Request) => unknown } | undefined;
      const r = await app.fetch(new Request(`http://${headers.host}/v1/start`, { method: "POST", headers, body: JSON.stringify({ target: p.input, ...(p.repoArg !== undefined ? { repo: p.repoArg } : {}), ...(p.newApp !== undefined ? { new_app: p.newApp } : {}), ...p.options, ...(b.v.request_id !== undefined ? { request_id: b.v.request_id } : {}) }) }), { requestIP: () => peer?.requestIP?.(c.req.raw) ?? null });
      status = r.status;
      try { const j = await r.json(); res = isObj(j) ? j : { error: "the start route answered with no object" }; } catch { res = { error: `the start route answered ${r.status} with no JSON` }; }
    } catch (e) { res = { error: `could not reach the start route: ${(e as Error).message}` }; }
    if (status === 200 && res.ok === true) {
      p.state = "started";
      p.started = { status, body: res };
      return done(200, "started", { ...res, contract_id: p.id }, typeof res.command === "string" ? `pid ${String(res.pid)}; ${res.command}` : undefined);
    }
    // An error after dispatch cannot reopen a preview for a second start.
    if (status >= 400 && status < 500 && status !== 408 && res.code !== "start_request_reserved") p.state = "ready";
    const code = status === 409 ? 409 : status === 400 ? 400 : status === 403 ? 403 : status === 404 ? 404 : 500;
    return done(code, status === 409 ? "conflict" : "error", { ...res, contract_id: p.id, code: typeof res.code === "string" ? res.code : "start_failed" });
  });
}
