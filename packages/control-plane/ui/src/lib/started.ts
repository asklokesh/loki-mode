// What was started and where to follow it, kept after the start box has left the page (the first screen turns into Needs you, a dialog closes).
// Module state, not storage: a reload forgets it, and the work itself is on the Work page. noteStarted also reads the start's poll address until a
// run is known, so the line can link to the run's own page. startView (model.ts) reads the answer, as every other start click does.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { authToken, base, getStartRequest, newRequestId, probeWhoami, type StartAck, type WhoAmI } from "../api";
import { startView } from "./model";
import { href, withQuery } from "./router";

export interface Started { what: string; kind: "app" | "issue" | "idea" | "goal"; where: string | null; folder: string | null; poll: string | null; run: { source_id: string; run_id: string } | null; phase: "starting" | "running" | "queued" | "refused" | "exited"; said: string | null; at: number; requestedGoal?: { item: string; request: string } }

export function requestedGoalHref(pins?: Started["requestedGoal"]): string {
  return withQuery(href.view("all"), { requests: "1", ...pins });
}

const GIVE_UP_MS = 15 * 60_000, FAST_MS = 1500, SLOW_MS = 10_000, FAST_FOR_MS = 90_000;
let current: Started | null = null, timer: ReturnType<typeof setTimeout> | null = null, gen = 0;
let currentSession: (() => boolean) | null = null;
const subs = new Set<() => void>();
const set = (s: Started | null): void => { current = s; for (const f of subs) f(); };
function browserSession(): () => boolean {
  const token = authToken(), hub = base();
  return () => token === authToken() && hub === base();
}

/** The first sentence of what was typed, at most 120 characters. */
export function firstSentence(text: string): string {
  const t = text.trim().replace(/\s+/g, " "), m = /^.*?[.!?](?=\s|$)/.exec(t), s = m ? m[0] : t;
  return s.length > 120 ? `${s.slice(0, 117).trimEnd()}...` : s;
}

/** The phase and the words of a start's answer or its later state. */
const read = (a: Partial<StartAck> & { reason?: string | null; tail?: string[] }): Pick<Started, "phase" | "run" | "said"> => {
  const v = startView(a);
  return { phase: v.phase, run: v.run, said: v.phase === "refused" || v.phase === "exited" || v.phase === "queued" || a.here === true ? v.text : null };
};

function poll(my: number, address: string, from: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (my !== gen || !current) return;
    if (!currentSession?.()) { clearStarted(); return; }
    const done = (): boolean => current!.run !== null || current!.phase === "refused" || current!.phase === "exited" || current!.phase === "queued";
    if (done() || Date.now() - from > GIVE_UP_MS) return;
    getStartRequest(address, true).then((r) => { if (my === gen && current && currentSession?.()) set({ ...current, ...read(r) }); }, () => undefined)
      .finally(() => { if (my === gen && current && currentSession?.() && !done()) poll(my, address, from); });
  }, Date.now() - from < FAST_FOR_MS ? FAST_MS : SLOW_MS);
}

/** Remembers a start: what, where and the poll address. The latest start replaces an earlier one. */
export function noteStarted(s: Started): void {
  gen++;
  if (timer) clearTimeout(timer);
  currentSession = browserSession();
  set(s);
  const done = s.run !== null || s.phase === "refused" || s.phase === "exited" || s.phase === "queued";
  if (s.poll && !done) poll(gen, s.poll, s.at);
}

/** A start's answer as a Started: the first sentence typed, the kind, where, the folder from the answer and the poll address. */
export function startedFrom(ack: StartAck, o: { text: string; kind: Started["kind"]; where: string | null }): Started {
  return { what: firstSentence(o.text), kind: o.kind, where: o.where, folder: ack.folder ?? null, poll: ack.poll ?? null, at: Date.now(), ...read(ack) };
}

export function clearStarted(): void { gen++; if (timer) clearTimeout(timer); timer = null; currentSession = null; set(null); }

export function useStarted(): Started | null {
  const now = (): Started | null => currentSession?.() ? current : null;
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, now, now);
}

export interface Draft { text: string; /** the repository chosen beside the words; "" is a new app */ pick: string }
let draft: { entry: Draft; sameSession: () => boolean } | null = null;
/** Words typed on Home, and the repository chosen for them, that follow the person into New work: kept in memory, read once. */
export function keepDraft(d: Draft): void { draft = { entry: d, sameSession: browserSession() }; }
export function takeDraft(): Draft | null { const d = draft; draft = null; return d?.sameSession() ? d.entry : null; }
export function clearStartMemory(): void { draft = null; clearStarted(); }

/** Who is signed in here, as the Hub says; null when it cannot say. */
async function seatNow(token: string | null): Promise<string[] | null> {
  const { status, body } = await probeWhoami(), who = body as Partial<WhoAmI> | null;
  return (status === 404 && !token?.startsWith("lkt_")) || (status === 200 && who?.kind === "owner") ? ["owner"]
    : status === 200 && who?.kind === "user" && who.org && who.user ? [who.org, who.user] : null;
}

/** Words that look like a secret are never written to storage. */
const SECRET = /lk[tbr]_|glpat-|[sr]k_(live|test)_|npm_[A-Za-z0-9]{20}|hf_[A-Za-z0-9]{20}|AccountKey=|gh[pousr]_[A-Za-z0-9]|github_pat_|sk-[A-Za-z0-9_-]{16}|xox[abposr]-|xapp-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30}|eyJ[A-Za-z0-9_-]{10,}\.|PRIVATE KEY|:\/\/[^\s/:@]+:[^\s/@]+@|bearer\s+[A-Za-z0-9._~+/-]{16}|(password|passwd|passphrase|secret|token|api[_ -]?key)["']?\s*(is\s+|[:=]\s*)["']?[^\s"']{6}/i;
const wordsIn = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(wordsIn) : []);
/** May these words be written to storage? A form kept as JSON escapes its quotes and line ends, so each of its values is read as typed as well. */
export const keepable = (text: string): boolean => [text, ...wordsIn(draftFields(text))].every((t) => !SECRET.test(t));
const held = new Map<string, string>(); // also kept in memory, so a remount never waits on storage
const DRAFT = "loki.draft.v1.";

