// The Pull request checks page (#checks): what the "Loki verify" check said on the open pull requests of every repository this Hub knows, the ones that
// need a person first. New file: no component owns a pull request's check (WorkList and Changes own Loki's own runs). It reads
// GET /v1/verify-pr/checks, one repository at a time, with the gh login of the machine that serves the Hub; nothing is stored on either side.
// ChecksView is pure in its props, so tests/min/fixtures/control-checks.ts draws every state from fixed data; Checks loads, and owns the keys.
// The address holds the state: #checks?repo=owner/name&show=tested&pr=owner/name#12.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getWork, HttpError } from "../api";
import { ago } from "../lib/model";
import { hubGet, labelClass } from "../lib/pages";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { CopyCommand } from "./CheckItems";
import { FilterBar } from "./FilterBar";
import { Icon, type IconId } from "./Icon";
import { ownerName } from "./VerifySetup";

// ---- the route's answer ----
export interface VerifyCheck { kind: string | null; conclusion: string | null; title: string; summary: string; url: string | null; completed_at: string | null }
export interface CheckedPr { number: number; title: string; url: string; author: string | null; head_sha: string; updated_at: string | null; check: VerifyCheck | null }
export interface ChecksAnswer { repo: string; read_at: string; truncated: boolean; prs: CheckedPr[] }
/** One repository's last read. answer stays while a newer read runs or fails, so rows never vanish under the reader. */
export interface RepoRead { answer: ChecksAnswer | null; error: string | null; status: number; loading: boolean; at: number }
export type Reads = Readonly<Record<string, RepoRead>>;

// ---- what a result is called ----
export type CheckState = "FAILED" | "BLOCKED" | "NOT_PROVEN" | "OLDER" | "NO_PROOF" | "NONE" | "TESTED" | "OTHER_BRANCH" | "VERIFIED";
export type Show = "needs" | "verified" | "tested" | "unproven" | "none" | "branch" | "all";
/** In the order a person should look at them. `means` is the line under How to read this. */
export const STATES: Record<CheckState, { word: string; icon: IconId; show: Show; means: string }> = {
  FAILED: { word: "A test fails", icon: "x", show: "needs", means: "A test that passed before the change fails with it, or the pull request removed the tests." },
  BLOCKED: { word: "Blocked", icon: "pause", show: "needs", means: "Loki could not run the checks. This says nothing about the code." },
  NOT_PROVEN: { word: "Not proven", icon: "why", show: "unproven", means: "Tests ran, but they do not show that the change works. It may still be right." },
  OLDER: { word: "Older result", icon: "why", show: "all", means: "An earlier version of Loki wrote this result. The sentence beside it says what it found." },
  NO_PROOF: { word: "Nothing to run", icon: "why", show: "unproven", means: "Loki found no test it could use to check this change." },
  NONE: { word: "No check yet", icon: "run", show: "none", means: "There is no Loki verify result for the latest commit." },
  TESTED: { word: "Tested", icon: "done", show: "tested", means: "The pull request's own tests fail without the change and pass with it. The same person wrote both, so this is not independent proof." },
  OTHER_BRANCH: { word: "Verified, other branch", icon: "why", show: "branch", means: "The linked issue's check fails without the change and passes with it, on a branch that is not the default one." },
  VERIFIED: { word: "Verified", icon: "done", show: "verified", means: "The linked issue's check fails without the change and passes with it." },
};
const ORDER = Object.keys(STATES) as CheckState[];
const SHOWS: [Show, string][] = [["needs", "Needs a look"], ["verified", "Verified"], ["tested", "Tested"], ["unproven", "Not proven"], ["none", "No check yet"], ["branch", "Verified, other branch"], ["all", "All"]];

/** States that are named in the filters and under How to read this only when a pull request has them. */
const RARE: readonly CheckState[] = ["OLDER", "OTHER_BRANCH"];
/** How the titles of checks without a kind begin (Loki 11.247 to 11.249). Their conclusion alone misleads: 11.247 and 11.248 wrote "failure" for every Not proven. */
const BY_TITLE: [RegExp, CheckState][] = [[/^Not proven: a test fails/, "FAILED"], [/^Not proven:/, "NOT_PROVEN"], [/^Blocked:/, "BLOCKED"], [/^No proof:/, "NO_PROOF"], [/^Tested:/, "TESTED"],
  [/^Verified, but not against the default branch/, "OTHER_BRANCH"], [/^(No result for this commit|Checked on the pull request before it entered the queue)/, "NONE"]];

