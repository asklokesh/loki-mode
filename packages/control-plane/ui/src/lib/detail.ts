// The work detail's own data: a run's events (paged, then live), the receipt verify and download calls, and the pure readings the detail tabs draw
// (the stage bar, the running sentence, cost per stage, the plain feed). New file: api.ts belongs to the Foundation lane and has no client for the
// events, run stream, verify or artifact routes; these use its exported authToken and failIfNotOk so every call is authorised and worded the same way.
import { authToken, base, failIfNotOk, type Lowered, type RunDetail, type RunRow, type TimelineStage } from "../api";
import { STAGES, STAGE_MAP, duration, moneyText, stageIndex, type RunSection } from "./model";

export const headers = (extra: Record<string, string> = {}): Record<string, string> => { const t = authToken(); return t ? { ...extra, authorization: `Bearer ${t}` } : extra; };
export const runPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}`;

/** One event as GET .../events and .../stream send it. */
export interface RunEvent { seq: number; ts: string; type: string; stage: string | null; data: Record<string, unknown> }

/** The event a run sends while it works: an event type, not words for a page. */
export const BEAT = "heartbeat";
/** Only the event types the detail reads are kept, so a long run's heartbeats and check results do not fill memory. */
const KEEP = new Set(["run.started", "run.resumed", "run.completed", "stage.started", "stage.completed", "stage.skipped", "stage.failed", "contract.frozen", "session.started", "session.stalled", "proof.rerun", "proof.kept", "receipt.sealed", "pr.opened", "issue.preflight", BEAT, "cost", "spend.now", "blocked", "fix.round", "next.decided", "route.escalated", "wall.sealed", "judge"]);
/** A wait for a model provider that could not be reached, once per wait: its beats say nothing new. */
const providerAway = (e: Pick<RunEvent, "type" | "data">): boolean => e.type === "session.waiting" && e.data?.reason === "provider_away" && e.data.heartbeat !== true;
export const keepEvent = (e: RunEvent): boolean => KEEP.has(e.type) || providerAway(e);
const MAX_KEPT = 2000;
/** The newest MAX_KEPT events, the oldest heartbeats dropped first: a run of many hours sends thousands, and its rounds and dollars are counted from the rest. */
function capped(es: RunEvent[]): RunEvent[] {
  let over = es.length - MAX_KEPT;
  if (over <= 0) return es;
  return es.filter((e) => e.type !== BEAT || over-- <= 0).slice(-MAX_KEPT);
}
/** What the seal stage stored about how the change was argued over (contract section 5). Every field is checked by type: an older or newer Loki may write less or more. */
export interface StorySize { files: number; added: number; removed: number }
export interface StoryRound { loop: "review" | "closure"; n: number; raised: number; closed: number | null; declined: number; again: string[]; size: StorySize | null; kept: boolean }
export interface StoryRounds { line: string; rounds: StoryRound[] }
export interface StoryFinding { n: number; text: string; says: string; path: string | null; line: number | null }
export interface StoryAskedItem { kind: string; n: number; asked: string; changed: string | null; words: string; why_not: string | null }
export interface StoryAsked { read: boolean; why: string | null; say: string; held: StoryAskedItem[]; said: StoryAskedItem[]; unsure: string[] }
export interface Story { rounds: StoryRounds | null; findings: StoryFinding[]; asked: StoryAsked | null; odd_input: string | null }
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const txt = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const sizeOf = (v: unknown): StorySize | null => { const o = rec(v), f = num(o?.files), a = num(o?.added), r = num(o?.removed); return f === null || a === null || r === null ? null : { files: f, added: a, removed: r }; };
const askedItems = (v: unknown): StoryAskedItem[] => (Array.isArray(v) ? v : []).flatMap((x) => { const o = rec(x), kind = txt(o?.kind), words = txt(o?.words); return o && kind && words ? [{ kind, n: num(o.n) ?? 0, asked: txt(o.asked) ?? "", changed: txt(o.changed), words, why_not: txt(o.why_not) }] : []; });
/** The story of the last seal stage.completed event, or null when it holds none (a run sealed by an older Loki). Pure. */
export function storyOf(events: readonly RunEvent[]): Story | null {
  let seal: RunEvent | null = null;
  for (const e of events) if (e.type === "stage.completed" && e.stage === "seal") seal = e;
  const st = rec(seal?.data?.story);
  if (!st) return null;
  const ro = rec(st.rounds), line = txt(ro?.line);
  const rounds: StoryRounds | null = ro && line ? {
    line,
    rounds: (Array.isArray(ro.rounds) ? ro.rounds : []).flatMap((x) => {
      const o = rec(x), n = num(o?.n), raised = num(o?.raised);
      return o && n !== null && raised !== null && (o.loop === "review" || o.loop === "closure") ? [{ loop: o.loop, n, raised, closed: num(o.closed), declined: num(o.declined) ?? 0, again: strs(o.again), size: sizeOf(o.size), kept: o.kept !== false }] : [];
    }),
  } : null;
  const findings = (Array.isArray(st.findings) ? st.findings : []).flatMap((x) => { const o = rec(x), text = txt(o?.text); return o && text ? [{ n: num(o.n) ?? 0, text, says: txt(o.says) ?? "place not recorded", path: txt(o.path), line: num(o.line) }] : []; });
  const as = rec(st.asked), say = txt(as?.say);
  const asked: StoryAsked | null = as && say ? { read: as.read === true, why: txt(as.why), say, held: askedItems(as.held), said: askedItems(as.said), unsure: strs(as.unsure) } : null;
  const od = rec(st.odd_input), odd = txt(od?.text);
  if (!rounds && findings.length === 0 && !asked && !odd) return null;
  return { rounds, findings, asked, odd_input: odd };
}
export const PAGE = 1000, MAX_PAGES = 5;

/** Every kept event of a run, page by page (at most MAX_PAGES pages). last is the highest seq read, the resume point for the stream. */
export async function getRunEvents(source: string, run: string, signal?: AbortSignal): Promise<{ events: RunEvent[]; last: number; complete: boolean }> {
  const out: RunEvent[] = [];
  let after = -1, complete = false;
  for (let i = 0; i < MAX_PAGES; i++) {
    // the route takes only a non-negative after, so the first page sends none (it starts at the first event)
    const res = await fetch(`${base()}${runPath(source, run)}/events?${after >= 0 ? `after=${after}&` : ""}limit=${PAGE}`, { headers: headers(), signal });
    await failIfNotOk(res);
    const j = (await res.json()) as { events?: RunEvent[]; next_after?: number | null; has_more?: boolean };
    for (const e of j.events ?? []) if (keepEvent(e)) out.push(e);
    if (typeof j.next_after === "number") after = j.next_after;
    if (!j.has_more) { complete = true; break; }
  }
  return { events: capped(out), last: after, complete };
}

/** Follow a run's new events (GET .../stream?after=). Reconnects from the last seq until stop() is called; "event: end" from the server stops it. A hidden tab holds no
 *  connection (a browser gives a site six): it closes, and on return reads on from the last seq, so nothing is missed. */
export function watchRunEvents(source: string, run: string, after: number, onEvents: (e: RunEvent[]) => void, retryMs = 3000): () => void {
  const ctl = new AbortController(), doc = globalThis.document;
  const hidden = (): boolean => doc?.visibilityState === "hidden";
  let cursor = after, conn = new AbortController(), wake: (() => void) | null = null;
  const look = (): void => { if (hidden()) conn.abort(); else wake?.(); };
  doc?.addEventListener("visibilitychange", look);
  ctl.signal.addEventListener("abort", () => { conn.abort(); wake?.(); doc?.removeEventListener("visibilitychange", look); }, { once: true });
  const wait = (ms: number) => new Promise<void>((res) => { const t = setTimeout(res, ms); ctl.signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });
  void (async () => {
    while (!ctl.signal.aborted) {
      if (hidden()) { await new Promise<void>((res) => { wake = res; }); wake = null; continue; }
      conn = new AbortController();
      try {
        const res = await fetch(`${base()}${runPath(source, run)}/stream?after=${cursor}`, { headers: headers({ accept: "text/event-stream" }), signal: conn.signal });
        if (res.status === 401 || res.status === 403 || res.status === 404) break; // not allowed or no such run: asking again will not change that
        if (res.ok && res.body) {
          const reader = res.body.getReader(), dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const frames = buf.split("\n\n");
            buf = frames.pop() ?? "";
            const got: RunEvent[] = [];
            for (const f of frames) {
              if (/^event: end$/m.test(f)) { ctl.abort(); break; }
              if (!/^event: event$/m.test(f)) continue;
              const line = /^data: (.*)$/m.exec(f)?.[1];
              if (!line) continue;
              try {
                const e = JSON.parse(line) as RunEvent;
                if (typeof e.seq === "number" && e.seq > cursor) { cursor = e.seq; if (keepEvent(e)) got.push(e); }
              } catch { /* a frame that is not JSON is skipped */ }
            }
            if (got.length) onEvents(got);
          }
        }
      } catch { /* dropped or aborted: retry below */ }
      if (!hidden()) await wait(retryMs);
    }
  })();
  return () => ctl.abort();
}

/** Merge new events into a kept list: by seq, no duplicates, capped. */
export function mergeEvents(have: readonly RunEvent[], add: readonly RunEvent[]): RunEvent[] {
  const seen = new Set(have.map((e) => e.seq));
  const out = [...have];
  for (const e of add) if (!seen.has(e.seq)) { seen.add(e.seq); out.push(e); }
  out.sort((a, b) => a.seq - b.seq);
  return capped(out);
}

/** POST .../verify: the engine's own receipt check. */
export interface VerifyResult { verdict: string; integrity: string; outcome: string; /** the verdict that was signed, and why today's rules read it lower, when they do */ signed?: string | null; read_why?: string | null; /** the word the list and the page show */ effective_verdict?: string | null; lowered?: Lowered | null; /** this check lowered the run */ lowered_now?: boolean; reasons: string[]; receipt_sha256: string | null; verified_at: string }
export async function verifyReceipt(source: string, run: string): Promise<VerifyResult> {
  const res = await fetch(`${base()}${runPath(source, run)}/verify`, { method: "POST", headers: headers({ "content-type": "application/json" }), body: "{}" });
  await failIfNotOk(res);
  return (await res.json()) as VerifyResult;
}
/** What to do about a result that reads lower today. A merged change has no pull request left to fix it in. */
export const todoOf = (l: { todo: string }, merged: boolean): string => (merged ? "The change is merged already. Start a piece of work in this repository to fix or prove it" : l.todo);
/** The verify answer in plain words, from integrity and outcome (verdict folds the two together: an intact NOT PROVEN receipt reads NOT_VERIFIED there). */
export function verifySentence(v: Pick<VerifyResult, "integrity" | "outcome" | "signed" | "read_why" | "lowered" | "reasons">, merged = false): { t: string; bad: boolean } {
  const word = (x: string): string => x.replace(/_/g, " ");
  const flat = (x: string): string => x.replace(/[.\s]+$/, "");
  const outcome = v.lowered ? ` ${v.lowered.sentence} Why: ${flat(v.lowered.why)}. What to do: ${flat(todoOf(v.lowered, merged))}.` : !v.outcome || v.outcome === "UNREADABLE" ? "" : v.signed && v.signed !== v.outcome
    ? ` It was signed as ${word(v.signed)}. By the rules Loki has today it reads ${word(v.outcome)}${v.read_why ? `: ${flat(v.read_why)}` : ""}.`
    : ` It records the run as ${word(v.outcome)}.`;
  if (v.integrity === "VERIFIED") return { t: `The signature checks out: the receipt is exactly what Loki signed.${outcome}`, bad: false };
  if (v.integrity === "UNSIGNED") return { t: `The receipt is intact, but it was not signed, so its origin cannot be proven.${outcome}`, bad: false };
  if (v.integrity === "TAMPERED") return { t: `The receipt does not match what was signed: ${v.reasons[0] ?? "it was changed after sealing"}.`, bad: true };
  return { t: `Loki could not check the receipt: ${v.reasons[0] ?? v.integrity}.`, bad: true };
}

/** GET .../receipt as a file the browser saves. A plain link would carry no bearer header, so it is fetched first. */
export async function downloadReceipt(source: string, run: string): Promise<void> {
  const res = await fetch(`${base()}${runPath(source, run)}/receipt`, { headers: headers() });
  await failIfNotOk(res);
  saveBlob(await res.blob(), `receipt-${run}.json`);
}
/** Bytes the page holds, as a file the browser saves. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

// ---- pure readings ----

/** The one source for where a running run is: current_stage mapped onto the shown stages. The bar, the pill and the sentence all read this. */
// The Wall (engine stage "wall") writes the tests first. It starts beside plan and can stay open as a background job through implement, so it is
// the current stage at Contract or after Build: it never moves the bar back, and its sentence names the tests, never Verify.
/** The five steps in plain words, in the order of the engine's five shown stages (STAGES in lib/model.ts). Engine names stay in the raw log and in Record. */
export const STEP_WORDS = ["Read the task", "Plan", "Build", "Check", "Hand over"] as const;
/** A raw note of the engine as a person may read it, or null when it says no more than the plain sentence: a line that is only a code in capitals is left out,
 *  a line that is only a stage name is said as its step, and a path of this computer is cut to its last two parts. */
export function engineNote(raw: string, plain: string): string | null {
  const bare = (t: string): string => t.toLowerCase().replace(/[.\s]+/g, " ").trim();
  const text = raw.split("\n").flatMap((line) => {
    const t = line.trim();
    if (!t || /^[A-Z]*_[A-Z_]*$|^[A-Z]{4,}$/.test(t)) return [];
    if (Object.hasOwn(STAGE_MAP, t)) return [STEP_WORDS[STAGE_MAP[t]!] ?? t];
    return [line.replace(/(?<![\w.\/-])(?:\/(?:Users|home|private|tmp)\/|[A-Za-z]:[\\\/])[^\s'"`(),;:]+/g, (p) => p.split(/[\\\/]/).filter(Boolean).slice(-2).join("/"))];
  }).join("\n");
  return text && !bare(plain).includes(bare(text)) ? text : null;
}
export function runningStage(current: string | null | undefined, stages: readonly { stage: string }[]): { index: number; name: string; sentence: string } {
  let at = 0;
  for (const s of stages) at = Math.max(at, stageIndex(s.stage, at));
  const wall = (current ?? "").toLowerCase() === "wall";
  const index = wall ? Math.max(STAGE_MAP.wall!, at) : current ? stageIndex(current, at) : at;
  const name = STEP_WORDS[index] ?? STEP_WORDS[0];
  const sentence = wall ? (index <= STAGE_MAP.wall! ? "Writing the tests the change must pass, before it is built." : "Finishing the tests written first, before the change is checked.")
    : NOW_SENTENCE[name] ?? `Working on ${name.toLowerCase()}.`;
  return { index, name, sentence };
}
const NOW_SENTENCE: Record<string, string> = {
  "Read the task": "Reading the task and the repository before any work starts.",
  Plan: "Turning the task into the lines it will be held to.",
  Build: "Building the change.",
  Check: "Checking the change against what it promised.",
  "Hand over": "Committing, signing the receipt and opening the pull request.",
};

