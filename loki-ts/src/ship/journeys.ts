// The standing journeys of a repository: what a person confirmed must keep working, each with one check file. A journey counts only while a signed line of the
// ship record carries the hash of its complete definition and check, and only after its check was seen to fail with the feature taken away. The words are data: never run,
// never put on a command line. The check runs on the one engine of features/app_proof.ts.
// New file: no module knows a repository's standing journeys; features/app_proof.ts owns the lines of one run.
import { createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { appAnswers, routeDrops, runScript, stubbedApp, type Outcome, type ProveOptions } from "../features/app_proof.ts";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { repeatedName } from "../util/receipt_signer.ts";
import { ensureSub, repoId, withGate, writeAtomic } from "../util/repo_record.ts";
import { safeGit } from "../util/safe_git.ts";
import { exceededErrorAllowance, readCount } from "./after_deploy.ts";
import type { JourneyFinding, JourneyFindingKind } from "../measures/types.ts";
import { standingLinks, withCorrections, type LinkEnd, type LinkKind, type LinkRef, type LinkRow, type LinkSource, type LinkView } from "./journey_links.ts";
import { JOURNEYS_EVERY, readRecords } from "./deliver.ts";
import { JOURNEYS_DIR, JOURNEYS_FILE } from "../util/test_guard.ts";
import { actIds, appendShip, effectBytes, isMove, paymentDeployScope, paymentIncidentOrigin, shipFile, newShipId, personOf, readShip, readShipJournal, sessionProblem, shipRecordDir, type Environment, type PaymentIncidentScope, type ReadLine } from "./ledger.ts";
import { productionPolicy } from "./targets.ts";

export { JOURNEYS_DIR, JOURNEYS_FILE };
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const NOT_PROPOSING = "Not built yet: proposing journeys. Write the journey and its check by hand, then confirm it.";
const UNREADABLE = "The journeys of this repository could not be read, so nothing merges without a reviewer.";
export const OWNER_CHANGED = "The active deployment could not be confirmed. Check the target and its installation ID before proceeding.";
export const NONE_CONFIRMED = "No journey is confirmed for this repository, so a person merges every change.";

/** The owner's read-only examples. The same route must distinguish both sides of one declared input. */
export interface CustomerCoverage {
  files: string[];
  path: string;
  input: string;
  limit?: number;
  range?: { min: number; max: number } & ({ kind: "threshold" } |
    { kind: "linear"; multiplier: number; offset: number; prefix: string; suffix: string });
  cases: { value: number | string; status: number; body: string }[];
}
interface Observation { input: string; status: number; body: string }
const BOOTED = Symbol("detached journey checkout");
export interface Journey { coverage?: CustomerCoverage; id: string; words: string; expected: string; wrong: string[]; kind: "http" | "browser"; routes: string[]; check: string; sha256: string }
export interface JourneysFile { v: 1; journeys: Journey[] }
export type JourneyState = "proposed" | "confirmed" | "changed";
export interface JourneyResult { mismatch?: string; ok: boolean | null; say: string; at: string; commit: string | null; /** it failed on a connection that was closed, not on a wrong answer */ dropped?: true }
export interface JourneyView extends Journey { review?: string; confirmation: string | null; state: JourneyState; by: string | null; at: string | null; shown_to_fail: JourneyResult | null; head: JourneyResult | null; live: (JourneyResult & { target: string }) | null; flaky: boolean; counts: boolean; can: ("confirm" | "remove" | "check")[]; say: string }
export interface JourneysState { repo: string; journeys: JourneyView[]; confirmed: number; shown_to_fail: number; can: ("propose")[]; say: string }
interface LiveSite { target: string; environment: Environment; setup: string; rehearsal?: boolean; previous?: { commit: string; deploy: string } }
export interface JourneysAnswer { report?: ReportPin; observed?: number; confirmed: number; shown_to_fail: number; passing: number; may: boolean; reasons: string[] }

/** Each observation belongs to a single signed confirmation, including its complete journey definition. */
interface Stored { confirmation: string; flaky: boolean; shown_to_fail: JourneyResult | null; at: Record<string, JourneyResult & { target?: string; proven?: true }>; }

const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
const checkPath = (id: string): string => `${JOURNEYS_DIR}/${id}.mjs`;

export function journeyHash(j: Journey): string {
  return sha256(JSON.stringify({ coverage: j.coverage && expanded(j.coverage), check: j.check, expected: j.expected, id: j.id, kind: j.kind, routes: j.routes, sha256: j.sha256, words: j.words, wrong: j.wrong }));
}

/** A review of the actual check and the last decision in this checkout. This is a freshness check, never authority. */
function reviewOf(dir: string, repo: string, j: Journey, sha: string, line?: ReadLine): string {
  return sha256(JSON.stringify([realpathSync(dir), repo, journeyHash(j), sha, line?.id]));
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
/** Only an explicit review can extend the owner's examples. Never infer a rule from two passing answers. */
function expanded(c: CustomerCoverage): CustomerCoverage | null {
  const r = c.range;
  if (r === undefined) return c;
  if (!r || c.limit === undefined || !Number.isSafeInteger(r.min) || !Number.isSafeInteger(r.max) ||
      r.min > c.limit || r.max <= c.limit || r.max - r.min >= 32) return null;
  const keys = Object.keys(r).sort().join(",");
  const [low, high] = [c.cases[0]!, c.cases[1]!];
  if (r.kind === "threshold") {
    if (keys !== "kind,max,min") return null;
  } else if (r.kind !== "linear" || keys !== "kind,max,min,multiplier,offset,prefix,suffix" ||
      !Number.isSafeInteger(r.multiplier) || !Number.isSafeInteger(r.offset) || low.status !== high.status ||
      typeof r.prefix !== "string" || typeof r.suffix !== "string" || Buffer.byteLength(r.prefix + r.suffix) >= 4096) return null;
  const cases = [...c.cases];
  if (cases.some(row => typeof row.value !== "number" || row.value < r.min || row.value > r.max)) return null;
  for (let value = r.min; value <= r.max; value++) {
    const anchor = value <= c.limit ? low : high;
    let body = anchor.body;
    if (r.kind === "linear") {
      const product = r.multiplier * value, output = product + r.offset;
      if (!Number.isSafeInteger(product) || !Number.isSafeInteger(output)) return null;
      body = r.prefix + String(output) + r.suffix;
      if (Buffer.byteLength(body) > 4096) return null;
    }
    const existing = cases.find(row => row.value === value);
    if (!existing) cases.push({ value, status: anchor.status, body });
    else if (existing.status !== anchor.status || existing.body !== body) return null;
  }
  return { ...c, cases };
}

/** A coverage claim is exact, never a pattern or an address selected by the change. */
function validCoverage(c: CustomerCoverage, routes: string[]): boolean {
  if (!c || typeof c !== "object" || Object.keys(c).some(k => !["files", "path", "input", "limit", "cases", "range"].includes(k))) return false;
  if (!strings(c.files) || !c.files.length || c.files.length > 100 || new Set(c.files).size !== c.files.length ||
      c.files.some(f => !f || /[\\\u0000-\u001f*?]/.test(f) || f.split("/").some(part => !part || part === ".." || part === "."))) return false;
  if (typeof c.path !== "string" || !/^\/(?!\/)[a-zA-Z0-9._/-]*(?:\?[a-zA-Z0-9._=&-]+)?$/.test(c.path) ||
      typeof c.input !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(c.input)) return false;
  const url = new URL(c.path, "http://127.0.0.1");
  const args = [...url.searchParams.keys()];
  if (url.pathname + url.search !== c.path || routes.length !== 1 || routes[0] !== "GET " + url.pathname ||
      args.includes(c.input) || args.includes("") || new Set(args).size !== args.length) return false;
  const rows = c.cases;
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > (c.range ? 32 : 12)) return false;
  for (const r of rows) {
    if (!r || Object.keys(r).sort().join(",") !== "body,status,value" || !Number.isInteger(r.status) ||
        !(r.status >= 200 && r.status < 300 || [400,403,409,422].includes(r.status)) ||
        typeof r.body !== "string" || !r.body.trim() || Buffer.byteLength(r.body) > 4096) return false;
    if (c.limit === undefined ? typeof r.value !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(r.value) : !Number.isSafeInteger(r.value)) return false;
  }
  const [a, b] = [rows[0]!, rows[1]!];
  if (c.limit !== undefined && (!Number.isSafeInteger(c.limit) || a.value !== c.limit || b.value !== c.limit + 1)) return false;
  return new Set(rows.map(r => r.value)).size === rows.length && (a.status < 300 || b.status < 300) && (a.status !== b.status || a.body !== b.body) && expanded(c) !== null;
}

function examples(c: CustomerCoverage): Observation[] {
  const rows = expanded(c)!.cases.map(row => ({ input: String(row.value), status: row.status, body: sha256(row.body) }));
  // Rotate the second pass so every input moves, including the middle of an odd-length set.
  // Readers require this same sequence in signed observations. A single pass no longer qualifies.
  return [...rows, rows[rows.length - 1]!, ...rows.slice(0, -1)];
}

function compareCases(c: CustomerCoverage, seen: Observation[]) {
  const expected = examples(c);
  for (const repeat of seen.slice(expected.length / 2)) {
    const first = seen.find(row => row.input === repeat.input)!;
    if (first.status !== repeat.status || first.body !== repeat.body)
      return { seen, complete: false, why: "The responses for " + c.input + "=" + repeat.input + " were inconsistent across repeated reads." };
  }
  const bad = expected.find((want, i) => want.status !== seen[i]?.status || want.body !== seen[i]?.body);
  return { seen, complete: true, why: bad ? "The response for " + c.input + "=" + bad.input + " differs from the confirmed customer outcome." : null };
}

const REPORT = "loki.journey-report/1";
export interface ReportPin { payment_observed_through?: string; boundary_sha256: string; generation: number; observed_at: string; sha256: string }
/** Payment report and recovery IDs identify one immutable observation in the journal. */
export function paymentJournalLines(lines: readonly ReadLine[], boundary?: string): ReadLine[] | null {
  const seen = new Map<string, ReadLine>(), newest = new Map<string, ReadLine>(), distinct: ReadLine[] = [];
  for (const line of lines) {
    const { act, boundary_sha256, payment_expectation, payment_failure, payment_observed_through } = line.data;
    if (line.kind === "journey" && line.by === null && (boundary === undefined || boundary === boundary_sha256) &&
        (act === "payment_recovered" || act === "reported" && (payment_expectation || payment_failure || payment_observed_through !== undefined))) {
      const prior = seen.get(line.id);
      if (prior) {
        if (!isDeepStrictEqual(prior, line)) return null;
        continue;
      }
      seen.set(line.id, line);
      if (act === "reported" && typeof boundary_sha256 === "string" && payment_observed_through !== undefined) {
        const older = newest.get(boundary_sha256);
        // The historical writer already required strictly increasing generation and earliest timestamp.
        // Preserve older overlapping history, while refusing a signed row moved behind a newer row.
        if (older && !(Number(older.data.generation) < Number(line.data.generation) &&
            Date.parse(String(older.data.observed_at)) < Date.parse(String(line.data.observed_at)))) return null;
        newest.set(boundary_sha256, line);
      }
    }
    distinct.push(line);
  }
  return distinct;
}
type ReportIdentity = Pick<JourneyMonitor["request"], "target" | "environment" | "commit" | "deploy" | "rehearsal">;
const matchesReportSite = (row: ReadLine, site: ReportIdentity) => row.trusted && row.kind === "journey" && row.by === null &&
  row.data.act === "reported" && row.target === site.target && row.environment === site.environment &&
  row.commit === site.commit && row.data.deploy === site.deploy && row.data.scope !== "offline_simulation" &&
  (site.rehearsal || (row.data.scope !== "rehearsal" && row.data.rehearsal !== true));

export function reportAdmissionMatches(row: ReadLine | undefined, site: ReportIdentity, pin: ReportPin): boolean {
  return !!row && matchesReportSite(row, site) && row.data.boundary_sha256 === pin.boundary_sha256 &&
    row.data.generation === pin.generation && row.data.sha256 === pin.sha256 && row.data.observed_at === pin.observed_at &&
    row.data.payment_observed_through === pin.payment_observed_through &&
    Date.parse(pin.payment_observed_through ?? pin.observed_at) <= Date.parse(row.at) && Date.parse(row.at) <= Date.now();
}
type ReportSite = LiveSite & { provider_id?: string; deploy: string; commit: string; not_before: string };
export function journeyRequest(repoDir: string, site: ReportSite, max_age_s: number, env: NodeJS.ProcessEnv, record = shipRecordDir(repoDir, env)) {
  const journal = readShipJournal(record);
  const definitions = readFile(repoDir);
  if (!journal.complete || definitions.bad || !ID.test(site.target) || !COMMIT.test(site.commit) ||
      !Number.isFinite(Date.parse(site.not_before))) return null;
  const lines = signedLines(repoDir, env, journal.lines);
  const checks = [];
  for (const j of definitions.journeys) {
    if (!j.coverage) continue;
    const { confirmation } = stateOf(repoDir, j, lines.get(j.id));
    if (!confirmation) return null;
    checks.push({ id: j.id, confirmation, path: j.coverage.path, input: j.coverage.input,
      values: examples(j.coverage).map(row => row.input) });
  }
  if (!checks.length || checks.reduce((n, c) => n + c.values.length, 0) > 1024) return null;
  const home = resolve(env.HOME || homedir());
  const file = relative(home, join(record, "journeys", "reports", site.target + "." + site.environment + ".json"));
  if (file.startsWith("..")) return null;
  const repo = sha256(repoId(repoDir).key);
  const boundary_sha256 = sha256(JSON.stringify([REPORT, repo, site.target, site.environment, site.setup, site.deploy,
    site.commit, site.not_before, ...(site.provider_id ? [site.provider_id] : []), checks.map(c => [c.id, c.confirmation])]));
  return { schema: REPORT, repo, ...site, boundary_sha256, max_age_s, file, checks };
}

export interface JourneyMonitor { request: NonNullable<ReturnType<typeof journeyRequest>>; public_key: string; current: () => boolean }

/** Independent observations live outside the checkout. Polling the same sample never refreshes its date.
 * A later generation cannot change an earlier observation or move the observation clock backwards. */
export function readJourneyReport(repoDir: string, monitor: JourneyMonitor, env: NodeJS.ProcessEnv, record = false) {
  const request = monitor.request, root = shipRecordDir(repoDir, env);
  try {
    const bytes = effectBytes(resolve(env.HOME || homedir()), request.file, 256 * 1024);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const v = JSON.parse(text);
    if (repeatedName(text) !== null || !v || Object.keys(v).sort().join(",") !== "boundary_sha256,complete,generation,observed_at,readings,schema,signature" ||
        v.schema !== REPORT || v.boundary_sha256 !== request.boundary_sha256 || v.complete !== true ||
        !Number.isSafeInteger(v.generation) || v.generation < 1 || !Array.isArray(v.readings) ||
        typeof v.signature !== "string" || !/^[a-f0-9]{128}$/.test(v.signature) ||
        typeof v.observed_at !== "string" || new Date(v.observed_at).toISOString() !== v.observed_at ||
        Date.parse(v.observed_at) < Date.parse(request.not_before)) return null;
    let n = 0;
    const rows = new Map<string, Observation[]>();
    for (const c of request.checks) {
      const seen: Observation[] = [];
      for (const input of c.values) {
        const row = v.readings[n++];
        if (!Array.isArray(row) || row.length !== 4 || row[0] !== c.id || row[1] !== input ||
            !Number.isInteger(row[2]) || row[2] < 200 || row[2] > 599 || (row[2] >= 300 && row[2] < 400) ||
            typeof row[3] !== "string" || !/^[a-f0-9]{64}$/.test(row[3])) return null;
        seen.push({ input, status: row[2], body: row[3] });
      }
      rows.set(c.confirmation, seen);
    }
    if (n !== v.readings.length) return null;
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(monitor.public_key, "hex").toString("base64url") }, format: "jwk" });
    const message = JSON.stringify([REPORT, v.boundary_sha256, v.generation, v.observed_at, true, v.readings]);
    if (!verify(null, Buffer.from(message), key, Buffer.from(v.signature, "hex"))) return null;
    const pin: ReportPin = { boundary_sha256: v.boundary_sha256, generation: v.generation, observed_at: v.observed_at, sha256: sha256(message) };
    return admitReport(root, monitor, pin, record, { pin, rows });
  } catch { return null; }
}

