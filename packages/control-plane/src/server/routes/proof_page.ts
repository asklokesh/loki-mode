// #925: the page that shows what was proven about an app, for people with no sign-in: each acceptance line, its recording, its result here and on the live
// link, the label with the version of its definition, and what the safety list said with each finding a person accepted on purpose. New file: every other route answers for a signed-in person, and none of them renders a page.
//
//   GET    /v1/runs/:source/:run/app-proof        what the run's app proof says, and the page made for its app, if there is one
//   POST   /v1/runs/:source/:run/app-proof/page   { videos? }: makes the app's page from this run, or puts this run on the page the app has
//   DELETE /v1/runs/:source/:run/app-proof/page   takes the page down
//   GET, POST, DELETE /v1/runs/:source/:run/app-proof/run   the check in the running app: what stands, start it (`loki app-proof run`), stop it
//   GET    /proof/:id                             the page, open to whoever has the address; ?save=1 is the same page as one file to send
//   GET    /proof/:id/line-<n>-<here|live>.webm   one recording of the page
//
// Nothing is public until a person makes the page. What it holds is written once, when it is made: a copy with secrets, tokens, paths of this machine and
// local addresses taken out (publicText), so a file of the run is never read for a stranger. A video is a picture of the app and cannot be read that way,
// so videos go on the page only when the person says so. A proof that was edited, or is not signed here, makes no page.
import { spawn, spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Context } from "hono";
import { APP_PROOF_DIR, readRecord, recordProblem, type AppProof, type LineState, type Outcome } from "../../../../../loki-ts/src/features/app_proof.ts";
import { openFindings } from "../../../../../loki-ts/src/features/app_safety.ts";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { readPromise } from "../../../../../loki-ts/src/util/intent_card.ts";
import { policyFor } from "../../db/endpoints.ts";
import { currentLabel } from "../../../../../loki-ts/src/engine10/types.ts";
import { asAccepted } from "../../../../../loki-ts/src/ship/ledger.ts";
import { maskOutbound, stripInvisible } from "../../../../../loki-ts/src/util/redact.ts";
import { actorLabel } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { readRunJson, runDirFor } from "../diffstat.ts";
import { runDirsOf } from "../repos.ts";
import { loadEvents, reachView, runDetail } from "../runs.ts";
import { childEnv } from "../spawn.ts";
import { stoppedFor } from "../stopper.ts";
import { heldRepo } from "./assess.ts";
import { mayAct } from "./decisions.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { cancel, enqueue, proofItem, queueSettings, runnerTakesProof, stopOf } from "./queue.ts";
import { sameOrigin } from "./session_control.ts";
import { escapeRegex } from "../../../../../loki-ts/src/util/regex_escape.ts";

const PAGE_ID = /^[0-9a-f]{32}$/;
const VIDEO = /^line-\d{1,4}-(?:here|live)\.webm$/;
const MAX_TRANSCRIPT = 20_000;
const MAX_VIDEO = 50_000_000;
/** All the videos one saved file may hold; a larger page is still served from the Hub. */
const MAX_SAVED = 150_000_000;

// ---- what may leave this machine ----
/** Folders of a machine. A path under one of them says who works here and how, and tells a reader of the page nothing about the app. */
const MACHINE_PATH = /(?:file:\/\/)?(?<![A-Za-z0-9./])(?:~|\/(?:Users|home|root|private|var|tmp|opt|etc|mnt|srv|usr|Volumes|workspace|builds|runner))\/[^\s"'`<>()[\]{},;]+/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\[^\s"'`<>()[\]{},;]+/g;
const LOCAL_ADDRESS = /\b(?:https?|wss?):\/\/(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?/gi;
/** The same with no scheme, as a failed connection prints it ("ECONNREFUSED 127.0.0.1:5432"). 10.x and 172.x need a port: without one they read as a version. */
const BARE_LOCAL = /(?<![\w.-])(?:localhost:\d+|(?:127\.\d+|192\.168)\.\d+\.\d+(?::\d+)?|0\.0\.0\.0(?::\d+)?|\[?::1\]?:\d+|(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+:\d+)/gi;
const LOGIN_IN_ADDRESS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
/** Text as a stranger may read it: no secret or token, no path of this machine, no address that only answers here. `folders`: this run's own folders. */
export function publicText(s: string, folders: readonly string[] = []): string {
  let out = maskOutbound(stripInvisible(s));
  for (const f of folders.filter((x) => x.length > 3).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`${escapeRegex(f)}[^\\s"'\`<>()[\\]{},;]*`, "g"), "[path removed]");
  }
  return out.replace(LOGIN_IN_ADDRESS, "$1").replace(LOCAL_ADDRESS, "[local address]").replace(BARE_LOCAL, "[local address]").replace(MACHINE_PATH, "[path removed]").replace(WINDOWS_PATH, "[path removed]");
}
/** The live link as the page shows it: https only, without a login, a query or a fragment, which is where a preview's access token travels. */
export function publicLink(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    const path = maskOutbound(u.pathname);
    return `${u.origin}${path.includes("[REDACTED") || path === "/" ? "" : path}`;
  } catch {
    return null;
  }
}

