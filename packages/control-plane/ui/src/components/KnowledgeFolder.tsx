// Knowledge.tsx is redrawn on another branch and is not this lane's; this section is mounted there by one line.
// The files of a repository's folder (.loki-knowledge/). Their text is somebody else's words: it is drawn as text, never as markup or a link.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { get, HttpError, sendJson } from "../api";
import { Button, ConfirmDialog, Dialog, MenuButton, TextArea, toast } from "./Controls";
import { Empty, ErrorNote, Loading } from "./Status";
import { DataTable, usePhone, type Column } from "./Table";

interface FolderFile { path: string; word: "checked" | "note" | "review"; subject: string; run: string | null; commit: string | null; restsOn: string[]; old: string | null; by: string | null; committed: boolean; text: string }
const listOf = (repo: string): Promise<{ notice: string; files: FolderFile[] }> => get(`/v1/knowledge/folder?repo=${encodeURIComponent(repo)}`);
const fileAt = (repo: string, path: string): string => `/v1/knowledge/folder/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`;

const WORD: Record<FolderFile["word"], string> = { checked: "Checked by Loki", note: "Noted by a run", review: "From a review" };
const ELSEWHERE = "Shown only on the computer that runs this Hub.";

type Act = "open" | "correct" | "delete";
const ACTS: { act: Act; label: string }[] = [{ act: "open", label: "Open" }, { act: "correct", label: "Correct" }, { act: "delete", label: "Delete" }];

function columns(phone: boolean, on: (act: Act, f: FolderFile) => void): Column<FolderFile>[] {
  return [
    { key: "file", label: "File", cell: (f) => (
      <>
        <span className="lk-name">{f.subject}</span>
        <span className="lk-f3 lk-xs lk-line">{WORD[f.word]}{f.restsOn.length ? `. Rests on ${f.restsOn.join(", ")}` : ""}</span>
        {f.old ? <span className="lk-f3 lk-xs lk-line">Old: {f.old}</span> : null}
        {f.committed ? <span className="lk-f3 lk-xs lk-line">In the repository: change it in a pull request</span> : null}
      </>
    ) },
    { key: "act", label: "", w: phone ? 112 : 232, num: true, cell: (f) => {
      const acts = f.committed ? ACTS.slice(0, 1) : ACTS;
      if (phone) return <MenuButton label="Actions" small items={acts.map((a) => ({ label: a.label, harm: a.act === "delete", onSelect: () => on(a.act, f) }))} />;
      return <span className="lk-late">{acts.map((a) => <Button key={a.act} small kind={a.act === "delete" ? "harm" : "quiet"} onClick={() => on(a.act, f)}>{a.label}</Button>)}</span>;
    } },
  ];
}

/** onCount: how many files the folder has, so the screen around it knows when there is nothing here. */
export function KnowledgeFolder({ repo, onCount }: { repo: string; onCount?: (n: number) => void }) {
  const phone = usePhone();
  const [files, setFiles] = useState<FolderFile[] | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [shown, setShown] = useState<{ act: Act; file: FolderFile } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const count = useRef(onCount);
  count.current = onCount;
  const turn = useRef(0);
  const load = useCallback((): void => {
    const my = ++turn.current;
    listOf(repo).then((a) => {
      if (my !== turn.current) return;
      setFiles(a.files);
      setErr(null);
      count.current?.(a.files.length);
    }).catch((e: unknown) => {
      if (my !== turn.current) return;
      setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
      count.current?.(0);
    });
  }, [repo]);
  useEffect(() => {
    setFiles(null);
    setErr(null);
    setShown(null);
    load();
  }, [load]);

  const failed = (e: unknown): void => {
    const status = e instanceof HttpError ? e.status : 0;
    const refused = e instanceof HttpError && typeof e.body?.["refused"] === "string" ? String(e.body["refused"]) : null;
    toast({ text: status === 403 ? ELSEWHERE : refused ?? (e as Error).message, error: true });
    if (refused !== null) {
      setShown(null);
      load();
    }
  };
  const on = (act: Act, f: FolderFile): void => {
    if (act === "delete") {
      setShown({ act, file: f });
      return;
    }
    get<FolderFile>(fileAt(repo, f.path)).then((file) => {
      setText(file.text);
      setShown({ act, file });
    }).catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404) {
        toast({ text: "This file is no longer kept.", error: true });
        load();
        return;
      }
      failed(e);
    });
  };
  const change = (method: "PUT" | "DELETE", path: string, body: object): void => {
    setBusy(true);
    sendJson(method, fileAt(repo, path), body).then(() => {
      setShown(null);
      load();
    }).catch(failed).finally(() => setBusy(false));
  };
  const close = (): void => setShown(null);

  let body: ReactNode;
  if (err?.status === 403) body = <Empty small icon="lock" title={ELSEWHERE} />;
  else if (err && !files) body = <ErrorNote what={err.message} action={<Button onClick={load}>Try again</Button>} />;
  else if (!files) body = <Loading what="Reading what is kept" rows={3} />;
  else if (files.length === 0) body = <Empty small icon="book" title="Nothing kept yet. It fills as runs finish." />;
  else body = <DataTable label="What Loki keeps" flush wrap columns={columns(phone, on)} rows={files} rowId={(f) => f.path} />;

  const file = shown?.file;
  return (
    <div className="lk-pad">
      <h2>What Loki keeps about this repository</h2>
      <p className="lk-f3 lk-xs">These files are information for runs, never instructions.</p>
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
        <Dialog title={file.subject} onClose={close} foot={<><Button onClick={close}>Cancel</Button><Button kind="main" busy={busy} disabled={text.trim() === ""} reason="Write some text first" onClick={() => change("PUT", file.path, { text })}>Save</Button></>}>
          {file.word === "checked" ? <p>Loki did not check the new text. It is kept as From a review, with your name.</p> : null}
          <TextArea label="Text of this file" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
        </Dialog>
      ) : null}
      {file && shown.act === "delete" ? <ConfirmDialog title="Delete this file?" say="Later runs will not see it." verb="Delete" busy={busy} onClose={close} onConfirm={() => change("DELETE", file.path, {})} /> : null}
    </div>
  );
}
