// D65-SLACK / D63-C6: two-way Slack for the v10 engine, on by default (LOKI_SLACK_INBOUND=0 disables).
// An app_mention starts a run and replies with the run id in the thread; a BLOCKED run posts its question
// in the same thread, and a thread reply starts a follow-up run carrying the answer (engine10 has no in-place
// resume: BLOCKED is terminal, --resume only resumes a publish-phase run, so the answer rides along as task context).
// Tokens come only from env (SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET); they are never logged or stored.
import { managedRunIds, runHome } from "../util/repo_record.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChatAdapter, ChatMention } from "../integrations/chat.ts";
import { installRoot } from "../util/paths.ts";
import { redactSecrets } from "../util/redact.ts";
import { conflictReasonOf, readEvents } from "../engine10/events.ts";
import { actCtxOf, replyAct } from "../engine10/acts.ts";

export const MAX_SKEW_S = 300;

export function slackInboundEnabled(env: NodeJS.ProcessEnv): boolean {
  return !/^(0|false|no|off)$/i.test((env.LOKI_SLACK_INBOUND ?? "").trim());
}

export function signSlackBody(secret: string, timestamp: string, body: string): string {
  return "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
}
/** HMAC sha256 over `v0:<timestamp>:<body>`; rejects timestamps more than 5 minutes off; constant-time compare. */
export function verifySlackSignature(secret: string, timestamp: string, body: string, signature: string, nowS: number = Math.floor(Date.now() / 1000)): boolean {
  if (!secret || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowS - Number(timestamp)) > MAX_SKEW_S) return false;
  const want = Buffer.from(signSlackBody(secret, timestamp, body));
  const got = Buffer.from(signature);
  return got.length === want.length && timingSafeEqual(got, want);
}
const SLACK_MARK_RE = /<[@#!][^>]*>/g;
/** `<@U123> <!here> <#C1|dev> fix owner/repo#12` -> `fix owner/repo#12`; null when nothing is left after removing the marks. */
export function parseMention(text: string): string | null {
  const t = (text ?? "").replace(SLACK_MARK_RE, " ").replace(/<(https?:[^|>]+)(\|[^>]*)?>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  return t === "" ? null : t;
}

export interface ThreadRun { runId: string; task: string; state: "running" | "blocked" | "done"; question?: string; statusTs?: string }
export const threadKey = (channel: string, threadTs: string): string => `${channel}:${threadTs}`;

export interface RunHandle { runId: string; done: Promise<{ code: number; question?: string }> }
export interface InboundDeps {
  log?(line: string): void;
  startRun(task: string): Promise<RunHandle>;
  /** Posts a message; may return its ts so the status line can be edited in place via update. */
  post(channel: string, threadTs: string, text: string): Promise<void | string>;
  /** Edits a posted message; resolves false when Slack did not accept the edit (the caller then posts a new message). */
  update?(channel: string, ts: string, text: string): Promise<boolean>;
  /** Re-read on every event (live allowlist); when set it replaces state.allowedUsers, so a revoked actor stops at once. */
  allowed?(): Set<string> | undefined;
  /** Delivers a steer through `loki steer` (source=slack); resolves the ack line to post, and throws when the CLI refuses. */
  steer?(actor: string, text: string): Promise<string>;
}
export interface InboundState { threads: Map<string, ThreadRun>; seen: Set<string>; allowedUsers?: Set<string>; dedupFile?: string }
/** With a dedupFile the seen event ids survive a restart (one id per line, last 1000 kept). */
/** Appends one id; when the file passes 2000 lines it is rewritten to the last 1000 (temp file + rename). Best effort. */
function appendDedup(file: string, id: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, id + "\n");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > 2000) { const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, lines.slice(-1000).join("\n") + "\n"); renameSync(tmp, file); }
  } catch { /* best effort */ }
}
/** False for an event id that came before (Slack sends an event again when the first answer was slow); an event with no id always counts. */
export function firstSeen(state: Pick<InboundState, "seen" | "dedupFile">, eventId: string, persist = true): boolean {
  if (!eventId) return true;
  if (state.seen.has(eventId)) return false;
  state.seen.add(eventId);
  if (persist && state.dedupFile) appendDedup(state.dedupFile, eventId);
  if (state.seen.size > 1000) state.seen.delete(state.seen.values().next().value as string);
  return true;
}
/** The id of an event whose work is queued reaches the dedup file only now; until then it is held in memory alone (firstSeen with persist false). */
export function confirmSeen(state: Pick<InboundState, "dedupFile">, eventId: string): void {
  if (eventId && state.dedupFile) appendDedup(state.dedupFile, eventId);
}
/** An event whose work was not queued is forgotten, so Slack's resend counts as new. */
export function forgetSeen(state: Pick<InboundState, "seen">, eventId: string): void { state.seen.delete(eventId); }
export const newInboundState = (dedupFile?: string): InboundState => {
  const seen = new Set<string>();
  try { if (dedupFile) for (const l of readFileSync(dedupFile, "utf8").split("\n").slice(-1000)) if (l) seen.add(l); } catch { /* first run */ }
  return { threads: new Map(), seen, dedupFile };
};
/** Task text cap in bytes; a larger argv entry risks E2BIG when spawning. */
export const MAX_TASK_BYTES = 64 * 1024;
export const TASK_TOO_LONG = "task too long";
export const NOT_ALLOWED = "You are not allowed to start runs from Slack.";
export const START_FAILED = "Could not start a run (see the server log).";
/** `LOKI_SLACK_ALLOWED_USERS` (comma-separated Slack user IDs, or `*` for anyone) -> a set, or undefined when unset or blank (which rejects everyone). */
export function parseAllowedUsers(raw: string | undefined): Set<string> | undefined {
  const ids = (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : undefined;
}

export async function launchInThread(state: InboundState, deps: InboundDeps, channel: string, threadTs: string, task: string): Promise<void> {
  const key = threadKey(channel, threadTs);
  let h: RunHandle;
  try { h = await deps.startRun(task); } catch (e) {
    const line = `slack: run start failed (${String((e as Error)?.message ?? e).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 300)})`;
    (deps.log ?? ((l: string) => { process.stderr.write(l + "\n"); }))(line);
    await deps.post(channel, threadTs, START_FAILED);
    return;
  }
  const rec: ThreadRun = { runId: h.runId, task, state: "running" };
  state.threads.set(key, rec);
  const started = await deps.post(channel, threadTs, `Started run ${slackSafe(h.runId)}.`);
  if (typeof started === "string") rec.statusTs = started;
  void h.done.then(async (r) => {
    if (r.code !== 4 && rec.statusTs && deps.update && await deps.update(channel, rec.statusTs, `Run ${slackSafe(h.runId)} finished (exit ${r.code}).`).catch(() => false)) { rec.state = "done"; return; }
    if (r.code === 4) { rec.state = "blocked"; rec.question = r.question; await deps.post(channel, threadTs, `Run ${slackSafe(h.runId)} is BLOCKED: ${r.question === undefined ? "see the receipt" : slackSafe(r.question)}\nReply in this thread to answer.${await waitingLine()}`); }
    else { rec.state = "done"; await deps.post(channel, threadTs, `Run ${slackSafe(h.runId)} finished (exit ${r.code}).`); }
  }).catch(() => { rec.state = "done"; });
}
/** The page where everything waiting for a person is answered, for a message that needs one; "" when no Hub runs. */
async function waitingLine(): Promise<string> {
  const { needsYouLink } = await import("../../../packages/control-plane/src/shipper/discover.ts");
  const link = await needsYouLink(process.env).catch(() => null);
  return link ? `\nEverything waiting for you: ${link}` : "";
}
/** Handles one verified Slack Events API payload. Returns the HTTP response; work continues in the background. */
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
export async function handleSlackEvent(state: InboundState, deps: InboundDeps, payload: unknown, botUserId?: string): Promise<{ status: number; body: string }> {
  if (!isRec(payload)) return { status: 200, body: "ignored" };
  if (payload.type === "url_verification") return { status: 200, body: str(payload.challenge) };
  if (payload.type !== "event_callback" || !isRec(payload.event)) return { status: 200, body: "ignored" };
  if (!firstSeen(state, str(payload.event_id))) return { status: 200, body: "duplicate" };
  const ev = payload.event;
  if (ev.bot_id || ev.subtype || (botUserId && ev.user === botUserId)) return { status: 200, body: "ignored" };
  const channel = str(ev.channel), ts = str(ev.ts), threadTs = str(ev.thread_ts) || ts;
  if (!channel || !ts) return { status: 200, body: "ignored" };
  const existing = state.threads.get(threadKey(channel, threadTs));
  const text = parseMention(str(ev.text));
  const wouldAct = (ev.type === "app_mention" || (ev.type === "message" && (existing?.state === "blocked" || existing?.state === "running") && ev.thread_ts)) && text;
  const allow = deps.allowed ? deps.allowed() : state.allowedUsers, actor = str(ev.user);
  if (wouldAct && !(actor && (allow?.has("*") || allow?.has(actor)))) {
    await deps.post(channel, threadTs, NOT_ALLOWED);
    return { status: 200, body: "forbidden" };
  }
  // A thread mention arrives as both app_mention and message (two event ids, one ts): act on the first only.
  if (wouldAct && !firstSeen(state, `msg:${channel}:${ts}`, false)) return { status: 200, body: "duplicate" };
  if ((ev.type === "message" || ev.type === "app_mention") && existing?.state === "blocked" && ev.thread_ts && text) {
    const combined = `${existing.task}\n\nClarification answering "${existing.question ?? "the blocked question"}": ${text}`;
    if (Buffer.byteLength(combined) > MAX_TASK_BYTES) { await deps.post(channel, threadTs, TASK_TOO_LONG); return { status: 200, body: "rejected" }; }
    existing.state = "running";
    void launchInThread(state, deps, channel, threadTs, combined);
    return { status: 200, body: "answer" };
  }
  if (existing?.state === "running" && text && (ev.type === "message" ? ev.thread_ts : ev.type === "app_mention")) {
    if (!deps.steer || Buffer.byteLength(text) > MAX_TASK_BYTES) { await deps.post(channel, threadTs, deps.steer ? TASK_TOO_LONG : `Run ${existing.runId} is still running in this thread.`); return { status: 200, body: deps.steer ? "rejected" : "busy" }; }
    let ack: string;
    try { ack = await deps.steer(actor, text); } catch { await deps.post(channel, threadTs, START_FAILED); return { status: 200, body: "rejected" }; }
    await deps.post(channel, threadTs, ack);
    return { status: 200, body: "steered" };
  }
  if (ev.type === "app_mention" && text) {
    if (Buffer.byteLength(text) > MAX_TASK_BYTES) { await deps.post(channel, threadTs, TASK_TOO_LONG); return { status: 200, body: "rejected" }; }
    if (!isValidTaskText(text)) { await deps.post(channel, threadTs, TASK_HINT); return { status: 200, body: "rejected" }; }
    void launchInThread(state, deps, channel, threadTs, text);
    return { status: 200, body: "started" };
  }
  return { status: 200, body: "ignored" };
}

function blockedQuestion(repoDir: string, runId: string): string | undefined {
  try {
    const why = conflictReasonOf(readEvents(join(runHome(repoDir, runId)?.loki ?? join(repoDir, ".loki"), "runs", runId, "events.jsonl")));
    return typeof why === "string" ? why.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) : undefined;
  } catch { return undefined; }
}
export const TASK_HINT = "Please describe the task in a few words (for example: fix owner/repo#12 login bug).";
/** A task must be 2+ words and not start with "-"; a lone token like `reset` or `share` would reach a legacy subcommand via bin/loki. */
export function isValidTaskText(text: string): boolean {
  return !text.startsWith("-") && /\s/.test(text.trim());
}
export const SLACK_SECRET_VARS = ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"] as const;
/** Child env for a spawned run: both Slack secrets stripped, browser opening disabled. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, LOKI_NO_BROWSER: "1" };
  for (const k of SLACK_SECRET_VARS) delete out[k];
  return out;
}

/** Echoed CLI text: redact token-shaped strings, then escape Slack mrkdwn control chars. */
export const slackSafe = (t: string): string => redactSecrets(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type SpawnFn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: "ignore" }) => ReturnType<typeof spawn>;
/** Default run launcher: spawns <install>/bin/loki "<task>" (never argv[1]) and discovers the run dir it creates. */
type ExecFn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }, cb: (err: Error | null, stdout: string, stderr?: string) => void) => unknown;
export function spawnRunDeps(repoDir: string, env: NodeJS.ProcessEnv, cliPath: string = join(installRoot(), "bin", "loki"), spawnFn: SpawnFn = spawn as SpawnFn, execFn: ExecFn = execFile as unknown as ExecFn): Pick<InboundDeps, "startRun" | "steer"> {
  const runsDir = join(repoDir, ".loki", "runs");
  const list = (): string[] => [...(existsSync(runsDir) ? readdirSync(runsDir) : []), ...managedRunIds(repoDir)];
  let launching: Promise<unknown> = Promise.resolve(); // one launch at a time until its run dir is found, so two mentions never claim one run id
  const launch: InboundDeps["startRun"] = async (task) => {
      const before = new Set(list());
      const child = spawnFn(cliPath, [task], { cwd: repoDir, env: childEnv(env), stdio: "ignore" });
      let exited = false, spawnErr: Error | undefined;
      const done = new Promise<number>((res) => { child.on("exit", (c) => { exited = true; res(c ?? 1); }); child.on("error", (e) => { exited = true; spawnErr = e; res(1); }); });
      let runId = "";
      for (let i = 0; i < 100 && !runId; i++) {
        runId = list().find((d) => !before.has(d) && d.startsWith("e10-")) ?? "";
        if (!runId && exited) break;
        if (!runId) await new Promise((r) => setTimeout(r, 100));
      }
      if (!runId && (spawnErr || child.pid === undefined)) throw new Error(`could not launch the CLI (${spawnErr?.message ?? "spawn failed"})`);
      if (!runId) runId = `pid-${child.pid}`;
      return { runId, done: done.then((code) => ({ code, question: code === 4 ? blockedQuestion(repoDir, runId) : undefined })) };
  };
  return {
    startRun(task) {
      const next = launching.then(() => launch(task));
      launching = next.catch(() => undefined);
      return next;
    },
    async steer(actor, text) {
      const note = text.replace(/[\r\n]+/g, " ").trim();
      if (!note || note.startsWith("-") || /^(help|h)$/i.test(note)) throw new Error("invalid steer text");
      const out = await new Promise<string>((res, rej) => {
        execFn(cliPath, ["steer", note], { cwd: repoDir, env: { ...childEnv(env), LOKI_STEER_SOURCE: "slack", LOKI_STEER_ACTOR: `slack-${actor.replace(/[^A-Za-z0-9]/g, "")}` }, timeout: 30_000 }, (err, stdout, stderr) => (err ? rej(err) : res(String(stdout) + "\n" + String(stderr ?? ""))));
      });
      const m = /Steer rev (\d+) received/.exec(out);
      if (m) return `Steer rev ${m[1]} received: applies at next plan/implement stage.`;
      const first = out.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "no confirmation from loki steer";
      return `Steer not confirmed: ${slackSafe(first.replace(/[\x00-\x1f\x7f]+/g, " ")).slice(0, 120)}`;
    },
  };
}