/** The state of a pull request's check: from the kind the check carries; from its title, then its conclusion, when an earlier Loki wrote it without one. */
export function stateOf(c: VerifyCheck | null): CheckState {
  if (!c || (!c.kind && !c.conclusion)) return "NONE"; // no conclusion: the check is still running
  if (c.kind === "VERIFIED" && c.conclusion !== "success") return "OTHER_BRANCH"; // checkRunFor gives success only against the default branch
  if (c.kind) return c.kind in STATES ? (c.kind as CheckState) : "NONE"; // QUEUE and OTHER_COMMIT: no result for this commit, and the title says so
  const said = BY_TITLE.find(([re]) => re.test(c.title.trim()))?.[1];
  return said ?? (c.conclusion === "success" ? "VERIFIED" : c.conclusion === "failure" || c.conclusion === "neutral" ? "OLDER" : "BLOCKED"); // cancelled, timed out: it did not finish
}
/** A result that does not say whether a test fails, so no all clear may be given over it. */
const unsorted = (r: CheckRow): boolean => r.state === "OLDER" || (!r.pr.check?.kind && /^Not proven: the checks ran and did not hold/.test(r.pr.check?.title.trim() ?? ""));
/** One plain sentence: the check's own title, or what its absence means. */
export function sentenceOf(c: VerifyCheck | null): string {
  if (!c) return "Loki verify has not looked at the latest commit.";
  if (c.title.trim()) return c.title.trim();
  if (!c.conclusion) return "Loki verify is still running on the latest commit.";
  const s = stateOf(c);
  return s === "BLOCKED" && !c.kind ? `The check did not finish (${c.conclusion.replace(/_/g, " ")}).` : STATES[s].means;
}

export interface CheckRow { key: string; repo: string; pr: CheckedPr; state: CheckState }
const when = (pr: CheckedPr): string => pr.check?.completed_at ?? pr.updated_at ?? "";
/** Every pull request read, the ones that need a person first, the newest first among equals. */
export function checkRows(reads: Reads, repos: readonly string[]): CheckRow[] {
  return repos.flatMap((repo) => (reads[repo]?.answer?.prs ?? []).map((pr) => ({ key: `${repo}#${pr.number}`, repo, pr, state: stateOf(pr.check) })))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || when(b.pr).localeCompare(when(a.pr)) || a.key.localeCompare(b.key));
}

