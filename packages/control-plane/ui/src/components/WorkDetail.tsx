// The run page: the big picture first (Overview), then one section at a time. Each section has its own address, #run/<source>/<run>/<section>.
import { useEffect, useMemo, useState } from "react";
import { continueRun, deleteRun, getRunDetail, stopRun, type RunDetail, type RunRow } from "../api";
import { labelOf, ago, canContinue, duration, groupHolds, holdCounts, hostOf, safeHttpsHref, isRunning, money, promisedText, repoName, runKey, runTitle, SECTIONS, STAGES, stageNow, tone, verdictOf, type Bucket, type HoldGroup, type RunSection } from "../lib/model";
import { href } from "../lib/router";
import { Chip } from "./WorkList";
import { Icon } from "./Icon";
import { cardOf, HoldLine, QuestionCard, ReasonLine } from "./QuestionCard";

const LINE_TONE = { met: "ok", unmet: "warn", waiting: "idle" } as const;
const LINE_WORD = { met: "PROVEN", unmet: "UNMET", waiting: "PENDING" } as const;
const lineWord = (s: keyof typeof LINE_WORD, running: boolean): string => (s === "waiting" && !running ? "NOT CHECKED" : LINE_WORD[s]);
const GROUP_PAGE = 25;
const num = (n: number | null | undefined): string => (typeof n === "number" ? n.toLocaleString("en-US") : "not recorded");

