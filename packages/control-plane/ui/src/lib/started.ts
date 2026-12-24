// What was started and where to follow it, kept after the start box has left the page (the first screen turns into Needs you, a dialog closes).
// Module state, not storage: a reload forgets it, and the work itself is on the Work page. noteStarted also reads the start's poll address until a
// run is known, so the line can link to the run's own page. startView (model.ts) reads the answer, as every other start click does.
import { useSyncExternalStore } from "react";
import { getStartRequest, type StartAck } from "../api";
import { startView } from "./model";

export interface Started { what: string; kind: "app" | "issue" | "idea" | "goal"; where: string | null; folder: string | null; poll: string | null; run: { source_id: string; run_id: string } | null; phase: "starting" | "running" | "queued" | "refused" | "exited"; said: string | null; at: number }

const GIVE_UP_MS = 15 * 60_000, FAST_MS = 1500, SLOW_MS = 10_000, FAST_FOR_MS = 90_000;
let current: Started | null = null, timer: ReturnType<typeof setTimeout> | null = null, gen = 0;
const subs = new Set<() => void>();
const set = (s: Started | null): void => { current = s; for (const f of subs) f(); };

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
    const done = (): boolean => current!.run !== null || current!.phase === "refused" || current!.phase === "exited" || current!.phase === "queued";
    if (done() || Date.now() - from > GIVE_UP_MS) return;
    getStartRequest(address).then((r) => { if (my === gen && current) set({ ...current, ...read(r) }); }, () => undefined)
      .finally(() => { if (my === gen && current && !done()) poll(my, address, from); });
  }, Date.now() - from < FAST_FOR_MS ? FAST_MS : SLOW_MS);
}

/** Remembers a start: what, where and the poll address. The latest start replaces an earlier one. */
export function noteStarted(s: Started): void {
  gen++;
  if (timer) clearTimeout(timer);
  set(s);
  const done = s.run !== null || s.phase === "refused" || s.phase === "exited" || s.phase === "queued";
  if (s.poll && !done) poll(gen, s.poll, s.at);
}

/** A start's answer as a Started: the first sentence typed, the kind, where, the folder from the answer and the poll address. */
export function startedFrom(ack: StartAck, o: { text: string; kind: Started["kind"]; where: string | null }): Started {
  return { what: firstSentence(o.text), kind: o.kind, where: o.where, folder: ack.folder ?? null, poll: ack.poll ?? null, at: Date.now(), ...read(ack) };
}

export function clearStarted(): void { gen++; if (timer) clearTimeout(timer); timer = null; set(null); }

export function useStarted(): Started | null {
  const now = (): Started | null => current;
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, now, now);
}

export interface Draft { text: string; /** the repository chosen beside the words; "" is a new app */ pick: string }
let draft: Draft | null = null;
/** Words typed on Home, and the repository chosen for them, that follow the person into New work: kept in memory, read once. */
export function keepDraft(d: Draft): void { draft = d; }
export function takeDraft(): Draft | null { const d = draft; draft = null; return d; }
