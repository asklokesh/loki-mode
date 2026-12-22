// What Loki knows about your repositories, where each fact came from and what is stale (#987). New file: Settings.tsx shows one repository's instruction
// files; nothing showed the facts of the knowledge layer (loki-ts/src/knowledge/). Drawn from GET /v1/knowledge and GET /v1/knowledge/facts. A fact is text
// somebody else wrote: it is drawn as text, and its link only when it is https.
import { useCallback, useEffect, useRef, useState } from "react";
import { getFacts, getKnownSources, HttpError, syncKnowledge, type FactsAnswer, type FactState, type KnownFact, type KnownSource } from "../api";
import { ago, day, safeHttpsHref } from "../lib/model";
import { labelClass } from "../lib/pages";
import { setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, type FilterSpec } from "./FilterBar";
import { firstSentence } from "./QuestionCard";
import { EmptyState, Loading, Say } from "./Shell";

const KIND: Record<KnownSource["kind"], string> = { code: "Repository on this computer", code_host: "Issues and reviews", tracker: "Tickets", documents: "Documents" };
const STATE: Record<FactState, { word: string; cls: string; means: string }> = {
  current: { word: "FRESH", cls: labelClass("VERIFIED"), means: "Nothing it is about has changed since." },
  stale: { word: "STALE", cls: labelClass("NOT_PROVEN"), means: "What it is about has changed since. It is marked whenever it is used." },
  retired: { word: "RETIRED", cls: labelClass(""), means: "Its check failed, or it was taken back. It is not used any more." },
};
const s = (n: number): string => (n === 1 ? "" : "s");

/** One count of the last measurement, with what it was measured on. */
function Count({ title, m, none }: { title: string; m: { cases: number; served: number } | null; none: string }) {
  return (
    <div className="card fact">
      <div className="k">{title}</div>
      <div className={`v ${m ? (m.served ? "bad" : "ok") : ""}`} style={m ? undefined : { fontSize: 22 }}>{m ? m.served : "Not measured"}</div>
      <div className="s">{m ? `of ${m.cases} planted case${s(m.cases)}` : none}</div>
    </div>
  );
}

function Sources({ sources, busy, onSync }: { sources: readonly KnownSource[]; busy: string | null; onSync: (id: string | null) => void }) {
  return (
    <div className="card">
      <div className="ihead"><h2>Where it comes from</h2><button type="button" className="btn" disabled={busy !== null} onClick={() => onSync(null)}>{busy === "all" ? "Reading" : "Read all again"}</button></div>
      <div className="tw"><table>
        <thead><tr><th>Source</th><th>Kind</th><th>Read</th><th className="num">Fresh</th><th className="num">Stale</th><th className="num">Retired</th></tr></thead>
        <tbody>{sources.map((x) => (
          <tr key={x.id}>
            <td><a className="lnk" href={`#knowledge?source=${encodeURIComponent(x.name)}`}>{x.name}</a>{x.behind || x.note ? <div className="sub">{x.behind ? "It has changed since it was read. " : ""}{x.note ?? ""}</div> : null}</td>
            <td>{KIND[x.kind] ?? x.kind}</td>
            <td>{x.synced_at ? ago(x.synced_at) : "never"}</td>
            <td className="num">{x.items.current}</td><td className="num">{x.items.stale}</td><td className="num">{x.items.retired}</td>
          </tr>
        ))}</tbody>
      </table></div>
    </div>
  );
}

function Fact({ f }: { f: KnownFact }) {
  const link = safeHttpsHref(f.url);
  const title = firstSentence(f.title, 160);
  const more = f.text.trim() !== f.title.trim() || title !== f.title.trim();
  return (
    <tr>
      <td>{link ? <a className="lnk" href={link} target="_blank" rel="noopener noreferrer">{title}</a> : title}
        {f.state !== "current" && f.why_stale ? <div className="sub">{f.why_stale}</div> : null}
        {more || f.path ? <details><summary>Details</summary><div className="raw">{[f.path, more ? f.text.slice(0, 2000) : null].filter(Boolean).join("\n\n")}</div></details> : null}</td>
      <td>{f.source}</td>
      <td>{day(f.date) || "not dated"}</td>
      <td className="mono">{f.commit ? f.commit.slice(0, 7) : "none"}</td>
      <td><span className={STATE[f.state].cls} title={STATE[f.state].means}>{STATE[f.state].word}</span></td>
    </tr>
  );
}

