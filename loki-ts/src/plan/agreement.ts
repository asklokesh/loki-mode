// The agreement one start is made under, whichever way it was started, and the one place that asks a person to approve it before anything is paid for. The types
// and their shape check live in plan/record.ts.
import { isDeepStrictEqual } from "node:util";
import { issueAcceptance } from "../util/intent_card.ts";
import { redactSecrets } from "../util/redact.ts";
import { actorOf } from "../util/run_identity.ts";
import { agreementOwner, agreementTerms, programKey, type Agreement, type AgreementTerms, type StartRoute } from "./record.ts";

/** How a start reached this process. A Hub goal request or a hub: starter is the Hub; a queue item or a job is the queue, unless the starter named a web call. */
export function startRoute(env: NodeJS.ProcessEnv, hubGoal = false): StartRoute {
  const by = env.LOKI_STARTED_BY ?? "";
  if (hubGoal || by.startsWith("hub:") || env.LOKI_HUB_GOAL_REQUEST !== undefined) return "hub";
  if (env.LOKI_START_ROUTE === "webhook") return "webhook";
  return /^(queue|job):/.test(by) ? "queue" : "terminal";
}

/** The fields a goal states itself, one "Name: value" line each. The words are data: they fill the agreement and decide nothing. A field stated more than once
 *  keeps every value, a deadline nobody can read is kept as unread words, and a fact stated two ways is named as disputed. */
type Stated = AgreementTerms & { deadline_unread?: string; disputed?: string[] };
function statedTerms(goal: string): Stated {
  const said = new Map<string, Map<string, string>>(); // per name, each value once however it is capitalised or punctuated
  let fenced = false;
  for (const line of goal.split("\n")) { // a line of a code block is an example, not a term
    if (/^\s*(`{3,}[^`]*$|~~~)/.test(line)) { fenced = !fenced; continue; } // ```words``` on one line opens nothing
    if (fenced || /^( {4}|\t)/.test(line)) continue;
    const m = /^(owner|baseline|deadline|customers|constraints?|exceptions?|reversal|rollback):[ \t]*(\S.*)$/i.exec(line.trim());
    if (!m) continue;
    const word = m[1]!.toLowerCase(), name = word === "rollback" ? "reversal" : word === "constraint" || word === "exception" ? `${word}s` : word;
    const value = redactSecrets(m[2]!.trim()), key = value.toLowerCase().replace(/[.,;:]+$/, ""), seen = said.get(name) ?? new Map<string, string>();
    said.set(name, seen.has(key) ? seen : seen.set(key, value));
  }
  const t: Stated = {};
  for (const [name, values] of said) {
    const all = [...values.values()], joined = all.join("; ");
    if (all.length > 1 && /^(owner|baseline|deadline|reversal)$/.test(name)) (t.disputed ??= []).push(`${name}: the goal says ${all.map((v) => `"${plain(v)}"`).join(" and also ")}`);
    if (name === "constraints" || name === "exceptions") t[name] = all;
    else if (name === "customers") { const each = [...new Set(all.flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean))]; if (each.length) t.customers = each; }
    else if (name === "deadline") { if (agreementTerms({ deadline: joined })) t.deadline = joined; else t.deadline_unread = joined; }
    else if (name === "owner" || name === "baseline" || name === "reversal") t[name] = joined;
  }
  return t;
}

/** The agreement for one goal. `terms` (a signed success agreement's) win over what the goal states. A field nobody gave stays absent; the reversal says "none
 *  known". A condition has no deadline, period or data source unless one was given, so it cannot be read as met. */
export function makeAgreement(o: { goal: string; terms?: AgreementTerms; requester?: string | null; limits?: string[] }): Agreement {
  const goal = o.goal.trim(), said = statedTerms(goal), t: Stated & { limits?: string[] } = { ...said, ...o.terms };
  const over = overridden(said, o.terms);
  if (over.length) t.disputed = [...(said.disputed ?? []), ...over];
  if (o.limits) t.limits = o.limits;
  if (t.deadline !== undefined) delete t.deadline_unread;
  const requester = o.terms?.requester ?? redactSecrets((o.requester ?? "").trim());
  if (requester) t.requester = requester;
  if (!t.conditions) {
    const lines = issueAcceptance(goal).map((l) => redactSecrets(l).trim()).filter(Boolean);
    if (lines.length) t.conditions = lines.map((text, i) => ({ id: `C${i + 1}`, text }));
  }
  t.reversal ??= "none known";
  return { ...t, goal_sha256: programKey(goal) };
}

