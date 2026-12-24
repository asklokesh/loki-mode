// Run artifacts read API (CPE-04): a run's events (paged), an allowlist of files from <repo>/.loki/runs/<run>/, and what there is to see of a
// run (pictures and answers, before and after), from that folder or from what a runner sent.
// Events come from the store. Files are read from disk, so that route is loopback-only (on `act`) and every path is contained:
// the run id must be a known ingested run with a discovered local repo, the name must match a fixed allowlist, and the
// realpath of the file must stay under the realpath of <repo>/.loki/runs/<run>. The repo path never appears in a response.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { and, asc, eq, gt } from "drizzle-orm";
import type { Context } from "hono";
import { events, localRepos, runs } from "../../db/schema.ts";
import { listPreviews } from "../../../../../loki-ts/src/ship/adapters/hosted_preview.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { currentActor, runInOrg } from "../auth.ts";
import { strayRun } from "../ingest.ts";
import type { RouteCtx } from "./index.ts";
import { originSlug } from "./workspace.ts";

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

/** The realpath of <repo>/.loki/runs/<run>, only when that folder is itself no link. */
function runFolderIn(repo: string, run: string): string | null {
  try {
    const runsRoot = realpathSync(join(repo, ".loki", "runs"));
    const runDir = realpathSync(join(runsRoot, run));
    return runDir === join(runsRoot, run) ? runDir : null;
  } catch { return null; }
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
const SHA = /^[0-9a-f]{64}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RECORD = "before_after/seen.json";
const NONE_MADE = "No pictures were made for this run.";
const NOT_SENT = "The pictures of this run are on the computer that ran it, and it has not sent them.";

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Loose) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => redactSecrets(typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));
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
export interface Seen {
  say: string;
  pictures: { route: string; before: string | null; after: string | null }[];
  answers: { request: string; before: Side | null; after: Side | null; changed: boolean }[];
  left: string[];
  from: "here" | "runner" | null;
}

/** What there is to see of one run, and the files behind the names it lists. Only those names are ever served. */
export function seenOf(ctx: RouteCtx, source: string, run: string): { seen: Seen; shots: Map<string, Shot> } {
  const shots = new Map<string, Shot>();
  const left: string[] = [];
  const repo = ctx.db.select({ p: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
  // A source id is chosen by whoever sends events, so for everyone but the owner the run must name the repository of the folder.
  const a = currentActor();
  const named = ctx.db.select({ r: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.r?.toLowerCase() ?? null;
  const ours = !!repo && (!a || a.kind === "owner" || (originSlug(repo.p)?.toLowerCase() ?? null) === named);
  const runDir = repo && ours ? runFolderIn(repo.p, run) : null;
  const sentDir = join(seenStore(ctx), source, run);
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
  if (!record) return { seen: { say: runDir ? NONE_MADE : NOT_SENT, pictures: [], answers: [], left, from: null }, shots };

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
  const say = why || (changed ? `${changed} changed.` : answers.length ? "No answer changed." : left.length ? "No picture of this run can be shown." : NONE_MADE);
  return { seen: { say, pictures, answers, left, from }, shots };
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
    const repo = db.select({ p: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
    const mine = repo ? listPreviews(repo.p).filter((p) => p.state.run_id === run) : [];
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
    const repo = db.select({ p: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
    if (!repo) return c.json({ error: "artifact not available" }, 404);
    const runDir = runFolderIn(repo.p, run);
    const file = runDir && inFolder(runDir, name);
    if (!file) return c.json({ error: "artifact not found" }, 404);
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
  const refused = (c: Context, source: string, run: string): Response | null => {
    if (!known(source, run)) return c.json(noRun, 404);
    const a = currentActor();
    if (a && a.kind !== "owner" && a.item && strayRun(db, a.item, { source, run_id: run })) return c.json({ error: "this run token is for another organisation's work", code: "run_not_in_org" }, 403);
    if (Number(c.req.header("content-length") ?? 0) > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    return null;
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
    const no = refused(c, source, run);
    if (no) return no;
    const sha = c.req.header("x-loki-sha256") ?? "";
    if (!SHOT.test(nameAfter(c, "/seen/") ?? "")) return c.json({ error: "not the name of a picture" }, 400);
    if ((c.req.header("content-type") ?? "").toLowerCase() !== "image/png") return c.json({ error: "content-type must be image/png" }, 400);
    const body = Buffer.from(await c.req.arrayBuffer());
    if (body.length > MAX_ARTIFACT_BYTES) return c.json({ error: `over ${MAX_ARTIFACT_BYTES} bytes` }, 413);
    if (!body.subarray(0, PNG.length).equals(PNG)) return c.json({ error: "the bytes are not a PNG picture" }, 400);
    if (!SHA.test(sha) || sha256(body) !== sha) return c.json({ error: "x-loki-sha256 is not the hash of the bytes" }, 400);
    keep(join(seenStore(ctx), source, run), `${sha}.png`, body); // the stored name is the hash, never the sent name
    return c.json({ ok: true });
  });
}
