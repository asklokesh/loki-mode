// Settlement in plain words: what was expected and what the receiver reported for each order of a payment incident.
// Reads only. It sends no payment and writes nothing. Amounts come from the two private report files of the incident,
// and only when their bytes are the ones the latest signed report line names.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PaymentIncident } from "./after_ship.ts";
import { effectBytes, paymentIncidentScope, readShipJournal, type PaymentIncidentScope, type ReadLine } from "./ledger.ts";

export interface Money { amount_minor: number; currency: string }
export type OrderState = "settled" | "short" | "over" | "different_currency" | "different_event" | "different_result"
  | "pending" | "failed" | "unknown" | "duplicate" | "not_reported";
/** none: the report shows no second effect. shown: it shows more than one. unknown: it has no record of the order. */
export type SecondEffect = "none" | "shown" | "unknown";
export interface SettlementOrder {
  ref: string; state: OrderState; second_effect: SecondEffect;
  /** null: the report states no amount. Never zero. */
  expected: Money | null;
  /** One entry for each effect the receiver reported; null where that effect states no amount. */
  reported: (Money | null)[];
  shortfall: Money | null;
}
export type Settlement = { read: true; observed_at: string; orders: SettlementOrder[] } | { read: false; why: string };

type Row = { id?: unknown; status?: unknown; event_id?: unknown; currency?: unknown; amount_minor?: unknown; outcome_sha256?: unknown };
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hash = (value: unknown) => sha256(JSON.stringify(value));
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const money = (r: Row): Money | null => typeof r.currency === "string" && /^[A-Z]{3}$/.test(r.currency) &&
  Number.isSafeInteger(r.amount_minor) && (r.amount_minor as number) >= 0
  ? { amount_minor: r.amount_minor as number, currency: r.currency } : null;

function rows(bytes: Buffer): Row[] {
  const list = (JSON.parse(bytes.toString("utf8")) as { operations?: unknown }).operations;
  if (!Array.isArray(list) || !list.every(r => !!r && typeof r === "object")) throw new Error("no operations");
  return list as Row[];
}

function judge(ref: string, sent: Row, got: Row[]): SettlementOrder {
  const expected = money(sent), reported = got.map(money);
  const second_effect: SecondEffect = !got.length ? "unknown" : got.length > 1 ? "shown" : "none";
  const one = got[0], paid = reported[0] ?? null;
  const differs = (a: unknown, b: unknown) => a !== undefined && b !== undefined && a !== b;
  const state: OrderState = !one ? "not_reported" : got.length > 1 ? "duplicate"
    : one.status === "pending" || one.status === "failed" ? one.status
    : one.status !== "settled" ? "unknown"
    : expected && paid && paid.currency !== expected.currency ? "different_currency"
    : expected && paid && paid.amount_minor < expected.amount_minor ? "short"
    : expected && paid && paid.amount_minor > expected.amount_minor ? "over"
    : differs(sent.event_id, one.event_id) ? "different_event"
    : differs(sent.outcome_sha256, one.outcome_sha256) ? "different_result"
    : "settled";
  const shortfall = state === "short" ? { amount_minor: expected!.amount_minor - paid!.amount_minor, currency: expected!.currency } : null;
  return { ref, state, second_effect, expected, reported, shortfall };
}

