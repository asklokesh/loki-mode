// The three Settings pages that belong to an organisation's admin: People and limits (a table, a row panel and the Invite dialog), Access (who may do what,
// the endpoints, how long records are kept, the organisations, the keys for programs) and the Audit log. Shown only when the server reports tenancy on and
// only to the Hub's owner or an admin; the server refuses everybody else as well. Each part loads and fails alone. The figures of the company are on Montrics.
// The parts of Access and of the audit are in Admin.tsx.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  addTenant, addTenantRepo, removeTenantRepo, downloadAudit, get, getAuditRecords, getInvites, getMontrics, getOpenGoalItems, handOverGoal, setItemPriority, type OwnGoalItem, getPeople, getRetention, getTenants, getTokens, HttpError, listGrants, makeInvite, removeMember, sendJson, setPeopleNames, setRetention, setRole, takeBackGrant, takeBackInvite,
  type AuditFilter, type AuditPage, type AuditRecord, type Grant, type InviteRow, type Person, type Retention, type Tenant, type TokenRow, type WhoAmI,
} from "../api";
import { amountText, accessText, goalTitle, mayAdminister, AT_HUB_STORE, ORG_CLI, safeHttpsHref } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { useFrame } from "./Shell";
import { draftFields, useDraft } from "../lib/started";
import { Audit, auditKey, CopyRow, givenRole, RetentionForm, RolesTable, roleOptions, Tenants, Tokens, useDo } from "./Admin";
import { Button, Checkbox, ConfirmDialog, Dialog, PageHead, Segmented, Select, SidePanel, Switch, TextArea, TextField, CopyButton } from "./Controls";
import { DataPlaces } from "./DataPlaces";
import { AccessStatement } from "./AccessStatement";
import { Icon } from "./Icon";
import { OrgReady } from "./OrgReady";
import { Playbooks } from "./Playbooks";
import { SavedEnvs } from "./SavedEnvs";
import { TeamPools } from "./TeamPools";
import { DataTable, type Column } from "./Table";
import { ageText, Empty, ErrorNote, FactList, Loading, Money, NotAllowed, Note, Time, Unread } from "./Status";
import { StateWord } from "./LabelWord";

export type Err = { status: number; code?: string; message?: string };
export const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const ADMINS = "admins of the organisation and the owner of this Hub";

