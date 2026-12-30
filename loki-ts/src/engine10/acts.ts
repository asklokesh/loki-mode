// The rest of the action ledger: comments, labels, chat replies, merges and deploys go through publish() with an intent row
// before the send and a result row after it. Every helper builds an ActPlan: the key comes from the run, the step and the intent (the target plus a hash
// of the body), never from model text alone. With no run (actCtxOf gives null) a caller sends as it did before.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { actKey as actKeyFor, actionRevision, publish, type ActKind, type ActOutcome, type ActResult, type LedgerRow } from "./publisher.ts";

export interface ActCtx { run: string; runDir: string; check?: () => string | null; emit?: (type: "act.intent" | "act.result", data: Record<string, unknown>) => void }
export interface ActionView { key: string; act: string; kind: ActKind; target: string; state: "sent" | "not_sent" | "unknown" | "in_progress"; plain: string; intent_at: string; result_at: string | null; why: string | null; revision?: string }

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
type Maybe<T> = Promise<T> | T;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The run this process works for (LOKI_E10_RUN_ID) and its folder under <repoDir>/.loki/runs; null with no run, so the caller sends as before. */
export function actCtxOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): ActCtx | null {
  const run = env["LOKI_E10_RUN_ID"];
  if (!run || !RUN_ID.test(run) || run.includes("..")) return null;
  const runDir = join(repoDir, ".loki", "runs", run);
  return existsSync(join(repoDir, ".loki")) ? { run, runDir } : null;
}

export const actMarker = (key: string): string => `<!-- loki-act ${key} -->`;

const base = (c: ActCtx) => ({ run: c.run, runDir: c.runDir, check: c.check ?? ((): null => null), ...(c.emit ? { emit: c.emit } : {}) });
const toOutcome = (b: boolean | null): ActOutcome => (b === null ? "unknown" : b ? "done" : "not_done");

export async function commentAct(c: ActCtx, o: { act: "issue.comment" | "pr.comment" | "pr.reply"; step: string; target: string; body: string; send: (bodyWithMarker: string) => Maybe<unknown>; bodies: () => Maybe<string[]> }): Promise<ActResult<unknown>> {
  const intent = `${o.target}|${sha(o.body)}`;
  const key = actKeyFor(c.run, o.step, `${o.act}|${intent}`);
  const marker = actMarker(key);
  return publish({ ...base(c), act: o.act, step: o.step, intent, target: o.target,
    send: () => o.send(`${o.body}\n\n${marker}`),
    look: async (): Promise<ActOutcome> => { const all = await o.bodies(); return all.some((b) => b.includes(marker)) ? "done" : "not_done"; } });
}

/** A comment the script keeps as one and writes over (the issue status, the receipt): safe to send again, so a failed one never stops a run or holds an item. */
export async function commentUpdateAct(c: ActCtx, o: { step: string; target: string; body: string; send: () => Maybe<unknown> }): Promise<ActResult<unknown>> {
  return publish({ ...base(c), act: "comment.update", step: o.step, intent: `${o.target}|${sha(o.body)}`, target: o.target, send: o.send, look: (): ActOutcome => "unknown" });
}

export async function labelAct(c: ActCtx, o: { step: string; target: string; label: string; on: boolean; send: () => Maybe<unknown>; labels: () => Maybe<string[]> }): Promise<ActResult<unknown>> {
  const has = async (): Promise<boolean> => (await o.labels()).includes(o.label) === o.on;
  let already = false;
  try { already = await has(); } catch { /* the look after the send decides */ }
  return publish({ ...base(c), act: "label.set", step: o.step, intent: `${o.target}|${o.label}|${o.on ? "on" : "off"}`, target: `${o.target}#${o.label}`,
    send: already ? () => undefined : o.send, look: async (): Promise<ActOutcome> => ((await has()) ? "done" : "not_done") });
}

export async function replyAct(c: ActCtx, o: { step: string; target: string; text: string; send: () => Maybe<unknown>; seen?: () => Maybe<boolean | null> }): Promise<ActResult<unknown>> {
  return publish({ ...base(c), act: "chat.reply", step: o.step, intent: `${o.target}|${sha(o.text)}`, target: o.target, send: o.send, look: async (): Promise<ActOutcome> => (o.seen ? toOutcome(await o.seen()) : "unknown") });
}

