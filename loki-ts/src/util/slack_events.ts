// D51-A4: notices for the v10 engine (PR opened, BLOCKED, finished). One entry point; the sending is util/notify.ts (webhook, email, slack, teams).
// The Slack payload mirrors autonomy/notify.sh _notify_slack. No address is ever logged.
import { createHmac } from "node:crypto";
import { anyChannelSet, askTimeoutMs, cleanLink, notifyTimeoutMs, sendNotice, type Notice, type NoticeIds } from "./notify.ts";
import { fourLines, labelOf, leftLine, type RunResult } from "../engine10/hold_labels.ts";
import { longestPartLine } from "../engine10/output.ts";
import type { EventEnvelope } from "../engine10/types.ts";
export type SlackEvent = "pr_opened" | "blocked" | "finished" | "budget" | "stuck";
/** result: the run's result, on pr_opened, blocked and finished; the message is then notifyText and nothing else. The other fields belong to the two alarms. */
export interface SlackFields { result?: RunResult; repo?: string; issue?: string; /** the Hub page where what waits for a person is answered; set by notifyEvent */ needs?: string; cost?: string; cap?: string; summary?: string; stage?: string; lastEventAt?: string; action?: string; /** the run's own log, for the lines a person decides on */ events?: readonly EventEnvelope[] }
const COLORS: Record<SlackEvent, string> = { finished: "#36a64f", budget: "#ff9800", pr_opened: "#2eb886", blocked: "#ff9800", stuck: "#ff9800" };

/** True for a result a person has something to do about: a question, a label below VERIFIED, or a pull request to review. */
const needsPerson = (event: SlackEvent, f: SlackFields): boolean => !!f.result && (event === "blocked" || !!f.result.pr_url || labelOf(f.result.label).state !== "success");
/** A result as one message: what it was about, the label, the four lines and the pull request. */
export function notifyText(r: RunResult, about = ""): string {
  return [`Loki ${about ? `on ${about}` : `run ${r.run_id}`}: ${labelOf(r.label).words}`, ...fourLines(r).map(([name, text]) => `${name}: ${text}`), ...(r.pr_url ? [r.pr_url] : [])].join("\n");
}
const cut = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 200);
/** What a person needs to decide on an opened or finished change, each line from the run's own record. The label is read, never decided here. */
function decisionLines(event: SlackEvent, f: SlackFields): [string, string][] {
  const r = f.result, events = f.events;
  if (!r || !events || (event !== "pr_opened" && event !== "finished")) return [];
  // the seal's final table, else the last proof run: the count work_index.ts proofOf shows on the Hub
  const seal = events.findLast((e) => e.type === "stage.completed" && e.stage === "seal")?.data, again = events.findLast((e) => e.type === "proof.rerun")?.data;
  const table: unknown[] = Array.isArray(seal?.["issue_acceptance"]) ? seal["issue_acceptance"] : Array.isArray(again?.["statuses"]) ? again["statuses"] : [];
  const proven = table.filter((x) => (x as { status?: unknown } | null)?.status === "met").length;
  const lines: [string, string][] = [["Proof", `${labelOf(r.label).words}, ${table.length ? `${proven} of ${table.length} lines of the request shown` : "no lines of the request counted"}`]];
  if (r.left.length) lines.push(["Not proven", r.left.slice(0, 2).map((i) => leftLine(i)).join("; ")]);
  const longest = longestPartLine(events);
  if (longest) lines.push(["Longest part", longest.replace(/^Longest part:\s*/, "")]);
  return lines.map(([name, text]) => [name, cut(text)]);
}
export function slackPayload(event: SlackEvent, f: SlackFields): { text: string; attachments: unknown[] } {
  if (f.result) { const text = `${[notifyText(f.result, f.issue), ...decisionLines(event, f).map(([name, line]) => `${name}: ${line}`)].join("\n")}${f.needs ? `\n${f.needs.includes("#work/") ? "Open it on the Hub" : "Everything waiting for you"}: ${f.needs}` : ""}`, state = labelOf(f.result.label).state; return { text, attachments: [{ color: state === "success" ? COLORS.finished : COLORS.blocked, text, footer: "Loki Mode", ts: Math.floor(Date.now() / 1000) }] }; }
  const title = event === "budget" ? "Budget" : "Run silent", fields: [string, string][] = [["Event", event], ...(event === "budget" ? [["Spent", f.cost ?? "not measured"], ["Cap", f.cap ?? ""]] as [string, string][] : [["Stage", f.stage ?? "unknown"], ["Last event", f.lastEventAt ?? ""], ["Suggested action", f.action ?? ""]] as [string, string][])];
  const text = f.summary ?? `${title}: no event since ${f.lastEventAt} (last stage ${f.stage}). ${f.action}`;
  return { text, attachments: [{ color: COLORS[event], title: `Loki Mode: ${title}`, text, fields: fields.map(([title, value]) => ({ title, value, short: true })), footer: "Loki Mode", ts: Math.floor(Date.now() / 1000) }] };
}

