// What Loki knows about your repositories, where each fact came from and what is stale (#knowledge, and the Knowledge tab of one repository). Drawn from GET /v1/knowledge
// and GET /v1/knowledge/facts. A fact is text somebody else wrote: it is drawn as text, and its link only when it is https.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { getFacts, getKnownSources, HttpError, syncKnowledge, type FactsAnswer, type FactState, type KnownFact, type KnownSource } from "../api";
import { day, safeHttpsHref } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { Button, Fold, FoldLine, Tip, type AboutLineProps } from "./Controls";
import { filtersOf } from "./Repos";
import { BuiltChapters } from "./Book";
import { CouldNotRead } from "./Holes";
import { Learning } from "./Learning";
import { KnowledgeFolder } from "./KnowledgeFolder";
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

const measure = (label: string, m: { cases: number; served: number } | null): ReactNode => (
  <Tile label={label} state={m ? "value" : "missing"} value={m ? m.served : undefined} sample={m ? `of ${m.cases} planted case${s(m.cases)}` : "The check has not run on this computer."} />
);

export function sourceColumns(onSync: (id: string | null) => void, busy: string | null): Column<KnownSource>[] {
  return [
    { key: "name", label: "Source", cell: (x) => <><a className="lk-name lk-cut" href={`#knowledge?source=${encodeURIComponent(x.name)}`}>{x.name}</a>{x.behind || x.note ? <span className="lk-f3 lk-xs"> {x.behind ? "It has changed since it was read. " : ""}{x.note ?? ""}</span> : null}</> },
    { key: "kind", label: "Kind", w: 200, from: 1280, cell: (x) => KIND[x.kind] ?? x.kind },
    { key: "read", label: "Read", w: 112, cell: (x) => (x.synced_at ? <Time at={x.synced_at} /> : "never") },
    { key: "fresh", label: "Fresh", w: 80, num: true, cell: (x) => x.items.current },
    { key: "stale", label: "Stale", w: 80, num: true, cell: (x) => x.items.stale },
    { key: "retired", label: "Retired", w: 88, num: true, from: 1280, cell: (x) => x.items.retired },
    { key: "act", label: "", w: 96, num: true, cell: (x) => <span className="lk-late"><Button small disabled={busy !== null} onClick={() => onSync(x.id)}>Read again</Button></span> },
  ];
}

const factColumns: Column<KnownFact>[] = [
  { key: "fact", label: "Fact", cell: (f) => {
    const link = safeHttpsHref(f.url), title = firstSentence(f.title, 160), more = f.text.trim() !== f.title.trim() || title !== f.title.trim();
    return (
      <>
        {link ? <a className="lk-name" href={link} target="_blank" rel="noopener noreferrer">{title}</a> : <span className="lk-name">{title}</span>}
        {f.state !== "current" && f.why_stale ? <span className="lk-f3 lk-xs lk-line">{f.why_stale}</span> : null}
        {more || f.path ? <details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{[f.path, more ? f.text.slice(0, 2000) : null].filter(Boolean).join("\n\n")}</pre></details> : null}
      </>
    );
  } },
  { key: "source", label: "Source", w: 200, from: 1280, cell: (f) => f.source },
  { key: "date", label: "Changed", w: 120, cell: (f) => day(f.date) || <Tip text="Not dated"><span className="lk-f3">-</span></Tip> },
  { key: "commit", label: "Commit", w: 96, from: 1400, cell: (f) => (f.commit ? <span className="lk-mono">{f.commit.slice(0, 7)}</span> : <Tip text="No commit"><span className="lk-f3">-</span></Tip>) },
  { key: "state", label: "State", w: 112, cell: (f) => <Tip text={STATE[f.state].means}><StateWord word={STATE[f.state].word} weight={STATE[f.state].weight} /></Tip> },
];