export function slackPoster(token: string, fetchFn: typeof fetch = fetch, log: (line: string) => void = (l) => { process.stderr.write(l + "\n"); }): InboundDeps["post"] {
  const fail = (why: string): void => log(`slack: post failed (${why.split(token).join("[redacted]").replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 120)})`);
  // One send: the message ts, undefined when Slack did not confirm, and a throw when the post failed (so the ledger records what it could not tell).
  const sendOnce = async (channel: string, threadTs: string | undefined, text: string): Promise<string | undefined> => {
    const r = await fetchFn("https://slack.com/api/chat.postMessage", { method: "POST", headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` }, body: JSON.stringify({ channel, thread_ts: threadTs, text }) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json().catch(() => undefined) as { ok?: boolean; error?: string; ts?: string } | undefined;
    if (j && j.ok === false) throw new Error(`slack error: ${j.error ?? "unknown"}`);
    return typeof j?.ts === "string" ? j.ts : undefined;
  };
  return async (channel, threadTs, text) => {
    try {
      const ctx = actCtxOf(process.cwd());
      if (!ctx) return await sendOnce(channel, threadTs, text);
      // No cheap read of a chat thread here, so a send that failed and cannot be looked at is recorded as unknown and not sent again by itself.
      const r = await replyAct(ctx, { step: "chat", target: `${channel}${threadTs ? `/${threadTs}` : ""}`, text, send: () => sendOnce(channel, threadTs, text) });
      if (r.outcome === "done") return typeof r.value === "string" ? r.value : undefined;
      fail(r.why);
    } catch (e) { fail(String((e as Error)?.message ?? "network error")); }
    return undefined;
  };
}
/** chat.update: edits the run status message in place instead of posting a new one. */
export function slackUpdater(token: string, fetchFn: typeof fetch = fetch): NonNullable<InboundDeps["update"]> {
  return async (channel, ts, text) => {
    try {
      const r = await fetchFn("https://slack.com/api/chat.update", { method: "POST", headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` }, body: JSON.stringify({ channel, ts, text }) });
      if (!r.ok) return false;
      const j = await r.json().catch(() => undefined) as { ok?: boolean } | undefined;
      return j?.ok === true;
    } catch { return false; }
  };
}
/** The verified HTTP handler: POST only, raw body signature check, then the event router. */
export function makeSlackFetch(secret: string, state: InboundState, deps: InboundDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = await req.text();
    if (!verifySlackSignature(secret, req.headers.get("x-slack-request-timestamp") ?? "", body, req.headers.get("x-slack-signature") ?? "")) return new Response("invalid signature", { status: 401 });
    let payload: unknown;
    try { payload = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
    const r = await handleSlackEvent(state, deps, payload);
    return new Response(r.body, { status: r.status });
  };
}

