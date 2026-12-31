// The sections of Settings, Access and of the Audit log, each pure in its props: who may do what, the endpoints code may go to, how long records are kept,
// the organisations of this Hub, the keys for programs and the audit records. Org.tsx loads them. Every change goes to the route the command line's own
// changes are recorded beside, so both leave the same audit row; the server refuses whoever may not. useDo is the one way a button here says what came of it.
import { useRef, useState } from "react";
import type { AllowedEndpoint, AuditFilter, AuditPage, AuditRecord, Retention, Tenant, TokenRow } from "../api";
import { pulse } from "../lib/pulse";
import { actionFailure, outcomeUnknown } from "../lib/data";
import { useRoute } from "../lib/router";
import { revokeKey } from "../client/org";
import { ago, AT_HUB_STORE, day, ORG_CLI, tokenState } from "../lib/model";
import { Button, ConfirmDialog, TextField, toast, CopyButton } from "./Controls";
import { DataTable, FilterBar, type Column, usePhone } from "./Table";
import { Empty, Tag, Time } from "./Status";
import { ownerName } from "./VerifySetup";
import { StateWord } from "./LabelWord";

/** One line to register or type somewhere: a name, the text in a box that selects on focus, and a Copy button. */
export function CopyRow({ label, text }: { label: string; text: string }) {
  return <div className="lk-line"><span className="lk-grow"><TextField kind="code" label={label} readOnly value={text} onFocus={(e) => e.currentTarget.select()} /></span><CopyButton text={text} small what={`the ${label.toLowerCase()}`} /></div>;
}

/** The actions the audit filter "Sign-ins" stands for: a name ending in a dot is a whole group, any other is that action alone. */
export const SIGN_IN_ACTIONS = ["sign_in", "sign_in.", "invite.use", "open.", "session.", "setup.admin", "computer.connect"] as const;
export const SIGN_INS = SIGN_IN_ACTIONS.join(",");

type Act = () => Promise<string>;
/** One action: busy while it runs, then a toast says what came of it (the server's own sentence when it failed). */
export function useDo(): { busy: boolean; run: (f: Act) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const run = async (f: Act): Promise<boolean> => {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
    try { toast({ text: await f() }); pulse(); return true; } catch (e) { toast({ text: actionFailure(e), error: true }); if (outcomeUnknown(e)) pulse(); return false; } finally { active.current = false; setBusy(false); }
  };
  return { busy, run };
}

/** The roles an admin gives, in the order of what they may do (packages/control-plane db/people.ts GIVEN_ROLES and tenancy.ts ROLE_SCOPES). */
export const ROLES: [role: string, may: string][] = [
  ["viewer", "Reads work and who is here."],
  ["member", "Also answers questions and approves."],
  ["operator", "Also starts and stops work."],
  ["admin", "Also uses these pages."],
];
/** A role an admin gives can be changed here; an owner's is kept on the command line. */
export const givenRole = (role: string): boolean => ROLES.some(([r]) => r === role);
export const roleOptions = ROLES.map(([r, may]) => ({ value: r, label: `${r[0]!.toUpperCase()}${r.slice(1)}: ${may}` }));

export function RolesTable() {
  const cols: Column<[string, string]>[] = [
    { key: "role", label: "Role", w: 140, cell: (r) => <b className="lk-name">{r[0]}</b> },
    { key: "may", label: "What it may do", cell: (r) => r[1] },
  ];
  return <DataTable label="What each role may do" columns={cols} rows={[["owner", "Everything, including these pages and the command line."], ...ROLES]} rowId={(r) => r[0]} flush summary={(r) => ({ title: r[0], facts: r[1] })} />;
}