/** Reads one thing and fails alone: the answer, the error and a way to read again. An answer is shown only for the scope (the organisation) it was read for. */
export function useRead<T>(read: () => Promise<T>, deps: unknown[], scope = ""): { data: T | null; err: Err | null; again: () => void; set: (v: T) => void } {
  const [got, setGot] = useState<{ scope: string; data: T | null; err: Err | null }>({ scope, data: null, err: null }), [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    read().then((d) => { if (live) setGot({ scope, data: d, err: null }); }).catch((e: unknown) => { if (live) setGot((was) => ({ scope, data: was.scope === scope ? was.data : null, err: errOf(e) })); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n, scope]);
  const here = got.scope === scope ? got : null;
  return { data: here?.data ?? null, err: here?.err ?? null, again: () => setN((x) => x + 1), set: (v) => setGot((was) => (was.scope === scope ? { scope, data: v, err: null } : was)) };
}

/** What somebody who is no admin gets instead of these pages. */
export function NotAdmin({ who }: { who: WhoAmI | null }) {
  return <Empty icon="lock" title="These pages are for admins">{`Ask an admin of your organisation if you need them.${who?.role ? ` Your role here is ${who.role}.` : ""}`}</Empty>;
}
/** Why a part is not shown to this sign-in, and the command that does the same. */
export function Refused({ what, err, cli, retry }: { what: string; err: Err; cli?: string; retry: () => void }) {
  const denied = err.status === 401 || err.status === 403 || err.status === 404 || err.code === "owner_no_org";
  return denied
    ? <NotAllowed>{accessText(what, ADMINS, err)}{cli ? ` Run this ${AT_HUB_STORE}: ${cli}` : ""}</NotAllowed>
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
interface Reserved { run_id: string; person: string | null; repo: string | null; usd: number }
/** Money a run holds back from the caps before it reports. Releasing frees the hold only: the run may go on. */
export function SetAside({ rows, onRelease }: { rows: Reserved[]; onRelease: (run: string) => Promise<void> }) {
  const [ask, setAsk] = useState<Reserved | null>(null);
  const { busy, run } = useDo();
  if (!rows.length) return null;
  return (
    <section className="lk-sect" aria-label="Set aside for runs">
      <h2>Set aside for runs</h2>
      <ul className="lk-left">{rows.map((r) => <li key={r.run_id}>
        <div className="lk-long">{cap$(r.usd)} for run <code>{r.run_id}</code>{[r.person, r.repo].filter(Boolean).map((v) => `, ${v}`).join("")}</div>
        <Button small aria-label={`Release the money set aside for run ${r.run_id}`} disabled={busy} onClick={() => setAsk(r)}>Release</Button>
      </li>)}</ul>
      {ask ? <ConfirmDialog title={`Release ${cap$(ask.usd)}?`} say={`The run ${ask.run_id} may still be spending. Releasing stops holding this money back from the limits, and the cost the run reports stays counted.`} verb="Release" busy={busy} onClose={() => setAsk(null)}
        onConfirm={() => void run(async () => { await onRelease(ask.run_id); return "Released."; }).then(() => setAsk(null))} /> : null}
    </section>
  );
}
interface CapRow { scope: string; subject: string; usd: number; warn_pct: number; spent_usd: number | null; reached: boolean | null; unpriced_runs?: number | null; set_by?: string; set_at?: string }
/** Where a person stands against the cap that holds them: the server's reached, else their spend against it; "near" from the cap's own warn_pct. */
export function capState(cap: CapRow | null, spent: number | null): "reached" | "near" | null {
  if (!cap) return null;
  const s = cap.spent_usd ?? spent;
  if (cap.reached ?? (s !== null && s >= cap.usd)) return "reached";
  return s !== null && cap.usd > 0 && (s / cap.usd) * 100 >= cap.warn_pct ? "near" : null;
}
const spentText = (usd: number, unpriced: number | null | undefined): string => `${unpriced && unpriced > 0 ? "at least " : ""}${cap$(usd)}`;
/** "2026-12" as "December 2026 (UTC)". */
const monthWords = (m: string | undefined): string => (m && /^\d{4}-\d\d$/.test(m) ? `${new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })} (UTC)` : "this month (UTC)");
const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const capOf = (m: Person, caps: readonly CapRow[]): CapRow | null => caps.find((c) => c.scope === "person" && (same(c.subject, m.user_id) || same(c.subject, m.email))) ?? null;
const leaveOf = (m: Person, grants: readonly Grant[], now = Date.now()): Grant[] => grants.filter((g) => !g.taken_back_at && Date.parse(g.until) > now && (same(g.given_by, m.user_id) || same(g.given_by, m.email) || same(g.given_by, m.name)));
/** The tightest cap that holds this person, as the server weighs it (db/caps.ts capsFor): their own under any of their names, and the one for each
 *  person unless they have one under their id. */
function heldCap(m: Person, caps: readonly CapRow[], each: CapRow | null): CapRow | null {
  const own = caps.filter((c) => c.scope === "person" && c.subject !== "*" && (same(c.subject, m.user_id) || same(c.subject, m.email)));
  const all = each && !own.some((c) => same(c.subject, m.user_id)) ? [...own, each] : own;
  return all.reduce<CapRow | null>((least, c) => (!least || c.usd < least.usd ? c : least), null);
}
const nameOf = (m: Person): string => m.name ?? m.user_id;
const cap$ = (v: number): string => amountText(v);

/** What "Sign out everywhere" ends for one person (db/people.ts endSessions), from the organisation's keys answer, less the ones already past. */
function SignInList({ user, qs }: { user: string; qs: string }) {
  const read = useRead(() => getTokens(new URLSearchParams(qs).get("org") ?? undefined).then((r) => r.tokens), [user, qs]);
  if (read.err) return <p className="lk-f2">Their sign-ins could not be read. <Button small onClick={read.again}>Try again</Button></p>;
  if (!read.data) return <p className="lk-f2">Reading sign-ins.</p>;
  const rows = read.data.filter((t) => t.user_id === user && /^(signin|computer)-/.test(t.name) && !t.revoked_at && !(t.expires_at && Date.parse(t.expires_at) <= Date.now()));
  if (!rows.length) return <p className="lk-f2">No sign-in is open.</p>;
  return <ul className="lk-left" aria-label="Open sign-ins">{rows.map((t) => <li key={t.id}><div className="lk-long">{t.name.startsWith("computer-") ? "Connected computer" : "Sign-in"}, made <Time at={t.created_at} />, {t.last_used_at ? <>last used <Time at={t.last_used_at} /></> : "never used"}</div></li>)}</ul>;
}
/** The sign-ins of one person: end every one of them at once and, where the company has no sign-in, make one link that signs them in once. The link is shown only here, once. */
export function SignInsPart({ user, name, company, qs = "" }: { user: string; name: string; company: boolean | null; qs?: string }) {
  const { busy, run } = useDo();
  const [link, setLink] = useState<{ url: string; ends_at: string } | null>(null), [ask, setAsk] = useState(false), [ended, setEnded] = useState(0);
  const path = `/v1/org/members/${encodeURIComponent(user)}`;
  return (
    <section className="lk-sect" aria-label="Sign-ins"><h2>Sign-ins</h2>
      <p className="lk-f2">{company === null ? `How ${name} signs in is not read.` : company ? `${name} signs in through the company sign-in.` : `${name} signs in with an invite link.`}</p>
      <SignInList key={ended} user={user} qs={qs} />
      <div className="lk-acts">
        <Button disabled={busy} onClick={() => setAsk(true)}>Sign out everywhere</Button>
        {company === false ? <Button disabled={busy} onClick={() => void run(async () => { const r = await sendJson<{ url: string; ends_at: string }>("POST", `${path}/link${qs}`, {}); setLink(r); return "The link is made. It works once."; })}>Make a sign-in link</Button> : null}
      </div>
      {link ? <><CopyRow label="Sign-in link" text={link.url} /><p className="lk-f2 lk-sm">It works once and ends <Time at={link.ends_at} ago={false} />. It is not shown again.</p></> : null}
      {ask ? <ConfirmDialog title={`Sign ${name} out everywhere?`} say={`Every browser and computer where ${name} is signed in stops working now. ${name} can sign in again.`} verb="Sign out" busy={busy} onClose={() => setAsk(false)} onConfirm={() => void run(async () => { await sendJson("DELETE", `${path}/sessions${qs}`, {}); setAsk(false); setEnded((n) => n + 1); return `${name} is signed out everywhere.`; })} /> : null}
    </section>
  );
}

interface Hold { teams: string[]; named: string[]; repos: string[]; waiting: string[] }
interface TeamRow { id: string; name: string; provisioned: number }
/** Which teams and repositories a person is held to. A provisioned team's line is read only; its hold is sent back as it was. */
function HeldPart({ m, org, teams, onHold }: { m: Person & { held_to?: Hold | null }; org: string; teams: TeamRow[]; onHold: PeopleActs["onHold"] }) {
  const held = m.held_to ?? null, name = nameOf(m);
  const [on, setOn] = useState<string[]>(held?.teams ?? []), [repos, setRepos] = useState((held?.named ?? []).join("\n"));
  const [widen, setWiden] = useState(false);
  // the hold as read when the panel opened; a save names it, so one changed since is not overwritten
  const [base, setBase] = useState({ teams: held?.teams ?? [], repos: held?.named ?? [] }), [moved, setMoved] = useState<{ teams: string[]; repos: string[] } | null>(null);
  const { busy, run } = useDo();
  if (m.role === "owner") return <p className="lk-f2">{`${m.user_id} is an owner of ${org}; give another role first`}</p>;
  const toTeams = on.filter((t) => teams.some((x) => x.id === t)), toRepos = repos.split("\n").map((r) => r.trim()).filter(Boolean);
  // an empty hold gives the whole organisation, also when the last team of the hold is gone, so a held person gets it only on a second press
  const widens = (held !== null || base.teams.length + base.repos.length > 0) && toTeams.length + toRepos.length === 0;
  const save = (): void => void run(async () => {
    try {
      const now = await onHold(m.user_id, toTeams, toRepos, base);
      setBase(now ? { teams: now.teams, repos: now.named } : { teams: toTeams, repos: toRepos.map((r) => r.toLowerCase()) });
      setMoved(null);
    } catch (e) {
      const now = e instanceof HttpError && e.body?.["code"] === "changed" ? e.body["current"] as { teams: string[]; repos: string[] } : null;
      if (now) { setBase(now); setMoved(now); setWiden(false); }
      throw e;
    }
    setWiden(false);
    return "Saved.";
  });
  return (<>
    <form className="lk-blocks" onSubmit={(e) => {
      e.preventDefault();
      if (busy) return;
      if (widens) setWiden(true);
      else save();
    }}>
      {held && held.repos?.length === 0 ? <p className="lk-f2">{`${name} is held to teams or repositories that give nothing now, so ${name} sees no repository.`}</p> : null}
      {teams.filter((t) => !t.provisioned).map((t) => <p key={t.id}><Checkbox label={`Held to team ${t.name}`} checked={on.includes(t.id)} disabled={busy} onChange={(v) => setOn((was) => (v ? [...was, t.id] : was.filter((x) => x !== t.id)))} /></p>)}
      {teams.filter((t) => t.provisioned).map((t) => <p key={t.id} className="lk-f2">{`${t.name}: kept by your identity provider. ${name} ${held?.teams.includes(t.id) && held.waiting?.includes(t.id) ? "is not in it, so it gives no repository." : held?.teams.includes(t.id) ? "is in it." : "is not held to it."}`}</p>)}
      <TextArea label="Repositories, one owner/name on each line" value={repos} onChange={(e) => setRepos(e.target.value)} />
      {moved ? <div role="status"><Note tone="warn" icon="alert">{`This changed since you opened it. Now held to teams: ${moved.teams.map((t) => teams.find((x) => x.id === t)?.name ?? t).join(", ") || "none"}; repositories: ${moved.repos.join(", ") || "none"}. Your choice is kept. Save again to replace it.`}</Note></div> : null}
      <div><Button type="submit" kind="main" disabled={busy}>Save</Button></div>
      <p className="lk-f2">No team and no repository: the whole organisation, as the role says.</p>
    </form>
    {widen ? <ConfirmDialog title={`Give ${name} the whole organisation?`} say={`No team and no repository is left here, so ${name} would reach every repository of ${org}, as the role says.`} verb="Give the whole organisation" busy={busy} onClose={() => setWiden(false)} onConfirm={save} /> : null}
  </>);
}

export function PersonPanel({ month, m, cap, each, leave, onClose, acts, company, qs, caps = [], org = "", teams = [], capUnread = false, leaveUnread = false, handTo }: { /** every cap row, so the panel and the table judge the same ones */ caps?: CapRow[]; /** the people a goal may go to; absent: another organisation, whose queue this page does not read */ handTo?: Person[]; capUnread?: boolean; leaveUnread?: boolean; org?: string; teams?: TeamRow[]; month?: string; m: Person; cap: CapRow | null; each: CapRow | null; leave: Grant[]; onClose: () => void; acts: PeopleActs; company: boolean | null; qs: string }) {
  const [usd, setUsd] = useState(cap ? String(cap.usd) : ""), [ask, setAsk] = useState(false);
  const { busy, run } = useDo();
  const value = Number(usd), okValue = usd.trim() !== "" && Number.isFinite(value) && value >= 0;
  const kept = !givenRole(m.role);
  const state = capState(heldCap(m, [...caps, ...[cap, each].filter((c): c is CapRow => c !== null)], each), m.spent_usd);
  return (
    <SidePanel held title={nameOf(m)} onClose={onClose} label={`${nameOf(m)}, role and limit`}>
      <FactList items={[["Person", m.user_id], ["Email", m.email && m.email !== m.user_id ? m.email : ""], ["Last seen", m.last_seen ? <Time at={m.last_seen} /> : ""], [`Spent, ${monthWords(month)}`, m.spent_usd !== null && m.unpriced_runs > 0 ? spentText(m.spent_usd, m.unpriced_runs) : <Money key="s" usd={m.spent_usd} />]]} />
      {m.unpriced_runs > 0 ? <p className="lk-f2 lk-sm">{m.unpriced_runs} run{m.unpriced_runs === 1 ? "" : "s"} this month had no price, so the sum may be low.</p> : null}
      <section className="lk-sect"><h2>Role</h2>
        {kept ? <p className="lk-f2">{m.role}. A role like this is kept on the command line. Run this {AT_HUB_STORE}: <code>{ORG_CLI.members}</code></p>
          : <Select label={`Role of ${nameOf(m)}`} value={m.role} options={roleOptions} disabled={busy} onChange={(role) => void run(async () => { await acts.onRole(m.user_id, role); return `Now ${role}.`; })} />}
      </section>
      <section className="lk-sect"><h2>Monthly cap</h2>
        <p className="lk-f2">{cap ? `${cap$(cap.usd)} a month.` : each ? `${cap$(each.usd)} a month, the same for each person.` : capUnread ? "The cap is not read, so it is unknown." : "No cap is set."}{state === "reached" ? " Reached." : state === "near" ? " This person is near the limit." : ""}</p>
        <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (okValue && !busy) void run(async () => { await acts.onCap(m.user_id, value); return `Cap for ${nameOf(m)} is ${cap$(value)} a month.`; }); }}>
          <TextField kind="number" label="Dollars a month" type="number" min="0" step="0.01" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} width="s" />
          <Button type="submit" kind="main" disabled={busy || !okValue}>Save</Button>
          {cap ? <Button disabled={busy} onClick={() => void run(async () => { await acts.onCap(m.user_id, null); setUsd(""); return "Cap removed."; })}>Remove cap</Button> : null}
        </form>
      </section>
      <section className="lk-sect"><h2>Leave given</h2>
        {leave.length === 0 ? <p className="lk-f2">{leaveUnread ? "Leave is not read, so it is unknown." : "None."}</p> : leave.map((g) => {
          const host = g.actions.includes("host.reach") ? g.targets[0] : undefined; // a host allowed for a repository is for no goal and is never counted
          const name = host ? `${host} for every run of ${g.repos.join(", ")}, until ${g.until.slice(0, 10)}` : (g.goal_words ? goalTitle(g.goal_words) : `A goal in ${g.repos.join(", ") || "no repository"}`).replace(/\.$/, "");
          return <p key={g.id} className="lk-line"><span className="lk-grow lk-cut">{name}{host ? "" : `, ${g.used} of ${g.limit} used`}</span><Button small disabled={busy} aria-label={`Take back leave for ${name}`} onClick={() => void run(async () => { await acts.onTakeBack(g.id); return "Taken back."; })}>Take back</Button></p>;
        })}
      </section>
      {handTo ? <PersonGoals user={m.user_id} name={nameOf(m)} others={handTo.filter((p) => p.user_id && p.user_id !== m.user_id)} /> : null}
      <SignInsPart user={m.user_id} name={nameOf(m)} company={company} qs={qs} />
      <section className="lk-sect"><h2>Teams and repositories</h2>
        <HeldPart m={m} org={org} teams={teams} onHold={acts.onHold} />
      </section>
      <section className="lk-sect"><h2>Access</h2>
        {kept ? <p className="lk-f2">Kept on the command line.</p> : <div><Button kind="harm" onClick={() => setAsk(true)}>Remove {nameOf(m)}</Button></div>}
      </section>
      {ask ? <ConfirmDialog title={`Remove ${nameOf(m)}?`} say={`${nameOf(m)} loses access to this organisation. Work they asked for or are running that has not finished is cancelled, and what cannot be cancelled is held for a person to check. Their past work stays.`} verb="Remove" busy={busy} onClose={() => setAsk(false)} onConfirm={() => void run(async () => { await acts.onRemove(m.user_id); setAsk(false); onClose(); return `${nameOf(m)} is not in this organisation any more.`; })} /> : null}
    </SidePanel>
  );
}