export function admitReport<T>(root: string, monitor: Pick<JourneyMonitor, "request" | "current">,
    pin: ReportPin, record: boolean, result: T, payment_failure?: ReturnType<typeof import("./after_ship.ts").paymentFinding>,
    incidentScope?: PaymentIncidentScope): T | null {
  try {
    const { request } = monitor;
    const check = () => {
      const journal = readShipJournal(root);
      if (!journal.complete || !monitor.current() || (incidentScope &&
          !isDeepStrictEqual(paymentDeployScope(journal.lines, request), incidentScope))) return null;
      const lines = pin.payment_observed_through === undefined ? journal.lines : paymentJournalLines(journal.lines, pin.boundary_sha256);
      if (!lines) return null;
      const previous = lines.findLast(l => l.kind === "journey" && l.by === null &&
        l.data["act"] === "reported" && l.data["boundary_sha256"] === pin.boundary_sha256);
      const nowMs = Date.now(), observed = Date.parse(pin.observed_at), age = nowMs - observed;
      if (!Number.isFinite(age) || age < 0 || age >= request.max_age_s * 1000) return null;
      const through = pin.payment_observed_through;
      if (through !== undefined && !(observed <= Date.parse(through) && Date.parse(through) <= nowMs)) return null;
      if (previous && (!matchesReportSite(previous, request) ||
          (previous.data.sha256 === pin.sha256 && !reportAdmissionMatches(previous, request, pin)))) return null;
      if (previous && previous.data.sha256 !== pin.sha256) {
        const priorThrough = previous.data.payment_observed_through, priorObserved = Date.parse(String(previous.data.observed_at));
        // The paired journal keeps the earliest and latest times, without assigning them to publishers.
        // Disjoint windows establish that both sources advanced even if they reported in a different order.
        const priorLatest = through === undefined && priorThrough === undefined ? priorObserved
          : through !== undefined && typeof priorThrough === "string" ? Date.parse(priorThrough) : NaN;
        if (!(Number(previous.data.generation) < pin.generation && priorObserved <= priorLatest && priorLatest < observed)) return null;
      }
      if (record && previous?.data["sha256"] !== pin.sha256) {
        const now = new Date();
        appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), target: request.target,
          environment: request.environment, commit: request.commit, by: null, data: { act: "reported", deploy: request.deploy, ...pin,
            ...(payment_failure ? { payment_failure } : {}), ...(incidentScope ? { incident_scope: incidentScope } : {}) } });
      }
      return result;
    };
    return record ? withGate(shipFile(root) + ".gate", check) : check();
  } catch { return null; }
}

