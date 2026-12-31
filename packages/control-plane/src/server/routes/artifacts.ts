// Run artifacts read API (CPE-04): a run's events (paged), an allowlist of files from <repo>/.loki/runs/<run>/, and what there is to see of a
// run (pictures and answers, before and after), from that folder or from what a runner sent.
// A runner sends the pictures, their record and, by three fixed names, the run's receipt.json, events.jsonl and app-proof.json.
// Events come from the store. Files are read from disk, so that route is loopback-only (on `act`) and every path is contained:
// the run id must be a known ingested run, the name must match a fixed allowlist, and repos.ts runFileOf finds the file in the run's
// folder or in the copy the repository's record keeps, contained in it. No path appears in a response. The receipt alone has a route of its own (verify.ts).
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { and, asc, eq, gt } from "drizzle-orm";
import type { Context } from "hono";
import { events, runs } from "../../db/schema.ts";
import { baseWords, costWords, readRecord, recordProblem } from "../../../../../loki-ts/src/features/app_proof.ts";
import { listPreviews } from "../../../../../loki-ts/src/ship/adapters/hosted_preview.ts";
import { redactSecrets, stripInvisible } from "../../../../../loki-ts/src/util/redact.ts";
import { currentActor, runInOrg } from "../auth.ts";
import { strayRun } from "../ingest.ts";
import { storeRefusal } from "../../db/tenancy.ts";
import { runDirsOf, runFileOf, runFolderOf } from "../repos.ts";
import type { RouteCtx } from "./index.ts";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
export const EVENTS_DEFAULT = 500;
export const EVENTS_MAX = 1000;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const NAME = /^(?:issue\.json|plan\.json|receipt\.json|receipt\.md|report\.md|task\.md|diff\.patch|app-proof\.json|app-proof\/line-\d{1,3}\.(?:mjs|(?:local|stub|live)\.(?:log|webm)))$/; // app-proof: the app proof record, each line's script and its recordings (#910)

const TYPES: Record<string, string> = {
  json: "application/json; charset=utf-8",
  md: "text/plain; charset=utf-8",
  patch: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  mjs: "text/plain; charset=utf-8",
  webm: "video/webm",
};

export const safeId = (s: string) => ID.test(s) && !s.includes("..");

/** Reads a regular file up to the cap through one descriptor (the size check and the read see the same file). */
export function readCapped(path: string): { status: 200; body: Buffer } | { status: 404 | 413 } {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return { status: 404 }; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 404 };
    if (st.size > MAX_ARTIFACT_BYTES) return { status: 413 };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { status: 200, body: buf.subarray(0, off) };
  } finally { closeSync(fd); }
}

/** The realpath of a file of a run folder, only when it stays under that folder. */
function inFolder(dir: string, name: string): string | null {
  try {
    const file = realpathSync(join(dir, name));
    return file.startsWith(dir + sep) ? file : null;
  } catch { return null; }
}

/** The answer headers of a file from disk: never sniffed, never run as a page, never kept. */
const fileAnswer = (body: Buffer, type: string): Response => new Response(new Uint8Array(body), {
  status: 200,
  headers: {
    "content-type": type,
    "content-length": String(body.length),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "no-store",
  },
});

// ---- what there is to see of a run ----
const SHOT = /^(?:before_after\/(?:before|after)\/)?evidence\/[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.png$/;
const LINE_SHOT = /^app-proof\/line-[0-9]{1,6}\.(?:local|base)\.png$/;
const SHA = /^[0-9a-f]{64}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A runner's line picture is kept under its hash; this pointer says which hash stands for line N. */
const linePointer = (name: string): string => `${name.slice("app-proof/".length, -".png".length)}.sha`;
const RECORD = "before_after/seen.json";
const KEPT = /^kept\/(receipt\.json|events\.jsonl|app-proof\.json)$/;
const NONE_MADE = "No pictures were made for this run.";
const NOT_SENT = "The runner that made this run has not sent its pictures yet.";
/** A runner sends its pictures right after the run: once this has passed, none are on their way. */
const SENDING_MS = 10 * 60_000;
const NOT_THIS_RUN = "This receipt is not the one this run was sealed with, so it is not kept.";
const KEPT_DIFFERS = "This Hub already keeps this file of the run with other content, so the new one is not kept.";
const LOG_DIFFERS = "The log kept for this run does not hold this receipt's seal, so the receipt is not kept.";

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Loose) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => redactSecrets(typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));
const clean = (v: unknown): string => stripInvisible(text(v));
function readJson(path: string | null): Loose | null {
  if (!path) return null;
  const r = readCapped(path);
  if (r.status !== 200) return null;
  try { return obj(JSON.parse(r.body.toString("utf8"))); } catch { return null; }
}

