// The words of every error a page can show. New file: each route words its own `error` sentence, and nothing said who must fix it or what to do next.
// app.ts runs every JSON error through errorBody, so a route that gives {error, code} (or nothing at all) reaches the page with four things apart:
//   plain      one sentence a person reads first, with no machine id and no command
//   who_fixes  you | admin | owner | loki   (owner: the person who runs this Hub; loki: the Hub itself got it wrong)
//   action     what that person does next, in a few words
//   raw        the route's own text, secrets masked, for the Details fold and for a bug report
// The wording is by kind of failure, never per route; a new code falls to its status below.
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";

export type WhoFixes = "you" | "admin" | "owner" | "loki";
export interface ErrorWords { plain: string; who_fixes: WhoFixes; action: string; raw: string }
type Words = readonly [plain: string, who: WhoFixes, action: string];

const NOT_SIGNED_IN: Words = ["You are not signed in.", "you", "Sign in again from the link the Hub gave you."];
const NOT_ALLOWED: Words = ["Your role does not allow this.", "admin", "Ask an admin of your organisation for the role."];
const HUB_OWNER: Words = ["This can only be done by the person who runs this Hub.", "owner", "Ask them, or open the Hub on their machine."];
const GONE: Words = ["That is not here any more, or you cannot see it.", "you", "Go back to the list and open it again."];
const NOT_UNDERSTOOD: Words = ["The Hub could not read what this page sent.", "loki", "Reload the page and try again."];
const BUSY: Words = ["Something is already working on this.", "you", "Wait for it to finish, then try again."];
const NOT_HERE: Words = ["This Hub has no copy of this repository, so there is no delivery to show.", "you", "Start work in this repository from this Hub first; its delivery shows here then."];
const NO_REACH: Words = ["This Hub cannot reach that from here.", "you", "Reload to see where it stands."];

/** By code: one row per kind of failure; several codes share a row. */
const BY_CODE: Readonly<Record<string, Words>> = {
  token_required: NOT_SIGNED_IN, not_a_session: NOT_SIGNED_IN,
  scope_missing: NOT_ALLOWED, scope_undeclared: NOT_ALLOWED, role_cannot_approve: NOT_ALLOWED, person_only: ["Only a person can do this, not an agent.", "you", "Do it yourself from the page."],
  agent_refused: ["An agent cannot do this for a person.", "you", "Do it yourself from the page."],
  whole_organisation: ["You see only some of this organisation's repositories, and this covers all of them.", "admin", "Ask an admin to widen what you can see."],
  own_run_only: ["This credential reads its own run and nothing else.", "loki", "Use a person's sign-in for this."],
  owner_only: HUB_OWNER, loopback_only: HUB_OWNER, origin_not_allowed: ["The Hub refused a request that came from another site.", "you", "Reload the Hub from its own address and try again."],
  repo_not_local: NOT_HERE, source_not_local: NOT_HERE, not_local: NO_REACH, not_here: NO_REACH, repo_unknown: ["Loki has not worked in this repository yet.", "you", "Start some work in it first."],
  run_not_found: GONE, work_not_found: GONE, change_not_found: GONE, item_not_found: GONE, campaign_not_found: GONE, runner_not_found: GONE, request_not_found: GONE, org_not_found: GONE, no_company: GONE, view_not_found: GONE, invite_not_found: GONE, not_found: GONE, job_gone: GONE,
  invalid_json: NOT_UNDERSTOOD, bad_body: NOT_UNDERSTOOD, bad_request: NOT_UNDERSTOOD, bad_id: NOT_UNDERSTOOD, bad_work_id: NOT_UNDERSTOOD, invalid_run_id: NOT_UNDERSTOOD, bad_content_type: NOT_UNDERSTOOD, text_required: ["Write something first.", "you", "Fill in the empty field."], text_empty: ["Write something first.", "you", "Fill in the empty field."], why_required: ["Say why first.", "you", "Fill in the reason."],
  text_too_long: ["That text is too long.", "you", "Shorten it and send it again."], body_too_large: ["That is too much to send at once.", "you", "Send less."],
  busy: BUSY, start_busy: BUSY, still_running: BUSY, leased: BUSY, run_not_finished: BUSY, run_not_running: ["This is not running now.", "you", "Reload to see where it stands."],
  answer_exists: ["Somebody has already answered this.", "you", "Reload to see their answer."],
  github_failed: ["This Hub cannot reach GitHub.", "owner", "Check that GitHub is set up on the machine that runs the Hub."],
  queue_off: ["This Hub does not hand work to runners.", "owner", "Turn the work queue on, or start from the machine that runs the Hub."], no_queue: ["This Hub does not hand work to runners.", "owner", "Turn the work queue on, or start from the machine that runs the Hub."],
  queue_quota: ["The organisation has reached its limit of open work.", "admin", "Wait for some to finish, or ask an admin to raise the limit."],
  job_changed: ["This changed while you were looking.", "you", "Reload and look again before you say yes."], contract_changed: ["This changed while you were looking.", "you", "Reload and look again before you say yes."],
  refused: ["Loki did not do this.", "you", "Read the reason under Details, then try again."],
  view_exists: ["You already have a view with that name.", "you", "Pick another name."],
  stream_cap: ["Too many pages are following this at once.", "you", "Close one, then open this again."],
  write_failed: ["The Hub could not save this.", "owner", "Check the disk of the machine that runs the Hub, then try again."],
  disk_full: ["The disk of the machine that runs the Hub is full, so nothing was saved.", "owner", "Free some space there, then try again."],
  db_damaged: ["The Hub's database is damaged.", "owner", "Stop the Hub and restore the database from a copy."],
  record_unreadable: ["A record of this work could not be read.", "owner", "Restore the Hub's database from a copy. Nothing was deleted."],
  internal: ["The Hub hit a problem it did not expect.", "loki", "Try again. If it keeps happening, send the Details to the person who runs this Hub."],
};