export async function mergeAct(c: ActCtx, o: { step: string; target: string; head: string; base: string; send: () => Maybe<unknown>; targetHead: () => Maybe<string | null>; contains: (commit: string) => Maybe<boolean | null> }): Promise<ActResult<unknown>> {
  return publish({ ...base(c), act: "pr.merge", step: o.step, intent: `${o.target}|${o.head}|${o.base}`, target: o.target, revision: o.head, send: o.send,
    look: async (): Promise<ActOutcome> => { const t = await o.targetHead(); if (!t) return "unknown"; return toOutcome(await o.contains(o.head)); } });
}

export async function deployAct(c: ActCtx, o: { step: string; target: string; release: string; send: () => Maybe<unknown>; live: () => Maybe<string | null> }): Promise<ActResult<unknown>> {
  return publish({ ...base(c), act: "deploy.run", step: o.step, intent: `${o.target}|${o.release}`, target: o.target, revision: o.release, send: o.send, limitMs: Infinity,
    look: async (): Promise<ActOutcome> => { const l = await o.live(); return l === null ? "unknown" : l === o.release ? "done" : "not_done"; } });
}

const SENT: Record<string, (t: string) => string> = {
  "issue.comment": (t) => `Comment posted on ${t}.`, "pr.comment": (t) => `Comment posted on ${t}.`, "comment.update": (t) => `Comment posted on ${t}.`,
  "label.set": (t) => { const i = t.lastIndexOf("#"); return i > 0 ? `Label ${t.slice(i + 1)} set on ${t.slice(0, i)}.` : `Label set on ${t}.`; }, "pr.reply": (t) => `Reply sent to ${t}.`, "chat.reply": (t) => `Reply sent to ${t}.`,
  "pr.merge": (t) => `${t} merged.`, "deploy.run": (t) => `Deployed to ${t}.`,
};
const NAME: Record<string, string> = { "issue.comment": "comment", "pr.comment": "comment", "comment.update": "comment", "label.set": "label change", "pr.reply": "reply", "chat.reply": "reply", "pr.merge": "merge", "deploy.run": "deploy", "branch.push": "push", "pr.open": "pull request", "status.set": "status" };
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function actionPlain(r: { act: string; target: string; state: ActionView["state"] }): string {
  const name = NAME[r.act] ?? "action";
  const shown = r.act === "label.set" && r.state !== "sent" && r.target.includes("#") ? r.target.slice(0, r.target.lastIndexOf("#")) : r.target;
  if (r.state === "sent") return (SENT[r.act] ?? ((t: string) => `Done on ${t}.`))(r.target);
  if (r.state === "not_sent") return `${cap(name)} on ${shown} was not sent.`;
  if (r.state === "unknown") return `Loki cannot tell whether the ${name} on ${shown} happened. It will not send it again by itself.`;
  return `${cap(name)} on ${shown} is being sent.`;
}

/** One view per key, in the order the keys first appeared; the last result wins and an intent with no result is in progress. */
export function actionsOf(rows: readonly LedgerRow[]): ActionView[] {
  const m = new Map<string, { intent: LedgerRow | null; result: LedgerRow | null }>();
  for (const r of rows) {
    const e = m.get(r.key) ?? { intent: null, result: null };
    if (r.step === "intent") { e.intent = r; e.result = null; } else { e.result = r; if (!e.intent) e.intent = r; }
    m.set(r.key, e);
  }
  const out: ActionView[] = [];
  for (const [key, e] of m) {
    const i = e.intent!, r = e.result;
    const revision = actionRevision(i.revision), observed = actionRevision(r?.revision);
    const differs = !!(revision && observed && revision !== observed);
    const state: ActionView["state"] = !r ? "in_progress" : differs ? "unknown" : r.outcome === "done" ? "sent" : r.outcome === "not_done" ? "not_sent" : "unknown";
    const why = r && typeof r.detail?.["why"] === "string" ? (r.detail["why"] as string) : null;
    out.push({ key, act: i.act, kind: i.kind, target: i.target, state, plain: actionPlain({ act: i.act, target: i.target, state }), intent_at: i.at, result_at: r ? r.at : null, why: differs ? "The recorded action names a different revision." : why,
      ...(!differs && revision ? { revision } : {}) });
  }
  return out;
}
