// Marks, numbers and the four states. Everything a page writes about a state, a proof, a time, a sum of money or a count goes through here, so each is written one way.
// A state is drawn by Mark (Mark.tsx) and a label by LabelWord; proofSay, metWords and markLabel here read the record for them. LineBar {state} is one line that was asked.
// Count {n, hot?, short?, say?}               a small number for tabs and the menu; say is read out after it ("need you"); short writes 10k above 9,999 and keeps the exact number on hover.
// Tag {children, icon?, tone?}                small grey words: "Long goal", "Recurring", "High risk".
// Time {at, now?, ago?}                       a <time datetime>: "just now", 5m, 3h, 2d (then " ago" unless ago is false), then 12 Dec or 12 Dec 2025; hover gives local time with zone and UTC. at: ms, ISO text or Date.
// Money {usd, missing?, tile?}                $0.62 in a table, $12.4k in a tile above $10,000 (exact on hover); null writes missing (default "not measured", never $0.00).
// Person {name, id?}                          a round letter and the first name.
// Note {tone?: "warn"|"bad"|"ok", children}    the one note of a page: an ink rule at its left, heavier words when it is bad; tone never colours it.
// Empty {title, children?, action?, center?, small?}   nothing here: the dotted ring, title, one sentence, one button. small inside a section: one grey line. Never a command line.
// Loading {what, rows?, shape?: "rows"|"tiles"}       a skeleton shown after 200 ms; what is read out to a screen reader. SlowBar is the 2 px bar under the top bar for waits over 3 s.
// ErrorNote {what, who?, action?, details?, title?}   once per page or region: what failed in plain words, who can fix it, the one button, Details with the raw text and Copy.
// FactList {items: [label, value][], rail?}    quiet facts as a label and a value ("Repository", "Asked by", "Updated"); rail is the 104 px label column of a detail page.
// NotAllowed {children}                       in place of the buttons a person may not press: a lock and who can ("Only the owner of this Hub can start work here. Ask Maren.").
// ErrorBoundary {at?, whole?, children}       a whole page that breaks: the error note with Reload and Copy details. It draws again when at (the address) changes.
//                                             whole: around the app itself, where nothing else is left to work.
// UnreadableNote                              the Hub's own sentence when it holds records it cannot read; nothing when all read.
// Bar {w?: "s"|"m"|"l"}       a grey bar where a fact is not read yet.
// AsOf {at}                    "as of 20 minutes ago" beside a list shown from a kept copy; nothing when the list is live or the copy is under ten minutes old.
// StillReading {what, on}      after 3 seconds of on: "Still reading the work list". A sentence, never a cut off.
// Quiet {children, action?}    one muted sentence about the Hub's own state inside the part it concerns.
// Pure helpers for tests and tables: ageText, exactText, durText, moneyText, countText.
import { Button, CopyButton } from "./Controls";
import { useLive, useOnline } from "../lib/touch";
import { useAfterContent } from "../lib/data";
import { Component, Fragment, useState, type ReactNode, useEffect } from "react";
import { commandSaid, get, type WorkProof } from "../api";
import { Icon, type IconId, type Tone } from "./Icon";
import { Dots, Mark, type MarkLabel } from "./Mark";
import { sigUnchecked } from "../lib/model";

export type WorkState = "queued" | "running" | "waiting" | "ready" | "merged" | "closed";
export const STATE_WORD: Record<WorkState, string> = { queued: "Queued", running: "Running", waiting: "Waiting", ready: "Ready to merge", merged: "Merged", closed: "Closed" };

