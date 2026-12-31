// The service record: each deploy target with its owner, budget and cost, availability target, recovery plan and review date. A missing part says missing.
// New file: no existing component owns who answers for a running service. Every value is the server's (GET /v1/ship/services); the policy file is where it is changed.
import { useCallback, useEffect, useState } from "react";
import { get, HttpError } from "../api";
import { Button } from "./Controls";
import { StateWord } from "./LabelWord";
import { Empty, ErrorNote, FactList, Loading, Note, NotAllowed } from "./Status";

// The shape of the answer (server/service_record.ts). Declared here: a screen does not import server files.
interface LastReading { name: string; unit: string | null; value: number | null; at: string | null; state: string; answered?: boolean; previous: { at: string; value: number | null } | null }
interface ServiceRow {
  /** absent on an older server */ numbers?: LastReading[]; availability?: LastReading | null;
  repo: string; service: string; owner: string | null; missing: string[];
  recovery: { plan: string; exercised_at: string | null } | null;
  review_at: string | null; review: "due" | "later" | "missing" | "unreadable";
  availability_target: number | null;
  budget: { amount: number; currency: string; period: string | null; over: boolean | null; cost: { state: "read" | "not_read" | "no_source"; value: number | null; at: string | null; source: string | null } } | null;
}
interface ServiceRecordAnswer { services: ServiceRow[]; unread: string[] }

const MISSING = "missing";

function cost(b: NonNullable<ServiceRow["budget"]>): string {
  const c = b.cost;
  if (c.state === "no_source") return "unknown, no cost source is named";
  if (c.value === null) return `unknown, ${c.source} gave no number`;
  return `${c.value} ${b.currency}, read from ${c.source} at ${c.at}${b.over ? ", above the budget" : ""}`;
}

/** One kept reading in words. A number nobody read says unknown, never 0. */
function lastRead(r: LastReading): string {
  if (r.state === "not read yet") return "not read yet";
  const shown = (v: number | null): string => (v === null ? "unknown" : `${v}${r.unit ? ` ${r.unit}` : ""}`);
  const now = r.answered === undefined ? `${shown(r.value)}${r.value === null ? "" : `, ${r.state}`}` : `unknown, one health sample ${r.answered ? "answered" : "did not answer"}`;
  return `${now}${r.at ? `, read ${r.at}` : ""}${r.previous ? `; before that ${shown(r.previous.value)} at ${r.previous.at}` : ""}`;
}

function Service({ r }: { r: ServiceRow }) {
  const look = r.missing.length > 0 || r.review === "due" || r.budget?.over === true;
  const word = r.review === "due" ? "Review due" : r.budget?.over ? "Above budget" : r.missing.length ? "Incomplete" : "Recorded";
  return (
    <div role="listitem" className="lk-sect">
      <div className="lk-line"><StateWord word={word} weight={look ? "look" : undefined} /><span className="lk-cut">{r.service} in {r.repo}</span></div>
      <FactList items={[
        ["Owner", r.owner ?? MISSING],
        ["Operating budget", r.budget ? `${r.budget.amount} ${r.budget.currency}${r.budget.period ? ` per ${r.budget.period}` : ""}` : MISSING],
        ["Cost", r.budget ? cost(r.budget) : "unknown, no cost source is named"],
        ["Availability target", r.availability_target === null ? MISSING : `${Number((r.availability_target * 100).toFixed(4))} percent`],
        ...(r.availability ? [["Availability last read", lastRead(r.availability)] as [string, string]] : []),
        ...(r.numbers ?? []).map((n): [string, string] => [n.name, lastRead(n)]),
        ["Recovery plan", r.recovery?.plan ?? MISSING],
        ["Recovery last exercised", r.recovery?.exercised_at ?? MISSING],
        ["Review date", r.review === "missing" ? MISSING : r.review === "unreadable" ? `${r.review_at} is not a date` : r.review === "due" ? `${r.review_at}, due` : r.review_at],
      ]} />
    </div>
  );
}

export function ServiceRecord() {
  const [a, setA] = useState<ServiceRecordAnswer | null>(null);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const load = useCallback(() => {
    setError(null);
    get<ServiceRecordAnswer>("/v1/ship/services").then(setA, (e: unknown) =>
      setError({ status: e instanceof HttpError ? e.status : 0, message: e instanceof Error ? e.message : String(e) }));
  }, []);
  useEffect(load, [load]);
  return (
    <section className="lk-sect" aria-label="Services">
      <h2>Services</h2>
      {error ? (error.status === 403 ? <NotAllowed>Your sign-in may not read the service record.</NotAllowed>
        : <ErrorNote what="The service record was not read." details={error.message} action={<Button small onClick={load}>Try again</Button>} />)
        : !a ? <Loading what="services" />
        : <>
          {a.unread.length ? <Note>The policy file could not be read in {a.unread.join(", ")}, so the services there are unknown.</Note> : null}
          {a.services.length ? <div role="list">{a.services.map((r) => <Service key={`${r.repo}:${r.service}`} r={r} />)}</div>
            : a.unread.length ? null : <Empty small title="No deploy target is declared in the repositories you can see." />}
        </>}
    </section>
  );
}