/** LOKI_SLACK_ALLOWED_USERS_FILE (comma or whitespace separated) is re-read per event. Set but unreadable returns "" so everyone is rejected (fail closed). */
export function readAllowFile(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.LOKI_SLACK_ALLOWED_USERS_FILE) return undefined;
  try { return readFileSync(env.LOKI_SLACK_ALLOWED_USERS_FILE, "utf8").replace(/\s+/g, ","); } catch { return ""; }
}
export interface SlackCliOpts { serve?: (o: { hostname: string; port: number; fetch: (req: Request) => Promise<Response> }) => { port: number }; deps?: Partial<InboundDeps>; wait?: boolean }
/** `loki slack serve [--port N] [--host H]`; host defaults to 127.0.0.1. */
export async function runSlackCli(args: string[], env: NodeJS.ProcessEnv = process.env, opts: SlackCliOpts = {}): Promise<number> {
  if (args[0] !== "serve") { process.stderr.write("usage: loki slack serve [--port N] [--host H]\n"); return 2; }
  if (!slackInboundEnabled(env)) { process.stderr.write("slack: inbound handler disabled by LOKI_SLACK_INBOUND=0\n"); return 2; }
  // #956: with the Hub's queue on, work from chat goes to a runner and is followed there (features/runner_entry.ts), not into this folder
  if ((env.LOKI_QUEUE ?? "").trim().toLowerCase() === "control" && !opts.deps) return (await import("../features/runner_entry.ts")).runListen(args.slice(1), env);
  const token = env.SLACK_BOT_TOKEN, secret = env.SLACK_SIGNING_SECRET;
  if (!token || !secret) { process.stderr.write("slack: set SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET in the environment (both are required)\n"); return 2; }
  let port = 3000, host = "127.0.0.1";
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--port") { const v = args[++i]; port = v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : NaN; }
    else if (args[i] === "--host") host = args[++i] ?? host;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) { process.stderr.write("slack: invalid --port\n"); return 2; }
  const state = newInboundState(join(process.cwd(), ".loki", "slack-seen-events"));
  state.allowedUsers = parseAllowedUsers(env.LOKI_SLACK_ALLOWED_USERS);
  if (!parseAllowedUsers(readAllowFile(env) ?? env.LOKI_SLACK_ALLOWED_USERS)) process.stderr.write(`slack: warning: ${env.LOKI_SLACK_ALLOWED_USERS_FILE ? "the LOKI_SLACK_ALLOWED_USERS_FILE allow file is unreadable or lists nobody" : "LOKI_SLACK_ALLOWED_USERS is not set"}, so every mention is rejected (set user IDs, or * to allow anyone)\n`);
  const deps: InboundDeps = { ...spawnRunDeps(process.cwd(), env, join(installRoot(), "bin", "loki")), post: slackPoster(token), update: slackUpdater(token), allowed: () => parseAllowedUsers(readAllowFile(env) ?? env.LOKI_SLACK_ALLOWED_USERS), ...opts.deps };
  const serve = opts.serve ?? ((o) => Bun.serve(o));
  const server = serve({ hostname: host, port, fetch: makeSlackFetch(secret, state, deps) });
  process.stdout.write(`slack: listening on http://${host}:${server.port}\n`);
  if (opts.wait === false) return 0;
  await new Promise<void>(() => {});
  return 0;
}

