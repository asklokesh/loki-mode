// The Pull request checks page (#checks): what the "Loki verify" check said on the open pull requests of every repository this Hub knows, the ones that
// need a person first. New file: no component owns a pull request's check (WorkList and Changes own Loki's own runs). It reads
// GET /v1/verify-pr/checks, one repository at a time, with the gh login of the machine that serves the Hub; nothing is stored on either side.
// ChecksView is pure in its props, so tests/min/fixtures/control-checks.ts draws every state from fixed data; Checks loads, and owns the keys.
// The address holds the state: #checks?repo=owner/name&show=tested&pr=owner/name#12.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { getJourneys, getRepos, getWorkIndex, HttpError, type JourneysState } from "../api";
import { ago, plainScope } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { who } from "../lib/stream";
import { Button, SidePanel, TextField, CopyButton, FoldLine, Tip, type AboutLineProps } from "./Controls";
import { LabelWord, StateWord, type Weight } from "./LabelWord";
import { filtersOf } from "./Repos";
import { CouldNotRead } from "./Holes";
import { Journeys } from "./Journeys";
import { JourneyLinks } from "./JourneyLinks";
import { Empty, ErrorNote, FactList, Loading, Note, NotAllowed, Time } from "./Status";
import { DataTable, FilterBar, type Column } from "./Table";
import { ownerName, VerifySetup } from "./VerifySetup";

// ---- the route's answer ----
export interface VerifyCheck { kind: string | null; conclusion: string | null; title: string; summary: string; url: string | null; completed_at: string | null }
export interface CheckedPr { number: number; title: string; url: string; author: string | null; head_sha: string; base_sha?: string; stale?: true; proof_source?: true; updated_at: string | null; check: VerifyCheck | null }
export interface ChecksAnswer { repo: string; read_at: string; truncated: boolean; prs: CheckedPr[] }
/** One repository's last read. answer stays while a newer read runs or fails, so rows never vanish under the reader. */
export interface RepoRead { answer: ChecksAnswer | null; error: string | null; status: number; loading: boolean; at: number }
export type Reads = Readonly<Record<string, RepoRead>>;

// ---- what a result is called ----
export type CheckState = "FAILED" | "BLOCKED" | "STALE" | "NOT_PROVEN" | "OLDER" | "NO_PROOF" | "NONE" | "TESTED" | "OTHER_BRANCH" | "VERIFIED";
export type Show = "needs" | "verified" | "tested" | "unproven" | "none" | "branch" | "all";
/** In the order a person should look at them. `means` is the line under How to read this. */
export const STATES: Record<CheckState, { word: string; show: Show; means: string }> = {
  FAILED: { word: "A test fails", show: "needs", means: "A test that passed before the change fails with it, or the pull request removed the tests." },
  BLOCKED: { word: "Blocked", show: "needs", means: "Loki could not run the checks. This says nothing about the code." },
  STALE: { word: "Stale result", show: "needs", means: "The previous result no longer confirms the current revisions." },
  NOT_PROVEN: { word: "Not proven", show: "unproven", means: "Tests ran, but they do not show that the change works. It may still be right." },
  OLDER: { word: "Older result", show: "all", means: "This result carries no kind the Hub reads. An earlier version of Loki, or another check with the same name, wrote it." },
  NO_PROOF: { word: "Nothing to run", show: "unproven", means: "Loki found no test it could use to check this change." },
  NONE: { word: "No check yet", show: "none", means: "There is no Loki verify result for the latest commit." },
  TESTED: { word: "Tested", show: "tested", means: "The pull request's own tests fail without the change and pass with it. The same person wrote both, so this is not an independent check." },
  OTHER_BRANCH: { word: "Verified, other branch", show: "branch", means: "The linked issue's check fails without the change and passes with it, on a branch that is not the default one." },
  VERIFIED: { word: "Verified", show: "verified", means: "The linked issue's check fails without the change and passes with it." },
};
const ORDER = Object.keys(STATES) as CheckState[];
const SHOWS: [Show, string][] = [["needs", "Needs a look"], ["verified", "Verified"], ["tested", "Tested"], ["unproven", "Not proven"], ["none", "No check yet"], ["branch", "Verified, other branch"], ["all", "All"]];

/** States that are named in the filters and under How to read this only when a pull request has them. */
const RARE: readonly CheckState[] = ["OLDER", "OTHER_BRANCH", "STALE"];
/** How the titles of checks without a kind begin (Loki 11.247 to 11.249). Their conclusion alone misleads: 11.247 and 11.248 wrote "failure" for every Not proven. */
const BY_TITLE: [RegExp, CheckState][] = [[/^Not proven: a test fails/, "FAILED"], [/^Not proven:/, "NOT_PROVEN"], [/^Blocked:/, "BLOCKED"], [/^No proof:/, "NO_PROOF"], [/^Tested:/, "TESTED"],
  [/^(No result for this commit|Checked on the pull request before it entered the queue)/, "NONE"]];