// ---- what the page says ----
export interface PublicResult { state: LineState; reason: string; transcript: string | null; video: string | null; /** a video was recorded and is not on the page */ video_kept_back: boolean }
export interface PublicLine { n: number; line: string; state: LineState; reason: string; here: PublicResult; live: PublicResult | null }
export interface PublicProof {
  v: 1;
  app: string;
  run_id: string;
  made_at: string;
  commit: string | null;
  label: "VERIFIED" | "TESTED" | "NOT PROVEN" | "FAILED";
  label_version: string | null;
  /** Why the build is not proven, in one sentence; null when it is. */
  unproven: string | null;
  live_url: string | null;
  lines: PublicLine[];
  /** The safety list: how many findings are open, never which (that would tell a stranger where to look), and each one a named person accepted, without the
   *  name. null: it was not run. Missing on a page made before 13.1. */
  safety?: { open: number; accepted: { what: string; reason: string; on: string }[] } | null;
  /** What the change reaches in the systems Loki reads: counts only, since names and paths are the repository's own. null in a count: unknown.
   *  Missing when the run recorded none. */
  reach?: PublicReach;
}
export interface PublicReach { before_build: boolean; systems: number | null; units: number | null; dependents: number | null; needs_yes: number | null; unread: number | null; elsewhere: number | null }
function publicReach(v: ReturnType<typeof reachView>): PublicReach | undefined {
  if (!v) return undefined;
  if ("before_build" in v) {
    const b = v.before_build!;
    return b.systems === 0 ? undefined : { before_build: true, systems: b.systems, units: b.touched, dependents: b.dependents, needs_yes: null, unread: b.unread, elsewhere: null };
  }
  // an empty list beside unknown systems is no count of zero
  const needs = v.needs_yes.length;
  return { before_build: false, systems: v.systems?.length ?? null, units: v.counts.units, dependents: v.counts.dependents, needs_yes: v.systems === null && !needs ? null : needs, unread: v.counts.unread, elsewhere: v.counts.elsewhere };
}
export interface RunFacts { label: string | null; label_version: string | null }

const LABELS: readonly string[] = ["VERIFIED", "TESTED", "NOT PROVEN", "FAILED"];
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** The label the page carries. VERIFIED only when the run is VERIFIED and every line was shown: the better of two results is never the one a stranger reads. */
function labelOf(proof: AppProof, run: RunFacts): PublicProof["label"] {
  const said = currentLabel(run.label ?? "").replace(/_/g, " ").toUpperCase();
  if (said === "VERIFIED" && proof.label === "VERIFIED") return "VERIFIED";
  return LABELS.includes(said) && said !== "VERIFIED" ? (said as PublicProof["label"]) : "NOT PROVEN";
}
function whyUnproven(proof: AppProof, run: RunFacts, label: PublicProof["label"]): string | null {
  if (label === "VERIFIED") return null;
  const open = proof.lines.filter((l) => l.state !== "shown").length;
  if (proof.lines.length === 0) return "No acceptance line was written down for it, so nothing was shown.";
  if (open > 0) return `${count(open, "line was", "lines were")} not shown to work.`;
  return run.label ? `Every line was shown, and other checks of the build did not pass, so its label is ${label}.` : "Every line was shown, and the build itself carries no label this Hub knows.";
}

export interface ViewOptions { reach?: ReturnType<typeof reachView>; app: string; folders: readonly string[]; videos: boolean; /** the text of a recording that is text, or null */ transcript: (recording: string) => string | null }
export function publicProof(proof: AppProof, run: RunFacts, o: ViewOptions): PublicProof {
  const say = (s: string): string => publicText(s, o.folders).replace(/\s+/g, " ").trim();
  const result = (r: Outcome, n: number, where: "here" | "live"): PublicResult => {
    const filmed = r.recording?.endsWith(".webm") ?? false;
    const text = r.recording && !filmed ? o.transcript(r.recording) : null;
    return {
      state: r.state,
      reason: say(r.reason),
      transcript: text === null ? null : publicText(text, o.folders).slice(-MAX_TRANSCRIPT),
      video: filmed && o.videos ? `line-${n}-${where}.webm` : null,
      video_kept_back: filmed && !o.videos,
    };
  };
  const label = labelOf(proof, run);
  return {
    v: 1,
    app: say(o.app),
    run_id: proof.run_id ?? "",
    made_at: proof.made_at,
    commit: proof.head_sha ? proof.head_sha.slice(0, 12) : null,
    label,
    label_version: run.label_version,
    unproven: whyUnproven(proof, run, label),
    live_url: publicLink(proof.url_live),
    lines: proof.lines.map((l) => ({ n: l.n, line: say(l.line), state: l.state, reason: say(l.reason), here: result(l.local, l.n, "here"), live: l.live ? result(l.live, l.n, "live") : null })),
    ...(publicReach(o.reach ?? null) ? { reach: publicReach(o.reach ?? null) } : {}),
    safety: proof.safety && { open: openFindings(proof.safety).length, accepted: proof.safety.findings.flatMap((f) => (f.accepted ? [{ what: say(f.plain), reason: say(f.accepted.reason), on: f.accepted.at.slice(0, 10) }] : [])) },
  };
}

