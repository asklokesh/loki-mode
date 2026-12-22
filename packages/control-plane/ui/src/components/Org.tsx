// The three Settings pages that belong to an organisation's admin: People and limits (a table, a row panel and the Invite dialog), Access (who may do what,
// the endpoints, how long records are kept, the organisations, the keys for programs) and the Audit log. Shown only when the server reports tenancy on and
// only to the Hub's owner or an admin; the server refuses everybody else as well. Each part loads and fails alone. The figures of the company are on Montrics.
// The parts of Access and of the audit are in Admin.tsx.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  addTenant, addTenantRepo, downloadAudit, get, getAuditRecords, getEndpoints, getInvites, getMontrics, getPeople, getRetention, getTenants, getTokens, HttpError, listGrants, makeInvite, removeMember, sendJson, setEndpoint, setPeopleNames, setRetention, setRole, takeBackGrant, takeBackInvite,
  type AllowedEndpoint, type AuditFilter, type AuditPage, type AuditRecord, type Grant, type InviteRow, type Person, type Retention, type Tenant, type TokenRow, type WhoAmI,
} from "../api";
import { accessText, goalTitle, mayAdminister, ORG_CLI } from "../lib/model";
import { setQuery, useRoute } from "../lib/router";
import { Audit, auditKey, Endpoints, givenRole, RetentionForm, RolesTable, roleOptions, Tenants, Tokens, useDo } from "./Admin";
import { Button, ConfirmDialog, Dialog, PageHead, Select, SidePanel, Switch, TextField } from "./Controls";
import { Icon } from "./Icon";
import { DataTable, type Column } from "./Table";
import { Empty, ErrorNote, FactList, Loading, Money, NotAllowed, Note, Tag, Time } from "./Status";

type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const ADMINS = "admins of the organisation and the owner of this Hub";

