// What Loki knows about your repositories, where each fact came from and what is stale (#knowledge, and the Knowledge tab of one repository). Drawn from GET /v1/knowledge
// and GET /v1/knowledge/facts. A fact is text somebody else wrote: it is drawn as text, and its link only when it is https.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { getFacts, getKnownSources, HttpError, syncKnowledge, type FactsAnswer, type FactState, type KnownFact, type KnownSource, type KnownSources, type KnownDependency } from "../api";
import { setFactTerms } from "../client/knowledge";
import { day, safeHttpsHref } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { Button, Fold, FoldLine, TextField, Tip, type AboutLineProps } from "./Controls";
import { filtersOf } from "./Repos";
import { BuiltChapters } from "./Book";
import { CouldNotRead } from "./Holes";
import { hasLocalRehearsalLearning, Learning, LocalRehearsalLearning, OfflineLearning } from "./Learning";
import { KnowledgeFolder } from "./KnowledgeFolder";
import { repoId, SystemMap } from "./SystemMap";
import { firstSentence } from "./QuestionCard";
import { Tile, Tiles } from "./Chart";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";
import { DataTable, FilterBar, type Column } from "./Table";
import { StateWord, type Weight } from "./LabelWord";

const KIND: Record<KnownSource["kind"], string> = { code: "Repository on this computer", code_host: "Issues and reviews", tracker: "Tickets", documents: "Documents" };
const STATE: Record<FactState, { word: string; weight?: Weight; means: string }> = {
  current: { word: "Fresh", means: "Nothing it is about has changed since." },
  stale: { word: "Stale", weight: "look", means: "What it is about has changed since. It is marked whenever it is used." },
  retired: { word: "Retired", weight: "quiet", means: "Its check failed, or it was taken back. It is not used any more." },
};
const s = (n: number): string => (n === 1 ? "" : "s");
/** The page of GET /v1/knowledge/facts. A search by words counts no further than the page it sends. */
const SEARCH_PAGE = 50;

const measure = (label: string, m: { cases: number; served: number } | null): ReactNode => (
  <Tile label={label} state={m ? "value" : "missing"} value={m ? m.served : undefined} sample={m ? `of ${m.cases} planted case${s(m.cases)}` : "The check has not run on this computer."} />
);

export function sourceColumns(onSync: (id: string | null) => void, busy: string | null): Column<KnownSource>[] {
  return [
    { key: "name", label: "Source", cell: (x) => <><a className="lk-name lk-cut" href={`#knowledge?source=${encodeURIComponent(x.name)}`}>{x.name}</a>{x.owners?.length ? <span className="lk-line lk-xs">Owned by {x.owners.map((o) => o.owner).join(", ")} ({x.owners[0]!.source})</span> : null}{x.behind || x.note ? <span className="lk-f3 lk-xs"> {x.behind ? "It has changed since it was read. " : ""}{x.note ?? ""}</span> : null}</> },
    { key: "kind", label: "Kind", w: 200, from: 1280, cell: (x) => KIND[x.kind] ?? x.kind },
    { key: "read", label: "Read", w: 112, cell: (x) => (x.synced_at ? <Time at={x.synced_at} /> : "never") },
    { key: "fresh", label: "Fresh", w: 80, num: true, cell: (x) => x.items.current },
    { key: "stale", label: "Stale", w: 80, num: true, cell: (x) => x.items.stale },
    { key: "retired", label: "Retired", w: 88, num: true, from: 1280, cell: (x) => x.items.retired },
    { key: "act", label: "", w: 96, num: true, cell: (x) => <span className="lk-late"><Button small disabled={busy !== null} onClick={() => onSync(x.id)}>Read again</Button></span> },
  ];
}

