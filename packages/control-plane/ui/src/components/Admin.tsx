// What an admin does in an organisation (#1003): people and their roles, the endpoints code may go to, how long records are kept, the organisations of this
// Hub, and the audit records. New file: Org.tsx holds the frame, the tabs and the loading; these are the pages inside it, each pure in its props. Every
// change goes to the route the command line's own changes are recorded beside, so both leave the same audit row; the server refuses whoever may not.
import { useState } from "react";
import type { AllowedEndpoint, AuditFilter, AuditPage, AuditRecord, Member, Retention, Tenant } from "../api";
import { useAct } from "../lib/data";
import { ago, day, pageOf } from "../lib/model";
import { FilterBar, sinceOptions, type FilterSpec } from "./FilterBar";
import { Said } from "./Shell";
import { ownerName } from "./VerifySetup";

type Act = () => Promise<string>;
const s = (n: number): string => (n === 1 ? "" : "s");
export const PAGE_ROWS = 50;

/** Pages of a list the server sends whole. */
export function Pager({ at, pages, total, go }: { at: number; pages: number; total: number; go: (n: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="acts" style={{ justifyContent: "space-between", alignItems: "center" }}>
      <small className="hint">{at * PAGE_ROWS + 1} to {Math.min(total, at * PAGE_ROWS + PAGE_ROWS)} of {total}</small>
      <span style={{ display: "flex", gap: 8 }}><button className="btn" disabled={at === 0} onClick={() => go(at - 1)}>Previous</button><button className="btn" disabled={at >= pages - 1} onClick={() => go(at + 1)}>Next</button></span>
    </div>
  );
}

// ---- people and roles ----
/** The roles an admin gives, in the order of what they may do (packages/control-plane db/people.ts GIVEN_ROLES and tenancy.ts ROLE_SCOPES). */
const ROLES: [role: string, may: string][] = [
  ["viewer", "Reads work and who is here."],
  ["member", "Also answers questions and approves."],
  ["operator", "Also starts and stops work."],
  ["admin", "Also uses these pages."],
];
function Person({ m, onRole, onRemove }: { m: Member; onRole: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void> }) {
  const [sure, setSure] = useState(false);
  const { busy, said, act } = useAct();
  const given = ROLES.some(([r]) => r === m.role);
  const name = m.name ?? m.user_id;
  return (
    <tr>
      <td>{name}{m.name ? <div className="sub mono">{m.user_id}</div> : null}<Said said={said} /></td>
      <td>{m.email ?? ""}</td>
      <td>{given ? (
        <select className="inp" style={{ margin: 0, padding: "6px 12px", width: "auto" }} aria-label={`Role of ${m.user_id}`} value={m.role} disabled={busy} onChange={(e) => { const role = e.target.value; void act(async () => { await onRole(m.user_id, role); return `Now ${role}.`; }); }}>
          {ROLES.map(([r]) => <option key={r} value={r}>{r}</option>)}
        </select>
      ) : m.role}</td>
      <td>{!given ? <span className="sub">kept on the command line</span> : sure ? <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn bad" disabled={busy} onClick={() => void act(async () => { await onRemove(m.user_id); return "Removed."; })}>Remove {name}</button>
        <button type="button" className="btn" disabled={busy} onClick={() => setSure(false)}>Keep</button></span>
        : <button type="button" className="btn ghost" aria-label={`Remove ${m.user_id}`} onClick={() => setSure(true)}>Remove</button>}</td>
    </tr>
  );
}
export interface PeopleProps { members: readonly Member[]; q: string; setQ: (s: string) => void; page: number; setPage: (n: number) => void; onRole: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void>; onAdd: (user: string, role: string) => Promise<void> }
export function People({ members, q, setQ, page, setPage, onRole, onRemove, onAdd }: PeopleProps) {
  const [user, setUser] = useState("");
  const [role, setRole] = useState("member");
  const { busy, said, act } = useAct();
  const words = q.trim().toLowerCase();
  const hit = members.filter((m) => !words || `${m.user_id} ${m.name ?? ""} ${m.email ?? ""} ${m.role}`.toLowerCase().includes(words));
  const p = pageOf(hit, page, PAGE_ROWS);
  const add: Act = async () => {
    await onAdd(user.trim(), role);
    setUser("");
    return `${user.trim()} is ${role} now.`;
  };
  return <>
    <input className="lfind" type="search" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search people" />
    {hit.length === 0 ? <div className="empty">{members.length ? "Nobody matches." : "Nobody is in this organisation yet. Add the first person below."}</div> : (
      <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Person</th><th>Email</th><th>Role</th><th>Access</th></tr></thead>
        <tbody>{p.rows.map((m) => <Person key={m.user_id} m={m} onRole={onRole} onRemove={onRemove} />)}</tbody></table></div>
    )}
    <Pager at={p.page} pages={p.pages} total={hit.length} go={setPage} />
    <form className="blk" onSubmit={(e) => { e.preventDefault(); if (user.trim() && !busy) void act(add); }}>
      <h2>Add a person</h2>
      <div className="fields" style={{ marginTop: 10, maxWidth: 560 }}>
        <label>Email or user name<input value={user} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} placeholder="sam@example.com" /></label>
        <label>Role<select value={role} onChange={(e) => setRole(e.target.value)}>{ROLES.map(([r]) => <option key={r} value={r}>{r}</option>)}</select></label>
      </div>
      <div className="btns"><button type="submit" className="btn pri" disabled={busy || !user.trim()}>Add</button></div>
      <Said said={said} />
      <p className="note">They come in through your identity provider with this name, or with a token made for them on the Hub's machine.</p>
    </form>
    <dl className="kv" style={{ marginTop: 18 }}>{ROLES.map(([r, may]) => <div key={r} style={{ display: "contents" }}><dt>{r}</dt><dd>{may}</dd></div>)}</dl>
  </>;
}

