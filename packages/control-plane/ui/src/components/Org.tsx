// Organisation (lane E1): members, API tokens and the audit list, read only. Shown only when the server reports tenancy on (GET /v1/whoami).
// New file: no view owned organisations; Settings owns this machine's service and repositories. No HTTP route writes a member or a token in this
// release, so each tab names the `loki control tenancy` command that does. Each tab loads and fails alone: the owner gets members and tokens as
// owner_no_org (400) and the audit list; a scoped token gets members (org:read) and tokens (org:admin) but not the audit list (owner only).
import { useEffect, useState } from "react";
import { getMembers, getTokens, HttpError, listAudit, type AuditRow, type Member, type TokenRow, type WhoAmI } from "../api";
import { accessText, ago, day, ORG_CLI, ORG_TABS, pageOf, tokenState, type OrgTab } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { Company } from "./Company";
import { FilterBar, filterValues, sinceOptions, type FilterSpec } from "./FilterBar";

type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const NEED: Record<OrgTab, [string, string]> = {
  members: ["the member list", "tokens with the org:read scope"],
  tokens: ["the API tokens", "tokens with the org:admin scope (organisation owners and admins)"],
  audit: ["the audit list", "the owner of this Control Plane (its LOKI_CONTROL_TOKEN) only"],
  company: ["the company", "people with a role in the company"],
};
const STATE_TONE = { active: "ok", expired: "warn", revoked: "idle" } as const;
const SIZE = 50;

const OrgTabs = ({ tab }: { tab: OrgTab }) => (
  <nav className="tabs" aria-label="Organisation">
    {ORG_TABS.map(([k, label], i) => <a key={k} href={href.org(k)} aria-current={tab === k ? "page" : undefined} title={`Press ${i + 1}`}>{label}</a>)}
  </nav>
);
export interface OrgData { members?: Member[]; tokens?: TokenRow[]; audit?: { actions: AuditRow[]; total: number; next_cursor: string | null }; err?: Err | null }

/** Who is signed in, in one sentence. */
export const whoText = (w: WhoAmI | null): string =>
  !w ? "Signed in with a token this page cannot describe." : w.kind === "owner" ? "Signed in as the owner of this Control Plane." : `Signed in as ${w.actor ?? w.kind}, role ${w.role ?? "unknown"}, scopes ${(w.scopes ?? []).join(", ") || "none"}.`;