export type ProofLabel = "Verified" | "Tested" | "Not proven" | "Failed" | "Not checked yet" | "Did not start";
/** The one reading of a label word: the work index's words and every label a run or receipt carries. Every screen takes it from here. */
/** The words that are not a mark's own name in capitals. */
const PROOF_ALIAS: Record<string, ProofLabel> = { TAMPERED: "Failed", "NOT CHECKED": "Not checked yet" };
export const proofWord = (label: string | null | undefined): ProofLabel | undefined => {
  const v = String(label ?? "").toUpperCase().replace(/_/g, " ");
  return PROOF_ALIAS[v] ?? WORDS.find((k) => k.toUpperCase() === v);
};
const WORDS: ProofLabel[] = ["Verified", "Tested", "Not proven", "Failed", "Not checked yet", "Did not start"];
/** The sentence after the word, when every promise is met and the word is still not a pass; "" otherwise. The server's export words it the same (work_index.ts). */
export function metWords(label: ProofLabel | undefined, n: number, total: number, missing: string | null | undefined): string {
  if (!missing || (label !== "Not proven" && label !== "Failed") || total <= 0 || n < total) return "";
  return `${total} of ${total} met, but ${missing}.`;
}
/** What stands beside a label word when the word alone would say too much or too little: why all lines met is still no pass, or a signature nobody checked here. "" when there is nothing to add. */
export const proofSay = (p: WorkProof | null | undefined): string => (p ? metWords(proofWord(p.label), p.proven, p.total, p.missing) || (sigUnchecked(p) ? "signature not checked here" : "") : "");
/** A label word as Mark takes it. */
export const markLabel = (l: ProofLabel | undefined): MarkLabel | undefined => (l === undefined ? undefined : l === "Did not start" ? "failed" : l === "Not checked yet" ? "not_checked" : (l.toLowerCase().replace(" ", "_") as MarkLabel));
/** One line that was asked: a heavy stroke when it is proven, a hairline while it is open, a stroke knocked out of the line when it failed, dots when it was dropped or not checked. The word stands beside it. */
export type LineState = "proven" | "not" | "failed" | "unchecked";
export const LineBar = ({ state }: { state: LineState }) => <svg className="lk-mk" viewBox="0 0 24 24" aria-hidden="true"><path d={state === "failed" ? "M5 16L19 8" : "M4 12H20"} strokeWidth={state === "proven" || state === "failed" ? 3.2 : 1} strokeDasharray={state === "unchecked" ? "1 2.9" : undefined} /></svg>;
export const countText = (n: number, short = false): string => (short && n > 9999 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));
export function Count({ n, short = true, say }: { /** null: the count could not be read */ n: number | null; short?: boolean; say?: string }) {
  if (n === null) return <span className="lk-count n" data-testid="count" title="Not read">?<span className="lk-sr"> not read{say ? `, ${say}` : ""}</span></span>;
  const t = countText(n, short);
  return <span className="lk-count n" data-testid="count" title={t !== countText(n) ? countText(n) : undefined}>{t}{say ? <span className="lk-sr"> {say}</span> : null}</span>;
}

export function Tag({ children, icon, tone }: { children: ReactNode; icon?: IconId; tone?: Tone }) {
  return <span className="lk-tag" data-testid="tag">{icon ? <Icon id={icon} tone={tone} /> : null}{children}</span>;
}

