// What is live where, every deploy, check and rollback that led there, and how well what Loki delivered has held (#1016). New file: the Signed record tab
// (Record.tsx) shows the deploys of one piece of work; nothing showed an environment. Drawn from GET /v1/ship/history and GET /v1/ship/scorecard, which read
// the signed ship record (loki-ts/src/ship/ledger.ts). Nothing here deploys: a yes for production is a person's, from their own terminal.
import { Fragment, useCallback, useEffect, useState } from "react";
import { getScorecards, getShipHistory, HttpError, type DeployChecks, type Scorecard, type ScoreLine, type ShipEnvironment, type ShipLine, type ShipRepo, type Standing } from "../api";
import { ago, day, safeHttpsHref } from "../lib/model";
import { labelClass, usd } from "../lib/pages";
import { useRoute } from "../lib/router";
import { Icon } from "./Icon";
import { EmptyState, Loading, Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "none");
const ended = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1).replace(/[.\s]+$/, "")}.`;
const ORDER: readonly ShipEnvironment[] = ["production", "staging", "preview"];

const STATE: Record<Standing["state"], [word: string, cls: string]> = { live: ["LIVE", labelClass("VERIFIED")], held: ["ON HOLD", labelClass("NOT_PROVEN")], unknown: ["NOT KNOWN", labelClass("NOT_PROVEN")], empty: ["NO BUILD YET", labelClass("")] };
/** One plain sentence for what is in an environment now. */
function standingLine(x: Standing): string {
  if (x.state === "empty") return "It has a database and no build yet.";
  if (x.state === "held") return "A build is there and nobody has accepted it.";
  if (x.state === "unknown") return "A deploy was cut off or failed there, so nobody knows what it runs.";
  return x.healthy ? "It answered when it was last checked." : "It was accepted, and nobody saw it answer.";
}

/** The word, the chip and the tone of one line of the record. */
function wordOf(l: ShipLine): { word: string; cls: string; tone: string } {
  const end = l.data.end;
  if (l.kind === "rollback") return end === "rolled back" ? { word: "ROLLED BACK", cls: labelClass("TESTED"), tone: "warn" } : { word: "ROLLBACK FAILED", cls: labelClass("FAILED"), tone: "bad" };
  if (l.kind === "deploy") {
    if (end === "accepted") return { word: "ACCEPTED", cls: labelClass("VERIFIED"), tone: "ok" };
    if (end === "rolled back") return { word: "ROLLED BACK", cls: labelClass("TESTED"), tone: "warn" };
    if (end === "held") return { word: "ON HOLD", cls: labelClass("NOT_PROVEN"), tone: "warn" };
    return end === "started" ? { word: "NOT FINISHED", cls: labelClass("NOT_PROVEN"), tone: "warn" } : { word: "FAILED", cls: labelClass("FAILED"), tone: "bad" };
  }
  if (l.kind === "accept") return l.data.withdrawn ? { word: "ACCEPTANCE TAKEN BACK", cls: labelClass("NOT_PROVEN"), tone: "warn" } : { word: "ACCEPTED BY A PERSON", cls: labelClass("TESTED"), tone: "ok" };
  const other = { yes: "YES GIVEN", approval: "APPROVED", database: "DATABASE", incident: "INCIDENT" }[l.kind];
  return { word: other, cls: labelClass(l.kind === "incident" ? "FAILED" : ""), tone: l.kind === "incident" ? "bad" : "idle" };
}
function sayOf(l: ShipLine): string {
  const d = l.data;
  const by = l.by ? ` by ${l.by}` : "";
  if (l.kind === "yes") return `A yes for this build${by}.`;
  if (l.kind === "approval") return `${ended(`approved ${(d.class ?? "a change").replace(/-/g, " ")}${by}`)}${d.note ? ` ${ended(d.note)}` : ""}`;
  if (l.kind === "accept" && d.finding) return `${ended(`${d.withdrawn ? "no longer accepted" : "a safety finding was accepted"}${by}: ${d.finding.plain ?? "not named"}`)}${d.reason ? ` The reason: ${ended(d.reason)}` : ""}`;
  if (l.kind === "accept") return `${ended(`accepted${by}: ${d.reason ?? "no reason was recorded"}`)}${d.held_for ? ` It was held because: ${ended(d.held_for)}` : ""}`;
  if (l.kind === "database") return `A database was made${by}.`;
  if (l.kind === "incident") return `An incident was linked to this build${by}.`;
  const back = d.rolled_back ? ` It went back to ${short(d.rolled_back.to)}.` : "";
  if (l.kind === "rollback") return `${ended(`taken back${by}${d.reason ? `: ${d.reason}` : ""}`)}${back}`;
  if (d.end === "started") return "It started and did not end, so what is there is not known.";
  return `${d.decision?.reason ? ended(d.decision.reason) : ended(d.end ?? "no result was recorded")}${back}`;
}

function Checks({ c }: { c: DeployChecks }) {
  const passed = c.scripts.filter((x) => x.ok).length;
  const lines = c.lines?.lines ?? [];
  const broken = lines.filter((x) => x.state === "not_shown" || x.state === "not_runnable");
  const over = (c.errors.new_errors ?? 0) > (c.errors.allowed ?? 0);
  const health = c.health.status === "healthy" ? "ok" : c.health.status === "unchecked" ? "idle" : "bad";
  return (
    <ul className="checks" style={{ display: "block" }}>
      <li><span className={`st ${health}`} /><span>Does it answer: {c.health.note}</span></li>
      {c.lines ? <li><span className={`st ${broken.length ? "bad" : lines.some((x) => x.state === "shown") ? "ok" : "idle"}`} /><span>Its own lines: {ended(c.lines.note)}{broken.map((x) => ` ${ended(`line ${x.n}, ${x.line}: ${x.reason}`)}`)}</span></li> : null}
      <li><span className={`st ${c.scripts.length === 0 ? "idle" : passed === c.scripts.length ? "ok" : "bad"}`} /><span>{c.scripts.length === 0 ? "No acceptance script ran against it." : `${passed} of ${c.scripts.length} acceptance script${s(c.scripts.length)} passed against it.`}{c.scripts.filter((x) => !x.ok).map((x) => ` ${x.script}: ${ended(x.note)}`)}</span></li>
      <li><span className={`st ${c.errors.state !== "watched" ? "idle" : over ? "bad" : "ok"}`} /><span>Errors after it: {c.errors.note}</span></li>
    </ul>
  );
}

function Line({ l }: { l: ShipLine }) {
  const w = wordOf(l);
  const link = safeHttpsHref(l.data.link);
  const data = [l.data.data?.note, l.data.rolled_back?.data?.note].filter((x): x is string => !!x);
  return (
    <li className="item" style={{ gridTemplateColumns: "18px minmax(0,1fr)" }}>
      <span className={`st ${w.tone}`} style={{ marginTop: 4 }} />
      <div>
        <div className="ihead" style={{ flexWrap: "wrap" }}><span><span className={w.cls}>{w.word}</span> {l.data.rehearsal ? <span className="lbl">rehearsal: nothing left this computer</span> : null}</span><span className="sub" title={l.at}>{ago(l.at)}{l.commit ? `, build ${short(l.commit)}` : ""}</span></div>
        <p className="plain">{sayOf(l)} {link ? <a href={link} target="_blank" rel="noopener noreferrer">Open the incident</a> : null}</p>
        {l.data.checks ? <Checks c={l.data.checks} /> : null}
        {data.map((x) => <p key={x} className="plain">Data: {ended(x)}</p>)}
        {l.trusted ? null : <p className="note warn">This line is not signed by this computer, so nothing relies on it.</p>}
        {l.data.statement || l.data.decision?.by ? <details><summary>Details</summary><div className="raw">{[l.data.statement ? `signed statement: ${l.data.statement}` : null, l.data.decision?.by ? `decided by: ${l.data.decision.by === "model" ? "a model that read the checks" : "a fixed rule"}` : null, `record: ${l.id}`].filter(Boolean).join("\n")}</div></details> : null}
      </div>
    </li>
  );
}

const SHOWN = 10;
/** One environment of one target: what is there now, then everything that happened there, the newest first. */
function Place({ now, lines, target, environment }: { now: Standing | undefined; lines: readonly ShipLine[]; target: string; environment: ShipEnvironment }) {
  const [all, setAll] = useState(false);
  const newest = [...lines].reverse();
  const url = safeHttpsHref(now?.url);
  return (
    <div className="card">
      <div className="ihead" style={{ flexWrap: "wrap" }}><h3>{environment.charAt(0).toUpperCase()}{environment.slice(1)} of {target}</h3>{now ? <span className={STATE[now.state][1]}>{STATE[now.state][0]}</span> : null}</div>
      {now ? <p className="plain">{standingLine(now)}{now.commit && (now.state === "live" || now.state === "held") ? ` Build ${short(now.commit)}, ${now.verified ? "shipped with a VERIFIED receipt" : "not proven when it shipped"}, there since ${day(now.at)}.` : ""}{now.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}</p> : null}
      {now?.state === "held" ? <p className="plain"><Say text={`To accept it, in a terminal: \`loki deploy accept --target ${target} --environment ${environment} --by "<name>" --reason "<why>"\`.`} /></p> : null}
      {url ? <div className="btns"><a className="btn" href={url} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open it</a></div> : null}
      <ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>{(all ? newest : newest.slice(0, SHOWN)).map((l, i) => <Line key={`${l.id}-${i}`} l={l} />)}</ul>
      {newest.length > SHOWN && !all ? <button type="button" className="more" onClick={() => setAll(true)}>Show all {newest.length}</button> : null}
    </div>
  );
}

