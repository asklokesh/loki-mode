// CP-02 shipper (docs/v10/CONTROL-PLANE.md section 5). Reads events.jsonl (the spool, never written here) and POSTs
// batches to /v1/ingest. Progress lives in ship.json next to the log. Never throws: a failure returns ok:false.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseEvents } from "../../../../loki-ts/src/engine10/events.ts";
import type { EventEnvelope } from "../../../../loki-ts/src/engine10/types.ts";
import { background } from "../server/error_words.ts";
import { redactEnvelope } from "../../../../loki-ts/src/util/redact.ts";

export const BATCH = 200;
const MAX_BYTES = 800_000; // the service rejects a body over 1 MB

/** sha256(hostname NUL realpath(repo)), 16 hex. No raw path or hostname leaves the machine. */
export function sourceId(repoDir: string): string {
  let real = repoDir;
  try { real = realpathSync(repoDir); } catch { /* keep as given */ }
  return createHash("sha256").update(`${hostname()}\0${real}`).digest("hex").slice(0, 16);
}

/** #955: the source a run's events are sent under. A run that went on on another machine keeps the source it began with (the file `source` in its run
 *  folder, written when it was handed over), so the Hub holds one record of it; every other run has its folder's own. */
export const RUN_SOURCE_FILE = "source";
export function runSource(runDir: string, repoDir: string): string {
  try {
    const kept = readFileSync(join(runDir, RUN_SOURCE_FILE), "utf8").trim();
    if (/^[0-9a-f]{16}$/.test(kept)) return kept;
  } catch { /* not a run that was handed over */ }
  return sourceId(repoDir);
}

const redactEvent = (e: EventEnvelope): EventEnvelope => redactEnvelope(e); // Q17-05b: the same redaction the engine wrote with, so it is a no-op on an engine-written line

/** Backoff 1, 2, 4 ... 60 s with up to 25% jitter. */
export const backoffMs = (failures: number, rnd: () => number = Math.random): number =>
  Math.min(60_000, 1000 * 2 ** Math.max(0, failures - 1)) * (1 + 0.25 * rnd());

export interface ShipState { acked_seq: number; url: string }
export function readShip(runDir: string, url: string): ShipState {
  try {
    const s = JSON.parse(readFileSync(join(runDir, "ship.json"), "utf8")) as Partial<ShipState>;
    if (s.url === url && Number.isInteger(s.acked_seq)) return { acked_seq: s.acked_seq as number, url };
  } catch { /* none or corrupt: start over; the server dedupes */ }
  return { acked_seq: -1, url };
}
function writeShip(runDir: string, s: ShipState): void {
  const tmp = join(runDir, `ship.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(s) + "\n");
  renameSync(tmp, join(runDir, "ship.json"));
}

export interface ShipOpts {
  runDir: string; // <repo>/.loki/runs/<id>
  url: string; // base URL of the control plane
  source: string;
  token?: string | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch | undefined; // tests
}
export interface ShipResult { ok: boolean; sent: number; acked_seq: number; pending: number }

/** One pass: ship every event above acked_seq. ship.json is written only after a 2xx (or a 409, which a retry cannot fix). */
export async function shipRun(o: ShipOpts): Promise<ShipResult> {
  const st = readShip(o.runDir, o.url);
  let raw = "";
  try {
    if (hasSpool(o.runDir)) raw = readFileSync(join(o.runDir, "events.jsonl"), "utf8");
  } catch { return { ok: false, sent: 0, acked_seq: st.acked_seq, pending: 0 }; }
  const all = parseEvents(raw); // invalid lines (for example a tamper forgery) are never sent: the service 400s a whole batch on one
  const todo = all.filter((e) => e.seq > st.acked_seq).sort((a, b) => a.seq - b.seq);
  if (todo.length === 0) return { ok: true, sent: 0, acked_seq: st.acked_seq, pending: 0 };
  const run_id = todo[0]!.run;
  const f = o.fetchImpl ?? fetch;
  let sent = 0;
  const fail = (): ShipResult => ({ ok: false, sent, acked_seq: st.acked_seq, pending: todo.length - sent });
  for (let i = 0; i < todo.length;) {
    const batch: EventEnvelope[] = [];
    for (let bytes = 0; i < todo.length && batch.length < BATCH; i++) {
      bytes += JSON.stringify(todo[i]).length;
      if (batch.length > 0 && bytes > MAX_BYTES) break;
      batch.push(redactEvent(todo[i]!));
    }
    try {
      const r = await f(`${o.url.replace(/\/+$/, "")}/v1/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
        body: JSON.stringify({ source: o.source, run_id, events: batch }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      });
      if (!r.ok && r.status !== 409) return fail();
      // a redirect can turn the POST into a GET of a sign-in page that says 200: only the service's own answer counts then
      if (r.ok && r.redirected && typeof ((await r.json()) as { last_seq?: unknown }).last_seq !== "number") return fail();
    } catch { return fail(); }
    st.acked_seq = batch[batch.length - 1]!.seq;
    sent += batch.length;
    try { writeShip(o.runDir, st); } catch { return fail(); }
  }
  return { ok: true, sent, acked_seq: st.acked_seq, pending: 0 };
}

export const shipEnabled = (env: NodeJS.ProcessEnv): string | null => env.LOKI_CONTROL_URL || null;
export const hasSpool = (runDir: string): boolean => existsSync(join(runDir, "events.jsonl"));

/** Fire-and-forget ship loop: an unref'd timer with backoff; never throws. A tick reads the log again only when its size or time differs
 *  from the last pass that sent everything to this address. The stamp is taken before the read, so a line appended during a pass is seen next tick. */
export function startShipLoop(o: Omit<ShipOpts, "timeoutMs">): void {
  let failures = 0, nextAt = 0, busy = false, done = "";
  const stamp = (): string => {
    try { const s = statSync(join(o.runDir, "events.jsonl")); return `${o.url} ${s.size} ${s.mtimeMs}`; } catch { return ""; }
  };
  const tick = async (): Promise<void> => {
    if (busy || Date.now() < nextAt) return;
    const now = stamp();
    if (now !== "" && now === done) return;
    busy = true;
    try {
      const r = await shipRun({ ...o, timeoutMs: 5000 });
      if (r.ok && r.pending === 0) done = now;
      failures = r.ok ? 0 : failures + 1;
      nextAt = r.ok ? 0 : Date.now() + backoffMs(failures);
    } catch (e) { failures++; background("sending a run to the Hub", e); nextAt = Date.now() + backoffMs(failures); } finally { busy = false; }
  };
  setInterval(() => void tick(), 300).unref();
}