/** The only titles that read Verified without a kind: the ones earlier releases wrote, whole. */
const LINKED = "the linked issue's check fails on the base commit and passes here";
const VERIFIED_TITLES: Record<string, CheckState> = { [`Verified: ${LINKED}`]: "VERIFIED", [`Verified, but not against the default branch: ${LINKED}`]: "OTHER_BRANCH" };

/** The state of a pull request's check: from the kind the check carries; else from its title. A conclusion alone never reads as Verified. */
export function stateOf(c: VerifyCheck | null): CheckState {
  if (!c || (!c.kind && !c.conclusion)) return "NONE"; // no conclusion: the check is still running
  if (c.kind === "VERIFIED" && c.conclusion !== "success") return "OTHER_BRANCH"; // checkRunFor gives success only against the default branch
  if (c.kind) return c.kind in STATES ? (c.kind as CheckState) : "NONE"; // QUEUE and OTHER_COMMIT: no result for this commit, and the title says so
  const title = c.title.trim(), exact = Object.hasOwn(VERIFIED_TITLES, title) ? VERIFIED_TITLES[title] : undefined;
  if (exact) return exact === "VERIFIED" && c.conclusion !== "success" ? "OLDER" : exact;
  const said = BY_TITLE.find(([re]) => re.test(title))?.[1];
  return said ?? (c.conclusion === "success" || c.conclusion === "failure" || c.conclusion === "neutral" ? "OLDER" : "BLOCKED"); // cancelled, timed out: it did not finish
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
// Older checks have only short hashes in the summary. A difference disproves a match.
function staleCheck(pr: CheckedPr): boolean {
  if (pr.stale) return true;
  const recorded = /^Base `([a-f0-9]{7,64})` against head `([a-f0-9]{7,64})`/.exec(splitCheck(pr.check?.summary ?? "").commits ?? "");
  return !!recorded && (!!pr.base_sha && !pr.base_sha.startsWith(recorded[1]!) ||
    !!pr.head_sha && !pr.head_sha.startsWith(recorded[2]!));
}
const rowSentence = (r: CheckRow) => r.state === "STALE" ? STATES.STALE.means : sentenceOf(r.pr.check);

/** Every pull request read, the ones that need a person first, the newest first among equals. */
export function checkRows(reads: Reads, repos: readonly string[]): CheckRow[] {
  return repos.flatMap((repo) => (reads[repo]?.answer?.prs ?? []).map((pr) => ({ key: `${repo}#${pr.number}`, repo, pr, state: staleCheck(pr) ? "STALE" as const : stateOf(pr.check) })))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || when(b.pr).localeCompare(when(a.pr)) || a.key.localeCompare(b.key));
}

// ---- the check's own text (checkRunFor in loki-ts/src/commands/verify_pr.ts), split at its headings ----
export interface Part { name: string; from: string | null; lines: string[] }
export interface CheckText { lead: string[]; commits: string | null; /** The test runner's first error line, the check's own words about it, and its sentence about a package that was missing. */ firstError: string | null; errorSays: string[]; parts: Part[]; next: string[] }
const HEADING = /^\*\*([^*]+)\*\*(?: \((?:from )?(.+)\))?$/, NEXT = "How to make it provable", FIRST_ERROR = /^(?:- )?The first error the test runner printed/;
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