export interface KnowledgeViewProps {
  sources: readonly KnownSource[] | null; facts: FactsAnswer | null; /** status 409: who may read a source was checked too long ago */ err: { status: number; message: string } | null; loading: boolean;
  busy: string | null; msg: { t: string; bad: boolean } | null; onSync: (id: string | null) => void; onRetry: () => void; onMore: () => void; filtered: boolean; bar?: ReactNode;
}
/** The page, pure in its props. */
export function KnowledgeView({ sources, facts, err, loading, busy, msg, onSync, onRetry, onMore, filtered, bar = null }: KnowledgeViewProps) {
  const [fold, setFold] = useState(false);
  const said = msg ? <Note tone={msg.bad ? "bad" : "ok"}>{msg.t}</Note> : null;
  let body: ReactNode;
  if (err?.status === 403 || err?.status === 404) body = <Empty icon="lock" title="Not shown from here" action={<Button href="#work">See all work</Button>}>What Loki knows is read from the computer that runs this Hub, by the person it belongs to. Open the Hub there.</Empty>;
  else if (err?.status === 409) body = <><Empty icon="clock" title="Checked too long ago" action={<Button kind="main" busy={busy !== null} onClick={() => onSync(null)}>Read them again</Button>}>Who may read these sources was checked too long ago, so nothing is shown until it is checked again.</Empty><details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{err.message}</pre></details>{said}</>;
  else if (err && !facts) body = <ErrorNote what={err.message} who="The Hub may be down." action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (!sources || !facts) body = <Loading what="Reading what is known" rows={5} />;
  else if (sources.length === 0) body = <Empty icon="book" title="Nothing to learn from yet">Loki has not been connected to a folder or a place such as a code host to learn from. Connect one in Settings, Connections.</Empty>;
  else body = (
    <>
      <div className="lk-pad">
      <Tiles flat>{measure("Stale facts given as true", facts.measured?.stale ?? null)}{measure("Facts shown to someone who may not read them", facts.measured?.leaks ?? null)}</Tiles>
      {facts.measured ? <p className="lk-f3 lk-xs">Measured <Time at={facts.measured.at} /> on cases Loki plants to catch itself. They say nothing about the facts below.</p> : null}
      {said}
      <Fold label="Where it comes from" open={fold} onToggle={() => setFold((o) => !o)} count={sources.length} />
      {fold ? <><DataTable label="Sources" flush columns={sourceColumns(onSync, busy)} rows={[...sources]} rowId={(x) => x.id} summary={(x) => ({ title: x.name, facts: `${KIND[x.kind] ?? x.kind} · ${x.items.current} fresh · ${x.items.stale} stale` })} />
        <div><Button small busy={busy === "all"} disabled={busy !== null} onClick={() => onSync(null)}>Read all again</Button></div></> : null}
      </div>
      {bar}
      <div className="lk-scroll lk-pad" tabIndex={0} aria-label="What is known">
        <DataTable label="What is known" flush columns={factColumns} rows={facts.facts} rowId={(f) => f.id} wrap onNeedMore={facts.next_cursor && !loading ? onMore : undefined}
          empty={<Empty icon="book" title={filtered ? "No fact matches" : "Nothing was learned yet"} action={filtered ? <Button href="#knowledge">Clear the filters</Button> : <Button busy={busy !== null} onClick={() => onSync(null)}>Read the sources again</Button>}>{filtered ? "Clear a filter to see more." : "Nothing was learned from these sources yet."}</Empty>}
          summary={(f) => ({ title: firstSentence(f.title, 160), facts: f.source, right: <StateWord word={STATE[f.state].word} weight={STATE[f.state].weight} /> })} />
        {facts.next_cursor ? <p className="lk-f3 lk-xs">{loading ? "Loading more" : `Showing ${facts.facts.length} of ${facts.total}. Scroll for more.`}</p> : <p className="lk-f3 lk-xs">{facts.total} fact{s(facts.total)}. Fresh: nothing it is about has changed. Stale: it has. Retired: its check failed, so it is not used.</p>}
      </div>
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
    </>
  );
  return <>{body}</>;
}