const secsOf = (s: TimelineStage, now: number): number | null => {
  const a = s.started_at ? Date.parse(s.started_at) : NaN, b = s.ended_at ? Date.parse(s.ended_at) : now;
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, (b - a) / 1000) : null;
};

export interface ShownStage { name: string; status: "done" | "running" | "waiting" | "skipped" | "failed"; seconds: number | null; members: TimelineStage[] }
/** The recorded engine stages folded onto the five shown ones. A shown stage is skipped only when every member was, failed when any member failed. */
export function foldStages(stages: readonly TimelineStage[], running: boolean, current: string | null | undefined, prUrl: string | null, now = Date.now()): ShownStage[] {
  const at = running ? runningStage(current, stages).index : -1;
  const out: ShownStage[] = STEP_WORDS.map((name) => ({ name, status: "waiting", seconds: null, members: [] }));
  let prev = 0;
  for (const s of stages) { prev = stageIndex(s.stage, prev); out[prev]!.members.push(s); }
  out.forEach((g, i) => {
    const ms = g.members;
    let secs = 0, measured = false;
    for (const m of ms) { if (m.status === "skipped") continue; const x = secsOf(m, now); if (x !== null) { secs += x; measured = true; } }
    g.seconds = measured ? secs : null;
    if (running && i === at) g.status = "running";
    else if (running && i > at) g.status = "waiting";
    else if (ms.some((m) => m.status === "failed")) g.status = "failed";
    else if (ms.length > 0 && ms.every((m) => m.status === "skipped")) g.status = "skipped";
    else if (ms.some((m) => m.status === "completed")) g.status = "done";
    else if (i === STAGES.length - 1 && prUrl && !running) g.status = "done";
    else g.status = "waiting";
  });
  return out;
}
/** RELEASE B: why a shown stage was skipped, from the engine's own reason (stage.skipped data.reason); the plan's reason first, since the Contract column
 *  also holds the Wall, whose skip reason is the same default on every run. Null when no member recorded one. */