/** The facts the signed success agreement states differently from the goal's words. */
const overridden = (said: AgreementTerms, signed?: AgreementTerms, before = "the goal says"): string[] => (["owner", "baseline", "deadline", "reversal"] as const).flatMap((k) =>
  said[k] !== undefined && signed?.[k] !== undefined && said[k] !== signed[k] && said[k] !== "none known" ? [`${k}: ${before} "${plain(said[k]!)}"; the signed success agreement says "${plain(signed[k]!)}", and that is used`] : []);

/** The limits of one start, in words. 0 or no number is no limit. */
export const limitWords = (usd: number, seconds?: number): string[] => [usd > 0 ? `spend at most $${usd.toFixed(2)}` : "no spend limit set",
  ...(seconds === undefined ? [] : [Number.isFinite(seconds) ? `time at most ${seconds} seconds` : "no time limit set"])];

const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
const span = (s: number | undefined): string => (s === undefined ? "not given" : `${s} seconds`);

export function agreementText(a: Agreement): string {
  const one = (v: string | null | undefined): string => (v ? plain(v) : "not given");
  const many = (v: string[] | undefined): string => (v === undefined ? "not given" : v.length ? v.map(plain).join("; ") : "none");
  return ["Agreement",
    `  requester: ${one(a.requester)}`, `  owner: ${one(agreementOwner(a))}`, `  affected customers: ${many(a.customers)}`, `  baseline: ${one(a.baseline)}`, `  deadline: ${a.deadline === undefined && a.deadline_unread ? `not read: "${plain(a.deadline_unread)}"` : one(a.deadline)}`,
    `  constraints: ${many(a.constraints)}`, `  exceptions: ${many(a.exceptions)}`, `  safe reversal: ${one(a.reversal)}`,
    ...(a.limits ? [`  limits: ${many(a.limits)}`] : []), ...(a.disputed ?? []).map((d) => `  disputed: ${plain(d)}`),
    a.conditions?.length ? "  conditions:" : "  conditions: not given",
    ...(a.conditions ?? []).map((c) => `    ${plain(c.id)}: ${plain(c.text)} (per-case deadline: ${span(c.case_deadline_s)}; observation period: ${span(c.observe_s)}; data source: ${one(c.source)})`),
  ].join("\n");
}

/** The request states a term that is more than the work itself. A single run without one starts with no question. */
export const statesTerms = (a: Agreement): boolean =>
  !!(a.deadline || a.deadline_unread || a.baseline || a.constraints?.length || a.exceptions?.length || a.customers?.length || a.disputed?.length);

/** What a pull request says of the agreement: what was stated, the limits and the disputes. Nothing when the request stated no term. The requester is left
 *  out (it can be a checkout's own user name), and the conditions are the pull request's acceptance lines. */
export function agreementPrLines(a: Agreement): string[] {
  if (!statesTerms(a) && !a.owner) return [];
  const list = (v: string[] | undefined): string | undefined => (v?.length ? v.join("; ") : undefined);
  const rows: [string, string | undefined][] = [["Owner", a.owner], ["Affected customers", list(a.customers)], ["Baseline", a.baseline],
    ["Deadline", a.deadline ?? (a.deadline_unread ? `not read: "${a.deadline_unread}"` : undefined)], ["Constraints", list(a.constraints)], ["Exceptions", list(a.exceptions)],
    ["Safe reversal", a.reversal], ["Limits when agreed", list(a.limits)], ...(a.disputed ?? []).map((d): [string, string] => ["Disputed", d])];
  return [...rows.flatMap(([k, v]) => (v ? [`${k}: ${plain(v)}`] : [])), a.approval?.state === "approved" ? "A person approved this agreement." : "No person approved this agreement."];
}

