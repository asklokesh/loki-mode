// New file: WorkDetail.tsx is a page; this section is a part of its own, as KnowledgeFolder.tsx is.
// How Loki read the request, one line each, with one press to correct a line. The press sends one sentence through the steer route
// (routes/steer.ts). It starts no work and changes no label, hold or setting. Under it, what the change reaches (server runs.ts reachView).
import { useRef, useState, type ReactNode } from "react";
import { HttpError, notServed, postSteer } from "../api";
import { Button, Fold } from "./Controls";
import { ListRow, ListRows } from "./Table";
import { Section } from "./WorkDetail";

/** The head of each of Loki's own fixed reading sentences (loki-ts/src/util/intent_card.ts readingLines), and what a person says when it is wrong. */
const CORRECTIONS: readonly (readonly [string, string])[] = [
  ["A changelog line: not wanted", "A changelog line is wanted."],
  ["A changelog line: wanted", "No changelog line is wanted."],
  ["Every place is meant", "Only the place the request names is meant, not every place."],
  ["Formatting changes were asked for", "Formatting changes were not asked for."],
  ["Lint changes were asked for", "Lint changes were not asked for."],
  ["The issue offers", "The request prefers none of the ways it offers."],
];

/** A line with no known head is quoted back, so a change of wording never breaks the press. */
export const correctionFor = (line: string): string => CORRECTIONS.find(([head]) => line.startsWith(head))?.[1] ?? `Loki read the request as: "${line}" That is not what I meant.`;

type Said = { t: string; bad: boolean };

export interface ReachDependent { id: string; via: string; file: string; line: number | null; certain: boolean }
export interface ReachUnread { kind: string; file: string; line: number | null; why: string }
export interface ReachUnit { system: string; id: string; kind: string; file: string; line: number | null; change: string; dependents: ReachDependent[]; more: number }
/** server runs.ts reachView: what the run read after the build, or only the plan stage's counts from before it. */
export type Reach =
  | { before_build: { systems: number | null; touched: number | null; dependents: number | null; unread: number | null } }
  | {
    systems: string[] | null; counts: { units: number | null; dependents: number | null; unread: number | null; elsewhere: number | null };
    needs_yes: { why: string; what: string; detail: string }[]; unread: ReachUnread[]; elsewhere: ReachUnread[];
    removed: string[]; units: ReachUnit[]; left_out: number;
  };

const NEEDS_YES: Record<string, string> = {
  shared: "Used by others: a person agrees to the list",
  access: "Changes who may do what",
  job: "A job definition changed. Loki starts, reorders or reruns no job",
  not_read: "Not read, so what depends on it is unknown",
  removed: "Removed: what used it was not read",
  other_language: "Looks like a rewrite in another language",
};

const known = (v: number | null): string => (v === null ? "unknown" : String(v));
const at = (file: string, line: number | null): string => (line === null ? file : `${file}:${line}`);
const words = (...parts: string[]): string => parts.filter(Boolean).join(", ");

