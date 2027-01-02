// Add many (Repositories page): list what a folder of checkouts or an owner's address holds, see one table, press one button. New file: Repos.tsx lists and adds
// one repository; the list and the add of many have their own states (listing, listed, adding, stopped, done, failed). The words are in lib/connect_many.ts.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { authToken, base, HttpError, saveBlob, type WorkCaps } from "../api";
import { acceptBaseline, type Overview, namedStarter, applicationSaved, applicationPreview, applyApplication, getApplications, reviewApplication, type ApplicationPolicy, type ApplicationSummary, addMany, diskText, DOES, getMany, getManyOpen, headline, importChannelName, listMany, orderRows, countsOf, type ManyNew, type ManyOpen, type ManyRecord, type ManyView } from "../lib/connect_many";
import { pulse } from "../lib/pulse";
import { useLive } from "../lib/touch";
import { href } from "../lib/router";
import { Button, Checkbox, CopyButton, Fold, Select, TextArea, TextField } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { Loading, Note, Time } from "./Status";
import { DataTable, type Column } from "./Table";
import { ApplicationOverview, type OverviewControls } from "./ApplicationOverview";

type Phase = "idle" | "listing" | "listed" | "starting" | "adding" | "reconciling" | "unread" | "stopped" | "done";
const SHOWN = 50;
const WEIGHT: Partial<Record<ManyRecord["rows"][number]["state"], Weight>> = { failed: "look", waiting: "look", skipped: "quiet" };
const POLL_MS = 1500;
const importUnavailable = (e: unknown): boolean => e instanceof HttpError && [401, 403, 404].includes(e.status);
const IMPORT_ID = /^km-[a-f0-9]{12}$/;
const selectionLifetime = 30 * 60_000;

/** Every "Add anyway" choice to send with a new listing: what was pressed here, and what the shown list already holds from before (a reopened list). A row already connected is left out, so a later disconnect holds. */
function chosenAnyway(rec: ManyRecord, pressed: readonly string[], name?: string): string[] {
  const kept = rec.rows.filter((r) => (r.state === "to_add" || r.state === "waiting" || r.state === "failed") &&
    (r.archived || r.fork || r.empty || (r as { again?: boolean }).again) && !r.why?.startsWith("connected, but not read")).map((r) => r.name);
  return [...new Set([...pressed, ...kept, ...(name ? [name] : [])])];
}

function Table({ rec, busy, done, onAnyway }: { rec: ManyRecord; busy: boolean; done: boolean; onAnyway: (name: string) => void }) {
  const [all, setAll] = useState(false);
  const rows = orderRows(rec.rows), shown = all ? rows : rows.slice(0, SHOWN);
  const action = (r: ManyRecord["rows"][number]) => {
    if (r.state === "skipped") return <Button small disabled={busy} onClick={() => onAnyway(r.name)} aria-label={`Add ${r.name} anyway`}>Add anyway</Button>;
    if (done && (r.state === "added" || r.state === "already")) return <Button small href={href.repo(r.name)} aria-label={`Open ${r.name}`}>Open repository</Button>;
    return null;
  };
  const columns: Column<ManyRecord["rows"][number]>[] = [
    { key: "repo", label: "Repository", cell: (r) => <>{r.name}{r.address ? <div className="lk-f3 lk-sm lk-long">{r.address}</div> : null}</> },
    { key: "does", label: "What Loki will do", w: 200, cell: (r) => <StateWord word={DOES[r.state]} weight={WEIGHT[r.state]} /> },
    { key: "why", label: "Why", cell: (r) => <>{r.why ? r.why.charAt(0).toUpperCase() + r.why.slice(1) : ""} {action(r)}</> },
  ];
  return (
    <div className="lk-sect">
      <div className="lk-scroll" tabIndex={0} role="region" aria-label="The repositories listed, and what Loki will do with each">
        <DataTable<ManyRecord["rows"][number]> label="The repositories listed, and what Loki will do with each" columns={columns} rows={shown} rowId={(r) => r.name} wrap
          summary={(r) => ({ title: r.name, facts: [DOES[r.state], r.why, r.address].filter(Boolean).join(" · "), right: action(r) })} />
      </div>
      {rows.length > SHOWN ? <div className="lk-acts"><Button kind="plain" onClick={() => setAll((v) => !v)}>{all ? `Show the first ${SHOWN}` : `Show all ${rows.length}`}</Button></div> : null}
    </div>
  );
}

type Draft = { id: string; base: string; text: string; starterName?: string; checked: ApplicationPolicy | null };