/** By status, for a code no row names. */
function byStatus(status: number): Words {
  if (status === 401) return NOT_SIGNED_IN;
  if (status === 403) return ["The Hub refused this.", "admin", "Ask an admin of your organisation, or the person who runs this Hub."];
  if (status === 404) return GONE;
  if (status === 409) return ["This cannot be done as things stand now.", "you", "Reload the page to see where it stands, then try again."];
  if (status === 413) return BY_CODE.body_too_large!;
  if (status === 429) return ["Too many requests came at once.", "you", "Wait a moment and try again."];
  if (status >= 500) return BY_CODE.internal!;
  if (status === 400 || status === 422) return NOT_UNDERSTOOD;
  return BY_CODE.internal!;
}

/** The text with every secret masked: the shapes redactSecrets knows, and this Hub's own API tokens (lkt_), which it does not. */
export const masked = (text: string): string => redactSecrets(text).replace(/lk[tr]_[A-Za-z0-9._-]{12,}/g, "[hidden]");

/** What only a machine or a terminal reads: a flag, a run id, an exit code, a path, a stack, the tags git and the command put before their lines. */
const MACHINE = /(^|\s)--?[a-z]|`|\be10-|\bexit(ed)?( with)?( code)? \d|\brc=|(^|[\s("'])~?\/[\w.-]+\/|[{}[\]<>|]|\b[0-9a-f]{16,}\b|\b(stderr|stdout|error|fatal|publish|warning|hint|resume):|\bE[A-Z]{4,}\b|^\s*at \S+ \(|\bcould not run\b/;
/** THE one reading of a loki command this Hub ran and that failed, for every action. error: the command's own words as far as a person can read them as they are (own), else `say`, which
 *  tells what did not happen and what to do. command_said: everything it printed, secrets masked, for the fold "What the command said"; absent when error is all of it. */
export function commandFailed(printed: string, say: string, own: string | null = null): { error: string; command_said?: string } {
  const text = masked(printed.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")).trim().slice(-4000), words = (own ?? "").replace(/^\s*loki(?: [a-z]+)?:\s*/, "").trim();
  // its first sentences up to the one that speaks of the terminal: "... is open already; not starting a second one" stays, "start over with loki start x --fresh" goes to the fold
  const parts = words.split(/(?<=[.;])\s+/), at = parts.findIndex((p) => MACHINE.test(p)), kept = (at < 0 ? parts : parts.slice(0, at)).join(" ").replace(/;$/, "."), error = kept && kept.length <= 400 ? kept : say;
  return { error, ...(text && text !== error ? { command_said: text } : {}) };
}

/** The four parts for one failed answer. raw is the route's own sentence, secrets masked and cut; with none, the status. */
export function errorWords(status: number, code: string | undefined, raw: string | undefined): ErrorWords {
  const [plain, who_fixes, action] = (code ? BY_CODE[code] : undefined) ?? byStatus(status);
  const text = (raw ?? "").trim();
  return { plain, who_fixes, action, raw: text ? masked(text).slice(0, 600) : `HTTP ${status}` };
}

/** A JSON error body with the four parts added. The route's own `error` and `code` stay as they were, so a caller that reads them is not changed. A body that
 *  is not an object with an error sentence (a list, a success, the page itself) is returned as it came, and so is one that already carries `plain`. */
export function errorBody(status: number, body: unknown): Record<string, unknown> | null {
  if (status < 400 || body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.plain === "string") return null;
  const raw = typeof b.error === "string" ? b.error : undefined, code = typeof b.code === "string" ? b.code : undefined;
  if (raw === undefined && code === undefined) return null;
  const out = typeof b.command_said === "string" ? b.command_said : null; // a command that failed: its route has said it in plain words already
  return { ...b, ...errorWords(status, code, out ?? raw), ...(out && raw ? { plain: raw } : {}) };
}

/** The kind of failure of an error the database or the disk raised, as a code of BY_CODE; null for any other. */
export function failureOf(err: unknown): string | null {
  const c = String((err as { code?: unknown } | null)?.code ?? "");
  if (c === "SQLITE_FULL" || c === "ENOSPC" || c === "53100") return "disk_full";
  if (/^SQLITE_(READONLY|IOERR|CANTOPEN)|^(EROFS|EACCES|EPERM)$/.test(c)) return "write_failed";
  if (/^SQLITE_(CORRUPT|NOTADB)/.test(c)) return "db_damaged";
  return null;
}

const said = new Map<string, number>();
const failures: { count: number; last: { where: string; at: string } | null } = { count: 0, last: null };
/** Failures of background work since this process started (server/hub_health.ts). `where` is a caller's own words or a route pattern, never a value. */
export const backgroundFailures = (): { count: number; last: { where: string; at: string } | null } => ({ count: failures.count, last: failures.last });
/** THE one line for work that failed with nobody waiting for it: what stopped, that the Hub goes on, and how to see more. The same line is written once a
 *  minute at most. The stack stays out unless LOKI_DEBUG=1. */
export function background(where: string, err: unknown): void {
  const first = masked(String((err as Error | null)?.message ?? err).split("\n")[0]!.slice(0, 300)), line = `loki control: ${where} failed: ${first}`;
  const now = Date.now();
  failures.count++; // every failure, the ones the line below keeps quiet about too
  failures.last = { where, at: new Date(now).toISOString() };
  if (now - (said.get(line) ?? 0) < 60_000) return;
  if (said.size > 500) said.clear();
  said.set(line, now);
  const more = process.env.LOKI_DEBUG === "1" ? `\n${masked(String((err as Error | null)?.stack ?? err))}` : " To see the details, start the Hub again with LOKI_DEBUG=1.";
  process.stderr.write(`${line}. The Hub keeps running.${more}\n`);
}