// ---- the page ----
const h = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const STATE: Record<LineState, [word: string, cls: string]> = { shown: ["Shown", "ok"], not_shown: ["Not shown", "bad"], not_runnable: ["Could not be checked", "warn"] };
const LABEL_CLASS: Record<PublicProof["label"], string> = { VERIFIED: "ok", TESTED: "tested", "NOT PROVEN": "warn", FAILED: "bad" };
const LABEL_MEANS: Record<PublicProof["label"], string> = {
  VERIFIED: "The checks Loki ran for this passed. The change can still be wrong, so read it before you merge.",
  TESTED: "Every line has a check that passed, and a short list still needs a person.",
  "NOT PROVEN": "Something is unfinished or was not shown to work.",
  FAILED: "The build broke something, or could not be made.",
};
// The Hub's own colours (ui/src/styles/tokens.css), written here because the page has to stand alone as one file.
const CSS = `:root{--bg:#F1F1F4;--panel:#fff;--line:#E6E6EC;--fg:#111018;--fg2:#4A4958;--sunk:#E9E9EF;--ac:#5B47F0;--ok:#0F7446;--okbg:#DDF5E8;--warn:#9A5B06;--warnbg:#FDEFD3;--bad:#C22F25;--badbg:#FDE5E2;--tbg:#ECE9FF;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#121118;--panel:#1B1A24;--line:#2A2937;--fg:#F2F1F8;--fg2:#B3B2C2;--sunk:#252431;--ac:#9C8CFF;--ok:#5FD39A;--okbg:#143424;--warn:#F0B24A;--warnbg:#3A2A0E;--bad:#FF8A7F;--badbg:#42201C;--tbg:#2A2552}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:820px;margin:0 auto;padding:32px 16px 64px}h1{font-size:28px;line-height:1.2;margin:6px 0 12px;overflow-wrap:anywhere}h2{font-size:17px;margin:0;overflow-wrap:anywhere}h3{font-size:13px;margin:0 0 4px;color:var(--fg2);font-weight:600}
p{margin:6px 0;overflow-wrap:anywhere}.sub{color:var(--fg2);font-size:14px}a{color:var(--ac)}:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.chip{display:inline-block;padding:5px 12px;border-radius:999px;font:600 13px/1.2 inherit;background:var(--sunk)}.ok{color:var(--ok);background:var(--okbg)}.warn{color:var(--warn);background:var(--warnbg)}.bad{color:var(--bad);background:var(--badbg)}.tested{color:var(--ac);background:var(--tbg)}
.unproven{margin:0 0 20px;padding:14px 18px;border-radius:16px;background:var(--warnbg);color:var(--warn)}ol{list-style:none;margin:20px 0 0;padding:0}
li{background:var(--panel);border-radius:20px;padding:18px 20px;margin-top:12px}.head{display:flex;gap:10px;justify-content:space-between;align-items:flex-start;flex-wrap:wrap}.head h2{flex:1 1 260px}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:14px;margin-top:14px}.two>div{border-top:1px solid var(--line);padding-top:12px;min-width:0}
video{width:100%;border-radius:12px;background:#000;margin-top:8px}pre{margin:8px 0 0;padding:12px;border-radius:12px;background:var(--sunk);font:12.5px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.next{margin-top:28px}summary{cursor:pointer;color:var(--fg2);font-size:14px;margin-top:8px}`;

function safetyHtml(p: PublicProof): string {
  if (!p.safety) return "";
  const { open, accepted } = p.safety;
  const word = open ? `${count(open, "finding is", "findings are")} open.` : accepted.length ? "Nothing is open." : "Nothing was found.";
  const yes = accepted.map((x) => `<li><strong>${h(x.what)}</strong><p class="sub">Accepted on purpose by a named person on ${h(x.on)}. The reason: ${h(x.reason)}</p></li>`).join("");
  return `\n<h2 class="next">The safety list</h2><p>${h(word)} <span class="sub">It looks for a secret in what the browser downloads, a route that hands out data with no sign-in, a database with no row level rules, and a development database that points at production.</span></p>${yes ? `<ol>${yes}</ol>` : ""}`;
}

function reachHtml(p: PublicProof): string {
  const r = p.reach;
  if (!r) return "";
  const n = (v: number | null): string => (v === null ? "unknown" : String(v));
  const counts = `Systems: ${n(r.systems)}. Units the change touches: ${n(r.units)}. Dependents: ${n(r.dependents)}.${r.before_build ? " Counted before the build." : ` Needs a person's yes: ${n(r.needs_yes)}.`}`;
  const unread = `In what the change reaches: ${n(r.unread)}.${r.before_build ? "" : ` In files the change did not touch: ${n(r.elsewhere)}.`}`;
  return `\n<h2 class="next">What the change reaches</h2><p>${h(counts)}</p><h3>Not read</h3><p>${h(unread)} <span class="sub">Names and paths are not shown on this page.</span></p>`;
}

/** `video`: the address of a recording, or the recording itself in a saved file; null when it cannot be given. */
export function proofHtml(p: PublicProof, video: (file: string) => string | null): string {
  const shown = p.lines.filter((l) => l.state === "shown").length;
  const chip = ([word, cls]: [string, string]): string => `<span class="chip ${cls}">${h(word)}</span>`;
  const recording = (r: PublicResult, what: string): string => {
    const src = r.video ? video(r.video) : null;
    if (src) return `<video controls preload="metadata" src="${h(src)}" aria-label="${h(what)}"></video>`;
    if (r.video) return `<p class="sub">The recording is too large for this file. It is on the page itself.</p>`;
    if (r.video_kept_back) return `<p class="sub">A video was recorded and is not shared here.</p>`;
    return r.transcript ? `<details><summary>What the check saw</summary><pre>${h(r.transcript)}</pre></details>` : `<p class="sub">Nothing was recorded.</p>`;
  };
  const one = (title: string, r: PublicResult, what: string): string => `<div><h3>${h(title)}</h3>${chip(STATE[r.state])}<p class="sub">${h(r.reason)}</p>${recording(r, what)}</div>`;
  const lines = p.lines.map((l) => {
    const live = l.live ? one("On the live link", l.live, `Recording of line ${l.n} on the live link`)
      : `<div><h3>On the live link</h3><p class="sub">${p.live_url && l.here.state !== "shown" ? "Not run there, because it did not hold here." : "Not run on a live link."}</p></div>`;
    const why = l.state !== "shown" && l.reason !== l.here.reason && l.reason !== l.live?.reason ? `<p>${h(l.reason)}</p>` : "";
    return `<li><div class="head"><h2>${h(l.line)}</h2>${chip(STATE[l.state])}</div>${why}<div class="two">${one("On a copy started for the check", l.here, `Recording of line ${l.n} on a copy of the app`)}${live}</div></li>`;
  }).join("\n");
  const banner = p.unproven === null ? "" : `<div class="unproven" role="note"><strong>This build is not proven.</strong> ${h(p.unproven)}${p.live_url ? " The live link is a preview of an unproven build." : ""}</div>`;
  const link = p.live_url ? `<p>Live link: <a href="${h(p.live_url)}" rel="noopener noreferrer nofollow">${h(p.live_url.replace(/^https:\/\//, ""))}</a></p>` : `<p class="sub">There is no live link. The lines were checked on a copy of the app started for the check.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>What was proven: ${h(p.app)}</title><style>${CSS}</style></head>
<body><main>${banner}<p class="sub">What was proven about</p><h1>${h(p.app)}</h1>
<p>${chip([p.label, LABEL_CLASS[p.label]])}</p><p>${h(LABEL_MEANS[p.label])} <span class="sub">${p.label_version ? `Label definition version ${h(p.label_version)}.` : "The version of the label's definition was not recorded."}</span></p>
<p><strong>${shown} of ${p.lines.length} ${p.lines.length === 1 ? "line" : "lines"} shown</strong> by using the running app.</p>${link}
<ol>
${lines}
</ol>${safetyHtml(p)}${reachHtml(p)}
<p class="sub">Checked ${h(p.made_at.slice(0, 10))}${p.commit ? `, commit ${h(p.commit)}` : ""}. Each check was written by a session that did not build the app, and had to fail when the part it checks was taken out.</p></main></body></html>
`;
}