const NO_REPORT = "Supply a fresh signed report for the deployed customer examples. Run loki journeys list --at live --target NAME --json.";

/** Compare bytes directly. Do not follow redirects, replay a script, forward cookies or write to a customer endpoint. */
async function observeCases(address: string, c: CustomerCoverage, current?: () => boolean, rehearsal = false): Promise<{ seen: Observation[]; why: string | null; complete: boolean }> {
  const seen: Observation[] = [];
  try {
    const origin = new URL(address);
    if ((rehearsal && (origin.search || origin.hash)) || origin.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname) || origin.username || origin.password)
      throw new Error("not a local checkout");
    if (origin.hostname === "localhost") origin.hostname = "127.0.0.1";
    const signal = AbortSignal.timeout(10_000);
    const expected = examples(c);
    for (const want of expected) {
      if (current && !current()) throw new Error("the rehearsed build changed");
      const url = new URL(c.path, origin.origin);
      if (rehearsal) url.pathname = origin.pathname.replace(/\/$/, "") + url.pathname;
      url.searchParams.set(c.input, want.input);
      const res = await fetch(url, { method: "GET", redirect: "error", credentials: "omit", signal });
      const reader = res.body?.getReader();
      if (!reader) throw new Error("missing response body");
      const digest = createHash("sha256");
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4096) throw new Error("response too large");
          digest.update(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      seen.push({ input: want.input, status: res.status, body: digest.digest("hex") });
    }
    if (current && !current()) throw new Error("the rehearsed build changed");
    return compareCases(c, seen);
  } catch { return { seen, complete: false, why: "The complete customer examples could not be read on this local build." }; }
}

function entry(v: unknown): Journey | null {
  if (typeof v !== "object" || v === null) return null;
  const j = v as Partial<Journey>;
  if (typeof j.id !== "string" || !ID.test(j.id) || typeof j.words !== "string" || j.words === "" || typeof j.expected !== "string") return null;
  if ((j.kind !== "http" && j.kind !== "browser") || j.check !== checkPath(j.id)) return null;
  const wrong = j.wrong ?? [];
  const routes = j.routes ?? [];
  if (!strings(wrong) || !strings(routes) || (j.coverage !== undefined && (j.kind !== "http" || !validCoverage(j.coverage, routes)))) return null;
  return { ...(j.coverage ? { coverage: j.coverage } : {}), id: j.id, words: j.words, expected: j.expected, wrong, kind: j.kind, routes, check: j.check, sha256: typeof j.sha256 === "string" ? j.sha256 : "" };
}

