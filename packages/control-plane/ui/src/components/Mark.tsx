// The seal of one piece of work: a ring with one bead for each line that was asked. New file: Status.tsx holds words and numbers, no geometry.
// Mark {state, proven?, total?, failed?, label?, size?, say?}   state: queued | running | waiting | ready | merged | closed | failed | loading. size: "row" (20 px, the default) or "page" (56 px).
//   Without both numbers it draws as no record (dotted), never as an empty ring. label "tested" draws at half weight. Pass "not_proven", "failed" or "not_checked" too:
//   a run can meet all its lines and still not be proven, and only the label knows; with one of these the ring never closes.
// Dots {size?, label?}   Autonomi's six dots: the logo. Without a label it is hidden from a screen reader (the name stands beside it).
import type { ReactElement } from "react";

export type MarkState = "queued" | "running" | "waiting" | "ready" | "merged" | "closed" | "failed" | "loading";
export type MarkLabel = "verified" | "tested" | "not_proven" | "failed" | "not_checked";
export interface MarkProps { state: MarkState; proven?: number | null; total?: number | null; failed?: number | null; label?: MarkLabel; size?: "row" | "page"; /** what a screen reader hears, for a seal that is not of one piece of work (a repository: one bead for each of its pieces) */ say?: string }

const STATE: Record<MarkState, string> = { queued: "Queued", running: "Running", waiting: "Waiting for a person", ready: "Ready to merge", merged: "Merged", closed: "Closed without a result", failed: "Failed", loading: "Loading" };
const LABEL: Record<MarkLabel, string> = { verified: "verified", tested: "tested", not_proven: "not proven", failed: "failed", not_checked: "not checked yet" };
const PX = { row: 20, page: 56 } as const;

// viewBox 24, centre 12, ring radius 8; angles in degrees from 12 o'clock, clockwise.
const rad = (a: number): number => (a - 90) * Math.PI / 180;
const pt = (a: number): string => `${(12 + 8 * Math.cos(rad(a))).toFixed(2)} ${(12 + 8 * Math.sin(rad(a))).toFixed(2)}`;
const arc = (a0: number, a1: number): string => `M${pt(a0)}A8 8 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${pt(a1)}`;

/** A proven line: an arc with round ends that stays inside a0 to a1; a short one is a dot. */
function bead(key: string, a0: number, a1: number, w: number, working = false): ReactElement {
  const cap = w / 16 * 180 / Math.PI, m = (a0 + a1) / 2, half = Math.max((a1 - a0) / 2 - cap, 0.3);
  return <path key={key} pathLength={1} strokeLinecap="round" d={arc(m - half, m + half)} strokeWidth={w.toFixed(2)} className={working ? "lk-work" : undefined} strokeDasharray={working ? 1 : undefined} />;
}
/** A failed line: a straight piece knocked out of the ring. */
function broke(key: string, a0: number, a1: number, w: number): ReactElement {
  const m = rad((a0 + a1) / 2), h = Math.min(3.6, Math.max(1.2, 8 * Math.sin((a1 - a0) * Math.PI / 360) - w / 2)), k = m + Math.PI / 2 + 0.42;
  const x = 12 + 10.2 * Math.cos(m), y = 12 + 10.2 * Math.sin(m), dx = h * Math.cos(k), dy = h * Math.sin(k);
  return <path key={key} strokeLinecap="round" d={`M${(x - dx).toFixed(2)} ${(y - dy).toFixed(2)}L${(x + dx).toFixed(2)} ${(y + dy).toFixed(2)}`} strokeWidth={w.toFixed(2)} />;
}

function ring(state: MarkState, proven: number, total: number, failed: number, tested: boolean, page: boolean): ReactElement[] {
  const running = state === "running" && !failed;
  if (page && total <= 24) { // one bead for each line, in the order asked
    const step = 360 / total, gap = total === 1 ? 14 : Math.min(9, step * 0.24), full = Math.min(3, step * Math.PI * 8 / 180 * 0.72);
    const w = tested ? full * 0.6 : full, open = tested ? Math.min(1, w / 2) : 1;
    return Array.from({ length: total }, (_, i) => {
      const a = i * step + gap / 2, b = (i + 1) * step - gap / 2, key = String(i);
      return i < proven ? bead(key, a, b, w) : i < proven + failed ? broke(key, a, b, full) : running && i === proven ? bead(key, a, b, w, true) : <path key={key} d={arc(a, b)} strokeWidth={open} />;
    });
  }
  // the proven lines as one bead; while a line is open it stops well short of closing, so 39 of 40 never looks closed
  const w = tested ? 2 : 3.8, short = failed ? 100 : running ? 104 : total > proven ? 60 : 0;
  const span = proven ? Math.max(Math.min(360 * proven / total, 360 - short), 30) : 0;
  const out = [<circle key="r" cx="12" cy="12" r="8" strokeWidth="1.2" opacity=".7" />];
  if (span >= 359.9) out.push(<circle key="p" cx="12" cy="12" r="8" strokeWidth={w} />);
  else if (span) out.push(bead("p", 0, span, w));
  if (failed) out.push(broke("f", span + 18, span + 84, 3.8));
  else if (running) out.push(bead("w", span + 12, span + 88, w, true));
  return out;
}

const whole = (n: number | null | undefined): number | null => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null);

export function Mark({ state, proven, total, failed, label, size = "row", say: told }: MarkProps) {
  const page = size === "page";
  if (state === "loading") return <Dots size={PX[size]} label="Loading" className={`lk-mk is-lit${page ? " is-page" : ""}`} />;
  const n = whole(proven), of = whole(total), met = n !== null && of ? Math.min(n, of) : 0;
  const broken = !of || n === null ? 0 : Math.min(Math.max(whole(failed) ?? 0, state === "failed" || label === "failed" ? 1 : 0), Math.max(of - met, 1));
  // a failure, work that still runs and a label that is no pass each keep a line open, whatever the numbers say
  const open = state === "running" || label === "not_proven" || label === "not_checked" ? 1 : 0;
  const say = [STATE[state], label && LABEL[label] !== STATE[state].toLowerCase() ? LABEL[label] : "", of && n !== null ? `${met} of ${of} lines ${label === "tested" ? "tested" : label && label !== "verified" ? "met" : "proven"}` : "no record of its lines", whole(failed) && broken ? `${broken} failed` : ""];
  return (
    <svg className={`lk-mk${page ? " is-page" : ""}`} viewBox="0 0 24 24" width={PX[size]} height={PX[size]} role="img" aria-label={told ?? say.filter(Boolean).join(", ")} data-testid="mark" data-state={state}>
      {of && n !== null ? ring(state, Math.min(met, of - Math.max(broken, open)), of, broken, label === "tested", page) : <circle cx="12" cy="12" r="8" strokeWidth="1" strokeDasharray="1 2.9" />}
      {state === "merged" ? <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" /> : null}
      {state === "waiting" ? <circle className="lk-need" cx="12" cy="12" r="3" stroke="none" /> : null}
      {state === "closed" ? <path strokeLinecap="round" d="M5.5 18.5L18.5 5.5" strokeWidth="1.6" /> : null}
    </svg>
  );
}

const DOTS = [[12, 4], [8, 12], [16, 12], [4, 20], [12, 20], [20, 20]] as const;
export function Dots({ size = 20, label, className }: { size?: number; label?: string; className?: string }) {
  return (
    <svg className={`lk-dots${className ? ` ${className}` : ""}`} viewBox="0 0 24 24" width={size} height={size} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {DOTS.map(([x, y]) => <circle key={`${x} ${y}`} cx={x} cy={y} r="3" />)}
    </svg>
  );
}
