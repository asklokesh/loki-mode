// The pages of an organisation's admin (#1003): the frame, the tabs, who may open them, and the loading of the open tab only. The pages are in Admin.tsx.
// Shown only when the server reports tenancy on (GET /v1/whoami) and only to the Hub's owner or an admin; the server refuses everybody else as well. Each
// tab loads and fails alone. The owner may open any organisation, an admin their own. The figures of the company are on Montrics.
// Settings holds these pages. People and limits (PeopleLimits) is one table of who, role, spending cap, spent and leave given, where a role is changed and a person removed; Access and audit
// (Access) holds the endpoints, retention, organisations, tokens and audit parts as folds, each read only when it is opened.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  addTenant, addTenantRepo, downloadAudit, get, getAuditRecords, getEndpoints, getMembers, getRetention, getTenants, getTokens, HttpError, listGrants, removeMember, sendJson, setEndpoint, setRetention, setRole, takeBackGrant,
  type AllowedEndpoint, type AuditFilter, type AuditPage, type Grant, type Member, type Retention, type Tenant, type TokenRow, type WhoAmI,
} from "../api";
import { useAct } from "../lib/data";
import { labelClass } from "../lib/pages";
import { accessText, ago, day, goalTitle, mayAdminister, ORG_CLI, orgTabsOf, pageOf, tokenState, type OrgTab } from "../lib/model";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { Audit, Endpoints, PAGE_ROWS, Pager, RemovePerson, RetentionForm, RoleChoice, ROLES, Tenants } from "./Admin";
import { filterValues } from "./FilterBar";
import { EmptyState, Loading, Said } from "./Shell";

type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const ADMINS = "admins of the organisation and the owner of this Hub";
/** The tabs drawn by OrgView; the members are on People and limits, the company on Montrics. */
type AccessTab = Exclude<OrgTab, "company" | "members">;
const WHAT: Record<AccessTab, string> = { endpoints: "the allowed endpoints", retention: "how long records are kept", tenants: "the organisations", tokens: "the API tokens", audit: "the audit list" };
const STATE_TONE = { active: "ok", expired: "warn", revoked: "idle" } as const;

export interface OrgData { tokens?: TokenRow[]; endpoints?: AllowedEndpoint[]; retention?: Retention; tenants?: Tenant[]; audit?: AuditPage; err?: Err | null }
export interface OrgActs {
  onEndpoint: (host: string, allowed: boolean) => Promise<void>; onRetention: (r: Partial<Retention>) => Promise<void>;
  onTenant: (id: string, name: string) => Promise<void>; onRepo: (id: string, repo: string) => Promise<void>; onFilter: (f: Record<string, string>) => void; onOlder: () => void; onExport: (format: "csv" | "jsonl") => Promise<void>;
}
const OrgTabs = ({ tab, who, at = href.org }: { tab: OrgTab; who: WhoAmI | null; at?: (k: OrgTab) => string }) => (
  <nav className="tabs" aria-label="Organisation">
    {orgTabsOf(who).map(([k, label], i) => <a key={k} href={at(k)} aria-current={tab === k ? "page" : undefined} title={`Press ${i + 1}`}>{label}</a>)}
  </nav>
);

/** Who is signed in, in one sentence. */
export const whoText = (w: WhoAmI | null): string =>
  !w ? "Signed in with a token this page cannot describe." : w.kind === "owner" ? "Signed in as the owner of this Hub." : `Signed in as ${w.actor ?? w.kind}, role ${w.role ?? "unknown"}.`;
/** What somebody who is no admin gets instead of these pages. */
export function NotAdmin({ who }: { who: WhoAmI | null }) {
  return <section className="page"><div className="dwrap"><EmptyState say={`These pages are for admins.${who?.role ? ` Your role here is ${who.role}.` : ""} Ask an admin of your organisation if you need them.`} next={<a className="btn" href={href.view("all")}>See all work</a>} /></div></section>;
}

