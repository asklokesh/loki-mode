// One notice per question, one per change and commit that waits for a yes, one per change taken back from production and one per new incident, to where the person chose, with the record kept (13.12.0). New file: no Hub file sent anything or kept what was delivered.
// The sending itself is loki-ts util/notify.ts (sendOnce: one channel at a time, the first that delivers ends it). Here: who is told, the unique row rule
// (a channel that took a notice once is not asked again), every try kept, and the sentence behind an old link.
// The notice text is data: nothing in it picks a person, a channel or an address.
import { and, desc, eq, inArray } from "drizzle-orm";
import { notAllBack } from "../../../../loki-ts/src/ship/deliver.ts";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { paymentIncidents } from "../../../../loki-ts/src/ship/after_ship.ts";
import { recordDir, repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { ghHost } from "../../../../loki-ts/src/util/code_host.ts";
import { NOTIFIERS, cleanLink, noticeOrder, questionKey, sendOnce, type Notice, type NoticeIds, type NoticeRecord } from "../../../../loki-ts/src/util/notify.ts";
import type { Db } from "../db/migrate.ts";
import { choicesOf, deliveriesOf, recordDelivery } from "../db/connections.ts";
import { runAnswers } from "../db/schema.ts";
import type { Cause } from "../../../../loki-ts/src/ship/after_ship.ts";
import { assignedTenant, listMembers, ownerOrg } from "../db/tenancy.ts";
import { needsYouLink } from "../shipper/discover.ts";
import { answerStands, askedOf } from "./answers.ts";
import { audit } from "./audit.ts";
import { switchOn } from "./routes/switches.ts";

/** Everyone who has no choice yet is this one person, told in the Hub's order. */
export const EVERYONE = "everyone";

/** The question's own Hub address. NEEDS_PAGE stays, so every older link keeps opening the page. */
export const questionLink = (needsYouLink: string, source: string, run: string): string => `${needsYouLink}?run=${encodeURIComponent(source)}/${encodeURIComponent(run)}`;

export type Sent = { records: NoticeRecord[] } | { status: 409; code: "no_channel"; error: string };

const inflight = new Map<string, Promise<unknown>>();
/** Two sends of the same question run one after the other, so the second sees the rows of the first. */
async function alone<T>(key: string, f: () => Promise<T>): Promise<T> {
  const before = inflight.get(key) ?? Promise.resolve();
  const mine = before.then(f, f);
  const tail = mine.catch(() => undefined);
  inflight.set(key, tail);
  try { return await mine; } finally { if (inflight.get(key) === tail) inflight.delete(key); }
}

const asRecord = (r: { channel: string; outcome: string; note: string | null; at: string; stand_in: boolean }): NoticeRecord => ({ channel: r.channel, outcome: r.outcome as NoticeRecord["outcome"], note: r.note ?? "", at: r.at, stand_in: r.stand_in });

/** True when the channels of this Hub are this organisation's own: their addresses are set once for the Hub, by the person it belongs to. */
export const channelsOf = (db: Db, org: string | null): boolean => { const own = ownerOrg(db); return (org ?? own) === own; };
/** Who is told, each with their own order: the people who are there now and chose, and everyone else together through the Hub's order. A choice of somebody who
 *  left counts for nothing. The person this Hub belongs to is "owner" on their own machine and a member with the owner role when signed in. */
export function peopleToTell(db: Db, org: string, hubOrder: readonly string[]): [person: string, channels: readonly string[]][] {
  const chosen = choicesOf(db, org), members = org ? listMembers(db, org) : [];
  const names = ["owner", ...members.map((m) => m.user_id)].filter((p) => chosen.has(p));
  const owner = chosen.has("owner") || members.some((m) => m.role === "owner" && chosen.has(m.user_id));
  const rest = !owner || members.some((m) => m.role !== "owner" && !chosen.has(m.user_id));
  return [...names.map((p): [string, readonly string[]] => [p, chosen.get(p)!.filter((c) => Object.hasOwn(NOTIFIERS, c))]), ...(rest ? [[EVERYONE, hubOrder] as [string, readonly string[]]] : [])];
}

/** Sends a notice once to each channel that people chose, however many chose it, and keeps for each person what became of it. */
export async function sendForQuestion(db: Db, notice: Notice, ids: NoticeIds, org: string | null, env: NodeJS.ProcessEnv = process.env): Promise<Sent> {
  if (!channelsOf(db, org)) return { status: 409, code: "no_channel", error: "the channels of this Hub belong to another organisation, so it sends nothing; the run sends by itself" };
  const hubOrder = noticeOrder(env).filter((c) => c !== "desktop"), orgKey = org ?? ownerOrg(db) ?? "", key = questionKey(notice);
  if (hubOrder.length === 0) return { status: 409, code: "no_channel", error: "no channel is set on this Hub, so it sends nothing; the run sends by itself" };
  return alone(`${orgKey}|${key}`, async () => {
    const kept = deliveriesOf(db, orgKey, { question_key: key, limit: 500 });
    // a channel that took this question once is not asked again, whoever else chose it; one that failed is tried again by a later send, once
    const tried = new Map<string, Promise<NoticeRecord | null>>(kept.filter((r) => r.outcome === "delivered").map((r) => [r.channel, Promise.resolve(asRecord(r))]));
    const ask = (channel: string): Promise<NoticeRecord | null> => {
      const was = tried.get(channel); if (was) return was;
      const now = sendOnce(notice, [channel], env).then((r) => r[0] ?? null);
      tried.set(channel, now);
      return now;
    };
    // people are told side by side, so one person's silent channel does not hold up another
    const all = await Promise.all(peopleToTell(db, orgKey, hubOrder).map(async ([person, channels]): Promise<NoticeRecord[]> => {
      const mine = kept.filter((r) => r.person === person);
      if (channels.length === 0 /* tell me nowhere */) return [];
      if (mine.some((r) => r.outcome === "delivered")) return mine.reverse().map(asRecord);
      const tries: NoticeRecord[] = [];
      for (const c of channels) {
        const t = await ask(c);
        if (!t) continue;
        tries.push(t);
        recordDelivery(db, orgKey, { question_key: key, person, channel: t.channel, outcome: t.outcome, note: t.note, stand_in: t.stand_in, at: t.at, source_id: ids.source_id, run_id: ids.run_id, trace_id: ids.trace_id });
        if (t.outcome === "delivered") break;
      }
      if (tries.length > 0) {
        const last = tries[tries.length - 1]!, done = last.outcome === "delivered";
        const say = done ? `Told ${person} by ${last.channel}.` : `Could not tell ${person}: ${tries.map((t) => `${t.channel} ${t.outcome}`).join(", ")}.`;
        audit(db, { kind: "notice.sent", target: ids.source_id && ids.run_id ? `${ids.source_id}/${ids.run_id}` : undefined, result: done ? "delivered" : "not_delivered", org,
          detail: JSON.stringify({ trace_id: ids.trace_id, source: ids.source_id, run: ids.run_id, goal: ids.goal, work: ids.work, session: ids.session, say }) });
      }
      return tries;
    }));
    return { records: [...new Map(all.flat().map((r) => [r.channel, r])).values()] };
  });
}

export interface TakenStep { repo: string; change: string; state: string; say: string; by: string | null; /** with state waiting_for_yes: the merged commit the yes is for; without it nothing is told */ commit?: string; /** who may say yes; left out when the policy could not be read */ approvers?: readonly string[]; /** what the notice calls the repository (noticeName); repo stays owner/name, as the Hub's records name it */ name?: string }
/** A repository on a second code host is told with its host in front, so it is never read, or counted as told, as the one with the same owner/name.
 *  A change told before under owner/name alone is told once more: that record does not say which host it meant. */
export const noticeName = (key: string, env: NodeJS.ProcessEnv = process.env): string => {
  const [host, ...rest] = key.split("/");
  return host === "local" || host === ghHost(env) ? rest.join("/") : key;
};

/** The newest sentence about a repair of this change, as the delivery page reads it. */
function repairSaid(db: Db, org: string, target: string): string {
  const rows = db.$client.query("select detail from actions where kind = 'delivery.repair' and lower(target) = lower(?) and org_id = ? order by id desc").all(target, org) as { detail: string }[];
  for (const row of rows) {
    const d = JSON.parse(row.detail) as { say?: string };
    if (d.say) return d.say;
  }
  return "No repair was started.";
}

/** True when nothing is to be sent for this id now: a try was delivered or may have been (unknown: a slow channel that did take it would get it again and again),
 *  or the newest one is younger than FOLLOW_DELIVERING_MS, so a channel that is down is not called on every pass. Every row under the id counts, because the question key changes when the words do. */
async function toldOrTooSoon(db: Db, org: string, id: string): Promise<boolean> {
  const { FOLLOW_DELIVERING_MS } = await import("./follow.ts"); // follow.ts imports this file, so the constant is read when it is needed
  const start = `${id}:`;
  const t = db.$client.query("select max(case when outcome in ('delivered', 'unknown') then 1 else 0 end) done, max(at) newest from notice_record where org_id = ? and substr(question_key, 1, ?) = ?")
    .get(org, start.length, start) as { done: number | null; newest: string | null };
  return Number(t.done) === 1 || (t.newest !== null && Date.now() - Date.parse(t.newest) < FOLLOW_DELIVERING_MS);
}

/** Tells the chosen channels, once per change and commit, that it waits for a yes, and, once per change, that it was taken back from production, whether Loki or a person took it back, or that Loki could not take all of it back. The step sentence can hold what a
 *  deploy part answered, so every line is cleaned of secrets and cut at 500 characters; the title of the change is outside text and is not sent.
 *  A stop does not hold it back: telling spends nothing and changes nothing live. */
export async function tellDelivery(db: Db, org: string, step: TakenStep, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const part = notAllBack(step), waits = step.state === "waiting_for_yes" && !!step.commit;
  if (step.state !== "taken_back" && !part && !waits) return;
  const orgKey = org || (ownerOrg(db) ?? ""), name = step.name ?? step.repo, id = `delivery:${waits ? "yes" : part ? "part" : "taken"}:${name}:${step.change}${waits ? `:${step.commit}` : ""}`;
  await alone(`${orgKey}|${id}`, async () => {
    if (await toldOrTooSoon(db, orgKey, id)) return;
    const clean = (t: string): string => redactSecrets(t).slice(0, 500);
    const who = step.approvers === undefined ? "Not known: the policy could not be read." : step.approvers.join(" or ") || "Nobody is named. Add a person under production.approvers in .loki/policies.json. Where the target lists its own approvers, add one of those names.";
    const lines: Notice["lines"] = waits ? [["Repository", name], ["Change", step.change], ["Commit", step.commit!], ["What happened", step.say], ["Who may say yes", who]] :
      [["Repository", name], ["Change", step.change], ["Who", step.by ?? "Loki"], ["What happened", step.say], ["Repair", name === step.repo ? repairSaid(db, org, `${step.repo}#${step.change}`) : "Not known here: repairs are recorded without the code host."]];
    const link = cleanLink(await needsYouLink(env).catch(() => null));
    const notice: Notice = { id, kind: "alarm", title: waits ? "A change waits for a yes" : part ? "A change could not be taken back whole" : "A change was taken back from production", link, lines: lines.map(([name, text]) => [name, clean(text)]) };
    await sendForQuestion(db, notice, { source_id: null, run_id: null, goal: null, work: null, session: null, trace_id: null }, orgKey || null, env);
  });
}

/** The likely cause only when one deployment with one change was named; anything less exact is "Not known". */
function causeLine(stored: string | null): string {
  try {
    const c = JSON.parse(stored ?? "null") as Cause | null;
    const one = c?.named_by === "deployment" && c.changes.length === 1 ? c.changes[0]! : null;
    return one ? [one.change, one.pr_url].filter(Boolean).join(" ") : "Not known";
  } catch { return "Not known"; }
}

/** Tells the chosen channels of each signed payment incident that is not recovered, once, and once more each time it came back. Behind the same Signals switch as
 *  every incident notice. No order reference and no amount is sent. */
async function tellPaymentIncidents(db: Db, env: NodeJS.ProcessEnv): Promise<void> {
  const sqlite = db.$client;
  if (!sqlite.query("select 1 from org_switches where name = 'signals' and state = 'on'").get()) return;
  const seen = new Set<string>();
  const folders = sqlite.query("select realpath from local_repos order by realpath").all() as { realpath: string }[];
  // side by side, as below: one silent channel does not hold up the next repository
  await Promise.all(folders.map(async ({ realpath }) => {
    try {
      const { key } = repoId(realpath);
      if (seen.has(key) || !key.startsWith("github.com/")) return;
      seen.add(key);
      const repo = key.slice("github.com/".length), org = assignedTenant(db, repo); // a lookup that fails sends nothing
      if (!switchOn(sqlite, org, "signals")) return;
      const orgKey = org || (ownerOrg(db) ?? "");
      await Promise.all(paymentIncidents(recordDir(key), key).filter((row) => !row.recovered_at).map((row) => {
        const id = `incident:payment:${row.id}:${row.returns ?? 0}`;
        return alone(`${orgKey}|${id}`, async () => {
          if (await toldOrTooSoon(db, orgKey, id)) return;
          const link = cleanLink(await needsYouLink(env).catch(() => null));
          const lines: Notice["lines"] = [["Repository", repo], ["Team", row.team], ["Installation", `${row.target} ${row.environment}`],
            ["Release", row.release], ["Detected", `${row.opened.slice(0, 19).replace("T", " ")} UTC`], ["Orders affected", String(row.orders.length)]];
          const notice: Notice = { id, kind: "alarm", title: row.returns ? "A payment problem came back after its fix" : "A payment does not match its order", link,
            lines: lines.map(([name, text]) => [name, redactSecrets(text).slice(0, 500)]) };
          await sendForQuestion(db, notice, { source_id: null, run_id: null, goal: null, work: null, session: null, trace_id: null }, orgKey || null, env);
        });
      }));
    } catch (e) {
      process.stderr.write(`loki-control: the payment incidents of ${realpath} could not be told: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }));
}

/** A change of an incident older than this is old news: no follow-up is sent for it. */
const FOLLOWUP_NEWS_MS = 86_400_000;
/** Tells the chosen channels of each incident that waits for a person, until one channel takes it, and once more each time it came back after its fix. A channel that took that
 *  notice is told once when the Hub no longer shows it so: reported or confirmed well, work started on it, or set aside. The title, the reason and every
 *  signal text of an incident come from outside and are not sent. A stop does not hold it back. */
export async function tellIncidents(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const sqlite = db.$client;
  // the time of the change itself, not updated_at, which every later signal of an incident moves
  const since = new Date(Date.now() - FOLLOWUP_NEWS_MS).toISOString();
  const rows = sqlite.query("select id, org_id, repo, cause, at, state, well_at, well_say, decided_at from proposals where kind = 'incident' and (state = 'proposed' or decided_at >= ? or well_at >= ?)")
    .all(since, since) as { id: string; org_id: string; repo: string | null; cause: string | null; at: string; state: string; well_at: string | null; well_say: string | null; decided_at: string | null }[];
  // side by side, so one silent channel does not hold up the next incident
  // payment incidents go beside them, and the pass ends only when every send has: the database is released after it
  const told = await Promise.allSettled([tellPaymentIncidents(db, env), ...rows.map(async (p) => {
    try {
      if (!switchOn(sqlite, p.org_id || null, "signals")) return;
      const orgKey = p.org_id || (ownerOrg(db) ?? "");
      const again = (sqlite.query("select count(*) n from actions where kind = 'proposal.again' and target = ? and org_id is ?").get(p.id, p.org_id || null) as { n: number }).n;
      const id = `incident:${p.id}:${again}`;
      await alone(`${orgKey}|${id}`, async () => {
        // a resolve is a row of its own and leaves the earlier one as it was (routes/signals.ts, wellOf)
        const rows = sqlite.query("select id, key, source, state, at, last_at from signals where proposal_id = ? and org_id = ? order by at").all(p.id, p.org_id) as { id: string; key: string | null; source: string; state: string | null; at: string; last_at: string | null }[];
        const firing = rows.filter((s) => s.state !== "resolved" && !rows.some((r) => r.state === "resolved" && r.key === s.key && r.source === s.source && r.at >= (s.last_at && s.last_at > s.at ? s.last_at : s.at)));
        const clean = (t: string): string => redactSecrets(t).slice(0, 500);
        const none = { source_id: null, run_id: null, goal: null, work: null, session: null, trace_id: null };
        // well: every signal resolved, or a person confirmed it after the newest one that still fires. One that arrived late stays open, as the Hub shows it (routes/signals.ts, wellOf)
        const late = (sqlite.query("select detail from actions where kind = 'proposal.late' and target = ? and org_id is ?").all(p.id, p.org_id || null) as { detail: string | null }[]).map((r) => r.detail ?? "");
        const well = p.well_at && p.well_say && ((rows.length > 0 && !firing.length) || (p.well_say.includes(" confirmed it is well at ") && firing.every((s) => (s.last_at && s.last_at > s.at ? s.last_at : s.at) <= p.well_at! && !late.some((d) => d.includes(JSON.stringify(s.id))))));
        const now = well ? p.well_say! : p.state === "accepted" ? "Work was started on it in the Hub. It is not yet reported well."
          : p.state === "rejected" ? "It was set aside in the Hub. It is not reported well." : null;
        if (now !== null) {
          if (!(((well ? p.well_at : p.decided_at) ?? "") >= since)) return;
          const told = sqlite.query("select 1 x from notice_record where org_id = ? and substr(question_key, 1, ?) = ? and outcome = 'delivered' limit 1").get(orgKey, id.length + 1, `${id}:`);
          const next = `incident-${well ? "well" : p.state}:${p.id}:${again}`;
          if (!told || await toldOrTooSoon(db, orgKey, next)) return;
          const link = cleanLink(await needsYouLink(env).catch(() => null));
          const lines: Notice["lines"] = [["Repository", p.repo ?? "Not known"], ["What happened", now]];
          await sendForQuestion(db, { id: next, kind: "alarm", title: well ? "Production is reported well again" : "A production problem was decided", link, lines: lines.map(([name, text]) => [name, clean(text)]) }, none, orgKey || null, env);
          return;
        }
        if (p.state !== "proposed" || (rows.length && !firing.length) || await toldOrTooSoon(db, orgKey, id)) return;
        const sources = [...new Set(firing.map((s) => s.source))];
        const lines: Notice["lines"] = [["Repository", p.repo ?? "Not known"], ["Signals", firing.length ? `${firing.length} from ${sources.join(", ")}` : "0"],
          ["First seen", `${(firing[0]?.at ?? p.at).slice(0, 16).replace("T", " ")} UTC`], ["Likely cause", causeLine(p.cause)]];
        const page = cleanLink(await needsYouLink(env).catch(() => null));
        // a link whose page part cleanLink would drop opens the front page, so Needs You without the id is sent instead
        const exact = page && cleanLink(`${page}?proposal=${encodeURIComponent(p.id)}`);
        const link = exact && new URL(exact).hash ? exact : page;
        const notice: Notice = { id, kind: "alarm", title: again ? "A problem came back after its fix" : "Production has a problem", link, lines: lines.map(([name, text]) => [name, clean(text)]) };
        await sendForQuestion(db, notice, none, orgKey || null, env);
      });
    } catch (e) {
      process.stderr.write(`loki-control: the notice for incident ${p.id} could not be sent: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  })]);
  const failed = told.find((t) => t.status === "rejected");
  if (failed) throw failed.reason;
}

export interface QuestionState { state: "waiting" | "answered" | "gone"; by: string | null; at: string | null; say: string }
/** What an older link to a question says now. Reads and changes nothing: an answer is given only on the answer route, by a signed-in person. */
export function questionState(db: Db, source: string, run: string): QuestionState {
  // an answer that stands is the answer, also while the run has not gone on with it yet
  if (askedOf(db, source, run) && !answerStands(db, source, run)) return { state: "waiting", by: null, at: null, say: "This run is waiting for an answer." };
  const rows = db.select().from(runAnswers).where(and(eq(runAnswers.sourceId, source), eq(runAnswers.runId, run), inArray(runAnswers.state, ["open", "chosen", "taken"]))).orderBy(desc(runAnswers.id)).all();
  const row = rows.find((r) => r.state === "chosen") ?? rows[0];
  if (!row) return { state: "gone", by: null, at: null, say: "This run no longer waits for an answer." };
  const by = row.state === "chosen" ? row.decidedBy ?? row.actor : row.actor, at = (row.state === "chosen" ? row.decidedAt : null) ?? row.createdAt;
  return { state: "answered", by, at, say: `This question was answered by ${by} on ${at.slice(0, 10)}.` };
}