export interface PeopleActs { onRole: (user: string, role: string) => Promise<void>; onRemove: (user: string) => Promise<void>; onCap: (user: string, usd: number | null) => Promise<void>; onTakeBack: (id: string) => Promise<void>; onHold: (user: string, teams: string[], repos: string[], expected?: { teams: string[]; repos: string[] }) => Promise<Hold | null | undefined | void> }

// the page is not told whether the organisation is provisioned, so the condition is said (db/people.ts signIn refuses a hand-added person there)
const NEEDS_PROVIDER = " Where your identity provider adds people here, they are refused until it gives them access too.";
/** Invite: a role and, with a company sign-in, the name or email that comes in through it; without one, a link the server made and the person copies. */
export function InviteDialog({ org, company, onClose, onDone }: { org: string | undefined; company: boolean | null; onClose: () => void; onDone: () => void }) {
  const [user, setUser] = useDraft(`invite.${org ?? ""}`), [role, setRoleOf] = useState("member"), [url, setUrl] = useState<string | null>(null), [here, setHere] = useState(false);
  const close = (): void => { setUser(""); onClose(); };
  const { busy, run } = useDo();
  const go = (): void => void run(async () => {
    if (company) { const u = user.trim(); await setRole(org, u, role, true); onDone(); close(); return `${u} is ${role} now. They come in through the company sign-in, with this name.${NEEDS_PROVIDER}`; }
    const made = await makeInvite(org, role); setUrl(made.url); setHere(made.only_here === true); onDone(); return "The link is made. It works once.";
  });
  return (
    <Dialog title="Invite" slim onClose={close} foot={url ? <Button kind="main" onClick={close}>Done</Button> : <><Button onClick={close}>Cancel</Button><Button kind="main" busy={busy} disabled={company === null || (company && !user.trim())} onClick={go}>{company ? "Invite" : "Make a link"}</Button></>}>
      {url ? (
        <>
          <p>Send this link to the person. It works once and ends on its own date. This Hub keeps only a hash, so it is not shown again.</p>
          <TextField kind="url" label="Invite link" autoFocus readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          {here ? <Note tone="warn" icon="alert">Only this computer can open this link now. Let people on your network open this Hub first (Settings, This Hub), then make a new link.</Note> : null}
          <CopyButton text={url} label="Copy the link" />
        </>
      ) : (
        <>
          {company ? <TextField kind="code" label="Name or email" value={user} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} placeholder="sam@example.com" help={`They come in through the company sign-in, with this name.${NEEDS_PROVIDER}`} /> : <p className="lk-f2">{company === null ? "How people sign in here is not read, so nobody can be invited yet." : "This Hub has no company sign-in, so Loki makes a link for the person to open."}</p>}
          <div className="lk-field"><span className="lk-label">Role</span><Select label="Role" value={role} options={roleOptions} onChange={setRoleOf} /></div>
        </>
      )}
    </Dialog>
  );
}

const INVITE_WORD: Record<InviteRow["state"], string> = { open: "Waiting", used: "Used", "taken back": "Taken back", ended: "Ended" };
function Invites({ org, invites, again }: { org: string | undefined; invites: InviteRow[]; again: () => void }) {
  const { busy, run } = useDo();
  const takeBack = (i: InviteRow): ReactNode => (i.state === "open" ? <Button small disabled={busy} aria-label={`Take back the ${i.role} invite`} onClick={() => void run(async () => { await takeBackInvite(org, i.id); again(); return "The link no longer works."; })}>Take back</Button> : null);
  const cols: Column<InviteRow>[] = [
    { key: "role", label: "Role", w: 120, cell: (i) => i.role },
    { key: "by", label: "Made by", from: 1280, cell: (i) => i.invited_by },
    { key: "made", label: "Made", w: 110, cell: (i) => <Time at={i.created_at} /> },
    { key: "ends", label: "Ends", w: 110, cell: (i) => (i.state === "open" ? <Time at={i.expires_at} ago={false} /> : null) },
    { key: "state", label: "State", w: 150, cell: (i) => <span className="lk-line"><StateWord word={INVITE_WORD[i.state]} weight={i.state === "open" || i.state === "used" ? undefined : "quiet"} />{i.used_by ? <span className="lk-f3 lk-cut">{i.used_by}</span> : null}</span> },
    { key: "do", label: "", w: 120, num: true, cell: takeBack },
  ];
  if (invites.length === 0) return null;
  return <section className="lk-sect" aria-label="Invites"><h2>Invites</h2><DataTable label="Invites" columns={cols} rows={invites} rowId={(i) => i.id} flush
    summary={(i) => ({ title: i.role, facts: `${INVITE_WORD[i.state]}${i.used_by ? `, ${i.used_by}` : ""}${i.state === "open" ? `, ends ${ageText(i.expires_at, undefined, false)}` : ""}`, right: takeBack(i) })} /></section>;
}