export const WEBHOOK_SCHEMA_VERSION = 1;
/** Lifecycle webhook body: the result in ids, names and numbers. No text of the request or of an item (it may echo prompt content) and no paths. */
export function webhookPayload(event: SlackEvent, f: SlackFields, nowMs = Date.now()): Record<string, unknown> {
  const b: Record<string, unknown> = { schema_version: WEBHOOK_SCHEMA_VERSION, source: "loki-mode", event, timestamp: new Date(nowMs).toISOString() }, r = f.result;
  for (const [k, v] of [["repo", f.repo], ["issue", f.issue], ["pr_url", r?.pr_url], ["cost", r ? (r.cost_usd === null ? "not measured" : `$${r.cost_usd.toFixed(2)}`) : f.cost], ["stage", f.stage], ["last_event_at", f.lastEventAt]] as const) if (v) b[k] = v;
  return r ? { ...b, run_id: r.run_id, outcome: r.label, ended: r.ended, left: r.left.length, next_command: r.next.command } : b;
}
/** Value for the X-Loki-Signature header: sha256=<hex HMAC-SHA256 of the exact body bytes>. */
export function signWebhookBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}
/** The notice a result or an alarm becomes: the title from the label, the four lines from fourLines, and the Hub page link when a person has something to do. */
export function noticeFor(event: SlackEvent, f: SlackFields, now = Date.now()): Notice {
  const body = { webhook: webhookPayload(event, f, now), slack: slackPayload(event, f) };
  if (f.result) { const r = f.result; return { id: `${event}_${r.run_id}`, kind: event === "blocked" ? "blocked" : event === "pr_opened" ? "pr_opened" : "finished", title: `Loki ${f.issue ? `on ${f.issue}` : `run ${r.run_id}`}: ${labelOf(r.label).words}`, lines: [...fourLines(r), ...(r.pr_url ? [["Pull request", r.pr_url] as [string, string]] : []), ...decisionLines(event, f)], link: f.needs ?? null, extra: body }; }
  const budget = event === "budget", title = f.summary ?? `${budget ? "Budget" : "Run silent"}: no event since ${f.lastEventAt} (last stage ${f.stage}). ${f.action}`;
  return { id: `${event}_${now}`, kind: "alarm", title, lines: budget ? [["Spent", f.cost ?? "not measured"], ["Cap", f.cap ?? ""]] : [["Stage", f.stage ?? "unknown"], ["Last event", f.lastEventAt ?? ""], ["Suggested action", f.action ?? ""]], link: null, extra: body };
}

/** An opened or finished change opens its own card on the Hub, by the id its run recorded; anything else, or a run without one, the page of all that waits. */
function cardOf(page: string, event: SlackEvent, f: SlackFields): string | null {
  const id = f.events?.find((e) => e.type === "run.started" && typeof e.data["change_id"] === "string")?.data["change_id"];
  return id && (event === "pr_opened" || event === "finished") ? cleanLink(`${page.replace(/#.*$/, "")}#work/${String(id)}`) : page;
}
/** Never throws; with no channel set only the events the Hub may send go on. A failure prints one plain sentence with no address in it. */
export async function notifyEvent(env: NodeJS.ProcessEnv, event: SlackEvent, f: SlackFields): Promise<void> {
  const send = async () => {
    if (!anyChannelSet(env) && event !== "blocked" && event !== "pr_opened" && event !== "finished") return; // these may still be sent by the Hub, which holds the people's own choices
    const page = needsPerson(event, f) ? cleanLink(await (await import("../../../packages/control-plane/src/shipper/discover.ts")).needsYouLink(env).catch(() => null)) : null;
    const needs = page && cardOf(page, event, f);
    const notice = noticeFor(event, needs ? { ...f, needs } : f);
    const r0 = f.result?.run_id || null, e = (k: string): string | null => env[k] || null;
    const source = r0 ? await (await import("../../../packages/control-plane/src/shipper/ship.ts")).sourceId(process.cwd()) : null;
    const ids: NoticeIds = { source_id: source, run_id: r0, goal: e("LOKI_GOAL_ID"), work: e("LOKI_WORK_ID"), session: e("LOKI_SESSION_ID"), trace_id: e("LOKI_TRACE_ID") };
    for (const r of await sendNotice(notice, env, ids)) if (r.outcome !== "delivered") process.stderr.write(`loki: ${r.channel} notice ${r.outcome}: ${r.note}\n`);
  };
  // a little longer than one notice may take, so a channel that stays silent is still named above; a question, an opened pull request and a finished run try channels in turn, at the Hub and then here
  await Promise.race([send(), new Promise<void>((r) => setTimeout(r, (event === "blocked" || event === "pr_opened" || event === "finished" ? 2 * askTimeoutMs(env) : notifyTimeoutMs(env)) + 250).unref())]);
}

export const STUCK_MIN_DEFAULT = 15;
/** LOKI_STUCK_MIN: minutes of event silence before one alert. Only a finite positive value is honored; 0, negative or junk fall back to 15. */
export function stuckMinutes(env: NodeJS.ProcessEnv): number {
  const n = Number(env.LOKI_STUCK_MIN);
  return Number.isFinite(n) && n > 0 ? n : STUCK_MIN_DEFAULT;
}
export const STUCK_ACTION = "check `loki status` and the run log; if the provider session hung, stop the run and resume it";

export interface StuckWatch { event(stage: string, atMs: number): void; tick(nowMs: number): void }
/** Alerts once per silence: a new event re-arms the latch. The notifier and clock are injected. */
export function createStuckWatch(thresholdMin: number, startMs: number, notify: (f: SlackFields) => void): StuckWatch {
  let last = { stage: "start", at: startMs }, fired = false;
  return {
    event(stage, atMs) { last = { stage, at: atMs }; fired = false; },
    tick(nowMs) {
      if (fired || nowMs - last.at < thresholdMin * 60_000) return;
      fired = true;
      notify({ stage: last.stage, lastEventAt: new Date(last.at).toISOString(), action: STUCK_ACTION });
    },
  };
}
