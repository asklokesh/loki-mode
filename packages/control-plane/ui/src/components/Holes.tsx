// Known holes: the dependency holes of every repository a person may see, one row each with its state, and the fixes Loki proposes.
// Holes {repo?}   self-reading: GET /v1/holes (rows, counts, per repository reads), GET /v1/holes/groups, GET /v1/holes/rule. Pass repo for one repository's tab.
// Buttons come only from the server: a row's `actions`, a group's `can_fix`. Scan and Fix post to /v1/holes/scan and /v1/holes/fix; a decision posts to /v1/holes/<key>/decide.
// Built from the shared parts only (Status, Table, Controls); no style of its own.
import { useCallback, useEffect, useRef, useState } from "react";
import { get, HttpError, sendJson } from "../api";
import { day } from "../lib/model";
import { Field, Button, Dialog, FoldLine, type AboutLineProps, PageHead, Segmented, Select, Switch, TextArea, TextField } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { FindingsImported } from "./FindingsImported";
import { DataTable, type Column } from "./Table";
import { Count, Empty, ErrorNote, FactList, Loading, Note, Tag, Time } from "./Status";

type Sev = "critical" | "high" | "moderate" | "low" | "unknown";
export interface HoleAction { id: string; label: string; path: string; body: Record<string, unknown> | null; ask?: { name: string; label: string; required?: boolean }[] }
export interface HoleRow { instead?: string | null; key: string; repo: string; name: string; versions?: string[]; file: string; ecosystem: string; ids: string[]; severity: Sev; state: string; say: string; reach?: string; due_at?: string | null; group?: string | null; fix_group?: string | null; actions?: HoleAction[]; decided_before?: { repo: string; kind: string; reason: string | null; until: string | null; by: string; at: string } | null }
export interface HoleCounts { open: number; past_fix_by: number; gone: number; came_back: number; waiting: number; not_judged: number }
export interface RepoRead { repo: string; scanned_at: string | null; last_try_at?: string | null; failure_kind?: string | null; not_read: { path: string }[]; names_not_asked_about: number; rule_say?: string | null }
export interface HolesAnswer { holes: HoleRow[]; counts: HoleCounts; repos: RepoRead[]; can?: { decide: boolean; fix: boolean; scan: boolean } }
export interface HoleStep { name: string; from: string; to: string | null; clears: string[]; stays: string[]; comes: string[] }
export interface HoleGroup { key: string; repo: string; kind: "safe" | "breaking" | "no fix"; steps: HoleStep[]; say?: string; instead?: string | null; actions?: HoleAction[] }
export interface HoleRule { fix_by_days: Record<string, number>; open_at_once: number | null; use_list_date: boolean; rescan_hours: number | null; hold_new_at: Sev | null; private_prefixes: string[]; send_unknown: boolean; fix_safe_a_day?: number | null; scan_new?: boolean }

const SEV: Record<Sev, [string, Weight]> = { critical: ["Critical", "look"], high: ["High", "look"], moderate: ["Moderate", undefined], low: ["Low", "quiet"], unknown: ["Not rated", "quiet"] };
const KIND: Record<HoleGroup["kind"], string> = { safe: "Safe step", breaking: "Breaking step", "no fix": "No fix yet" };
const FILTERS = [["open", "Open"], ["fixing", "Being fixed"], ["gone", "Gone"], ["all", "All"]] as const;
const FIXING = new Set(["fix running", "pull request open", "merged", "waits on a person"]);
const GONE = new Set(["gone", "live"]);
const s = (n: number): string => (n === 1 ? "" : "s");