/** Where the Hub keeps what runners sent, beside the folder of the start requests. */
export const seenHome = (requestsDir: string | null | undefined): string => (requestsDir ? dirname(requestsDir) : join(process.env.HOME || homedir(), ".loki", "control"));
const seenStore = (ctx: RouteCtx): string => join(seenHome(ctx.requestsDir), "seen");

interface Shot { file: string; sha: string }
interface Side { status: number | null; body: string }
export interface SeenLine { n: number; line: string; state: "shown" | "not_shown" | "not_runnable"; reason: string | null; steps: string[]; before: string | null; after: string | null; base: string | null }
export interface Seen {
  /** "" when there is nothing to see and nothing on its way */ say: string;
  pictures: { route: string; before: string | null; after: string | null }[];
  answers: { request: string; before: Side | null; after: Side | null; changed: boolean }[];
  left: string[];
  from: "here" | "runner" | null;
  lines?: SeenLine[];
  cost?: string;
  browser?: string;
}

/** The browser sentence without what follows its first words: the rest can hold a path of this computer. */
const browserSay = (s: string): string => clean(s).replace(/^(Loki uses the browser|Loki uses its own browser|Loki downloaded its own browser|Loki could not download its own browser)\b[\s\S]*$/, "$1.");
const lineState = (v: unknown): SeenLine["state"] | null => (v === "shown" || v === "not_shown" || v === "not_runnable" ? v : null);

/** The checked lines of the run's app proof, its cost and its browser. A record that cannot be relied on (recordProblem) gives none of them.
 *  `sent`: the folder holds what a runner sent. Its signature is not checked here (this Hub knows only its own keys); the run and the kept receipt must match. */
function linesOf(runDir: string, run: string, shots: Map<string, Shot>, left: string[], sent = false): Pick<Seen, "lines" | "cost" | "browser"> {
  const proof = readRecord(runDir);
  if (!proof) return {};
  const problem = sent ? sentProblem(runDir, run, proof) : recordProblem(runDir, run, proof);
  if (problem) {
    left.push(`The steps of this run are not shown: ${clean(problem)}.`);
    return {};
  }
  const pic = (name: unknown, n: number): string | null => {
    if (typeof name !== "string" || !name) return null;
    const no = (why: string): null => {
      left.push(`The picture of line ${n} ${why}, so it is not shown.`);
      return null;
    };
    if (!LINE_SHOT.test(name)) return no("is not a picture");
    let file = inFolder(runDir, name), want = "";
    if (sent) {
      const at = inFolder(runDir, linePointer(name)), pointer = at ? readCapped(at) : null;
      want = pointer?.status === 200 ? pointer.body.toString("utf8") : "";
      file = SHA.test(want) ? inFolder(runDir, `${want}.png`) : null;
    }
    const r = file ? readCapped(file) : null;
    if (r?.status === 413) return no("is larger than this Hub serves");
    if (!file || r?.status !== 200) return no(sent ? "was not sent by the computer that ran it" : "is missing from the run's folder");
    if (sent && sha256(r.body) !== want) return no("was changed after the run");
    if (!r.body.subarray(0, PNG.length).equals(PNG)) return no("is not a picture");
    shots.set(name, { file, sha: sha256(r.body) });
    return name;
  };
  const lines: SeenLine[] = [];
  for (const l of list(proof.lines).map(obj)) {
    const state = lineState(l?.["state"]);
    const n = l?.["n"];
    if (!l || !state || typeof n !== "number") continue;
    const base = obj(l["base"]);
    const baseState = lineState(base?.["state"]);
    lines.push({
      n,
      line: clean(l["line"]),
      state,
      reason: typeof l["reason"] === "string" && l["reason"] ? clean(l["reason"]) : null,
      steps: list(l["steps"]).filter((s) => typeof s === "string").map(clean),
      before: pic(base?.["picture"], n),
      after: pic(obj(l["local"])?.["picture"], n),
      base: baseState ? baseWords({ state: baseState, reason: "", ...(base?.["unanswered"] === true ? { unanswered: true } : {}), ...(base?.["dropped"] === true ? { dropped: true } : {}) }, false) : null,
    });
  }
  const record = proof as unknown as Loose;
  const cost = obj(record["cost"]);
  const calls = cost?.["calls"];
  const usd = cost?.["usd"];
  return {
    ...(lines.length ? { lines } : {}),
    ...(typeof calls === "number" ? { cost: costWords({ usd: typeof usd === "number" && Number.isFinite(usd) ? usd : null, calls }) } : {}),
    ...(typeof record["browser"] === "string" ? { browser: browserSay(record["browser"]) } : {}),
  };
}