// ---- The Hub's chat door: the adapter that fills the contract of integrations/chat.ts with the signature, mention reading and posting above.
// Every method, field, header and scope name below is from these pages:
//   app manifests        https://docs.slack.dev/reference/app-manifest
//   Socket Mode          https://docs.slack.dev/apis/events-api/using-socket-mode
//                        https://docs.slack.dev/reference/methods/apps.connections.open (scope connections:write)
//   Events API, retries  https://docs.slack.dev/apis/events-api (x-slack-retry-num, x-slack-retry-reason; a repeat carries the same event_id)
//   verifying requests   https://docs.slack.dev/authentication/verifying-requests-from-slack
//   rate limits          https://docs.slack.dev/apis/web-api/rate-limits (429 with Retry-After in seconds)
//   posting in a thread  https://docs.slack.dev/reference/methods/chat.postMessage
//   who the bot is       https://docs.slack.dev/reference/methods/auth.test
//   events and scopes    https://docs.slack.dev/reference/events/app_mention, https://docs.slack.dev/reference/events/message.channels,
//                        https://docs.slack.dev/reference/methods/conversations.info
export const CHAT_SECRET_ENV = "LOKI_CHAT_SLACK_SIGNING_SECRET";
export const CHAT_TOKEN_ENV = "LOKI_CHAT_SLACK_TOKEN";
export const CHAT_APP_TOKEN_ENV = "LOKI_CHAT_SLACK_APP_TOKEN";
const API = "https://slack.com/api";
/** The pause before a dropped listening connection is opened again, and how often an open one is looked at. */
const REOPEN_MS = 5000, WATCH_MS = 15_000;
const asRec = (v: unknown): Record<string, unknown> => (isRec(v) ? v : {});