function Tokens({ tokens, q, setQ, page, setPage }: { tokens: readonly TokenRow[]; q: string; setQ: (s: string) => void; page: number; setPage: (n: number) => void }) {
  const words = q.trim().toLowerCase();
  const hit = tokens.filter((t) => !words || `${t.name} ${t.user_id ?? ""} ${t.role ?? ""} ${t.scopes.join(" ")}`.toLowerCase().includes(words));
  const p = pageOf(hit, page, PAGE_ROWS);
  return <>
    <input className="lfind" type="search" placeholder="Search tokens" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search tokens" />
    {hit.length === 0 ? <div className="empty">{tokens.length ? "No token matches." : "This organisation has no API token yet."}</div> : (
      <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Name</th><th>For</th><th>Role</th><th>Scopes</th><th>Created</th><th>Expires</th><th>Last used</th><th>State</th></tr></thead>
        <tbody>{p.rows.map((t) => { const st = tokenState(t); return (
          <tr key={t.id}><td className="mono">{t.name}</td><td>{t.user_id ?? "service"}</td><td>{t.role ?? "from membership"}</td><td className="mono">{t.scopes.join(" ")}</td>
            <td>{day(t.created_at)}</td><td>{t.expires_at ? day(t.expires_at) : "never"}</td><td>{t.last_used_at ? ago(t.last_used_at) : "never"}</td><td><span className={`chip ${STATE_TONE[st]}`}>{st.toUpperCase()}</span></td></tr>); })}</tbody></table></div>
    )}
    <Pager at={p.page} pages={p.pages} total={hit.length} go={setPage} />
    <p className="note">Token values are never shown: the Hub keeps only a hash, and a token is printed once, when it is created.</p>
    <p className="note">To create a token, run <code className="cmd">{ORG_CLI.tokens}</code> on the Hub's machine. To revoke one, run <code className="cmd">loki control tenancy token revoke &lt;id|name&gt;</code>.</p>
  </>;
}