/** The owner and dates under a learned fact, and, where the server allows it, the three fields to change them in place. */
function Terms({ f, onSaved }: { f: KnownFact; onSaved: () => void }) {
  const [edit, setEdit] = useState<{ owner: string; review_by: string; expires: string } | null>(null);
  const opened = useRef({ owner: "", review_by: "", expires: "" });
  const [busy, setBusy] = useState(false), [why, setWhy] = useState<string | null>(null);
  if (f.kind !== "fact" && f.kind !== "rule" && f.kind !== "decision") return null;
  const gone = f.expired ? <span className="lk-line lk-xs">{f.expires ? `Expired on ${f.expires}.` : "Expired."} No run brief includes it.</span> : null;
  if (f.owner === undefined) return <>{gone}<span className="lk-f3 lk-xs lk-line">Not available on this Hub yet</span></>;
  const save = (): void => {
    const had = opened.current;
    const changed = Object.fromEntries(Object.entries(edit!).filter(([k, v]) => v !== had[k as keyof typeof had]).map(([k, v]) => [k, v || null]));
    if (Object.keys(changed).length === 0) return setEdit(null);
    setBusy(true);
    setWhy(null);
    setFactTerms(f.id, changed).then(() => { setEdit(null); onSaved(); }, (e: Error) => setWhy(e.message)).finally(() => setBusy(false));
  };
  const field = (k: "owner" | "review_by" | "expires", label: string, type: "text" | "date") => <TextField label={label} type={type} value={edit![k]} disabled={busy} onChange={(e) => setEdit({ ...edit!, [k]: e.target.value })} />;
  return (
    <>
      {gone}
      <span className="lk-f3 lk-xs lk-line">{[f.owner ? `Owner ${f.owner}` : "No owner", f.review_by ? `Review by ${f.review_by}` : "No review date", f.expires ? `Last day ${f.expires}` : "No last day"].join(" · ")}</span>
      {f.terms_why ? <span className="lk-f3 lk-xs lk-line">{f.terms_why}</span> : null}
      {edit ? <div>
        {field("owner", "Owner", "text")}
        {field("review_by", "Review by", "date")}
        {field("expires", "Last day", "date")}
        <Button small kind="main" busy={busy} onClick={save}>Save</Button> <Button small disabled={busy} onClick={() => { setEdit(null); setWhy(null); }}>Cancel</Button>
        {why ? <Note tone="bad">{why}</Note> : null}
      </div> : f.can?.terms ? <div><Button small onClick={() => { opened.current = { owner: f.owner ?? "", review_by: f.review_by ?? "", expires: f.expires ?? "" }; setEdit(opened.current); }}>Edit</Button></div> : null}
    </>
  );
}

const factColumns = (onSaved: () => void): Column<KnownFact>[] => [
  { key: "fact", label: "Fact", cell: (f) => {
    const link = safeHttpsHref(f.url), title = firstSentence(f.title, 160), more = f.text.trim() !== f.title.trim() || title !== f.title.trim();
    return (
      <>
        {link ? <a className="lk-name" href={link} target="_blank" rel="noopener noreferrer">{title}</a> : <span className="lk-name">{title}</span>}
        <Terms f={f} onSaved={onSaved} />
        {f.state !== "current" && f.why_stale && !(f.expired && f.why_stale.startsWith("expired on ")) ? <span className="lk-f3 lk-xs lk-line">{f.why_stale}</span> : null}
        {more || f.path ? <details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{[f.path, more ? f.text.slice(0, 2000) : null].filter(Boolean).join("\n\n")}</pre></details> : null}
      </>
    );
  } },
  { key: "source", label: "Source", w: 200, from: 1280, cell: (f) => f.source },
  { key: "date", label: "Changed", w: 120, cell: (f) => day(f.date) || <Tip text="Not dated"><span className="lk-f3">-</span></Tip> },
  { key: "commit", label: "Commit", w: 96, from: 1400, cell: (f) => (f.commit ? <span className="lk-mono">{f.commit.slice(0, 7)}</span> : <Tip text="No commit"><span className="lk-f3">-</span></Tip>) },
  { key: "state", label: "State", w: 112, cell: (f) => <Tip text={STATE[f.state].means}><StateWord word={STATE[f.state].word} weight={STATE[f.state].weight} /></Tip> },
];