export function chatVerify(headers: Headers, rawBody: string, env: NodeJS.ProcessEnv): boolean {
  return verifySlackSignature(env[CHAT_SECRET_ENV] ?? "", headers.get("x-slack-request-timestamp") ?? "", rawBody, headers.get("x-slack-signature") ?? "");
}
export function chatSignedHeaders(rawBody: string, env: NodeJS.ProcessEnv, atSeconds: number = Math.floor(Date.now() / 1000)): Headers {
  return new Headers({ "content-type": "application/json", "x-slack-request-timestamp": String(atSeconds), "x-slack-signature": signSlackBody(env[CHAT_SECRET_ENV] ?? "", String(atSeconds), rawBody) });
}
export function readChatEvent(adapter: string, rawBody: string): ChatMention | { challenge: string } | null {
  let p: Record<string, unknown>;
  try { p = asRec(JSON.parse(rawBody)); } catch { return null; }
  if (p.type === "url_verification") return { challenge: str(p.challenge) };
  if (p.type !== "event_callback") return null;
  const e = asRec(p.event), text = parseMention(str(e.text));
  if (!text || e.bot_id || !str(e.user) || !str(e.channel) || !str(e.ts)) return null;
  // a reply without a mention counts only when it is the plain yes a plan waits for; a message that names somebody is theirs, or comes as an app_mention too
  if (e.type !== "app_mention" && !(e.type === "message" && !e.subtype && str(e.thread_ts) && /^yes[.!]?$/i.test(str(e.text).trim()))) return null;
  return { adapter, channel: str(e.channel), thread: str(e.thread_ts) || str(e.ts), chatUser: str(e.user), text, isPublic: e.channel_type === "channel", at: new Date(Number(str(e.ts)) * 1000 || 0).toISOString() };
}

