// Icons: one inline sprite, nothing fetched. Every icon is 16 px, stroke 1.5, currentColor, round caps (20 px only in the phone bottom bar, by its rule).
// <Icon id tone? spin? className? />: id is an IconId; tone is "f2" | "f3" | "ok" | "warn" | "bad" | "ac" (the colour of the mark, never a state by itself); spin turns the running arc.
// <Sprite /> is drawn once by the frame. An icon never stands alone without words or an aria-label on its button (rule 6).
// The first group are the shapes of the new look. The second group keeps the names pages used before: each draws a new shape, so no page changes with them.
export type IconId =
  | "home" | "inbox" | "work" | "repo" | "get" | "ship" | "chart" | "gear" | "search" | "plus" | "down" | "right" | "back" | "more" | "copy" | "filter" | "cols" | "panel" | "fold" | "ext"
  | "up" | "dn" | "x" | "check" | "lock" | "alert" | "ask" | "clock" | "stop" | "pr" | "user" | "play" | "sun" | "file" | "key" | "save" | "move"
  | "queued" | "running" | "needs" | "ready" | "merged" | "closed" | "half" | "dash" | "coin" | "grip" | "pause" | "moon" | "org" | "menu" | "list" | "server" | "book" | "plug"
  | "run" | "done" | "all" | "why" | "change" | "arrow";
export type Tone = "f2" | "f3" | "ok" | "warn" | "bad" | "ac";

const OLD: Partial<Record<IconId, IconId>> = { run: "clock", done: "check", all: "work", why: "ask", change: "pr", arrow: "move" };