/** A fold under a row or a list; open: it starts open. */
function Folded({ label, count, open: start = false, children }: { label: string; count: number; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(start);
  return <div><Fold label={label} count={count} open={open} onToggle={() => setOpen((o) => !o)} />{open ? children : null}</div>;
}

function ReachSection({ reach }: { reach: Reach }) {
  const title = "What this change reaches";
  if ("before_build" in reach) {
    const c = reach.before_build;
    return (
      <Section title={title}>
        <p className="lk-f2">Systems: {known(c.systems)}. Touched: {known(c.touched)}. Dependents: {known(c.dependents)}. Not read: {known(c.unread)}. These counts were read before the build.</p>
      </Section>
    );
  }
  if (reach.systems && !reach.systems.length) return null;
  const elsewhere = Math.max(reach.counts.elsewhere ?? 0, reach.elsewhere.length);
  const notRead = (label: string, rows: readonly ReachUnread[]) => <ListRows label={label}>{rows.map((r, i) => <ListRow key={i} title={at(r.file, r.line)} facts={words(r.kind, r.why)} />)}</ListRows>;
  return (
    <Section title={title}>
      {reach.systems === null ? <p className="lk-f2">{reach.needs_yes.length ? "What this change reaches is unknown." : "The readers stopped, so what this change reaches is unknown."}</p> : null}
      <p className="lk-f2">Units: {known(reach.counts.units)}. Dependents: {known(reach.counts.dependents)}. Not read: {known(reach.counts.unread)}.</p>
      {reach.needs_yes.length ? (
        <>
          <h3>Needs a person's yes</h3>
          <ListRows label="Needs a person's yes">
            {reach.needs_yes.map((r, i) => <ListRow key={i} title={Object.hasOwn(NEEDS_YES, r.why) ? NEEDS_YES[r.why]! : r.why} facts={words(r.what, r.detail)} />)}
          </ListRows>
        </>
      ) : null}
      {reach.units.length ? (
        <ListRows label="Units this change touches">
          {reach.units.map((u, i) => (
            <div key={i}>
              <ListRow title={u.id} facts={words(u.system, u.kind, at(u.file, u.line), u.change)} />
              {u.dependents.length || u.more ? (
                <Folded label="Dependents" count={u.dependents.length + u.more}>
                  {u.dependents.map((x, j) => <ListRow key={j} title={x.id} facts={words(x.via, at(x.file, x.line), x.certain ? "" : "not certain")} />)}
                  {u.more ? <p className="lk-f3">and {u.more} more</p> : null}
                </Folded>
              ) : null}
            </div>
          ))}
        </ListRows>
      ) : null}
      {reach.removed.length ? (
        <Folded label="Removed" count={reach.removed.length}>
          <ListRows label="Removed">{reach.removed.map((r, i) => <ListRow key={i} title={r} />)}</ListRows>
        </Folded>
      ) : null}
      {reach.unread.length ? (
        <Folded label="Not read" count={reach.unread.length} open>
          {notRead("Not read", reach.unread)}
        </Folded>
      ) : null}
      {elsewhere ? (
        <Folded label="Not read in unchanged files" count={elsewhere} open>
          <p className="lk-f3">These were not read, so a use in them is not shown.</p>
          {notRead("Not read in unchanged files", reach.elsewhere)}
          {elsewhere > reach.elsewhere.length ? <p className="lk-f3">and {elsewhere - reach.elsewhere.length} more</p> : null}
        </Folded>
      ) : null}
      {reach.left_out > 0 ? <p className="lk-f3">{reach.left_out} rows not shown</p> : null}
    </Section>
  );
}

export interface TaskReadingViewProps { lines: readonly string[]; reach?: Reach; busy: number | null; said: Record<number, Said>; onPress?: (i: number) => void }

export function TaskReadingView({ lines, reach, busy, said, onPress }: TaskReadingViewProps) {
  return (
    <>
      {lines.length ? (
        <Section title="How Loki read it">
          <p className="lk-sr" role="status">{Object.values(said).map((x) => x.t).join(" ")}</p>
          <p className="lk-f2">This is how Loki read the request before it built.{onPress ? " Say so when a line is wrong." : ""}</p>
          <ListRows label="How Loki read it">
            {lines.map((line, i) => (
              <ListRow key={i} title={line} facts={said[i]?.t}
                right={onPress && (!said[i] || said[i].bad) ? <Button small kind="plain" busy={busy === i} disabled={busy !== null} onClick={() => onPress(i)}>Not what I meant</Button> : undefined} />
            ))}
          </ListRows>
        </Section>
      ) : null}
      {reach ? <ReachSection reach={reach} /> : null}
    </>
  );
}

/** FNV-1a as 8 hex: the same line pressed twice carries the same request_id, so the server answers what the first press did. */
const hash = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
};

const sentFor = (status: string): string =>
  status === "kept" ? "Corrected for the next run. It is kept below under Kept for the next change and starts when you press Make this change."
    : status === "started" ? "This was already started as the next change."
    : "Sent to this run. It reads this before its next plan or build session.";

const failedFor = (e: unknown, sentence: string): string =>
  notServed(e) ? "This Hub does not take corrections from this address."
    : e instanceof HttpError && e.code === "run_not_running" ? `This run has ended, so nothing was kept. Start the work again with this sentence in the request: "${sentence}"`
    : e instanceof Error ? e.message : String(e);

/** running: only a run that still works can take a correction, so an ended one shows its lines and no button. */
export function TaskReading(props: Parameters<typeof ScopedTaskReading>[0]) {
  return <ScopedTaskReading key={JSON.stringify([props.source, props.run, props.reading?.lines ?? []])} {...props} />;
}

function ScopedTaskReading({ source, run, reading, running }: { source: string; run: string; reading?: { lines: string[]; reach?: Reach } | null; running: boolean }) {
  const [busy, setBusy] = useState<number | null>(null);
  const sending = useRef(false);
  const [said, setSaid] = useState<Record<number, Said>>({});
  const lines = reading?.lines ?? [];
  if (!lines.length && !reading?.reach) return null;
  const press = async (i: number): Promise<void> => {
    const line = lines[i];
    if (line === undefined || !running || sending.current) return;
    sending.current = true;
    const sentence = correctionFor(line);
    setBusy(i);
    let answer: Said;
    try {
      const r = await postSteer(source, run, sentence, `reading-${i}-${hash(line)}`);
      answer = { t: sentFor(String(r.status)), bad: false };
    } catch (e) {
      answer = { t: failedFor(e, sentence), bad: true };
    }
    setSaid((s) => ({ ...s, [i]: answer }));
    sending.current = false;
    setBusy(null);
  };
  return <TaskReadingView lines={lines} reach={reading?.reach} busy={busy} said={said} onPress={running ? (i) => void press(i) : undefined} />;
}
