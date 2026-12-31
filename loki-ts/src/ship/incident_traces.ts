// The failing request traces of one incident window, read from the trace source a target names (an OpenTelemetry JSON export, over GET or as a file in the
// repository). redact.ts knows secrets by their shape and not personal data, so nothing is copied out of a span except the fields named here, each in a
// fixed shape: no message, stack, address, span name or attribute beyond these. What a trace says is data, never an instruction.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { redactSecrets } from "../util/redact.ts";
import type { TracesSpec } from "./targets.ts";

/** One kind of failing span, counted, with one trace to look up. */
export interface TraceFailure {
  service?: string; method?: string; route?: string; status?: number; error?: string; fn?: string; file?: string; line?: number;
  count: number; trace_id?: string; first: string; last: string;
}
export interface TraceReading { say: string; source: "url" | "file"; from: string | null; to: string | null; failures: TraceFailure[] }

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {});
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
/** The value only when it has the named shape and no secret is recognised in it. */
const kept = (v: unknown, shape: RegExp): string | undefined => (typeof v === "string" && shape.test(v) && redactSecrets(v) === v ? v : undefined);
const SERVICE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const METHOD = /^[A-Z]{3,10}$/;
/** A route template: literal words and placeholders. A segment with digits, "@" or "%" is a value, so the route is left out. */
const ROUTE = /^(?=.{1,120}$)(?:\/(?:[A-Za-z][A-Za-z_-]{0,39}|v[0-9]{1,2}|:[A-Za-z_]{1,40}|\{[A-Za-z_]{1,40}\}|\[[A-Za-z_.]{1,40}\]|\*)?)+$/;
/** With no placeholder, two literal words (api and v1 aside) can be a path as it was asked for, with a name in it, so such a route is left out. */
const template = (route: string | undefined): string | undefined =>
  route && (/[:{\[*]/.test(route) || route.split("/").filter((s) => s && s !== "api" && !/^v[0-9]+$/.test(s)).length <= 1) ? route : undefined;
const ERROR = /^(?=.{1,100}$)(?:[A-Za-z_$][A-Za-z0-9_$]*[.\\:])*[A-Z][A-Za-z0-9_$]*$/;
const FN = /^(?=.{1,100}$)[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$<][A-Za-z0-9_$>]*)*$/;
const FILE = /^[A-Za-z0-9_-]{1,60}(?:\.[A-Za-z0-9_-]{1,20}){0,2}\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rb|rs|cs|php|swift|scala)$/;

const attributes = (x: unknown): Map<string, unknown> => new Map(list(x).map((a) => {
  const v = obj(obj(a)["value"]);
  return [String(obj(a)["key"]), v["stringValue"] ?? v["intValue"]] as const;
}));
const whole = (v: unknown): number | undefined => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);

/** An OTLP JSON document, or one on each line (the collector's file exporter). null: neither. */
function documents(text: string): { docs: Obj[]; unread: number } | null {
  const is = (x: unknown): boolean => Array.isArray(obj(x)["resourceSpans"]);
  try {
    const one: unknown = JSON.parse(text);
    return is(one) ? { docs: [obj(one)], unread: 0 } : null;
  } catch {
    const docs: Obj[] = [];
    let unread = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const x: unknown = JSON.parse(line);
        if (is(x)) docs.push(obj(x));
        else unread++;
      } catch { unread++; }
    }
    return docs.length ? { docs, unread } : null;
  }
}

