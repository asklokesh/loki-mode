// "What Loki knows" on a repository (KnowledgeLine in Knowledge.tsx) mounts this section above the facts.
// The files of a repository's folder (.loki-knowledge/). Their text is somebody else's words: it is drawn as text, never as markup or a link.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { correctFolderFile, deleteFolderFile, getFolder, getFolderFile, HttpError, type FolderFile } from "../api";
import { Button, ConfirmDialog, Dialog, MenuButton, TextArea, toast } from "./Controls";
import { Empty, ErrorNote, Loading, Note } from "./Status";
import { DataTable, type Column } from "./Table";

const WORD: Record<FolderFile["word"], string> = { checked: "Checked by Loki", note: "Noted by a run", review: "From a review" };
const ELSEWHERE = "This sign-in cannot open the repository’s local knowledge folder.";

/** A Hub of another version may leave a field out; the row is still drawn. */
const whole = (f: FolderFile): FolderFile => ({ ...f, subject: f.subject || f.path, restsOn: f.restsOn ?? [], text: f.text ?? "" });

type Act = "open" | "correct" | "delete";
const ACTS: { act: Act; label: string }[] = [{ act: "open", label: "Open" }, { act: "correct", label: "Correct" }, { act: "delete", label: "Delete" }];

function columns(on: (act: Act, f: FolderFile) => void): Column<FolderFile>[] {
  return [
    { key: "file", label: "File", cell: (f) => (
      <>
        <span className="lk-name">{f.subject}</span>
        <span className="lk-f3 lk-xs lk-line">{WORD[f.word]}{f.restsOn.length ? `. Rests on ${f.restsOn.join(", ")}` : ""}</span>
        {f.old ? <span className="lk-f3 lk-xs lk-line">Old: {f.old}</span> : null}
        {f.committed ? <span className="lk-f3 lk-xs lk-line">In the repository: change it in a pull request</span> : null}
      </>
    ) },
    { key: "act", label: "", w: 112, num: true, cell: (f) => {
      const acts = f.committed ? ACTS.slice(0, 1) : ACTS;
      return <MenuButton label="Actions" ariaLabel={`Actions for ${f.subject}`} small items={acts.map((a) => ({ label: a.label, harm: a.act === "delete", onSelect: () => on(a.act, f) }))} />;
    } },
  ];
}

/** onCount: how many files the folder has, so the screen around it knows when there is nothing here. */
export function KnowledgeFolder({ repo, onCount }: { repo: string; onCount?: (n: number) => void }) {
  return <FolderForRepo key={repo} repo={repo} onCount={onCount} />;
}