export const sevMark = (v: Sev) => { const [w, weight] = SEV[v] ?? SEV.unknown; return <StateWord word={w} weight={weight} />; };
/** The filter's own rows: Open is what still needs doing, Being fixed is work in flight, Gone is fixed or live. Pure. */
export function inFilter(r: Pick<HoleRow, "state">, f: string): boolean {
  if (f === "all") return true;
  if (f === "gone") return GONE.has(r.state);
  if (f === "fixing") return FIXING.has(r.state);
  return !GONE.has(r.state) && !FIXING.has(r.state) && r.state !== "declined" && r.state !== "does not apply";
}
/** The one plain first sentence, from the server's counts. Pure. */
const NOT_READ = "Nothing has been scanned yet, so Loki cannot say whether there are known holes.";
export function lede(c: HoleCounts): string {
  if (!c.open && !c.waiting && !c.came_back) return c.gone ? `No open hole. ${c.gone} fixed.` : "No known hole in what was read.";
  const parts = [`${c.open} open hole${s(c.open)}`];
  if (c.past_fix_by) parts.push(`${c.past_fix_by} past the date to fix`);
  if (c.came_back) parts.push(`${c.came_back} came back`);
  if (c.waiting) parts.push(`${c.waiting} wait${c.waiting === 1 ? "s" : ""} on a person`);
  return `${parts.join(", ")}.`;
}

/** The line for a decision made on the same hole in another repository; "" when there is none. The repository, name and reason are shown as text only. Pure. */
export function beforeSay(r: Pick<HoleRow, "decided_before">): string {
  const d = r.decided_before;
  if (!d) return "";
  const what = d.kind === "accept_until" ? `accepted until ${day(d.until)}` : "does not apply";
  return `Decided before in ${d.repo}: ${what}, by ${d.by}, ${day(d.at)}${d.reason ? `. Reason: ${d.reason}` : ""}`;
}

const DECIDES = new Set(["decide_hole", "decide_same"]);

/** One hole opened from its row, so a phone reaches the same buttons as the wide table. */
function Opened({ row, busy, onClose, onDecide, onFix }: { row: HoleRow; busy: boolean; onClose: () => void; onDecide: (a: HoleAction) => void; onFix: () => void }) {
  const before = beforeSay(row);
  return (
    <Dialog title={`${row.name} ${(row.versions ?? []).join(", ")}`.trim()} slim onClose={onClose} foot={<Button onClick={onClose}>Close</Button>}>
      <p><Tag>{row.state}</Tag> {row.repo}: {row.say}</p>
      {before ? <p>{before}</p> : null}
      {row.instead ? <Note>{row.instead}</Note> : null}
      <div className="lk-acts">{(row.actions ?? []).filter((x) => DECIDES.has(x.id) || x.id === "fix_holes").map((x) => <Button key={x.label} className="lk-tap" disabled={busy} onClick={() => (DECIDES.has(x.id) ? onDecide(x) : onFix())}>{x.label}</Button>)}</div>
    </Dialog>
  );
}

function stepSay(g: HoleGroup): string {
  const clears = new Set(g.steps.flatMap((x) => x.clears)).size, stays = new Set(g.steps.flatMap((x) => x.stays)).size, comes = new Set(g.steps.flatMap((x) => x.comes)).size;
  return `Clears ${clears}, stays ${stays}, brings ${comes}.`;
}

