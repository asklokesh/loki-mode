// What holds the label, one item per file, each with its plain reading and the edit itself (GET /v1/runs/:source/:run/checks). New file: the To check
// tab and the overview's lead card both draw these items, and WorkDetail.tsx stays the page that arranges them. The reading is factual only: lines
// added and removed. Loki never judges whether an edit is fair here; that is the person's call.
import type { CheckItem } from "../api";
import { diffReading } from "../lib/detail";

/** What to do with an item, in one sentence, by kind. Only a person can judge intent, so every sentence asks for a read, never for a verdict. */
function todo(it: CheckItem): string {
  const k = it.kind.toLowerCase();
  if (k.includes("weaken") || k.includes("changed test")) return "Read the edit. If the test still checks what it used to, this is fine.";
  if (k.includes("scope")) return "Read the edit and decide whether it belongs in this change.";
  if (k.includes("fail")) return "Read why it failed before sending the work back.";
  return "Read it and decide whether it should keep the label where it is.";
}

/** Items that name the same file are one item: the server de-duplicates by file, and this keeps an older answer from showing a file twice. */
export function dedupeByFile(items: readonly CheckItem[]): CheckItem[] {
  const seen = new Set<string>(), out: CheckItem[] = [];
  for (const it of items) {
    const key = it.file ? `f:${it.file}` : `p:${it.kind}:${it.plain}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push(it);
  }
  return out;
}

function Diff({ it }: { it: CheckItem }) {
  if (!it.diff || it.diff.lines.length === 0) return null;
  return (
    <div className="diff" role="region" aria-label={`The edit to ${it.file ?? "this file"}`}>
      <div className="cap">{diffReading(it.diff)}</div>
      {it.diff.lines.map((l, i) => <div key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "a" : l.startsWith("-") && !l.startsWith("---") ? "d" : l.startsWith("@@") ? "h" : undefined}>{l || " "}</div>)}
      {it.diff.truncated ? <div className="h">The rest of this edit is longer than the page shows. Open the pull request to read all of it.</div> : null}
    </div>
  );
}

/** full: the To check tab (the reading, the edit, Details). Otherwise the short form for the overview's lead card. */
export function CheckItems({ items, full }: { items: readonly CheckItem[]; full: boolean }) {
  return (
    <>
      {dedupeByFile(items).map((it, i) => {
        const reading = diffReading(it.diff);
        return (
          <div className="item" key={`${it.file ?? it.plain}-${i}`}>
            <span className="num">{i + 1}</span>
            <div>
              <b>{it.file ? it.plain.replace(/[.\s]+$/, "") : it.plain}{it.file ? <>: <span className="mono">{it.file}</span></> : null}</b>
              <div className="do">{reading ? `${reading} ` : ""}{todo(it)}</div>
              {full ? <Diff it={it} /> : null}
              {full ? <details><summary>Details</summary><div className="raw">{`kind: ${it.kind}\nfile: ${it.file ?? "none named"}\nholds the label: yes`}</div></details> : null}
            </div>
          </div>
        );
      })}
    </>
  );
}