/** A reason without the command it ends with, which Details lists under What ran or Checks considered (there with ' for a backtick, and cut at a length of its own). */
export function withoutCommand(reason: string, t: CheckText): string {
  const ran = (t.parts.find((p) => p.name === "What ran" || p.name === "Checks considered")?.lines ?? []).map((l) => l.replace(/^- `?|`$/g, "").slice(0, 40)).filter((l) => l !== ""), plain = reason.replace(/`/g, "'");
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
const Text = ({ s }: { s: string }): ReactNode => s.split(/(`[^`]+`)/).map((x, i) => (i % 2 ? <code key={i} className="lk-mono">{x.slice(1, -1)}</code> : x));
/** The check's line when Loki knows no command to suggest: a person has to fill it in, so it is not offered to copy. */
const PLACEHOLDER = /^Check: `<the test command/m;
const Blocks = ({ lines, copy }: { lines: readonly string[]; copy?: string }): ReactNode => blocksOf(lines).map((b, i) =>
  b.t === "p" ? <p key={i} className="lk-text"><Text s={b.text} /></p>
    : b.t === "list" ? <div key={i}>{b.items.map((x, j) => <p key={j} className="lk-text"><Text s={x} /></p>)}</div>
    : copy && !b.cut && !PLACEHOLDER.test(b.text) ? <div key={i}><pre className="lk-code lk-long">{b.text}</pre><CopyButton small text={b.text} label={copy} /></div>
    : <div key={i}><pre className="lk-code lk-long">{b.text}</pre>{b.cut ? <p className="lk-text lk-f2">This text is too long to show whole. Open the pull request on GitHub to copy all of it.</p> : copy ? <p className="lk-text lk-f2">Replace the part in angle brackets with your test command first.</p> : null}</div>);

// ---- one pull request ----
const web = (u: string | null | undefined): string | null => (u && /^https:\/\//.test(u) ? u : null);
const WEIGHT: Record<CheckState, Weight> = { FAILED: "look", BLOCKED: "look", STALE: "look", NOT_PROVEN: undefined, OLDER: "quiet", NO_PROOF: "quiet", NONE: "quiet", TESTED: undefined, OTHER_BRANCH: undefined, VERIFIED: undefined };
/** The result of a check. The three words that are Loki's own labels are written as every label is; the others are plain words. */
const Result = ({ state }: { state: CheckState }) => <span data-testid="check-result" data-result={state}>{state === "VERIFIED" || state === "TESTED" || state === "NOT_PROVEN" ? <LabelWord label={state} /> : <StateWord word={STATES[state].word} weight={WEIGHT[state]} />}</span>;
/** The check's reasons, one per entry. */
const reasonsOf = (t: CheckText): string[] => blocksOf(t.parts.find((p) => p.name === "Why")?.lines ?? []).flatMap((b) => (b.t === "list" ? b.items : []));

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
    return to ? <>The proof is against the branch <code className="lk-mono">{to}</code>, not the default branch. Check who put the tests there, then review the change.</>
      : "The proof is not known to be against the default branch. Check which branch this pull request targets and who put the tests there, then review the change.";
  }
  if (r.state === "TESTED") return "You can review it as it is. For an independent check, one more step:";
  if (r.state === "NOT_PROVEN" || r.state === "NO_PROOF") return "To have it proven, give Loki a test that fails without this change and passes with it:";
  if (r.state !== "NONE" || r.pr.check) return null;
  return checked ? "Push a commit, or close and reopen the pull request, and the check runs."
    : <>If this repository does not run the check yet, <a href={href.repo(r.repo, "checks")}>set it up on its page</a>. If it does, push a commit, or close and reopen the pull request.</>;
}

export function proofPath(repo: string, pr: CheckedPr): string | null {
  if (!pr.proof_source || staleCheck(pr) || !pr.base_sha || !pr.head_sha || !pr.check?.url) return null;
  return `/v1/verify-pr/proof?${new URLSearchParams({ repo, pr: String(pr.number), head: pr.head_sha, base: pr.base_sha, check: pr.check.url })}`;
}

type Review = {
  decision: { version: number; outcome: string; head: string | null; base: string | null; target: string | null; follow_up: string };
  examples?: { rows: { check: number; example: string; base: string; head: string; merge: string }[]; truncated: boolean };
};

const nextCheck = new Map([
  ["restore_repository_access", "Restore repository access and repeat verification."],
  ["refresh_revisions", "Refresh both revisions and run the check again."],
  ["confirm_default_branch", "Confirm the default branch and check the target."],
  ["repair_and_recheck", "Repair the regression and rerun the checks."],
  ["resolve_review_findings", "Resolve the open review findings and recheck."],
  ["restore_review_access", "Restore access to the review and recheck."],
  ["update_callers_first", "Update the callers that would fail, then verify again."],
  ["inspect_timeout", "Inspect the timeout before repeating the check."],
  ["check_runner", "Check the runner setup and rerun the test."],
  ["check_container_image", "Check the container image and retry verification."],
  ["check_dependency_setup", "Check dependency installation on both revisions."],
  ["check_environment", "Check the verification environment."],
  ["resolve_conflicts", "Resolve the merge conflict and rerun verification."],
  ["check_merge_environment", "Check the merge environment and repeat the comparison."],
  ["review_test_configuration", "Review changes to the test configuration."],
  ["check_suite", "Check which tests the suite ran on each revision."],
  ["check_delivery_policy", "Review the delivery policy before merging."],
  ["seek_independent_check", "Find an independent check that fails on base and passes on head."],
  ["inspect_check_results", "Inspect the check results for missing evidence."],
]);

const caseLabel = (state: string) => ({
  pass: "Passed", fail: "Failed", missing: "Unchecked (missing)", skipped: "Unchecked (skipped)",
  incomplete: "Incomplete", unknown: "Unavailable", load_error: "Load error", not_run: "Unchecked",
  same_as_head: "Same as head",
} as Record<string, string>)[state] ?? "Unavailable";

export function ReviewComparison({ pr, review, stale }: { pr: CheckedPr; review?: Review; stale: boolean }) {
  const d = review?.decision;
  const outdated = stale || d?.outcome === "stale" || !!d && (d.head !== pr.head_sha || d.base !== pr.base_sha ||
    (d.target !== null && d.target !== pr.base_sha));
  const examples = outdated ? undefined : review?.examples;
  return <section className="lk-field">
    <h3 className="lk-label">Revision comparison</h3>
    <p className="lk-text lk-long">Head <code>{pr.head_sha || "Unavailable"}</code><br />
      Target <code>{pr.base_sha || "Unavailable"}</code></p>
    {outdated ? <p role="alert">Stale result. Refresh both revisions and run the check again.</p> : <>
      {examples?.rows.length ? <>
        {examples.rows.map((row, i) => <p className="lk-text lk-long" key={i}>
          Check {row.check}, example <code>{row.example}</code><br />
          Base {caseLabel(row.base)}. Head {caseLabel(row.head)}. Merge {caseLabel(row.merge)}.
        </p>)}
        {examples.truncated && <p>Partial comparison. Further examples are unchecked here.</p>}
      </> : <p className="lk-text">Example coverage unavailable. Unreported examples are unchecked.</p>}
      {d && <p className="lk-text">{nextCheck.get(d.follow_up) ?? "Next check unavailable."}</p>}
    </>}
  </section>;
}

function ReviewDetails({ path, pr }: { path: string; pr: CheckedPr }) {
  const [review, setReview] = useState<Review>();
  const [status, setStatus] = useState<"reading" | "unavailable" | "ready">("reading");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    hubGet<Review>(path + "&decision=1").then(r => {
      if (!live) return;
      if (r.decision?.version === 1) { setReview(r); setStatus("ready"); }
      else setStatus("unavailable");
    }).catch(() => { if (live) setStatus("unavailable"); });
    return () => { live = false; };
  }, [path, retry]);
  return <><ReviewComparison pr={pr} review={review} stale={false} />
    {status === "reading" ? <p className="lk-f2" role="status">Reading current revision evidence.</p> : null}
    {status === "unavailable" ? <p className="lk-f2">The Hub could not confirm the revision comparison. <Button small onClick={() => { setStatus("reading"); setRetry(n => n + 1); }}>Retry comparison</Button></p> : null}</>;
}

function SignedProof({ path }: { path: string }) {
  const [statement, setStatement] = useState<string | null>(null);
  const [open, setOpen] = useState(false), [failed, setFailed] = useState(false), [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open || statement) return;
    let live = true;
    hubGet<{ statement: object }>(path).then((r) => {
      if (!live) return;
      if (r.statement) setStatement(JSON.stringify(r.statement, null, 2));
      else setFailed(true);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [open, path, retry, statement]);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="lk-tap">{statement ? "Inspect signed statement (signature checked)" : "Inspect signed statement"}</summary>
    {statement ? <pre className="lk-code lk-long" tabIndex={0} aria-label="Signed statement data">{statement}</pre>
      : failed ? <p>The Hub could not check a signed statement for these revisions. <Button small onClick={() => { setFailed(false); setRetry(n => n + 1); }}>Retry statement</Button></p>
      : open ? <Loading what="Reading signed statement" rows={2} /> : null}
  </details>;
}

/** The open pull request, in the side panel: the result and its sentence first, what to do next, then the check's own text behind Details. */
function Detail({ r, fresh, checked, now, onClose }: { r: CheckRow; fresh: boolean; checked: boolean; now: number; onClose: () => void }) {
  const { pr, state } = r, stale = state === "STALE";
  const t = splitCheck(stale ? "" : pr.check?.summary ?? ""), line = nextLine(r, t, checked), github = web(pr.url), aside = state === "FAILED" || state === "BLOCKED";
  const proof = fresh && !stale && proofPath(r.repo, pr);
  // A Tested result whose package suite could not be judged says so in view, not only under Details: other tests were not checked.
  const unchecked = state === "TESTED" ? reasonsOf(t).filter((x) => /^other tests were not checked/.test(x)) : [];
  const why = state === "FAILED" || state === "NOT_PROVEN" || state === "NO_PROOF" ? reasonsOf(t) : []; // Blocked says its reason under What to do next
  return (
    <SidePanel held label="The pull request" title={<span className="lk-cut">{pr.title}</span>} onClose={onClose} foot={github ? <Button icon="ext" href={github} target="_blank" rel="noreferrer">Open on GitHub</Button> : undefined}>
      <div>
        <h3 className="lk-say">{rowSentence(r)}</h3>
        <p className="lk-facts"><Result state={state} /></p>
        <p className="lk-f2">{r.repo} #{pr.number}{!fresh ? ". Last recorded result. Refresh to inspect current evidence." : ""}</p>
      </div>
      {proof ? <ReviewDetails key={`review ${proof}`} path={proof} pr={pr} /> : <ReviewComparison pr={pr} stale={stale} />}
      {proof && <SignedProof key={`proof ${proof}`} path={proof} />}
      {t.lead.map((l, i) => (l.trim() ? <p key={i} className="lk-text"><Text s={why.length ? l.replace(/ The reason is under Why\.$/, "") : l} /></p> : null))}
      {unchecked.map((x, i) => <p key={`u${i}`} className="lk-text"><Text s={withoutCommand(`O${x.slice(1)}`, t)} /></p>)}
      {why.length ? <section className="lk-field"><h3 className="lk-label">Why</h3><p className="lk-text"><Text s={withoutCommand(why[0]!, t)} />{why.length > 1 ? ` (${why.length - 1} more under Details)` : ""}</p></section> : null}
      {t.firstError ? (
        <section className="lk-field">
          <h3 className="lk-label">The first error</h3>
          <p className="lk-text"><Text s={t.errorSays[0] ?? ""} /></p>
          <pre className="lk-code lk-long">{t.firstError}</pre>
          <div><CopyButton small text={t.firstError} label="Copy the error" /></div>
          {t.errorSays[1] ? <p className="lk-text"><Text s={t.errorSays[1]} /></p> : null}
        </section>
      ) : null}
      {!stale && (line || t.next.length) ? (
        <section className="lk-field">
          <h3 className="lk-label">What to do next</h3>
          {line ? <p className="lk-text">{line}</p> : null}
          {!t.next.length ? null : aside ? <details><summary className="lk-tap">How to have the change proven too</summary><Blocks lines={t.next} copy="Copy" /></details> : <Blocks lines={t.next} copy="Copy" />}
        </section>
      ) : null}
      {t.parts.length || t.commits ? (
        <details>
          <summary className="lk-tap">Details</summary>
          {t.parts.map((p, i) => <section key={i} className="lk-field"><h3 className="lk-label">{p.name}</h3>{p.from ? <p className="lk-text lk-f2">From {p.from}.</p> : null}<Blocks lines={p.lines} /></section>)}
          {t.commits ? <section className="lk-field"><h3 className="lk-label">Where it ran</h3><p className="lk-text"><Text s={t.commits} /></p></section> : null}
        </details>
      ) : null}
      <FactList items={[["Repository", r.repo], ["Pull request", `#${pr.number}`], ["Author", pr.author], ["Commit", pr.head_sha ? <span key="c" className="lk-mono">{pr.head_sha.slice(0, 7)}</span> : null], ["Checked", pr.check?.completed_at ? <Time key="t" at={pr.check.completed_at} now={now} /> : null]]} />
    </SidePanel>
  );
}

