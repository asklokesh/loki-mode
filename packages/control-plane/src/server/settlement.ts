// The settlement answer of one payment incident. The route has already allowed the incident read; this only chooses
// what that reader is given. A case view carries no amount, currency or payment field: it is built field by field.
import type { PaymentIncident } from "../../../../loki-ts/src/ship/after_ship.ts";
import type { PaymentIncidentScope } from "../../../../loki-ts/src/ship/ledger.ts";
import { amountWords, caseWords, checkingWords, paymentSettlement, secondEffectWords } from "../../../../loki-ts/src/ship/settlement.ts";

export function settlementAnswer(o: { recordDir: string; repoKey: string; incident: PaymentIncident; scope?: PaymentIncidentScope;
  /** true only for a reader with a right beyond the incident read */ amounts: boolean; /** the reader asked for the case view */ caseOnly: boolean }) {
  const s = paymentSettlement(o.recordDir, o.repoKey, o.incident, o.scope);
  const amounts = o.amounts && !o.caseOnly;
  const head = { incident: o.incident.id, view: amounts ? "amounts" as const : "case" as const, may_read_amounts: o.amounts,
    recovered_at: o.incident.recovered_at ?? null };
  if (!s.read) return { ...head, read: false as const, why: s.why, observed_at: null, orders: [] };
  return { ...head, read: true as const, why: null, observed_at: s.observed_at, orders: s.orders.map(row => ({
    ref: row.ref,
    say: amounts ? amountWords(row) : caseWords(row),
    checking: checkingWords(row, !!o.incident.recovered_at),
    second: secondEffectWords(row),
    second_effect: row.second_effect,
    ...(amounts ? { state: row.state, expected: row.expected, reported: row.reported, shortfall: row.shortfall } : {}),
  })) };
}