// ---- allowed endpoints ----
/** The host of an address that was pasted whole; anything else as it was typed, for the server to refuse by name. */
const hostText = (t: string): string => /^https?:\/\/([^/?#\s]+)[^\s]*$/i.exec(t.trim())?.[1] ?? t.trim();
export function Endpoints({ endpoints, onSet }: { endpoints: readonly AllowedEndpoint[]; onSet: (host: string, allowed: boolean) => Promise<void> }) {
  const [host, setHost] = useState(""), [removing, setRemoving] = useState<string | null>(null);
  const { busy, run } = useDo();
  const cols: Column<AllowedEndpoint>[] = [
    { key: "host", label: "Address", cell: (e) => <code className="lk-long">{e.host}</code> },
    { key: "by", label: "Added by", from: 1280, cell: (e) => e.set_by },
    { key: "at", label: "When", from: 1280, w: 110, cell: (e) => <Time at={e.set_at} /> },
    { key: "do", label: "", w: 96, num: true, cell: (e) => <Button small kind="plain" disabled={busy} aria-label={`Remove ${e.host}`} onClick={() => setRemoving(e.host)}>Remove</Button> },
  ];
  return (
    <section className="lk-sect" aria-label="Places Loki may reach">
      <h2>Places Loki may reach</h2>
      <p className="lk-f2">{endpoints.length ? "Endpoint restrictions are active. If a run is blocked, check its model host against this list before retrying." : "Endpoint restrictions are off. Add a model host to restrict where runs can send code."}</p>
      {endpoints.length === 0 ? null : <DataTable label="Allowed endpoints" columns={cols} rows={[...endpoints]} rowId={(e) => e.host} flush summary={(e) => ({ title: e.host, facts: "", right: cols.length > 1 ? cols[cols.length - 1]!.cell(e, { selected: false, slot: (i) => i }) : undefined })} />}
      <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (host.trim() && !busy) void run(async () => { await onSet(hostText(host), true); setHost(""); return "Saved. Runs that start from now on are held to this list."; }); }}>
        <TextField kind="code" label="Address" value={host} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setHost(e.target.value)} placeholder="api.example.com" help="The host only, with no https and no path. A star stands for every host under a name: *.example.com." width="m" />
        <Button type="submit" disabled={busy || !host.trim()}>Allow host</Button>
      </form>
      {removing && endpoints.some((e) => e.host === removing) ? <ConfirmDialog key={removing}
        title={`Remove ${removing} from allowed endpoints?`}
        say={endpoints.length === 1 ? "This is the last allowed endpoint. Removing it turns off endpoint restrictions for future runs." : "Future runs can no longer reach this endpoint unless another entry allows it. If the list becomes empty, endpoint restrictions turn off."}
        verb={endpoints.length === 1 ? "Remove and turn off restrictions" : "Remove endpoint"} busy={busy} onClose={() => setRemoving(null)}
        onConfirm={() => void run(async () => { await onSet(removing, false); setRemoving(null); return "Endpoint removed."; })} /> : null}
    </section>
  );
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
  const [draft, setDraft] = useState<Partial<Record<keyof Retention, string>>>({});
  const [reviewed, setReviewed] = useState<string | null>(null);
  const days = { ...start, ...draft };
  const { busy, run } = useDo();
  const changed = KEPT.map(([k]) => k).filter((k) => days[k].trim() !== start[k]);
  const wrong = changed.filter((k) => days[k].trim() !== "" && !/^[1-9]\d{0,4}$/.test(days[k].trim()));
  const shorter = KEPT.filter(([k]) => changed.includes(k) && days[k].trim() !== "" && (retention[k] === null || Number(days[k]) < retention[k]!));
  const review = JSON.stringify(changed.map((k) => [k, start[k], days[k].trim()]));
  const sure = shorter.length > 0 && reviewed === review;
  const save: Act = async () => {
    await onSet(Object.fromEntries(changed.map((k) => [k, days[k].trim() === "" ? null : Number(days[k])])));
    setDraft({}); setReviewed(null);
    return "Saved.";
  };
  const submit = (): void => {
    if (!changed.length || wrong.length || busy) return;
    if (shorter.length && !sure) {
      setReviewed(review);
      return;
    }
    void run(save);
  };
  return (
    <section className="lk-sect" aria-label="How long records are kept">
      <h2>How long records are kept</h2>
      <p className="lk-f2">How many days each kind of record is kept. Leave one empty and it is kept.</p>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {KEPT.map(([k, name, what]) => (
          <TextField kind="number" key={k} label={name} width="s" inputMode="numeric" help={what} placeholder="Kept" value={days[k]} disabled={busy} error={wrong.includes(k) ? "Write a whole number of days, such as 90, or leave it empty." : undefined} onChange={(e) => { setReviewed(null); setDraft((d) => ({ ...d, [k]: e.target.value })); }} />
        ))}
        <div role="status">
          {sure ? <p className="lk-note">Retention will change to {shorter.map(([key, name]) => `${days[key]} days for ${name.toLowerCase()}`).join(", ")}. Records older than those limits are permanently removed within the hour.</p> : null}
        </div>
        <div className="lk-acts">
          <Button type="submit" kind={sure ? "harm" : "main"} disabled={busy || !changed.length || wrong.length > 0}>{sure ? "Confirm shorter retention" : shorter.length ? "Review shorter retention" : "Save"}</Button>
          {sure ? <Button disabled={busy} onClick={() => setReviewed(null)}>Keep editing</Button> : null}
        </div>
      </form>
    </section>
  );
}