const errOf = (e: unknown): { status: number; message: string } => ({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
/** The sources named for one repository. */
const mineOf = (repo: string, sources: readonly KnownSource[]): KnownSource[] => {
  const short = repo.split("/").pop()?.toLowerCase() ?? "";
  return sources.filter((x) => x.name.toLowerCase() === repo.toLowerCase() || x.name.toLowerCase().endsWith(`/${short}`) || x.name.toLowerCase().includes(`:${repo.toLowerCase()}`));
};

/** noCopy: this Hub has no copy of the repository, so the one line that says so stands for every part that reads its files. */
export function KnowledgeLine({ noCopy = false, ...p }: AboutLineProps & { noCopy?: boolean }) {
  const [n, setN] = useState<number | null>(null), [broken, setBroken] = useState(false), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setBroken(false);
    getKnownSources().then((a) => { if (live) setN(mineOf(p.repo, a.sources).length); }, () => { if (live) setBroken(true); });
    return () => { live = false; };
  }, [p.repo, p.open, again]);
  const quiet = noCopy ? <>Connect its folder to read this. <a href={href.settings("connections")}>Open Connections</a></> : n === null && broken ? <CouldNotRead onRetry={() => setAgain((k) => k + 1)} /> : null;
  return (
    <FoldLine label="What Loki knows" state={n ? `${n} source${n === 1 ? "" : "s"} read` : null} quiet={quiet} open={p.open} onToggle={p.onToggle}>
      {p.open ? <>
        {p.repo.includes("/") && !p.folder && !noCopy ? <Learning key={p.repo} repo={p.repo} /> : null}
        {noCopy ? null : <KnowledgeFolder key={`folder ${p.repo}`} repo={p.repo} />}
        {n === 0 ? null : <Knowledge repo={p.repo} />}
        <BuiltChapters repo={p.repo} />
      </> : null}
    </FoldLine>
  );
}

/** repo: one repository (its About line draws this); the sources and facts shown are the ones named for it. */
export function Knowledge({ repo }: { repo?: string } = {}) {
  const route = useRoute();
  const [sources, setSources] = useState<KnownSource[] | null>(null);
  const [facts, setFacts] = useState<FactsAnswer | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  const turn = useRef(0);
  const mine = repo && sources ? mineOf(repo, sources) : null;
  const specs = [
    ...(repo ? [] : [{ key: "source", label: "Source", options: (sources ?? []).map((x) => ({ value: x.name, label: x.name })) }]),
    { key: "state", label: "State", options: (Object.keys(STATE) as FactState[]).map((k) => ({ value: k, label: STATE[k].word.toLowerCase() })) },
  ];
  const keys = new Set([...specs.map((x) => x.key), "q"]), values: Record<string, string> = { ...Object.fromEntries(Object.entries(route.query ?? {}).filter(([k, v]) => keys.has(k) && v)), ...(repo && mine && mine[0] ? { source: mine[0].name } : {}) };
  const key = JSON.stringify(values);
  useEffect(() => {
    const my = ++turn.current;
    setLoading(true);
    // typing in the search box asks once it rests
    const t = setTimeout(() => {
      Promise.all([getKnownSources(), getFacts(values)]).then(([a, b]) => {
        if (my !== turn.current) return;
        setSources(a.sources);
        setFacts(b);
        setErr(null);
      }).catch((e: unknown) => { if (my === turn.current) setErr(errOf(e)); }).finally(() => { if (my === turn.current) setLoading(false); });
    }, 200);
    return () => clearTimeout(t);
  }, [key, again]); // eslint-disable-line react-hooks/exhaustive-deps -- key holds values
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  const more = (): void => {
    const my = turn.current;
    setLoading(true);
    getFacts(values, facts?.next_cursor ?? null).then((x) => {
      if (my === turn.current) setFacts((had) => (had ? { ...x, facts: [...had.facts, ...x.facts] } : x));
    }).catch((e: unknown) => setErr(errOf(e))).finally(() => setLoading(false));
  };
  const sync = (id: string | null): void => {
    setBusy(id ?? "all");
    setMsg({ t: "Reading the sources again. A large repository can take some minutes.", bad: false });
    syncKnowledge(id).then(() => setMsg({ t: "Read again.", bad: false }), (e: Error) => setMsg({ t: e.message, bad: true })).finally(() => { setBusy(null); retry(); });
  };
  if (repo && mine && mine.length === 0 && !loading) return <Empty small icon="book" title="No facts have been read from its sources yet" action={<Button href={href.settings("connections")}>Open Connections</Button>}>Connect its folder in Settings, Connections, and Loki reads its facts from there.</Empty>;
  return <KnowledgeView sources={mine ?? sources} facts={facts} err={err} loading={loading} busy={busy} msg={msg} onSync={sync} onRetry={retry} onMore={more} filtered={Object.keys(values).length > 0}
    bar={<FilterBar filters={filtersOf(specs, route.query, setQuery)} search={{ value: values["q"] ?? "", onChange: (v) => setQuery({ q: v || null }), placeholder: "Search facts" }} />} />;
}