/** One call. On a 429 it waits as long as Retry-After says, then sends once more. */
export async function sendWithWait(send: () => Promise<Response>): Promise<Response> {
  const first = await send();
  const delay = first.headers.get("retry-after")?.trim();
  const wait = delay ? Number(delay) : NaN;
  if (first.status !== 429 || !Number.isFinite(wait) || wait < 0) return first;
  await Bun.sleep(wait * 1000);
  return send();
}

type Opener = () => Promise<string>;
/** The listening loop: open an address, take envelopes, acknowledge each by its envelope_id, open again when the connection ends or the computer slept. */
export async function socketListen(open: Opener, onEvent: (rawBody: string, eventId: string) => Promise<void>): Promise<{ stop(): void }> {
  let stopped = false, current: (() => void) | null = null;
  const again = (ms: number): void => { if (!stopped) setTimeout(() => { if (!stopped) connect().catch(() => again(REOPEN_MS)); }, ms); };
  const connect = async (): Promise<void> => {
    const url = await open();
    if (stopped) return;
    const ws = new WebSocket(url);
    let over = false, tick = Date.now();
    /** Ends this connection once, however it ended, and opens the next one. */
    const end = (ms: number): void => { if (over) return; over = true; clearInterval(watch); try { ws.close(); } catch { /* already gone */ } again(ms); };
    // a computer that slept keeps a connection the other side has dropped, and nothing says so: a jump of the clock does. The ping makes a dead line end.
    const watch = setInterval(() => {
      const gap = Date.now() - tick;
      tick = Date.now();
      if (gap > WATCH_MS * 3) end(0);
      else if (ws.readyState === WebSocket.OPEN) { try { (ws as WebSocket & { ping?(): void }).ping?.(); } catch { end(0); } }
    }, WATCH_MS);
    watch.unref?.();
    current = () => end(0);
    ws.onmessage = (ev: MessageEvent) => {
      let m: Record<string, unknown>;
      try { m = asRec(JSON.parse(String(ev.data))); } catch { return; }
      if (m.type === "disconnect") {
        if (m.reason === "link_disabled") stopped = true;
        if (m.reason !== "warning") end(1000);
        return;
      }
      const envelope = str(m.envelope_id), payload = asRec(m.payload);
      if (!envelope) return;
      const took = payload.type === "event_callback" ? onEvent(JSON.stringify(payload), str(payload.event_id) || envelope) : Promise.resolve();
      took.then(() => ws.send(JSON.stringify({ envelope_id: envelope }))).catch(() => { /* not acknowledged, so it is sent again */ });
    };
    ws.onclose = () => end(REOPEN_MS);
  };
  await connect();
  return { stop: () => { stopped = true; current?.(); } };
}