// ---- organisations ----
/** onAdd and onRepo are null for an admin, who sees their own organisation; only the Hub's owner makes one. */
export function Tenants({ tenants, onAdd, onRepo, onRemove = null }: { /** answers with what was stopped and what stays */ onRemove?: ((id: string, repo: string) => Promise<string[]>) | null; tenants: readonly Tenant[]; onAdd: ((id: string, name: string) => Promise<void>) | null; onRepo: ((id: string, repo: string) => Promise<void>) | null }) {
  const [name, setName] = useState("");
  const [repos, setRepos] = useState<Record<string, string>>({});
  const [ask, setAsk] = useState<{ id: string; repo: string } | null>(null), [left, setLeft] = useState<{ repo: string; lines: string[] } | null>(null);
  const phone = usePhone();
  const { busy, run } = useDo();
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const cols: Column<Tenant>[] = [
    { key: "name", label: "Organisation", w: 180, cell: (t) => <span className="lk-line"><b className="lk-name">{t.name}</b>{t.owner ? <Tag>Yours</Tag> : null}</span> },
    { key: "people", label: "People", w: 90, num: true, cell: (t) => t.people },
    { key: "repos", label: "Repositories", cell: (t) => onRemove && !t.owner && t.repos.length ? <>{t.repos.map((r) => <p key={r} className="lk-line"><span className="lk-long">{r}</span><Button small kind="plain" disabled={busy} aria-label={`Disconnect ${r} from ${t.name}`} onClick={() => setAsk({ id: t.id, repo: r })}>Disconnect</Button></p>)}</> : <span className="lk-cut">{t.repos.length ? `${t.repos.slice(0, 6).join(", ")}${t.repos.length > 6 ? ` and ${t.repos.length - 6} more` : ""}` : t.owner ? "Every repository no other one has" : "None yet"}</span> },
    { key: "add", label: "", w: 220, cell: (t) => (onRepo && !t.owner ? (
      <form className="lk-line" onSubmit={(e) => { e.preventDefault(); const v = repos[t.id] ?? ""; if (v.trim() && !busy) void run(async () => { await onRepo(t.id, ownerName(v) ?? v.trim()); setRepos({ ...repos, [t.id]: "" }); return "Added. Its work belongs to this organisation now."; }); }}>
        <input className="lk-in" aria-label={`Add a repository to ${t.name}`} placeholder="owner/name" autoCapitalize="none" spellCheck={false} value={repos[t.id] ?? ""} onChange={(e) => setRepos({ ...repos, [t.id]: e.target.value })} />
        <Button small type="submit" disabled={busy || !(repos[t.id] ?? "").trim()}>Add</Button>
      </form>) : null) },
  ];
  return (
    <section className="lk-sect" aria-label="Organisations">
      <h2>Organisations</h2>
      <p className="lk-f2">Each organisation sees its own work, people and records, and nothing of another's. A repository belongs to one of them.</p>
      {phone ? (
        <table className="lk-table lk-cards lk-wrap" aria-label="Organisations">
          <tbody>{tenants.map((t) => <tr key={t.id}>{cols.map((c) => <td key={c.key} data-label={c.label}>{c.cell(t, { selected: false, slot: (i) => i })}</td>)}</tr>)}</tbody>
        </table>
      ) : <DataTable label="Organisations" columns={cols} rows={[...tenants]} rowId={(t) => t.id} flush wrap />}
      {onAdd ? (
        <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (id && !busy) void run(async () => { await onAdd(id, name.trim()); setName(""); return `${name.trim()} is there now. Add its repositories, then its people.`; }); }}>
          <TextField kind="name" label="Add an organisation" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" width="m" help={id && id !== name.trim() ? `It is called ${id} in addresses and commands.` : undefined} />
          <Button type="submit" disabled={busy || !id}>Add it</Button>
        </form>
      ) : <p className="lk-f2 lk-sm">Only the owner of this Hub adds an organisation or moves a repository into one.</p>}
      {ask && onRemove ? <ConfirmDialog title={`Disconnect ${ask.repo}?`} say="It leaves this organisation. A runner working on it stops at its next check-in with this Hub. What stays is listed afterwards." verb="Disconnect" busy={busy} onClose={() => setAsk(null)}
        onConfirm={() => void run(async () => { const lines = await onRemove(ask.id, ask.repo); setLeft({ repo: ask.repo, lines }); setAsk(null); return `${ask.repo} is disconnected.`; })} /> : null}
      {left?.lines.length ? <div role="status"><p>After disconnecting {left.repo}:</p><ul className="lk-long">{left.lines.map((x) => <li key={x}>{x}</li>)}</ul></div> : null}
      <p className="lk-f2 lk-sm">{onRemove ? "From a terminal, run" : "To take a repository out of an organisation, run"} <code>loki control tenancy org repos &lt;org&gt; --remove owner/name</code> {AT_HUB_STORE}. The command says what stays.</p>
    </section>
  );
}