export interface KnowledgeViewProps {
  sources: readonly KnownSource[] | null; facts: FactsAnswer | null; /** status 409: who may read a source was checked too long ago */ err: { status: number; message: string } | null; loading: boolean;
  busy: string | null; msg: { t: string; bad: boolean } | null; onSync: (id: string | null) => void; onRetry: () => void; onMore: () => void; filtered: boolean; bar?: React.ReactNode; /** drawn inside a repository page: no page frame of its own */ embedded?: boolean;
}
/** The page, pure in its props. */
export function KnowledgeView({ sources, facts, err, loading, busy, msg, onSync, onRetry, onMore, filtered, bar = null, embedded = false }: KnowledgeViewProps) {
  const said = msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null;
  let body: React.ReactNode;
  if (err?.status === 403 || err?.status === 404) body = <EmptyState say="What Loki knows is read from the computer that runs this Hub, by the person it belongs to. Open the Hub there." next={<a className="btn" href="#all">See all work</a>} />;
  else if (err?.status === 409) body = <><EmptyState say="Who may read these sources was checked too long ago, so nothing is shown until it is checked again." next={<button type="button" className="btn pri" disabled={busy !== null} onClick={() => onSync(null)}>{busy ? "Reading" : "Read them again"}</button>} /><details><summary>Details</summary><div className="raw">{err.message}</div></details>{said}</>;
  else if (err && !facts) body = <div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  else if (!sources || !facts) body = <Loading what="Reading what is known" rows={5} />;
  else if (sources.length === 0) body = <EmptyState say="Loki has not been connected to anything to learn from yet." next={<p className="plain"><Say text="In a terminal, run `loki knowledge add` with a folder, or a place such as `github:owner/name`." /></p>} />;
  else body = <>
    <div className="grid2">
      <Count title="Stale facts given as true" m={facts.measured?.stale ?? null} none="The check has not run on this computer." />
      <Count title="Facts shown to someone who may not read them" m={facts.measured?.leaks ?? null} none="The check has not run on this computer." />
    </div>
    <p className="note">{facts.measured ? `Measured ${ago(facts.measured.at)} on cases Loki plants to catch itself. They say nothing about the facts below. ` : ""}<Say text="Measure again with `loki knowledge check`." /></p>
    <Sources sources={sources} busy={busy} onSync={onSync} />
    {said}
    <div className="card">
      <div className="ihead"><h2>What is known</h2><span className="sub">{facts.total} fact{s(facts.total)}</span></div>
      {bar}
      {facts.facts.length === 0 ? <div className="empty">{filtered ? "No fact matches. Clear a filter to see more." : "Nothing was learned from these sources yet. Read them again to look once more."}</div> : (
        <div className="tw"><table>
          <thead><tr><th>Fact</th><th>Source</th><th>Date</th><th>Commit</th><th>State</th></tr></thead>
          <tbody>{facts.facts.map((f) => <Fact key={f.id} f={f} />)}</tbody>
        </table></div>
      )}
      {facts.next_cursor ? <button type="button" className="more" disabled={loading} onClick={onMore}>{loading ? "Loading" : `Show more of ${facts.total}`}</button> : null}
      <p className="note">Fresh: nothing it is about has changed. Stale: that has changed since. Retired: its check failed, or it was taken back, so it is not used.</p>
    </div>
    {err ? <div className="err" role="alert">Could not refresh: {err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : null}
  </>;
  if (embedded) return <div>{body}</div>;
  return <section className="page"><div className="dwrap"><p className="lede">What Loki can use about your repositories, where each fact came from, and what has changed since.</p>{body}</div></section>;
}

const errOf = (e: unknown): { status: number; message: string } => ({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
/** repo: one repository (its page draws this under its Knowledge tab); the sources and facts shown are the ones named for it. */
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
  const short = repo?.split("/").pop()?.toLowerCase() ?? "";
  const mine = repo && sources ? sources.filter((x) => x.name.toLowerCase() === repo.toLowerCase() || x.name.toLowerCase().endsWith(`/${short}`) || x.name.toLowerCase().includes(`:${repo.toLowerCase()}`)) : null;
  const specs: FilterSpec[] = [
    ...(repo ? [] : [{ key: "source", label: "Source", options: (sources ?? []).map((x) => ({ value: x.name, label: x.name })) }]),
    { key: "state", label: "State", options: (Object.keys(STATE) as FactState[]).map((k) => ({ value: k, label: STATE[k].word.toLowerCase() })) },
  ];
  const values = { ...filterValues(specs, route.query, "q"), ...(repo && mine && mine[0] ? { source: mine[0].name } : {}) };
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
  if (repo && mine && mine.length === 0 && !loading) return <EmptyState say="Loki has no recorded sources for this repository yet." next={<p className="plain"><Say text="In a terminal, run `loki knowledge add` with this repository's folder." /></p>} />;
  return <KnowledgeView embedded={!!repo} sources={mine ?? sources} facts={facts} err={err} loading={loading} busy={busy} msg={msg} onSync={sync} onRetry={retry} onMore={more} filtered={Object.keys(values).length > 0}
    bar={<FilterBar specs={specs} values={values} onChange={setQuery} textKey="q" textLabel="Search facts" />} />;
}