/** Show uncertain observations first. Never present a candidate target as an observed dependency. */
function Dependencies({ map, scope }: { map: KnownSources; scope?: string }) {
  const [open, setOpen] = useState(false), [limit, setLimit] = useState(20);
  const inScope = (e: KnownDependency): boolean => !scope || e.from === scope || e.to === scope;
  const edges = map.edges?.filter(inScope) ?? [], review = map.unresolved?.filter(inScope) ?? [];
  const events = map.events?.filter((e) => !scope || e.producer === scope || e.consumer === scope) ?? [];
  const count = edges.length + review.length + events.length;
  if (map.edges === undefined && map.unresolved === undefined && !events.length) return null;
  const behind = new Set(map.sources.filter((x) => x.behind).map((x) => x.name));
  const link = (name: string) => <a className="lk-name" href={`#knowledge?source=${encodeURIComponent(name)}`}>{name}</a>;
  const rows = [...review, ...events.map((e): KnownDependency => ({ kind: "event", from: e.producer, to: e.consumer, name: e.project + "/" + e.topic, path: e.path + " · Row " + e.row + " · " + e.observed_at, line: 0 })), ...edges];
  const file = (path: string) => /^(\/|[a-z]:\\)/i.test(path) ? path.split(/[/\\]/).pop() : path;
  return <>
    <Fold label="Service dependencies" count={count} open={open} onToggle={() => setOpen((v) => !v)} />
    {review.length && !open ? <p className="lk-xs lk-long"><StateWord word={`${review.length} to review`} weight="look" /> {review[0]!.name}</p> : null}
    {open ? <div className="lk-rows">
      <p className="lk-f3 lk-xs">{count ? "Each row cites a declaration or a trace. Review uncertain matches before removing an interface." : "No dependencies found in these sources. Unconnected services and runtime calls can be missing."}</p>
      {rows.slice(0, limit).map((e, i) => (
        <div key={i} className="lk-block"><p className="lk-long">
          {i < review.length ? <><StateWord word="Needs review" weight="look" /> {[...new Set([e.from, e.to].filter(Boolean))].join(" and ")}. {e.name}</>
            : e.kind === "event" ? <>Event report. {link(e.from)} sent {e.name} to {link(e.to)}. For review only.</>
            : <>{link(e.from)} {e.kind === "trace" ? "called" : "uses"} {link(e.to)}{e.kind === "trace" ? null : ` through ${e.name}`}</>}
          <span title={e.path} className="lk-line lk-f3 lk-xs">{i < review.length ? "Evidence" : e.kind} · {file(e.path)}{e.line ? `:${e.line}` : ""}{behind.has(e.from) || behind.has(e.to) ? " · Source changed since indexing" : ""}</span>
        </p></div>
      ))}
      {count > limit ? <Button small onClick={() => setLimit((n) => n + 20)}>Show more dependencies</Button> : null}
    </div> : null}
  </>;
}