/** The file declares these links. Indexed commits and observed deployment coverage are separate evidence. */
function ApplicationImpact({ policy, ...controls }: { policy: ApplicationPolicy } & OverviewControls) {
  const [repo, setRepo] = useState<string | null>(null);
  const edges = policy.edges ?? [];
  const selected = repo && policy.repositories.includes(repo) ? repo : edges[0]?.from ?? policy.repositories[0];
  const saved = policy.state === "done" || policy.state === "held";
  const picker = <Select label="Changed repository" value={selected} options={policy.repositories.map(value => ({ value, label: value }))} onChange={setRepo} />;
  const links = edges.filter(e => e.from === selected || e.to === selected);
  const command = "loki workspace factory factory.yaml --root ./checkouts --changed " +
    (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(selected) ? selected : "owner/repo");
  return <>
    {saved ? <section aria-label="Application overview" className="lk-sect">
      <h3>Changed repository</h3>
      {picker}
      <ApplicationOverview key={JSON.stringify([policy.id, policy.revision, selected])} policy={policy} changed={selected} {...controls} />
    </section> : null}
    <details className="lk-f2 lk-sm">
    <summary>Declared connections ({edges.length})</summary>
    <div className="lk-sect">
      {!saved ? picker : null}
      {links.map(e => <p className="lk-long" key={JSON.stringify(e)}>
        {e.from === selected ? <>Provides <strong>{e.contract}</strong> to {e.to}</> : <>Consumes <strong>{e.contract}</strong> from {e.from}</>}
      </p>)}
      {!links.length ? <p>No links declared for this repository. Other consumers may still exist.</p> : null}
      <p>Download the reviewed file and place clean clones under <span className="lk-code">./checkouts</span>. Run this beside the file to check local impact.</p>
      <p className="lk-code lk-long">{command}</p>
      <CopyButton text={command} small label="Copy command" />
    </div>
    </details>
  </>;
}

/** Summarize only the reviewed file. A declared check has no result until the independent verifier reports one. */
function ApplicationRules({ policy }: { policy: ApplicationPolicy }) {
  const { branches, versions, services, changes, verification } = policy.planning ?? {};
  const checks = Object.entries(verification?.checks ?? {});
  const required = new Map<string, string[]>();
  for (const [kind, change] of Object.entries(changes ?? {})) {
    for (const key of change.proofRefs) {
      const list = required.get(key) ?? [];
      list.push(kind);
      required.set(key, list);
    }
  }
  const lines = (rule?: { integration: string; supported?: string[] }) =>
    rule ? [rule.integration, rule.supported ? (rule.supported.length ? "Maintenance " + rule.supported.join(", ") : "No maintenance branches") : "Maintenance unspecified"].join(" · ") : "Branch unspecified";
  return <details className="lk-f2 lk-sm">
    <summary>Release rules and checks ({checks.length})</summary>
    <div className="lk-sect lk-long">
      <h3>Application defaults</h3>
      {branches || versions ? <p>{lines(branches)} · {versions ? versions.serviceVersion + " · " + versions.releaseMode + " releases" : "Version scheme unspecified"}</p> :
        <p>Define branches and versions under x-autonomi in factory.yaml. The Hub assumes no integration branch or version scheme.</p>}
      {branches?.hotfixBase ? <p>Hotfix from the deployed version</p> : null}
      {branches?.forwardPort ? <p>Forward port · {branches.forwardPort}</p> : null}
      {branches?.backport ? <p>Backport · {branches.backport}</p> : null}
      {Object.entries(services ?? {}).map(([id, service]) =>
        <div key={id}>
          <strong>{id}</strong> · {service.repo}{service.path ? " / " + service.path : ""}
          <p>{service.branchMap ? "Service branches" : "Application branches"} · {lines(service.branchMap ?? branches)}</p>
          <p>{service.versionScheme ? "Service version" : "Application version"} · {service.versionScheme ?? versions?.serviceVersion ?? "Unspecified"}</p>
        </div>)}
      <h3>Outcome requirements</h3>
      {checks.length ? <p>From the protected base. These checks have not run in this preview.</p> :
        <p>Describe an outcome in verification.checks, then reference its name in changes under proofRefs to require it for a change.</p>}
      {checks.map(([id, check]) => <div key={id}>
        <strong>{id}</strong> · {check.repo} · {check.kind}
        <p>{check.assertion}</p>
        <p>{required.has(id) ? "Required for " + required.get(id)!.join(", ") : "No change type requires this check"}</p>
      </div>)}
      {Object.entries(changes ?? {}).filter(([,change]) => change.requireReproduction || change.approvalRef).map(([id, change]) =>
        <p key={id}>{[id, change.requireReproduction ? "Reproduction required" : "", change.approvalRef ? "Approval from " + change.approvalRef : ""].filter(Boolean).join(" · ")}</p>)}
    </div>
  </details>;
}

const invalidName = (name: string) => !name.trim() || name !== name.trim() || name.length > 128 || /[\u0000-\u001f\u007f\u0085\u2028-\u202e\u2066-\u2069]/.test(name);

