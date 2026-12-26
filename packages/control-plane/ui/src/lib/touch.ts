// What a touch screen and a sleeping phone need: the breakpoints, copy, polls that stop with the page, the on screen keyboard and the back button.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { within } from "../api";
import { toast, useMedia } from "../components/Controls";

/** The one list of breakpoints; parts.css and tokens.css use the same five. */
export const MEDIA = {
  phone: "(max-width:619px)",
  tablet: "(min-width:620px) and (max-width:1023px)",
  narrow: "(max-width:1023px)",
  touch: "(pointer:coarse) and (max-width:1023px)",
  short: "(max-height:500px) and (max-width:1023px)",
} as const;
export const useTouch = (): boolean => useMedia(MEDIA.touch);

/* ---------- copy ---------- */
/** For a page over plain http, which has no clipboard API. The box goes inside an open dialog, since nothing outside one can be focused. */
function copyByHand(text: string): boolean {
  const open = document.querySelectorAll("dialog[open]"), was = document.activeElement as HTMLElement | null;
  const t = document.createElement("textarea");
  t.value = text;
  t.readOnly = true;
  t.className = "lk-sr";
  (open[open.length - 1] ?? document.body).appendChild(t);
  t.select();
  t.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  t.remove();
  was?.focus?.();
  return ok;
}
export async function copyText(text: string): Promise<boolean> {
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { ok = false; }
  if (!ok) ok = copyByHand(text);
  toast(ok ? { text: "Copied." } : { text: "Could not copy. Hold the text to copy it.", error: true });
  return ok;
}
/** A browser offers the picture clipboard only on this computer's own address or over https. */
export const canCopyImage = (): boolean => typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function";
export const copyImage = (png: Blob): Promise<void> => navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);

/* ---------- reading while the page is looked at ---------- */
let readAt: number | null = null;
let state: { online: boolean; readAt: number | null } = { online: true, readAt: null };
const subs = new Set<() => void>();
const snapshot = (): { online: boolean; readAt: number | null } => {
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  if (state.online !== online || state.readAt !== readAt) state = { online, readAt };
  return state;
};
const told = (): void => { readAt = Date.now(); subs.forEach((f) => f()); };
const listen = (f: () => void): (() => void) => {
  subs.add(f);
  window.addEventListener("online", f);
  window.addEventListener("offline", f);
  return () => { subs.delete(f); window.removeEventListener("online", f); window.removeEventListener("offline", f); };
};
export const useOnline = (): { online: boolean; readAt: number | null } => useSyncExternalStore(listen, snapshot, snapshot);

const STALE_MS = 5000, SLOWEST_MS = 60_000;
export const POLL_TIMEOUT_MS = 15_000;
export interface PollClock { now(): number; set(f: () => void, ms: number): unknown; clear(t: unknown): void; hidden(): boolean }
const pageClock: PollClock = { now: () => Date.now(), set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>), hidden: () => document.visibilityState === "hidden" };
/** A poll that never overlaps itself: no read starts while the last is unsettled. The next one comes after the larger of everyMs and twice the last read's time;
 *  a failure doubles the wait up to a minute; an answer under a second puts it back to everyMs. */
export function poller(read: () => void | Promise<void>, everyMs: number, clock: PollClock = pageClock): { run(): void; start(): void; stop(): void; ranAt(): number } {
  let timer: unknown = null, last = 0, busy = false, on = false, gap = everyMs;
  const drop = (): void => { if (timer !== null) clock.clear(timer); timer = null; };
  const arm = (): void => { if (on && !busy && timer === null && !clock.hidden()) timer = clock.set(() => { timer = null; run(); }, gap); };
  const done = (ok: boolean): void => {
    const took = clock.now() - last;
    busy = false;
    gap = !ok ? Math.max(everyMs, Math.min(SLOWEST_MS, 2 * gap)) : took < 1000 ? everyMs : Math.max(everyMs, 2 * took);
    arm();
  };
  const run = (): void => {
    if (busy) return;
    drop();
    busy = true;
    last = clock.now();
    let r: void | Promise<void>;
    try { r = within(POLL_TIMEOUT_MS, read); } catch { done(false); return; }
    if (r) r.then(() => { told(); done(true); }, () => done(false));
    else done(true);
  };
  return { run, start: () => { on = true; arm(); }, stop: () => { on = false; drop(); }, ranAt: () => last };
}
/** Reads now, then about every everyMs while the page is visible (poller above). A read that returns a promise and resolves counts as a read that succeeded.
 *  A new key (another run, another code) reads at once. */