export interface OrgViewProps {
  tab: AccessTab; who: WhoAmI | null; data: OrgData; loading: boolean; page: number; setPage: (n: number) => void; q: string; setQ: (s: string) => void; acts: OrgActs; filter?: AuditFilter;
  /** the organisation on screen and every one the owner may choose from; none for an admin, who has one */ org?: string; orgs?: readonly Tenant[]; onOrg?: (id: string) => void;
  /** drawn inside Settings: no page frame, sentence or tab bar of its own */ embedded?: boolean;
}
function Frame({ embedded, who, tab, at, children }: { embedded: boolean; who: WhoAmI | null; tab: OrgTab; at: (k: OrgTab) => string; children: ReactNode }) {
  return embedded ? <div>{children}</div> : <section className="page"><div className="dwrap"><p className="lede">{whoText(who)}</p><OrgTabs tab={tab} who={who} at={at} />{children}</div></section>;
}
/** The pages, pure in their props: the tab bar, then the open tab or the sentence saying what this sign-in may not see. */
export function OrgView({ tab, who, data, loading, page, setPage, q, setQ, acts, filter = {}, org, orgs = [], onOrg, embedded = false }: OrgViewProps) {
  const owner = who?.kind === "owner";
  const at = (k: OrgTab): string => withQuery(href.org(k), org && k !== "tenants" ? { org } : {});
  const ready = !data.err && !loading;
  return (
    <Frame embedded={embedded} who={who} tab={tab} at={at}>
        {owner && orgs.length > 1 && tab !== "tenants" && onOrg ? (
          <div className="filter"><label>Organisation <select value={org ?? orgs.find((o) => o.owner)?.id ?? ""} onChange={(e) => onOrg(e.target.value)} aria-label="Organisation">{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label></div>
        ) : null}
        <div className="card">
          {data.err ? <div className="ask" role="status"><h3>Not available to this sign-in</h3><p>{accessText(WHAT[tab], ADMINS, data.err)}</p>{tab === "tokens" ? <p className="note">On the Hub's machine: <code className="cmd">{ORG_CLI[tab]}</code></p> : null}</div> : null}
          {!data.err && loading && !data.audit ? <Loading what={`Reading ${WHAT[tab]}`} /> : null}
          {ready && tab === "tokens" && data.tokens ? <Tokens tokens={data.tokens} q={q} setQ={setQ} page={page} setPage={setPage} /> : null}
          {ready && tab === "endpoints" && data.endpoints ? <Endpoints endpoints={data.endpoints} onSet={acts.onEndpoint} /> : null}
          {ready && tab === "retention" && data.retention ? <RetentionForm retention={data.retention} onSet={acts.onRetention} /> : null}
          {ready && tab === "tenants" && data.tenants ? <Tenants tenants={data.tenants} onAdd={owner ? acts.onTenant : null} onRepo={owner ? acts.onRepo : null} /> : null}
          {!data.err && tab === "audit" && data.audit ? <Audit page={data.audit} loading={loading} filter={filter} onFilter={acts.onFilter} onMore={acts.onOlder} onExport={acts.onExport} /> : null}
        </div>
    </Frame>
  );
}

const AUDIT_KEYS = ["person", "action", "since"].map((key) => ({ key, label: key, options: [] }));
function OrgPage({ tab, who, embedded = false }: { tab: AccessTab; who: WhoAmI | null; embedded?: boolean }) {
  const [data, setData] = useState<OrgData>({});
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(0);
  const [q, setQ] = useState("");
  const [orgs, setOrgs] = useState<Tenant[]>([]);
  const route = useRoute();
  const org = route.query?.["org"];
  const filter = filterValues(AUDIT_KEYS, route.query, "run") as AuditFilter;
  const key = JSON.stringify(filter);
  const may = mayAdminister(who);
  useEffect(() => { setPage(0); setQ(""); }, [tab, org]);
  useEffect(() => { setPage(0); }, [q]);
  useEffect(() => { if (may && who?.kind === "owner") getTenants().then((r) => setOrgs(r.orgs)).catch(() => undefined); }, [may, who]);
  /** Reads the open tab. */
  const load = useCallback(async (): Promise<OrgData> => {
    if (tab === "tokens") return { tokens: (await getTokens(org)).tokens };
    if (tab === "endpoints") return { endpoints: (await getEndpoints(org)).endpoints };
    if (tab === "retention") return { retention: (await getRetention(org)).retention };
    if (tab === "tenants") return { tenants: (await getTenants()).orgs };
    return { audit: await getAuditRecords(JSON.parse(key) as AuditFilter, null, org) };
  }, [tab, org, key]);
  useEffect(() => {
    if (!may) return;
    let live = true;
    setLoading(true);
    setData((had) => (tab === "audit" && had.audit ? had : {})); // the audit filters stay on screen while the records they pick are read
    // typing a run id asks once it rests
    const t = setTimeout(() => {
      load().then((d) => { if (live) { setData(d); setLoading(false); } }).catch((e: unknown) => { if (live) { setData({ err: errOf(e) }); setLoading(false); } });
    }, tab === "audit" ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [may, tab, load]);
  if (!may) return <NotAdmin who={who} />;
  const acts: OrgActs = {
    onEndpoint: async (host, allowed) => { setData({ endpoints: (await setEndpoint(org, host, allowed)).endpoints }); },
    onRetention: async (r) => { setData({ retention: (await setRetention(org, r)).retention }); },
    onTenant: async (id, name) => { const r = await addTenant(id, name); setOrgs(r.orgs); setData({ tenants: r.orgs }); },
    onRepo: async (id, repo) => { const r = await addTenantRepo(id, repo); setOrgs(r.orgs); setData({ tenants: r.orgs }); },
    onFilter: (f) => setQuery({ ...f, org, ...(embedded ? { open: tab } : {}) }),
    onOlder: () => {
      const from = data.audit?.next_cursor ?? null;
      setLoading(true);
      getAuditRecords(filter, from, org)
        .then((x) => setData((had) => (had.audit && had.audit.next_cursor === from ? { audit: { ...x, facets: had.audit.facets, records: [...had.audit.records, ...x.records] } } : had)))
        .catch((e: unknown) => setData({ err: errOf(e) })).finally(() => setLoading(false));
    },
    onExport: (format) => downloadAudit(format, filter, org),
  };
  return <OrgView tab={tab} who={who} data={data} loading={loading} page={page} setPage={setPage} q={q} setQ={setQ} acts={acts} filter={filter} org={org} orgs={orgs} embedded={embedded} onOrg={(id) => setQuery({ ...(filter as Record<string, string>), ...(embedded ? { open: tab } : {}), org: orgs.find((o) => o.id === id)?.owner ? null : id })} />;
}

// ---- People and limits (Settings) ----
interface CapRow { scope: string; subject: string; usd: number; warn_pct: number; spent_usd: number | null; reached: boolean | null }
const money = (v: number): string => `$${v.toFixed(2)}`;
/** 80 percent of a cap or more, counted from the two measured numbers; no chip when either is missing or the cap is nothing. */
export function nearLimit(cap: { usd: number | null; spent_usd: number | null } | null | undefined): boolean {
  return !!cap && typeof cap.usd === "number" && typeof cap.spent_usd === "number" && cap.usd > 0 && cap.spent_usd / cap.usd >= 0.8;
}
const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const capOf = (m: Member, caps: readonly CapRow[]): CapRow | null => caps.find((c) => c.scope === "person" && (same(c.subject, m.user_id) || same(c.subject, m.email))) ?? null;
const leaveOf = (m: Member, grants: readonly Grant[], now = Date.now()): Grant[] => grants.filter((g) => !g.taken_back_at && Date.parse(g.until) > now && (same(g.given_by, m.user_id) || same(g.given_by, m.email) || same(g.given_by, m.name)));

/** What a button of the table does; each one reads the table again. */
export interface PeopleActs { onRole: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void>; onCap: (user: string, usd: number | null) => Promise<void>; onTakeBack: (id: string) => Promise<void> }
function PersonRow({ m, cap, each, leave, onRole, onRemove, onCap, onTakeBack }: { m: Member; cap: CapRow | null; each: CapRow | null; leave: Grant[] } & PeopleActs) {
  const [edit, setEdit] = useState(false);
  const [usd, setUsd] = useState(cap ? String(cap.usd) : "");
  const { busy, said, act } = useAct();
  const value = Number(usd), okValue = usd.trim() !== "" && Number.isFinite(value) && value >= 0;
  const shown = cap ?? each;
  return (
    <tr>
      <td>{m.name ?? m.user_id}{m.name && m.name !== m.user_id ? <div className="sub mono">{m.user_id}</div> : null}{m.email && m.email !== m.name && m.email !== m.user_id ? <div className="sub">{m.email}</div> : null}</td>
      <td><RoleChoice m={m} onRole={onRole} /></td>
      <td>
        {shown ? `${money(shown.usd)} a month${cap ? "" : " (each person)"}` : "no cap"}
        {nearLimit(cap) ? <> <span className={labelClass("NOT PROVEN")}>near the limit</span></> : null}
        {edit ? (
          <form className="acts" onSubmit={(e) => { e.preventDefault(); if (okValue && !busy) void act(async () => { await onCap(m.user_id, value); setEdit(false); return `Cap for ${m.name ?? m.user_id} is ${money(value)} a month.`; }); }}>
            <label className="sr" htmlFor={`cap-${m.user_id}`}>Monthly cap in dollars for {m.name ?? m.user_id}</label>
            <input id={`cap-${m.user_id}`} className="inp" type="number" min="0" step="0.01" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} style={{ width: 110 }} />
            <button type="submit" className="btn pri" disabled={busy || !okValue}>Save</button>
            {cap ? <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => { await onCap(m.user_id, null); setEdit(false); return "Cap removed."; })}>Remove cap</button> : null}
            <button type="button" className="btn" onClick={() => setEdit(false)}>Cancel</button>
          </form>
        ) : <div><button type="button" className="linkish" style={{ marginTop: 0 }} onClick={() => setEdit(true)} aria-label={`Change cap for ${m.name ?? m.user_id}`}>Change cap</button></div>}
        <Said said={said} />
      </td>
      <td className="num">{cap && typeof cap.spent_usd === "number" ? money(cap.spent_usd) : "not measured"}</td>
      <td>
        {leave.length === 0 ? "none" : leave.map((g) => <LeaveLine key={g.id} g={g} onTakeBack={onTakeBack} />)}
      </td>
      <td><RemovePerson m={m} onRemove={onRemove} /></td>
    </tr>
  );
}
function LeaveLine({ g, onTakeBack }: { g: Grant; onTakeBack: (id: string) => Promise<void> }) {
  const { busy, said, act } = useAct(), name = g.goal_words ? goalTitle(g.goal_words) : `A goal in ${g.repos.join(", ") || "no repository"}`;
  return (
    <div>
      <span title={g.goal}>{name.replace(/\.$/, "")}</span>, {g.used} of {g.limit} used
      <button type="button" className="linkish" style={{ marginTop: 0, marginLeft: 8 }} disabled={busy} onClick={() => void act(async () => { await onTakeBack(g.id); return "Taken back."; })} aria-label={`Take back leave for ${name}`}>Take back</button>
      <Said said={said} />
    </div>
  );
}

/** The one table, pure in its props: who is in the organisation, their role, spending cap, what they spent this month and the leave they gave to goals. An admin changes a role or removes a person in the row. */
export function PeopleView({ members, caps, grants, q, setQ, page, setPage, acts }: { members: readonly Member[]; caps: readonly CapRow[]; grants: readonly Grant[]; q: string; setQ: (s: string) => void; page: number; setPage: (n: number) => void; acts: PeopleActs }) {
  const each = caps.find((c) => c.scope === "person" && c.subject === "*") ?? null, words = q.trim().toLowerCase();
  const hit = members.filter((m) => !words || `${m.user_id} ${m.name ?? ""} ${m.email ?? ""} ${m.role}`.toLowerCase().includes(words));
  const p = pageOf(hit, page, PAGE_ROWS);
  if (members.length === 0) return <EmptyState say="Nobody is in this organisation yet. Invite the first person above." />;
  return <>
    <input className="lfind" type="search" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search people" />
    {hit.length === 0 ? <div className="empty">Nobody matches.</div> : (
      <div className="tw" style={{ marginTop: 10 }}><table>
        <thead><tr><th>Who</th><th>Role</th><th>Spending cap</th><th className="num">Spent</th><th>Leave given to goals</th><th>Access</th></tr></thead>
        <tbody>{p.rows.map((m) => <PersonRow key={m.user_id} m={m} cap={capOf(m, caps)} each={each} leave={leaveOf(m, grants)} {...acts} />)}</tbody>
      </table></div>
    )}
    <Pager at={p.page} pages={p.pages} total={hit.length} go={setPage} />
    <dl className="kv" style={{ marginTop: 18 }}>{ROLES.map(([r, may]) => <div key={r} style={{ display: "contents" }}><dt>{r}</dt><dd>{may}</dd></div>)}</dl>
  </>;
}
/** Why the table is not shown to this sign-in, and the command that does the same. */
export const PeopleOff = ({ err }: { err: Err }) => <div className="ask" role="status"><h3>Not available to this sign-in</h3><p>{accessText("the member list", ADMINS, err)}</p><p className="note">On the Hub's machine: <code className="cmd">{ORG_CLI.members}</code></p></div>;
/** Reads what the table shows and says what somebody who may not see it can do instead. */
export function PeopleLimits({ who, tick = 0 }: { who: WhoAmI | null; tick?: number }) {
  const route = useRoute(), org = route.query?.["org"], qs = org ? `?org=${encodeURIComponent(org)}` : "";
  const [members, setMembers] = useState<Member[] | null>(null);
  const [caps, setCaps] = useState<CapRow[] | null>(null);
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  const [company, setCompany] = useState<boolean | null>(null);
  const [orgs, setOrgs] = useState<Tenant[]>([]);
  const [again, setAgain] = useState(0);
  const [user, setUser] = useState("");
  const [role, setRoleOf] = useState("member");
  const [q, setQ] = useState(""), [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [q, org]);
  const [gone, setGone] = useState<string | null>(null), goneAt = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (gone) goneAt.current?.focus(); }, [gone, members]); // the row with the button leaves the table, so the focus goes to what came of it
  const invite = useAct();
  const may = mayAdminister(who);
  useEffect(() => {
    if (!may) return;
    let live = true;
    getMembers(org).then((r) => { if (live) { setMembers(r.members); setErr(null); } }).catch((e: unknown) => { if (live) setErr(errOf(e)); });
    get<{ caps: CapRow[] }>(`/v1/org/caps${qs}`).then((r) => { if (live) setCaps(r.caps); }).catch(() => { if (live) setCaps([]); });
    listGrants().then((r) => { if (live) setGrants(r); }).catch(() => { if (live) setGrants([]); });
    get<{ provider: unknown }>(`/v1/org/sign-in${qs}`).then((r) => { if (live) setCompany(!!r.provider); }).catch(() => { if (live) setCompany(null); });
    return () => { live = false; };
  }, [may, org, qs, tick, again]);
  useEffect(() => { if (may && who?.kind === "owner") getTenants().then((r) => setOrgs(r.orgs)).catch(() => undefined); }, [may, who]);
  if (!may) return <NotAdmin who={who} />;
  const reload = (): void => setAgain((n) => n + 1);
  const orgName = org ?? who?.org ?? "<org>";
  const sentence = (u: string): string => (company ? "They come in through the company sign-in, with this name." : `Without a company sign-in, make them a token on the Hub's machine: loki control tenancy token create ${u || "<name>"} --org ${orgName} --user ${u || "<name>"}`);
  const invited = async (): Promise<string> => { const u = user.trim(); await setRole(org, u, role, true); setUser(""); setGone(null); reload(); return `${u} is ${role} now. ${sentence(u)}`; };
  return (
    <div className="card">
      <h2>People and limits</h2>
      <p className="plain">Who is in this organisation, what each person may spend in a month, and the leave they gave to goals. Spent is counted from the runs of this month.</p>
      {who?.kind === "owner" && orgs.length > 1 ? (
        <div className="filter"><label>Organisation <select value={org ?? orgs.find((o) => o.owner)?.id ?? ""} onChange={(e) => setQuery({ org: orgs.find((o) => o.id === e.target.value)?.owner ? null : e.target.value })} aria-label="Organisation">{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label></div>
      ) : null}
      <form className="blk" onSubmit={(e) => { e.preventDefault(); if (user.trim() && !invite.busy) void invite.act(invited); }}>
        <h3>Invite</h3>
        <div className="fields" style={{ maxWidth: 560 }}>
          <label>Name or email<input value={user} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} placeholder="sam@example.com" /></label>
          <label>Role<select value={role} onChange={(e) => setRoleOf(e.target.value)}>{ROLES.map(([r]) => <option key={r} value={r}>{r}</option>)}</select></label>
        </div>
        <div className="btns"><button type="submit" className="btn pri" disabled={invite.busy || !user.trim()}>Invite</button></div>
        <Said said={invite.said} />
        <p className="note">{sentence(user.trim())}</p>
      </form>
      {gone ? <p ref={goneAt} tabIndex={-1} className="msg" role="status">{gone} is not in this organisation any more.</p> : null}
      {err ? <PeopleOff err={err} />
        : members === null || caps === null || grants === null ? <Loading what="Reading people, caps and leave" rows={3} />
        : <PeopleView members={members} caps={caps} grants={grants} q={q} setQ={setQ} page={page} setPage={setPage} acts={{
            onRole: async (u, to) => { await setRole(org, u, to); setGone(null); reload(); },
            onRemove: async (u) => { await removeMember(org, u); setGone(members.find((m) => m.user_id === u)?.name ?? u); reload(); },
            onCap: async (u, usd) => { await sendJson("PUT", `/v1/org/caps${qs}`, { scope: "person", subject: u, usd }); reload(); },
            onTakeBack: async (id) => { await takeBackGrant(id); reload(); },
          }} />}
    </div>
  );
}