// ---- allowed endpoints ----
/** The host of an address that was pasted whole; anything else as it was typed, for the server to refuse by name. */
const hostText = (t: string): string => /^https?:\/\/([^/?#\s]+)[^\s]*$/i.exec(t.trim())?.[1] ?? t.trim();
export function Endpoints({ endpoints, onSet }: { endpoints: readonly AllowedEndpoint[]; onSet: (hosts: string[]) => Promise<void> }) {
  const [host, setHost] = useState("");
  const { busy, said, act } = useAct();
  const hosts = endpoints.map((e) => e.host);
  const add: Act = async () => {
    await onSet([...hosts, hostText(host)]);
    setHost("");
    return "Saved. Runs that start from now on are held to this list.";
  };
  const drop = (h: string): Act => async () => {
    await onSet(hosts.filter((x) => x !== h));
    return hosts.length === 1 ? "Saved. With an empty list, code may go to any endpoint." : "Saved.";
  };
  return <>
    <p className="plain">{endpoints.length ? "A run starts only when its model is behind one of these. Any other is stopped before it sends any code." : "No list is set, so a run may send code to whichever model it was given. Add an endpoint, and only listed ones are used from then on."}</p>
    {endpoints.length ? (
      <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Endpoint</th><th>Added by</th><th>When</th><th>Change</th></tr></thead>
        <tbody>{endpoints.map((e) => <tr key={e.host}><td className="mono">{e.host}</td><td>{e.set_by}</td><td>{day(e.set_at)}</td><td><button type="button" className="btn ghost" disabled={busy} aria-label={`Remove ${e.host}`} onClick={() => void act(drop(e.host))}>Remove</button></td></tr>)}</tbody></table></div>
    ) : null}
    <form onSubmit={(e) => { e.preventDefault(); if (host.trim() && !busy) void act(add); }}>
      <label className="f">Endpoint<input className="inp" style={{ maxWidth: 420 }} value={host} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setHost(e.target.value)} placeholder="api.example.com" aria-describedby="endpoint-help" /></label>
      <p className="note" id="endpoint-help">The host only, with no https and no path. A star stands for every host under a name: *.example.com.</p>
      <div className="btns"><button type="submit" className="btn pri" disabled={busy || !host.trim()}>Allow it</button></div>
    </form>
    <Said said={said} />
    <p className="note">The endpoint is the one a run builds with, as the run itself says it when it asks this Hub to start. A run that cannot reach this Hub is not held to the list.</p>
  </>;
}

// ---- retention ----
const KEPT: [keyof Retention, string, string][] = [
  ["runs", "Runs", "A run and everything that belongs to it."],
  ["events", "Logs of finished runs", "The result, the cost and the row in the lists stay."],
  ["audit", "Audit records", "What people and services did."],
  ["facts", "Knowledge", "What the Hub knows about your code and documents."],
];
export function RetentionForm({ retention, onSet }: { retention: Retention; onSet: (r: Partial<Retention>) => Promise<void> }) {
  const start = Object.fromEntries(KEPT.map(([k]) => [k, retention[k] === null ? "" : String(retention[k])])) as Record<keyof Retention, string>;
  const [days, setDays] = useState(start);
  const [sure, setSure] = useState(false);
  const { busy, said, act } = useAct();
  const changed = KEPT.map(([k]) => k).filter((k) => days[k].trim() !== start[k]);
  const wrong = changed.filter((k) => days[k].trim() !== "" && !/^[1-9]\d{0,4}$/.test(days[k].trim()));
  const shorter = changed.some((k) => days[k].trim() !== "" && (retention[k] === null || Number(days[k]) < retention[k]!));
  const save: Act = async () => {
    await onSet(Object.fromEntries(changed.map((k) => [k, days[k].trim() === "" ? null : Number(days[k])])));
    return "Saved.";
  };
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (!changed.length || wrong.length || busy) return; if (shorter && !sure) setSure(true); else { setSure(false); void act(save); } }}>
      <p className="plain">How many days each kind of record is kept. Leave one empty and it is kept.</p>
      <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Record</th><th>Days</th></tr></thead>
        <tbody>{KEPT.map(([k, name, what]) => (
          <tr key={k}><td>{name}<div className="sub">{what}</div></td>
            <td><input className="inp" style={{ width: 130, margin: 0, padding: "8px 14px" }} inputMode="numeric" aria-label={`Days to keep: ${name}`} aria-invalid={wrong.includes(k) || undefined} value={days[k]} placeholder="Kept" onChange={(e) => { setSure(false); setDays({ ...days, [k]: e.target.value }); }} /></td></tr>
        ))}</tbody></table></div>
      {wrong.length ? <p className="msg bad" role="status">Write a whole number of days, such as 90, or leave it empty.</p> : null}
      {sure ? <p className="note warn" role="alert">Records that are older than this are removed within the hour, and nobody can bring them back.</p> : null}
      <div className="btns"><button type="submit" className={`btn ${sure ? "bad" : "pri"}`} disabled={busy || !changed.length || wrong.length > 0}>{sure ? "Remove the older records" : "Save"}</button>{sure ? <button type="button" className="btn" onClick={() => { setSure(false); setDays(start); }}>Leave it as it was</button> : null}</div>
      <Said said={said} />
    </form>
  );
}

