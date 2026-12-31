// Which repositories of an owner build and start their tests: one field to scan, one row per repository. New file: no part shows readiness across repositories.
import { useLive } from "../lib/touch";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { HttpError, authToken } from "../api";
import { forgetRepo, getOrgReady, scanOrg, scanRepo, stopRepo, type OrgReadyAnswer, type OrgReadyRow, type RepoScanScope } from "../lib/org_ready";
import { href } from "../lib/router";
import { Button, Dialog, TextField } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { DataTable, FilterBar, type Column } from "./Table";
import { Empty, Loading, Note, Time, Unread } from "./Status";

const STATE: Record<OrgReadyRow["state"], [string, Weight]> = { ready: ["Ready", undefined], not_yet: ["Blocked", "look"], not_read: ["Unread", "quiet"] };
type ReadinessAnswer = OrgReadyAnswer & { retained_only?: boolean; read_host?: string; rows: (OrgReadyRow & { retained_state?: OrgReadyRow["state"] })[] };
const CODE_HOST = /^[a-z0-9.-]+(?::[0-9]{1,5})?$/;
function pinnedRead(data: ReadinessAnswer, host?: string): ReadinessAnswer {
  if (host && data.read_host !== host) throw new Error("The Hub could not confirm the selected code host for readiness.");
  return data;
}
const STEP: Record<NonNullable<OrgReadyRow["step"]>, string> = { clone: "Getting the code", install: "Installing packages", build: "Building", test: "Starting the tests" };
const since = (at: string): string => {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sameScope = (a: RepoScanScope, b?: RepoScanScope): boolean => !!b && a.repo === b.repo && a.org === b.org &&
  a.project === b.project && a.host === b.host;
const scopeOf = (data: OrgReadyAnswer, repo: string, org?: string): RepoScanScope | undefined => {
  const candidates = data.rows.filter(row => row.repo.toLowerCase() === repo);
  const scope = candidates.length === 1 ? candidates[0]?.scan_scope ?? data.scan_scope : candidates.length === 0 ? data.scan_scope : undefined;
  return scope && data.can.scan_repo === true && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo) && scope.repo === repo &&
    (!org || scope.org === org) && !!scope.org && !!scope.project && /^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(scope.host) &&
    (!data.scan_host || data.scan_host === scope.host) ? scope : undefined;
};
type Review = { scope: RepoScanScope } | { owner: string; host: string };

function nextStep(row: OrgReadyRow, host?: string) {
  if (row.running_since) return null;
  if (row.state === "ready") return host && CODE_HOST.test(host) ? <a className="lk-link lk-tap" href={href.repo(`${host}/${row.repo}`)}
    aria-label={`Open ${row.repo} on ${host}`}>Open repository on {host}</a> : "The repository host could not be confirmed from this result.";
  if (row.inspection === "static_manifest" && row.state === "not_read") return "Review a runnable scan when you are ready to run its build and tests.";
  if (row.missing_secret) return "Check the Hub's package registry credentials before scanning again.";
  if (row.state === "not_yet") return "Fix the first error before scanning again.";
  if (row.first_error === "the repository is archived") return "Choose an active repository.";
  if (row.first_error === "the repository has no commits") return "Scan after the repository has its first commit.";
  if (row.first_error === "no test command was found in it") return "Set up a test command the scan can discover.";
  if (row.first_error?.startsWith("it could not be cloned:")) return "Check whether the scan machine can clone this repository.";
  if (!row.first_error) return "A scan will read the default branch and check its build and test setup.";
  return "Review the first error and retry the scan.";
}

export function OrgReady({ org, repo, host }: { org?: string; repo?: string; host?: string }) {
  const name = repo?.toLowerCase();
  return <Readiness key={JSON.stringify([org, name, host])} org={org} repo={name} host={host} />;
}