/** The file of the repository. No file is an empty list; anything else that is not the whole list is unreadable, so no journey is silently left out. */
function readFile(repoDir: string): { journeys: Journey[]; bad: boolean } {
  let text: string;
  try {
    text = readFileSync(join(repoDir, JOURNEYS_FILE), "utf8");
  } catch (e) {
    return { journeys: [], bad: (e as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  try {
    const o = JSON.parse(text) as Partial<JourneysFile>;
    if (o.v !== 1 || !Array.isArray(o.journeys)) return { journeys: [], bad: true };
    const journeys = o.journeys.map(entry);
    if (journeys.some((j) => j === null) || new Set(journeys.map((j) => j!.id)).size !== journeys.length) return { journeys: [], bad: true };
    return { journeys: journeys as Journey[], bad: false };
  } catch {
    return { journeys: [], bad: true };
  }
}

/** The path of a file under .loki, only when no link leads it out of the repository. */
function inside(repoDir: string, rel: string): string | null {
  try {
    const path = join(resolve(repoDir), rel);
    if (realpathSync(dirname(path)) !== join(realpathSync(repoDir), dirname(rel))) return null;
    return path;
  } catch {
    return null;
  }
}
/** The sha256 of a journey's check file, or null when it is not a plain file in its place. */
function checkSha(repoDir: string, id: string): string | null {
  const path = inside(repoDir, checkPath(id));
  try {
    return path && lstatSync(path).isFile() ? sha256(readFileSync(path)) : null;
  } catch {
    return null;
  }
}
function writeJourneys(repoDir: string, journeys: Journey[]): void {
  const path = inside(repoDir, JOURNEYS_FILE);
  if (!path) throw new Error(`${JOURNEYS_FILE} leads outside the repository`);
  writeAtomic(path, `${JSON.stringify({ v: 1, journeys } satisfies JourneysFile, null, 2)}\n`);
}

/** The newest trusted signed line of each journey id. */
function signedLines(repoDir: string, env: NodeJS.ProcessEnv, snapshot?: readonly ReadLine[]): Map<string, ReadLine> {
  const out = new Map<string, ReadLine>();
  try {
    for (const l of snapshot ?? readShip(shipRecordDir(repoDir, env))) {
      if (l.kind === "journey" && l.trusted && l.by !== null && typeof l.data["id"] === "string") out.set(l.data["id"], l);
    }
  } catch {
    // no record: nobody confirmed anything
  }
  return out;
}
const isConfirm = (l: ReadLine | undefined): l is ReadLine => l !== undefined && (l.data["act"] === "confirm" || l.data["act"] === "change");
function stateOf(repoDir: string, j: Journey, line: ReadLine | undefined): { state: JourneyState; sha: string | null; confirmation: string | null } {
  const sha = checkSha(repoDir, j.id);
  if (!isConfirm(line)) return { state: "proposed", sha, confirmation: null };
  const hash = journeyHash(j);
  if (sha === null || j.sha256 !== sha || line.data["hash"] !== hash || (j.coverage && line.data["scope"] !== sha256(repoId(repoDir).key)))
    return { state: "changed", sha, confirmation: null };
  return { state: "confirmed", sha, confirmation: sha256(JSON.stringify([line.id, hash])) };
}

const resultsFile = (repoDir: string, env: NodeJS.ProcessEnv): string => join(shipRecordDir(repoDir, env), "journeys", "results.json");
function readResults(repoDir: string, env: NodeJS.ProcessEnv): Record<string, Stored> {
  try {
    const o = JSON.parse(readFileSync(resultsFile(repoDir, env), "utf8")) as { journeys?: unknown };
    return o.journeys && typeof o.journeys === "object" ? (o.journeys as Record<string, Stored>) : {};
  } catch {
    return {};
  }
}
function writeResults(repoDir: string, env: NodeJS.ProcessEnv, journeys: Record<string, Stored>): void {
  ensureSub(shipRecordDir(repoDir, env), "journeys");
  writeAtomic(resultsFile(repoDir, env), `${JSON.stringify({ v: 1, journeys })}\n`);
}
/** Legacy script-only results and records from an earlier confirmation are inapplicable. */
function storedOf(all: Record<string, Stored>, id: string, confirmation: string | null): Stored | null {
  const s = Object.hasOwn(all, id) ? all[id] : undefined;
  return confirmation && s?.confirmation === confirmation && s.at && typeof s.at === "object" && !Array.isArray(s.at) &&
    typeof s.flaky === "boolean" ? s : null;
}
function currentResults(repoDir: string, id: string, env: NodeJS.ProcessEnv, site?: LiveSite) {
  const j = readFile(repoDir).journeys.find((row) => row.id === id);
  if (!j) return { s: null, live: [] };
  const journal = readShipJournal(shipRecordDir(repoDir, env));
  const { confirmation } = stateOf(repoDir, j, signedLines(repoDir, env, journal.lines).get(id));
  const s = storedOf(readResults(repoDir, env), id, confirmation);
  if (!site) return { s, live: [] };
  // Neither an edited cache nor a manual check can supply the prior passing deployment for rollback.
  const want = JSON.stringify(j.coverage ? examples(j.coverage) : []);
  const live = new Set<string>();
  if (journal.complete && confirmation) for (const l of journal.lines) {
    if (l.kind === "journey" && l.by === null && l.commit && l.target === site.target && l.environment === site.environment &&
        l.data["act"] === "watched" && l.data["id"] === id && l.data["confirmation"] === confirmation &&
        l.data["setup"] === site.setup && l.data["deploy"] && l.data["ok"] === true &&
        (l.commit !== site.previous?.commit || l.data["deploy"] === site.previous.deploy) && JSON.stringify(l.data["seen"]) === want)
      live.add(l.commit);
  }
  return { s, live: [...live] };
}
function resultAt(s: Stored | null, at: string): Stored["at"][string] | null {
  const r = s && Object.hasOwn(s.at, at) ? s.at[at] : null;
  return r && (at === "live" ? r.commit === null : COMMIT.test(at) && r.commit === at) ? r : null;
}

export function journeysState(repoDir: string, env: NodeJS.ProcessEnv = process.env): JourneysState {
  let repo = "";
  let head = "";
  try {
    repo = repoId(repoDir).key;
    head = safeGit(repoDir, ["rev-parse", "HEAD"], { env }).trim();
  } catch {
    // no repository or no commit yet: there is no head result
  }
  const file = readFile(repoDir);
  const lines = signedLines(repoDir, env);
  const results = readResults(repoDir, env);
  const journeys = file.journeys.map((j): JourneyView => {
    const line = lines.get(j.id);
    const { state, sha, confirmation } = stateOf(repoDir, j, line);
    const s = storedOf(results, j.id, confirmation);
    const live = resultAt(s, "live");
    const flaky = s?.flaky === true;
    const counts = state === "confirmed" && !flaky && s?.shown_to_fail?.ok === true;
    const say = sha === null ? "Its check file is missing."
      : state === "proposed" ? "Proposed: it does not count until a person confirms it."
      : state === "changed" ? `Its definition or check changed since ${line!.by} confirmed it.`
      : flaky ? "Its check failed and then passed on the same commit, so it does not count."
      : counts ? "Confirmed, and its check was seen to fail when the feature is taken away."
      : "Confirmed, but its check was never seen to fail when the feature is taken away, so it does not count.";
    const can: JourneyView["can"] = sha === null ? [] : state === "confirmed" ? ["remove", "check"] : ["confirm", "remove"];
    return {
      ...j, ...(j.coverage?.range ? { coverage: expanded(j.coverage)! } : {}), ...(sha && repo ? { review: reviewOf(repoDir, repo, j, sha, line) } : {}), confirmation, state, by: isConfirm(line) ? line.by : null, at: isConfirm(line) ? line.at : null,
      shown_to_fail: s?.shown_to_fail ?? null, head: resultAt(s, head), live: live ? { ...live, target: live.target ?? "" } : null,
      flaky, counts, can, say,
    };
  });
  const confirmed = journeys.filter((j) => j.state === "confirmed");
  const shown = confirmed.filter((j) => j.shown_to_fail?.ok === true).length;
  const say = file.bad ? `${JOURNEYS_FILE} could not be read.`
    : confirmed.length === 0 ? NONE_CONFIRMED
    : `${confirmed.length} confirmed, ${shown} seen to fail when the feature is taken away.`;
  return { repo, journeys, confirmed: confirmed.length, shown_to_fail: shown, can: [], say };
}

export function journeysAnswer(repoDir: string, at: string, env: NodeJS.ProcessEnv = process.env, observations?: ReadonlyMap<string, JourneyResult>): JourneysAnswer {
  const results = readResults(repoDir, env);
  const file = readFile(repoDir);
  if (file.bad) return { confirmed: 0, shown_to_fail: 0, passing: 0, may: false, reasons: [UNREADABLE] };
  const lines = signedLines(repoDir, env);
  const out: JourneysAnswer = { confirmed: 0, shown_to_fail: 0, passing: 0, may: false, reasons: [] };
  const against: string[] = [];
  const changed = (words: string, by: string | null): string => `${clean(words)}: its definition or check changed since ${by} confirmed it.`;
  for (const j of file.journeys) {
    const line = lines.get(j.id);
    const { state, confirmation } = stateOf(repoDir, j, line);
    if (state === "proposed") continue;
    if (state === "changed") {
      against.push(changed(j.words, line!.by));
      continue;
    }
    out.confirmed++;
    const s = storedOf(results, j.id, confirmation);
    // A concurrent operator check can update the display cache but cannot answer this watch.
    const saved = resultAt(s, at);
    const r = at === "live" && observations ? observations.get(confirmation ?? "") : saved;
    const shown = s?.shown_to_fail?.ok === true && (at === "live" || saved?.proven === true);
    if (shown) out.shown_to_fail++;
    else if (s?.shown_to_fail?.ok === true) against.push(`${clean(j.words)}: its check did not demonstrate a failure with the feature removed on this commit.`);
    else against.push(`${clean(j.words)}: its check was never seen to fail when the feature is taken away, so it does not count.`);
    if (s?.flaky) against.push(`${clean(j.words)}: its check failed and then passed on the same commit, so it does not count.`);
    if (!r) against.push(`${clean(j.words)}: not run on this commit.`);
    else if (r.ok === null) against.push(`${clean(j.words)}: Loki cannot tell: ${clean(r.say)}`);
    else if (r.ok !== true) against.push(`${clean(j.words)}: fails: ${clean(r.say)}`);
    else if (shown && !s.flaky) out.passing++;
  }
  // a confirmed journey that was taken out of the file without being removed still holds
  for (const [id, line] of lines) {
    if (isConfirm(line) && !file.journeys.some((j) => j.id === id)) against.push(changed(id, line.by));
  }
  out.reasons = out.confirmed === 0 ? [NONE_CONFIRMED, ...against] : against;
  out.may = out.reasons.length === 0;
  return out;
}

/** The journey passed on a commit that is in the build asked about. One that never did may be of a feature that is not there yet, so its failure says nothing of the build. */
export function passedIn(repoDir: string, id: string, inBuild: (commit: string) => boolean, env: NodeJS.ProcessEnv = process.env, site?: LiveSite): boolean {
  const { s, live } = currentResults(repoDir, id, env, site);
  const passed = Object.keys(s?.at ?? {}).filter((at) => COMMIT.test(at) && resultAt(s, at)?.ok === true);
  return [...live, ...passed].some(inBuild);
}

/** Only builds this journey passed on while live at the same destination. */
export function livedOn(repoDir: string, id: string, site: LiveSite, env: NodeJS.ProcessEnv = process.env): string[] {
  return currentResults(repoDir, id, env, site).live;
}

/** A mutable results cache cannot authorize a merge. Pair each completed set with the latest attempt on this commit. */
function recordCases(repoDir: string, env: NodeJS.ProcessEnv, id: string, confirmation: string, commit: string,
    completed?: { attempt: string; measured: string; seen: Observation[] }): string {
  const now = new Date();
  return appendShip(shipRecordDir(repoDir, env), { id: newShipId(now), kind: "journey", at: now.toISOString(), target: null,
    environment: null, commit, by: null, data: { act: completed ? "measured" : "measuring", id, confirmation, ...completed } }).id;
}

export interface CustomerSample {
  status: "passed" | "failed" | "unknown"; pin: string; reads: number; observations_sha256: string;
}
export type CustomerCheck = (url: string, current: () => boolean) => Promise<CustomerSample>;

/** Require an exact owner mapping for each changed runtime file and fresh, signed customer observations. */
export function customerProof(repoDir: string, head: string, files: readonly string[], env: NodeJS.ProcessEnv): { pin?: string; why?: string; observe?: CustomerCheck } {
  if (!files.length) return {};
  const journal = readShipJournal(shipRecordDir(repoDir, env));
  const file = readFile(repoDir);
  if (!journal.complete || file.bad || !COMMIT.test(head)) return { why: "The signed customer checks could not be verified." };
  const signed = signedLines(repoDir, env, journal.lines), results = readResults(repoDir, env);
  const missing = new Set(files);
  const approved: { id: string; confirmation: string; coverage: CustomerCoverage }[] = [];
  for (const j of file.journeys) {
    if (!j.coverage) continue;
    const { confirmation } = stateOf(repoDir, j, signed.get(j.id));
    if (!confirmation) return { why: clean(j.words) + ": confirm the customer examples before automatic merge." };
    const s = storedOf(results, j.id, confirmation), r = resultAt(s, head);
    const attempts = journal.lines.filter(l => l.kind === "journey" && l.by === null && l.target === null && l.commit === head &&
      l.data["id"] === j.id && l.data["confirmation"] === confirmation);
    const start = attempts.findLast(l => l.data["act"] === "measuring");
    const finish = attempts.at(-1);
    if (!r?.proven || r.ok !== true || s?.flaky !== false || !start || finish?.data["act"] !== "measured" ||
        finish.data["attempt"] !== start.id || finish.data["measured"] !== sha256(JSON.stringify(r)) ||
        JSON.stringify(finish.data["seen"]) !== JSON.stringify(examples(j.coverage)))
      return { why: clean(j.words) + ": run the confirmed customer examples on this exact checkout before automatic merge." };
    approved.push({ id: j.id, confirmation, coverage: j.coverage });
    for (const path of j.coverage.files) missing.delete(path);
  }
  const first = [...missing][0];
  if (first !== undefined) return { why: "No confirmed customer examples cover " + clean(first) + ". Confirm both sides of a limit or distinct outcomes, or merge with a reviewer." };
  const pin = sha256(JSON.stringify([head, [...files].sort(), approved.map(a => a.confirmation).sort()]));
  // Keep the exact definitions that earned the pin. Never replace the worker's
  // checkout proof or execute a journey script against a running service.
  const observe: CustomerCheck = async (url, current) => {
    const digest = createHash("sha256");
    let reads = 0, status: CustomerSample["status"] = "passed";
    for (const { id, confirmation, coverage } of approved) {
      const active = () => current() && confirmationCurrent(repoDir, id, confirmation, env);
      const answer = await observeCases(url, coverage, active, true);
      reads += answer.seen.length;
      digest.update(JSON.stringify([confirmation, answer.seen]));
      if (!answer.complete) { status = "unknown"; break; }
      if (answer.why) status = "failed";
    }
    return { status, pin, reads, observations_sha256: digest.digest("hex") };
  };
  return { pin, observe };
}

/** Recheck permission between reads, including when the owner removes a range during a run. */
function confirmationCurrent(repoDir: string, id: string, confirmation: string, env: NodeJS.ProcessEnv): boolean {
  const row = readFile(repoDir).journeys.find(j => j.id === id);
  if (!row) return false;
  const journal = readShipJournal(shipRecordDir(repoDir, env));
  return journal.complete && stateOf(repoDir, row, signedLines(repoDir, env, journal.lines).get(id)).confirmation === confirmation;
}

/** Match the entire fresh set, including the exact inputs and response digests in both passes. */
export function stagingProofCurrent(repoDir: string, env: NodeJS.ProcessEnv, lines: readonly ReadLine[], target: string,
  commit: string, deploy: string, observed: readonly string[]): boolean {
  const file = readFile(repoDir), covered = file.journeys.filter(j => j.coverage);
  if (file.bad || !covered.length || covered.length !== observed.length || new Set(observed).size !== observed.length) return false;
  const at = lines.findLastIndex(l => l.id === deploy && l.trusted && l.target === target && l.kind === "deploy" &&
    l.environment === "staging" && l.commit === commit && l.data["end"] === "accepted");
  if (at < 0) return false;
  const confirmations = signedLines(repoDir, env, lines);
  const latest = lines.slice(at + 1).filter(l => l.kind === "journey" && l.target === target &&
    l.environment === "staging" && l.data["deploy"] === deploy && l.data["act"] === "rehearsed").slice(-covered.length);
  return covered.every((j, i) => {
    const row = latest[i], confirmation = stateOf(repoDir, j, confirmations.get(j.id)).confirmation;
    return !!confirmation && row?.trusted && row.by === null && row.commit === commit && row.id === observed[i] &&
      row.data["ok"] === true && row.data["id"] === j.id && row.data["confirmation"] === confirmation &&
      isDeepStrictEqual(row.data["seen"], examples(j.coverage!));
  });
}

/** A promotion checks the running predecessor, without executing journey scripts or replacing checkout proof. */
export async function checkPromotionExamples(repoDir: string, stage: { target: string; environment: Environment; deploy: string;
    commit: string; current: () => boolean; observed?: string[] } & ({ url: string; monitor?: never } | { monitor: JourneyMonitor; url?: never }), env: NodeJS.ProcessEnv): Promise<string | null> {
  const problem = sessionProblem(env);
  if (problem) return problem;
  const file = readFile(repoDir), lines = signedLines(repoDir, env);
  const covered = file.journeys.filter(j => j.coverage);
  const report = stage.monitor && readJourneyReport(repoDir, stage.monitor, env, true);
  if (stage.monitor && (!report || !stage.current())) return NO_REPORT;
  if (file.bad || !covered.length) return "The approved customer examples could not be read.";
  for (const j of covered) {
    const { confirmation } = stateOf(repoDir, j, lines.get(j.id));
    if (!confirmation || !j.coverage) return "The customer examples changed before promotion.";
    const current = () => stage.current() && confirmationCurrent(repoDir, j.id, confirmation, env);
    const rows = report?.rows.get(confirmation);
    if (stage.monitor && !rows) return NO_REPORT;
    const answer = rows ? compareCases(j.coverage, rows) : await observeCases(stage.url!, j.coverage, current, true);
    if (!current()) return "The approved deployment or journey changed during the customer checks.";
    const now = new Date(), id = newShipId(now);
    appendShip(shipRecordDir(repoDir, env), { id, kind: "journey", at: now.toISOString(),
      target: stage.target, environment: stage.environment, commit: stage.commit, by: null,
      data: { act: report ? "monitored" : "rehearsed", ...(report ? { report: report.pin } : {}), id: j.id, confirmation, deploy: stage.deploy, seen: answer.seen,
        ok: answer.complete ? !answer.why : null } });
    if (answer.why) return stage.environment + (report ? " observation: " : " rehearsal: ") + answer.why;
    if (answer.complete) stage.observed?.push(id);
  }
  return null;
}

/** Only the checkout started by Loki can record a merge-grade customer observation. */
export async function checkBuildJourneys(repoDir: string, at: string, env: NodeJS.ProcessEnv = process.env) {
  const { withAppAt } = await import("./deliver_local.ts");
  return withAppAt(repoDir, at, env, url => checkJourneys(repoDir, { at, url, prove: true, [BOOTED]: true }, env));
}

const NOBODY = "the app did not answer";
/** Use the active watch and its exact production owner. A counter can hold delivery without assigning a fault. */
async function watchLiveErrors(repoDir: string, site: LiveSite & { build: string; deploy: string },
    owned: () => Promise<boolean>, installed: () => boolean, env: NodeJS.ProcessEnv): Promise<string | null> {
  const target = productionPolicy(repoDir).targets.find(t => t.name === site.target);
  if (!target?.errors) return null;
  const spec = target.errors, raw = (env.LOKI_JOURNEYS_EVERY ?? "").trim();
  const cadence = (/^\d{1,5}$/.test(raw) ? Number(raw) : JOURNEYS_EVERY) * 60_000;
  const windowMs = (spec.window_s ?? 300) * 1000, allowed = spec.max_new ?? 0;
  if (!cadence || windowMs === 0) return null;
  const unknown = `The production error count for ${site.target} could not be compared. Review the monitor.`;
  if (!Number.isFinite(windowMs) || windowMs < 0 || !Number.isSafeInteger(allowed) || allowed < 0) return unknown;
  const { deliverState, lastSwitch } = await import("./merge_policy.ts");
  const root = shipRecordDir(repoDir, env), journal = readShipJournal(root);
  const activation = lastSwitch(journal.lines)?.id;
  const current = () => !!activation && deliverState(repoDir, env, new Date(), activation).targets.includes(site.target) &&
    !readRecords(root).unreadable && installed();
  if (!journal.complete || !current()) return OWNER_CHANGED;
  const latest = (lines: ReadLine[]) => lines.findLast(l => l.kind === "journey" && l.by === null &&
    l.target === site.target && l.environment === "production" && l.commit === site.build &&
    l.data.act === "error_count" && l.data.deploy === site.deploy && l.data.setup === site.setup && l.data.activation === activation);
  const previous = latest(journal.lines), interval = Math.max(cadence, windowMs);
  const age = previous ? Date.now() - Date.parse(previous.at) : Infinity;
  const exceeded = `Production errors on ${site.target} exceeded the configured allowance. Review the live build.`;
  if (!(age >= 0)) return unknown;
  if (age < interval) return previous?.data.result === "exceeded" ? exceeded : previous?.data.result === "unknown" ? unknown : null;
  const count = await readCount(target, "production", env, root);
  const now = new Date();
  if (!current() || !await owned()) return OWNER_CHANGED;
  return withGate(shipFile(root) + ".gate", () => {
    const fresh = readShipJournal(root);
    if (!fresh.complete || !current() || latest(fresh.lines)?.id !== previous?.id) return OWNER_CHANGED;
    const before = previous?.data.count;
    const elapsed = previous ? now.getTime() - Date.parse(previous.at) : Infinity;
    const result = count === null ? "unknown" : !previous ? "baseline" :
      typeof before !== "number" || count < before || elapsed < interval || elapsed > 2 * interval ? "unknown" :
      exceededErrorAllowance(spec, before, count, elapsed) ? "exceeded" : "within";
    appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), target: site.target,
      environment: "production", commit: site.build, by: null, data: {
        act: "error_count", deploy: site.deploy, setup: site.setup, activation, count, result,
      } });
    return result === "exceeded" ? exceeded : result === "unknown" ? unknown : null;
  });
}