/** The person at this terminal, or null when nobody is there. An answer of null means the input ended first. */
export function terminalAsk(env: NodeJS.ProcessEnv): ((text: string) => Promise<string | null>) | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY || env.LOKI_NONINTERACTIVE || env.LOKI_E10_INTAKE_ASK === "0" || env.LOKI_E10_ASSUME === "1") return null;
  return async (text) => {
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((res) => { rl.once("close", () => res(null)); rl.question(text, (a) => { res(a); rl.close(); }); });
  };
}

/** Who asked for this start: the one the caller knows, else the named actor (not for a web call), else the Hub user or, at a terminal, whoever this checkout names. Never the machine
 *  that runs queued work. */
export function requesterOf(env: NodeJS.ProcessEnv, repoDir: string, route: StartRoute, known?: string): string | null {
  const by = env.LOKI_STARTED_BY ?? "";
  return known || (route === "webhook" ? "" : env.LOKI_ACTOR?.trim()) || (by.startsWith("hub:") ? by.slice(4) : "") || (route === "terminal" ? actorOf(repoDir, null, env).who : null);
}

/** The one place that asks. A person is present only for a start at a terminal that is not a part of a larger run; every other start is recorded as not approved
 *  by a person and goes on without a wait or a line of output. An earlier approval of the same words stands. Null: the person did not approve. */
export async function approveStart(a: Agreement, o: { env: NodeJS.ProcessEnv; route: StartRoute; ask: ((text: string) => Promise<string | null>) | null; out: (s: string) => void; prior?: Agreement }): Promise<Agreement | null> {
  // the limits are those of this start, not part of what was agreed: a new cap, or a record made before limits were kept, asks nobody again
  const terms = ({ approval: _, limits: __, ...rest }: Agreement): Omit<Agreement, "approval" | "limits"> => rest;
  const prior = o.prior && isDeepStrictEqual(terms(o.prior), terms(a)) ? o.prior : undefined;
  if (prior?.approval?.state === "approved") return prior;
  const under = (state: "approved" | "not_approved_by_person"): Agreement => ({ ...a, approval: { state, via: o.route, at: new Date().toISOString() } });
  const part = !!(o.env.LOKI_UNIT_ID || o.env.LOKI_SPLIT_PART || o.env.LOKI_MILESTONE);
  if (o.route !== "terminal" || part || !o.ask) {
    if (!prior && a.deadline_unread) o.out(`loki: the agreement's deadline was not read: "${plain(a.deadline_unread)}". No deadline is watched; write it as YYYY-MM-DD.\n`);
    return prior?.approval ? prior : under("not_approved_by_person");
  }
  o.out(`\n${agreementText(a)}\n\n`);
  const reply = await o.ask("Enter to approve this agreement and start. Type stop to stop. To change it, stop, edit the goal (a line such as \"Owner: name\" or \"Deadline: 2027-01-31\") and start again.\n> ");
  return reply !== null && /^(|y|yes|go|approve)$/i.test(reply.trim()) ? under("approved") : null;
}

/** The agreement after its goal lines changed or signed terms arrived (signed terms win). A person approved other words, so it is not approved by a person. */
export function amended(a: Agreement, lines: readonly { id: string; text: string }[] | null, signed?: AgreementTerms): Agreement {
  const next: Agreement = { ...a, ...(lines ? { conditions: lines.map((l) => ({ id: l.id, text: redactSecrets(l.text) })) } : {}), ...signed };
  const over = overridden(a, signed, "it was").filter((d) => !a.disputed?.includes(d));
  if (over.length) next.disputed = [...(a.disputed ?? []), ...over];
  if (next.deadline !== undefined) delete next.deadline_unread;
  if (isDeepStrictEqual(next, a)) return a;
  return a.approval ? { ...next, approval: { state: "not_approved_by_person", via: a.approval.via, at: new Date().toISOString() } } : next;
}

/** A Hub plan approval covers the plan, which holds the agreement's lines, and its success agreement. */
export const hubApproved = (a: Agreement): Agreement =>
  a.approval?.state === "approved" ? a : { ...a, approval: { state: "approved", via: "hub", at: new Date().toISOString() } };