export function ApplicationSettings({ policy, draft, disabled, onEdit, onReset, onName, ...controls }: {
  policy: ApplicationPolicy; draft: Draft | null; disabled: boolean; onName?: (name: string) => void; onEdit: (text: string) => void; onReset: () => void;
} & OverviewControls) {
  const [open, setOpen] = useState(false);
  const text = draft?.text ?? policy.yaml;
  const name = draft?.starterName ?? policy.name;
  const rename = onName && (!draft || draft.starterName !== undefined);
  const source = draft && !draft.checked ? "Changes awaiting review" : draft ? "Reviewed changes" :
    policy.state === "preview" ? "Generated from this list" : policy.state === "held" ? "Saved, import needs attention" :
      policy.state === "running" ? "Saved, connecting repositories" : "Saved in this Hub";
  return <section className="lk-sect" aria-label="Application settings">
    {rename ? <TextField label="Application name" value={name} autoComplete="off"
      disabled={disabled} maxLength={128} onChange={e => onName(e.target.value)} help="Choose a name your team will recognise in Saved applications."
      error={invalidName(name) ? "Enter a name without leading or trailing spaces or control characters." : undefined} /> : null}
    <div className="lk-line">{rename ? null : <strong className="lk-long">{policy.name}</strong>}<StateWord word="Observe only" weight="quiet" /></div>
    <p className="lk-f2 lk-sm lk-long" role="status">{source} · {policy.repositories.length === 1 ? "1 repository" : `${policy.repositories.length} repositories`} · {policy.revision.slice(0, 10)}</p>
    {policy.saved_at ? <p className="lk-f2 lk-sm lk-long">Saved by {policy.saved_by} <Time at={policy.saved_at} /></p> : null}
    {policy.state === "preview" ? <p className="lk-f2 lk-sm">One shared configuration in this Hub. Connecting writes no files to your repositories and starts no coding runs.</p> : null}
    {policy.requestedMode !== policy.effectiveMode && !policy.warnings.length ? <Note tone="warn">The file requests {policy.requestedMode}. This Hub only records the application for observation.</Note> : null}
    {policy.warnings.map((item, index) => <Note key={index} tone="warn">{item}</Note>)}
    {policy.error ? <Note tone="warn">{policy.error}</Note> : null}
    {draft && !draft.checked ? null : <><ApplicationImpact policy={policy} {...controls} />{policy.planning ? <ApplicationRules policy={policy} /> : null}</>}
    <Fold label="Configuration and source" open={open} onToggle={() => setOpen(!open)} />
    {open ? <div className="lk-sect">
      <p className="lk-f2 lk-sm lk-long">The Hub assigned <span className="lk-code">{policy.scopeRef}</span> to this import. Keep the scope and repositories unchanged when editing.</p>
      {policy.connected?.length ? <details className="lk-f2 lk-sm">
        <summary>Indexed revisions ({policy.connected.length})</summary>
        <p>These commits were read by the Hub. Deployment status is separate.</p>
        {policy.connected.map(row => <p className="lk-long" key={row.repository}>{row.repository} · <span className="lk-code">{row.commit_sha}</span></p>)}
      </details> : null}
      <div className="lk-code lk-tall"><TextArea kind="code" label="factory.yaml" value={text} rows={10} disabled={disabled} onChange={e => onEdit(e.target.value)} autoComplete="off"
        help="Paste your settings here. Leave credentials out of this file. Review changes before saving." /></div>
      <div className="lk-acts">
        <Button small onClick={() => saveBlob(new Blob([text], { type: "application/yaml" }), "factory.yaml")}>Download factory.yaml</Button>
        {draft ? <Button small disabled={disabled} onClick={onReset}>Discard edits</Button> : null}
      </div>
    </div> : null}
  </section>;
}

/** Only an import that has actually loaded selects an application. Restored pending IDs still need a user action. */
export const loadedApplication = (items: ApplicationSummary[], rec: ManyView | null): string =>
  rec?.factory && rec.factory.state !== "preview" && items.some(item => item.id === rec.id) ? rec.id : "";