/** Reads one thing and fails alone: the answer, the error and a way to read again. */
function useRead<T>(read: () => Promise<T>, deps: unknown[]): { data: T | null; err: Err | null; again: () => void; set: (v: T) => void } {
  const [data, setData] = useState<T | null>(null), [err, setErr] = useState<Err | null>(null), [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    read().then((d) => { if (live) { setData(d); setErr(null); } }).catch((e: unknown) => { if (live) setErr(errOf(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, err, again: () => setN((x) => x + 1), set: setData };
}

/** What somebody who is no admin gets instead of these pages. */
export function NotAdmin({ who }: { who: WhoAmI | null }) {
  return <Empty icon="lock" title="These pages are for admins">{`Ask an admin of your organisation if you need them.${who?.role ? ` Your role here is ${who.role}.` : ""}`}</Empty>;
}
/** Why a part is not shown to this sign-in, and the command that does the same. */
function Refused({ what, err, cli, retry }: { what: string; err: Err; cli?: string; retry: () => void }) {
  const denied = err.status === 401 || err.status === 403 || err.status === 404 || err.code === "owner_no_org";
  return denied
    ? <NotAllowed>{accessText(what, ADMINS, err)}{cli ? ` On the Hub's machine: ${cli}` : ""}</NotAllowed>
    : <ErrorNote what={`${what[0]!.toUpperCase()}${what.slice(1)} could not be read.`} who="Try again, and tell the person who runs this Hub if it keeps failing." details={err.message} action={<Button onClick={retry}>Try again</Button>} />;
}
const orgPicker = (who: WhoAmI | null, orgs: readonly Tenant[], org: string | undefined, onChange: (id: string) => void): ReactNode =>
  who?.kind === "owner" && orgs.length > 1 ? <Select label="Organisation" value={org ?? orgs.find((o) => o.owner)?.id ?? ""} options={orgs.map((o) => ({ value: o.id, label: o.name }))} onChange={onChange} /> : null;
const useOrgs = (who: WhoAmI | null, may: boolean): Tenant[] => {
  const [orgs, setOrgs] = useState<Tenant[]>([]);
  useEffect(() => { if (may && who?.kind === "owner") getTenants().then((r) => setOrgs(r.orgs)).catch(() => undefined); }, [may, who]);
  return orgs;
};

// ---- People and limits ----
interface CapRow { scope: string; subject: string; usd: number; warn_pct: number; spent_usd: number | null; reached: boolean | null }
/** 80 percent of a cap or more, counted from the two measured numbers; nothing when either is missing or the cap is nothing. */
export function nearLimit(cap: { usd: number | null; spent_usd: number | null } | null | undefined): boolean {
  return !!cap && typeof cap.usd === "number" && typeof cap.spent_usd === "number" && cap.usd > 0 && cap.spent_usd / cap.usd >= 0.8;
}
const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const capOf = (m: Person, caps: readonly CapRow[]): CapRow | null => caps.find((c) => c.scope === "person" && (same(c.subject, m.user_id) || same(c.subject, m.email))) ?? null;
const leaveOf = (m: Person, grants: readonly Grant[], now = Date.now()): Grant[] => grants.filter((g) => !g.taken_back_at && Date.parse(g.until) > now && (same(g.given_by, m.user_id) || same(g.given_by, m.email) || same(g.given_by, m.name)));
const nameOf = (m: Person): string => m.name ?? m.user_id;
const cap$ = (v: number): string => `$${v.toFixed(2)}`;

function PersonPanel({ m, cap, each, leave, onClose, acts }: { m: Person; cap: CapRow | null; each: CapRow | null; leave: Grant[]; onClose: () => void; acts: PeopleActs }) {
  const [usd, setUsd] = useState(cap ? String(cap.usd) : ""), [ask, setAsk] = useState(false);
  const { busy, run } = useDo();
  const value = Number(usd), okValue = usd.trim() !== "" && Number.isFinite(value) && value >= 0;
  const kept = !givenRole(m.role);
  return (
    <SidePanel title={nameOf(m)} onClose={onClose} label={`${nameOf(m)}, role and limit`}>
      <FactList items={[["Person", m.user_id], ["Email", m.email && m.email !== m.user_id ? m.email : ""], ["Last seen", m.last_seen ? <Time at={m.last_seen} /> : ""], ["Spent this month", <Money key="s" usd={m.spent_usd} />]]} />
      {m.unpriced_runs > 0 ? <p className="lk-f2 lk-sm">{m.unpriced_runs} run{m.unpriced_runs === 1 ? "" : "s"} this month had no price, so the sum may be low.</p> : null}
      <section className="lk-sect"><h2>Role</h2>
        {kept ? <p className="lk-f2">{m.role}. A role like this is kept on the command line: <code>{ORG_CLI.members}</code></p>
          : <Select label={`Role of ${nameOf(m)}`} value={m.role} options={roleOptions} disabled={busy} onChange={(role) => void run(async () => { await acts.onRole(m.user_id, role); return `Now ${role}.`; })} />}
      </section>
      <section className="lk-sect"><h2>Monthly cap</h2>
        <p className="lk-f2">{cap ? `${cap$(cap.usd)} a month.` : each ? `${cap$(each.usd)} a month, the same for each person.` : "No cap is set."}{nearLimit(cap) ? " This person is near the limit." : ""}</p>
        <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (okValue && !busy) void run(async () => { await acts.onCap(m.user_id, value); return `Cap for ${nameOf(m)} is ${cap$(value)} a month.`; }); }}>
          <TextField label="Dollars a month" type="number" min="0" step="0.01" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} width="s" />
          <Button type="submit" kind="main" disabled={busy || !okValue}>Save</Button>
          {cap ? <Button disabled={busy} onClick={() => void run(async () => { await acts.onCap(m.user_id, null); setUsd(""); return "Cap removed."; })}>Remove cap</Button> : null}
        </form>
      </section>
      <section className="lk-sect"><h2>Leave given to goals</h2>
        {leave.length === 0 ? <p className="lk-f2">None.</p> : leave.map((g) => {
          const name = (g.goal_words ? goalTitle(g.goal_words) : `A goal in ${g.repos.join(", ") || "no repository"}`).replace(/\.$/, "");
          return <p key={g.id} className="lk-line"><span className="lk-grow lk-cut" title={g.goal}>{name}, {g.used} of {g.limit} used</span><Button small disabled={busy} aria-label={`Take back leave for ${name}`} onClick={() => void run(async () => { await acts.onTakeBack(g.id); return "Taken back."; })}>Take back</Button></p>;
        })}
      </section>
      <section className="lk-sect"><h2>Access</h2>
        {kept ? <p className="lk-f2">Kept on the command line.</p> : <div><Button kind="harm" onClick={() => setAsk(true)}>Remove {nameOf(m)}</Button></div>}
      </section>
      {ask ? <ConfirmDialog title={`Remove ${nameOf(m)}?`} say={`${nameOf(m)} loses access to this organisation. Their past work stays.`} verb="Remove" busy={busy} onClose={() => setAsk(false)} onConfirm={() => void run(async () => { await acts.onRemove(m.user_id); setAsk(false); onClose(); return `${nameOf(m)} is not in this organisation any more.`; })} /> : null}
    </SidePanel>
  );
}

export interface PeopleActs { onRole: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void>; onCap: (user: string, usd: number | null) => Promise<void>; onTakeBack: (id: string) => Promise<void> }

/** Invite: a role and, with a company sign-in, the name or email that comes in through it; without one, a link the server made and the person copies. */
function InviteDialog({ org, company, onClose, onDone }: { org: string | undefined; company: boolean | null; onClose: () => void; onDone: () => void }) {
  const [user, setUser] = useState(""), [role, setRoleOf] = useState("member"), [url, setUrl] = useState<string | null>(null);
  const { busy, run } = useDo();
  const go = (): void => void run(async () => {
    if (company) { const u = user.trim(); await setRole(org, u, role, true); onDone(); onClose(); return `${u} is ${role} now. They come in through the company sign-in, with this name.`; }
    const made = await makeInvite(org, role); setUrl(made.url); onDone(); return "The link is made. It works once.";
  });
  const copy = (): void => { try { void navigator.clipboard?.writeText(url ?? ""); } catch { /* the page has nothing to say about a refused clipboard */ } };
  return (
    <Dialog title="Invite" slim onClose={onClose} foot={url ? <Button kind="main" onClick={onClose}>Done</Button> : <><Button onClick={onClose}>Cancel</Button><Button kind="main" busy={busy} disabled={company ? !user.trim() : false} onClick={go}>{company ? "Invite" : "Make a link"}</Button></>}>
      {url ? (
        <>
          <p>Send this link to the person. It works once and ends on its own date. This Hub keeps only a hash, so it is not shown again.</p>
          <TextField label="Invite link" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          <Button icon="copy" onClick={copy}>Copy the link</Button>
        </>
      ) : (
        <>
          {company ? <TextField label="Name or email" value={user} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} placeholder="sam@example.com" help="They come in through the company sign-in, with this name." /> : <p className="lk-f2">This Hub has no company sign-in, so Loki makes a link for the person to open.</p>}
          <Select label="Role" value={role} options={roleOptions} onChange={setRoleOf} />
        </>
      )}
    </Dialog>
  );
}

