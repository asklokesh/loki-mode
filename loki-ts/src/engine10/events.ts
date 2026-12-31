// Loki 10 event log (docs/v10/ENGINE.md "Event log"): append-only JSONL at <repo>/.loki/runs/<run-id>/events.jsonl, written only by the supervisor.
import { closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, truncateSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { costUsdOf, runCost, noModelUsed } from "../util/child_ledger.ts";
import { createHash } from "node:crypto";
import { CHANGE_EVENT_REQUIRED, CHANGE_ID_RE, CHANGE_STREAM_PREFIX, currentLabel, STANDARDS_EVENT_REQUIRED, STANDARDS_RESULTS } from "./types.ts";
import type { ChangeEventDataOf, ChangeLinkedData, ChangeEventType, EventEnvelope, EventType, Obj, StageName, Verdict } from "./types.ts";
import { ghHost } from "../util/code_host.ts";
import { redactSecrets } from "../util/redact.ts";
import { clipWords, firstSentence } from "../util/term_width.ts";
import { fullFlush } from "../util/full_flush.ts";
import { withStoppedEdits } from "../e10ext/preexisting_dirty.ts";

const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const KEYS = ["v", "seq", "ts", "run", "type", "stage", "data"] as const;

/** Returns null when valid, else a reason. Unknown `type` values are accepted. */
export function validateEnvelope(x: unknown): string | null {
  if (!isObj(x)) return "not an object";
  for (const k of KEYS) if (!(k in x)) return `missing ${k}`;
  if (x.v !== 1) return "v must be 1";
  if (!Number.isInteger(x.seq) || (x.seq as number) < 0) return "seq must be a non-negative integer";
  if (typeof x.ts !== "string" || !ISO_TS.test(x.ts)) return "ts must be ISO-8601 UTC";
  if (typeof x.run !== "string" || x.run === "") return "run must be a non-empty string";
  if (typeof x.type !== "string" || x.type === "") return "type must be a non-empty string";
  if (x.stage !== null && (typeof x.stage !== "string" || x.stage === "")) return "stage must be a string or null";
  if (!isObj(x.data)) return "data must be an object";
  for (const k of ["group_id", "unit_id"]) if (k in x.data && (typeof x.data[k] !== "string" || x.data[k] === "")) return `${k} must be a non-empty string`; // D61-14
  if ("deps" in x.data && (!Array.isArray(x.data.deps) || x.data.deps.some((d) => typeof d !== "string"))) return "deps must be a string array";
  // A1: change_id is checked only where it is read (run.started and the four change types); on any other type it is inert, as before change_id existed, so a worker line carrying one is never refused
  const changeTyped = Object.hasOwn(CHANGE_EVENT_REQUIRED, x.type);
  if ((changeTyped || x.type === "run.started") && "change_id" in x.data && (typeof x.data.change_id !== "string" || !CHANGE_ID_RE.test(x.data.change_id))) return "change_id must be 1 to 128 of A-Z a-z 0-9 . _ : -";
  if (Object.hasOwn(STANDARDS_EVENT_REQUIRED, x.type)) return standardsEventError(x.type, x.data);
  return changeTyped ? changeEventError(x.type as ChangeEventType, x.data, x.run) : null;
}
/** D1 STANDARDS PACKS: why this standards event data is unusable, or null. A report never carries a verdict, label or not_proven key. */
export function standardsEventError(type: string, data: Obj): string | null {
  for (const k of STANDARDS_EVENT_REQUIRED[type] ?? []) if (typeof data[k] !== "string" || (data[k] === "" && k !== "evidence")) return `${type}: ${k} must be a non-empty string`;
  for (const k of ["verdict", "label", "not_proven"]) if (k in data) return `${type}: must not carry a ${k} key (standards are reported only)`;
  if (type === "standards.check" && !(STANDARDS_RESULTS as readonly string[]).includes(data.result as string)) return `${type}: result must be one of ${STANDARDS_RESULTS.join(", ")}`;
  return null;
}

/** A1 CHANGE GRAPH: why this change event data is unusable, or null (types.ts ChangeEventData block). In a change stream data.change_id is required. */
export function changeEventError(type: ChangeEventType, data: Obj, run = ""): string | null {
  for (const k of CHANGE_EVENT_REQUIRED[type]) if (typeof data[k] !== "string" || data[k] === "") return `${type}: ${k} must be a non-empty string`;
  if ("verdict" in data) return `${type}: must not carry a verdict key`;
  if (run.startsWith(CHANGE_STREAM_PREFIX) && !("change_id" in data)) return `${type}: change_id is required in a change stream`;
  return null;
}
/** A1: appends one change event and never throws: a bad shape, or a log that cannot be written, is reported on stderr and nothing is recorded,
 *  so a recording failure never stops or fails a run (plan section 5a rule 3). Returns whether the event was written. */
export function recordChangeEvent<T extends ChangeEventType>(log: { append(type: string, stage: StageName | null, data: Obj): unknown }, type: T, data: ChangeEventDataOf[T], stage: StageName | null = null): boolean {
  try { // everything inside: null data or an unknown type is reported, never thrown
    const d = data as unknown as Obj;
    if (!Object.hasOwn(CHANGE_EVENT_REQUIRED, type)) throw new Error("not a change event type");
    if (typeof d !== "object" || d === null || Array.isArray(d)) throw new Error("data must be an object");
    const bad = changeEventError(type, d) ?? ("change_id" in d && (typeof d.change_id !== "string" || !CHANGE_ID_RE.test(d.change_id)) ? "change_id is not a valid change id" : null);
    if (bad) throw new Error(bad);
    log.append(type, stage, d);
    return true;
  } catch (err) {
    try { process.stderr.write(`loki: ${type} not recorded: ${err instanceof Error ? err.message : String(err)}\n`); } catch { /* nothing more to do */ }
    return false;
  }
}

/** A1: the issue reference in one spelling, so one issue is one Change however it was named (a GitHub issue or pull request URL or owner/repo#N, any
 *  case: GitHub numbers issues and pull requests from one sequence; jira:KEY or a Jira browse URL; linear:KEY or a Linear issue URL). A bare #N or N is
 *  qualified with the origin repo; with no origin repo it names no issue anyone else can share, so the result is null (the caller uses the run id). */
export function canonicalIssueRef(ref: string, originRepo: string | null = null): string | null {
  const s = ref.trim();
  // the common spelling first: with no colon there is no address, jira or linear form to try, and this is asked of every run of a store
  if (!s.includes(":")) { const plain = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s); if (plain) return `${plain[1]!.toLowerCase()}#${plain[2]}`; }
  const page = s.replace(/[?#].*$/, "").replace(/^http:/i, "https:").replace(/^https:\/\/www\./i, "https://"), host = /^https:\/\/([^/]+)\//i.exec(page)?.[1]?.toLowerCase();
  let m = (host !== undefined && (host === "github.com" || host === ghHost()) ? /^https:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:\/.*)?$/i.exec(page) : null) ?? /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s);
  if (m) return `${m[1]!.toLowerCase()}#${m[2]}`;
  m = /^#?(\d+)$/.exec(s);
  if (m) return originRepo ? `${originRepo.toLowerCase()}#${m[1]}` : null;
  m = /^jira:([A-Za-z][A-Za-z0-9_]*-\d+)$/i.exec(s) ?? /^https?:\/\/[^/\s]+\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?(?:[?#].*)?$/i.exec(s);
  if (m) return `jira:${m[1]!.toUpperCase()}`;
  m = /^linear:([A-Za-z][A-Za-z0-9]*-\d+)$/i.exec(s) ?? /^https?:\/\/linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#].*)?$/i.exec(s);
  if (m) return `linear:${m[1]!.toUpperCase()}`;
  return s.replace(/\/+$/, "").toLowerCase();
}
/** A1: the change_id a run records on run.started. LOKI_CHANGE_ID when a caller set a valid one (an invalid one is reported once on stderr and
 *  ignored); else derived from the issue reference (the same issue always gives the same id); else the run id (a text task is a Change of its own).
 *  Never throws: any failure falls back to the run id. */
export function changeIdFor(o: { env?: NodeJS.ProcessEnv; issueRef?: string | null; originRepo?: string | null; runId: string }): string {
  try {
    const set = o.env?.LOKI_CHANGE_ID?.trim();
    if (set) {
      if (CHANGE_ID_RE.test(set)) return set;
      process.stderr.write(`loki: ignoring LOKI_CHANGE_ID (need 1 to 128 of A-Z a-z 0-9 . _ : -); this run records its own change id\n`);
    }
    const canon = o.issueRef ? canonicalIssueRef(o.issueRef, o.originRepo ?? null) : null;
    if (canon) return `chg-${createHash("sha256").update(canon).digest("hex").slice(0, 20)}`;
  } catch { /* fall through to the run id */ }
  return o.runId;
}
/** D2: the change.linked a caller named in the supervisor's start env LOKI_CHANGE_LINK ({"rel","ref","url"?} as compact JSON, at most 2048
 *  bytes): rel one of CHANGE_LINK_RELS, ref 1 to 200 of A-Z a-z 0-9 . _ : # / @ + -, url https with no space, quote or angle bracket, at most
 *  500. Returns the data, or why it is ignored. Never throws. */
export const CHANGE_LINK_RELS = ["request", "pr", "pipeline", "ticket"] as const;
/** An https URL that parses, with a host and no user or password part (a link with credentials or a look-alike "host@other" form is refused). */
function plainHttpsUrl(u: string): boolean { try { const x = new URL(u); return x.protocol === "https:" && x.username === "" && x.password === "" && x.host !== ""; } catch { return false; } }
export function changeLinkFromEnv(raw: string): ChangeLinkedData | string {
  try {
    if (raw.length > 2048) return "over 2048 bytes";
    const x: unknown = JSON.parse(raw);
    if (typeof x !== "object" || x === null || Array.isArray(x)) return "not a JSON object";
    const o = x as Record<string, unknown>, extra = Object.keys(o).find((k) => !["rel", "ref", "url"].includes(k));
    if (extra !== undefined) return "unknown key";
    if (!(CHANGE_LINK_RELS as readonly unknown[]).includes(o.rel)) return `rel must be one of ${CHANGE_LINK_RELS.join(", ")}`;
    if (typeof o.ref !== "string" || !/^[A-Za-z0-9._:#/@+-]{1,200}$/.test(o.ref)) return "ref must be 1 to 200 of A-Z a-z 0-9 . _ : # / @ + -";
    if (o.url !== undefined && (typeof o.url !== "string" || o.url.length > 500 || !/^https:\/\/[\x21-\x7e]+$/.test(o.url) || /["'`<>\\]/.test(o.url) || !plainHttpsUrl(o.url))) return "url must be https with no credentials in it, printable ASCII, at most 500, no quote, backslash or angle bracket";
    return { rel: o.rel as string, ref: o.ref, ...(typeof o.url === "string" ? { url: o.url } : {}) };
  } catch { return "not JSON"; }
}
export function makeEvent(
  run: string, seq: number, type: EventType | (string & {}), stage: EventEnvelope["stage"], data: Obj,
  ts: string = new Date().toISOString(),
): EventEnvelope {
  return { v: 1, seq, ts, run, type, stage, data };
}
function parseLine(line: string): EventEnvelope | null {
  if (line.trim() === "") return null;
  try {
    const x: unknown = JSON.parse(line);
    return validateEnvelope(x) === null ? (x as EventEnvelope) : null;
  } catch {
    return null; // torn or corrupt line
  }
}
/** Reads every valid event. A torn last line (or any unparseable line) is skipped. */
export function readEvents(path: string): EventEnvelope[] {
  return existsSync(path) ? parseEvents(readFileSync(path, "utf8")) : [];
}
/** Parse the same bytes that a reader will check against a seal. */
export function parseEvents(raw: string): EventEnvelope[] {
  const out: EventEnvelope[] = [];
  for (const line of raw.split("\n")) {
    const e = parseLine(line);
    if (e) out.push(e);
  }
  return out;
}
/** Event types whose append is flushed to the disk itself (full flush where the platform has one) before the file is closed. */
export const FLUSH_TYPES: ReadonlySet<string> = new Set(["stage.completed", "stage.failed", "run.completed", "receipt.sealed", "log.sealed", "pr.opened", "act.intent", "act.result"]);
/** Cuts an unterminated last line back to the last newline. True when something was cut. */
export function repairTornTail(path: string): boolean {
  if (!existsSync(path)) return false;
  const buf = readFileSync(path);
  if (buf.length === 0 || buf[buf.length - 1] === 0x0a) return false;
  truncateSync(path, buf.lastIndexOf(0x0a) + 1);
  return true;
}
/** The single writer. Opens with O_APPEND and writes each line in one write(2).  The constructor truncates a torn (unterminated) last line back to the last newline, so a tamper hash (E-03) must be seeded from the file AFTER construction, not before. */
export class EventLog {
  private nextSeq: number;
  constructor(readonly path: string, readonly run: string, private readonly now: () => string = () => new Date().toISOString()) {
    if (!run) throw new Error("EventLog: run id required");
    mkdirSync(dirname(path), { recursive: true });
    const prior = readEvents(path);
    this.nextSeq = prior.length ? Math.max(...prior.map((e) => e.seq)) + 1 : 0;
    // A torn last line has no newline; truncate it so the next event is not glued to it and no torn line survives mid-log.
    repairTornTail(path);
  }

  append(type: EventType | (string & {}), stage: StageName | null, data: Obj): EventEnvelope {
    const e = makeEvent(this.run, this.nextSeq, type, stage, data, this.now());
    const bad = validateEnvelope(e);
    if (bad) throw new Error(`EventLog: invalid event: ${bad}`);
    this.writeRaw(JSON.stringify(e) + "\n", FLUSH_TYPES.has(type));
    this.nextSeq++;
    return e;
  }

  private writeRaw(s: string, flush = false): void {
    // ponytail: open per append; keep an fd open if append rate ever matters
    const fd = openSync(this.path, "a");
    try {
      const at = fstatSync(fd).size;
      try { writeFileSync(fd, s); } catch (e) { ftruncateSync(fd, at); throw e; } // a full disk: a line goes in whole or not at all, never half
      if (flush) fullFlush(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export interface Folded {
  /** Last event seen per stage (any type). */
  stages: Partial<Record<string, EventEnvelope>>;
  /** Stages with a stage.completed, in first-completion order (resume starts after these). */
  completed: string[];
  run: {
    started: EventEnvelope | null;
    completed: EventEnvelope | null;
    tampered: boolean;
    verdict: Verdict | null;
  };
  /** usd is null if no cost event or any cost event was unmeasured; never a fake 0.  cacheReadTokens/cacheCreationTokens (E-50): output.ts's foldCostTokens() sums these independently from raw events, so it never double-counts this field. */
  cost: { usd: number | null; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
  lastSeq: number;
}

export function fold(events: EventEnvelope[]): Folded {
  const f: Folded = {
    stages: {},
    completed: [],
    run: { started: null, completed: null, tampered: false, verdict: null },
    cost: { usd: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    lastSeq: -1,
  };
  for (const e of events) {
    f.lastSeq = Math.max(f.lastSeq, e.seq);
    // A stage that ended stays ended until it starts again: work beside it (the already-there reader) may report its cost after intake is done, and intake's record, with the base of the run, is still the record
    if (e.stage !== null && (e.type.startsWith("stage.") || !/^stage\.(?:completed|failed|skipped)$/.test(f.stages[e.stage]?.type ?? ""))) f.stages[e.stage] = e;
    if (e.type === "stage.completed" && e.stage !== null && !f.completed.includes(e.stage)) f.completed.push(e.stage);
    else if (e.type === "run.started") f.run.started = e;
    else if (e.type === "run.completed") {
      f.run.completed = e;
      f.run.verdict = typeof e.data.verdict === "string" ? (currentLabel(e.data.verdict) as Verdict) : null; // a log an older Loki wrote reads in today's words
    } else if (e.type === "run.resumed" && e.data.phase !== "publish") { f.run.completed = null; f.run.verdict = null; } // it goes on: the earlier end is not how it stands. A publish resume may stop with no new end
    else if (e.type === "tamper.detected") f.run.tampered = true;
    else if (e.type === "cost") {
      if (typeof e.data.input_tokens === "number") f.cost.inputTokens += e.data.input_tokens;
      if (typeof e.data.output_tokens === "number") f.cost.outputTokens += e.data.output_tokens;
      if (typeof e.data.cache_read_tokens === "number") f.cost.cacheReadTokens += e.data.cache_read_tokens;
      if (typeof e.data.cache_creation_tokens === "number") f.cost.cacheCreationTokens += e.data.cache_creation_tokens;
    }
  }
  f.cost.usd = costUsdOf(events);
  const intake = f.stages["intake"];
  if (intake?.type === "stage.completed") f.stages["intake"] = { ...intake, data: withStoppedEdits(intake.data, events) }; // #353: a person's edits made while the run was stopped are theirs
  return f;
}

// E-69: per-session measured/total counts and dollar sum from the raw cost events (not fold()'s cost.usd, which is null once any session is unpriced). Lives next to fold() so a pure reader (the dashboard) need not import the supervisor. A TAMPERED log reports no measured cost. With lokiRoot, never-ran quota attempts drop out and this run's child-session ledger lines join (util/child_ledger.ts runCost, the same rule the receipt uses).
export function partialCost(events: EventEnvelope[], tampered = false, lokiRoot?: string): { measured: number; total: number; usd: number } {
  const r = tampered ? null : runCost(events, lokiRoot);
  return { measured: r?.measuredCount ?? 0, total: r?.totalCount ?? 0, usd: r?.partialUsd ?? 0 };
}

/** THE run dollar total (run.completed, console Cost line, Slack, handoff, status, dashboard): runCost: live stage cost events plus this run's child sessions. Null when tampered or any part is unknown, never an undercount. */
export const runCostUsd = (events: EventEnvelope[], tampered = false, lokiRoot?: string): number | null => {
  const usd = tampered ? null : runCost(events, lokiRoot).usd;
  return usd === 0 && onlyUnmetered(events) ? null : usd;
};

/** Every cost event of the run is the CLI invoker's placeholder: a zero nobody measured, so the run has no recorded cost. */
export const onlyUnmetered = (events: readonly EventEnvelope[]): boolean => {
  const costs = events.filter((e) => e.type === "cost");
  return costs.length > 0 && costs.every((e) => e.data["source"] === "cli-invoker-unmetered");
};

/** runCostUsd of a run that is over: one that called no model cost $0.00. While a run works, no cost yet stays unknown. */
export const endedCostUsd = (events: EventEnvelope[], tampered = false, lokiRoot?: string): number | null => (!tampered && noModelUsed(events, lokiRoot) ? 0 : runCostUsd(events, tampered, lokiRoot));

/** The summary Cost inputs for a run's events. A run whose every cost event is the CLI invoker's unmetered marker (a recorded 0, no provider dollars) has no measured cost: usd null and zero measured sessions, so the Cost line reads "not measured", never "$0.00". A tampered log reports no trusted figure. */
export function summaryCost(events: EventEnvelope[], tampered: boolean, lokiRoot?: string): { usd: number | null; pc: { measured: number; total: number; usd: number }; allUnmetered: boolean } {
  const pc = partialCost(events, tampered, lokiRoot);
  return { usd: runCostUsd(events, tampered, lokiRoot), pc, allUnmetered: onlyUnmetered(events) && pc.measured === 0 };
}

/** Replays existing events synchronously, then polls for appended ones. An incomplete trailing line is held until its newline arrives. Returns stop(). */
export function tail(path: string, onEvent: (e: EventEnvelope) => void, opts: { intervalMs?: number } = {}): () => void {
  let offset = 0;
  let pending: Buffer = Buffer.alloc(0);
  const poll = (): void => {
    if (!existsSync(path)) return;
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size < offset) { offset = 0; pending = Buffer.alloc(0); } // truncated or replaced
      if (size === offset) return;
      const buf = Buffer.alloc(size - offset);
      readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      // Split on bytes, so a multi-byte character cut by a partial write is not mangled.
      pending = Buffer.concat([pending, buf]);
      const nl = pending.lastIndexOf(0x0a);
      if (nl < 0) return;
      const complete = pending.subarray(0, nl).toString("utf8");
      pending = pending.subarray(nl + 1);
      for (const line of complete.split("\n")) {
        const e = parseLine(line);
        if (e) onEvent(e);
      }
    } finally {
      closeSync(fd);
    }
  };
  poll();
  const timer = setInterval(poll, opts.intervalMs ?? 250);
  return () => clearInterval(timer);
}
export const conflictReasonOf = (events: readonly EventEnvelope[]): string | undefined => { const of = (s: string) => events.findLast((e) => e.type === "stage.completed" && e.stage === s && typeof e.data["spec_conflict_reason"] === "string" && e.data["spec_conflict_reason"] !== "")?.data["spec_conflict_reason"] as string | undefined; return of("fix") ?? of("implement") ?? of("plan"); }; // FC-FIX-CONFLICT-STALLED: the one reader of a run's spec-conflict reason (last confirming fix round, else implement); raw, callers sanitize

/** #746: the question a BLOCKED run asks, in plain words. `summary` is one or two plain sentences, `choices` 0 to 4 short answers, `details` the full
 *  reason. source: "model" (the raise-time card call, util/conflict_resume.ts questionCard), "harness" (a question Loki itself wrote, decide not offered),
 *  "fallback" (an old run, or a card call that gave nothing: the first sentence, cleanly cut). The raw spec_conflict_reason is never replaced: every
 *  harness reader keeps reading it. decidable: Let Loki decide is offered (false for a harness question and after one decide on this run). */
export interface QuestionCard { summary: string; choices: string[]; details: string; source: "model" | "harness" | "fallback"; decidable: boolean }
export const QUESTION_SUMMARY_MAX = 240, QUESTION_CHOICE_MAX = 80, QUESTION_DETAILS_MAX = 4000;
/** One display line: control characters (C0, C1, bidi, zero-width) to spaces, secrets redacted, backticks to quotes (output.ts plainLine, redact.ts sanitizeReason). */
export const cardText = (v: unknown): string => redactSecrets(String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u061c\u180e\ufeff]+/g, " ")).replace(/`/g, "'").replace(/ {2,}/g, " ").trim();
/** A stored card part, or null when it is missing, empty or over its cap (that field then falls back). */
export function cleanCard(x: unknown): { summary: string | null; choices: string[] } {
  const o = isObj(x) ? x : {}, s = cardText(o["summary"]);
  const choices = (Array.isArray(o["choices"]) ? o["choices"] : []).map(cardText).filter((c) => c !== "" && c.length <= QUESTION_CHOICE_MAX).slice(0, 4);
  return { summary: s !== "" && s.length <= QUESTION_SUMMARY_MAX ? s : null, choices };
}
export const OUT_OF_REPO_CARD = { summary: "This task needs a change outside this repository, so Loki stopped. Do you want only the part inside this repository done?", choices: ["Do only the part in this repository", "Stop here"] } as const;
export const DECIDE_FAILED = "Loki could not choose safely.";
/** The fixed start of the system readers' question (estate/plan_feed.ts): only a person settles it, so Let Loki decide is not offered. */
export const ESTATE_ASK = "The system readers could not settle what this change reaches.";
/** #746 Let Loki decide: the one answer text every surface records (its sha256 keeps isAnsweredResume valid). The run.resumed flag decide:true, never this text, selects the decide behavior: a person who types it gets an ordinary typed answer. */
export const DECIDE_ANSWER = "Decide for me: pick the safest reading from the issue, the project and this run, and say what you chose.";
/** The card for the conflict conflictReasonOf reads (same event, same order), or null when there is none. Display only: no harness decision reads it. */
export function questionOf(events: readonly EventEnvelope[]): QuestionCard | null {
  const of = (s: string) => events.findLast((e) => e.type === "stage.completed" && e.stage === s && typeof e.data["spec_conflict_reason"] === "string" && e.data["spec_conflict_reason"] !== "");
  const ev = of("fix") ?? of("implement") ?? of("plan");
  if (!ev) return null;
  const raw = ev.data["spec_conflict_reason"] as string, details = clipWords(cardText(raw), QUESTION_DETAILS_MAX);
  const lastDone = events.findLastIndex((e) => e.type === "run.completed"), decided = events.some((e, i) => e.type === "run.resumed" && e.data["decide"] === true && (lastDone < 0 || i < lastDone));
  const lead = (s: string): string => (decided ? `${DECIDE_FAILED} ${s}` : s);
  if (ev.stage === "plan" && ev.data["out_of_repo"] === true) return { summary: lead(OUT_OF_REPO_CARD.summary), choices: [...OUT_OF_REPO_CARD.choices], details, source: "harness", decidable: false };
  const c = cleanCard(ev.data["spec_conflict_question"]);
  const readers = c.summary?.startsWith(ESTATE_ASK) === true;
  return { summary: lead(c.summary ?? firstSentence(details, 200)), choices: c.choices, details, source: readers ? "harness" : c.summary ? "model" : "fallback", decidable: !decided && !readers };
}
