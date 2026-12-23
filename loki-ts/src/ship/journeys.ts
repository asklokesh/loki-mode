// The standing journeys of a repository: what a person confirmed must keep working, each with one check file. A journey counts only while a signed line of the
// ship record carries the hash of its words and check, and only after its check was seen to fail with the feature taken away. The words are data: never run,
// never put on a command line. The check runs on the one engine of features/app_proof.ts.
// New file: no module knows a repository's standing journeys; features/app_proof.ts owns the lines of one run.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { appAnswers, routeDrops, runScript, stubbedApp, type Outcome, type ProveOptions } from "../features/app_proof.ts";
import { ensureSub, repoId, writeAtomic } from "../util/repo_record.ts";
import { safeGit } from "../util/safe_git.ts";
import { actIds, appendShip, newShipId, personOf, readShip, sessionProblem, shipRecordDir, type ReadLine } from "./ledger.ts";

export const JOURNEYS_FILE = ".loki/journeys.json";
export const JOURNEYS_DIR = ".loki/journeys";
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const NOT_PROPOSING = "Not built yet: proposing journeys. Write the journey and its check by hand, then confirm it.";
const UNREADABLE = "The journeys of this repository could not be read, so nothing merges without a reviewer.";
export const NONE_CONFIRMED = "No journey is confirmed for this repository, so a person merges every change.";

export interface Journey { id: string; words: string; expected: string; wrong: string[]; kind: "http" | "browser"; routes: string[]; check: string; sha256: string }
export interface JourneysFile { v: 1; journeys: Journey[] }
export type JourneyState = "proposed" | "confirmed" | "changed";
export interface JourneyResult { ok: boolean | null; say: string; at: string; commit: string | null; /** it failed on a connection that was closed, not on a wrong answer */ dropped?: true }
export interface JourneyView extends Journey { state: JourneyState; by: string | null; at: string | null; shown_to_fail: JourneyResult | null; head: JourneyResult | null; live: (JourneyResult & { target: string }) | null; flaky: boolean; counts: boolean; can: ("confirm" | "remove" | "check")[]; say: string }
export interface JourneysState { repo: string; journeys: JourneyView[]; confirmed: number; shown_to_fail: number; can: ("propose")[]; say: string }
export interface JourneysAnswer { confirmed: number; shown_to_fail: number; passing: number; may: boolean; reasons: string[] }

/** What was seen of one journey's check, kept outside the repository; it holds only for the check file it was made with. */
interface Stored { sha256: string; flaky: boolean; shown_to_fail: JourneyResult | null; at: Record<string, JourneyResult & { target?: string }>; /** the builds it passed on while they were live */ lived?: string[] }

const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
const checkPath = (id: string): string => `${JOURNEYS_DIR}/${id}.mjs`;

