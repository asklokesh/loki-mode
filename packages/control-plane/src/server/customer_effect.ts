// What changed for customers: one line per delivered change and per decision, saying who is affected and how, only where somebody wrote that down, with the place it was read.
// New file: no file owns reading a statement of effect out of a change's description; routes/changes.ts owns which Changes a caller may read, and this reads only those.
import { and, asc, eq, inArray } from "drizzle-orm";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import type { View } from "../db/company.ts";
import type { Db } from "../db/migrate.ts";
import { events, runDecisions, runReady, runs } from "../db/schema.ts";
import { askedView } from "./auth.ts";
import { listChanges } from "./routes/changes.ts";
import type { RouteCtx } from "./routes/index.ts";

export type EffectSource = "decision note" | "change description" | "frozen specification";
export interface Said { text: string; source: EffectSource }
export interface EffectLine {
  kind: "change" | "decision";
  change_id: string;
  repo: string | null;
  at: string | null;
  title: string;
  /** what happened: merged, deployed, rolled back, or what a person decided */
  what: string;
  /** null: nobody stated it */
  who: Said | null;
  how: Said | null;
  unread?: true;
  run: { source_id: string; run_id: string } | null;
}
export interface Effects { lines: EffectLine[]; /** how many Changes were read, newest first, of how many the caller may read */ read: number; total: number }

// Only a labelled statement counts. Nothing is inferred from a title, a path or a diff.
const WHO = String.raw`who is affected|who it affects|who this affects|affected (?:users|customers|people)|(?:users|customers) affected`;
const HOW = String.raw`how (?:they are|it is|customers are|users are) affected|how it affects them|(?:customer|user) (?:effect|impact)|effect on (?:customers|users)|what changes for (?:customers|users)`;
const EMPTY = /^(?:|tbd|todo|n\/a|na|unknown|not stated|_no response_|[-?_.]+)$/i;
const unmark = (s: string): string => s.replace(/^\s*(?:[-*+]\s+|\d+\.\s+)/, "").replace(/\*\*|__/g, "").trim();

/** The labelled statements of one text: a "Label: words" line, or a heading of that label and the paragraph under it. Comments, code blocks and quoted lines are not the writer's statement. */
function labelled(text: string, labels: string): string | null {
  const lines = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, "").split(/\r?\n/).filter((l) => !/^\s*>/.test(l));
  // no two runs of spaces stand next to each other in these, so a long line is read at once
  const inline = new RegExp(`^(?:${labels})(?:\\s*\\?)?\\s*:(.*)$`, "i"), heading = new RegExp(`^#{1,6}\\s+(?:${labels})(?:\\s*\\?)?(?:\\s*:)?\\s*$`, "i");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const plain = unmark(lines[i]!), m = inline.exec(plain);
    if (m) { found.push(m[1]!.trim()); continue; }
    if (!heading.test(plain)) continue;
    const para: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = unmark(lines[j]!);
      if (/^#{1,6}\s/.test(next) || (!next && para.length)) break;
      if (next) para.push(next);
    }
    found.push(para.join(" "));
  }
  const said = [...new Set(found.map((s) => redactSecrets(s.replace(/\s+/g, " ")).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim()).filter((s) => !EMPTY.test(s)))];
  return said.length ? said.join("; ") : null;
}

export function statedIn(text: string, source: EffectSource): { who: Said | null; how: Said | null } {
  const who = labelled(text, WHO), how = labelled(text, HOW);
  return { who: who === null ? null : { text: who, source }, how: how === null ? null : { text: how, source } };
}

interface Description { title: string | null; who: Said | null; how: Said | null; /** no intact record of the request was read: what it states is not known */ unread?: true }
type Run = { source: string; run: string };
const key = (s: string, r: string): string => `${s}\u0000${r}`;

/** The request each run took in (its intake line). A continued draft's text carries the earlier holds, so the request that began the work is read first. */
function descriptions(db: Db, wanted: Run[]): Map<string, { title: string | null; task: string; source: EffectSource; continued: boolean }> {
  const out = new Map<string, { title: string | null; task: string; source: EffectSource; continued: boolean }>();
  const want = new Set(wanted.map((r) => key(r.source, r.run))), ids = [...new Set(wanted.map((r) => r.run))];
  for (let i = 0; i < ids.length; i += 400) {
    const rows = db.select().from(events).where(and(inArray(events.runId, ids.slice(i, i + 400)), eq(events.type, "stage.completed"), eq(events.stage, "intake"))).orderBy(asc(events.seq)).all();
    for (const e of rows) {
      const k = key(e.sourceId, e.runId), d = e.data as Record<string, unknown>;
      if (!want.has(k) || typeof d["task"] !== "string") continue;
      out.set(k, { title: typeof d["title"] === "string" ? d["title"] : null, task: d["task"], source: typeof d["spec_sha256"] === "string" ? "frozen specification" : "change description", continued: !!d["continued_from"] });
    }
  }
  return out;
}