// ---- keys for programs ----
const TOKEN_WEIGHT = { active: undefined, expired: "look", revoked: "quiet" } as const;
const TOKEN_WORD = { active: "Active", expired: "Expired", revoked: "Revoked" } as const;
const keyKind = (name: string): string => (name.startsWith("signin-") ? "Sign-in" : name.startsWith("computer-") ? "Connected computer" : "Program key");
const endVerb = (t: TokenRow): string => (keyKind(t.name) === "Sign-in" ? "End" : "Revoke");
export function Tokens({ tokens }: { tokens: readonly TokenRow[] }) {
  const org = useRoute().query?.["org"], { busy, run } = useDo();
  const [ask, setAsk] = useState<TokenRow | null>(null);
  const [done, setDone] = useState<{ of: readonly TokenRow[]; rows: TokenRow[] } | null>(null); // a revoke's answer, until the list is read again
  const rows = done?.of === tokens ? done.rows : tokens;
  const active = rows.filter((t) => tokenState(t) === "active");
  const revoke = (t: TokenRow) => tokenState(t) === "active" ? <Button small kind="plain" disabled={busy} aria-label={`${endVerb(t)} ${t.name}`} onClick={() => setAsk(t)}>{endVerb(t)}</Button> : null;
  const cols: Column<TokenRow>[] = [
    { key: "name", label: "Name", cell: (t) => <code className="lk-long">{t.name}</code> },
    { key: "kind", label: "Kind", w: 150, cell: (t) => keyKind(t.name) },
    { key: "scopes", label: "Scopes", cell: (t) => <span className="lk-long">{t.scopes.join(", ") || "None"}</span> },
    { key: "for", label: "For", cell: (t) => t.user_id ?? "A service" },
    { key: "role", label: "Role", from: 1280, w: 120, cell: (t) => t.role ?? "From membership" },
    { key: "made", label: "Created", from: 1400, w: 110, cell: (t) => day(t.created_at) },
    { key: "ends", label: "Expires", w: 110, cell: (t) => (t.expires_at ? day(t.expires_at) : "Never") },
    { key: "used", label: "Last used", w: 110, cell: (t) => (t.last_used_at ? ago(t.last_used_at) : "Never") },
    { key: "state", label: "State", w: 110, cell: (t) => { const s = tokenState(t); return <StateWord word={TOKEN_WORD[s]} weight={TOKEN_WEIGHT[s]} />; } },
    { key: "do", label: "", w: 96, num: true, cell: revoke },
  ];
  return (
    <section className="lk-sect" aria-label="Keys and sign-ins">
      <h2>Keys and sign-ins</h2>
      <details>
        <summary>Replace a key</summary>
        <p className="lk-f2">If a program still needs access after its key expires or is revoked, create a replacement with <code>{ORG_CLI.tokens}</code> {AT_HUB_STORE}. Then update the program. Save the new key when it appears. The Hub shows it only once.</p>
      </details>
      <p className="lk-f2">{`Active: ${active.length}. Of those, never expiring: ${active.filter((t) => !t.expires_at).length}, never used: ${active.filter((t) => !t.last_used_at).length}.`}</p>
      <DataTable label="Keys and sign-ins" columns={cols} rows={[...rows]} rowId={(t) => t.id} flush summary={(t) => ({ title: t.name, facts: `${keyKind(t.name)}, ${TOKEN_WORD[tokenState(t)]}, for ${t.user_id ?? "a service"}, expires ${t.expires_at ? day(t.expires_at) : "never"}, last used ${t.last_used_at ? ago(t.last_used_at) : "never"}. Scopes: ${t.scopes.join(", ") || "none"}`, right: revoke(t) })} empty={<Empty small icon="key" title="No key yet">No program has a key to this organisation.</Empty>} />
      {ask ? <ConfirmDialog title={`${endVerb(ask)} ${ask.name}?`} say={`It is for ${ask.user_id ?? "a service"}, last used ${ask.last_used_at ? ago(ask.last_used_at) : "never"}. It is refused at its next request. A revoked key cannot be turned back on.`} verb={endVerb(ask)} busy={busy} onClose={() => setAsk(null)}
        onConfirm={() => void run(async () => { const r = await revokeKey(org, ask.id); setDone({ of: tokens, rows: r.tokens }); setAsk(null); return `${ask.name} is revoked.`; })} /> : null}
    </section>
  );
}

