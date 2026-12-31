// What the system readers (estate/index.ts) found, for the plan stage (engine10/stages/plan.ts): the block the plan's reading gets, the one question a person
// is asked where the readers could not see, and the counts the stage records. Files are read, nothing in them is run.
import { dependentsOf, readEstate, unitsIn, unreadIn } from "./index.ts";
import type { UnderstandQuestion } from "../util/intent_card.ts";

const DEPENDENTS_SHOWN = 40, ROWS_ASKED = 3;
/** The fixed start of the question; an answer `loki answer` recorded is matched by it. */
export const ESTATE_ASK = "The system readers could not settle what this change reaches.";
export const ESTATE_WAIT = "Wait: I look first";
export const ESTATE_GO = "Go on: I read the list";
/** Null is unknown: a reader stopped, so nothing was counted. */
export interface EstateCounts { systems: number | null; touched: number | null; dependents: number | null; unread: number | null }
export interface EstateFeed { block: string | null; question: UnderstandQuestion | null; data: EstateCounts }

// names, paths and reasons come from the repository: one line each, no control characters
const one = (t: string): string => t.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim();
const at = (file: string, line: number | null): string => `${one(file)}${line === null ? "" : `:${line}`}`;
const ask = (what: string): UnderstandQuestion => ({ question: `${ESTATE_ASK} ${what}`, choices: [ESTATE_WAIT, ESTATE_GO], default: ESTATE_WAIT, default_reason: "a person reads what was found before anything is changed", blocks: true });

function read(repoDir: string, all: readonly string[], touched: readonly string[]): EstateFeed {
  try {
    const estate = readEstate(repoDir, all);
    if (!estate.systems.length) return { block: null, question: null, data: { systems: 0, touched: 0, dependents: 0, unread: 0 } };
    const units = unitsIn(estate, touched), files = new Set(touched), lines: string[] = [];
    let count = 0, shared = 0;
    for (const u of units) {
      const deps = dependentsOf(estate, [u.id]);
      count += deps.length;
      if (deps.some((d) => /^(includes|field)\b/.test(d.via))) shared++;
      lines.push(`${one(u.id)} ${at(u.file, u.line)}`);
      for (const [i, d] of deps.entries()) {
        files.add(d.file); if (d.unit) files.add(d.unit.file);
        if (i < DEPENDENTS_SHOWN) lines.push(`  ${one(d.id)} (${one(d.via)}, ${at(d.file, d.line)}${d.certain ? "" : ", not certain"})`);
      }
      if (deps.length > DEPENDENTS_SHOWN) lines.push(`  and ${deps.length - DEPENDENTS_SHOWN} more`);
    }
    const rows = unreadIn(estate, [...files]).map((r) => `${one(r.kind)} ${at(r.file, r.line)}: ${one(r.why)}`);
    const block = ["Read from files, nothing run:", ...(lines.length ? lines : ["(no unit of a read system is in the files the task points at)"]), "Not read:", ...(rows.length ? rows : ["(nothing the readers reported)"])].join("\n");
    const first = rows.slice(0, ROWS_ASKED);
    const question = rows.length || shared ? ask(`Touched units: ${units.length}. Dependents: ${count}. Not read: ${rows.length}.${first.length ? ` First: ${first.join("; ")}` : ""}`) : null;
    return { block, question, data: { systems: estate.systems.length, touched: units.length, dependents: count, unread: rows.length } };
  } catch (e) { return estateStopped(e); }
}

/** The readers did not finish: what they would have found is unknown, and a person is asked. */
export function estateStopped(e: unknown): EstateFeed {
  const why = one(String((e as Error)?.message ?? e)).slice(0, 200);
  return { block: `Read from files, nothing run:\nA system reader stopped (${why}), so what depends on this change is unknown.`, question: ask(`A reader stopped: ${why}. What depends on the change is unknown.`), data: { systems: null, touched: null, dependents: null, unread: null } };
}

const seen = new Map<string, EstateFeed>();
/** `all`: the repository's files. `touched`: those the task points at. Read once a run. */
export function estateFeed(repoDir: string, all: readonly string[], touched: readonly string[]): EstateFeed {
  const key = JSON.stringify([process.env["LOKI_E10_RUN_ID"] ?? "", repoDir, all, touched]);
  let feed = seen.get(key);
  if (!feed) seen.set(key, (feed = read(repoDir, all, touched)));
  return feed;
}

/** What a person last answered to this question through `loki answer`, from the run's own events (never the task text, which an issue writes too):
 *  true for Go on, false for anything else, null when they were not asked or left it to Loki. */
export function estateAnswer(events: readonly { type: string; data: Record<string, unknown> }[]): boolean | null {
  let said: boolean | null = null;
  for (const e of events) {
    if (e.type !== "run.resumed" || e.data["answered"] !== true || e.data["decide"] === true) continue;
    if (String(e.data["question"] ?? "").startsWith(`question before the build: ${ESTATE_ASK}`)) said = /^\s*(go on\b|2\.?\s*$)/i.test(String(e.data["answer"] ?? ""));
  }
  return said;
}