type Unmatched = { spent_usd: number; unpriced_runs: number };

/** One person's open goals: which goes first, and who takes one over. The new person starts it and approves it again. */
function PersonGoals({ user, name, others }: { user: string; name: string; others: Person[] }) {
  const read = useRead(getOpenGoalItems, [user], user), { busy, run } = useDo();
  const rows = read.data?.items.filter((i) => i.request?.by === user) ?? [];
  if (read.data && !rows.length && !read.data.next_cursor) return null;
  return (
    <section className="lk-sect" aria-label="Open goals"><h2>Open goals</h2>
      {read.err ? <p className="lk-f2">Open goals could not be read. <Button small onClick={read.again}>Try again</Button></p> : !read.data ? <p className="lk-f2">Reading open goals.</p> : null}
      {rows.map((i) => <PersonGoal key={i.id} item={i} name={name} others={others} busy={busy}
        onPriority={(n) => void run(async () => { await setItemPriority(i.id, n); read.again(); return `Priority ${n} saved.`; })}
        onHandOver={(to, reason) => void run(async () => { await handOverGoal(i.id, to, reason); read.again(); return "Handed over. The new person starts the goal and approves it again."; })} />)}
      {read.data?.next_cursor ? <p className="lk-f3 lk-sm">Only the newest open requests were checked.</p> : null}
    </section>
  );
}
export function PersonGoal({ item, name, others, busy, onPriority, onHandOver }: { item: OwnGoalItem; name: string; others: Person[]; busy: boolean; onPriority: (n: number) => void; onHandOver: (to: string, reason: string) => void }) {
  const [priority, setPriority] = useState(String(item.priority ?? 0)), [to, setTo] = useState<string | null>(null), [reason, setReason] = useState(""), [ask, setAsk] = useState(false);
  const where = (item.repo ?? item.id).replace(/^github\.com\//, ""), brief = typeof item.request?.brief === "string" ? item.request.brief.trim().split("\n")[0]! : "", n = Number(priority), ok = priority.trim() !== "" && Number.isInteger(n) && n >= -100 && n <= 100;
  const next = others.find((p) => p.user_id === to), what = brief ? `${where}: ${brief.length > 60 ? `${brief.slice(0, 60)}...` : brief}` : where;
  return (
    <div className="lk-field" role="group" aria-label={what}>
      <p className="lk-long"><b>{where}</b>, {item.state}, updated <Time at={item.updated_at} /></p>
      {brief ? <p className="lk-long lk-f2">{brief}</p> : null}
      <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (ok && !busy) onPriority(n); }}>
        <TextField kind="number" label="Priority, -100 to 100, higher first" type="number" min="-100" max="100" step="1" value={priority} onChange={(e) => setPriority(e.target.value)} width="s" />
        <Button type="submit" disabled={busy || !ok}>Save priority</Button>
      </form>
      <Select label={`Hand ${what} to`} value={to} options={others.map((p) => ({ value: p.user_id!, label: nameOf(p) }))} disabled={busy} onChange={setTo} />
      <TextField label="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div><Button disabled={busy || !next} onClick={() => setAsk(true)}>Hand over</Button></div>
      {ask && next ? <ConfirmDialog title={`Hand ${what} to ${nameOf(next)}?`} say={`This request by ${name} is cancelled. ${nameOf(next)} starts the goal and approves it again.`} verb="Hand over" busy={busy} onClose={() => setAsk(false)} onConfirm={() => { setAsk(false); onHandOver(next.user_id!, reason.trim()); }} /> : null}
    </div>
  );
}

/** The caps on projects and repositories, which no person's row shows. */
function ProjectCaps({ caps, month }: { caps: CapRow[]; month: string | undefined }) {
  const rows = caps.filter((c) => c.scope === "project");
  if (!rows.length) return null;
  const subject = (c: CapRow): string => (c.subject === "*" ? "Each repository" : c.subject);
  const spent = (c: CapRow): string => (typeof c.spent_usd === "number" ? spentText(c.spent_usd, c.unpriced_runs) : "Counted per repository");
  const reached = (c: CapRow): string => (c.reached === true ? "Reached" : c.reached === false ? "No" : "Per repository");
  const cols: Column<CapRow>[] = [
    { key: "subject", label: "Project or repository", cell: (c) => <span className="lk-long">{subject(c)}</span> },
    { key: "cap", label: "Monthly cap", w: 120, num: true, cell: (c) => cap$(c.usd) },
    { key: "spent", label: "Spent", w: 170, num: true, cell: spent },
    { key: "unpriced", label: "Unpriced runs", from: 1280, w: 110, num: true, cell: (c) => c.unpriced_runs ?? "" },
    { key: "reached", label: "Reached", w: 130, cell: (c) => reached(c) },
    { key: "by", label: "Set by", from: 1280, cell: (c) => c.set_by ?? "" },
    { key: "at", label: "When", from: 1280, w: 110, cell: (c) => <Time at={c.set_at} /> },
  ];
  const title = `Project and repository caps, ${monthWords(month)}`;
  return <section className="lk-sect" aria-label={title}><h2>{title}</h2><DataTable label={title} columns={cols} rows={rows} rowId={(c) => c.subject} flush
    summary={(c) => ({ title: subject(c), facts: `${spent(c)} of ${cap$(c.usd)}${c.unpriced_runs ? `, ${c.unpriced_runs} unpriced` : ""}${c.set_by ? `, set by ${c.set_by}` : ""}`, right: reached(c) })} /></section>;
}

