// The agreement a goal was started under, as the goal read sends it. What was not given says so; a condition nobody has read is unknown.
import { agreementOwner, conditionState, NOT_GIVEN, spanWords, standingOf, type Agreement, type AgreementCondition, type Readings } from "../../../../../loki-ts/src/plan/agreement_standing";
import { FactList, Note } from "./Status";

const VIA = { terminal: "the terminal", queue: "the queue", webhook: "a webhook", hub: "the Hub" } as const;
const STATE = { met: "Met", missed: "Missed", unknown: "Unknown" } as const;
const many = (v: string[] | undefined): string => (v?.length ? v.join("; ") : NOT_GIVEN);

function conditionFacts(c: AgreementCondition): string {
  return [
    `time for each case: ${c.case_deadline_s === undefined ? NOT_GIVEN : spanWords(c.case_deadline_s)}`,
    `watched for: ${c.observe_s === undefined ? NOT_GIVEN : spanWords(c.observe_s)}`,
    `read from: ${c.source ?? NOT_GIVEN}`,
  ].join(", ");
}

export function GoalAgreement({ agreement, status, now, readings }: {
  agreement?: Agreement | null; /** what the server could say: recorded, none, or unavailable; absent on an older server */ status?: "recorded" | "none" | "unavailable"; now: number; readings?: Readings;
}) {
  const shown = status === "recorded" ? agreement : null;
  const standing = shown ? standingOf(shown, now, readings) : null;
  const approval = shown?.approval;
  return (
    <section className="lk-sect" id="goal-agreement" aria-label="Agreement" data-testid="goal-agreement">
      <h2 className="lk-name">Agreement</h2>
      {!shown || !standing ? <p className="lk-f2">{status === "none" ? "No agreement is recorded for this goal." : "The agreement is not available."}</p> : <>
        {standing.state === "passed" || standing.state === "at_risk" ? <Note tone="bad">{standing.state === "passed" ? "Deadline passed." : "Deadline at risk."} {standing.reason}</Note>
          : <p role="status">{standing.state === "met" ? "Met." : "Not known."} {standing.reason}</p>}
        <FactList items={[
          ["Approval", !approval ? NOT_GIVEN : `${approval.state === "approved" ? "Approved" : "Not approved by a person"}, started from ${VIA[approval.via]}`],
          ["Asked by", shown.requester ?? NOT_GIVEN],
          ["Owner", agreementOwner(shown) ?? NOT_GIVEN],
          ["Customers affected", many(shown.customers)],
          ["Starting point", shown.baseline ?? NOT_GIVEN],
          ["Deadline", shown.deadline ?? (shown.deadline_unread ? `not read: "${shown.deadline_unread}"` : NOT_GIVEN)],
          ["Constraints", many(shown.constraints)],
          ["Exceptions", many(shown.exceptions)],
          ["How to undo it", shown.reversal ?? NOT_GIVEN],
          ...(shown.conditions?.length ? [] : [["Conditions", NOT_GIVEN] as [string, string]]),
        ]} />
        {shown.conditions?.length ? <ul className="lk-left" aria-label="Conditions">
          {shown.conditions.map((c) => (
            <li key={c.id}>
              <span className="lk-f3 lk-sm">{STATE[conditionState(c, readings?.[c.id])]}</span>
              <div className="lk-long">{c.text}<span className="lk-f3 lk-sm"> ({conditionFacts(c)})</span></div>
              <span />
            </li>
          ))}
        </ul> : null}
      </>}
    </section>
  );
}