// ---- the page ----
export const ASK_AT_MOST = 10;
const OWNER_NAME = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_.][\w.-]*$/;
/** The sign-in hint, only for an expired or missing sign-in whose sentence does not already name the command. */
const signIn = (e: string): string => (/not (signed|logged) in|sign-in has expired|authentication|credentials/i.test(e) && !/\bgh auth \w/.test(e) ? ` ${SIGN_IN}` : "");
const SIGN_IN = "Sign in with gh auth login on the machine that serves this page.";
export const NOT_HERE = "This page reads GitHub with the login of the machine that serves the Hub, so it works only when you open the Hub on that machine.";
const showOf = (v: string | undefined): Show => (SHOWS.some(([k]) => k === v) ? (v as Show) : "needs");
/** The repository of the pull request the address names, when it is one. */
const repoOf = (pr: string | undefined): string | null => { const r = /^(.+)#\d+$/.exec(pr ?? "")?.[1]; return r && OWNER_NAME.test(r) ? r : null; };
/** The repositories one load asks GitHub for: the one picked, else the first ten; a link to a pull request of another one takes a place among them. */
export const askFor = (known: readonly string[], picked: string | undefined, pr?: string): string[] => {
  const first = picked ? [picked] : known.slice(0, ASK_AT_MOST), also = repoOf(pr);
  // the link's own spelling stands for the same repository in another case, so it is read once and the row the link names is found
  return !also || first.includes(also) ? first : [also, ...first.filter((r) => r.toLowerCase() !== also.toLowerCase())].slice(0, ASK_AT_MOST);
};
/** "a", "a and b", "a, b and 8 more". */
const names = (rs: readonly string[]): string => { const l = rs.length > 3 ? [...rs.slice(0, 2), `${rs.length - 2} more`] : rs; return l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`; };

export interface ChecksViewProps {
  /** Repositories known by owner/name; null while they load. */ known: string[] | null; knownError?: string | null;
  /** The list of repositories is still loading, though some are known already. */ listing?: boolean;
  /** The ones a person added on this page. */ added?: readonly string[]; reads: Reads; query?: Readonly<Record<string, string>>; now?: number;
  onFilter?: (q: Record<string, string | null>) => void; onRefresh?: () => void; onAdd?: (repo: string) => void; onRemove?: (repo: string) => void;
  /** The address of the page this list is drawn on: a repository page draws it under its own Checks tab. */ at?: string;
}

/** Reads a repository the Hub has no run of: the check works without `loki start`, so this page must too. */
function AddRepo({ added, onAdd, onRemove }: { added: readonly string[]; onAdd?: (repo: string) => void; onRemove?: (repo: string) => void }) {
  const [v, setV] = useState(""), [bad, setBad] = useState(false);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const r = ownerName(v); if (!r) { setBad(true); return; } setBad(false); setV(""); onAdd?.(r); }}>
      <TextField label="Repository on GitHub" value={v} onChange={(e) => { setV(e.target.value); setBad(false); }} placeholder="owner/name" kind="code" aria-invalid={bad}
        error={bad ? "Write it as owner/name, the way it reads in its GitHub address." : undefined} />
      <div><Button type="submit" className="lk-tap">Add it to this page</Button></div>
      {added.map((r) => <p key={r} className="lk-line">{r} <Button kind="plain" small className="lk-tap" onClick={() => onRemove?.(r)} aria-label={`Remove ${r} from this page`}>Remove</Button></p>)}
    </form>
  );
}

const columns = (now: number, at: string, query: Readonly<Record<string, string>>): Column<CheckRow>[] => [
  { key: "pr", label: "Pull request", cell: (r) => <><a className="lk-name lk-cut" href={withQuery(at, { ...query, pr: r.key })}>{r.pr.title}</a><span className="lk-f3 lk-xs lk-line">#{r.pr.number}{r.pr.author ? ` by ${r.pr.author}` : ""}</span></> },
  { key: "repo", label: "Repository", w: 200, from: 1280, cell: (r) => r.repo },
  { key: "result", label: "Result", w: 188, cell: (r) => <Result state={r.state} /> },
  { key: "why", label: "Why", w: 360, from: 1400, cell: (r) => <span className="lk-cut">{rowSentence(r)}</span> },
  { key: "updated", label: "Updated", w: 112, cell: (r) => (when(r.pr) ? <Time at={when(r.pr)} now={now} /> : <Tip text="Not known"><span className="lk-f3">-</span></Tip>) },
];

export function ChecksView({ known, knownError = null, listing = false, added = [], reads, query = {}, now = Date.now(), onFilter, onRefresh, onAdd, onRemove, at = href.hub("checks") }: ChecksViewProps) {
  const picked = query["repo"], show = showOf(query["show"]), asked = askFor(known ?? [], picked, query["pr"]), got = asked.map((r) => reads[r]);
  const embedded = at !== href.hub("checks");
  const all = checkRows(reads, asked).filter((r) => !picked || r.repo === picked || r.key === query["pr"]), rows = all.filter((r) => show === "all" || STATES[r.state].show === show);
  const busy = got.some((g) => !g || g.loading), settled = (picked !== undefined || (known !== null && !listing)) && got.every((g) => g && (g.answer || g.error));
  const open = query["pr"] ? all.find((r) => r.key === query["pr"]) ?? null : null;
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
  const close = (): void => onFilter?.({ pr: null });
  const set = (q: Record<string, string | null>): void => onFilter?.(q);
  const filters = [
    ...filtersOf([{ key: "repo", label: "Repository", options: (known ?? []).map((v) => ({ value: v, label: v })) }], picked ? { repo: picked } : {}, set),
    ...filtersOf([{ key: "show", label: "Result", options: SHOWS.filter(([k]) => k !== "branch" || show === k || n(k)).map(([k, label]) => ({ value: k, label: `${label}${n(k) ? ` ${n(k)}` : ""}` })) }], show === "needs" ? {} : { show }, (q) => set({ show: q["show"] === "needs" ? null : q["show"] ?? null })),
  ].filter((f) => !(embedded && f.key === "repo"));

  const noRow = (key: string): ReactNode => {
    const repo = repoOf(key), g = repo ? reads[repo] : undefined;
    if (g?.status === 403 && /loopback/.test(g.error ?? "")) return <NotAllowed>{NOT_HERE}</NotAllowed>;
    if (g?.error) return <ErrorNote what={`Could not read ${repo}. ${plainScope(g.error)}${signIn(g.error)}`} action={<Button onClick={onRefresh} busy={g.loading}>Try again</Button>} />;
    if (repo && !g?.answer) return <Loading what="Reading GitHub" />;
    if (g?.answer?.truncated) return <Empty icon="pr" title="Not among those read">{`${key} is not among the ${g.answer.prs.length} open pull requests that changed last, the ones read here. Open it on GitHub.`}</Empty>;
    return <Empty icon="pr" title="Not among those read">{`${key} is not among the open pull requests read here. It may be merged or closed.`}</Empty>;
  };

  let empty: ReactNode;
  if (notHere) empty = <Empty icon="lock" title="Not shown from here">{NOT_HERE}</Empty>;
  else if (asked.length === 0) empty = <Empty icon="repo" title="Which repository?" action={<AddRepo added={added} onAdd={onAdd} onRemove={onRemove} />}>Loki has not worked in a GitHub repository on this machine yet. Name one to see its pull requests here. Nothing is sent anywhere but GitHub.</Empty>;
  else if (all.length === 0) empty = failed.size >= 1 && got.every((g) => !g?.answer) ? null : <Empty icon="pr" title="No open pull request">{`No open pull request${where || " in these repositories"}.${missed}`}</Empty>;
  else empty = <Empty icon={show === "needs" && settled && some && !unsure && !where && all.every((r) => r.state !== "NONE") ? "check" : "pr"} title={show === "needs" ? (!settled ? "Nothing needs a look so far." : some ? clear : `No pull request here has been checked yet.${missed}`) : "No pull request here has this result."} action={<Button onClick={() => set({ show: "all" })}>{all.length === 1 ? "Show the open pull request" : `Show all ${all.length} open pull requests`}</Button>}>{show === "needs" ? "" : missed}</Empty>;
  /** nothing could be read: the line above says so, and an empty table under it would say nothing */
  const noneRead = !notHere && all.length === 0 && failed.size >= 1 && got.every((g) => !g?.answer) && !(knownError && known === null && !picked);
  const loadingRows = (known === null && !picked && !knownError) || (all.length === 0 && !settled && asked.length > 0);

  return (
    <>
      {notHere || (known !== null && asked.length === 0) ? null : (
        <FilterBar lead={<span className="lk-f3 lk-sm">{readAt ? `Read from GitHub ` : "Reading GitHub"}{readAt ? <Time at={readAt} now={now} /> : null}</span>} filters={filters}
          right={<Button icon="running" busy={busy} onClick={onRefresh}>Refresh</Button>} />
      )}
      <div className="lk-pad lk-nobot lk-notes">
      {notHere ? null : [...failed].map(([e, rs]) => <Note key={e} tone="warn">Could not read {rs.join(", ")}. {plainScope(e)}{signIn(e)}</Note>)}
      {knownError && known !== null && !picked ? <Note tone="warn">Could not list every repository Loki has worked in. {knownError} <Button small className="lk-tap" onClick={onRefresh}>Try again</Button></Note> : null}
      {!some && settled && all.length > 0 ? <Note tone="warn">None of these pull requests has a Loki verify check. <a href={href.repo(all[0]!.repo, "checks")}>Set it up on a repository's page.</a></Note> : null}
      </div>
      <div className="lk-scroll" tabIndex={0} aria-label="Pull requests" aria-busy={busy}>
        {noneRead ? null : <DataTable label="Pull request checks" columns={columns(now, at, query)} rows={notHere ? [] : rows} rowId={(r) => r.key} openId={open?.key ?? null} hrefOf={undefined} onPeek={(r) => onFilter?.({ pr: r.key })}
          loading={loadingRows && !knownError}
          error={knownError && known === null && !picked ? <ErrorNote what={knownError} action={<Button onClick={onRefresh}>Try again</Button>} /> : undefined}
          empty={rows.length === 0 && !loadingRows ? empty : undefined}
          summary={(r) => ({ title: r.pr.title, right: <Result state={r.state} />, facts: `${r.repo} #${r.pr.number}`, href: withQuery(at, { ...query, pr: r.key }) })} />}
        {asked.filter((r) => reads[r]?.answer?.truncated).map((r) => <p key={r} className="lk-f3 lk-xs">{r} has more open pull requests. These are the {reads[r]!.answer!.prs.length} that changed last.</p>)}
        {!picked && left > 0 && !notHere ? <p className="lk-f3 lk-xs">{left} more {left === 1 ? "repository was" : "repositories were"} not read. Pick one under Repository to read it.</p> : null}
      </div>
      {notHere || noneRead || asked.length === 0 ? null : (
        <div className="lk-pad">
          <details><summary className="lk-tap">How to read this</summary>
            {ORDER.filter((s) => !RARE.includes(s) || all.some((r) => r.state === s)).map((s) => <section key={s} className="lk-field"><Result state={s} /><p className="lk-text lk-f2">{STATES[s].means}</p></section>)}
            <p className="lk-text">Verified and Tested show that tests went from failing to passing. They do not show that the change is complete.</p>
          </details>
          <details><summary className="lk-tap">Read another repository here</summary><AddRepo added={added} onAdd={onAdd} onRemove={onRemove} /></details>
        </div>
      )}
      {open ? <Detail key={open.key} r={open} fresh={!reads[open.repo]?.loading && !reads[open.repo]?.error} checked={all.some((x) => x.repo === open.repo && x.pr.check)} now={now} onClose={close} />
        : query["pr"] ? <SidePanel held label="The pull request" title="Pull request" onClose={close}>{noRow(query["pr"])}</SidePanel> : null}
    </>
  );
}

