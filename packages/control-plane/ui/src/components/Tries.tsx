// The tries of one run side by side: score, reason and diff of each. A new file: Run.tsx shows the one change a run kept, not the tries it chose from.
// The Hub gives this only to whoever it gives the change's patch to (GET /v1/work/:id/diff?tries=1).
import { useEffect, useState } from "react";
import { get, HttpError } from "../api";
import { Button } from "./Controls";
import { Loading, Note, Tag } from "./Status";

interface Try {
  index: number; model: string | null; selected: boolean; verify: "green" | "red" | null; spec_conflict: boolean | null; not_proven: number | null;
  diff_lines: number | null; outside_files: number | null; reason: string; diff: string | null; patch?: string;
}
interface Reply { tries: { winner: number; reason: string; requested: number; tries: Try[]; base?: string } | null; say: string | null }

const scoreOf = (t: Try): string => [
  t.verify === null ? "checks: not known" : `checks ${t.verify}`,
  t.not_proven === null ? "not proven lines: not known" : `${t.not_proven} not proven`,
  ...(t.spec_conflict ? ["spec conflict"] : []),
  t.diff_lines === null ? "changed lines: not known" : `${t.diff_lines} changed lines`,
  ...(t.outside_files ? [`${t.outside_files} files outside the plan`] : []),
].join(", ");

export function Tries({ workId }: { workId: string }) {
  const [open, setOpen] = useState(false);
  const [reply, setReply] = useState<Reply | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => { setOpen(false); setReply(null); setFailed(null); }, [workId]);
  useEffect(() => {
    if (!open) return;
    let off = false;
    setFailed(null);
    get<Reply>(`/v1/work/${encodeURIComponent(workId)}/diff?tries=1`).then(
      (r) => { if (!off) setReply(r); },
      (e: unknown) => { if (!off) setFailed(e instanceof HttpError && e.status === 403 ? "The tries are shown only to someone who may read this change's patch." : "The tries could not be read."); },
    );
    return () => { off = true; };
  }, [open, workId]);
  const record = reply?.tries;
  return (
    <div role="group" aria-label="Tries">
      <Button kind="plain" small onClick={() => setOpen(!open)}>{open ? "Hide the tries" : "Compare the tries"}</Button>
      {!open ? null : failed ? <Note>{failed}</Note> : !reply ? <Loading what="the tries" /> : !record || !Array.isArray(record.tries) ? (
        <p className="lk-f2">{reply.say ?? "The tries are not available."}</p>
      ) : (
        <>
          <p className="lk-f2">{record.tries.length} of {record.requested} tries ran. Kept: try {record.winner + 1}. {record.reason}</p>
          {record.tries.map((t) => (
            <section key={t.index} className="lk-sect" aria-label={`Try ${t.index + 1}`}>
              <h3>Try {t.index + 1}{t.model ? ` on ${t.model}` : ""} {t.selected ? <Tag>kept</Tag> : null}</h3>
              <p>{scoreOf(t)}</p>
              <p className="lk-f2">{t.reason}</p>
              {t.patch ? <p className="lk-f2">To use this try instead, run git apply on {t.patch} (in this run's folder on the machine that ran it) on a clean checkout{record.base ? ` of ${record.base.slice(0, 12)}` : ""}.</p> : null}
              {t.diff === null ? <p className="lk-f2">The diff of this try is not available.</p>
                : t.diff === "" ? <p className="lk-f2">This try changed nothing.</p>
                : <details><summary>Diff</summary><pre style={{ overflowX: "auto" }}>{t.diff}</pre></details>}
            </section>
          ))}
        </>
      )}
    </div>
  );
}