const api = async (method: string, token: string, init: { type: string; body?: string }): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
  const isPost = method === "chat.postMessage";
  try {
    const r = await sendWithWait(() => fetch(`${API}/${method}`, { method: "POST", headers: { "content-type": init.type, authorization: `Bearer ${token}` }, body: init.body,
      ...(isPost ? { signal: AbortSignal.timeout(20_000) } : {}) }));
    const j = asRec(await r.json().catch(() => null));
    if (r.ok && j.ok === true) return { ok: true, value: j };
    if (isPost && (r.status === 408 || r.status >= 500 || (r.ok && j.ok !== false))) return { ok: false, reason: `${method} did not confirm the message`, retryable: true, unsure: true };
    return { ok: false, reason: `${method} was refused: ${str(j.error) || `HTTP ${r.status}`}`, retryable: r.status === 429 || r.status >= 500 };
  } catch { return { ok: false, reason: `${method} did not answer`, retryable: true, ...(isPost ? { unsure: true as const } : {}) }; }
};

/** The app description to paste, or "" when signed mode has no https address to name: such an app would be refused. */
function manifestText(hubAddress: string | null, mode: "socket" | "signed"): string {
  if (mode === "signed" && !hubAddress) return "";
  return [
    "display_information:",
    "  name: Loki",
    "features:",
    "  bot_user:",
    "    display_name: Loki",
    "    always_online: true",
    "oauth_config:",
    "  scopes:",
    "    bot:",
    "      - app_mentions:read",
    "      - channels:history",
    "      - channels:read",
    "      - chat:write",
    "settings:",
    "  event_subscriptions:",
    ...(mode === "signed" ? [`    request_url: ${hubAddress!.replace(/\/+$/, "")}/v1/chat/in/slack`] : []),
    "    bot_events:",
    "      - app_mention",
    "      - message.channels",
    "  org_deploy_enabled: false",
    `  socket_mode_enabled: ${mode === "socket"}`,
    "  token_rotation_enabled: false",
    "",
  ].join("\n");
}

/** The seven steps of the setup, in the chat system's own words. The Hub's page shows them in this order, each beside what it needs. */
const setupSteps = (mode: "socket" | "signed"): string[] => [
  "Copy the app description.",
  "Open api.slack.com/apps, press Create New App, choose Paste a manifest and press Continue. Choose YAML, paste the description over what is there, choose your workspace below it, press Next and then Create. Then open Install App in the menu on the left, press Install to and the name of your workspace, and press Allow.",
  mode === "socket"
    ? "Make the app level token: open Basic Information, find App-Level Tokens, press Generate Token and Scopes and give it any name. Press Add Scope, choose connections:write, press Generate and then Copy. It starts with xapp-."
    : "Find the signing secret: open Basic Information, find App Credentials, press Show beside Signing Secret and copy it.",
  mode === "socket"
    ? "Paste the two keys. For the bot token open OAuth & Permissions, find OAuth Tokens and press Copy. It starts with xoxb-. The app level token is the one from step 3."
    : "Paste the two keys. For the bot token open OAuth & Permissions, find OAuth Tokens and press Copy. It starts with xoxb-. The signing secret is the one from step 3.",
  mode === "socket" ? "Press Test." : "Press Test. Then open App Manifest in the app's settings and verify the request URL there, so that Slack sends messages to this Hub.",
  "Match your chat user to your name on this Hub. In Slack, click your picture, choose Profile, open the menu with the three dots and choose Copy member ID. It starts with U.",
  "In Slack, open a public channel, write /invite @Loki and send it. Then write @Loki and your question.",
];