export function useLive(read: () => void | Promise<void>, everyMs: number, on = true, key = ""): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!on) return;
    const poll = poller(() => latest.current(), everyMs);
    const wake = (): void => {
      if (document.visibilityState === "hidden") { poll.stop(); return; }
      if (Date.now() - poll.ranAt() > STALE_MS) poll.run();
      poll.start();
    };
    poll.run();
    poll.start();
    document.addEventListener("visibilitychange", wake);
    for (const e of ["pageshow", "online", "focus"]) window.addEventListener(e, wake);
    return () => {
      poll.stop();
      document.removeEventListener("visibilitychange", wake);
      for (const e of ["pageshow", "online", "focus"]) window.removeEventListener(e, wake);
    };
  }, [everyMs, on, key]);
}

/* ---------- the on screen keyboard ---------- */
/** Sets --kb to the height the keyboard covers and keeps the focused field in view. A pinch zoom is not a keyboard. */
export function useKeyboard(): void {
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return;
    const root = document.documentElement;
    const set = (): number => {
      const kb = Math.abs(v.scale - 1) < 0.01 ? Math.max(0, Math.round(window.innerHeight - v.height - v.offsetTop)) : 0;
      root.style.setProperty("--kb", `${kb}px`);
      return kb;
    };
    const resized = (): void => {
      if (!set()) return;
      const el = document.activeElement as HTMLElement | null;
      if (el?.matches("input,textarea,[contenteditable]")) requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
    };
    const scrolled = (): void => { set(); };
    set();
    v.addEventListener("resize", resized);
    v.addEventListener("scroll", scrolled);
    return () => { v.removeEventListener("resize", resized); v.removeEventListener("scroll", scrolled); root.style.removeProperty("--kb"); };
  }, []);
}

/* ---------- the back button closes a sheet ---------- */
const sheets: number[] = [];
let sheetSeq = 0;
const marked = (): number | undefined => (history.state as { lkSheet?: number } | null)?.lkSheet;
export function useBackClose(open: boolean, onClose: () => void): void {
  const close = useRef(onClose), id = useRef(0), later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    clearTimeout(later.current);
    const mine = (id.current ||= ++sheetSeq), top = marked();
    // an entry left by a sheet that is gone is taken over, so back is never pressed twice
    if (top !== mine) {
      if (top !== undefined && !sheets.includes(top)) history.replaceState({ ...history.state, lkSheet: mine }, "");
      else history.pushState({ ...history.state, lkSheet: mine }, "");
    }
    sheets.push(mine);
    const popped = (): void => { if (sheets[sheets.length - 1] === mine && marked() !== mine) close.current(); };
    window.addEventListener("popstate", popped);
    return () => {
      window.removeEventListener("popstate", popped);
      sheets.splice(sheets.lastIndexOf(mine), 1);
      // later: a link pressed in the sheet writes its own entry first, and that one must stay
      later.current = setTimeout(() => { if (marked() === mine) history.back(); }, 0);
    };
  }, [open]);
}
/** Closes a dialog or a side panel. held: its open row is in the address (router setQuery), so that entry is already the step back and closing by hand takes it back. */
export function useSheetClose(narrow: boolean, held: boolean, onClose: () => void): () => void {
  useBackClose(narrow && !held, onClose);
  return () => {
    const s = history.state as { lkRow?: boolean; lkSheet?: number } | null;
    if (narrow && held && s?.lkRow && s.lkSheet === undefined) history.back();
    else onClose();
  };
}