/** The orders of one incident the caller was already allowed to read. The incident names the record and the orders. */
export function paymentSettlement(recordDir: string, repoKey: string, incident: PaymentIncident, scope?: PaymentIncidentScope): Settlement {
  const no = (why: string): Settlement => ({ read: false, why });
  const journal = readShipJournal(recordDir);
  if (!journal.complete) return no("The signed record could not be confirmed.");
  const reports = journal.lines.filter((l: ReadLine) => l.kind === "journey" && l.by === null && l.data.act === "reported" &&
    (scope ? isDeepStrictEqual(paymentIncidentScope(l.data.incident_scope), scope) : l.data.incident_scope === undefined));
  const key = scope ? JSON.stringify([scope.host, scope.repo, scope.enrollment_id]) : repoKey;
  const found = reports.find(l => l.data.payment_failure && digest(l.data.boundary_sha256) &&
    hash(["payment-reconciliation", key, l.data.boundary_sha256]) === incident.id);
  if (!found) return no("The signed record does not name the reports of this incident.");
  const boundary = found.data.boundary_sha256 as string;
  const latest = reports.findLast(l => l.data.boundary_sha256 === boundary)!;
  try {
    const file = (role: string, limit: number) => effectBytes(recordDir, `journeys/reports/${boundary}.${role}.json`, limit);
    const sender = file("sender", 65536), receiver = file("receiver", 131072);
    if (hash(["operation_pair", sha256(sender), sha256(receiver)]) !== latest.data.sha256)
      return no("The report files on this computer are not the ones the latest signed record names.");
    const got = rows(receiver);
    const byRef = new Map(rows(sender).filter(r => digest(r.id)).map(r => [hash(["payment-order", boundary, r.id]), r]));
    const orders: SettlementOrder[] = [];
    for (const ref of incident.orders) {
      const sent = byRef.get(ref);
      if (!sent) return no("The latest reports do not list every order of this incident.");
      orders.push(judge(ref, sent, got.filter(r => r.id === sent.id)));
    }
    return { read: true, observed_at: String(latest.data.observed_at), orders };
  } catch {
    return no("The two reports of this incident could not be read on this computer.");
  }
}

export function moneyWords(m: Money): string {
  let places: number;
  try { places = new Intl.NumberFormat("en", { style: "currency", currency: m.currency }).resolvedOptions().maximumFractionDigits ?? 2; }
  catch { return `${m.amount_minor} minor units of ${m.currency}`; }
  const text = String(m.amount_minor).padStart(places + 1, "0");
  return `${places ? `${text.slice(0, -places)}.${text.slice(-places)}` : text} ${m.currency}`;
}

/** What happened to the order, with no amount and no payment field. */
export function caseWords(o: SettlementOrder): string {
  switch (o.state) {
    case "settled": return "The receiver reports this order as settled, matching what was expected.";
    case "short": case "over": case "different_currency": case "different_event": case "different_result":
      return "The result the receiver reports for this order does not match what was expected.";
    case "pending": return "The receiver reports this order as still pending.";
    case "failed": return "The receiver reports this order as failed.";
    case "unknown": return "The receiver reports the result of this order as unknown.";
    case "duplicate": return "The receiver reports this order more than once.";
    case "not_reported": return "The receiver report has no record of this order.";
  }
}

export function secondEffectWords(o: SettlementOrder): string {
  if (o.second_effect === "shown") return `A second effect was sent: the receiver report shows ${o.reported.length} effects for this order.`;
  if (o.second_effect === "none") return "The receiver report shows no second effect for this order.";
  return "Whether any effect was sent is unknown.";
}

export function checkingWords(o: SettlementOrder, recovered: boolean): string {
  if (recovered) return "Nothing more. A signed record confirms recovery.";
  if (o.state === "settled") return "Recovery is not confirmed. It needs the customer checks of both services to pass on a report that shows every order settled.";
  return "Recovery needs a newer signed report from both services that shows this order settled once, then the customer checks of both.";
}

/** The sentence with the amounts, for a reader who may see them. */
export function amountWords(o: SettlementOrder): string {
  const expected = o.expected ? `${moneyWords(o.expected)} was expected.` : "The report states no expected amount.";
  const said = o.reported.map(m => m ? moneyWords(m) : "no amount").join(" and ");
  if (o.state === "short") return `${expected} ${said} was reported, ${moneyWords(o.shortfall!)} short.`;
  const reported = o.reported.some(m => m) ? `${said} was reported.` : "The report confirms no amount.";
  return `${expected} ${reported} ${caseWords(o)}`;
}
