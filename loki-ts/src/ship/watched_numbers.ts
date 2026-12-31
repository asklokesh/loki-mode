// Read-only watch of the numbers a team declares for a target (latency, data integrity, running cost) and of the availability of the live address
// after a deploy. New file: after_deploy.ts decides what the findings mean; this reads them and keeps the dated readings. An unreadable number is unknown.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { healthTries, probeHealth } from "./record.ts";
import type { AvailabilitySpec, ErrorsSpec, WatchedNumberSpec } from "./targets.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The field of a JSON answer to a plain GET (dots go deeper). Undefined when the address gives no answer that can be read. */
export async function readField(url: string, field: string, token?: string): Promise<unknown> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return undefined;
    let v: unknown = await r.json();
    for (const k of field.split(".")) v = (v as Record<string, unknown> | null)?.[k];
    return v;
  } catch {
    return undefined;
  }
}

/** The monitor token goes only to the server the target's own error count is read from, never to another address a number names. */
export function tokenForNumber(spec: { url: string }, errors: ErrorsSpec | undefined, secrets: Record<string, string>): string | undefined {
  const token = secrets["MONITOR_TOKEN"];
  if (!token || !errors) return undefined;
  const to = URL.parse(spec.url)?.origin;
  return to && to === URL.parse(errors.url)?.origin ? token : undefined;
}

export interface NumberReading { at: string; value: number | null; state: "within" | "over" | "unknown" }
/** One read of one declared number, now. Over: past the limit in its direction. Unknown: no number was read. */
export async function readWatched(spec: WatchedNumberSpec, token?: string): Promise<NumberReading> {
  const v = await readField(spec.url, spec.field, token);
  const value = typeof v === "number" && Number.isFinite(v) ? v : null;
  const state = value === null ? "unknown" : (spec.direction === "max" ? value <= spec.limit : value >= spec.limit) ? "within" : "over";
  return { at: new Date().toISOString(), value, state };
}

/** What earlier deploys read: the first and the last known value. Missing when there is none. */
export interface Drift { first: { at: string; value: number }; previous: { at: string; value: number }; readings: number }
export interface NumberResult {
  name: string; kind: WatchedNumberSpec["kind"] | null; unit: string | null; direction: "max" | "min"; limit: number;
  value: number | null; state: NumberReading["state"]; samples: { at: string; value: number | null }[]; drift: Drift | null; note: string;
}
export interface AvailabilityResult {
  target: number; ratio: number | null; samples: number; answered: number; window_s: number; at: string;
  state: "met" | "not met" | "unknown"; drift: Drift | null; note: string;
}

/** Where the dated readings of a series are kept, one JSON line each. site tells one installation from another; source the address and field read. */
export interface Series { file: string; site: string }
const keyOf = (site: string, name: string, source: string): string => createHash("sha256").update(JSON.stringify([site, name, source])).digest("hex").slice(0, 24);

/** The earlier known readings of a series, then these added to it. A file that cannot be read or written costs the history only, never the check. */
function keep(series: Series | null, name: string, source: string, readings: readonly { at: string; value: number | null }[]): Drift | null {
  if (!series) return null;
  const key = keyOf(series.site, name, source);
  const before: { at: string; value: number }[] = [];
  try {
    for (const text of readFileSync(series.file, "utf8").split("\n")) {
      try {
        const l = JSON.parse(text) as { key?: unknown; at?: unknown; value?: unknown };
        if (l.key === key && typeof l.at === "string" && typeof l.value === "number") before.push({ at: l.at, value: l.value });
      } catch { /* a cut line */ }
    }
  } catch { /* no history yet */ }
  try {
    mkdirSync(dirname(series.file), { recursive: true });
    appendFileSync(series.file, readings.map((r) => `${JSON.stringify({ key, name, at: r.at, value: r.value })}\n`).join(""));
  } catch { /* the record of this deploy still holds the readings */ }
  return before.length ? { first: before[0]!, previous: before[before.length - 1]!, readings: before.length } : null;
}
const driftWords = (d: Drift | null): string => d ? `; earlier ${d.first.value} on ${d.first.at.slice(0, 10)}, last ${d.previous.value} on ${d.previous.at.slice(0, 10)} (${d.readings} kept readings)` : "; no earlier reading is kept";