function History({ repos }: { repos: readonly ShipRepo[] }) {
  if (repos.length === 0) return <EmptyState say="Nothing has been deployed through Loki on this computer yet." next={<p className="plain"><Say text="A deploy is started by a person, in a terminal: `loki deploy to preview`." /></p>} />;
  return <>{repos.map((r) => {
    const places = new Map<string, { target: string; environment: ShipEnvironment }>();
    for (const x of [...r.environments, ...r.history]) if (x.target && x.environment) places.set(`${x.target} ${x.environment}`, { target: x.target, environment: x.environment });
    const sorted = [...places.values()].sort((a, b) => a.target.localeCompare(b.target) || ORDER.indexOf(a.environment) - ORDER.indexOf(b.environment));
    const elsewhere = r.history.filter((l) => !l.target || !l.environment);
    return (
      <Fragment key={r.repo}>
        <h2>{r.repo.replace(/^github\.com\//, "")}</h2>
        {sorted.map((p) => <Place key={`${p.target} ${p.environment}`} {...p} now={r.environments.find((e) => e.target === p.target && e.environment === p.environment)} lines={r.history.filter((l) => l.target === p.target && l.environment === p.environment)} />)}
        {elsewhere.length ? <div className="card"><h3>Approvals</h3><ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>{[...elsewhere].reverse().map((l) => <Line key={l.id} l={l} />)}</ul></div> : null}
      </Fragment>
    );
  })}</>;
}

const share = (x: { n: number; of: number }): string => (x.of ? `${x.n} of ${x.of}` : "none yet");
const KIND = (c: string): string => (c === "all" ? "All changes" : `${c.charAt(0).toUpperCase()}${c.slice(1).replace(/[-_]/g, " ")}`);
const reverts = (l: ScoreLine): string => `${share({ n: l.revert.loki.reverted, of: l.revert.loki.merged })}; people ${share({ n: l.revert.human.reverted, of: l.revert.human.merged })}`;
function Card({ c }: { c: Scorecard }) {
  const all = c.lines[0];
  return (
    <>
      <h2>{c.repo.replace(/^github\.com\//, "")}</h2>
      <p className="lede">{c.closed} closed change{s(c.closed)} with a label{c.since ? ` since ${day(c.since)}` : ""}, {c.open} still open. What became of them was read for {share(c.outcomes_read)}.</p>
      {!all ? <EmptyState say="Nothing has closed yet, so there is nothing to score." /> : <>
        <div className="tiles">
          <div className="card fact"><div className="k">Stayed {c.stay_days} days after the merge</div><div className="v">{share(all.stayed)}</div><div className="s">no revert, rollback or incident</div></div>
          <div className="card fact"><div className="k">Held for no reason</div><div className="v">{share(all.wrong_holds)}</div><div className="s">held changes people merged as they were, and that stayed</div></div>
          <div className="card fact"><div className="k">Cost of a change that stayed</div><div className="v">{all.cost_per_stayed_usd === null ? "not measured" : usd(all.cost_per_stayed_usd)}</div><div className="s">{all.unpriced ? `${all.unpriced} change${s(all.unpriced)} ${all.unpriced === 1 ? "has" : "have"} no measured cost` : "every change of Loki's counted against the ones that stayed"}</div></div>
        </div>
        <div className="card">
          <h3>Reverted, beside what people merged here</h3>
          <p className="plain">Loki {share({ n: all.revert.loki.reverted, of: all.revert.loki.merged })}{all.revert.loki.upper === null ? "" : `, at most ${(all.revert.loki.upper * 100).toFixed(1)}% at 95%`}. People {share({ n: all.revert.human.reverted, of: all.revert.human.merged })}. {ended(all.revert.say)}</p>
        </div>
        <div className="card"><h3>By kind of change</h3>
          <div className="tw"><table>
            <thead><tr><th>Kind</th><th className="num">Closed</th><th>Stayed</th><th>Held for no reason</th><th>Cost of one that stayed</th><th className="num">Questions each</th><th>Minutes to an answer</th><th>Reverted</th></tr></thead>
            <tbody>{c.lines.map((l) => (
              <tr key={l.category}>
                <td>{KIND(l.category)}{l.merge_without_review ? <div className="sub">Your policy lets these merge without a reviewer.</div> : null}</td>
                <td className="num">{l.closed}</td><td>{share(l.stayed)}</td><td>{share(l.wrong_holds)}</td><td>{l.cost_per_stayed_usd === null ? "not measured" : usd(l.cost_per_stayed_usd)}</td>
                <td className="num">{l.asks_per_change ?? "none yet"}</td><td>{l.minutes_to_answer === null ? "none asked" : Math.round(l.minutes_to_answer)}</td><td>{reverts(l)}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <details><summary>By label</summary>
            <div className="tw"><table>
              <thead><tr><th>Label</th><th className="num">Closed</th><th className="num">As delivered</th><th className="num">Edited first</th><th className="num">Not merged</th><th className="num">Reverted</th><th className="num">Checks failed</th><th className="num">After a deploy</th><th className="num">Too early</th></tr></thead>
              <tbody>{Object.entries(all.labels).map(([k, x]) => <tr key={k}><td><span className={labelClass(k)}>{k.replace(/_/g, " ")}</span></td><td className="num">{x.closed}</td><td className="num">{x.as_delivered}</td><td className="num">{x.edited}</td><td className="num">{x.closed_unmerged}</td><td className="num">{x.reverted}</td><td className="num">{x.failed_after_merge}</td><td className="num">{x.after_deploy}</td><td className="num">{x.too_early}</td></tr>)}</tbody>
            </table></div>
          </details>
        </div>
      </>}
    </>
  );
}

export type DeployTab = "deploys" | "scorecard";
export interface DeploysViewProps { tab: DeployTab; repos: readonly ShipRepo[] | null; cards: readonly Scorecard[] | null; err: { status: number; message: string } | null; onRetry: () => void }
/** The page, pure in its props. */
export function DeploysView({ tab, repos, cards, err, onRetry }: DeploysViewProps) {
  const has = tab === "deploys" ? repos : cards;
  let body: React.ReactNode;
  if (err && (err.status === 403 || err.status === 404)) body = <EmptyState say="Deploys are read from the computer that runs this Hub, by the person it belongs to. Open the Hub there." next={<a className="btn" href="#all">See all work</a>} />;
  else if (err) body = <div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  else if (!has) body = <Loading what={tab === "deploys" ? "Reading what was deployed" : "Reading what became of each change"} rows={5} />;
  else if (tab === "deploys") body = <History repos={repos!} />;
  else body = cards!.length ? cards!.map((c) => <Card key={c.repo} c={c} />) : <EmptyState say="No repository on this computer has a finished change to score yet." next={<a className="btn" href="#all">See all work</a>} />;
  return (
    <section className="page"><div className="dwrap">
      <nav className="tabs views" aria-label="Deploys">
        <a href="#deploys" aria-current={tab === "deploys" ? "page" : undefined}>Deploys and rollbacks</a>
        <a href="#deploys?tab=scorecard" aria-current={tab === "scorecard" ? "page" : undefined}>Scorecard</a>
      </nav>
      {body}
    </div></section>
  );
}

export function Deploys() {
  const route = useRoute();
  const tab: DeployTab = route.query?.["tab"] === "scorecard" ? "scorecard" : "deploys";
  const [repos, setRepos] = useState<ShipRepo[] | null>(null);
  const [cards, setCards] = useState<Scorecard[] | null>(null);
  const [err, setErr] = useState<DeploysViewProps["err"]>(null);
  const [again, setAgain] = useState(0);
  const only = route.query?.["repo"];
  useEffect(() => {
    let live = true;
    setErr(null);
    const fail = (e: unknown): void => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); };
    if (tab === "deploys") getShipHistory().then((x) => { if (live) setRepos(x.repos); }).catch(fail);
    else getScorecards().then((x) => { if (live) setCards(x.cards); }).catch(fail);
    return () => { live = false; };
  }, [tab, again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  return <DeploysView tab={tab} repos={repos && only ? repos.filter((r) => r.repo === only) : repos} cards={cards} err={err} onRetry={retry} />;
}