function sentProblem(dir: string, run: string, proof: { run_id?: unknown; receipt_sha256?: unknown }): string | null {
  if (proof.run_id !== run) return `the app proof was made for run ${typeof proof.run_id === "string" ? proof.run_id : "(none named)"}`;
  const receipt = readJson(inFolder(dir, "receipt.json"));
  return receipt && receipt["receipt_sha256"] !== proof.receipt_sha256 ? "the app proof names another receipt than the one of this run" : null;
}

function laterProof(body: Buffer, at: string, run: string): boolean {
  let sent: Loose | null = null;
  try { sent = obj(JSON.parse(body.toString("utf8"))); } catch { return false; }
  const have = readJson(at)?.["made_at"];
  return sent?.["run_id"] === run && typeof sent["made_at"] === "string" && typeof have === "string" && Date.parse(sent["made_at"]) > Date.parse(have);
}

/** What there is to see of one run, and the files behind the names it lists. Only those names are ever served. */
export function seenOf(ctx: RouteCtx, source: string, run: string): { seen: Seen; shots: Map<string, Shot> } {
  const shots = new Map<string, Shot>();
  const left: string[] = [];
  // A source id is chosen by whoever sends events, so for everyone but the owner the run must name the repository of the folder.
  const a = currentActor();
  const row = ctx.db.select({ r: runs.originRepo, ended: runs.endedAt, runner: runs.runnerId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  const named = row?.r?.toLowerCase() ?? null, coming = !row?.ended || (!!row.runner && Date.now() - Date.parse(row.ended) < SENDING_MS);
  const sentDir = join(seenStore(ctx), source, run);
  let sentReal = sentDir;
  try { sentReal = realpathSync(sentDir); } catch { /* nothing was sent */ }
  // what a runner sent is no run folder of this computer: its pictures are read below, under their hashes
  const mine = runDirsOf(ctx.db, source, run).filter((d) => !a || a.kind === "owner" || d.repo === named).map((d) => d.dir).filter((d) => d !== sentReal && d !== sentDir);
  const runDir = mine.find((d) => inFolder(d, RECORD) ?? inFolder(d, "receipt.json")) ?? mine[0] ?? null;
  let looked = runDir ? linesOf(runDir, run, shots, left) : {};
  let linesFromRunner = false;
  if (!looked.lines?.length) {
    const theirs = linesOf(sentDir, run, shots, left, true);
    if (theirs.lines) {
      looked = theirs;
      linesFromRunner = true;
    }
  }
  const n = looked.lines?.length ?? 0;
  const checked = n ? `Loki checked ${n} line${n === 1 ? "" : "s"} of the acceptance list on the app${linesFromRunner ? ", on the computer that ran it" : ""}.` : "";
  let record = runDir ? readJson(inFolder(runDir, RECORD)) : null;
  let from: Seen["from"] = record ? "here" : null;
  if (!record) {
    record = readJson(join(sentDir, "seen.json"));
    if (record) from = "runner";
  }
  if (!record && runDir) {
    const screens = list(readJson(inFolder(runDir, "receipt.json"))?.["evidence_screens"]).map(obj).filter((s): s is Loose => typeof s?.["path"] === "string" && (s["path"] as string).endsWith(".png"));
    if (screens.length) {
      const pictures = screens.map((s) => ({ route: (s["path"] as string).split("/").pop()!.slice(0, -4), after: s }));
      record = { pictures };
      from = "here";
    }
  }
  // a runner sends its receipt after the pictures, so a kept receipt with no record means there were none
  if (!record) return { seen: { say: checked || (runDir || existsSync(join(sentDir, "receipt.json")) ? NONE_MADE : coming ? NOT_SENT : ""), pictures: [], answers: [], left, from: linesFromRunner ? "runner" : n ? "here" : null, ...looked }, shots };

  const take = (side: unknown, route: string): string | null => {
    const s = obj(side);
    if (!s) return null;
    const name = typeof s["path"] === "string" ? s["path"] : "";
    const sha = typeof s["sha256"] === "string" ? s["sha256"] : "";
    const no = (why: string): null => {
      left.push(`The picture of ${route} ${why}, so it is not shown.`);
      return null;
    };
    if (!SHOT.test(name) || !SHA.test(sha)) return no("is not recorded as a picture");
    const file = from === "runner" ? join(sentDir, `${sha}.png`) : inFolder(runDir!, name);
    const r = file ? readCapped(file) : null;
    if (r?.status === 413) return no("is larger than this Hub serves");
    if (!file || r?.status !== 200) return no(from === "runner" ? "was not sent by the computer that ran it" : "is missing from the run's folder");
    if (sha256(r.body) !== sha) return no("was changed after the run");
    shots.set(name, { file, sha });
    return name;
  };
  const pictures: Seen["pictures"] = [];
  for (const row of list(record["pictures"]).map(obj)) {
    if (!row) continue;
    const route = text(row["route"]);
    const before = take(row["before"], route);
    const after = take(row["after"], route);
    if (before || after) pictures.push({ route, before, after });
  }
  const sideOf = (v: unknown): Side | null => {
    const s = obj(v);
    return s ? { status: typeof s["status"] === "number" ? s["status"] : null, body: text(s["body"]) } : null;
  };
  const answers: Seen["answers"] = [];
  for (const row of list(record["answers"]).map(obj)) {
    if (!row) continue;
    const before = sideOf(row["before"]);
    const after = sideOf(row["after"]);
    answers.push({ request: `${text(row["method"])} ${text(row["path"])}`, before, after, changed: before?.status !== after?.status || before?.body !== after?.body });
  }
  const count = (n: number, word: string): string => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : "");
  const changed = [count(pictures.length, "page"), count(answers.filter((a) => a.changed).length, "answer")].filter(Boolean).join(" and ");
  const why = typeof record["why"] === "string" ? redactSecrets(record["why"]) : "";
  const say = why || (changed ? `${changed} changed.` : answers.length ? "No answer changed." : !pictures.length && checked ? checked : left.length ? "No picture of this run can be shown." : NONE_MADE);
  return { seen: { say, pictures, answers, left, from, ...looked }, shots };
}

/** Writes a file only its owner reads, in folders only its owner opens, whole or not at all. */
function keep(dir: string, name: string, body: Buffer): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const part = join(dir, `.${name}.${process.pid}.part`);
  writeFileSync(part, body, { mode: 0o600 });
  renameSync(part, join(dir, name));
}