export interface KnowledgeViewProps {
  map?: KnownSources; scope?: string;
  sources: readonly KnownSource[] | null; facts: FactsAnswer | null; /** status 409: who may read a source was checked too long ago */ err: { status: number; message: string } | null; loading: boolean;
  busy: string | null; msg: { t: string; bad: boolean } | null; onSync: (id: string | null) => void; onRetry: () => void; onMore: () => void; filtered: boolean; onClear?: () => void; /** the facts were searched by words: a full page is then not the total */ words?: boolean; bar?: ReactNode;
}
/** The page, pure in its props. */
export function KnowledgeView({ sources, map, scope, facts, err, loading, busy, msg, onSync, onRetry, onMore, filtered, onClear, words = false, bar = null }: KnowledgeViewProps) {
  const [fold, setFold] = useState(false);
  const said = msg ? <Note tone={msg.bad ? "bad" : "ok"}>{msg.t}</Note> : null;
  let body: ReactNode;
  if (err?.status === 403 || err?.status === 404) body = <Empty icon="lock" title="Not shown from here" action={<Button href="#work">See all work</Button>}>What Loki knows is read from the computer that runs this Hub, by the person it belongs to. Open the Hub there.</Empty>;
  else if (err?.status === 409) body = <><Empty icon="clock" title="Checked too long ago" action={<Button kind="main" busy={busy !== null} onClick={() => onSync(null)}>Read them again</Button>}>Who may read these sources was checked too long ago, so nothing is shown until it is checked again.</Empty><details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{err.message}</pre></details>{said}</>;
  else if (err && !facts) body = <ErrorNote what={err.message} who="The Hub may be down." action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (!sources || !facts) body = <Loading what="Reading what is known" rows={5} />;
  else if (sources.length === 0) body = <Empty icon="book" title="Nothing to learn from yet">Loki has not been connected to a folder or a place such as a code host to learn from. <a href={href.hub("repos")}>Add a repository</a>.</Empty>;
  else body = (
    <>
      <div className="lk-pad">
      <Tiles flat>{measure("Stale facts given as true", facts.measured?.stale ?? null)}{measure("Facts shown to someone who may not read them", facts.measured?.leaks ?? null)}</Tiles>
      {facts.measured ? <p className="lk-f3 lk-xs">Measured <Time at={facts.measured.at} /> on cases Loki plants to catch itself. They say nothing about the facts below.</p> : null}
      {said}
      {map ? <Dependencies map={map} scope={scope} /> : null}
      {map ? <SystemMap scope={scope} /> : null}
      <Fold label="Where it comes from" open={fold} onToggle={() => setFold((o) => !o)} count={sources.length} />
      {fold ? <><DataTable label="Sources" flush columns={sourceColumns(onSync, busy)} rows={[...sources]} rowId={(x) => x.id} summary={(x) => ({ title: x.name, facts: `${KIND[x.kind] ?? x.kind} · ${x.items.current} fresh · ${x.items.stale} stale` })} />
        <div><Button small busy={busy === "all"} disabled={busy !== null} onClick={() => onSync(null)}>Read all again</Button></div></> : null}
      </div>
      {bar}
      <div className="lk-scroll lk-pad" tabIndex={0} role="group" aria-label="What is known">
        <DataTable label="What is known" flush columns={factColumns(onRetry)} rows={facts.facts} rowId={(f) => f.id} wrap onNeedMore={facts.next_cursor && !loading ? onMore : undefined}
          empty={<Empty icon="book" title={filtered ? "No fact matches" : "Nothing was learned yet"} action={filtered ? <Button onClick={onClear}>Clear the filters</Button> : <Button busy={busy !== null} onClick={() => onSync(null)}>Read the sources again</Button>}>{filtered ? "Clear a filter to see more." : "Nothing was learned from these sources yet."}</Empty>}
          summary={(f) => ({ title: firstSentence(f.title, 160), facts: f.source, right: <StateWord word={STATE[f.state].word} weight={STATE[f.state].weight} /> })} />
        {facts.next_cursor ? <p className="lk-f3 lk-xs" role="status">{loading ? "Loading more" : `Showing ${facts.facts.length} of ${facts.total}. Scroll for more.`}</p> : <p className="lk-f3 lk-xs">{words && facts.facts.length >= SEARCH_PAGE ? `${SEARCH_PAGE} or more facts match. The first ${SEARCH_PAGE} are shown: add words to narrow them.` : `${facts.total} fact${s(facts.total)}.`} Fresh: nothing it is about has changed. Stale: it has. Retired: its check failed, so it is not used.</p>}
      </div>
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
    </>
  );
  return <>{body}</>;
}