/** Runs the check of each confirmed journey against `url` and keeps what was seen. An agent session stores nothing: it could name any address. */
export async function checkJourneys(repoDir: string, a: Partial<LiveSite> & { monitor?: JourneyMonitor | null; observations?: Map<string, JourneyResult>; deploy?: string; currentDeployment?: () => boolean; confirmOwner?: () => Promise<boolean>; [BOOTED]?: true; at: string; url: string; /** with at live: the build that is there */ build?: string | null; prove?: boolean; /** caller-supplied address, never a source of merge evidence */ observeOnly?: boolean }, env: NodeJS.ProcessEnv = process.env): Promise<JourneysAnswer> {
  if (sessionProblem(env) || (a.at !== "live" && !COMMIT.test(a.at)))
    return { confirmed: 0, shown_to_fail: 0, passing: 0, may: false, reasons: ["A journey check needs a valid commit or live target outside an agent session."] };
  const unavailable = (why = NO_REPORT): JourneysAnswer => {
    a.observations?.clear();
    return { confirmed: 0, passing: 0, shown_to_fail: 0, may: false, reasons: [why] };
  };
  const report = a.monitor && a.at === "live" && !a.observeOnly && !a.rehearsal ? readJourneyReport(repoDir, a.monitor, env) : null;
  if (a.monitor !== undefined && !report) return unavailable();
  const site = a.monitor?.request;
  const exactPreview = a.environment === "preview" && a.at === "live" && !!report && !!site && !site.rehearsal &&
    site.environment === "preview" && site.target === a.target && site.setup === a.setup && site.deploy === a.deploy && site.commit === a.build;
  if (report && (a.environment === "preview" || site?.environment === "preview") && !exactPreview) return unavailable();
  if (a.confirmOwner && !await a.confirmOwner()) return unavailable(OWNER_CHANGED);
  if (a.at === "live" && a.environment === "production" && !a.rehearsal && !a.observeOnly &&
      a.build && COMMIT.test(a.build) && a.deploy && a.target && a.setup && /^[0-9a-f]{64}$/.test(a.setup) &&
      a.confirmOwner && a.currentDeployment) {
    const hold = await watchLiveErrors(repoDir, { target: a.target, environment: a.environment, setup: a.setup,
      build: a.build, deploy: a.deploy }, a.confirmOwner, a.currentDeployment, env);
    if (hold) return unavailable(hold);
  }
  let observed = 0, attempted = 0;
  const notes: string[] = [];
  const lines = signedLines(repoDir, env);
  const commit = a.at === "live" ? null : a.at;
  const dir = join(shipRecordDir(repoDir, env), "journeys", "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let n = 0;
  for (const j of readFile(repoDir).journeys) {
    n++;
    const { confirmation } = stateOf(repoDir, j, lines.get(j.id));
    if (!confirmation) continue;
    const attempt = commit && j.coverage && a[BOOTED] && a.prove && !a.observeOnly
      ? recordCases(repoDir, env, j.id, confirmation, commit) : null;
    const script = join(resolve(repoDir), j.check);
    const made = (ok: boolean | null, say: string): JourneyResult => ({ ok, say: clean(say), at: new Date().toISOString(), commit });
    // a script ends the same way when the app is wrong and when nobody answers, so the address itself is asked before it runs and after it failed
    const silent = async (o: Outcome): Promise<boolean> => o.unanswered === true || (o.state === "not_shown" && !(await appAnswers(a.url)));
    let flaky = false;
    let result = made(null, NOBODY);
    if (await appAnswers(a.url)) {
      const first = await runScript(script, a.url, j.id, n, { dir });
      result = made(first.state === "shown" ? true : first.state === "not_shown" ? false : null, first.reason);
      // Never retry a script or replay its writes against a stub on a supplied address.
      if (!a.observeOnly && await silent(first)) {
        result = made(null, NOBODY);
      } else if (!a.observeOnly && first.state === "not_shown") {
        const again = await runScript(script, a.url, `${j.id}.again`, n, { dir });
        if (again.state === "shown") {
          flaky = true;
          result = made(null, "it failed and then passed on the same commit, so it is flaky");
        } else if (again.state !== "not_shown") {
          result = made(null, again.reason);
        } else if (await silent(again)) {
          result = made(null, NOBODY);
        } else if (first.dropped || again.dropped || (await routeDrops(a.url, j.routes))) {
          result.dropped = true;
        }
      }
    }
    if (a.observeOnly) {
      attempted++;
      if (result.ok === true) observed++;
      else notes.push(`${j.id}: ${result.say}`);
      continue;
    }
    let shown: JourneyResult | null = null;
    if (a.prove && result.ok === true) {
      if (j.routes.length === 0) {
        shown = made(null, "it names no route, so the feature cannot be taken away");
      } else {
        const stub = await stubbedApp(a.url, j.routes);
        try {
          const r = await runScript(script, stub.url, `${j.id}.stub`, n, { dir });
          shown = r.state === "shown" ? made(false, "the check passed with the feature taken away")
            : r.state !== "not_shown" ? made(null, r.reason)
            : await silent(r) ? made(null, NOBODY)
            : stub.hits() === 0 ? made(null, "the check failed without calling any of its routes")
            : made(true, r.reason);
        } finally {
          await stub.close();
        }
      }
    }
    let seen: Observation[] = [];
    const rehearsal = a.at === "live" && a.rehearsal;
    const stillConfirmed = (): boolean => (!rehearsal || !!a.currentDeployment?.()) && confirmationCurrent(repoDir, j.id, confirmation, env);
    if (a.at === "live" && !rehearsal && j.coverage) {
      // A confirmed local example grants no permission to send its inputs to a customer system.
      const rows = report?.rows.get(confirmation);
      if (!rows) result = made(null, "The script alone cannot verify customer examples. Configure a signed journey monitor for this target.");
      else if (!result.ok) result = made(null, "The ordinary journey check did not pass alongside the independent report.");
      else {
        seen = rows;
        const answer = compareCases(j.coverage, seen);
        if (answer.why) {
          result = made(answer.complete ? false : null, answer.why);
          if (answer.complete) result.mismatch = sha256(JSON.stringify(seen));
        }
      }
    } else if (rehearsal && j.coverage && !stillConfirmed()) {
      result = made(null, "The current rehearsal could not be matched to the deployed build.");
    } else if (j.coverage && result.ok && (rehearsal || (attempt && shown?.ok))) {
      const answer = await observeCases(a.url, j.coverage, stillConfirmed, rehearsal);
      seen = answer.seen;
      // Partial or inconsistent reads block approval without assigning blame for a rollback.
      if (answer.why) {
        result = made(answer.complete ? false : null, answer.why);
        if (answer.complete) result.mismatch = sha256(JSON.stringify(seen));
      }
    }
    if (a.confirmOwner && !await a.confirmOwner()) return unavailable(OWNER_CHANGED);
    if (report && a.monitor && readJourneyReport(repoDir, a.monitor, env, !!a.build)?.pin.sha256 !== report.pin.sha256)
      return unavailable();
    const all = readResults(repoDir, env);
    const s: Stored = storedOf(all, j.id, confirmation) ?? { confirmation, flaky: false, shown_to_fail: null, at: {} };
    s.flaky = s.flaky || flaky;
    s.shown_to_fail = shown ?? s.shown_to_fail;
    s.at[a.at] = a.at === "live" ? { ...result, target: a.target ?? "" } : shown?.ok === true ? { ...result, proven: true } : result;
    if (a.at === "live") a.observations?.set(confirmation, result);
    if (a.at === "live" && a.build && COMMIT.test(a.build) && a.target && a.deploy &&
        (a.environment === "production" || a.environment === "staging" || (a.environment === "preview" && exactPreview)) && a.setup && /^[0-9a-f]{64}$/.test(a.setup) &&
        a.observations && a.currentDeployment?.() && confirmationCurrent(repoDir, j.id, confirmation, env)) {
      const now = new Date();
      const root = shipRecordDir(repoDir, env), journal = readShipJournal(root);
      const scope = journal.complete ? paymentDeployScope(journal.lines, { deploy: a.deploy, target: a.target, environment: a.environment, commit: a.build }) : undefined;
      const incident = scope && paymentIncidentOrigin(repoDir, scope.host, scope.repo) ? { incident_scope: scope } : {};
      appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(),
        target: a.target, environment: a.environment, commit: a.build, by: null, data: { act: "watched", id: j.id,
          confirmation, setup: a.setup, deploy: a.deploy, seen, ok: result.ok, ...incident, ...(report ? { report: report.pin } : {}) } });
    }
    writeResults(repoDir, env, { ...all, [j.id]: s });
    if (attempt && commit) recordCases(repoDir, env, j.id, confirmation, commit,
      { attempt, measured: sha256(JSON.stringify(s.at[commit])), seen });
  }
  if (a.observeOnly) {
    // a confirmed journey that changed or left the file was not run above; say so, or the count below reads as all of them
    const file = readFile(repoDir);
    if (file.bad) return { observed, confirmed: attempted, shown_to_fail: 0, passing: 0, may: false, reasons: [UNREADABLE] };
    const left = [...lines].filter(([id, line]) => {
      const j = file.journeys.find((x) => x.id === id);
      return isConfirm(line) && (!j || stateOf(repoDir, j, line).state === "changed");
    }).map(([id]) => `${id}: not run, its definition or check changed since it was confirmed.`);
    return { observed, confirmed: attempted, shown_to_fail: 0, passing: 0, may: false, reasons: [
      `${observed} of ${attempted} confirmed journeys passed at the supplied address. This is diagnostic only. Run the check without --url to collect evidence.`,
      ...(attempted ? notes : left.length ? [] : [NONE_CONFIRMED]), ...left,
    ] };
  }
  const answer = journeysAnswer(repoDir, a.at, env, a.observations);
  if (!report || !a.monitor) return answer;
  if (readJourneyReport(repoDir, a.monitor, env)?.pin.sha256 !== report.pin.sha256) return unavailable();
  return { ...answer, report: report.pin };
}