export function Sprite() {
  return (
    <svg width="0" height="0" className="lk-sr" aria-hidden="true">
      <symbol id="i-home" viewBox="0 0 16 16"><path d="M2.5 7 8 2.5 13.5 7v6.5h-4v-4h-3v4h-4z"/></symbol>
      <symbol id="i-inbox" viewBox="0 0 16 16"><path d="M2 9h3.2l1 2h3.6l1-2H14M2 9l2-5.5h8L14 9v3.5H2z"/></symbol>
      <symbol id="i-work" viewBox="0 0 16 16"><path d="M6 4h8M6 8h8M6 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/></symbol>
      <symbol id="i-repo" viewBox="0 0 16 16"><path d="M3.5 12.5v-9a1.5 1.5 0 0 1 1.5-1.5h7.5v9H5a1.5 1.5 0 0 0 0 3h7.5v-3"/></symbol>
      <symbol id="i-get" viewBox="0 0 16 16"><path d="M8 2.5v8M5 7.5l3 3 3-3M2.5 9.5v4h11v-4"/></symbol>
      <symbol id="i-ship" viewBox="0 0 16 16"><path d="M8 10.5V2.5M5 5.5l3-3 3 3M2.5 9.5v4h11v-4"/></symbol>
      <symbol id="i-chart" viewBox="0 0 16 16"><path d="M2 13.5h12M4 11V7M8 11V3M12 11V5.5"/></symbol>
      <symbol id="i-gear" viewBox="0 0 16 16"><path d="M2 5h6M12 5h2M2 11h2M8 11h6"/><circle cx="10" cy="5" r="1.75"/><circle cx="6" cy="11" r="1.75"/></symbol>
      <symbol id="i-search" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></symbol>
      <symbol id="i-plus" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></symbol>
      <symbol id="i-down" viewBox="0 0 16 16"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></symbol>
      <symbol id="i-right" viewBox="0 0 16 16"><path d="m6.5 4.5 3.5 3.5-3.5 3.5"/></symbol>
      <symbol id="i-back" viewBox="0 0 16 16"><path d="M9.5 4 5.5 8l4 4"/></symbol>
      <symbol id="i-more" viewBox="0 0 16 16"><path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2"/></symbol>
      <symbol id="i-copy" viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1"/></symbol>
      <symbol id="i-filter" viewBox="0 0 16 16"><path d="M2 4h12M4.5 8h7M6.5 12h3"/></symbol>
      <symbol id="i-cols" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10M10 3v10"/></symbol>
      <symbol id="i-panel" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M9.5 3v10"/></symbol>
      <symbol id="i-fold" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/></symbol>
      <symbol id="i-ext" viewBox="0 0 16 16"><path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5"/></symbol>
      <symbol id="i-up" viewBox="0 0 16 16"><path d="M8 13V3M4 7l4-4 4 4"/></symbol>
      <symbol id="i-dn" viewBox="0 0 16 16"><path d="M8 3v10M4 9l4 4 4-4"/></symbol>
      <symbol id="i-x" viewBox="0 0 16 16"><path d="m4 4 8 8M12 4l-8 8"/></symbol>
      <symbol id="i-check" viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></symbol>
      <symbol id="i-lock" viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></symbol>
      <symbol id="i-alert" viewBox="0 0 16 16"><path d="M8 2.5 14 13H2zM8 6.5v3M8 11.3v.01"/></symbol>
      <symbol id="i-ask" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="M6.3 6.4A1.75 1.75 0 1 1 8 8.3v.5M8 11v.01"/></symbol>
      <symbol id="i-clock" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="M8 4.8V8l2.2 1.4"/></symbol>
      <symbol id="i-stop" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="m6 6 4 4M10 6l-4 4"/></symbol>
      <symbol id="i-pr" viewBox="0 0 16 16"><circle cx="4" cy="3.8" r="1.5"/><circle cx="4" cy="12.2" r="1.5"/><circle cx="12" cy="12.2" r="1.5"/><path d="M4 5.3v5.4M12 10.7V6a2 2 0 0 0-2-2H8M9.5 2.3 7.8 4l1.7 1.7"/></symbol>
      <symbol id="i-user" viewBox="0 0 16 16"><circle cx="8" cy="5.3" r="2.6"/><path d="M3 13.5a5 5 0 0 1 10 0"/></symbol>
      <symbol id="i-play" viewBox="0 0 16 16"><path d="M5 3.2v9.6L12.5 8z"/></symbol>
      <symbol id="i-sun" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.8"/><path d="M8 1.5v1.2M8 13.3v1.2M1.5 8h1.2M13.3 8h1.2M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9"/></symbol>
      <symbol id="i-file" viewBox="0 0 16 16"><path d="M4 2h5l3 3v9H4zM9 2v3h3"/></symbol>
      <symbol id="i-key" viewBox="0 0 16 16"><circle cx="5.5" cy="10.5" r="3"/><path d="m7.6 8.4 5.4-5.4M11 5l1.7 1.7"/></symbol>
      <symbol id="i-save" viewBox="0 0 16 16"><path d="M4 2.5h8v11L8 10.5l-4 3z"/></symbol>
      <symbol id="i-move" viewBox="0 0 16 16"><path d="M2 8h12M10 4l4 4-4 4"/></symbol>
      <symbol id="i-queued" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75" strokeDasharray="2.2 2.3"/></symbol>
      <symbol id="i-running" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75" opacity=".28"/><path d="M8 2.25A5.75 5.75 0 0 1 13.75 8"/></symbol>
      <symbol id="i-needs" viewBox="0 0 16 16"><path d="M8 2.2 13.8 8 8 13.8 2.2 8z" fill="currentColor"/></symbol>
      <symbol id="i-ready" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="m5.5 8.2 1.8 1.8 3.3-3.7"/></symbol>
      <symbol id="i-merged" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="currentColor" stroke="none"/><path d="m5.4 8.2 1.8 1.8 3.4-3.8" stroke="var(--bg)"/></symbol>
      <symbol id="i-closed" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="m4.2 11.8 7.6-7.6"/></symbol>
      <symbol id="i-half" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="M8 2.25a5.75 5.75 0 0 1 0 11.5z" fill="currentColor" stroke="none"/></symbol>
      <symbol id="i-dash" viewBox="0 0 16 16"><path d="M4.5 8h7"/></symbol>
      <symbol id="i-coin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.75"/><path d="M9.9 6.4C9.6 5.8 8.9 5.4 8 5.4c-1.1 0-1.9.5-1.9 1.3s.8 1.1 1.9 1.3 1.9.6 1.9 1.3-.8 1.3-1.9 1.3c-.9 0-1.6-.4-1.9-1M8 4v1.4M8 10.6V12"/></symbol>
      <symbol id="i-grip" viewBox="0 0 16 16"><path d="M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01" strokeWidth="2"/></symbol>
      <symbol id="i-pause" viewBox="0 0 16 16"><path d="M6 3.5v9M10 3.5v9"/></symbol>
      <symbol id="i-moon" viewBox="0 0 16 16"><path d="M13.5 9.6A5.7 5.7 0 1 1 6.4 2.5a4.6 4.6 0 0 0 7.1 7.1z"/></symbol>
      <symbol id="i-org" viewBox="0 0 16 16"><circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13a4.2 4.2 0 0 1 8.4 0M10.8 3.4a2.3 2.3 0 0 1 0 4.2M12.4 8.4a4.2 4.2 0 0 1 1.8 4.6"/></symbol>
      <symbol id="i-menu" viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/></symbol>
      <symbol id="i-list" viewBox="0 0 16 16"><path d="M3 3.5h10v9H3zM5.5 6.5h5M5.5 9.5h3"/></symbol>
      <symbol id="i-server" viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="4.5" rx="1.2"/><rect x="2" y="9" width="12" height="4.5" rx="1.2"/><path d="M4.5 4.75h.01M4.5 11.25h.01"/></symbol>
      <symbol id="i-book" viewBox="0 0 16 16"><path d="M3 3h4a2 2 0 012 2v8a1.5 1.5 0 00-1.5-1.5H3zM13 3H9.9A1.9 1.9 0 008 4.9V13a1.5 1.5 0 011.5-1.5H13z"/></symbol>
      <symbol id="i-plug" viewBox="0 0 16 16"><path d="M6 2v3M10 2v3M4 5h8v2.5a4 4 0 01-8 0zM8 11.5V14"/></symbol>
    </svg>
  );
}

export function Icon({ id, tone, spin, className }: { id: IconId; tone?: Tone; spin?: boolean; className?: string }) {
  const cls = ["lk-i", tone ? `lk-${tone}` : "", spin ? "lk-spin" : "", className ?? ""].filter(Boolean).join(" ");
  return <svg className={cls} aria-hidden="true"><use href={`#i-${OLD[id] ?? id}`} /></svg>;
}

/** The Loki mark: an indigo square with an L, 24 px. Used in the side bar. */
export function Logo() {
  return <svg className="lk-logo" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" className="lk-lg" /><path d="M8 6v10.5h8.5" className="lk-ll" /></svg>;
}