// ---- audit ----
const clip = (t: string | null, n = 120): string => (!t ? "" : t.length > n ? `${t.slice(0, n)}...` : t);
/** What a record says beyond its row, each fact named; nothing for one that says no more. */
export const moreOf = (r: AuditRecord): [string, string][] => ([["Repository", r.repo], ["Issue", r.issue], ["Started from", r.started_by], ["Session", r.session], ["Set off by", r.trigger], ["Signed in with", r.login_kind], ["Runner", r.runner], ["Provider", r.provider], ["Model", r.model], ["Loki", r.loki_version], ["Pull request", r.pr_url], ["Cost in dollars", r.cost_usd]] as [string, string | number | null][])
  .filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => [k, String(v)]);
/** The three filters of the audit log, from what the records hold: who, what (each action and each group of them) and since. */
export function auditFilters(f: AuditPage["facets"], values: AuditFilter, onFilter: (v: Record<string, string>) => void, now = Date.now()) {
  const actions = f?.actions ?? [], groups = [...new Set(actions.filter((a) => a.includes(".")).map((a) => `${a.split(".")[0]}.`))].sort();
  const day1 = 86_400_000, since = (n: number): string => new Date(now - n * day1).toISOString().slice(0, 10);
  const set = (key: keyof AuditFilter) => (v: string[]): void => onFilter({ ...(values as Record<string, string>), [key]: v[0] ?? "" });
  return [
    { key: "person", label: "Person", options: (f?.people ?? []).map((v) => ({ value: v, label: v })), value: values.person ? [values.person] : [], onChange: set("person") },
    { key: "action", label: "Did what", options: [{ value: SIGN_INS, label: "Sign-ins" }, ...groups.map((g) => ({ value: g, label: `Everything about ${g.slice(0, -1).replace(/_/g, " ")}` })), ...actions.map((v) => ({ value: v, label: v }))], value: values.action ? [values.action] : [], onChange: set("action") },
    { key: "since", label: "Since", options: [{ value: since(1), label: "Yesterday" }, { value: since(7), label: "7 days ago" }, { value: since(30), label: "30 days ago" }, { value: since(90), label: "90 days ago" }], value: values.since ? [values.since] : [], onChange: set("since") },
  ];
}
export interface AuditProps { page: AuditPage; loading: boolean; filter: AuditFilter; onFilter: (f: Record<string, string>) => void; onMore: () => void; onExport: (format: "csv" | "jsonl") => Promise<void>; onOpen: (r: AuditRecord) => void; openId: string | null }
/** A label in the record is a code word; a person reads the word every other page prints. Anything else is shown as recorded. */
const resultWord = (r: string | null | undefined): string => (r && /^[A-Z_]+$/.test(r) ? r.charAt(0) + r.slice(1).toLowerCase().replace(/_/g, " ") : r ?? "");
export const auditKey = (r: AuditRecord, i: number): string => `${r.type}-${r.action}-${r.id}-${r.ts}-${i}`;
export function Audit({ page, loading, filter, onFilter, onMore, onExport, onOpen, openId }: AuditProps) {
  const set = Object.values(filter).filter(Boolean).length;
  const rows = page.records.map((r, i) => ({ r, k: auditKey(r, i) }));
  const cols: Column<{ r: AuditRecord; k: string }>[] = [
    { key: "when", label: "When", w: 110, cell: ({ r }) => <Time at={r.ts} /> },
    { key: "who", label: "Who", w: 170, cell: ({ r }) => r.actor ?? <span className="lk-f3">Not recorded</span> },
    { key: "did", label: "Did what", cell: ({ r }) => r.action },
    { key: "to", label: "To what", from: 1280, cell: ({ r }) => <code className="lk-cut">{clip(r.target)}</code> },
    { key: "from", label: "From where", from: 1400, w: 150, cell: ({ r }) => r.runner ?? r.login_kind ?? "" },
    { key: "result", label: "Result", w: 140, cell: ({ r }) => <span className="lk-cut">{resultWord(r.result)}</span> },
  ];
  return (
    <>
      <FilterBar filters={auditFilters(page.facets, filter, onFilter)} search={{ value: filter.run ?? "", onChange: (v) => onFilter({ ...(filter as Record<string, string>), run: v }), placeholder: "Run id" }}
        right={<><Button small icon="save" onClick={() => void onExport("csv")}>Save as a table</Button><Button small icon="save" onClick={() => void onExport("jsonl")}>Save as JSON lines</Button></>} />
      <DataTable label="Audit log" columns={cols} rows={rows} rowId={(x) => x.k} openId={openId} onPeek={(x) => onOpen(x.r)} loading={loading && rows.length === 0}
        summary={({ r }) => ({ title: `${r.actor ?? "Not recorded"}: ${r.action ?? ""}`, facts: `${ago(r.ts)}${r.result ? ` · ${resultWord(r.result)}` : ""}` })}
        empty={<Empty icon="list" title={page.next_cursor ? "No matches in the records loaded" : set ? "No record matches" : "Nothing has been recorded yet"}
          action={set && !page.next_cursor ? <Button small onClick={() => onFilter({})}>Clear audit filters</Button> : undefined}>
          {page.next_cursor ? "Show older records to continue searching." : set ? null : "Changes made here and by the command line show up in this list."}
        </Empty>} />
      {page.next_cursor ? <div className="lk-acts"><Button busy={loading} onClick={onMore}>Show older records</Button></div> : null}
      <p className="lk-f2 lk-sm">Runs, what people and services did through the Hub, and policy decisions. Reading a page is not recorded. Nothing here can change a record.</p>
    </>
  );
}