// ---- Access and audit (Settings) ----
const PARTS: readonly [AccessTab, string, string][] = [
  ["endpoints", "Places Loki may reach", "The model addresses this organisation's code may be sent to."],
  ["retention", "How long records are kept", "How long runs and audit records stay on this Hub."],
  ["tenants", "Organisations", "The organisations on this Hub and the repositories each holds."],
  ["tokens", "Keys for programs", "Tokens made for programs and people, never shown again."],
  ["audit", "Who did what", "Every change made here, with the person who made it."],
];
/** The five parts as folds; a fold reads its page only when opened. ?open=endpoints|retention|tenants|tokens|audit opens one from an address. */
export function Access({ who }: { who: WhoAmI | null }) {
  const route = useRoute(), asked = route.query?.["open"] ?? route.org; // #org/<part>, the older address, opens the same part
  const [open, setOpen] = useState<string | null>(asked ?? null);
  useEffect(() => { if (asked) setOpen(asked); }, [asked]);
  if (!mayAdminister(who)) return <NotAdmin who={who} />;
  return (
    <div>
      <p className="plain">{whoText(who)}</p>
      {PARTS.map(([k, title, say]) => (
        <details key={k} className="card" open={open === k} onToggle={(e) => { const on = (e.currentTarget as HTMLDetailsElement).open; setOpen((o) => (on ? k : o === k ? null : o)); }}>
          <summary><b>{title}</b></summary>
          <p className="note">{say}</p>
          {open === k ? <OrgPage tab={k} who={who} embedded /> : null}
        </details>
      ))}
    </div>
  );
}
