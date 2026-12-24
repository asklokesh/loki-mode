// Known holes: the dependency holes of every repository a person may see, one row each with its state, and the fixes Loki proposes.
// Holes {repo?}   self-reading: GET /v1/holes (rows, counts, per repository reads), GET /v1/holes/groups, GET /v1/holes/rule. Pass repo for one repository's tab.
// Buttons come only from the server: a row's `actions`, a group's `can_fix`. Scan and Fix post to /v1/holes/scan and /v1/holes/fix; a decision posts to /v1/holes/<key>/decide.
// Built from the shared parts only (Status, Table, Controls); no style of its own.
import { useCallback, useEffect, useState } from "react";
import { get, sendJson } from "../api";
import { day } from "../lib/model";
import { Field, Button, Dialog, FoldLine, type AboutLineProps, PageHead, Segmented, Select, Switch, TextArea, TextField } from "./Controls";
import { Icon, type IconId, type Tone } from "./Icon";
import { FindingsImported } from "./FindingsImported";
import { DataTable, type Column } from "./Table";
import { Count, Empty, ErrorNote, FactList, Loading, Note, Tag, Time } from "./Status";

type Sev = "critical" | "high" | "moderate" | "low" | "unknown";
export interface HoleAction { id: string; label: string; path: string; body: Record<string, unknown> | null; ask?: { name: string; label: string; required?: boolean }[] }
export interface HoleRow { instead?: string | null; key: string; repo: string; name: string; versions?: string[]; file: string; ecosystem: string; ids: string[]; severity: Sev; state: string; say: string; reach?: string; due_at?: string | null; group?: string | null; fix_group?: string | null; actions?: HoleAction[]; decided_before?: { repo: string; kind: string; reason: string | null; until: string | null; by: string; at: string } | null }
export interface HoleCounts { open: number; past_fix_by: number; gone: number; came_back: number; waiting: number; not_judged: number }
export interface RepoRead { repo: string; scanned_at: string | null; not_read: { path: string }[]; names_not_asked_about: number; rule_say?: string | null }
export interface HolesAnswer { holes: HoleRow[]; counts: HoleCounts; repos: RepoRead[]; can?: { decide: boolean; fix: boolean; scan: boolean } }
export interface HoleStep { name: string; from: string; to: string | null; clears: string[]; stays: string[]; comes: string[] }
export interface HoleGroup { key: string; repo: string; kind: "safe" | "breaking" | "no fix"; steps: HoleStep[]; say?: string; actions?: HoleAction[] }
export interface HoleRule { fix_by_days: Record<string, number>; open_at_once: number | null; use_list_date: boolean; rescan_hours: number | null; hold_new_at: Sev | null; private_prefixes: string[]; send_unknown: boolean; fix_safe_a_day?: number | null; scan_new?: boolean }

const SEV: Record<Sev, [string, IconId, Tone]> = { critical: ["Critical", "alert", "bad"], high: ["High", "alert", "bad"], moderate: ["Moderate", "half", "warn"], low: ["Low", "dash", "f3"], unknown: ["Not rated", "dash", "f3"] };
const KIND: Record<HoleGroup["kind"], string> = { safe: "Safe step", breaking: "Breaking step", "no fix": "No fix yet" };
const FILTERS = [["open", "Open"], ["fixing", "Being fixed"], ["gone", "Gone"], ["all", "All"]] as const;
const FIXING = new Set(["fix running", "pull request open", "merged", "waits on a person"]);
const GONE = new Set(["gone", "live"]);
const s = (n: number): string => (n === 1 ? "" : "s");

export const sevMark = (v: Sev) => { const [w, i, t] = SEV[v] ?? SEV.unknown; return <span className="lk-mark"><Icon id={i} tone={t} /><span>{w}</span></span>; };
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
      <div>{(row.actions ?? []).map((x) => <Button key={x.label} className="lk-tap" busy={busy && x.id === "fix_holes"} onClick={() => (DECIDES.has(x.id) ? onDecide(x) : onFix())}>{x.label}</Button>)}</div>
    </Dialog>
  );
}

