// The level one repository is at (GET /v1/repo-level), why, and the one press that lowers it. Raising is done in the settings themselves, so there is
// no press for it here. An answer that cannot be read shows as unknown.
import { useCallback, useEffect, useRef, useState } from "react";
import { get, sendJson } from "../api";
import { useAct } from "../lib/data";
import { Button } from "./Controls";
import { Said } from "./Shell";
import { Note } from "./Status";

type Level = "observe" | "isolated" | "supervised" | "unattended" | "unknown";
interface Read { repo: string; level: Level; why: string[]; data_class: string | null; lower: "supervised" | "isolated" | null }
type Lowered = Read & { ok: boolean; not_done: string[] };

const WORD: Record<Level, string> = { observe: "Observe", isolated: "Isolated changes", supervised: "Supervised delivery", unattended: "Unattended", unknown: "Unknown" };

export function RepoLevel({ repo }: { repo: string }) {
  return <Levels key={repo} repo={repo} />;
}

function Levels({ repo }: { repo: string }) {
  const [read, setRead] = useState<Read | null>(null), [failed, setFailed] = useState(false);
  const turn = useRef(0);
  const look = useCallback((): void => {
    const my = ++turn.current;
    get<Read>(`/v1/repo-level?repo=${encodeURIComponent(repo)}`, { fresh: true })
      .then((r) => { if (my === turn.current) { setRead(r); setFailed(false); } })
      .catch(() => { if (my === turn.current) { setRead(null); setFailed(true); } });
  }, [repo]);
  useEffect(() => {
    look();
    return () => { ++turn.current; };
  }, [look]);
  const { busy, said, act } = useAct(look);
  const lower = (from: Level): void => void act(async () => {
    const r = await sendJson<Lowered>("POST", "/v1/repo-level/lower", { repo, from });
    if (!r.ok) look(); // part of it was turned down: the card shows what the level is now
    if (!r.ok) throw new Error(`The level is now ${WORD[r.level]}. Not all of it was turned down: ${r.not_done.join(" ")}`);
    return `The level is now ${WORD[r.level]}.`;
  });
  return (
    <section className="lk-sect" data-testid="repo-level">
      <h2>Level</h2>
      {failed ? <Note tone="bad">Level unknown: it could not be read. <Button small onClick={look}>Read it again</Button></Note>
        : !read ? <p className="lk-f3 lk-sm" role="status">Reading the settings of this repository.</p>
        : <>
            <p><b>{WORD[read.level]}</b></p>
            <ul className="lk-text">{read.why.map((w) => <li key={w} className="lk-long">{w}</li>)}</ul>
            {read.lower ? <Button small busy={busy} onClick={() => lower(read.level)}>Lower to {WORD[read.lower]}</Button> : null}
            <p className="lk-f3 lk-sm">A level is raised in the settings themselves: the merge policy, delivery and grants, with their approvals.</p>
          </>}
      <Said said={said} />
    </section>
  );
}