export const skippedWhy = (g: ShownStage): string | null => { const m = g.members.find((x) => x.stage === "plan" && x.reason) ?? g.members.find((x) => x.reason); return m?.reason ? String(m.reason) : null; };
/** The skipped stages and why, in one line under the run's timeline; null when none was skipped. */
export const skippedSay = (folded: readonly ShownStage[]): string | null => {
  const s = folded.filter((g) => g.status === "skipped");
  return s.length ? `Skipped: ${s.map((g) => (skippedWhy(g) ? `${g.name} (${skippedWhy(g)})` : g.name)).join("; ")}.` : null;
};

/** What a running run has spent so far, from the newest spend.now event (written with each heartbeat), in plain words; null when none arrived, so a
 *  run that records no live spend shows what it always showed. usd null is "not measured yet", never $0. A line about the quote is only said, never acted on:
 *  Loki stops a run only at a limit the person set. */
export function liveSpend(events: readonly RunEvent[] | null | undefined): { now: string; quote: string | null } | null {
  const e = [...(events ?? [])].reverse().find((x) => x.type === "spend.now");
  if (!e) return null;
  const d = e.data as { usd?: unknown; quoted_usd?: unknown }, spent = typeof d.usd === "number" && Number.isFinite(d.usd) ? d.usd : null, quoted = typeof d.quoted_usd === "number" && d.quoted_usd > 0 ? d.quoted_usd : null;
  return {
    now: spent === null ? "Nothing is measured yet." : `${usd(spent)} so far.`,
    quote: spent !== null && quoted !== null && spent > 2 * quoted ? `That is more than twice the ${usd(quoted)} the start quoted. It goes on until it ends or you stop it.` : null,
  };
}