// ---- loading: one read per repository, kept for a minute while the Hub is open, so coming back to the page is instant ----
const FRESH_MS = 60_000;
const EMPTY_READS: Reads = {};
let reads: Reads = EMPTY_READS;
let viewer = "", epoch = 0;
const currentReads = (): Reads => viewer === who() ? reads : EMPTY_READS;
const subs = new Set<() => void>();
const onReads = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
const put = (repo: string, p: Partial<RepoRead>): void => { reads = { ...reads, [repo]: { ...(reads[repo] ?? { answer: null, error: null, status: 0, loading: false, at: 0 }), ...p } }; for (const f of subs) f(); };
function read(repo: string, force: boolean): void {
  const by = who();
  if (viewer !== by) { viewer = by; reads = EMPTY_READS; epoch++; }
  const generation = epoch, had = reads[repo];
  if (had?.loading || (!force && had && Date.now() - had.at < FRESH_MS)) return;
  put(repo, { loading: true });
  hubGet<ChecksAnswer>(`/v1/verify-pr/checks?repo=${encodeURIComponent(repo)}${force ? "&refresh=1" : ""}`)
    .then((answer) => { if (generation === epoch && viewer === by && who() === by) put(repo, { answer, error: null, status: 200, loading: false, at: Date.now() }); })
    .catch((e: unknown) => { if (generation === epoch && viewer === by && who() === by) put(repo, { answer: null, error: e instanceof HttpError ? e.message : "The Hub did not answer. Check that it is running, then refresh.", status: e instanceof HttpError ? e.status : 0, loading: false, at: Date.now() }); });
}