const INVITE_WORD: Record<InviteRow["state"], string> = { open: "Waiting", used: "Used", "taken back": "Taken back", ended: "Ended" };
function Invites({ org, invites, again }: { org: string | undefined; invites: InviteRow[]; again: () => void }) {
  const { busy, run } = useDo();
  const cols: Column<InviteRow>[] = [
    { key: "role", label: "Role", w: 120, cell: (i) => i.role },
    { key: "by", label: "Made by", from: 1280, cell: (i) => i.invited_by },
    { key: "made", label: "Made", w: 110, cell: (i) => <Time at={i.created_at} /> },
    { key: "state", label: "State", w: 150, cell: (i) => <span className="lk-mark"><Icon id={i.state === "open" ? "clock" : i.state === "used" ? "check" : "closed"} tone={i.state === "used" ? "ok" : "f3"} />{INVITE_WORD[i.state]}{i.used_by ? <span className="lk-f3 lk-cut">{i.used_by}</span> : null}</span> },
    { key: "do", label: "", w: 120, num: true, cell: (i) => (i.state === "open" ? <Button small disabled={busy} aria-label={`Take back the ${i.role} invite`} onClick={() => void run(async () => { await takeBackInvite(org, i.id); again(); return "The link no longer works."; })}>Take back</Button> : null) },
  ];
  if (invites.length === 0) return null;
  return <section className="lk-sect" aria-label="Invites"><h2>Invites</h2><DataTable label="Invites" columns={cols} rows={invites} rowId={(i) => i.id} flush /></section>;
}