function Decide({ row, kind, onClose, onDone }: { row: HoleRow; kind: HoleAction; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState(""), [until, setUntil] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const pending = useRef(false);
  const needsDate = (kind.ask ?? []).some((x) => x.name === "until");
  const given = typeof kind.body?.["reason"] === "string"; // the server already wrote the reason: nothing to type
  const go = (): void => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setErr(null);
    sendJson("POST", kind.path, { ...(kind.body ?? {}), ...(given ? {} : { reason }), ...(needsDate ? { until } : {}) })
      .then(() => { onDone(); onClose(); }).catch((e: unknown) => {
        if (e instanceof HttpError && [401, 403, 404, 409].includes(e.status)) { onClose(); onDone(); }
        else setErr((e as Error).message);
      }).finally(() => { pending.current = false; setBusy(false); });
  };
  return (
    <Dialog title={kind.label} slim onClose={() => { if (!pending.current) onClose(); }} foot={<><Button onClick={() => { if (!pending.current) onClose(); }}>Cancel</Button><Button kind="main" busy={busy} disabled={((kind.ask ?? []).some((x) => x.name === "reason") && !reason.trim()) || (needsDate && !until)} onClick={go}>{kind.label}</Button></>}>
      <p className="lk-long">{row.name} in {row.repo}: {row.say}</p>
      {given ? <p>{beforeSay(row)}</p> : <TextField label="Why" value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />}
      {needsDate ? <TextField label="Until" type="date" value={until} onChange={(e) => setUntil(e.target.value)} /> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

/** The organisation's rule: when each kind must be fixed, how often to look again, and what a new hole does. Written by an admin only; the server refuses anyone else. */
function RuleForm({ rule, revision, onSaved, onRefresh }: { rule: HoleRule; revision: string; onSaved: (r: HoleRule, revision: string) => void; onRefresh: () => void }) {
  const [v, setV] = useState(rule), [busy, setBusy] = useState(false), [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const pending = useRef(false), [refused, setRefused] = useState(false), [changed, setChanged] = useState(false);
  const [prefixes, setPrefixes] = useState(rule.private_prefixes.join(", ")); // the words as typed: rebuilt from the list, a comma or a new line would be gone as soon as it was typed
  const days = (k: string): string => (v.fix_by_days[k] === undefined ? "" : String(v.fix_by_days[k]));
  const setDays = (k: string, t: string): void => { const o = { ...v.fix_by_days }; if (t === "" || !(Number(t) > 0)) delete o[k]; else o[k] = Math.floor(Number(t)); setV({ ...v, fix_by_days: o }); };
  const save = (): void => {
    if (pending.current || refused || changed) return;
    pending.current = true;
    setBusy(true); setSaid(null);
    sendJson<{ rule: HoleRule; revision: string }>("PUT", "/v1/holes/rule", { rule: v, revision }).then((r) => {
      if (!r.rule || !/^[a-f0-9]{64}$/.test(r.revision)) {
        setChanged(true); setSaid({ t: "Hub could not confirm the saved revision. Read the current rule before editing it again.", bad: true }); return;
      }
      setSaid({ t: "Organisation rule saved.", bad: false }); onSaved(r.rule, r.revision);
    })
      .catch((e: unknown) => {
        if (e instanceof HttpError && [401, 403].includes(e.status)) setRefused(true);
        if (e instanceof HttpError && [409, 428].includes(e.status)) setChanged(true);
        setSaid({ t: (e as Error).message, bad: true });
      }).finally(() => { pending.current = false; setBusy(false); });
  };
  return (
    <section className="lk-picks" aria-label="The rule">
      <h2>Organisation scanning rule</h2>
      <p>An organisation admin must save changes. They apply across the organisation.</p>
      <p>Days to fix a hole once it is found, by how dangerous it is. Empty means no date.</p>
      {(["exploited", "critical", "high", "moderate", "low"] as const).map((k) => <TextField key={k} width="s" label={k === "exploited" ? "Known to be used in attacks" : SEV[k][0]} inputMode="numeric" value={days(k)} onChange={(e) => setDays(k, e.target.value)} />)}
      <Field label="Hold a label back when a change brings a hole at or above">{(f) => <Select id={f.id} label="Hold a label back when a change brings a hole at or above" value={v.hold_new_at ?? ""} placeholder="Never holds a label" onChange={(x) => setV({ ...v, hold_new_at: (x || null) as Sev | null })} options={[{ value: "", label: "Never holds a label" }, ...(["critical", "high", "moderate", "low"] as const).map((k) => ({ value: k, label: SEV[k][0] }))]} />}</Field>
      <TextField width="s" label="Safe fixes Loki starts by itself each day" help="Empty means none. A safe fix moves a package to a version that breaks nothing known and brings nothing new. Breaking steps still wait for your go." inputMode="numeric" value={v.fix_safe_a_day ?? ""} onChange={(e) => setV({ ...v, fix_safe_a_day: Number(e.target.value) >= 1 ? Math.floor(Number(e.target.value)) : null })} />
      <div className="lk-picks">
        <p className="lk-check"><Switch label="Count days from the date the advisory was listed" checked={v.use_list_date} onChange={(b) => setV({ ...v, use_list_date: b })} /><span>Count days from the date the advisory was listed</span></p>
        <p className="lk-check"><Switch label="Ask the advisory source about packages it does not know by name" checked={v.send_unknown} onChange={(b) => setV({ ...v, send_unknown: b })} /><span>Ask the advisory source about packages it does not know by name</span></p>
        <p className="lk-check"><Switch label="Also scan repositories nobody has scanned yet" checked={v.scan_new === true} onChange={(b) => setV({ ...v, scan_new: b })} /><span>Also scan repositories nobody has scanned yet</span></p>
      </div>
      <p className="lk-f3">A scan sends the names and versions of a repository's packages to the advisory source. Names with a private prefix are never sent.</p>
      <TextArea label="Private package prefixes, one per line or comma" help="Names that start with these are never sent out." value={prefixes} onChange={(e) => { setPrefixes(e.target.value); setV({ ...v, private_prefixes: e.target.value.split(/[\n,]/).map((t) => t.trim()).filter(Boolean) }); }} />
      <div><Button kind="main" busy={busy} disabled={refused || changed} onClick={save}>Save the rule</Button></div>
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {changed ? <Button small onClick={onRefresh}>Discard draft and read current rule</Button> : null}
    </section>
  );
}

/** The quiet line of a part that cannot be read, with what to press. */
export const CouldNotRead = ({ onRetry }: { onRetry: () => void }) => <>Could not be read. <Button small className="lk-tap" onClick={onRetry}>Try again</Button></>;
const wasRead = (a: HolesAnswer): boolean => (a.holes ?? []).length > 0 || a.repos.some((r) => !!r.scanned_at);

/** GET /v1/holes/drift, with the server's field names (server/drift_facts.ts). */
export interface DriftAnswer {
  only_your_repositories?: boolean;
  release_age: { known: boolean; why: string | null };
  behind_a_fix: { org: string; repo: string; file: string; ecosystem: string; name: string; held: string[]; fixed_in: string[]; holed_since: string; judged_by_newest_scan: boolean }[];
  versions: { known: boolean; why: string | null; rows: { org: string; ecosystem: string; name: string; versions: { version: string; repos: string[]; in_scans_since: string }[] }[]; repos_without_list: string[] };
  newest_scan_failed: string[];
  /** The repositories whose newest answered scan these lists come from. */
  repos?: { repo: string; files_not_read: number }[];
}

/** What is drawn under "Versions". failed: "gone" for a read that is refused or not there, "broken" for any other failure. Pure. */
export function VersionsView({ d, failed, onRetry }: { d: DriftAnswer | null; failed?: "gone" | "broken" | null; onRetry?: () => void }) {
  if (failed === "gone") return <p className="lk-f3">Versions: not available on this Hub.</p>;
  if (failed) return <p className="lk-quiet"><CouldNotRead onRetry={onRetry ?? (() => undefined)} /></p>;
  if (!d) return <Loading what="Reading the versions held" />;
  const v = d.versions;
  // "None" is a claim about lists that were read: with no scan, or no package list in any, it is not known.
  const unscanned = d.repos?.length === 0, noList = !!d.repos && v.repos_without_list.length >= d.repos.length;
  const partly = (d.repos ?? []).filter((r) => r.files_not_read > 0).map((r) => r.repo);
  return (
    <>
      {d.only_your_repositories ? <p className="lk-f3">Only the repositories you can open.</p> : null}
      <h3>Packages held in more than one version</h3>
      {!v.known ? <p>{v.why}</p> : v.rows.length ? <ul>{v.rows.map((r) => (
        <li key={JSON.stringify([r.org, r.ecosystem, r.name])} className="lk-long">{r.name}
          <ul>{r.versions.map((x) => <li key={x.version}>{x.version}: {x.repos.join(", ")}, in scans since {day(x.in_scans_since)}</li>)}</ul>
        </li>))}</ul> : <p>{noList ? "Not known: no package list has been read." : "None in the package lists read."}</p>}
      <h3>Versions behind a named fix</h3>
      {d.behind_a_fix.length ? <ul>{d.behind_a_fix.map((b) => (
        <li key={JSON.stringify([b.org, b.repo, b.file, b.ecosystem, b.name])} className="lk-long">{b.name} {b.held.join(", ")} in {b.repo}: fixed in {b.fixed_in.join(", ")}, hole listed by a scan since {day(b.holed_since)}{b.judged_by_newest_scan ? "" : ", not judged by the newest scan"}</li>))}</ul> : <p>{unscanned ? "Not known: no repository has been scanned." : "None recorded."}</p>}
      {v.repos_without_list.length ? <><h3>Repositories without a package list</h3><p className="lk-long">{v.repos_without_list.join(", ")}</p></> : null}
      {partly.length ? <><h3>Repositories with files that could not be read</h3><p className="lk-long">{partly.join(", ")}</p></> : null}
      {d.newest_scan_failed.length ? <><h3>Repositories whose newest scan failed</h3><p className="lk-long">{d.newest_scan_failed.join(", ")}</p></> : null}
      {d.release_age.why ? <p className="lk-f3">{d.release_age.why}</p> : null}
    </>
  );
}

/** The folded section: read when it is opened. */
function VersionsFold({ q }: { q: string }) {
  const [open, setOpen] = useState(false), [d, setD] = useState<DriftAnswer | null>(null), [failed, setFailed] = useState<"gone" | "broken" | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setD(null); setFailed(null);
    get<DriftAnswer>(`/v1/holes/drift${q}`).then((x) => {
      if (!live) return;
      if (x.versions && x.behind_a_fix && x.release_age && x.newest_scan_failed) setD(x); else setFailed("gone");
    }, (e: unknown) => { if (live) setFailed(e instanceof HttpError && [401, 403, 404, 503].includes(e.status) ? "gone" : "broken"); });
    return () => { live = false; };
  }, [open, q, again]);
  return (
    <FoldLine label="Versions" state={failed === "gone" ? "not available on this Hub" : "held across repositories"} open={open} onToggle={() => setOpen(!open)}>
      <VersionsView d={d} failed={failed} onRetry={() => setAgain((n) => n + 1)} />
    </FoldLine>
  );
}

export function HolesLine(p: AboutLineProps) {
  const [result, setResult] = useState<{ repo: string; data: HolesAnswer | null } | null>(null), [again, setAgain] = useState(0);
  const a = result?.repo === p.repo ? result.data : null, broken = result?.repo === p.repo && !result.data;
  useEffect(() => {
    let live = true;
    setResult(null);
    get<HolesAnswer>(`/v1/holes?repo=${encodeURIComponent(p.repo)}`).then((x) => { if (live) setResult({ repo: p.repo, data: x }); },
      () => { if (live) setResult({ repo: p.repo, data: null }); });
    return () => { live = false; };
  }, [p.repo, p.open, again]);
  return (
    <FoldLine label="Known holes" state={a ? (wasRead(a) ? lede(a.counts) : "not scanned yet") : null} quiet={!a && broken ? <CouldNotRead onRetry={() => setAgain((n) => n + 1)} /> : null} open={p.open} onToggle={p.onToggle}>
      {p.open ? <Holes key={p.repo} repo={p.repo} /> : null}
    </FoldLine>
  );
}

export function Holes({ repo }: { repo?: string }) {
  return <HolesForScope key={repo ?? ""} repo={repo} />;
}

function HolesForScope({ repo }: { repo?: string }) {
  const [a, setA] = useState<HolesAnswer | null>(null), [groups, setGroups] = useState<HoleGroup[]>([]), [rule, setRule] = useState<{ value: HoleRule; revision: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null), [f, setF] = useState<string>("open"), [busy, setBusy] = useState<string | null>(null), [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [deciding, setDeciding] = useState<{ row: HoleRow; kind: HoleAction } | null>(null), [rulesOpen, setRulesOpen] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [groupsError, setGroupsError] = useState(false), [ruleError, setRuleError] = useState(false);
  const turn = useRef(0), pending = useRef(false);
  const q = repo ? `?repo=${encodeURIComponent(repo)}` : "";
  const load = useCallback(() => {
    const my = ++turn.current;
    setA(null); setGroups([]); setRule(null); setErr(null); setGroupsError(false); setRuleError(false);
    get<HolesAnswer>(`/v1/holes${q}`).then((x) => { if (my === turn.current) setA(x); })
      .catch((e: unknown) => { if (my === turn.current) setErr(e instanceof HttpError && [401, 403, 404].includes(e.status) ? "This sign-in cannot read known holes in the selected scope." : (e as Error).message); });
    get<{ groups: HoleGroup[] }>(`/v1/holes/groups${q}`).then((x) => { if (my === turn.current) setGroups(x.groups ?? []); })
      .catch(() => { if (my === turn.current) setGroupsError(true); });
    get<{ rule: HoleRule | null; can_edit?: boolean; revision?: string }>("/v1/holes/rule", { fresh: true }).then((x) => {
      const revision = x.can_edit === true && typeof x.revision === "string" && /^[a-f0-9]{64}$/.test(x.revision) ? x.revision : null;
      if (my === turn.current) setRule(x.rule ? { value: x.rule, revision } : null);
    })
      .catch(() => { if (my === turn.current) setRuleError(true); });
  }, [q]);
  useEffect(() => { load(); return () => { ++turn.current; }; }, [load]);
  const post = (what: string, path: string, body: unknown, done: (r: never) => string): void => {
    if (pending.current) return;
    pending.current = true;
    setBusy(what); setSaid(null);
    sendJson("POST", path, body).then((r) => setSaid({ t: done(r as never), bad: false }))
      .catch((e: unknown) => setSaid({ t: (e as Error).message, bad: true }))
      .finally(() => { pending.current = false; setBusy(null); load(); });
  };
  const scan = (): void => {
    const list = repo ? [repo] : [...new Set((a?.repos ?? []).map((r) => r.repo))];
    if (pending.current || !list.length) return;
    pending.current = true;
    setBusy("scan"); setSaid(null);
    void Promise.allSettled(list.map((x) => sendJson<{ queued?: boolean; started?: boolean }>("POST", "/v1/holes/scan", { repo: x })))
      .then((results) => {
        const queued = results.filter((r) => r.status === "fulfilled" && r.value.queued).length;
        const started = results.filter((r) => r.status === "fulfilled" && r.value.started).length;
        const unknown = results.length - queued - started;
        const error = results.find((r) => r.status === "rejected");
        setSaid({ t: `Scans: ${queued} queued, ${started} started, ${unknown} unconfirmed.${error ? ` ${String(error.reason)}` : ""} Refresh for results.`, bad: unknown > 0 });
      }).finally(() => { pending.current = false; setBusy(null); load(); });
  };
  const fix = (keys: string[], what: string): void => post(what, "/v1/holes/fix", { groups: keys }, (r: { started?: unknown[]; refused?: { why: string }[] }) => `${r.started?.length ?? 0} fix${(r.started?.length ?? 0) === 1 ? "" : "es"} started${r.refused?.length ? `, ${r.refused.length} refused: ${r.refused[0]!.why}` : ""}.`);

  if (err && !a) return <ErrorNote what="The known holes could not be read." action={<Button onClick={load}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the known holes" />;
  const all = a.holes ?? [], rows = all.filter((r) => inFilter(r, f)), safe = groups.filter((g) => g.kind === "safe" && g.actions?.some((x) => x.id === "fix_holes"));
  const one = all.find((r) => r.key === open) ?? null;
  const canScan = a.can?.scan === true && (!!repo || a.repos.length > 0);
  const cols: Column<HoleRow>[] = [
    { key: "sev", label: "How dangerous", w: 130, cell: (r) => sevMark(r.severity) },
    { key: "pkg", label: "Package", cell: (r) => <><Button kind="plain" small className="lk-long" aria-label={`Open ${r.name} in ${r.repo}`} onClick={() => setOpen(r.key)}>{r.name}</Button>{r.versions?.length ? <span className="lk-f3 lk-long"> {r.versions.join(", ")}</span> : null}{repo ? null : <div className="lk-f3 lk-long">{r.repo}</div>}</> },
    { key: "ids", label: "Hole", from: 1280, cell: (r) => <span className="lk-f2">{r.ids.slice(0, 2).join(", ")}{r.ids.length > 2 ? ` and ${r.ids.length - 2} more` : ""}</span> },
    { key: "state", label: "Where it stands", cell: (r) => <><Tag>{r.state}</Tag><div className="lk-f3">{r.say}{r.due_at ? <> Fix by <Time at={r.due_at} ago={false} />.</> : null}</div>{r.decided_before ? <div className="lk-f3">{beforeSay(r)}</div> : null}</> },
    { key: "act", label: "Actions", w: 210, cell: (r) => <div className="lk-acts">{(r.actions ?? []).filter((x) => DECIDES.has(x.id)).map((x) => <Button key={x.label} small disabled={!!busy} aria-label={`${x.label}: ${r.name} in ${r.repo}`} onClick={() => setDeciding({ row: r, kind: x })}>{x.label}</Button>)}</div> },
  ];
  const gcols: Column<HoleGroup>[] = [
    { key: "what", label: "Step", cell: (g) => <><strong>{g.steps.slice(0, 2).map((x) => `${x.name} ${x.from} to ${x.to ?? "no fix"}`).join(", ")}{g.steps.length > 2 ? ` and ${g.steps.length - 2} more` : ""}</strong>{repo ? null : <div className="lk-f3">{g.repo}</div>}</> },
    { key: "kind", label: "Kind", w: 130, cell: (g) => <Tag>{KIND[g.kind]}</Tag> },
    { key: "eff", label: "What it does", cell: (g) => <><span>{g.say ?? stepSay(g)}</span>{g.instead ? <p className="lk-f3 lk-long">{g.instead}</p> : null}</> },
    { key: "go", label: "Fix", w: 90, cell: (g) => !g.actions?.some((x) => x.id === "fix_holes") ? null : <Button small kind="main" className="lk-tap" disabled={!!busy} busy={busy === g.key} aria-label={`Fix ${g.steps.map((x) => x.name).join(", ")}${repo ? "" : ` in ${g.repo}`}`} onClick={() => fix([g.key], g.key)}>Fix</Button> },
  ];
  const read = wasRead(a); // with no scan yet, "no known hole" would be a claim nobody checked
  return (
    <section className={repo ? undefined : "lk-scroll"} aria-label="Known holes"><div className="lk-pad">
      {repo ? <div className="lk-head"><div className="lk-grow"><p className="lk-facts">{read ? lede(a.counts) : NOT_READ}</p></div><div className="lk-acts">
        {canScan ? <Button disabled={!!busy} busy={busy === "scan"} onClick={scan}>Scan this repository</Button> : null}
        <Button small onClick={load} disabled={!!busy}>Refresh results</Button>
        <Button href={`/v1/holes/report?format=csv${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`} icon="get">Report</Button>
      </div></div> : <PageHead title="Known holes" facts={read ? lede(a.counts) : NOT_READ} actions={<>
        {canScan ? <Button disabled={!!busy} busy={busy === "scan"} onClick={scan}>Rescan listed repositories</Button> : null}
        {a.can?.fix && safe.length ? <Button kind="main" disabled={!!busy} busy={busy === "all"} onClick={() => fix(safe.map((g) => g.key), "all")}>Start {safe.length} safe fix{safe.length === 1 ? "" : "es"}</Button> : null}
        <Button small onClick={load} disabled={!!busy}>Refresh results</Button>
        <Button href={`/v1/holes/report?format=csv${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`} icon="get">Report</Button>
      </>} />}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {a.repos.filter((r) => repo || !r.scanned_at || r.failure_kind || r.not_read.length || r.names_not_asked_about).map((r) => (
        <Note key={r.repo} tone={r.failure_kind ? "warn" : undefined}>
          <span className="lk-long">{r.repo}</span>{r.scanned_at ? <>. Last completed scan <Time at={r.scanned_at} /></> : ". No completed scan"}
          {r.failure_kind ? <>. The latest scan attempt{r.last_try_at ? <> <Time at={r.last_try_at} /></> : null} failed ({r.failure_kind})</> : null}
          {r.not_read.length ? `. ${r.not_read.length} file${s(r.not_read.length)} not read (${r.not_read.slice(0, 2).map((x) => x.path).join(", ")})` : ""}
          {r.names_not_asked_about ? `. ${r.names_not_asked_about} name${s(r.names_not_asked_about)} not asked about` : ""}.{r.rule_say ? ` ${r.rule_say}` : ""}
        </Note>
      ))}
      {read ? <FactList items={[["Open", <Count key="o" n={a.counts.open} />], ["Past the date", <Count key="p" n={a.counts.past_fix_by} />], ["Fixed", <Count key="g" n={a.counts.gone} />], ["Came back", <Count key="c" n={a.counts.came_back} />], ["Not judged", <Count key="n" n={a.counts.not_judged} />]]} /> : null}
      <Segmented label="Show" value={f} options={FILTERS.map(([value, label]) => ({ value, label }))} onChange={setF} />
      <DataTable<HoleRow> label="Known holes" columns={cols} rows={rows} rowId={(r) => r.key} flush wrap onOpen={(r) => setOpen(r.key)}
        summary={(r) => ({ right: sevMark(r.severity), title: `${r.name} ${(r.versions ?? []).join(", ")}`.trim(), facts: [repo ? null : r.repo, r.state, r.say, beforeSay(r)].filter(Boolean).join(" · ") })}
        empty={!read ? <Empty title="No scan results yet">{repo ? canScan ? "Scan this repository to read its package files." : "Ask someone with scan access to scan this repository." : "Open a repository to see its scan history or start its first scan."}</Empty> : <Empty title={all.length ? "No holes in this view" : "No known hole"}>{all.length ? "Select All to review the recorded findings." : "Nothing was found in the files read by the recorded scans."}</Empty>} />
      <FindingsImported repo={repo} />
      <VersionsFold q={q} />
      {groupsError ? <ErrorNote what="Proposed fixes could not be read." action={<Button small onClick={load} disabled={!!busy}>Refresh results</Button>} /> : null}
      {groups.length ? <>
        <h2>What Loki proposes</h2>
        <DataTable<HoleGroup> label="Proposed fixes" columns={gcols} rows={groups} rowId={(g) => g.key} flush wrap summary={(g) => ({ title: g.steps[0] ? `${g.steps[0].name} ${g.steps[0].from} to ${g.steps[0].to ?? "no fix"}` : g.key, facts: [g.repo, KIND[g.kind], g.say ?? stepSay(g), g.instead].filter(Boolean).join(" · "),
          right: g.actions?.some((x) => x.id === "fix_holes") ? <Button small disabled={!!busy} onClick={() => fix([g.key], g.key)}>Fix</Button> : undefined })} />
      </> : null}
      {ruleError ? <ErrorNote what="The organisation scanning rule could not be read." action={<Button small onClick={load} disabled={!!busy}>Refresh results</Button>} /> : null}
      {rule ? <><Button icon={rulesOpen ? "up" : "down"} aria-expanded={rulesOpen} onClick={() => setRulesOpen(!rulesOpen)}>The rule</Button>{rulesOpen ? rule.revision
        ? <RuleForm rule={rule.value} revision={rule.revision} onRefresh={load} onSaved={(value, revision) => setRule({ value, revision })} />
        : <section aria-label="The rule"><h2>Organisation scanning rule</h2>
          <p>Ask an organisation admin to change this rule.</p>
          <FactList items={[
            ["Days to fix", Object.entries(rule.value.fix_by_days).map(([level, days]) => `${level}: ${days}`).join(", ") || "No deadlines set"],
            ["Hold threshold", rule.value.hold_new_at ?? "None"],
            ["Safe fixes started each day", rule.value.fix_safe_a_day ?? "None"],
            ["First scans", rule.value.scan_new ? "Automatic" : "On request"],
          ]} />
        </section> : null}</> : null}
      {one ? <Opened row={one} busy={!!busy} onClose={() => setOpen(null)} onDecide={(x) => { setOpen(null); setDeciding({ row: one, kind: x }); }} onFix={() => { setOpen(null); if (one.fix_group) fix([one.fix_group], one.fix_group); }} /> : null}
      {deciding ? <Decide row={deciding.row} kind={deciding.kind} onClose={() => setDeciding(null)} onDone={load} /> : null}
    </div></section>
  );
}