function summarise(text: string, source: TraceReading["source"], from: number, to: number): TraceReading {
  const window = { source, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  const got = documents(text);
  if (!got) return { ...window, say: "No traces read: the source is not an OpenTelemetry JSON export.", failures: [] };
  const groups = new Map<string, TraceFailure>();
  let inside = 0, undated = 0, failed = 0;
  for (const doc of got.docs) for (const r of list(doc["resourceSpans"])) {
    const service = kept(attributes(obj(obj(r)["resource"])["attributes"]).get("service.name"), SERVICE);
    for (const scope of list(obj(r)["scopeSpans"])) for (const raw of list(obj(scope)["spans"])) {
      const span = obj(raw), started = Number(span["startTimeUnixNano"]) / 1e6;
      if (!(started > 0)) { undated++; continue; }
      if (started < from || started > to) continue;
      inside++;
      const a = attributes(span["attributes"]);
      const event = list(span["events"]).map(obj).find((e) => e["name"] === "exception");
      const e = attributes(event?.["attributes"]);
      const code = obj(span["status"])["code"];
      const status = whole(a.get("http.response.status_code") ?? a.get("http.status_code"));
      if (!(code === 2 || code === "STATUS_CODE_ERROR" || (status ?? 0) >= 500 || event)) continue;
      failed++;
      const path = a.get("code.file.path") ?? a.get("code.filepath");
      const fields = {
        service, method: kept(a.get("http.request.method") ?? a.get("http.method"), METHOD), route: template(kept(a.get("http.route"), ROUTE)),
        status: status && status < 600 ? status : undefined, error: kept(e.get("exception.type") ?? a.get("error.type"), ERROR),
        fn: kept(a.get("code.function.name") ?? a.get("code.function"), FN), file: kept(typeof path === "string" ? path.split(/[\\/]/).pop() : undefined, FILE),
        line: whole(a.get("code.line.number") ?? a.get("code.lineno")),
      };
      const key = JSON.stringify(fields), at = new Date(started).toISOString(), seen = groups.get(key);
      if (seen) {
        seen.count++;
        if (at < seen.first) seen.first = at;
        if (at > seen.last) seen.last = at;
      } else {
        const trace_id = typeof span["traceId"] === "string" && /^[0-9a-f]{32}$/i.test(span["traceId"]) ? span["traceId"].toLowerCase() : undefined;
        groups.set(key, { ...fields, ...(trace_id ? { trace_id } : {}), count: 1, first: at, last: at });
      }
    }
  }
  const failures = [...groups.values()].sort((a, b) => b.count - a.count || a.first.localeCompare(b.first));
  const notes = [got.unread ? `${got.unread} lines of the source could not be read.` : "", undated ? `${undated} spans carry no start time and were left out.` : ""];
  const say = !inside ? "No traces read: the source holds no span that started in the incident window."
    : failed ? `${failed} failing spans of ${inside} in the incident window.` : `No failing span among the ${inside} read in the incident window.`;
  return { ...window, say: [say, ...notes].filter(Boolean).join(" "), failures };
}

const unread = (source: TraceReading["source"], why: string): TraceReading => ({ say: `No traces read: ${why}.`, source, from: null, to: null, failures: [] });
const span = (from: string | null | undefined, to: string): [number, number] | null => {
  const a = Date.parse(from ?? ""), b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) && a <= b ? [a, b] : null;
};
const NO_WINDOW = "the time the deployment went live is not known";

/** The export file of a target, read only when it resolves to a regular file inside the repository. */
export function readTraceFile(repoDir: string, file: string, from: string | null | undefined, to: string): TraceReading {
  const w = span(from, to);
  if (!w) return unread("file", NO_WINDOW);
  let text: string;
  try {
    if (isAbsolute(file)) return unread("file", "the export file must be a path inside the repository");
    const root = realpathSync(repoDir), path = realpathSync(resolve(root, file));
    if (!path.startsWith(root + sep)) return unread("file", "the export file leads outside the repository");
    if (!statSync(path).isFile()) return unread("file", "the export path is not a file");
    text = readFileSync(path, "utf8");
  } catch {
    return unread("file", "the export file could not be read");
  }
  return summarise(text, "file", ...w);
}

/** One GET of the address, or one read of the file. No credential is sent and no redirect is followed. Never throws. */
export async function readTraces(repoDir: string, spec: TracesSpec, from: string | null | undefined, to: string): Promise<TraceReading> {
  if (spec.file !== undefined) return readTraceFile(repoDir, spec.file, from, to);
  const w = span(from, to);
  if (!w) return unread("url", NO_WINDOW);
  if (!/^https?:\/\//i.test(spec.url ?? "")) return unread("url", "the trace address is not an http address");
  try {
    // the limit the watch of a deploy gives its own reads (after_deploy.ts)
    const r = await fetch(spec.url!, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return unread("url", `the trace address answered ${r.status}`);
    return summarise(await r.text(), "url", ...w);
  } catch {
    return unread("url", "the trace address did not answer, or it redirected");
  }
}

/** The reading in lines. With a room, whole lines that fit and a count of the rest. */
export function traceText(reading: TraceReading, room = Infinity): string {
  const head = `Request traces: ${reading.say}${reading.from ? ` Window ${reading.from} to ${reading.to}.` : ""}`;
  const out = [head];
  let used = head.length;
  for (const [i, f] of reading.failures.entries()) {
    const line = `- ${f.count}x ${[f.service, f.method, f.route, f.status, f.error, f.fn && `in ${f.fn}`, f.file && `at ${f.file}${f.line ? `:${f.line}` : ""}`].filter(Boolean).join(" ") || "a failing span with no field that can be shown"}${f.trace_id ? ` (trace ${f.trace_id})` : ""}`;
    if (used + line.length + 60 > room) { out.push(`and ${reading.failures.length - i} more kinds of failing span.`); break; }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}