/** The Organisation page, pure: the tab bar, then the open tab's table or the sentence saying what this sign-in may not see. */
export function OrgView({ tab, who, data, loading, page, setPage, q, setQ, auditAt, onAudit, auditBar = null }: {
  tab: OrgTab; who: WhoAmI | null; data: OrgData; loading: boolean; page: number; setPage: (n: number) => void; q: string; setQ: (s: string) => void;
  auditAt: number; onAudit: (dir: 1 | -1) => void; auditBar?: React.ReactNode;
}) {
  const [what, need] = NEED[tab];
  const s = q.trim().toLowerCase();
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">{whoText(who)} Read only.</p>
        <OrgTabs tab={tab} />
        <div className="card">
          {data.err ? <div className="ask" role="status"><h3>Not available to this sign-in</h3><p>{accessText(what, need, data.err)}</p></div> : null}
          {!data.err && loading ? <div className="empty">Loading</div> : null}

          {!data.err && !loading && tab === "members" && data.members ? (() => {
            const hit = data.members.filter((m) => !s || `${m.user_id} ${m.name ?? ""} ${m.email ?? ""} ${m.role}`.toLowerCase().includes(s)), p = pageOf(hit, page, SIZE);
            return <>
              <input className="lfind" type="search" placeholder="Search members" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search members" />
              <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>User</th><th>Name</th><th>Email</th><th>Role</th></tr></thead>
                <tbody>{p.rows.map((m) => <tr key={m.user_id}><td className="mono">{m.user_id}</td><td>{m.name ?? ""}</td><td>{m.email ?? ""}</td><td>{m.role}</td></tr>)}</tbody></table></div>
              {hit.length === 0 ? <div className="empty">{data.members.length ? "No member matches." : "This organisation has no members yet."}</div> : null}
              <Pager at={p.page} pages={p.pages} total={hit.length} go={setPage} />
            </>;
          })() : null}

          {!data.err && !loading && tab === "tokens" && data.tokens ? (() => {
            const hit = data.tokens.filter((t) => !s || `${t.name} ${t.user_id ?? ""} ${t.role ?? ""} ${t.scopes.join(" ")}`.toLowerCase().includes(s)), p = pageOf(hit, page, SIZE);
            return <>
              <input className="lfind" type="search" placeholder="Search tokens" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search tokens" />
              <div className="tw" style={{ marginTop: 10 }}><table><thead><tr><th>Name</th><th>For</th><th>Role</th><th>Scopes</th><th>Created</th><th>Expires</th><th>Last used</th><th>State</th></tr></thead>
                <tbody>{p.rows.map((t) => { const st = tokenState(t); return (
                  <tr key={t.id}><td className="mono">{t.name}</td><td>{t.user_id ?? "service"}</td><td>{t.role ?? "from membership"}</td><td className="mono">{t.scopes.join(" ")}</td>
                    <td>{day(t.created_at)}</td><td>{t.expires_at ? day(t.expires_at) : "never"}</td><td>{t.last_used_at ? ago(t.last_used_at) : "never"}</td><td><span className={`chip ${STATE_TONE[st]}`}>{st.toUpperCase()}</span></td></tr>); })}</tbody></table></div>
              {hit.length === 0 ? <div className="empty">{data.tokens.length ? "No token matches." : "This organisation has no API token yet."}</div> : null}
              <Pager at={p.page} pages={p.pages} total={hit.length} go={setPage} />
              <p className="note">Token values are never shown: the Control Plane keeps only a hash, and a token is printed once, when it is created.</p>
            </>;
          })() : null}

          {tab === "audit" ? auditBar : null}
          {!data.err && !loading && tab === "audit" && data.audit ? <>
            <div className="tw"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Result</th><th>Detail</th></tr></thead>
              <tbody>{data.audit.actions.map((a) => <tr key={a.id}><td title={a.ts}>{ago(a.ts)}</td><td className="mono">{a.actor}</td><td>{a.kind}</td><td className="mono">{clip(a.target)}</td><td>{a.result}</td><td>{clip(a.detail)}</td></tr>)}</tbody></table></div>
            {data.audit.actions.length === 0 ? <div className="empty">No action recorded yet.</div> : null}
            <div className="acts" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <small className="hint">{data.audit.total ? `${auditAt + 1} to ${auditAt + data.audit.actions.length} of ${data.audit.total}` : ""}</small>
              <span style={{ display: "flex", gap: 8 }}><button className="btn" disabled={auditAt === 0} onClick={() => onAudit(-1)}>Newer</button><button className="btn" disabled={!data.audit.next_cursor} onClick={() => onAudit(1)}>Older</button></span>
            </div>
          </> : null}

          {tab === "audit" ? <p className="note">The Control Plane records actions taken through it, such as runs started or stopped, saved settings, checkpoints and merges, answers sent with an API token, and each <code className="cmd">loki control tenancy</code> command that changes the store. Reading a page is not recorded, and nothing here can edit or remove an entry.</p>
            : <p className="note">{tab === "tokens" ? "To create a token, run" : "To add a member or change a role, run"} <code className="cmd">{ORG_CLI[tab === "tokens" ? "tokens" : "members"]}</code> on the Control Plane's machine with LOKI_TENANCY=1.{tab === "tokens" ? <> To revoke one, run <code className="cmd">loki control tenancy token revoke &lt;id|name&gt;</code>.</> : <> To remove one, run <code className="cmd">loki control tenancy member remove &lt;org&gt; &lt;user&gt;</code>.</>}</p>}
        </div>
      </div>
    </section>
  );
}
const clip = (s: string | null, n = 120): string => (!s ? "" : s.length > n ? `${s.slice(0, n)}...` : s);
function Pager({ at, pages, total, go }: { at: number; pages: number; total: number; go: (n: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="acts" style={{ justifyContent: "space-between", alignItems: "center" }}>
      <small className="hint">{at * SIZE + 1} to {Math.min(total, at * SIZE + SIZE)} of {total}</small>
      <span style={{ display: "flex", gap: 8 }}><button className="btn" disabled={at === 0} onClick={() => go(at - 1)}>Previous</button><button className="btn" disabled={at >= pages - 1} onClick={() => go(at + 1)}>Next</button></span>
    </div>
  );
}

/** Loads the open tab only, and again when the tab or the audit page changes. */
/** HUB FILTERS R2: the audit list's filters, with choices from the rows on screen: the actor, the kind (and each kind's group, such as "run."), and since. Pure. */
const AUDIT_KEYS: FilterSpec[] = [{ key: "actor", label: "Who", options: [] }, { key: "kind", label: "Action", options: [] }, { key: "since", label: "Since", options: [] }];
export function auditSpecs(rows: readonly { actor: string; kind: string }[], now = Date.now()): FilterSpec[] {
  const u = (xs: string[]): string[] => [...new Set(xs.filter(Boolean))].sort();
  const kinds = u(rows.map((r) => r.kind)), groups = u(kinds.filter((k) => k.includes(".")).map((k) => `${k.split(".")[0]}.`));
  return [{ key: "actor", label: "Who", options: u(rows.map((r) => r.actor)).map((v) => ({ value: v, label: v })) },
    { key: "kind", label: "Action", options: [...groups.map((g) => ({ value: g, label: `${g}*` })), ...kinds.map((v) => ({ value: v, label: v }))] },
    { key: "since", label: "Since", options: sinceOptions(now) }];
}
export function Org({ tab, who }: { tab: OrgTab; who: WhoAmI | null }) {
  const { query } = useRoute();
  if (tab !== "company") return <OrgPage tab={tab} who={who} />;
  return (
    <section className="page"><div className="dwrap">
      <p className="lede">{whoText(who)} Read only.</p>
      <OrgTabs tab={tab} />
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
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const route = useRoute(), fv = filterValues(AUDIT_KEYS, route.query), fk = JSON.stringify(fv); // HUB FILTERS R2: actor, kind, since in the hash query
  const specs = auditSpecs(data.audit?.actions ?? []);
  useEffect(() => { setPage(0); setQ(""); setCursors([null]); }, [tab]);
  useEffect(() => { setCursors([null]); }, [fk]);
  useEffect(() => { setPage(0); }, [q]);
  useEffect(() => {
    let live = true; setLoading(true); setData({});
    const done = (d: OrgData): void => { if (live) { setData(d); setLoading(false); } };
    const fail = (e: unknown): void => done({ err: errOf(e) });
    if (tab === "members") getMembers().then((r) => done({ members: r.members })).catch(fail);
    else if (tab === "tokens") getTokens().then((r) => done({ tokens: r.tokens })).catch(fail);
    else listAudit(cursor, 50, fv).then((r) => done({ audit: r })).catch(fail);
    return () => { live = false; };
  }, [tab, cursor, fk]); // eslint-disable-line react-hooks/exhaustive-deps
  const auditAt = Number(cursor ?? 0) || 0;
  return <OrgView tab={tab} who={who} data={data} loading={loading} page={page} setPage={setPage} q={q} setQ={setQ} auditAt={auditAt} auditBar={<FilterBar specs={specs} values={fv} onChange={setQuery} />}
    onAudit={(dir) => setCursors((cs) => (dir === 1 && data.audit?.next_cursor ? [...cs, data.audit.next_cursor] : dir === -1 && cs.length > 1 ? cs.slice(0, -1) : cs))} />;
}