function Readiness({ org, repo, host }: { org?: string; repo?: string; host?: string }) {
  const [data, setData] = useState<ReadinessAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const sequence = useRef(0);
  const action = useRef(false);
  const load = useCallback(async () => {
    if (action.current) return;
    const asked = ++sequence.current, signIn = authToken();
    try {
      const d = pinnedRead(await getOrgReady(org, repo, true), host);
      if (asked === sequence.current && signIn === authToken()) { setData(d); setFailed(null); }
    } catch (e) {
      if (asked === sequence.current && signIn === authToken()) { if (host) setData(null); setFailed(why(e)); }
    }
  }, [org, repo, host]);
  useEffect(() => {
    setData(null); setFailed(null); setOwner(""); setQuery(""); setBusy(false); setReview(null); setUncertain(false); action.current = false;
    void load();
    return () => { sequence.current++; };
  }, [load]);
  useEffect(() => {
    const connection = () => { setOnline(navigator.onLine); setReview(null); if (navigator.onLine) void load(); };
    window.addEventListener("online", connection);
    window.addEventListener("offline", connection);
    return () => { window.removeEventListener("online", connection); window.removeEventListener("offline", connection); };
  }, [load]);
  useLive(load, 5000, !!data?.scanning && !busy);
  const act = (send: () => Promise<OrgReadyAnswer>): void => {
    if (action.current) return;
    const asked = ++sequence.current, signIn = authToken();
    action.current = true;
    setBusy(true);
    send().then((d) => asked === sequence.current && signIn === authToken() && (org || repo) ? getOrgReady(org, repo, true) : d).then((d) => {
      if (asked === sequence.current && signIn === authToken()) { setData(pinnedRead(d, host)); setFailed(null); }
    }).catch((e) => { if (asked === sequence.current && signIn === authToken()) { if (host) setData(null); setFailed(why(e)); } })
      .finally(() => { if (asked === sequence.current) { action.current = false; setBusy(false); } });
  };
  const start = (): void => {
    if (!review || action.current || uncertain || !online || !navigator.onLine) return;
    const scope = review, asked = ++sequence.current, signIn = authToken();
    let submitted = false;
    action.current = true;
    setBusy(true);
    setFailed(null);
    void (async () => {
      if ("scope" in scope) {
        const target = scope.scope;
        const current = await getOrgReady(target.org, target.repo, true);
        if (asked !== sequence.current || authToken() !== signIn || !navigator.onLine) return;
        if (!sameScope(target, scopeOf(current, target.repo, target.org)) || current.scanning ||
            current.rows.some(row => row.repo.toLowerCase() === target.repo && row.running_since)) {
          setFailed("The repository scope or scan state changed. Refresh readiness before reviewing another scan.");
          return;
        }
        submitted = true;
        const reply = await scanRepo(target);
        if (!sameScope(target, reply.scoped_scan ?? reply.scan_scope) || !reply.generation) throw new Error("The Hub did not confirm this exact scan.");
      } else {
        const current = await getOrgReady(undefined, undefined, true);
        if (asked !== sequence.current || authToken() !== signIn || !navigator.onLine) return;
        if (!current.can.scan || current.scanning || current.scan_host !== scope.host) {
          setFailed("The scan host or permission changed. Refresh readiness to review the scope again.");
          return;
        }
        submitted = true;
        await scanOrg(scope.owner, scope.host);
      }
      const current = await getOrgReady(org, repo, true);
      if (asked === sequence.current && authToken() === signIn) setData(pinnedRead(current, host));
    })().catch((e: unknown) => {
      if (asked !== sequence.current || authToken() !== signIn) return;
      if (submitted && (!(e instanceof HttpError) || e.status < 400 || e.status === 408 || e.status >= 500)) setUncertain(true);
      if (host) setData(null);
      setFailed(why(e));
    }).finally(() => {
      if (asked !== sequence.current) return;
      action.current = false;
      setBusy(false);
      setReview(null);
    });
  };
  if (!data) return failed ? <Unread what="Repository readiness could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading repository readiness" />;
  const scanOwner = owner.trim() || data.owner || "";
  const search = query.trim().toLowerCase();
  const rows = data.rows.filter((r) => (repo ? r.repo.toLowerCase() === repo : r.repo.toLowerCase().includes(search)));
  const selection = repo ? scopeOf(data, repo, org) : undefined;
  const available = online && !failed && !uncertain && !data.scanning;
  const reviewRepo = (scope: RepoScanScope) => setReview({ scope });
  const scanAgain = data.rows.length > 0 && data.owner?.toLowerCase() === scanOwner.toLowerCase();
  const scan = (e: FormEvent): void => {
    e.preventDefault();
    if (data.can.scan && data.scan_host && available && !busy && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(scanOwner))
      setReview({ owner: scanOwner, host: data.scan_host });
  };
  const columns: Column<ReadinessAnswer["rows"][number]>[] = [
    { key: "repo", label: "Repository", cell: (r) => r.repo },
    { key: "state", label: "State", w: 120, cell: (r) => (data.retained_only ? <StateWord word={r.retained_state ? `Last record: ${STATE[r.retained_state][0]}` : "Unread"} weight="quiet" /> :
      r.running_since ? <StateWord word="Running" /> :
      !available && (failed || !online) ? <StateWord word="Last result" weight="quiet" /> :
        r.state === "not_read" && r.inspection === "static_manifest" ? <StateWord word="Manifest inspected" weight="quiet" /> :
          <StateWord word={STATE[r.state][0]} weight={STATE[r.state][1]} />) },
    ...(data.rows.some((r) => r.running_since) ? [{ key: "now", label: "Now", cell: (r: OrgReadyRow) => (r.running_since ? `${r.step ? STEP[r.step] : "Starting"}, ${since(r.running_since)}` : "") }] : []),
    { key: "error", label: "First error", cell: (r) => (r.running_since || r.inspection === "static_manifest" ? "" : r.first_error ?? "") },
    ...(data.rows.some((r) => r.missing_secret) ? [{ key: "secret", label: "Missing secret", cell: (r: OrgReadyRow) => r.missing_secret ?? "" }] : []),
    { key: "recipe", label: "Recipe file", w: 150, cell: (r) => (r.recipe_file ? <span title={r.recipe_file}>{r.recipe_file.split("/").pop()}</span> : "") },
    { key: "read", label: "Evidence", cell: (r) => r.commit ? <>
      <code>{r.commit.slice(0, 12)}</code> <Time at={r.at} />
      {r.inspection === "static_manifest" ? <p>Build and tests unchecked.{r.test_cmd ? <> Test command found <code>{r.test_cmd}</code>.</> : null}</p> : null}
    </> : null },
    { key: "next", label: "Next step", cell: (r) => data.retained_only || (repo && r.state === "ready" && !r.running_since) ? null :
      r.inspection === "static_manifest" && !scopeOf(data, r.repo.toLowerCase(), org) ? "Ask the Hub owner to review a runnable scan." :
        nextStep(r, r.completed_scan_id ? r.scan_scope?.host ?? data.read_host : undefined) },
    ...(!repo && data.can.scan_repo ? [{ key: "scope", label: "Scan action", cell: (r: OrgReadyRow) => {
      const scope = scopeOf(data, r.repo.toLowerCase(), org);
      return scope && !r.running_since ? <Button small disabled={!available || busy} aria-label={`Review scan for ${r.repo}`} onClick={() => reviewRepo(scope)}>Review scan</Button> : null;
    } }] : []),
    ...(data.rows.some((r) => r.can_stop && r.scan_id) ? [{ key: "stop", label: "Scan control", w: 100, cell: (r: OrgReadyRow) => (r.can_stop && r.scan_id ? <Button small disabled={busy || !online || !!failed} aria-label={`Stop scan of ${r.repo}`} onClick={() => act(() => stopRepo(r.repo, r.scan_id))}>Stop</Button> : null) }] : []),
    ...(!repo && !org && data.can.forget ? [{ key: "forget", label: "Result action", w: 100, cell: (r: OrgReadyRow) => <Button small disabled={!available || busy || !!r.running_since} aria-label={`Forget readiness result for ${r.repo}`} onClick={() => act(() => forgetRepo(r.repo))}>Forget</Button> }] : []),
  ];
  return (
    <section className="lk-sect" aria-label="Repository readiness">
      <h2>Repository readiness{repo ? "" : data.owner ? ` for ${data.owner}` : ""}</h2>
      {!repo || data.retained_only || (rows.length === 1 && data.rows.length === 1) ? <p className="lk-f2" role={data.scanning ? "status" : undefined}>{data.say}</p> : null}
      {!repo && data.repositories ? <p className="lk-f2 lk-sm">{data.repositories.say}</p> : null}
      {!repo && data.attempts?.total ? <p className="lk-f2 lk-sm">Latest scan of each repository: {data.attempts.total} tried, {data.attempts.finished} finished, {data.attempts.running} running, {data.attempts.stopped} stopped, {data.attempts.closed_without_result} closed without a result.</p> : null}
      {!repo && data.attempts?.earlier?.total ? <p className="lk-f2 lk-sm">Earlier tries: {data.attempts.earlier.total}, {data.attempts.earlier.finished} finished, {data.attempts.earlier.stopped} stopped, {data.attempts.earlier.closed_without_result} closed without a result.</p> : null}
      {failed ? <Unread what="The readiness update could not be confirmed." details={failed} retry={() => { void load(); }} /> : null}
      {!online ? <Note>Offline. Any visible results are from the last successful read.</Note> : null}
      {uncertain ? <Note>The Hub did not confirm whether the scan started. Check its progress before requesting another scan.</Note> : null}
      {selection ? <Button disabled={!available || busy} onClick={() => reviewRepo(selection)}>Review readiness scan</Button> : null}
      {data.retained_only ? <p>From an authorized local checkout, <code>loki onboard</code> can inspect the current manifest without running the build or tests. This Hub has no project-scoped scan for this repository.</p> : null}
      {repo && !selection && !data.scanning && !data.retained_only ? <p className="lk-f2">{data.can.scan_repo ?
        "Confirm this repository is registered to one project on the Hub’s GitHub host before scanning." :
        "Ask the Hub owner to review readiness on the machine that runs this Hub."}</p> : null}
      {!repo && !org && data.can.scan && data.scan_host ? (
        <form className="lk-block" onSubmit={scan}>
          {org ? null : <TextField kind="code" label="Organisation or owner" value={owner} placeholder={data.owner ?? ""} onChange={(e) => setOwner(e.target.value)} />}
          <Button type="submit" busy={busy} disabled={!available || !scanOwner}>{scanAgain ? "Review owner rescan" : "Review owner scan"}</Button>
        </form>
      ) : null}
      {!repo && data.rows.length ? <FilterBar filters={[]} search={{ value: query, onChange: setQuery, placeholder: "Search readiness repositories" }} /> : null}
      <DataTable label="Repository readiness" columns={columns} rows={rows} rowId={(r) => r.repo} wrap empty={search ? <Empty small title="No readiness results match" action={<Button small onClick={() => setQuery("")}>Clear search</Button>} /> : <Empty small title={data.retained_only ? "No retained readiness result" : repo ? "Readiness unread" : "No readiness results yet"}>{data.scanning ? "Waiting for repository results." : "Results appear here after an authorized scan."}</Empty>} />
      {review ? <Dialog title={"scope" in review ? "Review one repository scan" : "Review owner scan"} slim
        onClose={() => { if (!action.current) setReview(null); }}
        foot={<><Button disabled={busy} onClick={() => setReview(null)}>Cancel</Button><Button kind="main" busy={busy} disabled={!available} onClick={start}>Start scan</Button></>}>
        {"scope" in review ? <dl>
          <dt>Repository</dt><dd>{review.scope.repo}</dd><dt>GitHub host</dt><dd>{review.scope.host}</dd>
          <dt>Hub organisation</dt><dd>{review.scope.org}</dd><dt>Project</dt><dd>{review.scope.project}</dd>
        </dl> : <p>GitHub owner <strong>{review.owner}</strong> on <strong>{review.host}</strong>. This can scan multiple repositories.</p>}
        <p>The Hub copies code into a scratch checkout. It may download dependencies and run repository build and test commands on this machine using its configured access.</p>
      </Dialog> : null}
    </section>
  );
}