// ---- the check's own text (checkRunFor in loki-ts/src/commands/verify_pr.ts), split at its headings ----
export interface Part { name: string; from: string | null; lines: string[] }
export interface CheckText { lead: string[]; commits: string | null; /** The test runner's first error line, the check's own words about it, and its sentence about a package that was missing. */ firstError: string | null; errorSays: string[]; parts: Part[]; next: string[] }
const HEADING = /^\*\*([^*]+)\*\*(?: \((.+)\))?$/, NEXT = "How to make it provable", FIRST_ERROR = /^(?:- )?The first error the test runner printed/;
const trimmed = (ls: string[]): string[] => { const a = [...ls]; while (a.length && !a[0]!.trim()) a.shift(); while (a.length && !a[a.length - 1]!.trim()) a.pop(); return a; };
/** Splits the check's summary. Everything after "How to make it provable" is that part, because it can hold a test file with any text in it. */
export function splitCheck(summary: string): CheckText {
  const parts: Part[] = [{ name: "", from: null, lines: [] }];
  for (const l of summary.replace(/\r/g, "").split("\n")) {
    const cur = parts[parts.length - 1]!, m = cur.name === NEXT ? null : HEADING.exec(l);
    if (m) parts.push({ name: m[1]!, from: m[2] ?? null, lines: [] }); else cur.lines.push(l);
  }
  // The first heading is the result itself, which the chip already says: what follows it is the lead and the commits.
  const top = trimmed([...parts[0]!.lines, ...(parts[1] && /^[A-Z ]+$/.test(parts[1].name) ? parts[1].lines : [])]);
  const commits = top.find((l) => l.startsWith("Base `")) ?? null;
  let firstError: string | null = null;
  const errorSays: string[] = [];
  const rest = parts.slice(1).filter((p) => !/^[A-Z ]+$/.test(p.name)).map((p) => {
    const at = p.name === "Why" ? p.lines.findIndex((l) => FIRST_ERROR.test(l)) : -1;
    if (at < 0) return { ...p, lines: trimmed(p.lines) };
    // The line as code: inline, indented or in a fence, on the same line or the next ones. It is text from the pull request's own run.
    const inline = /: *`+ ?(.+?) ?`+$/.exec(p.lines[at]!);
    let end = at + 1;
    errorSays.push((inline ? p.lines[at]!.slice(0, inline.index + 1) : p.lines[at]!).replace(/^- /, ""));
    if (inline) firstError = inline[1]!;
    else {
      while (end < p.lines.length && (!p.lines[end]!.trim() || /^`{3,}\w*$/.test(p.lines[end]!.trim()))) end++;
      if (end < p.lines.length) { firstError = p.lines[end]!.trim().replace(/^(`+)\s?(.*?)\s?\1$/, "$2"); end++; }
      if (/^`{3,}$/.test((p.lines[end] ?? "").trim())) end++;
    }
    const then = p.lines.findIndex((l, i) => i >= end && l.trim() !== "");
    if (then >= 0 && / was not installed in the container\.$|^The pull request removes a file or folder named /.test(p.lines[then]!)) { errorSays.push(p.lines[then]!); end = then + 1; }
    return { ...p, lines: trimmed([...p.lines.slice(0, at), ...p.lines.slice(end)]) };
  });
  return { lead: trimmed(top.filter((l) => l !== commits)), commits, firstError, errorSays, parts: rest.filter((p) => p.name !== NEXT), next: rest.find((p) => p.name === NEXT)?.lines ?? [] };
}

/** A reason without the command it ends with, which Details lists under What ran (there with ' for a backtick, and cut at a length of its own). */
export function withoutCommand(reason: string, t: CheckText): string {
  const ran = (t.parts.find((p) => p.name === "What ran")?.lines ?? []).map((l) => l.replace(/^- `?|`$/g, "").slice(0, 40)).filter((l) => l !== ""), plain = reason.replace(/`/g, "'");
  const at = Math.min(...ran.map((c) => plain.indexOf(`: ${c}`)).filter((i) => i > 0));
  return Number.isFinite(at) ? `${reason.slice(0, at)}.` : reason;
}

export type Block = { t: "p"; text: string } | { t: "list"; items: string[] } | { t: "code"; text: string; /** the text ended inside the fence: the server cuts a very long check */ cut?: boolean };
/** The few Markdown shapes the check writes: paragraphs, one level of list, indented code, fenced code. */
export function blocksOf(lines: readonly string[]): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!, fence = /^(`{3,})\w*$/.exec(l), last = out[out.length - 1];
    if (fence) { const body: string[] = []; while (++i < lines.length && lines[i] !== fence[1]) body.push(lines[i]!); out.push({ t: "code", text: body.join("\n"), cut: i >= lines.length }); }
    else if (l.startsWith("    ") && l.trim()) { if (last?.t === "code" && lines[i - 1]!.startsWith("    ")) last.text += `\n${l.slice(4)}`; else out.push({ t: "code", text: l.slice(4) }); }
    else if (l.startsWith("- ")) { if (last?.t === "list") last.items.push(l.slice(2)); else out.push({ t: "list", items: [l.slice(2)] }); }
    else if (l.trim()) out.push({ t: "p", text: l });
  }
  return out;
}
/** Text with its `code` spans drawn as code. Always text, never markup: parts of it come from the pull request. */
const Text = ({ s }: { s: string }): ReactNode => s.split(/(`[^`]+`)/).map((x, i) => (i % 2 ? <span key={i} className="cmd">{x.slice(1, -1)}</span> : x));
/** The check's line when Loki knows no command to suggest: a person has to fill it in, so it is not offered to copy. */
const PLACEHOLDER = /^Check: `<the test command/m;
const Blocks = ({ lines, copy }: { lines: readonly string[]; copy?: string }): ReactNode => blocksOf(lines).map((b, i) =>
  b.t === "p" ? <p key={i} className="plain"><Text s={b.text} /></p>
    : b.t === "list" ? <ul key={i} className="plainlist">{b.items.map((x, j) => <li key={j}><Text s={x} /></li>)}</ul>
    : copy && !b.cut && !PLACEHOLDER.test(b.text) ? <CopyCommand key={i} cmd={b.text} label={copy} />
    : <div key={i}><div className="raw">{b.text}</div>{b.cut ? <p className="plain">This text is too long to show whole. Open the pull request on GitHub to copy all of it.</p> : copy ? <p className="plain">Replace the part in angle brackets with your test command first.</p> : null}</div>);

// ---- one pull request ----
const web = (u: string | null | undefined): string | null => (u && /^https:\/\//.test(u) ? u : null);
const Chip = ({ state }: { state: CheckState }) => <span className={labelClass(RARE.includes(state) || state === "NONE" ? "" : state)}>{STATES[state].word}</span>;
/** The check's reasons, one per entry. */
const reasonsOf = (t: CheckText): string[] => blocksOf(t.parts.find((p) => p.name === "Why")?.lines ?? []).flatMap((b) => (b.t === "list" ? b.items : []));
const toneOf = (state: CheckState): string => / (ok|bad|warn)$/.exec(labelClass(state))?.[1] ?? "idle";

/** The first thing to do, in one plain sentence. The check's own text follows it, behind a click where it answers another question (red or blocked). */
function nextLine(r: CheckRow, t: CheckText, checked: boolean): ReactNode {
  if (r.state === "VERIFIED") return "This check needs nothing more from you. Review the change as you would any other.";
  if (r.state === "FAILED") return "Fix what fails and push. Loki verify runs again on the new commit.";
  if (r.state === "BLOCKED") {
    const why = reasonsOf(t)[0];
    return why ? <>Put this right, then run the check again on GitHub: <Text s={why} /></> : "Run the check again on GitHub.";
  }
  if (r.state === "OTHER_BRANCH") {
    const to = t.parts.flatMap((p) => p.lines).map((l) => /^- the pull request targets (.+?), not the default branch/.exec(l)?.[1]).find(Boolean);
    return to ? <>The proof is against the branch <span className="cmd">{to}</span>, not the default branch. Check who put the tests there, then review the change.</>
      : "The proof is not known to be against the default branch. Check which branch this pull request targets and who put the tests there, then review the change.";
  }
  if (r.state === "TESTED") return "You can review it as it is. For independent proof, one more step:";
  if (r.state === "NOT_PROVEN" || r.state === "NO_PROOF") return "To have it proven, give Loki a test that fails without this change and passes with it:";
  if (r.state !== "NONE" || r.pr.check) return null;
  return checked ? "Push a commit, or close and reopen the pull request, and the check runs."
    : <>If this repository does not run the check yet, <a href={href.repo(r.repo, "checks")}>set it up on its page</a>. If it does, push a commit, or close and reopen the pull request.</>;
}

function Detail({ r, checked, now, at }: { r: CheckRow; checked: boolean; now: number; at: string }) {
  const { pr, state } = r, t = splitCheck(pr.check?.summary ?? ""), line = nextLine(r, t, checked), github = web(pr.url), aside = state === "FAILED" || state === "BLOCKED";
  // A Tested result whose package suite could not be judged says so in view, not only under Details: other tests were not checked.
  const unchecked = state === "TESTED" ? reasonsOf(t).filter((r) => /^other tests were not checked/.test(r)) : [];
  const why = state === "FAILED" || state === "NOT_PROVEN" || state === "NO_PROOF" ? reasonsOf(t) : []; // Blocked says its reason under What to do next
  return (
    <div className="in">
      <a className="back" href={listHref(at)}><Icon id="back" />Pull request checks</a>
      <div className="dh">
        <p className="meta" style={FG2}>{r.repo} #{pr.number}{pr.author ? <span>by {pr.author}</span> : null}{pr.head_sha ? <span>commit <span className="mono">{pr.head_sha.slice(0, 7)}</span></span> : null}</p>
        <h2 tabIndex={-1}>{pr.title}</h2>
      </div>
      <div className="card">
        <Chip state={state} />
        <p className="qsum" style={{ marginTop: 12, fontWeight: 600 }}>{sentenceOf(pr.check)}</p>
        {t.lead.map((l, i) => (l.trim() ? <p key={i} className="plain"><Text s={why.length ? l.replace(/ The reason is under Why\.$/, "") : l} /></p> : null))}
        {unchecked.map((r, i) => <p key={`u${i}`} className="plain"><Text s={withoutCommand(`O${r.slice(1)}`, t)} /></p>)}
        {why.length ? <p className="plain"><b>Why:</b> <Text s={withoutCommand(why[0]!, t)} />{why.length > 1 ? ` (${why.length - 1} more under Details)` : ""}</p> : null}
        {t.firstError ? (
          <div className="blk">
            <h3>The first error</h3>
            <p className="plain"><Text s={t.errorSays[0] ?? ""} /></p>
            <CopyCommand cmd={t.firstError} label="Copy the error" />
            {t.errorSays[1] ? <p className="plain"><Text s={t.errorSays[1]} /></p> : null}
          </div>
        ) : null}
      </div>
      {line || t.next.length ? (
        <div className="card">
          <h3>What to do next</h3>
          {line ? <p className="plain">{line}</p> : null}
          {!t.next.length ? null : aside ? <details><summary>How to have the change proven too</summary><Blocks lines={t.next} copy="Copy" /></details> : <Blocks lines={t.next} copy="Copy" />}
        </div>
      ) : null}
      {t.parts.length || t.commits ? (
        <details className="card">
          <summary>Details</summary>
          {t.parts.map((p, i) => <div key={i} className="blk"><h3>{p.name}</h3>{p.from ? <p className="plain">From {p.from}.</p> : null}<Blocks lines={p.lines} /></div>)}
          {t.commits ? <div className="blk"><h3>Where it ran</h3><p className="plain"><Text s={t.commits} /></p></div> : null}
        </details>
      ) : null}
      <div className="btns">
        {github ? <a className="btn" href={github} target="_blank" rel="noreferrer"><Icon id="ext" />Open on GitHub</a> : null}
        {pr.check?.completed_at ? <span className="hint isel" aria-live="off" style={{ color: "var(--fg2)" }}>Checked {ago(pr.check.completed_at, now)}</span> : null}
      </div>
    </div>
  );
}

// ---- the page ----
export const ASK_AT_MOST = 10;
const OWNER_NAME = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_.][\w.-]*$/;
/** The sign-in hint, only for an expired or missing sign-in whose sentence does not already name the command. */
const signIn = (e: string): string => (/not (signed|logged) in|sign-in has expired|authentication|credentials/i.test(e) && !/\bgh auth \w/.test(e) ? ` ${SIGN_IN}` : "");
const SIGN_IN = "Sign in with gh auth login on the machine that serves this page.";
export const NOT_HERE = "This page reads GitHub with the login of the machine that serves the Hub, so it works only when you open the Hub on that machine.";
const FG2 = { color: "var(--fg2)" };
const listHref = (at: string = href.hub("checks")): string => { const q = { ...(typeof location === "undefined" ? {} : Object.fromEntries(new URLSearchParams(location.hash.split("?")[1] ?? ""))) } as Record<string, string>; delete q["pr"]; return withQuery(at, q); };
const showOf = (v: string | undefined): Show => (SHOWS.some(([k]) => k === v) ? (v as Show) : "needs");
/** The repository of the pull request the address names, when it is one. */
const repoOf = (pr: string | undefined): string | null => { const r = /^(.+)#\d+$/.exec(pr ?? "")?.[1]; return r && OWNER_NAME.test(r) ? r : null; };
/** The repositories one load asks GitHub for: the one picked, else the first ten; a link to a pull request of another one takes a place among them. */
export const askFor = (known: readonly string[], picked: string | undefined, pr?: string): string[] => {
  const first = picked ? [picked] : known.slice(0, ASK_AT_MOST), also = repoOf(pr);
  return !also || first.includes(also) ? first : [also, ...first].slice(0, ASK_AT_MOST);
};
/** "a", "a and b", "a, b and 8 more". */
const names = (rs: readonly string[]): string => { const l = rs.length > 3 ? [...rs.slice(0, 2), `${rs.length - 2} more`] : rs; return l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`; };

export interface ChecksViewProps {
  /** Repositories known by owner/name; null while they load. */ known: string[] | null; knownError?: string | null;
  /** The list of repositories is still loading, though some are known already. */ listing?: boolean; /** The detail is not on screen until a row is opened (a narrow window). */ narrow?: boolean;
  /** The ones a person added on this page. */ added?: readonly string[]; reads: Reads; query?: Readonly<Record<string, string>>; now?: number;
  onFilter?: (q: Record<string, string | null>) => void; onRefresh?: () => void; onAdd?: (repo: string) => void; onRemove?: (repo: string) => void;
  /** The address of the page this list is drawn on: a repository page draws it under its own Checks tab. */ at?: string;
}

/** `said`: it stands in a region that is read aloud anyway. */
const Waiting = ({ said = false }: { said?: boolean }) => (
  <div {...(said ? {} : { role: "status", "aria-busy": true })}>
    <p className="plain" style={{ padding: "0 8px" }}>Reading GitHub</p>
    {["88%", "72%", "80%"].map((w) => <div key={w} className="row" aria-hidden="true"><span className="st idle" /><span className="stg"><b style={{ width: w }} /><b style={{ width: "46%" }} /></span></div>)}
  </div>
);

/** Reads a repository the Hub has no run of: the check works without `loki start`, so this page must too. */
function AddRepo({ added, onAdd, onRemove }: { added: readonly string[]; onAdd?: (repo: string) => void; onRemove?: (repo: string) => void }) {
  const [v, setV] = useState(""), [bad, setBad] = useState(false);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const r = ownerName(v); if (!r) { setBad(true); return; } setBad(false); setV(""); onAdd?.(r); }}>
      <label className="f">Repository on GitHub
        <input className="inp" value={v} onChange={(e) => { setV(e.target.value); setBad(false); }} placeholder="owner/name" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={bad} /></label>
      {bad ? <p className="msg bad" role="alert">Write it as owner/name, the way it reads in its GitHub address.</p> : null}
      <div className="btns"><button className="btn" type="submit">Add it to this page</button></div>
      {added.length ? <ul className="plainlist">{added.map((r) => <li key={r}>{r} <button type="button" className="linkish" style={{ marginTop: 0 }} onClick={() => onRemove?.(r)} aria-label={`Remove ${r} from this page`}>Remove</button></li>)}</ul> : null}
    </form>
  );
}