/** Money per shown stage from the run's cost events. The proof session is its own line (it runs inside Build), and what no event carries is said apart. */
export interface StageCost { byStage: (number | null)[]; proof: number | null; other: number | null; carried: number; sessions: number }
export function stageCosts(events: readonly RunEvent[], total: number | null): StageCost {
  const by: (number | null)[] = STAGES.map(() => null);
  let proof: number | null = null, carried = 0, sessions = 0;
  for (const e of events) {
    if (e.type !== "cost") continue;
    const usd = typeof e.data.usd === "number" && Number.isFinite(e.data.usd) ? e.data.usd : null;
    if (usd === null) continue;
    sessions++; carried += usd;
    if ((e.stage ?? "").toLowerCase() === "prove") { proof = (proof ?? 0) + usd; continue; }
    const i = stageIndex(e.stage, 0);
    by[i] = (by[i] ?? 0) + usd;
  }
  const other = typeof total === "number" && total - carried > 0.005 ? total - carried : null;
  return { byStage: by, proof, other, carried, sessions };
}

// ---- the rounds of a run (#949), read from its events only ----
/** A move of the work to another model, with why. */
export interface RoundMove { from: string | null; to: string; reason: string | null; /** a person's rule or a model decided it, when the run recorded who */ by: string | null }
/** What the run did after a check of this round did not pass. */
export interface RoundNext { step: string; reason: string | null; by: string | null }
export interface Round {
  /** 1 is the build itself; each time work went back to the builder is one more. */
  n: number;
  model: string | null;
  /** Checks and items handed back at the start of this round, by name only. */
  sent_back: { name: string; count: number }[];
  /** Independent checks that did not pass and whose content the builder never got, so it is not shown here either. */
  withheld: number;
  moves: RoundMove[];
  next: RoundNext | null;
  usd: number | null;
  /** Sessions of this round with no dollar price. */
  unpriced: number;
  sessions: number;
}
const SENT_KIND_HIDDEN = /^(?:holdout|wall|proof)\b|loki_wall_|proof re-run|sentence without a test/i;
/** True for a check whose test the builder must not see: Loki's own blind tests, by the names it gives them or because the test is one it sealed. */
const isBlindCheck = (name: string, sealed: readonly string[]): boolean => {
  const file = name.slice(name.indexOf(":") + 1).split(" ")[0]!;
  return SENT_KIND_HIDDEN.test(name) || sealed.some((f) => f === file || f.endsWith(`/${file}`) || name.includes(f));
};
/** What went back, by name: a signature also holds the first lines a test printed, which are not a name ("vitest:tests/a.test.ts Error: ...", "full suite: api FAIL ..."). */
const sentName = (signature: string): string => {
  const suite = /^full suite: (\S+)/.exec(signature);
  if (suite) return `The whole test suite of ${suite[1]}`;
  return (/^[a-z][\w.-]*:\S+/i.exec(signature)?.[0] ?? signature).slice(0, 160);
};
const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
/** The rounds of a run in order. A round begins when work goes back to the builder (stage fix starts), so what is spent on checking a round is in it. The
 *  output of a failing test is never read here: a round names what went back, and counts what was withheld. Fields an older or newer Loki does not write are left empty. */