// ---- where the pages are kept ----
/** key: which app it is, by its repository or, with none, its folder: two folders of one name are two apps. source: whose run is on it. */
interface Kept { id: string; key: string; source: string; proof: PublicProof; videos: boolean; shared_at: string }
const pagesDir = (ctx: RouteCtx): string => (ctx.requestsDir ? join(dirname(ctx.requestsDir), "proof-pages") : join(process.env.HOME || homedir(), ".loki", "control", "proof-pages"));
function readPage(dir: string, id: string): Kept | null {
  if (!PAGE_ID.test(id)) return null;
  try {
    return { ...(JSON.parse(readFileSync(join(dir, id, "page.json"), "utf8")) as Omit<Kept, "id">), id };
  } catch {
    return null;
  }
}
/** The page of one app: each app has one address, whichever run is on it. A run whose folder is gone has no key, and still finds the page it is on, so that
 *  page can be taken down. */
function pageOf(dir: string, key: string | null, source: string, run: string): Kept | null {
  let ids: string[] = [];
  try {
    ids = readdirSync(dir);
  } catch {
    return null;
  }
  const kept = ids.map((id) => readPage(dir, id)).filter((k) => k !== null);
  return kept.find((k) => key !== null && k.key === key) ?? kept.find((k) => k.source === source && k.proof.run_id === run) ?? null;
}
/** What a page says, without which of its videos could be copied. */
const saidOn = (p: PublicProof): string => JSON.stringify(p, (name, v: unknown) => (name === "video" || name === "video_kept_back" ? undefined : v));

const RECORDING = new RegExp(`^${APP_PROOF_DIR}/line-\\d{1,4}\\.(?:local|live)\\.(?:log|webm)$`);
/** A recording the proof names, only when it is a plain file of the run's own proof folder. */
function recordingFile(runDir: string, name: string, max: number): string | null {
  if (!RECORDING.test(name)) return null;
  try {
    const file = realpathSync(join(runDir, name));
    const s = statSync(file);
    return file === join(runDir, name) && s.isFile() && s.size <= max ? file : null;
  } catch {
    return null;
  }
}