function stepSay(g: HoleGroup): string {
  const clears = new Set(g.steps.flatMap((x) => x.clears)).size, stays = new Set(g.steps.flatMap((x) => x.stays)).size, comes = new Set(g.steps.flatMap((x) => x.comes)).size;
  return `Clears ${clears}, stays ${stays}, brings ${comes}.`;
}

function Decide({ row, kind, onClose, onDone }: { row: HoleRow; kind: HoleAction; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState(""), [until, setUntil] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const needsDate = (kind.ask ?? []).some((x) => x.name === "until");
  const given = typeof kind.body?.["reason"] === "string"; // the server already wrote the reason: nothing to type
  const go = (): void => {
    setBusy(true); setErr(null);
    sendJson("POST", kind.path, { ...(kind.body ?? {}), ...(given ? {} : { reason }), ...(needsDate ? { until } : {}) })
      .then(() => { onDone(); onClose(); }).catch((e: unknown) => { setErr((e as Error).message); setBusy(false); });
  };
  return (
    <Dialog title={kind.label} slim onClose={onClose} foot={<><Button onClick={onClose}>Cancel</Button><Button kind="main" busy={busy} disabled={((kind.ask ?? []).some((x) => x.name === "reason") && !reason.trim()) || (needsDate && !until)} onClick={go}>{kind.label}</Button></>}>
      <p>{row.name} in {row.repo}: {row.say}</p>
      {given ? <p>{beforeSay(row)}</p> : <TextField label="Why" value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />}
      {needsDate ? <TextField label="Until" type="date" value={until} onChange={(e) => setUntil(e.target.value)} /> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

/** The organisation's rule: when each kind must be fixed, how often to look again, and what a new hole does. Written by an admin only; the server refuses anyone else. */
function RuleForm({ rule, onSaved }: { rule: HoleRule; onSaved: (r: HoleRule) => void }) {
  const [v, setV] = useState(rule), [busy, setBusy] = useState(false), [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [prefixes, setPrefixes] = useState(rule.private_prefixes.join(", ")); // the words as typed: rebuilt from the list, a comma or a new line would be gone as soon as it was typed
  const days = (k: string): string => (v.fix_by_days[k] === undefined ? "" : String(v.fix_by_days[k]));
  const setDays = (k: string, t: string): void => { const o = { ...v.fix_by_days }; if (t === "" || !(Number(t) > 0)) delete o[k]; else o[k] = Math.floor(Number(t)); setV({ ...v, fix_by_days: o }); };
  const save = (): void => {
    setBusy(true); setSaid(null);
    sendJson<{ rule?: HoleRule }>("PUT", "/v1/holes/rule", v).then((r) => { setSaid({ t: "Saved.", bad: false }); onSaved({ ...v, ...(r.rule ?? {}) }); }).catch((e: unknown) => setSaid({ t: (e as Error).message, bad: true })).finally(() => setBusy(false));
  };
  return (
    <section aria-label="The rule">
      <h2>The rule</h2>
      <p>Days to fix a hole once it is found, by how dangerous it is. Empty means no date.</p>
      {(["exploited", "critical", "high", "moderate", "low"] as const).map((k) => <TextField key={k} width="s" label={k === "exploited" ? "Known to be used in attacks" : SEV[k][0]} inputMode="numeric" value={days(k)} onChange={(e) => setDays(k, e.target.value)} />)}
      <Field label="Hold a label back when a change brings a hole at or above">{(f) => <Select id={f.id} label="Hold a label back when a change brings a hole at or above" value={v.hold_new_at ?? ""} placeholder="Never holds a label" onChange={(x) => setV({ ...v, hold_new_at: (x || null) as Sev | null })} options={[{ value: "", label: "Never holds a label" }, ...(["critical", "high", "moderate", "low"] as const).map((k) => ({ value: k, label: SEV[k][0] }))]} />}</Field>
      <TextField width="s" label="Safe fixes Loki starts by itself each day" help="Empty means none. A safe fix moves a package to a version that breaks nothing known and brings nothing new. Breaking steps still wait for your go." inputMode="numeric" value={v.fix_safe_a_day ?? ""} onChange={(e) => setV({ ...v, fix_safe_a_day: Number(e.target.value) >= 1 ? Math.floor(Number(e.target.value)) : null })} />
      <p className="lk-line" style={{ flexWrap: "nowrap" }}><Switch label="Count days from the date the advisory was listed" checked={v.use_list_date} onChange={(b) => setV({ ...v, use_list_date: b })} /><span>Count days from the date the advisory was listed</span></p>
      <p className="lk-line" style={{ flexWrap: "nowrap" }}><Switch label="Ask the advisory source about packages it does not know by name" checked={v.send_unknown} onChange={(b) => setV({ ...v, send_unknown: b })} /><span>Ask the advisory source about packages it does not know by name</span></p>
      <p className="lk-line" style={{ flexWrap: "nowrap" }}><Switch label="Also scan repositories nobody has scanned yet" checked={v.scan_new === true} onChange={(b) => setV({ ...v, scan_new: b })} /><span>Also scan repositories nobody has scanned yet</span></p>
      <p className="lk-f3">A scan sends the names and versions of a repository's packages to the advisory source. Names with a private prefix are never sent.</p>
      <TextArea label="Private package prefixes, one per line or comma" help="Names that start with these are never sent out." value={prefixes} onChange={(e) => { setPrefixes(e.target.value); setV({ ...v, private_prefixes: e.target.value.split(/[\n,]/).map((t) => t.trim()).filter(Boolean) }); }} />
      <div><Button kind="main" busy={busy} onClick={save}>Save the rule</Button></div>
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
    </section>
  );
}

/** The quiet line of a part that cannot be read, with what to press. */
export const CouldNotRead = ({ onRetry }: { onRetry: () => void }) => <>Could not be read. Try again. <Button small className="lk-tap" onClick={onRetry}>Try again</Button></>;
const wasRead = (a: HolesAnswer): boolean => (a.holes ?? []).length > 0 || a.repos.some((r) => !!r.scanned_at);

export function HolesLine(p: AboutLineProps) {
  const [a, setA] = useState<HolesAnswer | null>(null), [broken, setBroken] = useState(false), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setBroken(false);
    get<HolesAnswer>(`/v1/holes?repo=${encodeURIComponent(p.repo)}`).then((x) => { if (live) setA(x); }, () => { if (live) setBroken(true); });
    return () => { live = false; };
  }, [p.repo, p.open, again]);
  return (
    <FoldLine label="Known holes" state={a ? (wasRead(a) ? lede(a.counts) : "not scanned yet") : null} quiet={!a && broken ? <CouldNotRead onRetry={() => setAgain((n) => n + 1)} /> : null} open={p.open} onToggle={p.onToggle}>
      {p.open ? <Holes key={p.repo} repo={p.repo} /> : null}
    </FoldLine>
  );
}

export function Holes({ repo }: { repo?: string }) {
  const [a, setA] = useState<HolesAnswer | null>(null), [groups, setGroups] = useState<HoleGroup[]>([]), [rule, setRule] = useState<HoleRule | null>(null);
  const [err, setErr] = useState<string | null>(null), [f, setF] = useState<string>("open"), [busy, setBusy] = useState<string | null>(null), [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [deciding, setDeciding] = useState<{ row: HoleRow; kind: HoleAction } | null>(null), [rulesOpen, setRulesOpen] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const q = repo ? `?repo=${encodeURIComponent(repo)}` : "";
  const load = useCallback(() => {
    get<HolesAnswer>(`/v1/holes${q}`).then((x) => { setA(x); setErr(null); }).catch((e: unknown) => setErr((e as Error).message));
    get<{ groups: HoleGroup[] }>(`/v1/holes/groups${q}`).then((x) => setGroups(x.groups ?? [])).catch(() => setGroups([]));
    get<{ rule: HoleRule | null }>("/v1/holes/rule").then((x) => setRule(x.rule)).catch(() => setRule(null));
  }, [q]);
  useEffect(() => { load(); }, [load]);
  const post = (what: string, path: string, body: unknown, done: (r: never) => string): void => {
    setBusy(what); setSaid(null);
    sendJson("POST", path, body).then((r) => { setSaid({ t: done(r as never), bad: false }); load(); }).catch((e: unknown) => setSaid({ t: (e as Error).message, bad: true })).finally(() => setBusy(null));
  };
  const scan = (): void => {
    const list = repo ? [repo] : (a?.repos ?? []).map((r) => r.repo);
    setBusy("scan"); setSaid(null);
    Promise.all(list.map((x) => sendJson("POST", "/v1/holes/scan", { repo: x }))).then(() => { setSaid({ t: "The scan is queued. The list updates when it is read.", bad: false }); load(); }).catch((e: unknown) => setSaid({ t: (e as Error).message, bad: true })).finally(() => setBusy(null));
  };
  const fix = (keys: string[], what: string): void => post(what, "/v1/holes/fix", { groups: keys }, (r: { started?: unknown[]; refused?: { why: string }[] }) => `${r.started?.length ?? 0} fix${(r.started?.length ?? 0) === 1 ? "" : "es"} started${r.refused?.length ? `, ${r.refused.length} refused: ${r.refused[0]!.why}` : ""}.`);

  if (err && !a) return <ErrorNote what="The known holes could not be read." action={<Button onClick={load}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the known holes" />;
  const all = a.holes ?? [], rows = all.filter((r) => inFilter(r, f)), safe = groups.filter((g) => g.kind === "safe" && (g.actions ?? []).length > 0);
  const one = all.find((r) => r.key === open) ?? null;
  const cols: Column<HoleRow>[] = [
    { key: "sev", label: "How dangerous", w: 130, cell: (r) => sevMark(r.severity) },
    { key: "pkg", label: "Package", cell: (r) => <><strong>{r.name}</strong>{r.versions?.length ? <span className="lk-f3"> {r.versions.join(", ")}</span> : null}{repo ? null : <div className="lk-f3">{r.repo}</div>}</> },
    { key: "ids", label: "Hole", from: 1280, cell: (r) => <span className="lk-f2">{r.ids.slice(0, 2).join(", ")}{r.ids.length > 2 ? ` and ${r.ids.length - 2} more` : ""}</span> },
    { key: "state", label: "Where it stands", cell: (r) => <><Tag>{r.state}</Tag><div className="lk-f3">{r.say}{r.due_at ? <> Fix by <Time at={r.due_at} ago={false} />.</> : null}</div>{r.decided_before ? <div className="lk-f3">{beforeSay(r)}</div> : null}</> },
    { key: "act", label: "Actions", w: 210, cell: (r) => <>{(r.actions ?? []).filter((x) => DECIDES.has(x.id)).map((x) => <Button key={x.label} small onClick={() => setDeciding({ row: r, kind: x })}>{x.label}</Button>)}</> },
  ];
  const gcols: Column<HoleGroup>[] = [
    { key: "what", label: "Step", cell: (g) => <><strong>{g.steps.slice(0, 2).map((x) => `${x.name} ${x.from} to ${x.to ?? "no fix"}`).join(", ")}{g.steps.length > 2 ? ` and ${g.steps.length - 2} more` : ""}</strong>{repo ? null : <div className="lk-f3">{g.repo}</div>}</> },
    { key: "kind", label: "Kind", w: 130, cell: (g) => <Tag>{KIND[g.kind]}</Tag> },
    { key: "eff", label: "What it does", cell: (g) => g.say ?? stepSay(g) },
    { key: "go", label: "Fix", w: 90, cell: (g) => !(g.actions ?? []).length ? null : <Button small kind="main" className="lk-tap" busy={busy === g.key} onClick={() => fix([g.key], g.key)}>Fix</Button> },
  ];
  const read = wasRead(a); // with no scan yet, "no known hole" would be a claim nobody checked
  return (
    <section className={repo ? undefined : "lk-scroll"} aria-label="Known holes"><div className="lk-pad">
      {repo ? <div className="lk-head"><div className="lk-grow"><p className="lk-facts">{read ? lede(a.counts) : NOT_READ}</p></div><div className="lk-acts">
        {a.can?.scan === false ? null : <Button busy={busy === "scan"} onClick={scan}>Scan now</Button>}
        {repo ? null : <Button kind="main" disabled={!safe.length} reason="No safe step is waiting" busy={busy === "all"} onClick={() => fix(safe.map((g) => g.key), "all")}>Fix all safe ones</Button>}
        <Button href={`/v1/holes/report?format=csv${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`} icon="get">Report</Button>
      </div></div> : <PageHead title="Known holes" facts={read ? lede(a.counts) : NOT_READ} actions={<>
        {a.can?.scan === false ? null : <Button busy={busy === "scan"} onClick={scan}>Scan now</Button>}
        {repo ? null : <Button kind="main" disabled={!safe.length} reason="No safe step is waiting" busy={busy === "all"} onClick={() => fix(safe.map((g) => g.key), "all")}>Fix all safe ones</Button>}
        <Button href={`/v1/holes/report?format=csv${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`} icon="get">Report</Button>
      </>} />}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {a.repos.filter((r) => !r.scanned_at || r.not_read.length || r.names_not_asked_about).map((r) => (
        <Note key={r.repo} tone="warn" icon="alert">
          {r.repo}: {r.scanned_at ? <>not scanned since <Time at={r.scanned_at} /></> : "never scanned"}
          {r.not_read.length ? `. ${r.not_read.length} file${s(r.not_read.length)} not read (${r.not_read.slice(0, 2).map((x) => x.path).join(", ")})` : ""}
          {r.names_not_asked_about ? `. ${r.names_not_asked_about} name${s(r.names_not_asked_about)} not asked about` : ""}.{r.rule_say ? ` ${r.rule_say}` : ""}
        </Note>
      ))}
      {read ? <FactList items={[["Open", <Count key="o" n={a.counts.open} />], ["Past the date", <Count key="p" n={a.counts.past_fix_by} hot={a.counts.past_fix_by > 0} />], ["Fixed", <Count key="g" n={a.counts.gone} />], ["Came back", <Count key="c" n={a.counts.came_back} hot={a.counts.came_back > 0} />], ["Not judged", <Count key="n" n={a.counts.not_judged} />]]} /> : null}
      <Segmented label="Show" value={f} options={FILTERS.map(([value, label]) => ({ value, label }))} onChange={setF} />
      <DataTable<HoleRow> label="Known holes" columns={cols} rows={rows} rowId={(r) => r.key} flush wrap onOpen={(r) => setOpen(r.key)}
        summary={(r) => ({ icon: SEV[r.severity]?.[1] ?? "dash", tone: SEV[r.severity]?.[2], title: `${r.name} ${(r.versions ?? []).join(", ")}`.trim(), facts: [r.state, r.say, beforeSay(r)].filter(Boolean).join(" · ") })}
        empty={!read ? <Empty icon="list" title="Not scanned yet">Press Scan now, and Loki reads the package files of {repo ? "this repository" : "your repositories"}.</Empty> : <Empty icon="check" title={all.length ? "Nothing here" : "No known hole"}>{all.length ? "No hole is in this state." : "Nothing was found in what was read. Scan now reads again."}</Empty>} />
      <FindingsImported repo={repo} />
      {groups.length ? <>
        <h2>What Loki proposes</h2>
        <DataTable<HoleGroup> label="Proposed fixes" columns={gcols} rows={groups} rowId={(g) => g.key} flush wrap summary={(g) => ({ icon: "pr", title: g.steps[0] ? `${g.steps[0].name} ${g.steps[0].from} to ${g.steps[0].to ?? "no fix"}` : g.key, facts: `${KIND[g.kind]} · ${g.say ?? stepSay(g)}` })} />
      </> : null}
      {rule ? <><Button icon={rulesOpen ? "up" : "down"} onClick={() => setRulesOpen(!rulesOpen)}>The rule</Button>{rulesOpen ? <RuleForm rule={rule} onSaved={setRule} /> : null}</> : null}
      {one ? <Opened row={one} busy={busy === one.fix_group} onClose={() => setOpen(null)} onDecide={(x) => { setOpen(null); setDeciding({ row: one, kind: x }); }} onFix={() => { setOpen(null); if (one.fix_group) fix([one.fix_group], one.fix_group); }} /> : null}
      {deciding ? <Decide row={deciding.row} kind={deciding.kind} onClose={() => setDeciding(null)} onDone={load} /> : null}
    </div></section>
  );
}
