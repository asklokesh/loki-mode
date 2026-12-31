// D82-LIVELINE: quiet-mode live status line. Presentation only, kept in e10ext so the D29 core budget holds.
// AWE-1 (LOKI_AWE_DIFF_EARLY): the candidate diff the moment implement ends, labelled "candidate, not yet checked" until a verify stage completes, with each check ticking in under it.
// AWE-3 (LOKI_AWE_LIVE_COST): the status line carries the run's elapsed time and its spend so far from cost events. Both read events only: no model call, no stage order change.
import { decisionLine } from "../engine10/fix_in_run.ts";
import { formatDuration, spendSoFar, spentWords } from "../engine10/output.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { terminalWidth } from "../util/term_width.ts";
import { controlRunLink, runBaseOverride } from "../util/run_outputs.ts";
import { aweOn } from "../util/receipt_surface.ts";
import { redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { safeGit, treeSnapshot } from "../util/safe_git.ts";
const LIVE_LABELS: Record<string, string> = { intake: "reading the task", plan: "planning", wall: "writing acceptance checks", implement: "implementing", verify: "verifying", fix: "fixing failures", commit: "committing", seal: "sealing the receipt", pr: "opening the PR", deep: "deep review" };
type LiveEvent = { type: string; stage: string | null; data: Record<string, unknown>; run?: string; ts?: string };
const safeLine = (l: string, w: number): string => { const s = redactSecrets(l.replace(/\t/g, "    ").replace(UNSAFE_TERMINAL_CHARS_RE, " ")); return s.length > w ? `${s.slice(0, Math.max(0, w - 3))}...` : s; };
/** What the run is waiting for, read from events only. words() is null when no wait is open, and the stage word stands. */
export class Waits {
  private installs = new Map<string, string>(); // event name to the name shown
  private sessions = new Map<string, string>(); // session id to its sentence
  private understand = false;
  /** True when the event opened a wait. */
  onEvent(e: LiveEvent): boolean {
    const d = e.data ?? {}, id = typeof d.session_id === "string" ? d.session_id : null;
    if (e.type === "deps.install" && typeof d.name === "string") {
      if (d.when !== "started") { this.installs.delete(d.name); return false; }
      const root = safeLine(d.name.replace(/^install:/, ""), 60);
      this.installs.set(d.name, root === "" || root === "." ? "the repository" : root);
      return true;
    }
    if (e.type === "session.started" && id !== null) {
      if (e.stage === "plan") this.understand = false;
      const s = id.endsWith("-already-done") ? "checking whether this is already there" : e.stage !== "prove" ? null : /-prv-rn?$/.test(id) ? "the proof session writes it again" : "a separate session writes Loki's proof";
      if (s !== null) this.sessions.set(id, s);
      return s !== null;
    }
    if (e.type === "session.ended" && id !== null) this.sessions.delete(id);
    else if (e.type === "stage.started") {
      // a start with no end row (a killed process) does not outlive its stage; the already-there read runs from intake into plan
      this.installs.clear();
      for (const k of this.sessions.keys()) if (e.stage !== "plan" || !k.endsWith("-already-done")) this.sessions.delete(k);
      this.understand = e.stage === "plan";
    } else if (/^stage\.(completed|failed|skipped)$/.test(e.type)) { this.installs.clear(); this.understand = false; }
    return false;
  }
  words(stage: string | null): string | null {
    const [first] = this.installs.values();
    if (first !== undefined) return this.installs.size === 1 ? `installing what ${first} needs` : `installing what ${this.installs.size} packages need`;
    const open = [...this.sessions];
    const session = open.find(([k]) => !k.endsWith("-already-done")) ?? open[0];
    if (session) return session[1];
    return this.understand && stage === "plan" ? "reading what the task asks" : null;
  }
}
const QUIET_REPEAT_S = 60;
/** RELEASE A ASK ONCE: what redraws on the terminal now. holdConsoles(true) while the supervisor asks a person a question: each wipes what it drew and
 *  stops redrawing, so the question and the typed answer are neither hidden nor overwritten; holdConsoles(false) draws again. */
export const owning = new Set<{ hold(on: boolean): void }>();
export function holdConsoles(on: boolean): void { for (const c of owning) c.hold(on); }
export const CANDIDATE_LABEL = "candidate, not yet checked";
const MAX_DIFF_LINES = 40;
/** The candidate diff text: base (intake base_sha) against a snapshot of the working tree (new files included), limited to the paths implement changed. Never throws; null when unreadable. */
export function candidateDiff(repoDir: string, base: string | null, paths: string[]): string | null {
  if (!base || paths.length === 0) return null;
  const snap = treeSnapshot(repoDir); if (!snap) return null;
  try { return safeGit(repoDir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", base, snap, "--", ...paths.map((p) => `:(literal)${p}`)], { timeout: 10_000, maxBuffer: 8 << 20 }); } catch { return null; }
}
/** #765: the files and line counts of the change measured from `base` (the effective base of a continue run whose merge with the target implement undid,
 *  util/run_outputs.ts runBaseOverride) against a snapshot of the working tree, .loki left out. null when git cannot answer. */
export function diffStatFrom(repoDir: string, base: string): { paths: string[]; added: number; removed: number } | null {
  const snap = treeSnapshot(repoDir); if (!snap) return null;
  try {
    const out = safeGit(repoDir, ["diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", base, snap, "--", ".", ":(exclude).loki"], { timeout: 10_000, maxBuffer: 8 << 20 });
    const rows = out.split("\n").map((l) => /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null);
    return { paths: rows.map((m) => m[3]!), added: rows.reduce((n, m) => n + (m[1] === "-" ? 0 : Number(m[1])), 0), removed: rows.reduce((n, m) => n + (m[2] === "-" ? 0 : Number(m[2])), 0) };
  } catch { return null; }
}
export interface CandidateOpts { env?: NodeJS.ProcessEnv; repoDir?: string; columns?: number }
/** AWE-1: prints the candidate block on implement's stage.completed, one tick per verify test.result, and the checked line when verify completes. A failed or skipped verify never reads as checked. */
export class CandidateView {
  private base: string | null = null; private pending = false; private shown = false;
  constructor(private o: CandidateOpts = {}) {}
  get unchecked(): boolean { return this.pending; }
  onEvent(e: LiveEvent, print: (lines: string[]) => void): void {
    if (!aweOn("LOKI_AWE_DIFF_EARLY", this.o.env ?? process.env)) return;
    const w = Math.max(40, terminalWidth({ columns: this.o.columns }) - 1);
    if (e.type === "stage.completed" && e.stage === "intake" && typeof e.data.base_sha === "string") this.base = e.data.base_sha;
    else if (e.type === "stage.completed" && e.stage === "implement" && !this.shown) {
      const ds = e.data.diff_stat as { files?: unknown; added?: unknown; removed?: unknown; paths?: { path?: unknown }[] } | undefined;
      const repo = this.o.repoDir ?? process.env.LOKI_E10_REPO_DIR ?? process.cwd(), over = runBaseOverride([e as EventEnvelope]); // #765: a continue run whose merge with the target was undone is measured from its effective base, not the target tip
      const od = over ? diffStatFrom(repo, over) : null; if (over && od) this.base = over;
      const paths = od ? od.paths : (Array.isArray(ds?.paths) ? ds!.paths : []).map((p) => p.path).filter((p): p is string => typeof p === "string" && !p.startsWith(".loki/"));
      if (paths.length === 0) return; // no change recorded: nothing to show
      this.shown = true; this.pending = true;
      const text = candidateDiff(repo, this.base, paths);
      const body = (text ?? "").split("\n").filter((l) => l && !/^(diff --git|index |similarity |old mode|new mode)/.test(l));
      const head = `Candidate diff (${CANDIDATE_LABEL}): ${paths.length} file${paths.length === 1 ? "" : "s"}, +${od ? od.added : Number(ds?.added ?? 0)} -${od ? od.removed : Number(ds?.removed ?? 0)}`;
      print([head, ...(text == null ? ["  (diff text unavailable; files: " + paths.join(", ") + ")"] : body.slice(0, MAX_DIFF_LINES).map((l) => `  ${safeLine(l, w - 2)}`)), ...(body.length > MAX_DIFF_LINES ? [`  (+${body.length - MAX_DIFF_LINES} more diff lines; full diff on the run branch)`] : [])].map((l) => safeLine(l, w)));
    } else if (this.pending && e.type === "test.result" && e.stage === "verify") {
      print([safeLine(`  check ${String(e.data.name ?? "check")}: ${String(e.data.result ?? "not recorded")} (${CANDIDATE_LABEL})`, w)]);
    } else if (this.pending && e.stage === "verify" && e.type === "stage.completed") {
      const checks = Array.isArray(e.data.checks) ? (e.data.checks as { result?: unknown }[]) : [], n = (r: string): number => checks.filter((c) => c.result === r).length;
      this.pending = false; print([`Candidate checked by verify: ${n("pass")} passed, ${n("fail")} failed, ${checks.length - n("pass") - n("fail")} other`]);
    } else if (this.pending && e.stage === "verify" && (e.type === "stage.failed" || e.type === "stage.skipped")) {
      print([safeLine(`Verify ${e.type === "stage.failed" ? "stopped" : "skipped"} (${String(e.data.reason ?? "no reason recorded")}): the candidate is still not checked`, w)]);
    }
  }
}
export interface LiveLineOpts { tty: boolean; write: (s: string) => void; now?: () => number; columns?: number; graceS?: number; repoDir?: string; env?: NodeJS.ProcessEnv; spend?: (events: EventEnvelope[]) => string }
/** D82: quiet-mode progress. TTY: one status line rewritten in place (\r + clear-line), cleared before the summary. Non-TTY: one plain line per stage that stays open past graceS (fast stages print nothing, so the D48 line budget holds). */
export class LiveLine {
  private cur: { stage: string; at: number; announced: boolean; turns: number } | null = null; private lastLine = 0; // lastLine: time of the last plain line (piped output only)
  private done: { stage: string; s: number } | null = null;
  private url: string | null = null; private runId: string | null = null; private shown = false; private closed = false; private readonly t0: number;
  private readonly seen: EventEnvelope[] = []; private spent: string | null = null; private readonly cand: CandidateView;
  private readonly waits = new Waits();
  constructor(private o: LiveLineOpts) { this.t0 = (o.now ?? Date.now)(); this.cand = new CandidateView({ env: o.env, repoDir: o.repoDir, columns: o.columns }); if (o.tty) owning.add(this); }
  private held = false;
  /** See holdConsoles. */
  hold(on: boolean): void {
    if (this.closed || on === this.held) return;
    this.held = on;
    if (!on) this.render(); else if (this.shown) { this.o.write("\r\x1b[2K"); this.shown = false; }
  }
  private now(): number { return (this.o.now ?? Date.now)(); }
  private get env(): NodeJS.ProcessEnv { return this.o.env ?? process.env; }
  setUrl(u: string): void { if (u && u !== this.url) { this.url = u; this.render(); } }
  onEvent(e: LiveEvent): void {
    if (this.closed) return;
    if (typeof e.run === "string" && e.run) this.runId = e.run;
    const cp = e.data?.control_plane_url; if (typeof cp === "string" && cp) this.url = cp;
    if (aweOn("LOKI_AWE_LIVE_COST", this.env)) { this.seen.push(e as EventEnvelope); if (e.type === "spend.now") this.spent = spentWords(typeof e.data["usd"] === "number" ? e.data["usd"] : null); if (e.type === "cost") { try { this.spent = (this.o.spend ?? ((ev) => spendSoFar(ev, this.o.repoDir ? `${this.o.repoDir}/.loki` : undefined)))(this.seen).replace(/^\((.*)\)$/, "$1"); } catch { /* display only */ } } }
    const opened = this.waits.onEvent(e);
    if (e.type === "stage.started" && e.stage) this.cur = { stage: e.stage, at: this.now(), announced: false, turns: 0 };
    else if (/^stage\.(completed|failed|skipped)$/.test(e.type) && e.stage) {
      if (e.type === "stage.completed" && typeof e.data.duration_s === "number") this.done = { stage: e.stage, s: e.data.duration_s };
      if (this.cur?.stage === e.stage) this.cur = null;
    }
    this.cand.onEvent(e, (lines) => this.printAbove(lines));
    this.pipedEvent(e, opened);
    this.tick();
  }
  /** Persistent lines above the status line: the TTY line is erased first and redrawn after. */
  private printAbove(lines: string[]): void { if (this.o.tty && this.shown) { this.o.write("\r\x1b[2K"); this.shown = false; } this.o.write(`${lines.join("\n")}\n`); }
  text(): string | null {
    if (!this.cur) return null;
    const bits = [`[${this.cur.stage}] ${this.waits.words(this.cur.stage) ?? LIVE_LABELS[this.cur.stage] ?? this.cur.stage}`, formatDuration((this.now() - this.cur.at) / 1000), ...this.costBits()];
    if (this.cand.unchecked) bits.push(CANDIDATE_LABEL);
    if (this.done) bits.push(`(${this.done.stage} done ${formatDuration(this.done.s)})`);
    if (this.url) bits.push(controlRunLink(this.url, this.o.repoDir ?? process.env.LOKI_E10_REPO_DIR ?? process.cwd(), this.runId ?? "") ?? this.url); // P12-19 (D06): deep link once the run id is known
    return bits.join("  ");
  }
  private costBits(): string[] { return aweOn("LOKI_AWE_LIVE_COST", this.env) ? [`run ${formatDuration((this.now() - this.t0) / 1000)}`, this.spent ?? "spend not measured yet"] : []; }
  /** Piped output only: one plain line for each turn after the first, proof run, wait that opens, acceptance round and early review of an announced stage. A missing number prints no line. */
  private pipedEvent(e: LiveEvent, opened: boolean): void {
    const c = this.cur; if (this.o.tty || !c) return;
    const d = e.data ?? {}, num = (k: string): number | null => (typeof d[k] === "number" && Number.isFinite(d[k]) ? (d[k] as number) : null);
    let msg: string | null = null;
    if (e.type === "session.started" && e.stage === c.stage) { c.turns++; if (c.turns >= 2) msg = [`turn ${c.turns} started`, ...this.costBits()].join("  "); }
    else if (e.type === "proof.rerun") { const p = num("proved"), f = num("failed"); if (p !== null && f !== null) msg = `Loki ran the proof: ${p} passed, ${f} failed${num("not_run") ? `, ${num("not_run")} could not run on this machine` : ""}`; }
    else if (e.type === "acceptance.round") { const r = num("round"), m = num("met"), u = num("unmet"); if (r !== null && m !== null && u !== null) msg = `acceptance check, round ${r}: ${m} of ${m + u} lines met`; }
    else if (e.type === "review.early") { const n = num("findings"); if (typeof d["level"] === "string" && n !== null) msg = `independent review: ${safeLine(String(d["level"]), 40)}, ${n} finding${n === 1 ? "" : "s"}`; }
    else msg = decisionLine(e);
    if (msg === null && opened) msg = this.waits.words(c.stage);
    if (msg !== null && c.announced) { this.o.write(`[${c.stage}] ${msg}\n`); this.lastLine = this.now(); }
  }
  /** Heartbeat: redraws the TTY line (elapsed ticks) or announces a stage that outlived the grace period. */
  tick(): void { if (!this.closed) this.render(); }
  private render(): void {
    const t = this.text(); if (!t || !this.cur || this.held) return;
    if (this.o.tty) {
      const w = terminalWidth({ columns: this.o.columns }) - 1;
      this.o.write(`\r\x1b[2K${t.length > w ? t.slice(0, w) : t}`); this.shown = true;
    } else if (!this.cur.announced && (this.now() - this.cur.at) / 1000 >= (this.o.graceS ?? 3)) {
      this.cur.announced = true; this.o.write(`${t}\n`); this.lastLine = this.now();
    } else if (this.cur.announced && (this.now() - this.lastLine) / 1000 >= QUIET_REPEAT_S) { this.o.write(`${t}\n`); this.lastLine = this.now(); } // a working run says so at least once a minute
  }
  /** Erase the status line; call before the final summary. Idempotent; later events are ignored. */
  clear(): void { if (this.shown) { this.o.write("\r\x1b[2K"); this.shown = false; } this.closed = true; owning.delete(this); }
}