export function ChecksView({ known, knownError = null, listing = false, narrow = false, added = [], reads, query = {}, now = Date.now(), onFilter, onRefresh, onAdd, onRemove, at = href.hub("checks") }: ChecksViewProps) {
  const picked = query["repo"], show = showOf(query["show"]), asked = askFor(known ?? [], picked, query["pr"]), got = asked.map((r) => reads[r]);
  const all = checkRows(reads, asked).filter((r) => !picked || r.repo === picked || r.key === query["pr"]), rows = all.filter((r) => show === "all" || STATES[r.state].show === show);
  const busy = got.some((g) => !g || g.loading), settled = (picked !== undefined || (known !== null && !listing)) && got.every((g) => g && (g.answer || g.error));
  const open = query["pr"] ? all.find((r) => r.key === query["pr"]) ?? null : null;
  const inView = open ?? (query["pr"] ? null : settled && !narrow ? rows[0] ?? null : null); // a wide screen shows the first row's detail beside the list
  const notHere = got.some((g) => g?.status === 403 && /loopback/.test(g.error ?? ""));
  const failed = new Map<string, string[]>(); asked.forEach((r, i) => { const e = got[i]?.error; if (e) failed.set(e, [...(failed.get(e) ?? []), r]); });
  const readAt = got.map((g) => g?.answer?.read_at ?? "").filter(Boolean).sort()[0];
  const n = (k: Show): number => (k === "all" ? all.length : all.filter((r) => STATES[r.state].show === k).length);
  const some = all.some((r) => r.pr.check), left = (known ?? []).filter((r) => !asked.includes(r)).length;
  // An all clear may only speak of what was read.
  const answered = asked.filter((r) => reads[r]?.answer), unread = settled ? asked.filter((r) => !reads[r]?.answer) : [], cut = answered.some((r) => reads[r]!.answer!.truncated);
  const where = cut ? " among the pull requests read" : unread.length || knownError || (!picked && left > 0) ? ` in ${names(answered)}` : "", missed = unread.length ? ` ${names(unread)} ${unread.length === 1 ? "was" : "were"} not read.` : "";
  const unsure = all.filter(unsorted).length;
  const clear = unsure ? `No red or blocked result${where}, but ${unsure === 1 ? "1 result comes" : `${unsure} results come`} from an earlier version of Loki, which did not say whether a test fails.${missed}` : `Nothing needs a look${where}.${missed}`;
  const states = ORDER.filter((s) => !RARE.includes(s) || all.some((r) => r.state === s));

  let body: ReactNode;
  if (notHere) body = <div className="empty" style={FG2}>{NOT_HERE}</div>;
  else if (known === null && !picked) body = knownError ? <div className="err" role="alert">{knownError} <button className="btn" onClick={onRefresh}>Try again</button></div> : <Waiting />;
  else if (asked.length === 0) body = <div className="card"><h3>Which repository?</h3><p className="plain">Loki has not worked in a GitHub repository on this machine yet. Name one to see its pull requests here. Nothing is sent anywhere but GitHub.</p><AddRepo added={added} onAdd={onAdd} onRemove={onRemove} /></div>;
  else if (all.length === 0 && !settled) body = <Waiting />;
  else if (all.length === 0) body = failed.size >= 1 && got.every((g) => !g?.answer) ? null : <div className="empty" style={FG2}>No open pull request{where || " in these repositories"}.{missed}</div>;
  else body = (
    <>
      {!some && settled ? <p className="note info">None of these pull requests has a Loki verify check. <a href={href.repo(all[0]!.repo, "checks")} style={{ textDecoration: "underline" }}>Set it up on a repository's page.</a></p> : null}
      {rows.length === 0 ? (
        <div className="empty" style={FG2}>{show === "needs" ? (settled ? (some ? clear : "") : "Nothing needs a look so far.") : `No pull request here has this result.${missed}`}
          <div className="btns" style={{ justifyContent: "center" }}><button className="btn" onClick={() => onFilter?.({ show: "all" })}>{all.length === 1 ? "Show the open pull request" : `Show all ${all.length} open pull requests`}</button></div></div>
      ) : rows.map((r) => (
        <a key={r.key} className="row" href={withQuery(at, { ...query, pr: r.key })} aria-current={inView?.key === r.key ? "true" : undefined} data-pr={r.key}>
          <span className="ic"><span className={`st ${toneOf(r.state)}`}><Icon id={STATES[r.state].icon} /></span></span>
          <span className="t">{r.pr.title}</span>
          <span className="r" style={{ gridRow: "auto" }}><Chip state={r.state} /></span>
          <span className="m" style={{ ...FG2, gridColumn: "2/-1", whiteSpace: "normal", overflowWrap: "anywhere" }}>{r.repo} #{r.pr.number}{when(r.pr) ? ` · ${r.pr.check?.completed_at ? "checked" : "changed"} ${ago(when(r.pr), now)}` : ""}</span>
          <span className="m" style={{ gridColumn: "2/-1", whiteSpace: "normal", color: "var(--fg2)", fontSize: 13, marginTop: 4 }}>{sentenceOf(r.pr.check)}</span>
        </a>
      ))}
    </>
  );

  /** Why the pull request in the address is not on screen. On a narrow window this is the whole page, so it says what the list would. */
  const noRow = (key: string): ReactNode => {
    const repo = repoOf(key), g = repo ? reads[repo] : undefined, say = (t: ReactNode) => <div className="empty" style={{ ...FG2, paddingTop: 120 }}>{t}</div>;
    if (g?.status === 403 && /loopback/.test(g.error ?? "")) return say(NOT_HERE);
    if (g?.error) return say(<>Could not read {repo}. {g.error}{signIn(g.error)}<div className="btns" style={{ justifyContent: "center" }}><button className="btn" onClick={onRefresh} disabled={g.loading}>{g.loading ? "Reading" : "Try again"}</button></div></>);
    if (repo && !g?.answer) return <Waiting said />;
    if (g?.answer?.truncated) return say(`${key} is not among the ${g.answer.prs.length} open pull requests that changed last, the ones read here. Open it on GitHub.`);
    return say(`${key} is not among the open pull requests read here. It may be merged or closed.`);
  };

  return (
    <div className={`split${query["pr"] ? " open" : ""}`} style={{ gridColumn: "1/-1" }}>
      <section className="list" aria-label="Pull requests" aria-busy={busy}>
        <div style={{ padding: "4px 8px 12px" }}>
          <p className="plain" style={{ marginTop: 0 }}>What Loki verify said on the open pull requests of your repositories.{readAt ? ` Read from GitHub ${ago(readAt, now)}.` : ""}</p>
          {notHere || (known !== null && asked.length === 0) ? null : (
            <>
              <div className="ihead">
                <FilterBar specs={[{ key: "repo", label: "Repository", options: (known ?? []).map((v) => ({ value: v, label: v })) }]} values={picked ? { repo: picked } : {}} onChange={(q) => onFilter?.({ repo: q["repo"] ?? null })} />
                <button className="btn ghost" style={{ marginTop: 10 }} onClick={onRefresh} disabled={busy}>{busy ? "Reading" : "Refresh"}</button>
              </div>
              {all.length ? (
                <div className="filters" role="group" aria-label="Filter by result">
                  {SHOWS.filter(([k]) => k !== "branch" || show === k || n(k)).map(([k, label]) => <button key={k} aria-pressed={show === k} onClick={() => onFilter?.({ show: k === "needs" ? null : k })}>{label}{n(k) ? ` ${n(k)}` : ""}</button>)}
                </div>
              ) : null}
            </>
          )}
        </div>
        {notHere ? null : [...failed].map(([e, rs]) => (
          <div key={e} className="note warn" role="status">Could not read {rs.join(", ")}. {e}{signIn(e)}</div>
        ))}
        {knownError && known !== null && !picked ? <div className="note warn" role="status">Could not list every repository Loki has worked in. {knownError} <button className="btn" onClick={onRefresh}>Try again</button></div> : null}
        {body}
        {asked.filter((r) => reads[r]?.answer?.truncated).map((r) => <p key={r} className="note" style={FG2}>{r} has more open pull requests. These are the {reads[r]!.answer!.prs.length} that changed last.</p>)}
        {!picked && left > 0 && !notHere ? <p className="note" style={FG2}>{left} more {left === 1 ? "repository was" : "repositories were"} not read. Pick one under Repository to read it.</p> : null}
        {notHere || asked.length === 0 ? null : (
          <div className="card">
            <details style={{ marginTop: 0 }}><summary>How to read this</summary>
              <ul className="plainlist" style={{ listStyle: "none", paddingLeft: 0 }}>{states.map((s) => <li key={s} style={{ margin: "12px 0" }}><Chip state={s} /><div style={{ marginTop: 4 }}>{STATES[s].means}</div></li>)}</ul>
              <p className="plain">Verified and Tested show that tests went from failing to passing. They do not show that the change is complete.</p>
            </details>
            <details><summary>Add a repository</summary><AddRepo added={added} onAdd={onAdd} onRemove={onRemove} /></details>
          </div>
        )}
      </section>
      <section className="detail" aria-live="polite" aria-label="The pull request">
        {inView ? <Detail key={inView.key} r={inView} checked={all.some((x) => x.repo === inView.repo && x.pr.check)} now={now} at={at} />
          : query["pr"] ? <div className="in"><a className="back" href={listHref(at)}><Icon id="back" />Pull request checks</a>{noRow(query["pr"])}</div>
          : all.length && settled ? <div className="empty" style={{ ...FG2, paddingTop: 120 }}>Pick a pull request to see what ran and what to do next.</div> : null}
      </section>
    </div>
  );
}

// ---- loading: one read per repository, kept for a minute while the Hub is open, so coming back to the page is instant ----
const FRESH_MS = 60_000;
let reads: Reads = {};
const subs = new Set<() => void>();
const onReads = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
const put = (repo: string, p: Partial<RepoRead>): void => { reads = { ...reads, [repo]: { ...(reads[repo] ?? { answer: null, error: null, status: 0, loading: false, at: 0 }), ...p } }; for (const f of subs) f(); };
function read(repo: string, force: boolean): void {
  const had = reads[repo];
  if (had?.loading || (!force && had && Date.now() - had.at < FRESH_MS)) return;
  put(repo, { loading: true });
  hubGet<ChecksAnswer>(`/v1/verify-pr/checks?repo=${encodeURIComponent(repo)}${force ? "&refresh=1" : ""}`)
    .then((answer) => put(repo, { answer, error: null, status: 200, loading: false, at: Date.now() }))
    .catch((e: unknown) => put(repo, { error: e instanceof HttpError ? e.message : "The Hub did not answer. Check that it is running, then refresh.", status: e instanceof HttpError ? e.status : 0, loading: false, at: Date.now() }));
}

const ADDED = "loki-control-checks-repos";
const savedRepos = (): string[] => { try { const v = JSON.parse(localStorage.getItem(ADDED) ?? "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && OWNER_NAME.test(x)) : []; } catch { return []; } };

/** repo: one repository (its page draws this under its Checks tab); without it, every repository this Hub knows. */
export function Checks({ tick, repo }: { tick: number; repo?: string }) {
  const at = repo ? `${href.repo(repo)}/checks` : href.hub("checks"), route = useRoute();
  const query = repo ? { ...(route.query ?? {}), repo } : route.query ?? {}, all = useSyncExternalStore(onReads, () => reads);
  const [worked, setWorked] = useState<string[] | null>(null), [knownError, setKnownError] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>(savedRepos), [now, setNow] = useState(Date.now), [again, setAgain] = useState(0);
  // The repositories added here, the last one first, then the ones Loki has worked in, the most runs first: only the first ten are read.
  useEffect(() => {
    if (repo) { setWorked([repo]); return; }
    let alive = true;
    getWork({ limit: 1 }).then((w) => { if (alive) { setWorked((w.facets?.repos.values ?? []).map((r) => r.value).filter((r) => OWNER_NAME.test(r))); setKnownError(null); } })
      .catch((e: unknown) => { if (alive) setKnownError((e as Error).message || "Could not load the repositories."); });
    return () => { alive = false; };
  }, [tick, again, repo]);
  const known = useMemo(() => (worked ? [...new Set([...added, ...worked])] : added.length ? added : null), [worked, added]);
  const picked = query["repo"], askKey = askFor(known ?? [], picked, query["pr"]).join(" ");
  useEffect(() => { for (const r of askKey.split(" ").filter(Boolean)) read(r, false); }, [askKey, tick]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []); // keeps "just now" true; it asks GitHub nothing
  useEffect(() => { setNow(Date.now()); }, [all]);
  const save = (f: (o: string[]) => string[]): void => setAdded((o) => { const n = f(o); try { localStorage.setItem(ADDED, JSON.stringify(n)); } catch { /* storage blocked: kept until the page closes */ } return n; });
  const refresh = useCallback((): void => { setAgain((k) => k + 1); for (const r of askKey.split(" ").filter(Boolean)) read(r, true); }, [askKey]);

  // j and k step the rows (the arrows are left to scroll), Escape goes back to the list. This page answers those keys itself, before App sees them,
  // because the open row may be under a closed filter.
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName) || document.querySelector("dialog[open]")) return; // a dialog or the menu drawer is in front
      const step = { j: 1, k: -1 }[e.key];
      if (step) {
        const links = [...document.querySelectorAll<HTMLAnchorElement>(".list a.row")], i = links.findIndex((a) => a.getAttribute("aria-current") === "true");
        e.stopPropagation();
        if (!links.length) return;
        const next = links[i < 0 ? 0 : Math.min(links.length - 1, Math.max(0, i + step))]!;
        e.preventDefault(); location.hash = next.getAttribute("href")!; next.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Escape" && new URLSearchParams(location.hash.split("?")[1] ?? "").has("pr")) { e.preventDefault(); e.stopPropagation(); location.hash = listHref(at); }
    };
    addEventListener("keydown", on, true);
    return () => removeEventListener("keydown", on, true);
  }, [at]);
  // A narrow window hides the detail until a row is opened (styles/old.css), so no row may be marked as the one on screen.
  const pr = query["pr"], [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const look = (): void => setNarrow(document.querySelector<HTMLElement>(".split > .detail")?.offsetParent === null);
    look(); addEventListener("resize", look);
    return () => removeEventListener("resize", look);
  }, [pr]);
  // There the detail replaces the list, so the focus moves with it, and back to the same row. It stays where it is when a person is using a filter.
  const was = useRef<string | undefined>(pr);
  useEffect(() => {
    const before = was.current; was.current = pr;
    if (pr === before) return;
    if (pr && document.querySelector<HTMLElement>(".list")?.offsetParent === null) document.querySelector<HTMLElement>(".detail h2")?.focus();
    else if (!pr && before && (!document.activeElement || document.activeElement === document.body || document.activeElement.closest(".detail"))) [...document.querySelectorAll<HTMLAnchorElement>(".list a.row")].find((a) => a.dataset["pr"] === before)?.focus();
  }, [pr]);

  return <ChecksView at={at} known={known} knownError={knownError} listing={worked === null && knownError === null} narrow={narrow} added={added} reads={all} query={query} now={now} onRefresh={refresh}
    onFilter={(q) => setQuery({ ...query, ...q, pr: null })} onAdd={(r) => save((o) => [r, ...o.filter((x) => x !== r)])} onRemove={(r) => save((o) => o.filter((x) => x !== r))} />;
}