export function WorkDetail({ row, source, run, section, tick, bucket, onDismiss, onGone, onBack, backLabel, backHref }: {
  row: RunRow | null; source: string; run: string; section: RunSection; tick: number; bucket: Bucket | null; onDismiss: (k: string) => void; onGone: () => void; onBack: () => void; backLabel: string; backHref: string;
}) {
  const [d, setD] = useState<RunDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setD(null); setErr(null); }, [source, run]);
  useEffect(() => {
    let live = true;
    getRunDetail(source, run).then((x) => { if (live) { setD(x); setErr(null); } }).catch((e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [source, run, tick]);

  const r: RunDetail | RunRow | null = d ?? row;
  const back = <a className="back" href={backHref} onClick={(e) => { e.preventDefault(); onBack(); }}><Icon id="back" />{backLabel}</a>;
  if (!r) return <section className="detail" aria-live="polite"><div className="dwrap">{back}{err ? <div className="err">{err}</div> : <div className="empty">Loading</div>}</div></section>;
  return <RunPage r={r} d={d} err={err} section={section} back={back} bucket={bucket} onDismiss={onDismiss} onGone={onGone} />;
}

/** The page for one run, pure in its props so it can be drawn in a test. */
export function RunPage({ r, d, err, section, back, bucket, onDismiss, onGone }: {
  r: RunDetail | RunRow; d: RunDetail | null; err: string | null; section: RunSection; back: React.ReactNode; bucket: Bucket | null; onDismiss: (k: string) => void; onGone: () => void;
}) {
  const running = isRunning(r);
  const stages = d?.stages ?? [];
  const at = stageNow(stages, r.current_stage);
  const halted = !running && tone(r) !== "ok";
  const acc = d?.acceptance ?? [];
  const proven = acc.filter((a) => a.status === "met").length;
  const open = useMemo(() => {
    const raw = (d?.not_proven ?? []).filter((n) => !acc.some((a) => a.line === n));
    return raw.map((n) => d?.not_proven_plain?.find((p) => p.raw === n) ?? { kind: "other", plain: n, holds: "unknown" as const, raw: n });
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupHolds(open), [open]);
  const counts = holdCounts(open);
  const why: { k: string; t: string }[] = [...(d?.stop_reason ? [{ k: "STOP", t: d.stop_reason }] : []), ...(r.integrity_reasons ?? []).map((t) => ({ k: "INTEGRITY", t }))];
  const files = r.diff_stat?.files ?? [];
  const has: Record<RunSection, boolean> = { overview: true, promised: acc.length > 0, open: open.length > 0, change: files.length > 0, cost: true };
  const shown: RunSection = has[section] ? section : "overview";
  const to = (s: RunSection): string => href.run(r.source_id, r.run_id, s);
  const reason = reasonLine(r, d, acc.length, proven, counts.holding);

  return (
    <section className="detail" aria-live="polite">
      <div className="dhead">
        <div className="dwrap">
          {back}
          <div className="dh">
            <Chip r={r} />
            <h2>{runTitle(r)}</h2>
            <div className="meta">
              <span>{repoName(r)}</span>{r.issue_ref ? <span>{r.issue_ref}</span> : null}<span>{ago(r.started_at ?? r.last_event_at)}</span>
              {running && typeof r.elapsed_s === "number" ? <span>{duration(r.elapsed_s)} elapsed</span> : null}
              {r.pr_url ? (safeHttpsHref(r.pr_url) ? <a href={safeHttpsHref(r.pr_url)!} target="_blank" rel="noopener noreferrer">{r.pr_draft ? "draft pull request" : "pull request"} on {hostOf(safeHttpsHref(r.pr_url)!)}</a> : <span className="clip">{r.pr_draft ? "draft pull request" : "pull request"}: {r.pr_url.slice(0, 200)}</span>) : null}
            </div>
          </div>
          <div className="stages" aria-label="Stages">
            {STAGES.map((s, i) => <div key={s} className={`stg ${running ? (i < at ? "done" : i === at ? "now" : "") : i < at || (!halted && i === at) ? "done" : i === at ? "halt" : ""}`}><b />{s}</div>)}
          </div>
          <nav className="tabs" aria-label="Sections of this run">
            {SECTIONS.filter(([k]) => has[k]).map(([k, label], i) => (
              <a key={k} href={to(k)} aria-current={shown === k ? "page" : undefined} title={`Press ${i + 1}`}>
                {label}{k === "promised" ? <i>{proven}/{acc.length}</i> : k === "open" ? (counts.holding ? <i className="hot" title={`${counts.holding} of ${open.length} hold the label`}>{counts.holding}</i> : <i>{open.length}</i>) : k === "change" ? <i>{files.length}</i> : null}
              </a>
            ))}
          </nav>
        </div>
      </div>
      <div className="dwrap dbody">
        {err ? <div className="err">{err}</div> : null}

        {shown === "overview" ? (
          <>
            <Actions r={r} d={d} running={running} bucket={bucket} reason={reason} onDismiss={onDismiss} onGone={onGone} />
            <div className="tiles">
              {has.promised ? <a className={`tile ${proven === acc.length ? "ok" : "warn"}`} href={to("promised")}><small>Promised</small><b>{proven} of {acc.length}</b><span>{proven === acc.length ? "Every promise is proven" : `${acc.length - proven} not proven yet`}</span></a> : null}
              {has.open ? <a className={`tile ${counts.holding ? "warn" : ""}`} href={to("open")}><small>Open items</small><b>{counts.holding}</b><span>{counts.holding === 1 ? "keeps" : "keep"} it from VERIFIED{counts.info + counts.unknown > 0 ? `, ${counts.info + counts.unknown} more to read` : ""}</span></a> : null}
              {has.change && r.diff_stat ? <a className="tile" href={to("change")}><small>Change</small><b>{files.length} file{files.length === 1 ? "" : "s"}</b><span><em className="a">+{r.diff_stat.added}</em> <em className="d">-{r.diff_stat.removed}</em> lines</span></a> : null}
              <a className="tile" href={to("cost")}><small>{running ? "Spent so far" : "Cost and time"}</small><b>{money(r)}</b><span>{!running && typeof r.wall_s === "number" ? duration(r.wall_s) : r.model ?? "see details"}</span></a>
            </div>
            {why.length > 0 ? <div className="blk"><h4>Why this label</h4>{why.map((w, i) => <div className="find" key={i}><span className="k LIMIT">{w.k}</span><span>{w.t}</span></div>)}</div> : null}
            {groups.filter((g) => g.holds === "yes" || (g.holds === "unknown" && tone(r) !== "ok")).map((g) => <Group key={g.key} g={g} open />)}
          </>
        ) : null}

        {shown === "promised" ? (
          <div className="blk first">
            <h4>What it promised <span>{promisedText(proven, acc.length)}</span></h4>
            <div className="lines">
              {acc.map((a, i) => (
                <div className="ln" key={i}>
                  <span className={`st ${LINE_TONE[a.status]}`}>{a.status === "met" ? <Icon id="done" /> : a.status === "unmet" ? <Icon id="pause" /> : null}</span>
                  <span>{a.line}</span><span className="ev">{lineWord(a.status, running)}</span>
                  {a.reason ? <ReasonLine reason={a.reason} /> : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {shown === "open" ? (
          <div className="blk first">
            <h4>Open items <span>{counts.holding} {counts.holding === 1 ? "holds" : "hold"} the label, {counts.info + counts.unknown} for your information</span></h4>
            {groups.map((g) => <Group key={g.key} g={g} open={g.holds === "yes"} />)}
          </div>
        ) : null}

        {shown === "change" && r.diff_stat ? (
          <div className="blk first">
            <h4>What changed <span>{files.length} file{files.length === 1 ? "" : "s"}, <em className="a">+{r.diff_stat.added}</em> <em className="d">-{r.diff_stat.removed}</em></span></h4>
            <div className="lines files2">
              {files.map((f) => {
                const tot = (f.added ?? 0) + (f.removed ?? 0), max = Math.max(1, ...files.map((x) => (x.added ?? 0) + (x.removed ?? 0)));
                return <div className="ln" key={f.path}><span /><span className="mono" title={f.path}>{f.path}<u style={{ width: `${Math.max(2, Math.round((tot / max) * 100))}%` }} /></span><span className="ev"><span className="g">+{f.added ?? "?"}</span> <span className="b">-{f.removed ?? "?"}</span></span></div>;
              })}
            </div>
          </div>
        ) : null}

        {shown === "cost" ? (
          <div className="blk first">
            <h4>Cost and time</h4>
            <div className="grid2">
              <div className="card"><small>{running ? "Spent so far" : "Spent"}</small><div className="big">{money(r)}</div>
                {r.cost_usd === null && r.total_sessions > 0 ? <small style={{ marginTop: 6 }}>{r.measured_sessions} of {r.total_sessions} sessions priced</small> : null}
                <dl className="kv" style={{ marginTop: 12 }}>
                  {r.model ? <><dt>Model</dt><dd>{r.model}</dd></> : null}
                  {r.provider ? <><dt>Provider</dt><dd>{r.provider}</dd></> : null}
                  <dt>Sessions</dt><dd>{r.total_sessions}</dd>
                  <dt>Tokens in, uncached</dt><dd>{num(r.input_tokens)}</dd>
                  <dt>Tokens out</dt><dd>{num(r.output_tokens)}</dd>
                </dl>
              </div>
              <div className="card"><small>Time</small><div className="big">{running ? duration(r.elapsed_s) : duration(r.wall_s)}</div>
                <dl className="kv" style={{ marginTop: 12 }}>
                  <dt>Started</dt><dd>{ago(r.started_at ?? r.last_event_at)}</dd>
                  {d?.receipt?.sha256 ? <><dt>Receipt</dt><dd className="mono">sha256:{d.receipt.sha256.slice(0, 8)}...{d.receipt.sha256.slice(-4)} {d.receipt.signed ? "signed" : "not signed"}</dd></> : <><dt>Receipt</dt><dd>none yet</dd></>}
                  <dt>Run</dt><dd className="mono">{r.run_id}</dd>
                </dl>
              </div>
            </div>
            {stages.length > 0 ? (
              <div className="blk"><h4>Stages</h4>
                <div className="lines">
                  {stages.map((s, i) => {
                    const secs = s.started_at && s.ended_at ? Math.max(0, (Date.parse(s.ended_at) - Date.parse(s.started_at)) / 1000) : null;
                    return <div className="ln" key={i}><span className={`st ${s.status === "completed" ? "ok" : s.status === "failed" ? "bad" : "idle"}`}>{s.status === "completed" ? <Icon id="done" /> : null}</span><span>{s.stage.replace(/_/g, " ")}</span><span className="ev">{secs !== null ? duration(secs) : String(s.status ?? "")}</span>{s.reason ? <span className="why">{s.reason}</span> : null}</div>;
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** One kind of open item: a plain title with its count, one sentence on what the kind means, and its lines. Long groups filter and page. */
export function Group({ g, open }: { g: HoldGroup; open: boolean }) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const hit = q.trim() ? g.items.filter((x) => x.text.toLowerCase().includes(q.trim().toLowerCase())) : g.items;
  const rows = all ? hit : hit.slice(0, GROUP_PAGE);
  return (
    <details className={`grp ${g.holds === "yes" ? "hold" : ""}`} open={open}>
      <summary><span className="gt">{g.title}</span><span className="gc">{g.items.length}</span><span className="gn">{g.note}</span></summary>
      {g.items.length > GROUP_PAGE ? <input className="gfind" type="search" placeholder={`Filter these ${g.items.length}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={`Filter ${g.title}`} /> : null}
      <div className="lines">
        {rows.map((x, i) => <HoldLine key={i} h={{ ...x.h, plain: x.text }} bare />)}
        {hit.length === 0 ? <div className="ln"><span /><span className="why">Nothing matches.</span><span /></div> : null}
      </div>
      {hit.length > rows.length ? <button className="more" onClick={() => setAll(true)}>Show all {hit.length}</button> : null}
    </details>
  );
}

function Actions({ r, d, running, bucket, reason, onDismiss, onGone }: { reason: string | null; r: RunRow; d: RunDetail | null; running: boolean; bucket: Bucket | null; onDismiss: (k: string) => void; onGone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [confirm, setConfirm] = useState<"delete" | "stop" | null>(null);
  useEffect(() => { setMsg(null); setConfirm(null); }, [r.source_id, r.run_id]);
  const key = runKey(r);
  const act = async (f: () => Promise<unknown>, ok: string): Promise<void> => {
    setBusy(true);
    try { await f(); setMsg({ t: ok, bad: false }); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); setConfirm(null); }
  };
  const card = cardOf(d?.question, d?.blocked_question), q = card !== null;
  return (
    <div className={`ask${tone(r) === "warn" || q ? " warn" : ""}`}>
      {card ? <QuestionCard card={card} source={r.source_id} run={r.run_id} /> : <><h3>{running ? "In progress" : bucket === "needs" ? "Waiting on you" : "Actions"}</h3>{reason ? <p>{reason}</p> : null}</>}
      <div className="acts">
        {running ? (confirm === "stop"
          ? <><button className="btn bad" disabled={busy} onClick={() => void act(() => stopRun(r.source_id, r.run_id), "Stop requested.")}>Stop this run</button><button className="btn" onClick={() => setConfirm(null)}>Keep running</button></>
          : <button className="btn" onClick={() => setConfirm("stop")}><Icon id="pause" />Stop</button>) : null}
        {safeHttpsHref(r.pr_url) ? <a className="btn pri" href={safeHttpsHref(r.pr_url)!} target="_blank" rel="noopener noreferrer" title={safeHttpsHref(r.pr_url)!}><Icon id="ext" />Open pull request on {hostOf(safeHttpsHref(r.pr_url)!)}</a> : null}
        {canContinue(r) ? <button className="btn" disabled={busy} title="Runs loki start on the issue again: it builds on this draft's branch, takes its open holds as the task and updates the same pull request" onClick={() => void act(() => continueRun(r.source_id, r.run_id), "Continuing the draft: a new run started on its branch.")}>Continue draft</button> : null}
        {bucket === "needs" && !q ? <button className="btn" onClick={() => onDismiss(key)}>Mark as seen</button> : null}
        {!running ? (confirm === "delete"
          ? <><button className="btn bad" disabled={busy} onClick={() => void (async () => { setBusy(true); try { await deleteRun(r.source_id, r.run_id); onGone(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); setConfirm(null); } finally { setBusy(false); } })()}>Delete for good</button><button className="btn" onClick={() => setConfirm(null)}>Cancel</button></>
          : <button className="btn" onClick={() => setConfirm("delete")}>Delete run</button>) : null}
      </div>
      {!r.pr_url && !running ? <p className="msg">No pull request was opened for this run.{tone(r) !== "ok" && r.issue_ref ? <> To try again, run <code className="cmd">loki start {r.issue_ref}</code> in the repository.</> : null}</p> : null}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
  );
}

/** One plain sentence on why the run is where it is, from the data the run carries; null when there is nothing to say. */
export function reasonLine(r: RunRow, d: RunDetail | null, total: number, proven: number, holding = 0): string | null {
  if (d?.blocked_question) return null;
  if (isRunning(r)) return r.current_stage ? `Working in the ${r.current_stage.replace(/_/g, " ")} stage.` : null;
  const v = String(verdictOf(r) ?? "").trim();
  const shown = String(labelOf(r) ?? "").trim(), why = v === "PARTIAL" && r.display_reason ? ` (${r.display_reason})` : "";
  const parts = [v ? `Loki labelled this ${shown || v}${why}.` : "", d?.stop_reason ?? "", total > 0 ? `${promisedText(proven, total)}.` : "", holding > 0 && v === "PARTIAL" ? `${holding} open item${holding === 1 ? " keeps" : "s keep"} it from VERIFIED.` : ""].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}