/** The caller's readable Changes (routes/changes.ts decides which) and the decisions taken on their runs. */
export function customerEffects(db: Db, view: View | undefined): Effects {
  const page = listChanges(db, { view, limit: 200 });
  const ids = page.changes.map((c) => c.change_id);
  const members = ids.length ? db.select({ change: runs.changeId, source: runs.sourceId, run: runs.runId, started: runs.startedAt, tampered: runs.tampered }).from(runs)
    .where(inArray(runs.changeId, ids)).orderBy(asc(runs.startedAt), asc(runs.runId)).all() : [];
  // a changed log is nobody's statement
  const intact = members.filter((m) => m.tampered === 0);
  const read = descriptions(db, intact);
  const byChange = new Map<string, Description>();
  for (const id of ids) {
    const all = intact.filter((m) => m.change === id).flatMap((m) => read.get(key(m.source, m.run)) ?? []);
    const own = all.filter((d) => !d.continued), from = own[own.length - 1] ?? all[0];
    byChange.set(id, from ? { title: from.title, ...statedIn(from.task, from.source) } : { title: null, who: null, how: null, unread: true });
  }
  const changeOf = new Map(members.map((m) => [key(m.source, m.run), m.change!]));
  const repoOf = new Map(page.changes.map((c) => [c.change_id, c.repo]));
  const titleOf = (id: string): string => byChange.get(id)?.title ?? page.changes.find((c) => c.change_id === id)?.request_ref ?? id;

  const lines: EffectLine[] = [];
  for (const c of page.changes) {
    const merged = c.pr_state?.state === "merged", deployed = c.status === "deployed", back = c.status === "deploy_rolled_back";
    if (!merged && !deployed && !back) continue;
    const d = byChange.get(c.change_id)!;
    lines.push({ kind: "change", change_id: c.change_id, repo: c.repo, title: titleOf(c.change_id), who: d.who, how: d.how, unread: d.unread,
      what: back ? "deploy rolled back" : deployed ? `deployed${c.deploy?.environment ? ` to ${c.deploy.environment}` : ""}` : "merged",
      at: (back || deployed ? c.deploy?.at : c.pr_state?.merged_at) ?? null,
      run: c.last_run ? { source_id: c.last_run.source_id, run_id: c.last_run.run_id } : null });
  }

  const runIds = [...new Set(members.map((m) => m.run))];
  for (let i = 0; i < runIds.length; i += 400) {
    const slice = runIds.slice(i, i + 400);
    const decided = db.select().from(runDecisions).where(inArray(runDecisions.runId, slice)).orderBy(asc(runDecisions.id)).all();
    // the last word on an item stands
    const latest = new Map(decided.map((r) => [`${key(r.sourceId, r.runId)}\u0000${r.receiptSha256}\u0000${r.itemId}`, r]));
    const ready = db.select().from(runReady).where(inArray(runReady.runId, slice)).all();
    const all = [
      ...[...latest.values()].map((r) => ({ source: r.sourceId, run: r.runId, at: r.createdAt, note: r.note, what: `${r.actor} decided ${r.decision === "fair" ? "fair" : "not fair"}: ${r.itemFile ?? r.itemKind}` })),
      ...ready.map((r) => ({ source: r.sourceId, run: r.runId, at: r.createdAt, note: null, what: `${r.actor} accepted the held items as ready to merge` })),
    ];
    for (const x of all) {
      const change = changeOf.get(key(x.source, x.run));
      if (!change) continue;
      const own = x.note ? statedIn(x.note, "decision note") : { who: null, how: null }, d = byChange.get(change)!;
      lines.push({ kind: "decision", change_id: change, repo: repoOf.get(change) ?? null, title: titleOf(change), at: x.at, what: x.what,
        who: own.who ?? d.who, how: own.how ?? d.how, unread: d.unread, run: { source_id: x.source, run_id: x.run } });
    }
  }
  lines.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  return { lines, read: page.changes.length, total: page.total };
}

export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/customer-effect", (c) => {
    const asked = askedView(c, ctx.db);
    return asked instanceof Response ? asked : c.json(customerEffects(ctx.db, asked.view));
  });
}