export function roundsOf(events: readonly RunEvent[]): Round[] {
  const fresh = (n: number): Round => ({ n, model: null, sent_back: [], withheld: 0, moves: [], next: null, usd: null, unpriced: 0, sessions: 0 });
  const sealed = events.filter((e) => e.type === "wall.sealed").flatMap((e) => rows(e.data.files).map((f) => str(f.path))).filter((f): f is string => f !== null);
  const out = [fresh(1)];
  let held: RoundMove[] = [];
  let began = false;
  for (const e of events) {
    const now = out[out.length - 1]!;
    const d = e.data ?? {};
    if (e.stage === "implement" || e.stage === "fix") began = true;
    if (e.type === "stage.started" && e.stage === "fix") {
      out.push({ ...fresh(now.n + 1), moves: held });
      held = [];
    } else if (e.type === "stage.skipped" && e.stage === "fix" && now.n > 1 && now.sessions === 0) {
      held = now.moves; // nothing went back after all
      out.pop();
    } else if (e.type === "session.started" && (e.stage === "implement" || e.stage === "fix")) {
      now.model = str(d.model) ?? now.model;
    } else if (e.type === "cost") {
      const usd = n(d.usd);
      now.sessions++;
      if (usd === null) now.unpriced++;
      else now.usd = (now.usd ?? 0) + usd;
    } else if (e.type === "next.decided") {
      now.next = { step: str(d.next) ?? "", reason: str(d.reason), by: d.fallback === true ? "rule" : str(d.by) };
    } else if (e.type === "route.escalated") {
      const to = str(d.to);
      if (to === null) continue;
      const move = { from: str(d.from), to, reason: str(d.reason), by: str(d.by) };
      if (e.stage === "fix") held.push(move);
      else now.moves.push(move);
    } else if (e.type === "fix.round") {
      const groups = rows(d.groups);
      const hidden = groups.filter((g) => g.blind === true || isBlindCheck(str(g.signature) ?? "", sealed));
      const back = new Map<string, number>();
      for (const g of groups) {
        const signature = str(g.signature);
        if (!signature || hidden.includes(g)) continue;
        back.set(sentName(signature), (back.get(sentName(signature)) ?? 0) + (n(g.count) ?? 1));
      }
      now.sent_back = [...back].map(([name, count]) => ({ name, count }));
      now.withheld = hidden.length + (n(d.withheld) ?? 0);
      const before = now.model ?? out[out.length - 2]?.model ?? null;
      now.model = str(d.model) ?? now.model;
      const to = str(d.escalation_model) ?? now.model;
      if (d.escalated === true && to && now.moves.length === 0) now.moves.push({ from: out[out.length - 2]?.model ?? before, to, reason: str(d.escalation_reason), by: null });
    }
  }
  out[out.length - 1]!.moves.push(...held);
  return began ? out : [];
}
/** Dollars of a round or of all of them, never a guess: what has no price is named. */
export function roundMoney(r: Pick<Round, "usd" | "unpriced" | "sessions">): string {
  if (r.sessions === 0) return "no session yet";
  if (r.usd === null) return "not measured";
  return r.unpriced ? `${usd(r.usd)} and ${r.unpriced} session${r.unpriced === 1 ? "" : "s"} not measured` : usd(r.usd);
}
export const roundTotal = (rs: readonly Round[]): Pick<Round, "usd" | "unpriced" | "sessions"> => ({
  usd: rs.some((r) => r.usd !== null) ? rs.reduce((t, r) => t + (r.usd ?? 0), 0) : null,
  unpriced: rs.reduce((t, r) => t + r.unpriced, 0),
  sessions: rs.reduce((t, r) => t + r.sessions, 0),
});
/** What the run did next, in words; an answer this page does not know is not guessed at. */
export const NEXT_STEP: Record<string, string> = { send_back: "Sent back to the builder", another_approach: "Started again with a different approach", change_model: "Moved to a stronger model", ask_person: "Asked you", hold: "Stopped working on it" };