/** The journey a named person may sign for, or why not. */
function asked(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv, review?: string): { why: string } | { who: string; j: Journey; all: Journey[]; sha: string } {
  const session = sessionProblem(env);
  if (session) return { why: session };
  const who = personOf(by, env);
  if (who.startsWith("error:")) return { why: who.slice(6).trim() };
  if (!ID.test(id)) return { why: "that is not a journey id" };
  const file = readFile(repoDir);
  if (file.bad) return { why: `${JOURNEYS_FILE} could not be read` };
  const j = file.journeys.find((x) => x.id === id);
  if (!j) return { why: `there is no journey ${id} in ${JOURNEYS_FILE}` };
  const sha = checkSha(repoDir, id);
  if (sha === null) return { why: `its check file ${checkPath(id)} is missing` };
  if (review !== undefined && review !== reviewOf(repoDir, repoId(repoDir).key, j, sha, signedLines(repoDir, env).get(id)))
    return { why: "The journey, its check or its approval changed. Refresh and review it again." };
  return { who, j, all: file.journeys, sha };
}
function sign(repoDir: string, env: NodeJS.ProcessEnv, who: string, act: "confirm" | "change" | "remove", j: Journey): void {
  const now = new Date();
  appendShip(shipRecordDir(repoDir, env), { id: newShipId(now), kind: "journey", at: now.toISOString(), target: null, environment: null, commit: null, by: who, data: { act, id: j.id, hash: journeyHash(j), ...(j.coverage ? { scope: sha256(repoId(repoDir).key) } : {}), ids: actIds(env), trace_id: null } });
}