/** The file name a route's address ends with, decoded; null when the encoding is malformed. */
function nameAfter(c: Context, mark: string): string | null {
  const path = new URL(c.req.url).pathname;
  const at = path.indexOf(mark);
  try { return decodeURIComponent(at < 0 ? "" : path.slice(at + mark.length)); } catch { return null; }
}

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
  const known = (source: string, run: string) =>
    safeId(source) && safeId(run) && !!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();

  // Paged events for the log: seq > after, ascending. DB only, so it serves on `app` behind the normal guards.
  app.get("/v1/runs/:source/:run/events", (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    if (!known(source, run)) return c.json({ error: "run not found" }, 404);
    const rawAfter = c.req.query("after"), rawLimit = c.req.query("limit");
    if (rawAfter !== undefined && !/^\d{1,15}$/.test(rawAfter)) return c.json({ error: "after must be a non-negative integer" }, 400);
    if (rawLimit !== undefined && !/^\d{1,6}$/.test(rawLimit)) return c.json({ error: "limit must be a positive integer" }, 400);
    const after = rawAfter === undefined ? -1 : Number(rawAfter);
    const limit = Math.min(rawLimit === undefined ? EVENTS_DEFAULT : Number(rawLimit), EVENTS_MAX);
    if (limit < 1) return c.json({ error: "limit must be a positive integer" }, 400);
    const rows = db.select().from(events).where(and(eq(events.sourceId, source), eq(events.runId, run), gt(events.seq, after))).orderBy(asc(events.seq)).limit(limit + 1).all();
    const out = rows.slice(0, limit).map((r) => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }));
    return c.json({ events: out, next_after: out.length ? out[out.length - 1]?.seq ?? null : null, has_more: rows.length > limit });
  });

  // The live previews made of this run's build (<repo>/.loki/previews, #913 and #915), newest first. Loopback only, as the files are this machine's own. A state
  // file this machine did not sign is listed as unsigned and its label is not repeated as Loki's.
  act.get("/v1/runs/:source/:run/previews", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only" }, 403);
    const source = c.req.param("source"), run = c.req.param("run");
    if (!known(source, run)) return c.json({ error: "run not found" }, 404);
    const folder = runFolderOf(db, source, run);
    const mine = folder ? listPreviews(folder).filter((p) => p.state.run_id === run) : [];
    return c.json({
      previews: mine.map(({ state: s, signed }) => ({
        id: s.id, state: s.state, signed, label: signed ? s.label : null, proven: signed && s.proven, why: signed ? s.why : "", host: s.host, url: s.url,
        health: s.health, database: s.database !== null, commit: s.head_sha, created_at: s.created_at, removed_at: s.removed_at,
      })),
    });
  });

  // One allowlisted artifact file. Loopback peer only; a non-loopback bind never registers this route (act is detached).
  act.get("/v1/runs/:source/:run/artifact/*", (c: Context) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only" }, 403);
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? ""; // the route always binds both; an empty one is not a known run
    const name = nameAfter(c, "/artifact/");
    if (name === null) return c.json({ error: "malformed URL encoding" }, 400);
    // Traversal, absolute names, backslashes, NUL and anything off the allowlist all fail this one exact match.
    if (!NAME.test(name)) return c.json({ error: "artifact not on the allowlist" }, 404);
    if (!known(source, run)) return c.json({ error: "run not found" }, 404);
    const file = runFileOf(db, source, run, name);
    if (!file) return c.json({ error: "This Hub's computer does not have this file of the run.", code: "file_not_here" }, 404);
    const r = readCapped(file);
    if (r.status === 413) return c.json({ error: `artifact over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    if (r.status !== 200) return c.json({ error: "artifact not found" }, 404);
    const ext = name.slice(name.lastIndexOf(".") + 1);
    return fileAnswer(r.body, TYPES[ext] ?? "application/octet-stream");
  });

  // Pictures and answers for every signed-in person who sees the run's repository: on `app`, so a phone reaches them.
  const hidden = (source: string, run: string): boolean => {
    const a = currentActor();
    return !known(source, run) || (!!a && a.kind !== "owner" && !runInOrg(db, source, run, a));
  };
  const noRun = { error: "run not found", code: "run_not_found" };
  app.get("/v1/runs/:source/:run/seen", (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    if (hidden(source, run)) return c.json(noRun, 404);
    return c.json(seenOf(ctx, source, run).seen);
  });
  app.get("/v1/runs/:source/:run/seen/*", (c: Context) => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    if (hidden(source, run)) return c.json(noRun, 404);
    const shot = seenOf(ctx, source, run).shots.get(nameAfter(c, "/seen/") ?? "");
    const r = shot && readCapped(shot.file);
    // the bytes that go out are the bytes that were hashed
    if (!shot || r?.status !== 200 || sha256(r.body) !== shot.sha) return c.json({ error: "picture not found" }, 404);
    return fileAnswer(r.body, "image/png");
  });

  // What a runner sends. A run token is tied to its run as the events route ties it: a run of another organisation than its item's is refused.
  const refused = (c: Context, source: string, run: string, cap = true): Response | null => {
    if (!known(source, run)) return c.json(noRun, 404);
    const a = currentActor();
    if (a && a.kind !== "owner" && a.item && strayRun(db, a.item, { source, run_id: run })) return c.json({ error: "this run token is for another organisation's work", code: "run_not_in_org" }, 403);
    // region pin: what a run left is not stored here either, as its records are not (ingest.ts)
    const org = (db.$client.query("select org_id from runs where source_id = ? and run_id = ?").get(source, run) as { org_id: string | null } | null)?.org_id;
    const elsewhere = org ? storeRefusal(db.$client, org) : null;
    if (elsewhere) return c.json({ error: `${elsewhere}.`, code: "region_pinned" }, 403);
    if (cap && Number(c.req.header("content-length") ?? 0) > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    return null;
  };
  /** Whether a kept log holds the seal of the receipt with this hash. */
  const logHolds = (path: string, hash: string): boolean => {
    let raw = "";
    try { raw = readFileSync(path, "utf8"); } catch { return false; }
    return raw.split("\n").some((line) => {
      try {
        const e = obj(JSON.parse(line));
        return e?.["type"] === "receipt.sealed" && obj(e["data"])?.["receipt_sha256"] === hash;
      } catch { return false; }
    });
  };
  // The receipt, its log and the app proof of a run made elsewhere. They are data: shown and checked, never run, and they change no label.
  const keepSent = async (c: Context, source: string, run: string, name: string): Promise<Response> => {
    const isLog = name === "events.jsonl";
    const type = isLog ? "application/x-ndjson" : "application/json";
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith(type)) return c.json({ error: `content-type must be ${type}` }, 400);
    const body = Buffer.from(await c.req.arrayBuffer());
    // the log has no cap: the signature check reads all of it, and the events route already takes these lines
    if (!isLog && body.length > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    const sha = c.req.header("x-loki-sha256") ?? "";
    if (!SHA.test(sha) || sha256(body) !== sha) return c.json({ error: "x-loki-sha256 is not the hash of the bytes" }, 400);
    const dir = join(seenStore(ctx), source, run);
    const at = join(dir, name);
    if (existsSync(at)) {
      if (sha256(readFileSync(at)) === sha) return c.json({ ok: true });
      // until a receipt is kept the pair is not complete, and a resumed run's longer log takes the old one's place
      // a later check of this run takes the earlier app proof's place
      const newer = name === "app-proof.json" && laterProof(body, at, run);
      if (!newer && (!isLog || existsSync(join(dir, "receipt.json")))) return c.json({ error: KEPT_DIFFERS, code: "kept_differs" }, 409);
    }
    if (!isLog) {
      let doc: Loose | null = null;
      try { doc = obj(JSON.parse(body.toString("utf8"))); } catch { /* refused below */ }
      if (name === "receipt.json") {
        const hash = doc?.["receipt_sha256"];
        const sealed = db.select({ d: events.data }).from(events).where(and(eq(events.sourceId, source), eq(events.runId, run), eq(events.type, "receipt.sealed"))).all().map((e) => (e.d as { receipt_sha256?: unknown } | null)?.receipt_sha256);
        if (doc?.["run_id"] !== run || typeof hash !== "string" || !sealed.includes(hash)) return c.json({ error: NOT_THIS_RUN, code: "not_this_run" }, 400);
        // kept only beside a log that holds its seal, or the signature check would call it tampered
        if (!logHolds(join(dir, "events.jsonl"), hash)) return c.json({ error: LOG_DIFFERS, code: "kept_differs" }, 409);
      } else if (!doc) return c.json({ error: "not an app proof record" }, 400);
    }
    keep(dir, name, body);
    return c.json({ ok: true });
  };

  // the record route first: Hono's `seen/*` also matches `seen`
  app.put("/v1/runs/:source/:run/seen", async (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    const no = refused(c, source, run);
    if (no) return no;
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const body = Buffer.from(await c.req.arrayBuffer());
    if (body.length > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    let record: Loose | null = null;
    try { record = obj(JSON.parse(body.toString("utf8"))); } catch { /* refused below */ }
    if (record?.["schema"] !== "loki.seen/1" || record["run_id"] !== run) return c.json({ error: "not the record of this run" }, 400);
    keep(join(seenStore(ctx), source, run), "seen.json", body);
    return c.json({ ok: true });
  });
  app.put("/v1/runs/:source/:run/seen/*", async (c: Context) => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    const name = nameAfter(c, "/seen/") ?? "";
    const no = refused(c, source, run, name !== "kept/events.jsonl");
    if (no) return no;
    const kept = KEPT.exec(name)?.[1];
    if (kept) return keepSent(c, source, run, kept);
    const sha = c.req.header("x-loki-sha256") ?? "";
    const ofLine = LINE_SHOT.test(name);
    if (!ofLine && !SHOT.test(name)) return c.json({ error: "not the name of a picture" }, 400);
    if ((c.req.header("content-type") ?? "").toLowerCase() !== "image/png") return c.json({ error: "content-type must be image/png" }, 400);
    const body = Buffer.from(await c.req.arrayBuffer());
    if (body.length > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    if (!body.subarray(0, PNG.length).equals(PNG)) return c.json({ error: "the bytes are not a PNG picture" }, 400);
    if (!SHA.test(sha) || sha256(body) !== sha) return c.json({ error: "x-loki-sha256 is not the hash of the bytes" }, 400);
    keep(join(seenStore(ctx), source, run), `${sha}.png`, body); // the stored name is the hash, never the sent name
    if (ofLine) keep(join(seenStore(ctx), source, run), linePointer(name), Buffer.from(sha));
    return c.json({ ok: true });
  });
}
