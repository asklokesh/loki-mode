// The pages of an organisation's admin (#1003): the frame, the tabs, who may open them, and the loading of the open tab only. The pages are in Admin.tsx.
// Shown only when the server reports tenancy on (GET /v1/whoami) and only to the Hub's owner or an admin; the server refuses everybody else as well. Each
// tab loads and fails alone. The owner may open any organisation, an admin their own. The Company tab is for people with a role in the company as well.
import { useCallback, useEffect, useState } from "react";
import {
  addTenant, addTenantRepo, downloadAudit, getAuditRecords, getEndpoints, getMembers, getRetention, getTenants, getTokens, HttpError, removeMember, setEndpoint, setRetention, setRole,
  type AllowedEndpoint, type AuditFilter, type AuditPage, type Member, type Retention, type Tenant, type TokenRow, type WhoAmI,
} from "../api";
import { accessText, ago, day, mayAdminister, mayReadCompany, ORG_CLI, orgTabsOf, pageOf, tokenState, type OrgTab } from "../lib/model";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { Audit, Endpoints, PAGE_ROWS, Pager, People, RetentionForm, Tenants } from "./Admin";
import { Company } from "./Company";
import { FilterBar, filterValues, sinceOptions } from "./FilterBar";
import { EmptyState, Loading } from "./Shell";

type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const ADMINS = "admins of the organisation and the owner of this Hub";
const WHAT: Record<Exclude<OrgTab, "company">, string> = { members: "the member list", endpoints: "the allowed endpoints", retention: "how long records are kept", tenants: "the organisations", tokens: "the API tokens", audit: "the audit list" };
const STATE_TONE = { active: "ok", expired: "warn", revoked: "idle" } as const;