/** People and limits: who is in the organisation, their role, what they spent this month and their cap. The row opens a panel to change role and cap. */
export function PeopleLimits({ who, tick = 0 }: { who: WhoAmI | null; tick?: number }) {
  const route = useRoute(), org = route.query?.["org"], open = route.query?.["open"] ?? null, qs = org ? `?org=${encodeURIComponent(org)}` : "";
  const may = mayAdminister(who);
  const people = useRead(() => (may ? getPeople(org).then((r) => r.people) : Promise.resolve([] as Person[])), [may, org, tick]);
  const caps = useRead(() => (may ? get<{ caps: CapRow[] }>(`/v1/org/caps${qs}`).then((r) => r.caps).catch(() => [] as CapRow[]) : Promise.resolve([] as CapRow[])), [may, qs, tick]);
  const grants = useRead(() => (may ? listGrants().catch(() => [] as Grant[]) : Promise.resolve([] as Grant[])), [may, tick]);
  const invites = useRead(() => (may ? getInvites(org).then((r) => r.invites).catch(() => [] as InviteRow[]) : Promise.resolve([] as InviteRow[])), [may, org, tick]);
  const company = useRead(() => (may ? get<{ provider: unknown }>(`/v1/org/sign-in${qs}`).then((r) => !!r.provider).catch(() => null) : Promise.resolve(null)), [may, qs]);
  const orgs = useOrgs(who, may);
  const [inviting, setInviting] = useState(false), [find, setFind] = useState("");
  if (!may) return <NotAdmin who={who} />;
  const reload = (): void => { people.again(); caps.again(); grants.again(); invites.again(); };
  const rows = (people.data ?? []).filter((m) => !find.trim() || `${m.user_id} ${m.name ?? ""} ${m.email ?? ""} ${m.role}`.toLowerCase().includes(find.trim().toLowerCase()));
  const each = (caps.data ?? []).find((c) => c.scope === "person" && c.subject === "*") ?? null;
  const showSeen = (people.data ?? []).some((m) => m.last_seen);
  const acts: PeopleActs = {
    onRole: async (u, to) => { await setRole(org, u, to); reload(); },
    onRemove: async (u) => { await removeMember(org, u); reload(); },
    onCap: async (u, usd) => { await sendJson("PUT", `/v1/org/caps${qs}`, { scope: "person", subject: u, usd }); reload(); },
    onTakeBack: async (id) => { await takeBackGrant(id); reload(); },
  };
  const cols: Column<Person>[] = [
    { key: "who", label: "Person", cell: (m) => <span className="lk-line"><span className="lk-face" aria-hidden="true">{nameOf(m).slice(0, 1).toUpperCase()}</span><b className="lk-name lk-cut">{nameOf(m)}</b>{m.email && m.email !== nameOf(m) ? <span className="lk-f3 lk-cut">{m.email}</span> : null}</span> },
    { key: "role", label: "Role", w: 120, cell: (m) => m.role },
    { key: "spent", label: "Spent this month", w: 150, num: true, cell: (m) => <Money usd={m.spent_usd} missing="Not measured" /> },
    { key: "cap", label: "Monthly cap", w: 170, num: true, cell: (m) => { const c = capOf(m, caps.data ?? []), shown = c ?? each; return <span>{shown ? `${cap$(shown.usd)}${c ? "" : " each"}` : <span className="lk-f3">No cap</span>}{nearLimit(c) ? <> <Tag icon="alert" tone="warn">Near the limit</Tag></> : null}</span>; } },
    ...(showSeen ? [{ key: "seen", label: "Last seen", from: 1280 as const, w: 110, num: true, cell: (m: Person) => (m.last_seen ? <Time at={m.last_seen} /> : <span className="lk-f3">Never</span>) }] : []),
  ];
  const openRow = people.data?.find((m) => m.user_id === open) ?? null;
  const body = people.err ? <Refused what="the list of people" err={people.err} cli={ORG_CLI.members} retry={people.again} />
    : people.data === null ? <Loading what="Reading people, caps and leave" rows={4} />
    : <DataTable label="People and limits" columns={cols} rows={rows} rowId={(m) => m.user_id} openId={open} onPeek={(m) => setQuery({ org, open: m.user_id })} flush
        summary={(m) => ({ icon: "user", title: nameOf(m), facts: `${m.role} · ${m.spent_usd === null ? "not measured" : cap$(m.spent_usd)} this month`, right: <Icon id="right" /> })}
        empty={<Empty icon="user" title={find ? "Nobody matches" : "Nobody is in this organisation yet"} action={find ? <Button onClick={() => setFind("")}>Clear</Button> : <Button kind="main" onClick={() => setInviting(true)}>Invite the first person</Button>}>{find ? "Try fewer letters." : "Invite a person to give them a place here."}</Empty>} />;
  return (
    <>
      <PageHead title="People and limits" facts={people.data ? <span>{people.data.length} {people.data.length === 1 ? "person" : "people"}</span> : undefined}
        actions={<>{orgPicker(who, orgs, org, (id) => setQuery({ org: orgs.find((o) => o.id === id)?.owner ? null : id }))}<Button kind="main" icon="plus" onClick={() => setInviting(true)}>Invite</Button></>} />
      <p className="lk-f2">Who is in this organisation, what each person spent this month and what each may spend. Spent is counted from the runs of this month.</p>
      <div className="lk-bar"><span className="lk-local"><Icon id="search" /><input className="lk-in" type="search" placeholder="Search people" aria-label="Search people" value={find} onChange={(e) => setFind(e.target.value)} /></span></div>
      {body}
      {invites.data ? <Invites org={org} invites={invites.data} again={invites.again} /> : null}
      <PeopleNames who={who} />
      {inviting ? <InviteDialog org={org} company={company.data} onClose={() => setInviting(false)} onDone={reload} /> : null}
      {openRow ? <PersonPanel key={openRow.user_id} m={openRow} cap={capOf(openRow, caps.data ?? [])} each={each} leave={leaveOf(openRow, grants.data ?? [])} onClose={() => setQuery({ org, open: null })} acts={acts} /> : null}
    </>
  );
}