const ADDED = "loki-control-checks-repos";
const savedRepos = (): string[] => { try { const v = JSON.parse(localStorage.getItem(`${ADDED}.${who()}`) ?? "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && OWNER_NAME.test(x)) : []; } catch { return []; } };

/** Closed, it asks this machine alone: GitHub is read only by the open part. */
export function ChecksLine(p: AboutLineProps) {
  const all = useSyncExternalStore(onReads, currentReads, currentReads);
  const [j, setJ] = useState<JourneysState | null>(null), [broken, setBroken] = useState(false), [again, setAgain] = useState(0);
  useEffect(() => {
    if (p.folder) return;
    let live = true;
    setBroken(false);
    getJourneys(p.repo).then((x) => { if (live) setJ(x); }, () => { if (live) setBroken(true); });
    return () => { live = false; };
  }, [p.repo, p.folder, p.open, again]);
  const look = checkRows(all, [p.repo]).filter((r) => STATES[r.state].show === "needs").length;
  const guarded = !j ? null : j.confirmed ? `${j.confirmed} journey${j.confirmed === 1 ? "" : "s"} guarded` : "no journey confirmed, a person merges every change";
  const state = p.folder || !guarded ? null : look ? `${look} pull request${look === 1 ? " needs" : "s need"} a look, ${guarded}` : guarded;
  const quiet = p.folder ? "This folder has no code host, so there are no pull requests to check." : !j && broken ? <CouldNotRead onRetry={() => setAgain((n) => n + 1)} /> : null;
  return (
    <FoldLine label="Safety checks" state={state} quiet={quiet} open={p.open} onToggle={p.onToggle}>
      {p.open && !p.folder ? <><VerifySetup key={`setup:${p.repo}`} repo={p.repo} /><Journeys key={p.repo} repo={p.repo} /><JourneyLinks repo={p.repo} /><Checks tick={0} repo={p.repo} /></> : null}
    </FoldLine>
  );
}

/** repo: one repository (its About line draws this); without it, every repository this Hub knows. */
export function Checks(props: { tick: number; repo?: string }) {
  return <ChecksRead key={JSON.stringify([who(), props.repo])} {...props} />;
}

function ChecksRead({ tick, repo }: { tick: number; repo?: string }) {
  const at = repo ? `${href.repo(repo)}/checks` : href.hub("checks"), route = useRoute();
  const query = repo ? { ...(route.query ?? {}), repo } : route.query ?? {}, all = useSyncExternalStore(onReads, currentReads, currentReads);
  const [worked, setWorked] = useState<string[] | null>(null), [knownError, setKnownError] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>(savedRepos), [now, setNow] = useState(Date.now), [again, setAgain] = useState(0);
  // The repositories added here, the last one first, then the ones Loki has worked in, the most pieces of work first: only the first ten are read.
  useEffect(() => {
    if (repo) { setWorked([repo]); return; }
    let alive = true;
    getWorkIndex({ limit: 1 }).then((w) => { if (alive) { setWorked((w.facets?.repos ?? []).map((r) => r.value).filter((r) => OWNER_NAME.test(r))); setKnownError(null); } })
      .catch((e: unknown) => { if (alive) setKnownError((e as Error).message || "Could not load the repositories."); });
    return () => { alive = false; };
  }, [tick, again, repo]);
  // the ones added under Repositories are offered too, so they are not typed again; a Hub elsewhere answers none
  const [cloned, setCloned] = useState<string[]>([]);
  useEffect(() => {
    if (repo) return;
    let alive = true;
    getRepos().then((r) => { if (alive) setCloned(r.added ?? []); }, () => { if (alive) setCloned([]); });
    return () => { alive = false; };
  }, [tick, again, repo]);
  const known = useMemo(() => { const all = [...added, ...(worked ?? []), ...(repo ? [] : cloned)].filter((r, i, a) => a.findIndex((x) => x.toLowerCase() === r.toLowerCase()) === i); /* one repository, whatever case each source spells it in */ return worked || all.length ? all : null; }, [worked, added, cloned, repo]);
  const picked = query["repo"], askKey = askFor(known ?? [], picked, query["pr"]).join(" ");
  useEffect(() => { for (const r of askKey.split(" ").filter(Boolean)) read(r, false); }, [askKey, tick]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []); // keeps "just now" true; it asks GitHub nothing
  useEffect(() => { setNow(Date.now()); }, [all]);
  const save = (f: (o: string[]) => string[]): void => setAdded((o) => { const n = f(o); try { localStorage.setItem(`${ADDED}.${who()}`, JSON.stringify(n)); } catch { /* storage blocked: kept until the page closes */ } return n; });
  const refresh = useCallback((): void => { setAgain((k) => k + 1); for (const r of askKey.split(" ").filter(Boolean)) read(r, true); }, [askKey]);

  return <ChecksView at={at} known={known} knownError={knownError} listing={worked === null && knownError === null} added={added} reads={all} query={query} now={now} onRefresh={refresh}
    onFilter={(q) => setQuery({ ...query, ...q, ...(q["pr"] === undefined ? { pr: null } : {}) })} onAdd={(r) => save((o) => [r, ...o.filter((x) => x !== r)])} onRemove={(r) => save((o) => o.filter((x) => x !== r))} />;
}