// ---- organisations ----
function TenantRow({ t, onRepo }: { t: Tenant; onRepo: ((id: string, repo: string) => Promise<void>) | null }) {
  const [repo, setRepo] = useState("");
  const { busy, said, act } = useAct();
  const add: Act = async () => {
    await onRepo!(t.id, ownerName(repo) ?? repo.trim());
    setRepo("");
    return "Added. Its work belongs to this organisation now.";
  };
  return (
    <tr>
      <td>{t.name}{t.name === t.id ? null : <div className="sub mono">{t.id}</div>}{t.owner ? <div className="sub">Yours: it holds every record no other organisation does.</div> : null}</td>
      <td className="num">{t.people}</td>
      <td>{t.repos.length ? t.repos.slice(0, 20).join(", ") : t.owner ? "every repository no other one has" : "none yet"}{t.repos.length > 20 ? ` and ${t.repos.length - 20} more` : ""}
        {onRepo && !t.owner ? <form style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); if (repo.trim() && !busy) void act(add); }}>
          <input className="inp" style={{ margin: 0, padding: "8px 14px", width: 200 }} aria-label={`Add a repository to ${t.name}`} placeholder="owner/name" autoCapitalize="none" spellCheck={false} value={repo} onChange={(e) => setRepo(e.target.value)} />
          <button type="submit" className="btn" disabled={busy || !repo.trim()}>Add</button></form> : null}
        <Said said={said} /></td>
    </tr>
  );
}
/** onAdd and onRepo are null for an admin, who sees their own organisation; only the Hub's owner makes one. */
export function Tenants({ tenants, onAdd, onRepo }: { tenants: readonly Tenant[]; onAdd: ((id: string, name: string) => Promise<void>) | null; onRepo: ((id: string, repo: string) => Promise<void>) | null }) {
  const [name, setName] = useState("");
  const { busy, said, act } = useAct();
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const add: Act = async () => {
    await onAdd!(id, name.trim());
    setName("");
    return `${name.trim()} is there now. Add its repositories, then its people.`;
  };
  return <>
    <p className="plain">Each organisation sees its own work, people and records, and nothing of another's. A repository belongs to one of them.</p>
    <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Organisation</th><th className="num">People</th><th>Repositories</th></tr></thead><tbody>{tenants.map((t) => <TenantRow key={t.id} t={t} onRepo={onRepo} />)}</tbody></table></div>
    {onAdd ? (
      <form className="blk" onSubmit={(e) => { e.preventDefault(); if (id && !busy) void act(add); }}>
        <h2>Add an organisation</h2>
        <label className="f" style={{ marginTop: 10 }}>Name<input className="inp" style={{ maxWidth: 420 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" /></label>
        {id && id !== name.trim() ? <p className="note">It is called {id} in addresses and commands.</p> : null}
        <div className="btns"><button type="submit" className="btn pri" disabled={busy || !id}>Add it</button></div>
        <Said said={said} />
      </form>
    ) : <p className="note">Only the owner of this Hub adds an organisation or moves a repository into one.</p>}
  </>;
}

// ---- audit ----
/** The filters of the audit page, from what the records hold: who, what (each action, and each group of them such as every one about runs), and since. Pure. */
export function auditSpecs(f: AuditPage["facets"], now = Date.now()): FilterSpec[] {
  const actions = f?.actions ?? [];
  const groups = [...new Set(actions.filter((a) => a.includes(".")).map((a) => `${a.split(".")[0]}.`))].sort();
  return [
    { key: "person", label: "Person", options: (f?.people ?? []).map((v) => ({ value: v, label: v })) },
    { key: "action", label: "Action", options: [...groups.map((g) => ({ value: g, label: `everything about ${g.slice(0, -1).replace(/_/g, " ")}` })), ...actions.map((v) => ({ value: v, label: v }))] },
    { key: "since", label: "Since", options: sinceOptions(now) },
  ];
}
const clip = (t: string | null, n = 160): string => (!t ? "" : t.length > n ? `${t.slice(0, n)}...` : t);
/** What a record says beyond its row, each fact named; nothing for one that says no more. */
const moreOf = (r: AuditRecord): string => ([["repository", r.repo], ["issue", r.issue], ["started from", r.started_by], ["session", r.session], ["set off by", r.trigger], ["signed in with", r.login_kind], ["runner", r.runner], ["provider", r.provider], ["model", r.model], ["Loki", r.loki_version], ["pull request", r.pr_url], ["cost in dollars", r.cost_usd]] as const)
  .filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `${k}: ${v}`).join("\n");
export interface AuditProps { page: AuditPage; loading: boolean; filter: AuditFilter; onFilter: (f: Record<string, string>) => void; onMore: () => void; onExport: (format: "csv" | "jsonl") => Promise<void> }
export function Audit({ page, loading, filter, onFilter, onMore, onExport }: AuditProps) {
  const { busy, said, act } = useAct();
  const set = Object.values(filter).filter(Boolean).length;
  const save = (format: "csv" | "jsonl"): void => void act(async () => { await onExport(format); return "Saved to your downloads."; });
  return <>
    <FilterBar specs={auditSpecs(page.facets)} values={filter as Record<string, string>} onChange={onFilter} textKey="run" textLabel="Run id" />
    {page.records.length === 0 ? <div className="empty">{page.next_cursor ? "Nothing in the newest records matches. Older ones have not been looked through yet." : set ? "No record matches. Clear a filter to see more." : "Nothing has been recorded yet."}</div> : (
      <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>When</th><th>Person</th><th>Action</th><th>About</th><th>Result</th><th>Detail</th></tr></thead>
        <tbody>{page.records.map((r, i) => { const more = moreOf(r); return (
          <tr key={`${r.type}-${r.action}-${r.id}-${i}`}><td title={r.ts}>{ago(r.ts)}</td><td>{r.actor ?? "not recorded"}</td><td>{r.action}</td><td className="mono">{clip(r.target)}</td><td>{r.result}</td>
            <td>{clip(r.detail)}{more ? <details><summary>Details</summary><div className="raw">{more}</div></details> : null}</td></tr>); })}</tbody></table></div>
    )}
    {page.next_cursor ? <button type="button" className="more" disabled={loading} onClick={onMore}>{loading ? "Loading" : "Show older records"}</button> : null}
    <div className="blk">
      <h2>Save them to a file</h2>
      <p className="plain">{set ? `The file holds every record that matches the ${set} filter${s(set)} above, not only the ones on screen.` : "The file holds every record, the same rows loki audit export writes."}</p>
      <div className="btns"><button type="button" className="btn" disabled={busy} onClick={() => save("csv")}>Save as a table</button><button type="button" className="btn" disabled={busy} onClick={() => save("jsonl")}>Save as JSON lines</button></div>
      <Said said={said} />
    </div>
    <p className="note">Runs, what people and services did through the Hub, and policy decisions. Reading a page is not recorded. Nothing here can change a record.</p>
  </>;
}