/** Unsent words that survive a reload, going back and signing in again. Kept in this tab (sessionStorage) under the signed-in person, so nobody else is shown them.
 *  set("") clears it; forget() drops the stored copy and leaves the words on screen. */
export function useDraft(name: string): [string, (text: string) => void, () => void] {
  const [state, setState] = useState<{ name: string; text: string }>({ name, text: "" });
  const at = useRef<{ name: string; key: string | null; same: () => boolean; typed: string | null }>({ name, key: null, same: () => false, typed: null });
  if (at.current.name !== name) at.current = { name, key: null, same: () => false, typed: null };
  const write = (key: string, text: string): void => {
    if (text) held.set(key, text); else held.delete(key);
    try {
      if (text && keepable(text)) sessionStorage.setItem(key, text);
      else sessionStorage.removeItem(key);
    } catch { /* storage blocked: the words stay in memory */ }
  };
  useEffect(() => {
    const mine = at.current, same = browserSession(), token = authToken(), hub = base();
    void seatNow(token).then((seat) => {
      if (!seat || !same() || at.current !== mine) return;
      mine.key = DRAFT + JSON.stringify([hub, seat, name]);
      mine.same = same;
      if (mine.typed !== null) { write(mine.key, mine.typed); return; }
      let kept = held.get(mine.key) ?? "";
      if (!kept) try { kept = sessionStorage.getItem(mine.key) ?? ""; } catch { /* storage blocked */ }
      if (kept) setState({ name, text: kept });
    }, () => undefined);
  }, [name]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = useCallback((text: string): void => {
    const mine = at.current;
    mine.typed = text;
    setState({ name: mine.name, text });
    if (mine.key && mine.same()) write(mine.key, text);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const forget = useCallback((): void => {
    const mine = at.current;
    mine.typed = "";
    if (mine.key && mine.same()) write(mine.key, "");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return [state.name === name ? state.text : "", set, forget];
}

/** A form kept as one draft: the fields that useDraft held as JSON, or none. */
export function draftFields(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
}

const REQUEST_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type OperationKind = "playbook" | "change_update";
type OperationScope = { key: string; current(): boolean };

async function operationScope(kind: OperationKind, target: string): Promise<OperationScope> {
  const token = authToken(), hub = base();
  const current = () => authToken() === token && base() === hub;
  const seat = await seatNow(token);
  if (!seat || !current() || !globalThis.crypto?.subtle) throw new Error("Hub could not confirm your sign-in for request recovery.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([hub, seat, kind, target])));
  if (!current()) throw new Error("Your sign-in changed. Reopen this action.");
  return { current, key: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") };
}

/** An IndexedDB transaction reserves the operation across tabs. Only the opaque scope and request reference are stored. */
function operationReference(scope: OperationScope, edit?: (before: string | null) => string | null): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error("Hub could not retain the request reference. Check browser site storage."));
    if (!scope.current() || !globalThis.indexedDB) return unavailable();
    const opening = indexedDB.open("loki-operation-references", 1);
    let blocked = false;
    opening.onblocked = () => { blocked = true; unavailable(); };
    opening.onerror = unavailable;
    opening.onupgradeneeded = () => opening.result.createObjectStore("pending");
    opening.onsuccess = () => {
      const db = opening.result;
      if (blocked) { db.close(); return; }
      let next: string | null = null;
      try {
        const tx = db.transaction("pending", edit ? "readwrite" : "readonly"), table = tx.objectStore("pending");
        const read = table.get(scope.key);
        tx.onabort = () => { db.close(); unavailable(); };
        tx.oncomplete = () => { db.close(); if (scope.current()) resolve(next); else unavailable(); };
        read.onsuccess = () => {
          const prior: unknown = read.result;
          if (!scope.current() || (prior !== undefined && (typeof prior !== "string" || !REQUEST_ID.test(prior)))) { tx.abort(); return; }
          const old = typeof prior === "string" ? prior : null;
          next = edit ? edit(old) : old;
          if (edit && next !== old) {
            if (next) table.put(next, scope.key);
            else table.delete(scope.key);
          }
        };
      } catch { db.close(); unavailable(); }
    };
  });
}

export function usePendingOperation(kind: OperationKind, target: string, enabled: boolean) {
  const [scope, setScope] = useState<OperationScope | null>(null);
  const [request, setRequest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void operationScope(kind, target).then(async (at) => {
      const ref = await operationReference(at);
      if (live) { setScope(at); setRequest(ref); setError(null); }
    }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [kind, target, enabled]);
  const reserve = async (): Promise<{ id: string; fresh: boolean }> => {
    if (!scope?.current()) throw new Error("Request recovery is unavailable for this sign-in.");
    const id = newRequestId();
    const saved = await operationReference(scope, (old) => old ?? id);
    if (!saved) throw new Error("Hub could not retain the request reference.");
    setRequest(saved);
    return { id: saved, fresh: saved === id };
  };
  const finish = async (id: string): Promise<void> => {
    if (!scope?.current()) throw new Error("Your sign-in changed. Reopen this action.");
    setRequest(await operationReference(scope, (old) => old === id ? null : old));
  };
  return { request: enabled && scope?.current() ? request : null, ready: enabled && !!scope?.current(), error, reserve, finish };
}