export interface OrgData { members?: Member[]; tokens?: TokenRow[]; endpoints?: AllowedEndpoint[]; retention?: Retention; tenants?: Tenant[]; audit?: AuditPage; err?: Err | null }
export interface OrgActs {
  onRole: (user: string, role: string) => Promise<void>; onAdd: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void>; onEndpoint: (host: string, allowed: boolean) => Promise<void>; onRetention: (r: Partial<Retention>) => Promise<void>;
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
  tab: Exclude<OrgTab, "company">; who: WhoAmI | null; data: OrgData; loading: boolean; page: number; setPage: (n: number) => void; q: string; setQ: (s: string) => void; acts: OrgActs; filter?: AuditFilter;
  /** the organisation on screen and every one the owner may choose from; none for an admin, who has one */ org?: string; orgs?: readonly Tenant[]; onOrg?: (id: string) => void;
}
/** The pages, pure in their props: the tab bar, then the open tab or the sentence saying what this sign-in may not see. */
export function OrgView({ tab, who, data, loading, page, setPage, q, setQ, acts, filter = {}, org, orgs = [], onOrg }: OrgViewProps) {
  const owner = who?.kind === "owner";
  const at = (k: OrgTab): string => withQuery(href.org(k), org && k !== "tenants" ? { org } : {});
  const ready = !data.err && !loading;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">{whoText(who)}</p>
        <OrgTabs tab={tab} who={who} at={at} />
        {owner && orgs.length > 1 && tab !== "tenants" && onOrg ? (
          <div className="filter"><label>Organisation <select value={org ?? orgs.find((o) => o.owner)?.id ?? ""} onChange={(e) => onOrg(e.target.value)} aria-label="Organisation">{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label></div>
        ) : null}
        <div className="card">
          {data.err ? <div className="ask" role="status"><h3>Not available to this sign-in</h3><p>{accessText(WHAT[tab], ADMINS, data.err)}</p>{tab === "members" || tab === "tokens" ? <p className="note">On the Hub's machine: <code className="cmd">{ORG_CLI[tab]}</code></p> : null}</div> : null}
          {!data.err && loading && !data.audit ? <Loading what={`Reading ${WHAT[tab]}`} /> : null}
          {ready && tab === "members" && data.members ? <People members={data.members} q={q} setQ={setQ} page={page} setPage={setPage} onRole={acts.onRole} onRemove={acts.onRemove} onAdd={acts.onAdd} /> : null}
          {ready && tab === "tokens" && data.tokens ? <Tokens tokens={data.tokens} q={q} setQ={setQ} page={page} setPage={setPage} /> : null}
          {ready && tab === "endpoints" && data.endpoints ? <Endpoints endpoints={data.endpoints} onSet={acts.onEndpoint} /> : null}
          {ready && tab === "retention" && data.retention ? <RetentionForm retention={data.retention} onSet={acts.onRetention} /> : null}
          {ready && tab === "tenants" && data.tenants ? <Tenants tenants={data.tenants} onAdd={owner ? acts.onTenant : null} onRepo={owner ? acts.onRepo : null} /> : null}
          {!data.err && tab === "audit" && data.audit ? <Audit page={data.audit} loading={loading} filter={filter} onFilter={acts.onFilter} onMore={acts.onOlder} onExport={acts.onExport} /> : null}
        </div>
      </div>
    </section>
  );
}

const AUDIT_KEYS = ["person", "action", "since"].map((key) => ({ key, label: key, options: [] }));
export function Org({ tab, who }: { tab: OrgTab; who: WhoAmI | null }) {
  const { query } = useRoute();
  if (tab !== "company") return <OrgPage tab={tab} who={who} />;
  if (!mayReadCompany(who)) return <NotAdmin who={who} />;
  return (
    <section className="page"><div className="dwrap">
      <p className="lede">{whoText(who)} Read only.</p>
      <OrgTabs tab={tab} who={who} />
      <FilterBar specs={[{ key: "since", label: "Since", options: sinceOptions(Date.now()) }]} values={{ since: query?.["since"] ?? "" }} onChange={(v) => setQuery({ company: query?.["company"], ...v })} />
      <div className="card"><Company query={query ?? {}} /></div>
    </div></section>
  );
}
function OrgPage({ tab, who }: { tab: Exclude<OrgTab, "company">; who: WhoAmI | null }) {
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
    if (tab === "members") return { members: (await getMembers(org)).members };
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
  const again = async (): Promise<void> => { setData(await load()); };
  const acts: OrgActs = {
    onRole: async (user, role) => { await setRole(org, user, role); await again(); },
    onAdd: async (user, role) => { await setRole(org, user, role, true); await again(); },
    onRemove: async (user) => { await removeMember(org, user); await again(); },
    onEndpoint: async (host, allowed) => { setData({ endpoints: (await setEndpoint(org, host, allowed)).endpoints }); },
    onRetention: async (r) => { setData({ retention: (await setRetention(org, r)).retention }); },
    onTenant: async (id, name) => { const r = await addTenant(id, name); setOrgs(r.orgs); setData({ tenants: r.orgs }); },
    onRepo: async (id, repo) => { const r = await addTenantRepo(id, repo); setOrgs(r.orgs); setData({ tenants: r.orgs }); },
    onFilter: (f) => setQuery({ ...f, org }),
    onOlder: () => {
      const from = data.audit?.next_cursor ?? null;
      setLoading(true);
      getAuditRecords(filter, from, org)
        .then((x) => setData((had) => (had.audit && had.audit.next_cursor === from ? { audit: { ...x, facets: had.audit.facets, records: [...had.audit.records, ...x.records] } } : had)))
        .catch((e: unknown) => setData({ err: errOf(e) })).finally(() => setLoading(false));
    },
    onExport: (format) => downloadAudit(format, filter, org),
  };
  return <OrgView tab={tab} who={who} data={data} loading={loading} page={page} setPage={setPage} q={q} setQ={setQ} acts={acts} filter={filter} org={org} orgs={orgs} onOrg={(id) => setQuery({ ...(filter as Record<string, string>), org: orgs.find((o) => o.id === id)?.owner ? null : id })} />;
}