/** Reads each declared number. One with window_s is read now and again after it; one without is read once after `after` (the other watches) ends.
 *  `skip` names why nothing is read. */
export function watchNumbers(specs: readonly WatchedNumberSpec[], a: { errors: ErrorsSpec | undefined; secrets: Record<string, string>; series: Series | null; after: Promise<unknown>; skip?: string }): Promise<NumberResult[]> {
  return Promise.all(specs.map(async (spec) => {
    const read: NumberReading[] = [];
    const token = tokenForNumber(spec, a.errors, a.secrets);
    if (!a.skip) {
      if (spec.window_s) {
        read.push(await readWatched(spec, token));
        await sleep(spec.window_s * 1000);
      } else await a.after;
      read.push(await readWatched(spec, token));
    }
    const samples = read.map(({ at, value }) => ({ at, value }));
    const state = read.some((r) => r.state === "over") ? "over" : !read.length || read.some((r) => r.state === "unknown") ? "unknown" : "within";
    const value = read[read.length - 1]?.value ?? null;
    const drift = keep(a.series, spec.name, `${spec.url}\n${spec.field}`, samples);
    const unit = spec.unit ? ` ${spec.unit}` : "";
    const bound = `limit ${spec.direction === "max" ? "at most" : "at least"} ${spec.limit}${unit}`;
    const seen = samples.map((s) => (s.value === null ? "not read" : `${s.value}${unit}`)).join(" then ");
    const note = a.skip ? `${spec.name}: unknown, ${a.skip}`
      : `${spec.name}: ${seen}, ${bound}, ${state === "over" ? "past the limit" : state === "within" ? "within the limit" : "unknown because it could not be read"}${driftWords(drift)}`;
    return { name: spec.name, kind: spec.kind ?? null, unit: spec.unit ?? null, direction: spec.direction, limit: spec.limit, value, state, samples, drift, note };
  }));
}

/** Asks the health address once per interval (LOKI_DEPLOY_HEALTH_INTERVAL) through the window and records the share that answered 2xx.
 *  With no window there is one sample, which is not a ratio anything can be judged by. */
export async function watchAvailability(spec: AvailabilitySpec, a: { url: string | null; window_s: number; series: Series | null; env: NodeJS.ProcessEnv; skip?: string }): Promise<AvailabilityResult> {
  let samples = 0, answered = 0;
  const skip = a.skip ?? (a.url ? undefined : "no address is set for this environment");
  if (!skip) {
    const once = { ...a.env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "1" };
    const wait = Math.max(1, healthTries(a.env).interval) * 1000;
    const end = Date.now() + a.window_s * 1000;
    for (;;) {
      samples++;
      if ((await probeHealth(a.url!, "", once)).ok) answered++;
      const left = end - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(wait, left));
    }
  }
  const at = new Date().toISOString();
  const ratio = samples > 1 ? answered / samples : null;
  const state = ratio === null ? "unknown" : ratio >= spec.target ? "met" : "not met";
  const drift = keep(a.series, "availability", a.url ?? "", [{ at, value: ratio }]);
  const note = skip ? `availability: unknown, ${skip}`
    : ratio === null ? `availability: unknown, ${samples} health sample (no watch window is set)`
      : `availability: ${answered} of ${samples} health samples answered in ${a.window_s} seconds (${ratio.toFixed(4)}), target ${spec.target}, ${state}${driftWords(drift)}`;
  return { target: spec.target, ratio, samples, answered, window_s: a.window_s, at, state, drift, note };
}