// ---- the check in the running app ----
/** The same shape as ui/src/lib/preview.ts ProofRunView. */
export interface ProofRunView { can: ("start" | "stop")[]; state: "none" | "waiting" | "running" | "done" | "stopped" | "failed"; where: "here" | "runner" | null; say: string; cost: string | null; by: string | null; asked_at: string | null }
export interface AskRow { id: string; org_id: string; source_id: string; run_id: string; state: Exclude<ProofRunView["state"], "none">; where_at: "here" | "runner"; by: string; asked_at: string; pid: number | null; ended_at: string | null; note: string | null }
/** Why this viewer is offered no start, each read now. who: the caller's own right. runner: a runner that can check it asked for work lately. other: any further reason, as a sentence. */
export interface CheckFacts { who: string | null; folder: boolean; runner?: boolean; stopped: boolean; trusted: boolean; other: string | null; cost: string | null }
const INTRO = "Loki opens the running app and tries each line of the acceptance list. It uses model calls.";
const NOTHING_NEW = "Stopped. Nothing new was recorded.";
const HANDED = "Stopped. The computer that runs the check ends it in a moment.";
const KEPT_LINES = "Stopped. The lines already checked are kept.";
const RESTARTED = "The Hub restarted while it checked.";
function refusalOf(f: CheckFacts): { say: string; code: string } | null {
  if (f.who) return { say: f.who, code: "role_cannot" };
  if (!f.folder && !f.runner) return { say: "This run's folder is not on this computer, and no connected runner can check an app.", code: "no_folder" };
  if (f.stopped) return { say: "Everything on this Hub is stopped, so nothing starts until a person lifts the stop.", code: "stopped" };
  if (!f.trusted) return { say: "This run is marked as not trusted, so Loki does not check it.", code: "not_trusted" };
  return f.other ? { say: f.other, code: "cannot_check" } : null;
}
export function proofRunView(row: AskRow | null, f: CheckFacts): ProofRunView {
  const state = row?.state ?? "none", no = refusalOf(f);
  const can: ProofRunView["can"] = state === "running" || state === "waiting" ? (f.who ? [] : ["stop"]) : no ? [] : ["start"];
  const say = state === "running" ? "Loki is using the app." : state === "waiting" ? "Waiting for a runner to take it." : no ? no.say : state === "stopped" ? row!.note ?? NOTHING_NEW : state === "failed" ? `The check did not finish: ${(row!.note ?? "no reason was given").replace(/\.+$/, "")}.` : INTRO;
  return { can, state, where: row?.where_at ?? null, say, cost: f.cost, by: row?.by ?? null, asked_at: row?.asked_at ?? null };
}
const isOpen = (row: AskRow | null): boolean => row?.state === "waiting" || row?.state === "running";
/** What earlier checks cost, from the measured numbers only: a cost that was not measured is left out, never read as 0. */
export function costSay(measured: readonly (number | null | undefined)[]): string {
  const usd = measured.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (usd.length === 0) return "What it costs is not measured here yet.";
  if (usd.length === 1) return `The last check of this repository cost $${usd[0]!.toFixed(2)}.`;
  return `Earlier checks of this repository cost between $${Math.min(...usd).toFixed(2)} and $${Math.max(...usd).toFixed(2)}.`;
}
/** The checks this process started and that still run, by claim. */
interface Going { sqlite: Database; pid: number; stopped: boolean }
const going = new Map<string, Going>();
/** Whether the process a claim recorded is still that check: a number alone may be another program's by now. */
function checkRuns(row: AskRow): boolean {
  if (!row.pid || row.pid <= 1) return false;
  const said = spawnSync("ps", ["-ww", "-p", String(row.pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "";
  return said.includes("app-proof run") && said.includes(row.run_id);
}
/** Ends one check that runs here, also one whose Hub was restarted: the claim first, then SIGINT to its recorded process, which `loki app-proof run` answers by
 *  ending its looks and stopping the app it started. A process this computer does not see is ended by the Hub that holds it, which reads HANDED on the claim.
 *  Only one signal is sent, because a second one ends loki before it stopped the app. Returns why it could not be reached. */
function endCheck(sqlite: Database, row: AskRow): string | null {
  const held = going.get(row.id), g = held?.sqlite === sqlite ? held : undefined;
  if (g) g.stopped = true;
  const pid = g ? g.pid : checkRuns(row) ? row.pid! : 0;
  const first = Number(sqlite.query("update proof_asks set state = 'stopped', ended_at = ?, note = ? where id = ? and state = 'running'").run(new Date().toISOString(), g || pid ? NOTHING_NEW : HANDED, row.id).changes) === 1;
  if (pid <= 1 || !(first || (g && row.note === HANDED))) return null;
  try {
    process.kill(pid, "SIGINT");
    return null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH" ? null : (e as Error).message;
  }
}
/** Stop everything ends the checks too; org null is every organisation. Returns what could not be reached. */
export function endChecks(sqlite: Database, org: string | null): string[] {
  const rows = sqlite.query("select * from proof_asks where state = 'running' and where_at = 'here'").all() as AskRow[];
  return rows.filter((r) => org === null || r.org_id === org).flatMap((r) => {
    const why = endCheck(sqlite, r);
    return why ? [`the check of ${r.source_id}/${r.run_id}: ${why}`] : [];
  });
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const dir = pagesDir(ctx);
  type Found = { proof: AppProof; problem: string | null; runDir: string; app: string; key: string; view: (videos: boolean) => PublicProof };
  const find = (source: string, run: string): Found | null => {
    const at = runDirFor(db, source, run);
    const d = at && runDetail(db, source, run);
    const proof = at && readRecord(at.runDir);
    if (!at || !d || !proof) return null;
    const name = d.origin_repo ?? at.repoReal?.split("/").pop() ?? "This app";
    const key = createHash("sha256").update(d.origin_repo ? `repository ${d.origin_repo.toLowerCase()}` : at.repoReal ? `folder ${at.repoReal}` : `run ${source}/${run}`).digest("hex");
    const transcript = (rec: string): string | null => {
      const file = recordingFile(at.runDir, rec, MAX_VIDEO);
      return file ? readFileSync(file, "utf8") : "This check was recorded, and the recording is not on this page.";
    };
    const now: AppProof = { ...proof, safety: proof.safety && at.repoReal ? asAccepted(at.repoReal, proof.safety) : proof.safety }; // what people accepted, or took back, since the proof was made
    const view = (videos: boolean): PublicProof => publicProof(now, { label: d.display_label ?? d.effective_verdict ?? null, label_version: d.label_version }, { app: name, folders: [at.runDir, at.repoReal, process.env.HOME ?? homedir()].filter((x): x is string => !!x), videos, transcript, reach: reachView(loadEvents(db, source, run)) });
    return { proof, problem: distrusted(source, run) ? "a person marked this run as not trusted" : recordProblem(at.runDir, run, proof), runDir: at.runDir, app: publicText(name), key, view };
  };
  // current: the page says what this run's proof says now; false for another run's, and once the lines ran again on the live link
  const pageLink = (k: Kept | null, f: Found | null) => k && { id: k.id, path: `/proof/${k.id}`, run_id: k.proof.run_id, videos: k.videos, shared_at: k.shared_at, current: !!f && saidOn(f.view(k.videos)) === saidOn(k.proof), withheld: distrusted(k.source, k.proof.run_id) };
  const answer = (source: string, run: string, f: Found | null, videos = false) => ({
    proof: f && f.view(videos),
    problem: f?.problem ?? null,
    videos: f ? f.proof.lines.flatMap((l) => [l.local, l.live]).filter((r) => r?.recording?.endsWith(".webm")).length : 0,
    page: pageLink(pageOf(dir, f?.key ?? null, source, run), f),
    // on a loopback bind the address answers on this computer only, so the page says to send the file instead
    reach: ctx.act === ctx.app ? "this_computer" : "network",
  });

  app.get("/v1/runs/:source/:run/app-proof", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback only without a token" }, 403);
    const { source, run } = c.req.param();
    return c.json(answer(source, run, find(source, run)));
  });
  const refused = (c: Context): Response | null => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    return probeAllowed(ctx, c) && sameOrigin(c) ? null : c.json({ error: "this needs the Hub's token or a request from this machine" }, 403);
  };
  app.post("/v1/runs/:source/:run/app-proof/page", async (c) => {
    const no = refused(c);
    if (no) return no;
    const body = (await c.req.json().catch(() => null)) as { videos?: unknown } | null;
    const { source, run } = c.req.param();
    const f = find(source, run);
    if (!f) return c.json({ error: "This run has no app proof yet. Start one with Check it in the running app.", code: "no_app_proof" }, 404);
    if (f.problem) return c.json({ error: `No page was made, because the app proof cannot be relied on: ${f.problem}.`, code: "proof_not_trusted" }, 409);
    const videos = body?.videos === true;
    const proof = f.view(videos);
    const had = pageOf(dir, f.key, source, run);
    const id = had?.id ?? randomBytes(16).toString("hex");
    const fresh = join(dir, `.${id}.new`);
    rmSync(fresh, { recursive: true, force: true });
    mkdirSync(fresh, { recursive: true, mode: 0o700 });
    for (const [i, l] of proof.lines.entries()) {
      for (const [r, name] of [[l.here, f.proof.lines[i]!.local.recording], [l.live, f.proof.lines[i]!.live?.recording]] as const) {
        if (!r?.video || !name) continue;
        const file = recordingFile(f.runDir, name, MAX_VIDEO);
        if (file) copyFileSync(file, join(fresh, r.video));
        else { r.video = null; r.video_kept_back = true; }
      }
    }
    const kept: Omit<Kept, "id"> = { key: f.key, source, proof, videos, shared_at: new Date().toISOString() };
    writeFileSync(join(fresh, "page.json"), `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    rmSync(join(dir, id), { recursive: true, force: true });
    renameSync(fresh, join(dir, id));
    audit(db, { kind: "proof_page.publish", target: `${c.req.param("source")}/${c.req.param("run")}`, result: "ok", detail: `${f.app}, ${proof.lines.length} lines, videos ${videos ? "on the page" : "left out"}` });
    return c.json(answer(source, run, f, videos), had ? 200 : 201);
  });
  app.delete("/v1/runs/:source/:run/app-proof/page", (c) => {
    const no = refused(c);
    if (no) return no;
    const { source, run } = c.req.param();
    const f = find(source, run);
    const had = pageOf(dir, f?.key ?? null, source, run);
    if (!had) return c.json({ error: "This app has no page.", code: "no_page" }, 404);
    rmSync(join(dir, had.id), { recursive: true, force: true });
    audit(db, { kind: "proof_page.remove", target: `${c.req.param("source")}/${c.req.param("run")}`, result: "ok", detail: had.proof.app });
    return c.json(answer(source, run, f));
  });

  const sqlite = ctx.sqlite ?? db.$client;
  /** A person marked the run as not trusted: no page of it is made or shown. Read at each call, so a page made earlier stops too. */
  const distrusted = (source: string, run: string): boolean => !!sqlite.query("select 1 x from run_trust where source_id = ? and run_id = ? and state = 'not_trusted'").get(source, run);
  /** The page a stranger may read. */
  const shared = (id: string): Kept | null => {
    const k = readPage(dir, id);
    return k && !distrusted(k.source, k.proof.run_id) ? k : null;
  };
  const askOf = (source: string, run: string): AskRow | null => sqlite.query("select * from proof_asks where source_id = ? and run_id = ? order by asked_at desc, id desc limit 1").get(source, run) as AskRow | null;
  /** Another Hub of this store may be between the claim and its start. */
  const justAsked = (row: AskRow): boolean => Date.now() - Date.parse(row.asked_at) < 10_000;
  /** A stopped check whose process has not ended yet still uses the run's folder. */
  const ending = (row: AskRow | null): boolean => row?.state === "stopped" && row.where_at === "here" && (going.has(row.id) || checkRuns(row));
  const whoRefused = (): string | null => {
    const a = currentActor();
    if (a && (a.kind === "service" || isAgentActor(a))) return "Only a person can start a check.";
    return a && a.kind !== "owner" && !mayAct(a, "retry").ok ? "Your role does not start work." : null;
  };
  /** Measured costs of the checks this Hub holds for one repository, oldest first. */
  const costsOf = (repo: string): (number | null)[] => {
    const seen = new Set<string>(), made: { at: string; usd: number | null }[] = [];
    for (const r of sqlite.query("select source_id s, run_id r from runs where lower(origin_repo) = lower(?)").all(repo) as { s: string; r: string }[]) {
      const d = runDirsOf(db, r.s, r.r)[0]?.dir;
      if (!d || seen.has(d)) continue;
      seen.add(d);
      const p = readRecord(d);
      if (p) made.push({ at: p.made_at, usd: p.cost?.usd ?? null });
    }
    return made.sort((a, b) => a.at.localeCompare(b.at)).map((x) => x.usd);
  };
  /** Everything the start asks, for the button and again at the press. The run is one the sign-in layer already let this caller reach. */
  const canOf = (c: Context, source: string, run: string, open = false): { facts: CheckFacts; org: string; cwd: string | null; runDir: string | null; repo: string | null; head: string } => {
    const at = runDirFor(db, source, run);
    const owner = (): string => (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
    // the folder's own remote first: the repository an ingesting client wrote on the run does not say whose folder this is
    const detail = at?.repoReal ? null : runDetail(db, source, run);
    const repo = runDirsOf(db, source, run)[0]?.repo ?? (detail ?? runDetail(db, source, run))?.origin_repo ?? null;
    const held = repo ? heldRepo(db, c, repo) : null;
    const a = currentActor();
    let who = whoRefused();
    if (!who && a && a.kind !== "owner" && (!held || held instanceof Response)) who = "Your role does not start work.";
    const org = held && !(held instanceof Response) ? held.org || owner() : a && a.kind !== "owner" ? a.orgId : owner();
    const cwd = at?.repoReal ?? null;
    const facts: CheckFacts = {
      who,
      folder: cwd !== null,
      runner: cwd === null && repo !== null && held !== null && !(held instanceof Response) && runnerTakesProof(sqlite, org || null, repo),
      stopped: !!stoppedFor(sqlite, { org, run }) || queueSettings(sqlite).halted,
      trusted: !distrusted(source, run),
      other: null,
      cost: open ? null : costSay(repo && !(held instanceof Response) ? costsOf(repo) : []), // said only beside the start
    };
    if (at && cwd) {
      const receipt = readRunJson(at.runDir, "receipt.json");
      const lines = (readPromise(at.runDir)?.lines.length ?? 0) > 0 || (Array.isArray(receipt?.["issue_acceptance"]) && receipt["issue_acceptance"].length > 0);
      const env = { ...process.env };
      setPolicy(env, policyFor(db, org));
      if (!receipt) facts.other = "This run has not finished, so there is nothing to check yet.";
      else if (!lines) facts.other = "This run has no acceptance list, so there is nothing to check.";
      else if (ending(askOf(source, run))) facts.other = "The stopped check is still ending.";
      else facts.other = endpointRefusal(modelEndpoint("claude", env), env);
    }
    if (facts.runner) {
      if (!detail?.ended_at) facts.other = "This run has not finished, so there is nothing to check yet.";
      else if (!detail.acceptance.length && !(detail.promise && "lines" in detail.promise && detail.promise.lines.length)) facts.other = "This run has no acceptance list, so there is nothing to check.";
    }
    return { facts, org, cwd, runDir: at?.runDir ?? null, repo, head: detail?.diff_stat?.head ?? "" };
  };
  /** A check a runner does stands in the queue; its item names the claim, so one that was queued just before a crash is still found. */
  const readRunner = (row: AskRow): void => {
    const item = proofItem(sqlite, row.source_id, row.run_id);
    const close = (state: AskRow["state"], note: string | null): void => void sqlite.query("update proof_asks set state = ?, ended_at = ?, note = ? where id = ? and state in ('waiting', 'running')").run(state, new Date().toISOString(), note, row.id);
    if (!item || item.change_id !== row.id) {
      if (!justAsked(row)) close("failed", RESTARTED);
    }
    else if (item.state === "leased") sqlite.query("update proof_asks set state = 'running' where id = ? and state = 'waiting'").run(row.id);
    else if (item.state === "done") close("done", null);
    else if (item.state === "cancelled") close("stopped", NOTHING_NEW);
    else if (item.state === "failed") close("failed", publicText(item.last_error ?? "no reason was given", []).slice(0, 300));
  };
  const checkView = (c: Context, source: string, run: string): ProofRunView => {
    let row = askOf(source, run);
    if (row?.where_at === "runner" && isOpen(row)) {
      readRunner(row);
      row = askOf(source, run);
    }
    // a claim whose process is gone, or was never recorded, and that this process does not hold: the start is lost, never doubled.
    // On a database server the process may be another computer's, so such a claim stands until a person stops it.
    if (row?.state === "running" && row.where_at === "here" && !going.has(row.id) && sqlite instanceof Database && !justAsked(row) && !checkRuns(row)) {
      const at = runDirFor(db, source, run), done = !!at && (readRecord(at.runDir)?.made_at ?? "") >= row.asked_at;
      sqlite.query("update proof_asks set state = ?, ended_at = ?, note = ? where id = ? and state = 'running'").run(done ? "done" : "failed", new Date().toISOString(), done ? null : RESTARTED, row.id);
      row = askOf(source, run);
    }
    return proofRunView(row, canOf(c, source, run, isOpen(row)).facts);
  };
  const start = (id: string, org: string, cwd: string, runDir: string, run: string, askedAt: string): void => {
    const g: Going = { sqlite, pid: 0, stopped: false };
    going.set(id, g);
    // a stop pressed on another Hub of this store, of this run or of everything, is heard here
    const watch = setInterval(() => {
      if (g.stopped) return;
      try {
        const row = sqlite.query("select * from proof_asks where id = ?").get(id) as AskRow | null;
        if (row && (row.state !== "running" || stoppedFor(sqlite, { org, run }))) endCheck(sqlite, row);
      } catch { /* the store did not answer: asked again */ }
    }, 1000);
    watch.unref?.();
    let last = "", over = false;
    const fresh = (): boolean => (readRecord(runDir)?.made_at ?? "") >= askedAt;
    const end = (why: string): void => {
      if (over) return;
      over = true;
      clearInterval(watch);
      going.delete(id);
      const at = new Date().toISOString();
      if (g.stopped) {
        sqlite.query("update proof_asks set note = ? where id = ? and state = 'stopped'").run(fresh() ? KEPT_LINES : NOTHING_NEW, id);
        return;
      }
      const done = fresh();
      sqlite.query("update proof_asks set state = ?, ended_at = ?, note = ? where id = ? and state = 'running'").run(done ? "done" : "failed", at, done ? null : publicText(why, [cwd, runDir]).slice(0, 300), id);
    };
    try {
      const env = childEnv();
      delete env["LOKI_DIR"]; // the run is looked up in the .loki of the folder it ran in
      setPolicy(env, policyFor(db, org));
      const child = spawn(ctx.startBin ?? "loki", ["app-proof", "run", run], { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"], shell: false });
      child.stderr?.on("data", (b: Buffer) => { last = b.toString("utf8").trim().split("\n").pop() || last; });
      child.once("error", (e) => end(`could not start loki: ${e.message}`));
      child.once("spawn", () => {
        g.pid = child.pid ?? 0;
        child.unref();
        if (g.pid > 1) sqlite.query("update proof_asks set pid = ? where id = ?").run(g.pid, id);
        if (g.stopped && g.pid > 1) child.kill("SIGINT");
      });
      child.once("close", (code) => end(last || `loki ended with code ${code ?? "none"}`));
    } catch (e) {
      end(`could not start loki: ${(e as Error).message}`);
    }
  };
  app.get("/v1/runs/:source/:run/app-proof/run", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback only without a token" }, 403);
    const { source, run } = c.req.param();
    return c.json(checkView(c, source, run));
  });
  app.post("/v1/runs/:source/:run/app-proof/run", (c) => {
    const no = refused(c);
    if (no) return no;
    const { source, run } = c.req.param();
    checkView(c, source, run); // a lost claim is closed first
    if (isOpen(askOf(source, run))) return c.json(checkView(c, source, run));
    const k = canOf(c, source, run), why = refusalOf(k.facts);
    const byRunner = !!k.facts.runner;
    if (why || (!byRunner && (!k.cwd || !k.runDir))) return c.json({ error: why?.say ?? "This run cannot be checked here.", code: why?.code ?? "cannot_check" }, why?.code === "role_cannot" ? 403 : 409);
    const id = `ask-${randomBytes(8).toString("hex")}`, at = new Date().toISOString();
    const kept = sqlite.query('insert into proof_asks (id, org_id, source_id, run_id, state, where_at, "by", asked_at, pid, ended_at, note) values (?, ?, ?, ?, ?, ?, ?, ?, null, null, null) on conflict do nothing')
      .run(id, k.org, source, run, byRunner ? "waiting" : "running", byRunner ? "runner" : "here", actorLabel(), at);
    if (Number(kept.changes) === 0) return c.json(checkView(c, source, run)); // the same press reached the store a moment earlier
    if (byRunner) {
      const made = enqueue(sqlite, { kind: "proof", ref: `proof:${source}/${run}`, repo: k.repo, max_attempts: 1, request: { source, run, head: k.head, policy: policyFor(db, k.org) } }, { internal: { changeId: id } });
      const item = (made.body as { item?: { id?: string } }).item?.id;
      if (!item) sqlite.query("update proof_asks set state = 'failed', ended_at = ?, note = ? where id = ?").run(at, publicText(String((made.body as { error?: unknown }).error ?? "it could not be queued"), []).slice(0, 300), id);
      audit(db, { kind: "app_proof.start", target: `${source}/${run}`, result: item ? "ok" : "failed", org: k.org || undefined });
      return c.json(checkView(c, source, run));
    }
    audit(db, { kind: "app_proof.start", target: `${source}/${run}`, result: "ok", org: k.org || undefined });
    start(id, k.org, k.cwd!, k.runDir!, run, at);
    return c.json(checkView(c, source, run));
  });
  app.delete("/v1/runs/:source/:run/app-proof/run", (c) => {
    const no = refused(c);
    if (no) return no;
    const { source, run } = c.req.param();
    const k = canOf(c, source, run);
    if (k.facts.who) return c.json({ error: k.facts.who, code: "role_cannot" }, 403);
    checkView(c, source, run);
    const row = askOf(source, run);
    if (!row || !isOpen(row)) return c.json({ error: "No check is running for this run.", code: "no_check" }, 404);
    if (row.where_at === "runner") {
      const item = proofItem(sqlite, source, run);
      if (item?.change_id !== row.id) return c.json({ error: "This check is just being handed to a runner. Stop it again in a moment.", code: "not_yet" }, 409);
      const ended = cancel(sqlite, item.id, { stop: stopOf(null) });
      audit(db, { kind: "app_proof.stop", target: `${source}/${run}`, result: ended.status === 200 ? "ok" : "failed", org: k.org || undefined });
      return c.json(checkView(c, source, run));
    }
    const missed = endCheck(sqlite, row);
    audit(db, { kind: "app_proof.stop", target: `${source}/${run}`, result: missed ? "failed" : "ok", org: k.org || undefined });
    return c.json(checkView(c, source, run));
  });

  // Outside /v1, so it needs no sign-in. It reads only what the person put on the page, by an address nobody can guess.
  const GONE = "This page is not here. The person who made it may have taken it down.\n";
  app.get("/proof/:id", (c) => {
    const k = shared(c.req.param("id"));
    if (!k) return c.text(GONE, 404);
    const save = c.req.query("save") === "1";
    let left = MAX_SAVED;
    const inside = (file: string): string | null => {
      try {
        const bytes = readFileSync(join(dir, k.id, file));
        if (bytes.length > left) return null;
        left -= bytes.length;
        return `data:video/webm;base64,${bytes.toString("base64")}`;
      } catch {
        return null;
      }
    };
    const name = k.proof.app.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
    return c.html(proofHtml(k.proof, save ? inside : (file) => `/proof/${k.id}/${file}`), 200, {
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; media-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...(save ? { "content-disposition": `attachment; filename="proof-${name}.html"` } : {}),
    });
  });
  app.get("/proof/:id/:file", (c) => {
    const { id, file } = c.req.param();
    const path = join(dir, id, file);
    if (!PAGE_ID.test(id) || !VIDEO.test(file) || !existsSync(path) || !shared(id)) return c.text(GONE, 404);
    return new Response(Bun.file(path), { headers: { "content-type": "video/webm", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  });
}