/** People and limits: who is in the organisation, their role, what they spent this month and their cap. The row opens a panel to change role and cap. */
export function PeopleLimits({ who, tick = 0 }: { who: WhoAmI | null; tick?: number }) {
  useFrame({ ownMain: true });
  const route = useRoute(), org = route.query?.["org"], open = route.query?.["open"] ?? null, qs = org ? `?org=${encodeURIComponent(org)}` : "";
  const may = mayAdminister(who);
  const scope = org ?? "";
  // said after the person has left the table, so it lives here and not in their panel
  const [remains, setRemains] = useState<{ of: string; lines: string[] } | null>(null);
  const people = useRead(() => (may ? getPeople(org) : Promise.resolve({ org: "", month: "", people: [] as Person[] })), [may, org, tick], scope);
  const held = people.data as { org: string; month: string; people: Person[]; teams?: TeamRow[]; unmatched?: Unmatched } | null, folk = held?.people ?? null;
  // a failed read stays unknown: it is never drawn as no cap, no leave or no invite
  const caps = useRead(() => (may ? get<{ caps: CapRow[]; reserved?: Reserved[] }>(`/v1/org/caps${qs}`) : Promise.resolve({ caps: [] as CapRow[], reserved: [] as Reserved[] })), [may, qs, tick], scope);
  const capRows = caps.data?.caps ?? null;
  const grants = useRead(() => (may ? listGrants() : Promise.resolve([] as Grant[])), [may, tick]);
  const invites = useRead(() => (may ? getInvites(org).then((r) => r.invites) : Promise.resolve([] as InviteRow[])), [may, org, tick], scope);
  const company = useRead(() => (may ? get<{ provider: unknown; enabled?: boolean }>(`/v1/org/sign-in${qs}`).then((r) => (r.enabled ?? !!r.provider)).catch(() => null) : Promise.resolve(null)), [may, qs], scope);
  const orgs = useOrgs(who, may);
  const [inviting, setInviting] = useState(false), [find, setFind] = useState("");
  if (!may) return <NotAdmin who={who} />;
  const reload = (): void => { people.again(); caps.again(); grants.again(); invites.again(); };
  const rows = (folk ?? []).filter((m) => !find.trim() || `${m.user_id} ${m.name ?? ""} ${m.email ?? ""} ${m.role}`.toLowerCase().includes(find.trim().toLowerCase()));
  const each = (capRows ?? []).find((c) => c.scope === "person" && c.subject === "*") ?? null;
  const showSeen = (folk ?? []).some((m) => m.last_seen);
  // what no member's name matches is its own row, so the column adds up to what Montrics says for the month
  const nobody = held?.unmatched && (held.unmatched.spent_usd > 0 || held.unmatched.unpriced_runs > 0) && !find.trim()
    ? [{ user_id: "", name: "Not matched to a person", email: null, role: "", last_seen: null, ...held.unmatched } as Person] : [];
  const acts: PeopleActs = {
    onRole: async (u, to) => { await setRole(org, u, to); reload(); },
    onRemove: async (u) => { const r = await removeMember(org, u); setRemains({ of: scope, lines: r.remains ?? [] }); reload(); },
    onCap: async (u, usd) => { await sendJson("PUT", `/v1/org/caps${qs}`, { scope: "person", subject: u, usd }); reload(); },
    onTakeBack: async (id) => { await takeBackGrant(id); reload(); },
    onHold: async (u, teams, repos, expected) => {
      try { return (await sendJson<{ held_to?: Hold | null }>("PUT", `/v1/org/members/${encodeURIComponent(u)}/scope${qs}`, { teams, repos, expected })).held_to; } finally { reload(); }
    },
  };
  const cols: Column<Person>[] = [
    { key: "who", label: "Person", cell: (m) => <span className="lk-line"><span className="lk-face" aria-hidden="true">{nameOf(m).slice(0, 1).toUpperCase()}</span>{m.user_id ? <button type="button" className="lk-name lk-cut" onClick={() => setQuery({ org, open: m.user_id })}>{nameOf(m)}</button> : <b className="lk-name lk-cut">{nameOf(m)}</b>}{m.email && m.email !== nameOf(m) ? <span className="lk-f3 lk-cut">{m.email}</span> : null}</span> },
    { key: "role", label: "Role", w: 120, cell: (m) => m.role },
    { key: "spent", label: `Spent, ${monthWords(held?.month)}`, w: 190, num: true, cell: (m) => (m.spent_usd !== null && m.unpriced_runs > 0 ? spentText(m.spent_usd, m.unpriced_runs) : <Money usd={m.spent_usd} missing="Not measured" />) },
    { key: "cap", label: "Monthly cap", w: 170, num: true, cell: (m) => { if (!m.user_id) return null; const c = capOf(m, capRows ?? []), shown = c ?? each; const state = capState(heldCap(m, capRows ?? [], each), m.spent_usd); return <span>{!caps.data ? <span className="lk-f3">{caps.err ? "Not read" : "Reading"}</span> : shown ? `${cap$(shown.usd)}${c ? "" : " each"}` : <span className="lk-f3">No cap</span>}{state ? <> <b>{state === "reached" ? "Reached" : "Near the limit"}</b></> : null}</span>; } },
    ...(showSeen ? [{ key: "seen", label: "Last seen", from: 1280 as const, w: 110, num: true, cell: (m: Person) => (!m.user_id ? null : m.last_seen ? <Time at={m.last_seen} /> : <span className="lk-f3">Never</span>) }] : []),
  ];
  const openRow = folk?.find((m) => m.user_id === open) ?? null;
  const body = people.err ? <Refused what="the list of people" err={people.err} cli={ORG_CLI.members} retry={people.again} />
    : folk === null ? <Loading what="Reading people, caps and leave" rows={4} />
    : <DataTable label="People and limits" columns={cols} rows={[...rows, ...nobody]} rowId={(m) => m.user_id} openId={open} onPeek={(m) => { if (m.user_id) setQuery({ org, open: m.user_id }); }} flush
        summary={(m) => ({ title: nameOf(m), facts: `${m.role ? `${m.role} · ` : ""}${m.spent_usd === null ? "not measured" : spentText(m.spent_usd, m.unpriced_runs)} this month (UTC)`, right: <Icon id="right" /> })}
        empty={<Empty small icon="user" title={find ? "Nobody matches" : "Nobody is in this organisation yet"} action={find ? <Button onClick={() => setFind("")}>Clear</Button> : <Button kind="main" onClick={() => setInviting(true)}>Invite the first person</Button>}>{find ? "Try fewer letters." : "Invite a person to give them a place here."}</Empty>} />;
  return (
    <>
      <PageHead title="People" facts={folk ? <span>{folk.length} {folk.length === 1 ? "person" : "people"}</span> : undefined}
        actions={<>{orgPicker(who, orgs, org, (id) => setQuery({ org: orgs.find((o) => o.id === id)?.owner ? null : id }))}<Button kind="main" icon="plus" onClick={() => setInviting(true)}>Invite</Button></>} />
      {!org || org === who?.org ? <TeamPools /> : null}
      <div className="lk-bar"><span className="lk-local"><Icon id="search" /><input className="lk-in" type="search" placeholder="Search people" aria-label="Search people" value={find} onChange={(e) => setFind(e.target.value)} /></span></div>
      {remains?.of === scope && remains.lines.length > 0 ? <section className="lk-field" aria-label="What remains after the removal" role="status"><h2 className="lk-label">What remains after the removal</h2>
        <ul className="lk-long">{remains.lines.map((x) => <li key={x}>{x}</li>)}</ul><Button small onClick={() => setRemains(null)}>Dismiss</Button></section> : null}
      {body}
      {folk && /^\d{4}-\d\d$/.test(held?.month ?? "") ? <p className="lk-f2 lk-sm"><a className="lk-link lk-tap" href={`#montrics?period=dates&from=${held!.month}-01&to=${new Date().toISOString().slice(0, 10)}${org ? `&org=${encodeURIComponent(org)}` : ""}`}>Open these runs</a> The column above adds what the month's runs reported, including runs whose record was edited. Metrics leaves the money of edited records out, so the two can differ.</p> : null}
      <ProjectCaps caps={capRows ?? []} month={(caps.data as { month?: string } | null)?.month ?? held?.month} />
      {caps.data?.reserved ? <SetAside rows={caps.data.reserved} onRelease={async (id) => { try { await sendJson("PUT", `/v1/org/caps${qs}`, { release: id }); } finally { caps.again(); } }} /> : null}
      {invites.data ? <Invites org={org} invites={invites.data} again={invites.again} /> : null}
      {caps.err ? <Refused what="the monthly caps" err={caps.err} retry={caps.again} /> : null}
      {grants.err ? <Refused what="the leave people gave" err={grants.err} retry={grants.again} /> : null}
      {invites.err ? <Refused what="the invite links" err={invites.err} retry={invites.again} /> : null}
      {!org || org === who?.org ? <PeopleNames who={who} /> : null}
      <OrgReady org={org} />
      <SavedEnvs org={org} orgName={orgs.find((o) => o.id === org)?.name} />
      <Playbooks />
      {inviting ? <InviteDialog org={org} company={company.data} onClose={() => setInviting(false)} onDone={reload} /> : null}
      {openRow ? <PersonPanel key={openRow.user_id} caps={capRows ?? []} month={held?.month} m={openRow} cap={capOf(openRow, capRows ?? [])} each={each} leave={leaveOf(openRow, grants.data ?? [])} capUnread={!caps.data} leaveUnread={!grants.data} onClose={() => setQuery({ org, open: null })} acts={acts} company={company.data} qs={qs} org={held?.org ?? ""} teams={held?.teams ?? []} handTo={!org || org === who?.org ? folk ?? [] : undefined} /> : null}
    </>
  );
}

/** One switch, off by default: whether Montrics names the people behind the work. For an organisation admin only; the reason is one sentence beside it. */
export function PeopleNames({ who }: { who: WhoAmI | null }) {
  const read = useRead(() => getMontrics({}).then((m) => m.people_names), []), on = read.data, setOn = read.set;
  const { busy, run } = useDo();
  if (!mayAdminister(who)) return null;
  const flip = (to: boolean): void => void run(async () => { await setPeopleNames(to); setOn(to); return to ? "Montrics now shows people by name." : "Montrics now shows no names."; });
  return (
    <section className="lk-sect" aria-label="Privacy">
      <h2>Privacy</h2>
      <p className="lk-line"><Switch label="Show people by name on Montrics" checked={on === true} disabled={busy || on === null} onChange={flip} /><span>Show people by name on Montrics</span></p>
      <p className="lk-f2 lk-sm">Off by default, because a count of work per person can be read as a judgement of the person. Turn it on only if your organisation agrees to that.</p>
      {read.err ? <Unread what="This setting could not be read, so the switch is off limits." retry={read.again} details={read.err.message} /> : null}
    </section>
  );
}

// ---- Access ----
/** Parts with their content in view, each read alone: where data goes, how long records are kept, organisations, keys for programs; the roles on top. */
export function Access({ who, tick = 0 }: { who: WhoAmI | null; tick?: number }) {
  const route = useRoute(), org = route.query?.["org"], may = mayAdminister(who), owner = who?.kind === "owner";
  const keep = useRead(() => (may ? getRetention(org).then((r) => r.retention) : Promise.resolve(null as unknown as Retention)), [may, org, tick], org ?? "");
  const tens = useRead(() => (may ? getTenants().then((r) => r.orgs) : Promise.resolve([] as Tenant[])), [may, tick]);
  const toks = useRead(() => (may ? getTokens(org).then((r) => r.tokens) : Promise.resolve([] as TokenRow[])), [may, org, tick], org ?? "");
  if (!may) return <NotAdmin who={who} />;
  const load = <T,>(r: { data: T | null; err: Err | null; again: () => void }, what: string, draw: (d: T) => ReactNode, cli?: string): ReactNode =>
    r.err ? <section className="lk-sect"><Refused what={what} err={r.err} cli={cli} retry={r.again} /></section> : r.data === null ? <section className="lk-sect"><Loading what={`Reading ${what}`} rows={2} /></section> : draw(r.data);
  return (
    <>
      <div className="lk-list-head"><h2>Access</h2><span className="lk-f2 lk-sm">{who?.kind === "owner" ? "Signed in as the owner of this Hub." : `Signed in as ${who?.actor ?? who?.kind}, role ${who?.role ?? "unknown"}.`}</span></div>
      <section className="lk-sect" aria-label="Roles"><h2>What each role may do</h2><RolesTable /></section>
      <CompanySignIn key={org ?? ""} org={org} mayChange={owner} />
      <DataPlaces key={org ?? ""} org={org} owner={owner} tick={tick} />
      <AccessStatement key={`statement ${org ?? ""}`} org={owner ? org : undefined} name={(owner ? org : who?.org) || ""} />
      {load(keep, "how long records are kept", (d) => <RetentionForm key={JSON.stringify([org, d])} retention={d} onSet={async (r) => { try { keep.set((await setRetention(org, r, d)).retention); } catch (e) { keep.again(); throw e; } }} />)}
      {load(tens, "the organisations", (d) => <Tenants tenants={d} onAdd={owner ? async (id, name) => { tens.set((await addTenant(id, name)).orgs); } : null} onRepo={owner ? async (id, repo) => { tens.set((await addTenantRepo(id, repo)).orgs); } : null}
        onRemove={owner ? async (id, repo) => { const r = await removeTenantRepo(id, repo); tens.set(r.orgs); return [...r.stopped, ...r.not_reached, ...r.remains]; } : null} />)}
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
  const [of, setOf] = useState(org);
  if (of !== org) { setOf(org); setPage(null); setErr(null); }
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
  // newer records shift the place in the key: the same record is still found when only one matches without it
  const bare = (k: string): string => k.replace(/-\d+$/, "");
  const alike = open && page ? page.records.filter((r, i) => bare(auditKey(r, i)) === bare(open)) : [];
  const openRec: AuditRecord | null = open && page ? (page.records.find((r, i) => auditKey(r, i) === open) ?? (alike.length === 1 ? alike[0]! : null)) : null;
  // run, policy and network records are named source/run: the run holds the evidence
  const ran = openRec && ["run", "policy", "network"].includes(openRec.type) ? (openRec.id?.split("/") ?? []) : [];
  const pr = safeHttpsHref(openRec?.pr_url);
  return (
    <>
      <PageHead title="Audit log" facts={<span>Who did what, to what, and from where.</span>} />
      <AuditStreams org={org} />
      {err && !page ? <Refused what="the audit list" err={err} retry={() => setN((x) => x + 1)} />
        : page === null ? <Loading what="Reading the audit list" rows={5} />
        : <Audit page={page} loading={loading} filter={filter} onFilter={(f) => setQuery({ ...f, org, open: null })} onMore={more} openId={open}
            onOpen={(r) => setQuery({ ...(filter as Record<string, string>), org, open: auditKey(r, page.records.indexOf(r)) })}
            onExport={async (f) => { await run(async () => { await downloadAudit(f, filter, org); return "Saved to your downloads."; }); }} />}
      {open && page && !loading && !openRec ? <Note tone="warn" icon="alert">The record you opened is not among the records loaded. Show older records, or clear the filters.</Note> : null}
      {openRec ? (
        <SidePanel held title={openRec.action ?? "A record"} onClose={() => setQuery({ ...(filter as Record<string, string>), org, open: null })} label="The open record">
          <FactList items={[["When", <Time key="t" at={openRec.ts} />], ["Who", openRec.actor ?? "Not recorded"], ["Did what", openRec.action ?? ""], ["To what", openRec.target ?? ""], ["Result", openRec.result ?? ""], ["Detail", openRec.detail ?? ""], ["Repository", openRec.repo ?? ""], ["Issue", openRec.issue ?? ""], ["Started from", openRec.started_by ?? ""], ["Session", openRec.session ?? ""], ["Set off by", openRec.trigger ?? ""], ["Signed in with", openRec.login_kind ?? ""], ["Runner", openRec.runner ?? ""], ["Provider", openRec.provider ?? ""], ["Model", openRec.model ?? ""], ["Loki", openRec.loki_version ?? ""], ["Pull request", openRec.pr_url ?? ""], ["Cost in dollars", openRec.cost_usd === null ? "" : String(openRec.cost_usd)]]} rail />
          {ran.length >= 2 ? <Button href={href.run(ran[0]!, ran[1]!)}>Open the run and its evidence</Button> : null}
          {pr ? <a className="lk-link lk-tap" href={pr} target="_blank" rel="noreferrer">Open the pull request</a> : null}
        </SidePanel>
      ) : null}
      {err && page ? <Note tone="bad" icon="alert">{`Could not refresh, so these records are from the last read that worked. ${err.message}`}</Note> : null}
    </>
  );
}

interface Stream { id: string; org: string | null; last_ok_at: string | null; failures: number; last_error: string | null }
/** One line for each place the audit records are sent as they come: the last delivery and what failed. */
function AuditStreams({ org }: { org: string | undefined }) {
  const read = useRead(() => get<{ streams: Stream[] }>("/v1/audit/streams").then((r) => r.streams), []);
  if (read.err) return <p className="lk-f2">The audit streams could not be read. <Button small onClick={read.again}>Try again</Button></p>;
  const rows = (read.data ?? []).filter((s) => !org || !s.org || s.org === org);
  if (!rows.length) return null;
  return <ul className="lk-left" aria-label="Audit streams">{rows.map((s) => <li key={s.id}><div className="lk-long">Stream <code>{s.id}</code>: {s.last_ok_at ? <>last delivery <Time at={s.last_ok_at} /></> : "nothing delivered yet"}, {s.failures} {s.failures === 1 ? "failure" : "failures"}{s.last_error ? `, error: ${s.last_error}` : ""}</div></li>)}</ul>;
}

// ---- Company sign-in ----
export interface LastTest { at: string; by: string; ok: boolean; email?: string | null; name?: string | null; groups?: string[] | null; role?: string | null; error?: string | null }
export interface ProviderShown { kind: "oidc" | "saml"; issuer?: string | null; client_id?: string | null; client_secret?: string | null; sso_url?: string | null; base_url?: string | null; default_role?: string | null; group_claim?: string | null; group_roles?: Record<string, string> | string | null; sign_in_url?: string; redirect_uri?: string; metadata_url?: string; acs_url?: string }
export interface SignInRead { org: string; /** the address people reach this Hub at, or null when only this computer does */ hub_address?: string | null; provider: ProviderShown | null; domains?: string[]; required?: boolean; draft?: Record<string, unknown> | null; last_test?: LastTest | null; enabled?: boolean; /** what of the stored settings cannot be read, in a sentence */ unreadable?: string | null }
export interface SignInForm { kind: "oidc" | "saml"; issuer: string; client_id: string; client_secret: string; sso_url: string; idp_cert: string; base_url: string; default_role: string; group_claim: string; groups: { group: string; role: string }[]; domains: string }
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const rolesOf = (v: unknown): Record<string, string> => { try { const o = typeof v === "string" ? JSON.parse(v || "{}") : v; return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, string>) : {}; } catch { return {}; } };

/** What the form starts with: the draft that waits for a test when there is one, else the provider that is set. */
export function formOf(r: SignInRead): SignInForm {
  const d = (r.draft ?? r.provider ?? {}) as Record<string, unknown>;
  return { kind: d.kind === "saml" ? "saml" : "oidc", issuer: str(d.issuer), client_id: str(d.client_id), client_secret: str(d.client_secret), sso_url: str(d.sso_url), idp_cert: str(d.idp_cert), base_url: str(d.base_url) || r.hub_address || (typeof location === "undefined" ? "" : location.origin),
    default_role: typeof d.default_role === "string" && d.default_role ? d.default_role : r.provider || r.draft ? "none" : "member", group_claim: str(d.group_claim) || "groups",
    groups: Object.entries(rolesOf(d.group_roles)).map(([group, role]) => ({ group, role })), domains: (r.domains ?? []).join(", ") };
}
/** The body PUT takes, from the form; empty text fields are left out so a kept value is not blanked. */
export function bodyOf(f: SignInForm): Record<string, unknown> {
  const b: Record<string, unknown> = { kind: f.kind, base_url: f.base_url.trim(), default_role: f.default_role, group_claim: f.group_claim.trim() || "groups", group_roles: Object.fromEntries(f.groups.filter((g) => g.group.trim()).map((g) => [g.group.trim(), g.role])) };
  if (f.kind === "oidc") { b.issuer = f.issuer.trim(); b.client_id = f.client_id.trim(); if (f.client_secret.trim()) b.client_secret = f.client_secret.trim(); } else { b.issuer = f.issuer.trim(); b.sso_url = f.sso_url.trim(); if (f.idp_cert.trim()) b.idp_cert = f.idp_cert.trim(); }
  return b;
}
const domainsOf = (t: string): string[] => t.split(/[\s,]+/).map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
/** The domains a person typed and Save does not send, to keep over the read that follows it; null when they typed none. */
export const typedDomains = (form: SignInForm, start: SignInForm): string | null => (form.domains === start.domains ? null : form.domains);
/** What to register at the provider for a Hub at this address; the same paths the server answers (routes/sso.ts). Empty while the address is not one. */
export function toRegister(kind: "oidc" | "saml", base: string, org: string): [string, string][] {
  let at = "";
  try { at = new URL(base.trim()).origin; } catch { return []; }
  if (!/^https?:/.test(at)) return [];
  return kind === "oidc" ? [["Redirect address", `${at}/auth/oidc/callback`]] : [["Entity id", `${at}/auth/saml/${org}/metadata`], ["Reply address", `${at}/auth/saml/${org}/acs`]];
}
/** True for an address a provider can send people back to only without a lock: http, and not this computer's own. */
const notSecure = (base: string): boolean => { try { const u = new URL(base.trim()); return u.protocol !== "https:" && !/^(127\.|localhost$|\[::1\]$)/.test(u.hostname); } catch { return false; } };
/** The company's name for a sentence: the host of its provider, else "your company". */
export function companyName(r: SignInRead): string {
  const d = (r.draft ?? r.provider ?? {}) as Record<string, unknown>;
  for (const u of [str(d.issuer), str(d.sso_url)]) { try { if (u) return new URL(u).hostname; } catch { /* not an address */ } }
  return "your company";
}

/** What the last test sign-in found: the person the provider named, their groups and the role they would get, or the plain reason it failed. */
export function TestResult({ last }: { last: LastTest | null | undefined }) {
  if (!last) return <p className="lk-f2">Not tested yet.</p>;
  if (!last.ok) return <ErrorNote title="The test sign-in did not work" what={last.error ? `The provider could not sign you in: ${last.error}.` : "The provider did not accept the sign-in."} who="Check the fields above against the provider, then test again." details={last.error ?? undefined} />;
  const groups = last.groups && last.groups.length ? last.groups.join(", ") : "none";
  return <Note tone="ok" icon="check">The provider says you are {last.name || last.email}, {last.email || "no email"}. Groups: {groups}. Role you would get: {last.role ?? "none"}.</Note>;
}

export interface CompanyViewProps {
  read: SignInRead; form: SignInForm; dirty: boolean; busy: boolean; saved?: boolean; confirm: boolean;
  onForm: (f: SignInForm) => void; onSave: () => void; onTest: () => void; onOn: () => void; onDomains: () => void; onRequire: (to: boolean) => void; onConfirm: (open: boolean) => void;
}
/** Company sign-in, pure in its props: kind, the fields, the addresses to register, the roles, the domains, Test sign-in, Switch on and the one switch that requires it. */
export function CompanyView({ read, form, dirty, busy, saved = false, confirm, onForm, onSave, onTest, onOn, onDomains, onRequire, onConfirm }: CompanyViewProps) {
  const set = (k: Partial<SignInForm>): void => onForm({ ...form, ...k });
  const p = read.provider, on = read.enabled ?? false, waiting = on && !!read.draft, good = read.last_test?.ok === true && !dirty && !saved;
  const addresses = toRegister(form.kind, form.base_url, read.org);
  const group = (i: number, k: Partial<{ group: string; role: string }>): void => set({ groups: form.groups.map((g, j) => (j === i ? { ...g, ...k } : g)) });
  return (
    <section className="lk-sect" aria-label="Company sign-in"><h2>Company sign-in</h2>
      <p className="lk-f2">{on ? "People sign in through the company sign-in." : "Let people come in with their company account. Set it up, test it with your own account, then switch it on."}</p>
      {read.unreadable ? <Note tone="warn" icon="alert">{read.unreadable}</Note> : null}
      <Segmented label="Kind of sign-in" value={form.kind} options={[{ value: "oidc", label: "OIDC" }, { value: "saml", label: "SAML" }]} onChange={(v) => set({ kind: v === "saml" ? "saml" : "oidc" })} />
      {form.kind === "oidc" ? (
        <>
          <TextField kind="url" label="Issuer address" value={form.issuer} autoComplete="off" spellCheck={false} onChange={(e) => set({ issuer: e.target.value })} placeholder="https://login.example.com" />
          <TextField kind="code" label="Client id" value={form.client_id} autoComplete="off" spellCheck={false} onChange={(e) => set({ client_id: e.target.value })} />
          <TextField kind="code" label="Client secret place" value={form.client_secret} autoComplete="off" spellCheck={false} onChange={(e) => set({ client_secret: e.target.value })} placeholder="file:/run/secrets/sso" help="Where this Hub reads the secret from: env:NAME or file:/path. The secret itself is never typed here." />
        </>
      ) : (
        <>
          <TextField kind="code" label="Entity id of the provider" value={form.issuer} autoComplete="off" spellCheck={false} onChange={(e) => set({ issuer: e.target.value })} placeholder="https://login.example.com/entity" />
          <TextField kind="url" label="Sign-in address of the provider" value={form.sso_url} autoComplete="off" spellCheck={false} onChange={(e) => set({ sso_url: e.target.value })} placeholder="https://login.example.com/saml" />
          <TextArea kind="code" label="Certificate of the provider" value={form.idp_cert} spellCheck={false} onChange={(e) => set({ idp_cert: e.target.value })} help={p?.kind === "saml" || (read.draft as { kind?: unknown } | null | undefined)?.kind === "saml" ? "Leave empty to keep the one that is saved." : undefined} />
        </>
      )}
      <TextField kind="url" label="Address people use for this Hub" value={form.base_url} autoComplete="off" spellCheck={false} onChange={(e) => set({ base_url: e.target.value })} help="The provider sends people back to this address." />
      {notSecure(form.base_url) ? <Note tone="warn" icon="alert">A company sign-in needs an https address. Add a certificate under This Hub, or put this Hub behind an address that has one.</Note> : null}
      {addresses.length ? <><p className="lk-f2">Register these at the provider:</p>{addresses.map(([k, v]) => <CopyRow key={k} label={k} text={v} />)}</> : <p className="lk-f2 lk-sm">Fill in the address of this Hub, and what to register at the provider shows here.</p>}
      <div className="lk-field"><span className="lk-label">Role on first sign-in</span><Select label="Role on first sign-in" value={form.default_role} options={[{ value: "none", label: "None, only the groups below" }, ...roleOptions]} onChange={(v) => set({ default_role: v })} /></div>
      <TextField kind="code" label="Field that holds the groups" value={form.group_claim} autoComplete="off" spellCheck={false} onChange={(e) => set({ group_claim: e.target.value })} width="s" />
      {form.groups.map((g, i) => (
        <div key={i} className="lk-line">
          <TextField kind="code" label="Group" value={g.group} autoComplete="off" spellCheck={false} onChange={(e) => group(i, { group: e.target.value })} />
          <div className="lk-field"><span className="lk-label">Role</span><Select label="Role" value={g.role} options={roleOptions} onChange={(v) => group(i, { role: v })} /></div>
          <Button small aria-label={`Remove the group ${g.group || i + 1}`} onClick={() => set({ groups: form.groups.filter((_, j) => j !== i) })}>Remove</Button>
        </div>
      ))}
      <div><Button small icon="plus" onClick={() => set({ groups: [...form.groups, { group: "", role: "member" }] })}>Add a group</Button></div>
      <div className="lk-acts">
        <Button disabled={busy || (!dirty && !read.unreadable)} onClick={onSave}>Save</Button>
        <Button busy={busy} onClick={onTest}>Test sign-in</Button>
        {on && !waiting ? null : <Button kind={good ? "main" : "quiet"} disabled={busy || !good} reason="Test the sign-in first." onClick={onOn}>{on ? "Use the new settings" : "Switch on"}</Button>}
        {on ? <StateWord word="On" /> : null}
      </div>
      {waiting ? <p className="lk-f2 lk-sm">People still sign in with the settings from before. The new ones wait for a good test.</p> : !on && !good ? <p className="lk-f2 lk-sm">Test the sign-in first. Nobody's sign-in changes before you switch it on.</p> : null}
      <TestResult last={read.last_test} />
      <TextField kind="code" label="E-mail domains" value={form.domains} autoComplete="off" spellCheck={false} onChange={(e) => set({ domains: e.target.value })} placeholder="example.com, example.org" help="A person who types one of these addresses is sent to this sign-in." />
      <div><Button small disabled={busy || !on} reason="Switch the company sign-in on first." onClick={onDomains}>Save domains</Button></div>
      <p className="lk-line"><Switch label="Require company sign-in for everyone" checked={read.required === true} disabled={busy || !on} onChange={(to) => (to ? onConfirm(true) : onRequire(false))} /><span>Require company sign-in for everyone</span></p>
      {confirm ? <ConfirmDialog title="Require the company sign-in?" say={`Everyone signs in through ${companyName(read)} from now on. Other sign-ins end now. The owner link of this Hub still works: loki dashboard link`} verb="Require it" busy={busy} onClose={() => onConfirm(false)} onConfirm={() => onRequire(true)} /> : null}
    </section>
  );
}

/** The fields that differ from what the Hub holds, as a draft, each with what the Hub held then; never the client secret's place, where a secret may be pasted by mistake. "" when nothing differs. */
export function unsaved(form: SignInForm, start: SignInForm): string {
  const changed = (Object.keys(form) as (keyof SignInForm)[]).filter((k) => k !== "client_secret" && JSON.stringify(form[k]) !== JSON.stringify(start[k]));
  return changed.length ? JSON.stringify({ ...Object.fromEntries(changed.map((k) => [k, form[k]])), was: Object.fromEntries(changed.map((k) => [k, start[k]])) }) : "";
}
/** The draft's fields that still apply: one the Hub changed since it was typed is left as the Hub has it, so a removed group mapping never comes back from a draft. */
export function stillUnsaved(kept: string, now: SignInForm): Partial<SignInForm> {
  const d = draftFields(kept), was = (d.was ?? {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(d).filter(([k]) => k !== "client_secret" && k in was && JSON.stringify(was[k]) === JSON.stringify(now[k as keyof SignInForm]))) as Partial<SignInForm>;
}

/** Company sign-in, loaded for one organisation. The test goes to the provider and comes back to Access, where the answer is read again. */
export function CompanySignIn({ org, mayChange = true }: { org: string | undefined; /** only the person who runs the Hub changes it; others see how it stands */ mayChange?: boolean }) {
  const qs = org ? `?org=${encodeURIComponent(org)}` : "";
  const r = useRead(() => get<SignInRead>(`/v1/org/sign-in${qs}`), [qs]);
  const [form, setForm] = useState<SignInForm | null>(null), [saved, setSaved] = useState(false), [confirm, setConfirm] = useState(false);
  const { busy, run } = useDo();
  // a save of the domains or the require switch reads again; only what it saved is taken into the form, the other edits stay
  const keep = useRef<((was: SignInForm, fresh: SignInForm) => SignInForm) | null>(null);
  const typed = useRef<string | null>(null);
  useEffect(() => {
    if (!r.data) return;
    const fresh = formOf(r.data), merge = keep.current, domains = typed.current;
    keep.current = null;
    typed.current = null;
    setForm((was) => (merge && was ? merge(was, fresh) : domains === null ? fresh : { ...fresh, domains }));
    if (!merge) setSaved(false);
  }, [r.data]);
  // what the person changed and did not save, kept per organisation. The secret's place is never stored.
  const [kept, setKept] = useDraft(`sign-in.${org ?? ""}`), restored = useRef(false);
  useEffect(() => {
    if (restored.current || !form || !kept) return;
    restored.current = true;
    setForm({ ...form, ...stillUnsaved(kept, form) });
  }, [kept, form]);
  if (r.err) return <section className="lk-sect"><Refused what="the company sign-in" err={r.err} retry={r.again} /></section>;
  if (!r.data || !form) return <section className="lk-sect"><Loading what="Reading the company sign-in" rows={3} /></section>;
  if (!mayChange) {
    return (
      <section className="lk-sect" aria-label="Company sign-in"><h2>Company sign-in</h2>
        <p className="lk-f2">{r.data.enabled ? `People sign in through ${companyName(r.data)}.${r.data.required ? " Everyone has to." : ""}` : "No company sign-in is on. People come in with invite links."}</p>
        <NotAllowed>Only the person who runs this Hub can change the company sign-in.</NotAllowed>
      </section>
    );
  }
  const start = formOf(r.data), dirty = JSON.stringify(bodyOf(form)) !== JSON.stringify(bodyOf(start)) || form.client_secret !== start.client_secret || form.idp_cert !== start.idp_cert;
  // every save says what was read, so another admin's change since is refused and read again instead of overwritten
  const read = r.data;
  const put = (body: Record<string, unknown>): Promise<unknown> => sendJson("PUT", `/v1/org/sign-in${qs}`, { ...body, expected: { provider: read.provider, draft: read.draft, domains: read.domains, required: read.required } }).catch((e: unknown) => { if (e instanceof HttpError && e.code === "changed") {
      // what this person typed stays on the form; a field the other admin changed shows as the Hub has it
      keep.current = (_was, fresh) => ({ ...fresh, ...stillUnsaved(unsaved(form, start), fresh) }); setSaved(false); r.again();
    } throw e; });
  const edit = (f: SignInForm): void => { restored.current = true; setForm(f); setKept(unsaved(f, start)); };
  const save = async (): Promise<void> => { await put({ ...bodyOf(form), wait: true }); setSaved(true); typed.current = typedDomains(form, start); setKept(typed.current === null ? "" : unsaved({ ...start, domains: typed.current }, start)); r.again(); };
  return <CompanyView read={r.data} form={form} dirty={dirty} busy={busy} saved={saved} confirm={confirm} onForm={edit} onConfirm={setConfirm}
    onSave={() => void run(async () => { await save(); return r.data?.unreadable ? "Saved." : "Saved. Test it, then switch it on."; })}
    onTest={() => void run(async () => { if (dirty) await save(); const t = await sendJson<{ url: string }>("POST", `/v1/org/sign-in/test${qs}`, {}); location.assign(t.url); return "Opening the provider. Sign in with your own account."; })}
    onOn={() => void run(async () => { await sendJson("POST", `/v1/org/sign-in/on${qs}`, {}); typed.current = typedDomains(form, start); r.again(); return "Company sign-in is on."; })}
    onDomains={() => void run(async () => { await put({ domains: domainsOf(form.domains) }); setKept(unsaved({ ...form, domains: start.domains }, start)); keep.current = (was, fresh) => ({ ...was, domains: fresh.domains }); r.again(); return "Domains saved."; })}
    onRequire={(to) => void run(async () => { await put({ required: to }); setConfirm(false); keep.current = (was) => was; r.again(); return to ? "Everyone signs in through the company sign-in now." : "Other sign-ins work again."; })} />;
}

/** The Invite dialog for the owner's own organisation, read for itself: Settings and the set-up steps open it without the People page. */
export function InviteHere({ onClose }: { onClose: () => void }) {
  const r = useRead(() => get<{ provider: unknown; enabled?: boolean }>("/v1/org/sign-in").then((x) => x.enabled ?? !!x.provider), []);
  if (r.data === null && !r.err) return null;
  return <InviteDialog org={undefined} company={r.data} onClose={onClose} onDone={() => undefined} />;
}