function FolderForRepo({ repo, onCount }: { repo: string; onCount?: (n: number) => void }) {
  const [files, setFiles] = useState<FolderFile[] | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [shown, setShown] = useState<{ act: Act; file: FolderFile } | null>(null);
  const [text, setText] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = useRef(onCount);
  count.current = onCount;
  const turn = useRef(0);
  const fileTurn = useRef(0), writing = useRef(false);
  const load = useCallback((): void => {
    const my = ++turn.current;
    ++fileTurn.current;
    setFiles(null);
    setErr(null);
    getFolder(repo).then((a) => {
      if (my !== turn.current) return;
      const got = (a.files ?? []).map(whole);
      setFiles(got);
      setErr(null);
      count.current?.(got.length);
    }).catch((e: unknown) => {
      if (my !== turn.current) return;
      const status = e instanceof HttpError ? e.status : 0;
      if ([401, 403, 404].includes(status)) { setShown(null); setText(""); }
      setErr({ status, message: (e as Error).message });
      count.current?.(0);
    });
  }, [repo]);
  useEffect(() => {
    load();
    return () => { ++turn.current; ++fileTurn.current; };
  }, [load]);

  const failed = (e: unknown): void => {
    const status = e instanceof HttpError ? e.status : 0;
    const refused = e instanceof HttpError && typeof e.body?.["refused"] === "string" ? String(e.body["refused"]) : null;
    toast({ text: status === 403 || status === 401 ? ELSEWHERE : refused ?? (e as Error).message, error: true });
    if (refused !== null || [401, 403, 404, 409, 428].includes(status)) {
      setShown(null);
      setText("");
      load();
    }
  };
  const on = (act: Act, f: FolderFile): void => {
    const my = ++fileTurn.current;
    getFolderFile(repo, f.path).then((got) => {
      if (my !== fileTurn.current) return;
      const file = whole(got);
      if (file.path !== f.path) throw new Error("Hub returned a different file. Refresh the folder before making a change.");
      setText(file.text);
      setConflict(null);
      setRefusal(null);
      setShown({ act: file.committed ? "open" : act, file });
    }).catch((e: unknown) => {
      if (my !== fileTurn.current) return;
      if (e instanceof HttpError && e.status === 404) {
        toast({ text: "This file is no longer kept.", error: true });
        load();
        return;
      }
      failed(e);
    });
  };
  const change = (send: () => Promise<unknown>): void => {
    if (writing.current) return;
    writing.current = true;
    const my = fileTurn.current;
    setBusy(true);
    setRefusal(null);
    send().then(() => {
      if (my !== fileTurn.current) return;
      setShown(null);
      load();
    }).catch((e: unknown) => {
      if (my !== fileTurn.current) return;
      if (shown?.act === "correct" && e instanceof HttpError && [409, 428].includes(e.status)) {
        setConflict(typeof e.body?.["refused"] === "string" ? e.body["refused"] : "The current file could not be confirmed.");
        load();
      // a refused correction keeps the draft on screen; 401, 403 and 404 still close it, as this person may not see the file any more
      } else if (shown?.act === "correct" && !(e instanceof HttpError && [401, 403, 404].includes(e.status))) {
        setRefusal(e instanceof HttpError && typeof e.body?.["refused"] === "string" ? e.body["refused"] : (e as Error).message);
      } else failed(e);
    }).finally(() => {
      writing.current = false;
      setBusy(false);
    });
  };
  const close = (): void => { if (!writing.current) { ++fileTurn.current; setShown(null); } };

  let body: ReactNode;
  if (err && [401, 403].includes(err.status)) body = <Empty small icon="lock" title={ELSEWHERE} />;
  else if (err) body = <ErrorNote what={err.message} action={<Button onClick={load}>Try again</Button>} />;
  else if (!files) body = <Loading what="Reading what is kept" rows={3} />;
  else if (files.length === 0) body = <Empty small icon="book" title="No knowledge files here yet">Files appear when a run or reviewer records information for this repository.</Empty>;
  else body = <DataTable label="What Loki keeps" flush wrap columns={columns(on)} rows={files} rowId={(f) => f.path} />;

  const file = shown?.file;
  const revision = file?.revision;
  const pinned = typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision);
  return (
    <section className="lk-sect" aria-label="Repository knowledge files">
      <h2>What Loki keeps about this repository</h2>
      <p className="lk-f3 lk-xs lk-long">Local files for {repo}. Review the source and age before relying on them.</p>
      {body}
      {file && shown.act === "open" ? (
        <Dialog title={file.subject} onClose={close}>
          {file.run ? <p className="lk-f3 lk-xs">Run: {file.run}</p> : null}
          {file.commit ? <p className="lk-f3 lk-xs">Commit: <span className="lk-mono">{file.commit.slice(0, 7)}</span></p> : null}
          {file.restsOn.length ? <p className="lk-f3 lk-xs">Rests on: {file.restsOn.join(", ")}</p> : null}
          {file.by ? <p className="lk-f3 lk-xs">By: {file.by}</p> : null}
          <pre className="lk-code lk-long">{file.text}</pre>
        </Dialog>
      ) : null}
      {file && shown.act === "correct" ? (
        <Dialog title={file.subject} onClose={close} foot={<><Button onClick={close}>Close</Button>{pinned && !conflict ? <Button kind="main" busy={busy} disabled={text.trim() === ""} reason="Write some text first" onClick={() => change(() => correctFolderFile(repo, file.path, text, revision))}>Save correction</Button> : null}</>}>
          {file.word === "checked" ? <p>Loki did not check the new text. It is kept as From a review, with your name.</p> : null}
          {conflict ? <Note tone="bad">{conflict} Copy your draft before closing, then reopen the latest file to compare.</Note> : !pinned ? <Note>This Hub did not supply a file revision. Update the Hub before changing the file here.</Note> : null}
          {refusal && !conflict ? <Note tone="bad">{refusal} Your draft is kept.</Note> : null}
          <TextArea label="Text of this file" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
        </Dialog>
      ) : null}
      {file && shown.act === "delete" ? pinned
        ? <ConfirmDialog title="Delete this local knowledge file?" say={`${file.subject} in ${repo} will be removed from the local folder. Future runs will no longer see this copy.`} verb="Delete file" busy={busy} onClose={close} onConfirm={() => change(() => deleteFolderFile(repo, file.path, revision))} />
        : <Dialog title="File revision unavailable" onClose={close}><p>Update the Hub before deleting this file here.</p></Dialog> : null}
    </section>
  );
}