const ENGINE_WORD: Record<string, string> = { intake: "Reading the task", plan: "Planning", wall: "Writing the tests first", implement: "Building", verify: "Checking", commit: "Committing", seal: "Signing the receipt", pr: "Opening the pull request", prove: "The proof session", review: "Review", fix: "A fix round" };
export const stageWord = (s: string | null): string => (s ? ENGINE_WORD[s] ?? `The ${s.replace(/_/g, " ")} step` : "A step");
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A reason for the feed: parentheses (settings, switches) dropped, then cut at 160 characters. */
/** E1: cut at a word, never mid-word, with "..." (the full text stays in the event, shown on hover where the cell has a title). */
const clip = (raw: string, max = 160): string => {
  const s = raw.replace(/\s*\([^)]*\)/g, "").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 3), sp = cut.lastIndexOf(" ");
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, "")}...`;
};

/** What the run did after a check that did not pass. */
const NEXT_WORD: Record<string, string> = { send_back: "Sent it back to the builder", another_approach: "Trying another approach", change_model: "Moving it to a stronger model", ask_person: "Asking you", hold: "Stopped working on it" };
/** One event in a plain sentence for the "what it is doing now" feed, or null when the type is not one the feed knows (unknown types are not shown). */
export function feedLine(e: Pick<RunEvent, "type" | "stage" | "data">): string | null {
  const d = e.data ?? {};
  switch (e.type) {
    case "run.started": { const m = str(d.model); return `Run started${str(d.task_source) === "issue" ? " from the issue" : ""}${m ? `, on ${m}` : ""}.`; }
    case "run.resumed": return "Run picked up again where it stopped.";
    case "issue.preflight": return "Read the issue and its earlier attempts.";
    case "stage.started": return e.stage === "intake" ? "Reading the task." : `${stageWord(e.stage)} started.`;
    case "stage.completed": return `${stageWord(e.stage)} done.`;
    case "stage.skipped": { const r = str(d.reason); return `${stageWord(e.stage)} skipped${r ? `: ${clip(r)}` : ""}.`; }
    case "stage.failed": { const r = str(d.reason); return `${stageWord(e.stage)} stopped${r ? `: ${clip(r)}` : ""}.`; }
    case "contract.frozen": { const t = n(d.total) ?? n(d.lines); return t !== null ? `Contract frozen: ${t} acceptance line${t === 1 ? "" : "s"} to prove.` : "Contract frozen."; }
    case "session.started": return `${e.stage === "prove" ? "Proof" : e.stage === "intake" ? "Reading the task" : stageWord(e.stage)} session started${str(d.model) ? ` on ${str(d.model)}` : ""}${str(d.cache_ttl_by) === "wait" && typeof d.resume_wait_s === "number" ? `, with the one hour cache after a wait of ${Math.max(1, Math.round(d.resume_wait_s / 60))} min` : ""}.`;
    case "session.waiting": return providerAway(e) ? "The model provider could not be reached. Loki waited and tried again." : null;
    case "session.stalled": return "The session has gone quiet. Loki is watching it.";
    case "proof.rerun": { const p = n(d.proved), f = n(d.failed); return p !== null ? `Proof ran: ${p} passed, ${f ?? 0} failed.` : "Proof ran."; }
    case "proof.kept": {
      if (d.reason !== "worse of two runs") return null;
      const f = n(d.flicker) ?? 0;
      return `Loki ran the proof twice on the same code. ${f > 0 ? `${f} check${f === 1 ? "" : "s"} gave two different results; the failed run counts.` : "The failed run counts."}`;
    }
    case "next.decided": { // the same words as loki status (loki-ts/src/engine10/fix_in_run.ts decisionLine)
      const step = NEXT_WORD[String(d.next)], r = str(d.reason);
      return step ? `${step}${r ? `: ${clip(r)}` : ""}${d.fallback === true ? ". The rule decided this" : ""}.` : null;
    }
    case "route.escalated": { const r = str(d.reason); return `Moved the work from ${str(d.from) ?? "its model"} to ${str(d.to) ?? "a stronger one"}${r ? `: ${clip(r)}` : ""}.`; }
    case "receipt.sealed": return d.signed === true ? "Receipt sealed and signed." : "Receipt sealed.";
    case "pr.opened": return d.draft === true ? "Draft pull request opened." : "Pull request opened.";
    case "blocked": return "Stopped to ask you a question.";
    case "run.completed": return "Run finished.";
    case BEAT: return "Still working.";
    default: return null;
  }
}
/** The three tabs of a piece of work, and the fold an old address opens. Every section address ever drawn lands on one. */
export type PieceTab = "left" | "asked" | "history";
export function pieceTab(s: RunSection, running = false): { tab: PieceTab; fold: "change" | "rounds" | "attempts" | "details" | null } {
  if (s === "overview" && running) return { tab: "asked", fold: null }; // nothing is left to show while it builds
  if (s === "change") return { tab: "left", fold: "change" };
  if (s === "cost") return { tab: "left", fold: "details" };
  if (s === "promised") return { tab: "asked", fold: null };
  if (s === "rounds") return { tab: "history", fold: "rounds" };
  if (s === "history") return { tab: "history", fold: "attempts" };
  if (s === "activity" || s === "proof" || s === "record") return { tab: "history", fold: null };
  return { tab: "left", fold: null };
}
export const clock = (iso: string): string => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleTimeString("en-GB", { hour12: false }) : ""; };

/** Fields a run detail carries that api.ts does not type yet. */
export interface DetailExtras { fix_rounds?: number | null; cache_read_tokens?: number | null }
export const extrasOf = (d: RunDetail | RunRow | null): DetailExtras => (d ?? {}) as DetailExtras;

export const usd = (v: number | null | undefined): string => moneyText(v);
export const prNumber = (url: string | null | undefined): string | null => /\/(?:pulls?|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url ?? "")?.[1] ?? null;
export const shortSha = (s: string | null | undefined): string => (s ? s.slice(0, 7) : "");

/** A plain reading of a diff: counts only, never a judgement of intent. "only adds" is said only when every line was read and none was removed. */
export function diffReading(d: { added: number; removed: number; truncated: boolean } | null): string | null {
  if (!d) return null;
  const a = `${d.added} line${d.added === 1 ? "" : "s"} added`, r = d.removed === 0 ? "none removed" : `${d.removed} removed`;
  return `${a}, ${r}${d.truncated ? " (the edit is long; the first part is shown)" : ""}.`;
}
/** The tone of a display label from the work list (TESTED and NOT PROVEN need a person, FAILED and TAMPERED are bad). */
export function labelTone(label: string): "ok" | "warn" | "bad" | "run" | "idle" {
  const v = label.toUpperCase();
  if (v === "RUNNING") return "run";
  if (v === "VERIFIED" || v === "ALREADY_SATISFIED" || v === "ALREADY SATISFIED") return "ok";
  if (/^(FAILED|TAMPERED)/.test(v)) return "bad";
  if (/^(NOT[ _]PROVEN|TESTED|SPEC_CONFLICT|UNVERIFIED|BLOCKED)/.test(v) || v.includes("NOT CHECKED")) return "warn";
  return "idle";
}