/** One switch, off by default: whether Montrics names the people behind the work. For an organisation admin only; the reason is one sentence beside it. */
export function PeopleNames({ who }: { who: WhoAmI | null }) {
  const [on, setOn] = useState<boolean | null>(null);
  const { busy, run } = useDo();
  useEffect(() => { let live = true; getMontrics({}).then((m) => { if (live) setOn(m.people_names); }).catch(() => { if (live) setOn(null); }); return () => { live = false; }; }, []);
  if (!mayAdminister(who)) return null;
  const flip = (to: boolean): void => void run(async () => { await setPeopleNames(to); setOn(to); return to ? "Montrics now shows people by name." : "Montrics now shows no names."; });
  return (
    <section className="lk-sect" aria-label="Privacy">
      <h2>Privacy</h2>
      <p className="lk-line"><Switch label="Show people by name on Montrics" checked={on === true} disabled={busy || on === null} onChange={flip} /><span>Show people by name on Montrics</span></p>
      <p className="lk-f2 lk-sm">Off by default, because a count of work per person can be read as a judgement of the person. Turn it on only if your organisation agrees to that.</p>
    </section>
  );
}

// ---- Access ----
/** Four parts with their content in view, each read alone: places Loki may reach, how long records are kept, organisations, keys for programs; the roles on top. */
export function Access({ who, tick = 0 }: { who: WhoAmI | null; tick?: number }) {
  const route = useRoute(), org = route.query?.["org"], may = mayAdminister(who), owner = who?.kind === "owner";
  const ends = useRead(() => (may ? getEndpoints(org).then((r) => r.endpoints) : Promise.resolve([] as AllowedEndpoint[])), [may, org, tick]);
  const keep = useRead(() => (may ? getRetention(org).then((r) => r.retention) : Promise.resolve(null as unknown as Retention)), [may, org, tick]);
  const tens = useRead(() => (may ? getTenants().then((r) => r.orgs) : Promise.resolve([] as Tenant[])), [may, tick]);
  const toks = useRead(() => (may ? getTokens(org).then((r) => r.tokens) : Promise.resolve([] as TokenRow[])), [may, org, tick]);
  const orgs = useOrgs(who, may);
  if (!may) return <NotAdmin who={who} />;
  const load = <T,>(r: { data: T | null; err: Err | null; again: () => void }, what: string, draw: (d: T) => ReactNode, cli?: string): ReactNode =>
    r.err ? <section className="lk-sect"><Refused what={what} err={r.err} cli={cli} retry={r.again} /></section> : r.data === null ? <section className="lk-sect"><Loading what={`Reading ${what}`} rows={2} /></section> : draw(r.data);
  return (
    <>
      <PageHead title="Access" facts={<span>{who?.kind === "owner" ? "Signed in as the owner of this Hub." : `Signed in as ${who?.actor ?? who?.kind}, role ${who?.role ?? "unknown"}.`}</span>}
        actions={orgPicker(who, orgs, org, (id) => setQuery({ org: orgs.find((o) => o.id === id)?.owner ? null : id }))} />
      <section className="lk-sect" aria-label="Roles"><h2>What each role may do</h2><RolesTable /></section>
      {load(ends, "the allowed endpoints", (d) => <Endpoints endpoints={d} onSet={async (host, allowed) => { ends.set((await setEndpoint(org, host, allowed)).endpoints); }} />)}
      {load(keep, "how long records are kept", (d) => <RetentionForm key={JSON.stringify(d)} retention={d} onSet={async (r) => { keep.set((await setRetention(org, r)).retention); }} />)}
      {load(tens, "the organisations", (d) => <Tenants tenants={d} onAdd={owner ? async (id, name) => { tens.set((await addTenant(id, name)).orgs); } : null} onRepo={owner ? async (id, repo) => { tens.set((await addTenantRepo(id, repo)).orgs); } : null} />)}
      {load(toks, "the keys for programs", (d) => <Tokens tokens={d} />, ORG_CLI.tokens)}
    </>
  );
}