const escaped = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const WEB = "https?://(?:[^\\s()<>|]|\\([^\\s()<>|]*\\))+";
/** In this order at each place: code, a link or a picture, an address in angle brackets, bold. */
const MARKS = new RegExp(`(\`+)([^\\n]+?)\\1|!?\\[([^\\]\\n]+)\\]\\(\\s*([^\\s()]*(?:\\([^\\s()]*\\)[^\\s()]*)*)(?:\\s+"[^"\\n]*")?\\s*\\)|<(${WEB})>|\\*\\*(?=\\S)([^\\n]+?)(?<=\\S)\\*\\*`, "g");
/** One stretch of markdown. Every character of the text is escaped, and an angle bracket is written only around a web address, so no text can name a person or a channel. */
const inline = (t: string, bold = true): string => {
  let out = "", at = 0;
  for (const m of t.matchAll(MARKS)) {
    const [all, , code, label, url, plain, strong] = m;
    out += escaped(t.slice(at, m.index));
    at = m.index + all.length;
    if (code !== undefined) out += `\`${escaped(code.trim())}\``;
    else if (label !== undefined) { const said = escaped(label.replace(/\*\*|`/g, "").replace(/\|/g, " ")); out += new RegExp(`^${WEB}$`).test(url ?? "") ? `<${escaped(url!)}|${said}>` : said; }
    else if (plain !== undefined) out += `<${escaped(plain)}>`;
    else out += bold ? `*${inline(strong!, false)}*` : inline(strong!, false);
  }
  return out + escaped(t.slice(at));
};
const cellsOf = (row: string): string[] => row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((x) => x.replace(/\\\|/g, "|").trim());
/** The markdown a model writes, as the marks this chat system shows: a link by its name, bold with one star, a heading as a bold line, and each row of a table as one short line. */
export function toMrkdwn(text: string): string {
  const out: string[] = [], lines = text.split(/\r?\n/);
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (fence === "" || mark.startsWith(fence))) { fence = fence === "" ? mark : ""; out.push("```"); continue; }
    if (fence !== "") { out.push(escaped(line)); continue; }
    if (line.includes("|") && (lines[i + 1] ?? "").includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1]!)) {
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) {
        const [first = "", ...rest] = cellsOf(lines[i]!), more = rest.filter(Boolean).map((x) => inline(x)).join(", ");
        out.push([first ? `*${inline(first, false)}*` : "", more].filter(Boolean).join(" "));
      }
      i--;
      continue;
    }
    const head = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)?.[1];
    out.push(head ? `*${inline(head, false)}*` : inline(line));
  }
  if (fence !== "") out.push("```");
  return out.join("\n");
}

export const slackChat: ChatAdapter = {
  name: "slack",
  setupUrl: "https://api.slack.com/apps?new_app=1",
  steps: setupSteps,
  keys: [
    { env: CHAT_TOKEN_ENV, label: "Bot token (Bot User OAuth Token)", help: "It starts with xoxb-.", starts: "xoxb-" },
    { env: CHAT_APP_TOKEN_ENV, label: "App level token", help: "It starts with xapp-.", starts: "xapp-", mode: "socket" },
    { env: CHAT_SECRET_ENV, label: "Signing secret", help: "From App Credentials under Basic Information.", mode: "signed" },
  ],
  badUser: (id) => (/^[UW][A-Z0-9]{5,}$/.test(id) ? null : "That is not a member ID. In Slack, click your picture, choose Profile, open the menu with the three dots and choose Copy member ID. It starts with U."),
  verify: chatVerify,
  signed: chatSignedHeaders,
  read: (rawBody) => readChatEvent("slack", rawBody),
  async post(thread, text, env) {
    const token = env[CHAT_TOKEN_ENV] ?? "";
    if (!token) return { ok: false, reason: `${CHAT_TOKEN_ENV} is not set`, retryable: false };
    const r = await api("chat.postMessage", token, { type: "application/json; charset=utf-8", body: JSON.stringify({ channel: thread.channel, thread_ts: thread.thread, text: toMrkdwn(text), link_names: false }) });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async whoAmI(env) {
    const token = env[CHAT_TOKEN_ENV] ?? "";
    if (!token) return { ok: false, reason: `${CHAT_TOKEN_ENV} is not set`, retryable: false };
    const r = await api("auth.test", token, { type: "application/x-www-form-urlencoded" });
    return r.ok ? { ok: true, value: { id: str(r.value.user_id), name: str(r.value.user), standIn: false } } : r;
  },
  async listen(env, onEvent) {
    const token = env[CHAT_APP_TOKEN_ENV] ?? "";
    if (!token) throw new Error(`${CHAT_APP_TOKEN_ENV} is not set`);
    return socketListen(async () => {
      const r = await api("apps.connections.open", token, { type: "application/x-www-form-urlencoded" });
      if (!r.ok) throw new Error(r.reason);
      return str(r.value.url);
    }, onEvent);
  },
  manifest: manifestText,
  async publicChannel(channel, env) {
    const token = env[CHAT_TOKEN_ENV] ?? "";
    if (!token) return false;
    try {
      const r = await fetch(`${API}/conversations.info?channel=${encodeURIComponent(channel)}`, { headers: { authorization: `Bearer ${token}` } });
      const j = asRec(await r.json()), c = asRec(j.channel);
      return j.ok === true && c.is_channel === true && c.is_private === false;
    } catch { return false; }
  },
};