export async function confirmJourney(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv = process.env, review?: string): Promise<{ ok: boolean; say: string }> {
  const a = asked(repoDir, id, by, env, review);
  if ("why" in a) return { ok: false, say: a.why };
  if (a.j.coverage?.range && !review) return { ok: false, say: "Review every input with loki journeys list, then confirm with --review HASH." };
  try {
    const j = { ...a.j, sha256: a.sha };
    writeJourneys(repoDir, a.all.map((x) => (x.id === id ? j : x)));
    sign(repoDir, env, a.who, isConfirm(signedLines(repoDir, env).get(id)) ? "change" : "confirm", j);
    return { ok: true, say: `${a.who} confirmed the journey ${id}.` };
  } catch (e) {
    return { ok: false, say: (e as Error).message };
  }
}

export async function removeJourney(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv = process.env, review?: string): Promise<{ ok: boolean; say: string }> {
  const a = asked(repoDir, id, by, env, review);
  if ("why" in a) return { ok: false, say: a.why };
  try {
    sign(repoDir, env, a.who, "remove", { ...a.j, sha256: a.sha });
    writeJourneys(repoDir, a.all.filter((x) => x.id !== id));
    return { ok: true, say: `${a.who} removed the journey ${id}.` };
  } catch (e) {
    return { ok: false, say: (e as Error).message };
  }
}

export async function proposeJourneys(_repoDir: string, _deps: { call: ProveOptions["call"]; url: string; brief: string }, _env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; added: string[] }> {
  return { ok: false, say: NOT_PROPOSING, added: [] };
}

// Links from a journey to what serves it. What a record shows is worked out on each read and never written; what a person states is one signed line each,
// appended under journeys/ of the repository's record, so no reader of the ship record meets it. A correction is a new line that names the row it replaces.

export interface JourneyLinksState { repo: string; journeys: { id: string; words: string }[]; links: LinkView[]; stale: string[]; findings: JourneyFinding[]; /** false: a record could not be read, so what is missing here is not known */ complete: boolean; say: string }
export interface JourneyLinkStatement { journey: string; type: string; id: string; kind: string; corrects?: string | null; withdrawn?: boolean }

export const LINK_TYPES: readonly LinkEnd[] = ["service", "contract", "artifact", "effect", "incident", "person"];
export const LINK_KINDS: readonly LinkKind[] = ["serves", "depends_on", "affected", "prevented"];
const linkDir = (repoDir: string, env: NodeJS.ProcessEnv): string => join(shipRecordDir(repoDir, env), "journeys");
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 300 && !/[\u0000-\u001f\u007f]/.test(v);

function statedLinks(repoDir: string, repo: string, env: NodeJS.ProcessEnv): { rows: LinkRow[]; complete: boolean } {
  const journal = readShipJournal(linkDir(repoDir, env));
  const rows: LinkRow[] = [];
  let complete = journal.complete;
  for (const l of journal.lines) {
    const v = l.data["link"] as Partial<JourneyLinkStatement> | undefined;
    if (!l.trusted || l.by === null || !v || !text(v.journey) || !text(v.id) || !LINK_TYPES.includes(v.type as LinkEnd) || !LINK_KINDS.includes(v.kind as LinkKind)) {
      complete = false;
      continue;
    }
    rows.push({ id: l.id, from: { type: "journey", id: v.journey, repo }, to: { type: v.type as LinkEnd, id: v.id, repo }, kind: v.kind as LinkKind,
      source: { type: "person", record: null }, author: l.by, date: l.at, corrects: text(v.corrects) ? v.corrects : null, withdrawn: v.withdrawn === true });
  }
  return { rows, complete };
}