// ---- Audit log ----
const AUDIT_KEYS = ["person", "action", "since", "run"] as const;
export function AuditLog({ who }: { who: WhoAmI | null }) {
  const route = useRoute(), org = route.query?.["org"], open = route.query?.["open"] ?? null, may = mayAdminister(who);
  const filter = Object.fromEntries(AUDIT_KEYS.map((k) => [k, route.query?.[k] ?? ""]).filter(([, v]) => v)) as AuditFilter, key = JSON.stringify(filter);
  const [page, setPage] = useState<AuditPage | null>(null), [err, setErr] = useState<Err | null>(null), [loading, setLoading] = useState(true), [n, setN] = useState(0);
  useEffect(() => {
    if (!may) return;
    let live = true;
    setLoading(true);
    const t = setTimeout(() => { getAuditRecords(JSON.parse(key) as AuditFilter, null, org).then((d) => { if (live) { setPage(d); setErr(null); setLoading(false); } }).catch((e: unknown) => { if (live) { setErr(errOf(e)); setLoading(false); } }); }, 250); // typing a run id asks once it rests
    return () => { live = false; clearTimeout(t); };
  }, [may, org, key, n]);
  const more = useCallback((): void => {
    const from = page?.next_cursor ?? null;
    setLoading(true);
    getAuditRecords(filter, from, org).then((x) => setPage((had) => (had && had.next_cursor === from ? { ...x, facets: had.facets, records: [...had.records, ...x.records] } : had))).catch((e: unknown) => setErr(errOf(e))).finally(() => setLoading(false));
  }, [page, key, org]); // eslint-disable-line react-hooks/exhaustive-deps
  const { run } = useDo();
  if (!may) return <NotAdmin who={who} />;
  const openRec: AuditRecord | null = open && page ? (page.records.find((r, i) => auditKey(r, i) === open) ?? null) : null;
  return (
    <>
      <PageHead title="Audit log" facts={<span>Who did what, to what, and from where.</span>} />
      {err && !page ? <Refused what="the audit list" err={err} retry={() => setN((x) => x + 1)} />
        : page === null ? <Loading what="Reading the audit list" rows={5} />
        : <Audit page={page} loading={loading} filter={filter} onFilter={(f) => setQuery({ ...f, org, open: null })} onMore={more} openId={open}
            onOpen={(r) => setQuery({ ...(filter as Record<string, string>), org, open: auditKey(r, page.records.indexOf(r)) })}
            onExport={async (f) => { await run(async () => { await downloadAudit(f, filter, org); return "Saved to your downloads."; }); }} />}
      {openRec ? (
        <SidePanel title={openRec.action ?? "A record"} onClose={() => setQuery({ ...(filter as Record<string, string>), org, open: null })} label="The open record">
          <FactList items={[["When", <Time key="t" at={openRec.ts} />], ["Who", openRec.actor ?? "Not recorded"], ["Did what", openRec.action ?? ""], ["To what", openRec.target ?? ""], ["Result", openRec.result ?? ""], ["Detail", openRec.detail ?? ""], ["Repository", openRec.repo ?? ""], ["Issue", openRec.issue ?? ""], ["Started from", openRec.started_by ?? ""], ["Session", openRec.session ?? ""], ["Set off by", openRec.trigger ?? ""], ["Signed in with", openRec.login_kind ?? ""], ["Runner", openRec.runner ?? ""], ["Provider", openRec.provider ?? ""], ["Model", openRec.model ?? ""], ["Loki", openRec.loki_version ?? ""], ["Pull request", openRec.pr_url ?? ""], ["Cost in dollars", openRec.cost_usd === null ? "" : String(openRec.cost_usd)]]} rail />
        </SidePanel>
      ) : null}
      {err && page ? <Note tone="bad" icon="alert">{err.message}</Note> : null}
    </>
  );
}