const MIN = 60_000, DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number): string => String(n).padStart(2, "0");
const ms = (at: number | string | Date): number => (at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(at));
/** "just now", 5m, 3h, 2d (in 3h for a time ahead) up to a week, then the date: 12 Dec, and with the year when it is another year. ago adds the word "ago" to the first three. */
export function ageText(at: number | string | Date, now: number = Date.now(), ago = true): string {
  const t = ms(at), m = (now - t) / MIN;
  if (!Number.isFinite(t)) return "";
  if (m < 1 && m > -2) return "just now"; // a little ahead is another computer's clock, not the future
  if (m < 0 && -m < 7.5 * 1440) return `in ${-m < 59.5 ? `${Math.round(-m)}m` : -m < 1410 ? `${Math.round(-m / 60)}h` : `${Math.round(-m / 1440)}d`}`;
  const sfx = ago ? " ago" : "";
  if (m >= 0 && m < 60) return `${Math.floor(m)}m${sfx}`;
  if (m >= 0 && m < 1440) return `${Math.floor(m / 60)}h${sfx}`;
  if (m >= 0 && m < 7.5 * 1440) return `${Math.round(m / 1440)}d${sfx}`;
  const d = new Date(t), y = new Date(now).getFullYear();
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === y ? "" : ` ${d.getFullYear()}`}`;
}
/** "22 Dec 2026, 09:15 PST (17:15 UTC)": local time with its zone, then UTC. */
export function exactText(at: number | string | Date): string {
  const t = ms(at);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  let zone = "";
  try { zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? ""; } catch { zone = ""; }
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}${zone ? ` ${zone}` : ""} (${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC)`;
}
export function Time({ at, now, ago = true }: { at: number | string | Date | null | undefined; now?: number; ago?: boolean }) {
  if (at === null || at === undefined || !Number.isFinite(ms(at))) return null;
  return <time dateTime={new Date(ms(at)).toISOString()} title={exactText(at)} data-testid="time">{ageText(at, now, ago)}</time>;
}
/** A sentence the server wrote with a raw ISO time or date in it, with the shared time words in its place. */
export const plainTimes = (text: string): string => text.replace(/\d{4}-\d\d-\d\d(T[\d:.]+(Z|[+-]\d\d:\d\d))?/g, (s) => ageText(s));
/** Two units at most: 42s, 3m 37s, 2h 05m, 11.1 d. */
export function durText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${two(s % 60)}s` : ""}`;
  if (s < 172_800) return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
  return `${(s / 86_400).toFixed(1)} d`;
}
/** $ and two decimals; a tile shortens above $10,000. */
export function moneyText(usd: number, tile = false): string {
  if (tile && Math.abs(usd) >= 10_000) return `$${(usd / 1000).toFixed(1)}k`;
  return `${usd < 0 ? "-" : ""}$${Math.abs(usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
export function Money({ usd, missing = "not measured", tile = false }: { usd: number | null | undefined; missing?: string; tile?: boolean }) {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return <span className="lk-f3" data-testid="money" title="The provider gave no price">{missing}</span>;
  const t = moneyText(usd, tile);
  return <span data-testid="money" title={tile && t !== moneyText(usd) ? moneyText(usd) : undefined}>{t}</span>;
}

export function Person({ name }: { name: string }) {
  return <span className="lk-line" data-testid="person"><span className="lk-face" title={name}>{name.slice(0, 1).toUpperCase()}</span><span className="lk-cut">{name.split(" ")[0]}</span></span>;
}

/** A repository in a table: its own name, with the owner in the tip, so the part that tells two rows apart is never the part cut off. */
export const RepoName = ({ repo }: { repo: string | null | undefined }) => <span className="lk-cut" title={(repo ?? "").replace(/^github\.com\//, "")}>{(repo ?? "").split("/").pop()}</span>;

/** The raw text of a loki command that failed, folded under the plain sentence for it; nothing for any other sentence. */
export function CommandSaid({ of }: { of: ReactNode }) {
  const raw = typeof of === "string" ? commandSaid(of) : null;
  return raw ? <details><summary className="lk-tap">What the command said</summary><pre className="lk-code lk-pad lk-mono" tabIndex={0}>{raw}</pre></details> : null;
}
export function Note({ tone = "warn", children }: { tone?: "warn" | "bad" | "ok"; icon?: IconId; children: ReactNode }) {
  return <div className={`lk-note${tone === "warn" ? "" : ` lk-${tone}`}`} data-testid="note" role={tone === "bad" ? "alert" : "status"}><span>{children}</span>{tone === "bad" ? <CommandSaid of={children} /> : null}</div>;
}

export function Empty({ title, children, action, center = false, small = false }: { icon?: IconId; title: string; children?: ReactNode; action?: ReactNode; center?: boolean; /** inside a section: one grey line, and a table draws no head above it */ small?: boolean }) {
  if (small) return <div className="lk-block" role="status" data-testid="empty"><p className="lk-f2">{title.replace(/\.$/, "")}.{children ? <> {children}</> : null}</p>{action}</div>;
  return <div className={`lk-empty${center ? " lk-center" : ""}`} role="status" data-testid="empty"><Mark state="queued" size="page" /><h2>{title}</h2>{children ? <p className="lk-f2">{children}</p> : null}{action}</div>;
}

export function Bar({ w = "m" }: { w?: "s" | "m" | "l" }) {
  return <span className={`lk-greybar is-${w}`} aria-hidden />;
}
export function AsOf({ at }: { at: number | null }) {
  if (at === null) return null;
  const m = Math.floor((Date.now() - at) / 60_000);
  if (m < 10) return null; // the list is read again in a moment: its age is worth a line only when it is old
  const [n, unit] = m < 60 ? [m, "minute"] : m < 1440 ? [Math.floor(m / 60), "hour"] : [Math.floor(m / 1440), "day"];
  return <span className="lk-asof">as of {n} {unit}{n === 1 ? "" : "s"} ago</span>;
}
export function StillReading({ what, on }: { what: string; on: boolean }) {
  const [at, setAt] = useState<"" | "first" | "late">("");
  useEffect(() => {
    if (!on) { setAt(""); return; }
    setAt("first"); // grey bars say nothing to a screen reader
    const t = setTimeout(() => setAt("late"), 3000);
    return () => clearTimeout(t);
  }, [on]);
  return on && at ? <p className={at === "late" ? "lk-quiet" : "lk-sr"} role="status">{at === "late" ? "Still reading" : "Reading"} {what}</p> : null;
}
export function Quiet({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <p className="lk-quiet" role="status">{children} {action}</p>;
}
export function Loading({ what, rows = 3, shape = "rows" }: { what: string; rows?: number; shape?: "rows" | "tiles" }) {
  return <div className={`lk-skel${shape === "tiles" ? " lk-tilesk" : ""}`} role="status" aria-live="polite" data-testid="loading"><span className="lk-sr">{what}</span>{Array.from({ length: rows }, (_, i) => <i key={i}>{shape === "tiles" ? null : <Dots className="is-lit" />}<b /></i>)}</div>;
}
export const SlowBar = () => <div className="lk-wait" role="presentation" data-testid="slow-bar" />;

/** Over every page while there is no connection: what is on screen is as old as the last read. */
export function Offline() {
  const { online, readAt } = useOnline();
  if (online) return null;
  const at = readAt === null ? "" : ` Shown as read at ${new Date(readAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.`;
  return <p className="lk-off" role="status" data-testid="offline">No connection.{at}</p>;
}
export function ErrorNote({ what, who, action, details, title = "Something went wrong" }: { what: string; who?: string; action?: ReactNode; details?: string; title?: string }) {
  return (
    <div className="lk-empty" role="alert" data-testid="error-note"><Mark state="failed" proven={0} total={3} failed={3} size="page" say="It could not be read" /><h2>{title}</h2><p className="lk-f2">{what}{who ? ` ${who}` : ""}</p>{action}
      {details ? <details><summary className="lk-tap">Details</summary><pre>{details}</pre><CopyButton text={details} label="Copy details" small /></details> : null}</div>
  );
}

/** An optional part of a page that cannot be read: one line and Try again, never a block that pushes the page down. */
export function Unread({ what, retry, details }: { what: string; retry?: () => void; details?: string }) {
  return <p className="lk-line lk-f2" role="alert" data-testid="error-note" title={details}><span>{what}</span>{retry ? <Button small onClick={retry}>Try again</Button> : null}</p>;
}

export function FactList({ items, rail }: { items: [string, ReactNode][]; rail?: boolean }) {
  return <dl className={rail ? "lk-rail2 lk-r104" : "lk-rail2"} data-testid="fact-list">{items.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;
}

export function NotAllowed({ children }: { children: ReactNode }) {
  return <p className="lk-line lk-f2 lk-sm" data-testid="not-allowed">{children}</p>;
}

/** The page that breaks does not take the frame with it. React error boundaries are class components. */
export class ErrorBoundary extends Component<{ at?: string; whole?: boolean; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  componentDidUpdate(prev: { at?: string }): void { if (prev.at !== this.props.at && this.state.error) this.setState({ error: null }); }
  render(): ReactNode {
    const e = this.state.error;
    if (!e) return this.props.children;
    const text = `${e.name}: ${e.message}\n${e.stack ?? ""}`;
    const whole = this.props.whole;
    const note = <ErrorNote title={whole ? "The Hub page could not be drawn" : "This page could not be drawn"} what={whole ? "Nothing you saved was lost. Press Reload." : "The rest of the Hub still works."} details={text} action={<button type="button" className="lk-btn lk-main" onClick={() => location.reload()}>Reload</button>} />;
    return whole ? <div className="lk-base">{note}</div> : note;
  }
}

/** What the lists leave out is never silent: the Hub counts the records it cannot read, and the count is shown over every page until it is none. */
export function UnreadableNote() {
  const [say, setSay] = useState<string | null>(null);
  // an older Hub, a page before sign-in or a Hub that is not answering says nothing here; the page itself says what is wrong then
  useLive(() => get<{ sentence?: unknown }>("/v1/unreadable").then((r) => setSay(typeof r?.sentence === "string" ? r.sentence : null)), 60_000, useAfterContent(true));
  return say ? <div className="lk-base" data-testid="unreadable"><Note tone="bad" icon="alert">{say}</Note></div> : null; // first in the toast corner's stack (ToastHost), so no toast lies over it
}