/** The connect route authorizes local owners and organization admins. Work controls have separate permissions. */
export function ReposAddMany({ caps, onAdded, onStart }: { caps: WorkCaps | null; onAdded: () => void; onStart?: (target: string) => void }) {
  const [place, setPlace] = useState("");
  const [applications, setApplications] = useState<ApplicationSummary[]>([]);
  const [appsError, setAppsError] = useState<string | null>(null);
  const expected = useRef<ApplicationPolicy | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [skipPolicy, setSkipPolicy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [anyway, setAnyway] = useState<string[]>([]);
  const [rec, setRec] = useState<ManyView | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ManyOpen[]>([]);
  const [selected, setSelected] = useState("");
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const addingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef(false);
  const [channel, setChannel] = useState<BroadcastChannel | null>(null);
  const selectionScope = useRef<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [news, setNews] = useState<ManyNew[]>([]);
  const [admitted, setAdmitted] = useState(false);
  const firstPoll = useRef(true);
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [historyRead, setHistoryRead] = useState({ count: 0, pendingOnly: true });
  const refreshHistory = useCallback((pendingOnly = false) => setHistoryRead(r => ({ count: r.count + 1, pendingOnly })), []);
  const live = useRef(true);
  const access = useRef({ allowed: false, generation: 0 });
  const fence = useCallback((checkingAccess = false) => {
    const generation = access.current.generation, actor = authToken(), hub = base();
    return () => live.current && (checkingAccess || access.current.allowed) && generation === access.current.generation && actor === authToken() && hub === base();
  }, []);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    selectionScope.current = null;
    setChannel(null);
    if (!admitted) return;
    let live = true, opened: BroadcastChannel | null = null;
    const permitted = fence();
    void importChannelName().then(name => {
      if (!live || !name || !permitted()) return;
      selectionScope.current = name;
      try {
        const saved = JSON.parse(sessionStorage.getItem(name) ?? "null") as { id: string; expires: number } | null;
        if (saved && IMPORT_ID.test(saved.id) && saved.expires > Date.now() && saved.expires <= Date.now() + selectionLifetime)
          setSelected(previous => previous || saved.id);
      } catch { /* The pending list is available without browser storage. */ }
      if (typeof BroadcastChannel === "function") { opened = new BroadcastChannel(name); setChannel(opened); }
    }).catch(() => undefined);
    return () => { live = false; opened?.close(); };
  }, [admitted, fence]);
  const keepSelection = (id: string): void => {
    const scope = selectionScope.current;
    if (!scope) return;
    try {
      if (!id) sessionStorage.removeItem(scope);
      else if (IMPORT_ID.test(id)) sessionStorage.setItem(scope, JSON.stringify({ id, expires: Date.now() + selectionLifetime }));
    } catch { /* The exact ID stays in this tab. */ }
  };
  const notify = useCallback(() => {
    refreshHistory(true);
    try { channel?.postMessage("refresh"); } catch { /* Other tabs can still reread on focus or their timer. */ }
  }, [channel, refreshHistory]);

  // Saved applications remain accessible after an import leaves the pending list.
  useEffect(() => {
    if (!admitted) { expected.current = null; setApplications([]); setDraft(null); return; }
    let active = true;
    const permitted = fence();
    void getApplications().then(items => {
      if (active && permitted()) { setApplications(items); setAppsError(null); }
    }).catch((e: unknown) => {
      if (active && permitted()) { setApplications([]); setAppsError((e as Error).message); }
    });
    return () => { active = false; };
  }, [admitted, historyRead, fence]);

  const taken = useCallback((v: ManyView, running: boolean): void => {
    setRec(v);
    setPhase(running ? "adding" : v.done_at ? "done" : countsOf(v.rows).added + countsOf(v.rows).failed + countsOf(v.rows).waiting > 0 ? "stopped" : "listed");
  }, []);

  // a list left half done (the Hub restarted, or the page was closed) and the repositories that appeared at a place since it was added
  useEffect(() => {
    let current = true;
    const permitted = fence(true);
    void getManyOpen(historyRead.pendingOnly).then((o) => {
      if (!current || !permitted()) return;
      if (!Array.isArray(o?.open) || !Array.isArray(o.new)) throw new Error("This Hub did not confirm import access.");
      if (!access.current.allowed) {
        access.current.allowed = true;
        firstPoll.current = true;
        setAdmitted(true);
        setRestoring(false);
        if (historyRead.pendingOnly) refreshHistory();
      }
      if (!historyRead.pendingOnly) setNews(o.new);
      setPending(o.open);
      setRestoreError(null);
    }).catch((e: unknown) => {
      if (current && permitted()) {
        setPending([]);
        if (importUnavailable(e)) {
          access.current = { allowed: false, generation: access.current.generation + 1 };
          setAdmitted(false);
          expected.current = null; setApplications([]); setDraft(null);
          setNews([]); setRec(null); setPhase("idle"); setPlace(""); setSelected(""); setOpenError(null);
          setRestoring(false);
        }
        setRestoreError((e as Error).message);
      }
    }).finally(() => { if (current && permitted()) setRestoring(false); });
    return () => { current = false; };
  }, [historyRead, fence, refreshHistory]);

  const openImport = async (id: string, saved = false): Promise<void> => {
    if (!IMPORT_ID.test(id) || (saved ? rec?.id !== id && !applications.some(a => a.id === id) : selected !== id) || openingRef.current || addingRef.current || refreshRef.current) return;
    const permitted = fence();
    openingRef.current = true;
    setSelected(id); setDraft(null); setSkipPolicy(false);
    setOpening(true); setOpenError(null); setRec(null); setPlace(""); setError(null); setPhase("idle");
    try {
      const v = await getMany(id);
      if (!permitted()) return;
      if (v.id !== id) throw new Error("The Hub returned a different import. Refresh the pending list.");
      keepSelection(id);
      setPlace(v.place); setAnyway([]); taken(v, v.running === true); setError(v.error ?? null);
      if (v.done_at) { setPending((items) => items.filter((item) => item.id !== id)); onAdded(); }
    } catch (e) {
      if (permitted()) setOpenError((e as Error).message);
    } finally {
      openingRef.current = false;
      if (live.current) setOpening(false);
    }
  };

  const reread = useRef<() => void>(() => {});
  // Another tab may have completed a persisted import. These events only read;
  // they cannot start an import or switch its selected ID.
  useEffect(() => {
    if (!admitted || opening || phase === "listing" || phase === "starting" || phase === "adding" || phase === "reconciling") return;
    let current = true;
    const refresh = (): void => {
      if (document.visibilityState !== "visible" || refreshRef.current || openingRef.current || addingRef.current) return;
      refreshHistory(true);
      if (!rec || phase === "done") return;
      const id = rec.id;
      const permitted = fence();
      refreshRef.current = true;
      setRefreshing(true);
      void getMany(id).then(v => {
        if (!current || !permitted()) return;
        if (v.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
        taken(v, v.running === true);
        setError(v.error ?? null);
        if (v.done_at) {
          setPending(items => items.filter(item => item.id !== id));
          onAdded();
        }
      }).catch((e: unknown) => {
        if (!current || !permitted()) return;
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); }
        else setPhase("unread");
        setError(e instanceof Error ? e.message : "Could not refresh this import.");
      }).finally(() => {
        refreshRef.current = false;
        if (live.current) setRefreshing(false);
      });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const changed = (event: MessageEvent): void => { if (event.data === "refresh") refresh(); };
    channel?.addEventListener("message", changed);
    reread.current = refresh;
    return () => {
      current = false;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      channel?.removeEventListener("message", changed);
      reread.current = () => {};
    };
  }, [admitted, rec, phase, opening, taken, onAdded, channel, refreshHistory, fence]);
  // The first immediate poll must not replace the initial read of newly discovered repositories with a pending-only request.
  useLive(() => {
    if (firstPoll.current) firstPoll.current = false;
    else reread.current();
  }, 20_000, admitted && !opening && !["listing", "starting", "adding", "reconciling"].includes(phase), rec?.id);

  // while the Hub adds, read the list again until it ends
  useEffect(() => {
    if ((phase !== "adding" && phase !== "reconciling") || !rec) return;
    const id = rec.id;
    let current = true;
    const permitted = fence();
    const t = setTimeout(() => {
      getMany(id).then((v) => {
        if (!current || !permitted()) return;
        if (v.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
        taken(v, v.running === true);
        if (expected.current?.id === id && applicationSaved(v, expected.current)) {
          expected.current = null;
          setDraft(null);
        }
        if (!v.running) {
          if (expected.current?.id === id) {
            expected.current = null;
            setDraft(d => d && { ...d, checked: null });
            setError("The Hub did not confirm the reviewed configuration. Check the current version before saving again.");
            notify();
          }
          else if (!v.done_at && phase === "reconciling") {
            setError(v.error ?? "The import is waiting. Review the recorded rows before continuing.");
          }
          else if (!v.done_at) { setPhase("stopped"); setError(v.error ?? null); }
          else {
            setPending((items) => items.filter((item) => item.id !== id));
            setError(v.error ?? null);
            notify();
          }
          onAdded();
          pulse();
        }
      }).catch((e: Error) => {
        if (!current || !permitted()) return;
        setError(`Loki could not check the add progress: ${e.message}`);
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); }
        else setPhase("unread");
      });
    }, POLL_MS);
    return () => { current = false; clearTimeout(t); };
  }, [phase, rec, taken, onAdded, notify, fence]);

  const list = async (where: string, also: string[]): Promise<void> => {
    const permitted = fence();
    if (!permitted()) return;
    setSelected("");
    setOpenError(null);
    keepSelection("");
    setError(null);
    setPhase("listing");
    setDraft(null); setSkipPolicy(false);
    try {
      const r = await listMany(where, also);
      if (!permitted()) return;
      setPlace((current) => current.trim() === where ? r.place : current);
      setAnyway(also);
      taken(r, false);
      notify();
    } catch (e) {
      if (!permitted()) return;
      setRec(null);
      setAnyway([]);
      setPhase("idle");
      setError((e as Error).message);
    }
  };
  const check = async (record: ManyView, edit: Draft): Promise<void> => {
    if (!record.factory || addingRef.current || refreshRef.current || openingRef.current) return;
    const permitted = fence();
    if (!permitted()) return;
    addingRef.current = true;
    setChecking(true); setError(null);
    try {
      const response = await reviewApplication(record, edit.text);
      if (!permitted()) return;
      const checked = applicationPreview(record, response);
      if (!response || response.yaml !== edit.text || !checked) throw new Error("The application changed. Refresh it before reviewing this file again.");
      setDraft({ ...edit, text: checked.yaml, checked });
    } catch (e) {
      if (!permitted()) return;
      if (importUnavailable(e)) { setDraft(null); setRec(null); setPhase("idle"); }
      else if (e instanceof HttpError && e.status === 409) setPhase("unread");
      setError((e as Error).message);
    } finally {
      addingRef.current = false;
      if (live.current) setChecking(false);
    }
  };
  const go = async (preview: ApplicationPolicy | null): Promise<void> => {
    if (!rec?.review_token || addingRef.current || refreshRef.current || openingRef.current) return;
    const permitted = fence();
    if (!permitted()) return;
    addingRef.current = true;
    const id = rec.id;
    keepSelection(id);
    setSelected(id);
    setError(null);
    setPhase("starting");
    let submitted = false;
    try {
      const current = await getMany(id);
      if (!permitted()) return;
      if (current.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
      if ((current.done_at && !preview) || current.running) {
        taken(current, current.running === true);
        if (current.done_at) {
          setPending(items => items.filter(item => item.id !== id));
          onAdded();
        }
        return;
      }
      if (current.place !== rec.place || current.org !== rec.org ||
          current.review_token !== rec.review_token || JSON.stringify(current.rows) !== JSON.stringify(rec.rows) ||
          current.need_kb !== rec.need_kb || current.free_kb < rec.free_kb) {
        taken(current, false);
        setError("This import changed since review. Check the updated list before continuing.");
        return;
      }
      if (preview && (!current.factory || current.factory.revision !== rec.factory?.revision ||
          current.factory.state !== rec.factory?.state || current.factory.scopeRef !== preview.scopeRef)) {
        taken(current, false);
        setError("These settings changed since review. Check the current version and review any edits again.");
        return;
      }
      expected.current = preview;
      submitted = true;
      const ack = preview ? await applyApplication(preview) : await addMany(id, rec.review_token);
      if (preview && (!("revision" in ack) || ack.revision !== preview.revision)) throw new Error("The Hub has not confirmed this configuration.");
      if (ack.id !== id || (ack.state !== "running" && ack.state !== "done" && !(preview && ack.state === "held"))) throw new Error("The Hub has not confirmed this import.");
      if (permitted()) { setPhase("adding"); notify(); }
    } catch (e) {
      if (permitted()) {
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); setError((e as Error).message); }
        else if (submitted) {
          setError("The add response was not confirmed. Reading this exact import before offering another action.");
          setPhase("reconciling");
          notify();
        } else {
          setPhase("unread");
          setError((e as Error).message);
        }
      }
    } finally {
      addingRef.current = false;
    }
  };

  if (restoring) return <Loading what="Checking application access" rows={2} />;
  if (!admitted) return <Note tone="warn" icon="lock">
    {restoreError || "Open this Hub as its local owner or an administrator with access to the whole organisation."}
    {" "}<Button small onClick={() => { setRestoring(true); refreshHistory(true); }}>Check access again</Button>
  </Note>;
  const where = place.trim();
  const fresh = rec !== null && where === rec.place && phase !== "idle" && phase !== "listing";
  const todo = rec ? countsOf(rec.rows) : null;
  const left = todo ? todo.to_add + todo.waiting + todo.failed : 0;
  const busy = checking || opening || refreshing || phase === "listing" || phase === "starting" || phase === "adding" || phase === "reconciling";
  const unread = phase === "unread";
  const needsReview = fresh && phase !== "done" && left > 0 && !rec?.review_token;
  const selectionUnopened = selected !== "" && selected !== rec?.id;
  const disk = rec ? diskText(rec) : null;
  const tight = rec !== null && rec.need_kb !== null && rec.need_kb > rec.free_kb;
  const policy = fresh && rec ? rec.factory : undefined;
  const edit = policy && !skipPolicy && draft?.id === rec?.id ? draft : null;
  const conflict = !!edit && policy?.revision !== edit.base;
  const creating = policy?.state === "preview" && !skipPolicy;
  const preview = rec && policy && (creating || edit) ? applicationPreview(rec, edit ? edit.checked : null) : null;
  const mustCheck = edit && (!edit.checked || !preview);
  const cannotSave = conflict || (edit?.starterName !== undefined && invalidName(edit.starterName)) || !!((creating || edit) && (!rec?.review_token || (!mustCheck && !preview) || (mustCheck && !edit?.text.trim())));
  const saved = policy && policy.state !== "preview" && phase === "done";
  const actionable = saved && !busy && !edit && !restoreError && !error && !selectionUnopened;
  const baseline = async (view: Overview): Promise<void> => {
    if (!actionable || !policy || !rec || rec.review_token !== policy.review_token || refreshRef.current || addingRef.current || openingRef.current) return;
    const permitted = fence();
    if (!permitted()) return;
    refreshRef.current = true;
    setRefreshing(true);
    try {
      const ack = await acceptBaseline(policy, view);
      if (!permitted()) return;
      if (ack.id !== policy.id || ack.previous_revision !== policy.revision || ack.yaml !== policy.yaml || ack.scopeRef !== policy.scopeRef)
        throw new Error("Unexpected baseline response");
      const current = await getMany(policy.id);
      if (!permitted()) return;
      if (!applicationSaved(current, ack)) throw new Error("Application changed");
      taken(current, current.running === true);
      notify();
    } catch (e) {
      if (!permitted()) return;
      if (importUnavailable(e)) { setRec(null); setPhase("idle"); }
      setError(e instanceof HttpError && e.status === 409
        ? "The application or indexed commits changed. Refresh the application and review the new commits."
        : "Could not confirm the comparison baseline. Refresh the application before trying again.");
    } finally {
      refreshRef.current = false;
      if (live.current) setRefreshing(false);
    }
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (busy || refreshRef.current || addingRef.current ||
        (!unread && (openError || restoreError || selectionUnopened || needsReview || where === ""))) return;
    if (unread) {
      setError(null);
      setPhase("reconciling");
    } else if (cannotSave) return;
    else if (fresh && rec && edit && mustCheck) void check(rec, edit);
    else if (preview || (fresh && phase !== "done" && left > 0)) void go(preview);
    else if (saved && rec) void openImport(rec.id, true);
    else void list(where, fresh ? chosenAnyway(rec, anyway) : []);
  };
  const primary = checking ? "Reviewing settings" : unread || phase === "reconciling" ? (policy ? "Refresh application" : "Check add progress") : phase === "listing" ? "Listing" : phase === "starting" ? "Requesting add" : phase === "adding" ? "Adding" :
    mustCheck ? "Review changes" : preview ? (creating ? "Connect application" : "Save settings") : saved ? "Refresh application" : fresh && phase !== "done" && left > 0 ? (phase === "stopped" ? `Continue adding ${left}` : tight ? `Go on and add ${left}` : `Add ${left}`) : "Review repositories";
  return (
    <form className="lk-sect" onSubmit={submit}>
      {applications.length ? <div className="lk-sect">
        <label className="lk-label" htmlFor="saved-application">Saved applications</label>
        <select id="saved-application" className="lk-in" value={loadedApplication(applications, rec)} disabled={busy || unread}
          onChange={e => { if (e.target.value) void openImport(e.target.value, true); }}>
          <option value="" disabled>Open a configuration</option>
          {applications.map(a => <option key={a.id} value={a.id}>{a.name} ({a.count}) · {a.id}</option>)}
        </select>
      </div> : null}
      {appsError ? <Note tone="warn">Saved applications could not be read. {appsError} <Button small onClick={() => refreshHistory()}>Try again</Button></Note> : null}
      {restoreError ? <Note tone="warn">Import history could not be read. {restoreError} <Button small onClick={() => refreshHistory()}>Check import history again</Button></Note> : null}
      {(openError || (!saved && (pending.length || selected))) ? <fieldset className="lk-sect" disabled={busy || unread}>
        <legend>Pending imports</legend>
        {pending.length || selected ? <>
          <label htmlFor="pending-repository-import">Select an import to review</label>
          <select id="pending-repository-import" value={selected} onChange={(e) => {
            const id = e.target.value;
            setSelected(id);
            keepSelection(id);
            setOpenError(null);
            if (id !== rec?.id && (id || selected)) { setRec(null); setPlace(""); setError(null); setPhase("idle"); }
          }}>
            <option value="">Choose an import</option>
            {selected && !pending.some(item => item.id === selected) ? <option value={selected}>Previously selected import ({selected})</option> : null}
            {pending.map((item) => <option key={item.id} value={item.id}>{item.place} ({item.listed} listed, {item.running ? "adding" : "waiting"}, {item.id})</option>)}
          </select>
          <Button small type="button" busy={opening} disabled={!selected} onClick={() => void openImport(selected)}>{openError ? "Retry opening import" : "Open selected import"}</Button>
        </> : null}
        <Button small type="button" onClick={() => { setOpenError(null); refreshHistory(true); }}>Refresh pending imports</Button>
        {openError ? <Note tone="bad">{openError}</Note> : null}
      </fieldset> : null}

      {!saved ? <TextField label="Checkout folder or organisation address" help={caps?.act ? "Use a folder on the Hub computer or an organisation address on your code host." : "Use the address of your organisation on the connected code host."} value={place} onChange={(e) => setPlace(e.target.value)} placeholder="https://github.com/acme" kind="code" autoComplete="off" disabled={busy || unread} /> : null}
      {news.filter((n) => !saved && n.new_rows.length > 0).map((n) => (
        <Note key={n.place} tone="ok" icon="plus">{n.new_rows.length === 1 ? "1 new repository" : `${n.new_rows.length} new repositories`} at {n.place}. <Button small disabled={busy || unread} onClick={() => { setPlace(n.place); void list(n.place, []); }}>Review new repositories</Button></Note>
      ))}
      {saved && refreshing ? <p role="status">Confirming the comparison baseline with the Hub</p> : null}
      {phase === "listing" ? <Loading what="Listing what is there" rows={2} /> : null}
      {error ? <Note tone={phase === "reconciling" || unread ? "warn" : "bad"}>{error}</Note> : null}
      {needsReview ? <Note tone="warn">This Hub has not confirmed a review token for these rows. Read the import again before adding.</Note> : null}
      {rec && phase !== "listing" && !saved ? (
        <div className="lk-sect">
          <p className="lk-say" role="status">{headline(rec, phase === "adding" || unread || phase === "done")}</p>
          {rec.rows.length === 0 ? <p className="lk-f2 lk-sm">Nothing was listed there. Check the address, and that the sign-in this machine holds may read it.</p> : <Table rec={rec} busy={busy || unread || !fresh} done={phase === "done"} onAnyway={(name) => void list(rec.place, chosenAnyway(rec, anyway, name))} />}
          {!fresh ? <p className="lk-f2 lk-sm">These results are for {rec.place}. List the new location before adding repositories.</p> : null}
          {disk && phase !== "done" ? <Note tone={tight ? "warn" : "ok"}>{disk}</Note> : null}
          <p className="lk-f2 lk-sm">{rec.said ? rec.said : "Listed: what this sign-in may read."}</p>
          {phase === "stopped" ? <Note tone="warn" icon="alert">The add stopped before it finished. {fresh && left > 0 ? "Choose Continue adding to resume from this list." : "List the repositories again to see what still needs to be added."}</Note> : null}
          {phase === "done" && todo && todo.added + todo.already > 0 && caps?.start === true ? <Note tone="ok" icon="check">Open an added or already connected repository to give it work.</Note> : null}
          {phase === "done" && todo && todo.failed + todo.waiting > 0 ? <Note tone="warn" icon="alert">{todo.failed + todo.waiting} did not go in. Sign in again or free some space if a row says so, then review repositories again; what is added stays.</Note> : null}
        </div>
      ) : null}
      {policy?.state === "preview" ? <Checkbox checked={!skipPolicy} disabled={busy || unread} onChange={v => setSkipPolicy(!v)} label="Save these repositories as an application" /> : null}
      {conflict ? <Note tone="warn">The saved configuration changed while you were editing. Download your draft, discard edits and review the current file before saving.</Note> : null}
      {policy && (policy.state !== "preview" || creating) ? <ApplicationSettings key={policy.id} policy={preview ?? policy} draft={edit}
        folderImport={rec?.kind === "folder"}
        onBaseline={actionable && rec?.review_token === policy.review_token ? baseline : undefined}
        onStart={actionable && caps?.start && caps.act ? onStart : undefined}
        disabled={busy || unread} onReset={() => { setDraft(null); setError(null); }}
        onName={creating && !conflict && namedStarter(policy, policy.name) !== null ? name => {
          const text = namedStarter(policy, name);
          if (text === null) return;
          setDraft(name === policy.name ? null : { id: policy.id, base: policy.revision, starterName: name, text, checked: null });
          setError(null);
        } : undefined}
        onEdit={text => { setDraft({ id: policy.id, base: edit?.base ?? policy.revision, text, checked: null }); setError(null); }} /> : null}
      {phase === "idle" && !rec && !error ? <p className="lk-f2 lk-sm">Review the list first, then connect the repositories as one application. The Hub copies remote repositories onto this machine and keeps them up to date.</p> : null}
      {saved && rec && !edit ? <details className="lk-f2 lk-sm">
        <summary>Import details · {headline(rec, true)}</summary>
        <p className="lk-long">{rec.place}</p>
        <Table rec={rec} busy={busy} done onAnyway={name => void list(rec.place, chosenAnyway(rec, anyway, name))} />
      </details> : null}
      <div className="lk-acts"><Button kind={saved && !edit ? "quiet" : "main"} type="submit" disabled={busy || (!unread && (cannotSave || !!openError || !!restoreError || selectionUnopened || needsReview || where === ""))}>{primary}</Button>
        {saved && !edit ? <Button disabled={busy} onClick={() => {
          setSelected(""); setOpenError(null); keepSelection(""); setRec(null); setPlace(""); setPhase("idle"); setError(null); setAnyway([]); setSkipPolicy(false); refreshHistory();
        }}>Connect another application</Button> : null}
        {saved && !edit && rec ? <Button disabled={busy || unread} onClick={() => void list(rec.place, chosenAnyway(rec, anyway))}>Review as a new list</Button> : null}
      </div>
    </form>
  );
}