export function journeyHash(j: Journey): string {
  return sha256(JSON.stringify({ expected: j.expected, id: j.id, sha256: j.sha256, words: j.words, wrong: j.wrong }));
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
function entry(v: unknown): Journey | null {
  if (typeof v !== "object" || v === null) return null;
  const j = v as Partial<Journey>;
  if (typeof j.id !== "string" || !ID.test(j.id) || typeof j.words !== "string" || j.words === "" || typeof j.expected !== "string") return null;
  if ((j.kind !== "http" && j.kind !== "browser") || j.check !== checkPath(j.id)) return null;
  const wrong = j.wrong ?? [];
  const routes = j.routes ?? [];
  if (!strings(wrong) || !strings(routes)) return null;
  return { id: j.id, words: j.words, expected: j.expected, wrong, kind: j.kind, routes, check: j.check, sha256: typeof j.sha256 === "string" ? j.sha256 : "" };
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
function signedLines(repoDir: string, env: NodeJS.ProcessEnv): Map<string, ReadLine> {
  const out = new Map<string, ReadLine>();
  try {
    for (const l of readShip(shipRecordDir(repoDir, env))) {
      if (l.kind === "journey" && l.trusted && l.by !== null && typeof l.data["id"] === "string") out.set(l.data["id"], l);
    }
  } catch {
    // no record: nobody confirmed anything
  }
  return out;
}
const isConfirm = (l: ReadLine | undefined): l is ReadLine => l !== undefined && (l.data["act"] === "confirm" || l.data["act"] === "change");
function stateOf(repoDir: string, j: Journey, line: ReadLine | undefined): { state: JourneyState; sha: string | null } {
  const sha = checkSha(repoDir, j.id);
  if (!isConfirm(line)) return { state: "proposed", sha };
  return { state: sha !== null && line.data["hash"] === journeyHash({ ...j, sha256: sha }) ? "confirmed" : "changed", sha };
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
/** What is stored for this journey's check as it is now; a result of an earlier check is not one. */
const storedOf = (all: Record<string, Stored>, id: string, sha: string | null): Stored | null => (Object.hasOwn(all, id) && all[id]!.sha256 === sha ? all[id]! : null);
const resultAt = (s: Stored | null, at: string): (JourneyResult & { target?: string }) | null => (s && Object.hasOwn(s.at, at) ? s.at[at]! : null);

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
    const { state, sha } = stateOf(repoDir, j, line);
    const s = storedOf(results, j.id, sha);
    const live = resultAt(s, "live");
    const flaky = s?.flaky === true;
    const counts = state === "confirmed" && !flaky && s?.shown_to_fail?.ok === true;
    const say = sha === null ? "Its check file is missing."
      : state === "proposed" ? "Proposed: it does not count until a person confirms it."
      : state === "changed" ? `Its words or its check changed since ${line!.by} confirmed it.`
      : flaky ? "Its check failed and then passed on the same commit, so it does not count."
      : counts ? "Confirmed, and its check was seen to fail when the feature is taken away."
      : "Confirmed, but its check was never seen to fail when the feature is taken away, so it does not count.";
    const can: JourneyView["can"] = sha === null ? [] : state === "confirmed" ? ["remove", "check"] : ["confirm", "remove"];
    return {
      ...j, state, by: isConfirm(line) ? line.by : null, at: isConfirm(line) ? line.at : null,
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

export function journeysAnswer(repoDir: string, at: string, env: NodeJS.ProcessEnv = process.env): JourneysAnswer {
  const file = readFile(repoDir);
  if (file.bad) return { confirmed: 0, shown_to_fail: 0, passing: 0, may: false, reasons: [UNREADABLE] };
  const lines = signedLines(repoDir, env);
  const results = readResults(repoDir, env);
  const out: JourneysAnswer = { confirmed: 0, shown_to_fail: 0, passing: 0, may: false, reasons: [] };
  const against: string[] = [];
  const changed = (words: string, by: string | null): string => `${clean(words)}: its words or its check changed since ${by} confirmed it.`;
  for (const j of file.journeys) {
    const line = lines.get(j.id);
    const { state, sha } = stateOf(repoDir, j, line);
    if (state === "proposed") continue;
    if (state === "changed") {
      against.push(changed(j.words, line!.by));
      continue;
    }
    out.confirmed++;
    const s = storedOf(results, j.id, sha);
    const shown = s?.shown_to_fail?.ok === true;
    const r = at === "live" || COMMIT.test(at) ? resultAt(s, at) : null;
    if (shown) out.shown_to_fail++;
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
export function passedIn(repoDir: string, id: string, inBuild: (commit: string) => boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const s = storedOf(readResults(repoDir, env), id, checkSha(repoDir, id));
  const passed = Object.entries(s?.at ?? {}).flatMap(([at, r]) => (r.ok === true && COMMIT.test(at) ? [at] : []));
  return [...(s?.lived ?? []), ...passed].some(inBuild);
}

/** The builds this journey was seen to pass on while they were live. */
export function livedOn(repoDir: string, id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return storedOf(readResults(repoDir, env), id, checkSha(repoDir, id))?.lived ?? [];
}

const NOBODY = "the app did not answer";
/** Runs the check of each confirmed journey against `url` and keeps what was seen. An agent session stores nothing: it could name any address. */
export async function checkJourneys(repoDir: string, a: { at: string; url: string; target?: string; /** with at live: the build that is there */ build?: string | null; prove?: boolean }, env: NodeJS.ProcessEnv = process.env): Promise<JourneysAnswer> {
  if (sessionProblem(env) || (a.at !== "live" && !COMMIT.test(a.at))) return journeysAnswer(repoDir, a.at, env);
  const lines = signedLines(repoDir, env);
  const commit = a.at === "live" ? null : a.at;
  const dir = join(shipRecordDir(repoDir, env), "journeys", "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let n = 0;
  for (const j of readFile(repoDir).journeys) {
    n++;
    const { state, sha } = stateOf(repoDir, j, lines.get(j.id));
    if (state !== "confirmed") continue;
    const script = join(resolve(repoDir), j.check);
    const made = (ok: boolean | null, say: string): JourneyResult => ({ ok, say: clean(say), at: new Date().toISOString(), commit });
    // a script ends the same way when the app is wrong and when nobody answers, so the address itself is asked before it runs and after it failed
    const silent = async (o: Outcome): Promise<boolean> => o.unanswered === true || (o.state === "not_shown" && !(await appAnswers(a.url)));
    let flaky = false;
    let result = made(null, NOBODY);
    if (await appAnswers(a.url)) {
      const first = await runScript(script, a.url, j.id, n, { dir });
      result = made(first.state === "shown" ? true : first.state === "not_shown" ? false : null, first.reason);
      if (await silent(first)) {
        result = made(null, NOBODY);
      } else if (first.state === "not_shown") {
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
    const all = readResults(repoDir, env);
    const s: Stored = storedOf(all, j.id, sha) ?? { sha256: sha!, flaky: false, shown_to_fail: null, at: {} };
    s.flaky = s.flaky || flaky;
    s.shown_to_fail = shown ?? s.shown_to_fail;
    s.at[a.at] = a.at === "live" ? { ...result, target: a.target ?? "" } : result;
    if (a.at === "live" && a.build && result.ok === true) s.lived = [...new Set([...(s.lived ?? []), a.build])];
    writeResults(repoDir, env, { ...all, [j.id]: s });
  }
  return journeysAnswer(repoDir, a.at, env);
}

/** The journey a named person may sign for, or why not. */
function asked(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv): { why: string } | { who: string; j: Journey; all: Journey[]; sha: string } {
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
  return { who, j, all: file.journeys, sha };
}
function sign(repoDir: string, env: NodeJS.ProcessEnv, who: string, act: "confirm" | "change" | "remove", j: Journey): void {
  const now = new Date();
  appendShip(shipRecordDir(repoDir, env), { id: newShipId(now), kind: "journey", at: now.toISOString(), target: null, environment: null, commit: null, by: who, data: { act, id: j.id, hash: journeyHash(j), ids: actIds(env), trace_id: null } });
}

export async function confirmJourney(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const a = asked(repoDir, id, by, env);
  if ("why" in a) return { ok: false, say: a.why };
  try {
    const j = { ...a.j, sha256: a.sha };
    writeJourneys(repoDir, a.all.map((x) => (x.id === id ? j : x)));
    sign(repoDir, env, a.who, isConfirm(signedLines(repoDir, env).get(id)) ? "change" : "confirm", j);
    const all = readResults(repoDir, env);
    if (Object.hasOwn(all, id) && all[id]!.flaky) writeResults(repoDir, env, { ...all, [id]: { ...all[id]!, flaky: false, at: {} } });
    return { ok: true, say: `${a.who} confirmed the journey ${id}.` };
  } catch (e) {
    return { ok: false, say: (e as Error).message };
  }
}

export async function removeJourney(repoDir: string, id: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const a = asked(repoDir, id, by, env);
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