const errOf = (e: unknown): { status: number; message: string } => ({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
/** The sources named for one repository. */
export const mineOf = (repo: string, sources: readonly KnownSource[]): KnownSource[] => {
  const exact = sources.filter((x) => (x.kind === "code" || x.kind === "code_host") && repoId(x.name) === repoId(repo));
  return exact.sort((a, b) => Number(a.kind !== "code") - Number(b.kind !== "code"));
};

/** noCopy: this Hub has no copy of the repository, so the one line that says so stands for every part that reads its files. */
export function KnowledgeLine({ noCopy = false, ...p }: AboutLineProps & { noCopy?: boolean }) {
  const exactLearning = p.open && !p.folder && p.repo.includes("/") && hasLocalRehearsalLearning();
  const [n, setN] = useState<number | null>(null), [broken, setBroken] = useState(false), [again, setAgain] = useState(0);
  useEffect(() => {
    if (exactLearning) return;
    let live = true;
    setBroken(false);
    getKnownSources().then((a) => { if (live) setN(mineOf(p.repo, a.sources).length); }, () => { if (live) setBroken(true); });
    return () => { live = false; };
  }, [p.repo, p.open, again, exactLearning]);
  const quiet = n === null && broken ? <CouldNotRead onRetry={() => setAgain((k) => k + 1)} /> : noCopy && n === 0 ? <>Add its repository to read this. <a href={href.hub("repos")}>Open Repositories</a></> : null;
  return (
    <FoldLine label="What Loki knows" state={!exactLearning && n ? `${n} source${n === 1 ? "" : "s"} read` : null}
      quiet={exactLearning ? undefined : quiet} open={p.open} onToggle={p.onToggle}>
      {exactLearning ? <LocalRehearsalLearning repo={p.repo} /> : p.open ? <>
        {p.repo.includes("/") && !p.folder ? <OfflineLearning repo={p.repo} /> : null}
        {p.repo.includes("/") && !p.folder && !noCopy ? <Learning key={p.repo} repo={p.repo} /> : null}
        {noCopy ? null : <KnowledgeFolder key={`folder ${p.repo}`} repo={p.repo} />}
        {n === 0 ? null : <Knowledge key={p.repo} repo={p.repo} />}
        <BuiltChapters repo={p.repo} />
      </> : null}
    </FoldLine>
  );
}

/** repo: one repository (its About line draws this); the sources and facts shown are the ones named for it. */
export function Knowledge({ repo }: { repo?: string } = {}) {
  const route = useRoute();
  const [map, setMap] = useState<KnownSources>();
  const sources = map?.sources ?? null;
  const [facts, setFacts] = useState<FactsAnswer | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  const turn = useRef(0);
  const mine = repo && sources ? mineOf(repo, sources) : null;
  const specs = [
    ...(repo && (mine?.length ?? 0) < 2 ? [] : [{ key: "source", label: "Source", options: (mine ?? sources ?? []).map((x) => ({ value: x.name, label: x.name })) }]),
    { key: "state", label: "State", options: (Object.keys(STATE) as FactState[]).map((k) => ({ value: k, label: STATE[k].word.toLowerCase() })) },
  ];
  const keys = new Set(["source", "state", "q"]), values: Record<string, string> = Object.fromEntries(Object.entries(route.query ?? {}).filter(([k, v]) => keys.has(k) && v));
  const key = JSON.stringify([repo, values]);
  // setQuery writes the whole query, so what is not being changed is carried
  const set = (q: Record<string, string | null>): void => setQuery({ ...route.query, ...q });
  const scoped = (rows: KnownSource[]) => {
    if (!repo) return values;
    const allowed = mineOf(repo, rows);
    const source = allowed.find((x) => x.name === values["source"]) ?? allowed[0];
    return source ? { ...values, source: source.name } : null;
  };
  useEffect(() => {
    const my = ++turn.current;
    setLoading(true);
    // typing in the search box asks once it rests
    const t = setTimeout(() => {
      getKnownSources().then(async (a) => {
        if (my !== turn.current) return;
        const query = scoped(a.sources);
        const b = query ? await getFacts(query) : null;
        if (my !== turn.current) return;
        setMap(a);
        setFacts(b);
        setErr(null);
      }).catch((e: unknown) => { if (my === turn.current) setErr(errOf(e)); }).finally(() => { if (my === turn.current) setLoading(false); });
    }, 200);
    return () => { clearTimeout(t); ++turn.current; };
  }, [key, again]); // eslint-disable-line react-hooks/exhaustive-deps -- key holds values
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  const more = (): void => {
    const query = scoped(sources ?? []);
    if (!query || loading) return;
    const my = turn.current;
    setLoading(true);
    getFacts(query, facts?.next_cursor ?? null).then((x) => {
      if (my === turn.current) setFacts((had) => (had ? { ...x, facts: [...had.facts, ...x.facts] } : x));
    }).catch((e: unknown) => { if (my === turn.current) setErr(errOf(e)); }).finally(() => { if (my === turn.current) setLoading(false); });
  };
  const sync = (id: string | null): void => {
    setBusy(id ?? "all");
    setMsg({ t: "Reading the sources again. A large repository can take some minutes.", bad: false });
    syncKnowledge(id).then(() => setMsg({ t: "Read again.", bad: false }), (e: Error) => setMsg({ t: e.message, bad: true })).finally(() => { setBusy(null); retry(); });
  };
  if (repo && mine && mine.length === 0 && !loading) return <Empty small icon="book" title="No facts have been read from its sources yet" action={<Button href={href.hub("repos")}>Open Repositories</Button>}>Add its repository, and Loki reads its facts from there.</Empty>;
  return <KnowledgeView sources={mine ?? sources} map={map} scope={scoped(sources ?? [])?.["source"]} facts={facts} err={err} loading={loading} busy={busy} msg={msg} onSync={sync} onRetry={retry} onMore={more} filtered={Object.keys(values).length > 0} words={!!values["q"]?.trim()} onClear={() => setQuery(Object.fromEntries([...keys].map((k) => [k, null])))}
    bar={<FilterBar filters={filtersOf(specs, route.query, setQuery)} search={{ value: values["q"] ?? "", onChange: (v) => setQuery({ q: v || null }), placeholder: "Search facts" }} />} />;
}