export function journeyLinks(repoDir: string, env: NodeJS.ProcessEnv = process.env): JourneyLinksState {
  const repo = repoId(repoDir).key, file = readFile(repoDir), recordDir = shipRecordDir(repoDir, env);
  const journal = readShipJournal(recordDir), records = readRecords(recordDir), stated = statedLinks(repoDir, repo, env);
  const byId = new Map(file.journeys.map((j) => [j.id, j]));
  const complete = !file.bad && journal.complete && !records.unreadable && stated.complete;

  // What the records show. One row for each edge; a later record of the same edge takes its place, so a person's correction keeps naming it.
  const derived = new Map<string, LinkRow>();
  const add = (journey: string, type: LinkEnd, id: string, kind: LinkKind, source: LinkSource, author: string | null, date: string): void => {
    const key = `d:${source.type}:${journey}:${kind}:${type}:${id}`;
    const at: LinkRef = { type, id, repo };
    derived.set(key, { id: key, from: { type: "journey", id: journey, repo }, to: at, kind, source, author, date, corrects: null, withdrawn: false });
  };
  const confirmations = signedLines(repoDir, env, journal.lines);
  for (const j of file.journeys) {
    const line = confirmations.get(j.id);
    if (stateOf(repoDir, j, line).state !== "confirmed" || !line) continue;
    const source: LinkSource = { type: "person", record: line.id };
    if (line.by) add(j.id, "person", line.by, "serves", source, line.by, line.at);
    for (const route of j.routes) add(j.id, "contract", route, "depends_on", source, line.by, line.at);
    for (const path of j.coverage?.files ?? []) add(j.id, "artifact", path, "depends_on", source, line.by, line.at);
  }

  // Checks of a payment incident team stay with that team: their lines make no link here. They still count as evidence that a journey was looked at.
  const passed = new Map<string, number>(); // journey and service to the first passing check
  const moved = new Map<string, number>(); // service to the newest move
  const shipped = new Set<string>(); // commits that reached production
  for (const l of journal.lines) {
    if (!l.trusted) continue;
    const service = l.target && l.environment ? `${l.environment}:${l.target}` : null;
    if (isMove(l) && l.data["rehearsal"] !== true && l.data["scope"] !== "rehearsal" && l.data["scope"] !== "offline_simulation") {
      if (l.environment === "production" && l.commit) shipped.add(l.commit);
      if (service && (l.kind !== "deploy" || l.data["end"] === "accepted")) moved.set(service, Math.max(moved.get(service) ?? 0, Date.parse(l.at)));
    }
    const id = l.data["id"];
    if (l.kind !== "journey" || l.by !== null || typeof id !== "string" || !byId.has(id) || !service) continue;
    if (l.data["ok"] === true && (l.data["act"] === "watched" || l.data["act"] === "monitored")) {
      const key = JSON.stringify([id, service]);
      passed.set(key, Math.min(passed.get(key) ?? Infinity, Date.parse(l.at)));
    }
    if (l.data["act"] === "watched" && l.data["incident_scope"] === undefined) {
      add(id, "service", service, "serves", { type: "delivery", record: l.id }, null, l.at);
      if (l.commit) add(id, "artifact", `commit:${l.commit}`, "serves", { type: "delivery", record: l.id }, null, l.at);
    }
  }

  // Broken by a change: two looks at what is live failed and the delivery record names the journeys.
  const broke: { journey: string; service: string | null; before: number; at: string; say: string; key: string }[] = [];
  for (const r of records) {
    const look = r.live_fail;
    if (!look?.confirmed_at) continue;
    for (const id of look.ids) {
      if (!byId.has(id)) continue;
      add(id, "artifact", r.pr_url, "affected", { type: "delivery", record: r.change }, null, look.confirmed_at);
      broke.push({ journey: id, service: look.environment ? `${look.environment}:${look.target}` : null, before: Date.parse(r.opened_at), at: look.confirmed_at, say: clean(r.title), key: r.change });
    }
  }
  // A recorded incident touches a journey only where that journey's own check failed on exactly that commit and target.
  for (const i of journal.lines) {
    if (i.kind !== "incident" || !i.trusted || !i.commit || !i.target) continue;
    for (const l of journal.lines) {
      const id = l.data["id"];
      if (l.kind !== "journey" || !l.trusted || l.by !== null || l.data["act"] !== "watched" || l.data["ok"] !== false || l.data["incident_scope"] !== undefined ||
          l.commit !== i.commit || l.target !== i.target || l.environment !== i.environment || typeof id !== "string" || !byId.has(id) ||
          (i.data["deploy"] !== undefined && l.data["deploy"] !== i.data["deploy"])) continue;
      add(id, "incident", i.id, "affected", { type: "incident", record: i.id }, i.by, i.at);
      broke.push({ journey: id, service: `${l.environment}:${l.target}`, before: Date.parse(i.at), at: i.at, say: "A recorded incident.", key: i.id });
    }
  }
  // Prevented: a check that had passed before failed on a build ahead of production, the same build never passed it later, and that build never reached production.
  for (const [n, l] of journal.lines.entries()) {
    const { id, act, ok, confirmation, incident_scope } = l.data;
    if (l.kind !== "journey" || !l.trusted || l.by !== null || (act !== "rehearsed" && act !== "monitored") || ok !== false || l.environment === "production" ||
        !l.commit || shipped.has(l.commit) || incident_scope !== undefined || typeof id !== "string" || !byId.has(id)) continue;
    const same = (x: ReadLine): boolean => x.kind === "journey" && x.trusted && x.by === null && x.data["confirmation"] === confirmation && x.data["ok"] === true;
    if (!journal.lines.slice(0, n).some(same) || journal.lines.slice(n + 1).some((x) => same(x) && x.commit === l.commit)) continue;
    add(id, "artifact", `commit:${l.commit}`, "prevented", { type: "delivery", record: l.id }, null, l.at);
  }

  const all = withCorrections([...derived.values(), ...stated.rows]);
  const standing = standingLinks(all);
  const title = (id: string): string => clean(byId.get(id)?.words ?? id);
  const findings = new Map<string, JourneyFinding>();
  const found = (what: JourneyFindingKind, key: string, journey: string, at: string, detail: string): void => {
    findings.set(`${what}:${journey}:${key}`, { id: `${repo}:${what}:${journey}:${key}`, what, journey, title: title(journey), at, detail });
  };

  const stale: string[] = [];
  for (const l of standing) {
    let why: string | null = null;
    if (!file.bad && !byId.has(l.from.id)) why = "Its journey is no longer in the repository.";
    else if (l.to.type === "service" && (moved.get(l.to.id) ?? 0) > Date.parse(l.date)) why = `${l.to.id} has moved since this link was last seen to hold.`;
    if (why) { stale.push(l.id); found("stale_link", l.id, l.from.id, l.date, why); }
  }
  for (const b of broke) {
    if (b.service === null || !Number.isFinite(b.before)) continue;
    if ((passed.get(JSON.stringify([b.journey, b.service])) ?? Infinity) < b.before) continue;
    if (stated.rows.some((l) => l.from.id === b.journey && l.to.type === "service" && l.to.id === b.service && !l.withdrawn && Date.parse(l.date) < b.before && !stated.rows.some((r) => r.corrects === l.id && Date.parse(r.date) < b.before))) continue;
    found("missed_dependency", b.key, b.journey, b.at, `${b.service} broke this journey and nothing linked the two beforehand. ${b.say}`);
  }
  for (const l of standing) {
    if (l.kind === "prevented" && l.source.type === "delivery") found("prevented_regression", l.to.id, l.from.id, l.date, "A check that had passed before failed on this build, and it did not reach production.");
  }

  const say = !complete ? "Some records could not be read, so links and counts may be missing."
    : all.length === 0 ? "Nothing is linked to a journey yet." : `${standing.length} links stand, ${stale.length} stale.`;
  return { repo, journeys: file.journeys.map((j) => ({ id: j.id, words: clean(j.words) })), links: all, stale, findings: [...findings.values()], complete, say };
}

/** A person states, corrects or withdraws one link. Nothing is rewritten: each is one more signed line. */
export function stateJourneyLink(repoDir: string, a: JourneyLinkStatement, by: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; say: string; id?: string } {
  const session = sessionProblem(env);
  if (session) return { ok: false, say: session };
  const who = personOf(by, env);
  if (who.startsWith("error:")) return { ok: false, say: who.slice(6).trim() };
  try {
    const now = journeyLinks(repoDir, env);
    const old = a.corrects ? now.links.find((l) => l.id === a.corrects) : undefined;
    if (a.corrects && (!old || old.corrected_by !== null || old.withdrawn)) return { ok: false, say: "That link is not there to correct. Read the links again." };
    if (a.withdrawn && !old) return { ok: false, say: "Name the link to withdraw." };
    const link: JourneyLinkStatement = a.withdrawn && old ? { journey: old.from.id, type: old.to.type, id: old.to.id, kind: old.kind, corrects: old.id, withdrawn: true }
      : { journey: a.journey, type: a.type, id: a.id, kind: a.kind, corrects: old?.id ?? null, withdrawn: false };
    if (!link.withdrawn) {
      if (!now.journeys.some((j) => j.id === link.journey)) return { ok: false, say: "There is no such journey in this repository." };
      if (old && old.from.id !== link.journey) return { ok: false, say: "A correction stays with its journey." };
      if (!LINK_TYPES.includes(link.type as LinkEnd) || !LINK_KINDS.includes(link.kind as LinkKind) || !text(link.id)) return { ok: false, say: "Name what is linked, its type and how." };
    }
    const at = new Date(), id = newShipId(at), dir = ensureSub(shipRecordDir(repoDir, env), "journeys");
    appendShip(dir, { id, kind: "journey", at: at.toISOString(), target: null, environment: null, commit: null, by: who, data: { act: "link", link, ids: actIds(env), trace_id: null } });
    return { ok: true, say: link.withdrawn ? `${who} withdrew a link.` : `${who} recorded a link.`, id };
  } catch (e) {
    return { ok: false, say: (e as Error).message };
  }
}
