// The receipt card on a run's Record tab: the picture, what is on it, and the buttons that share it. New file: WorkDetail.tsx holds the tab, not a card.
import { useEffect, useState } from "react";
import { canShareImage, getCard, pngOf, saveCardPdf, saveImage, shareImage, svgSrc, type CardAnswer, type CardShape, type CardShow } from "../lib/card";
import { todoOf } from "../lib/detail";
import { canCopyImage, copyImage, copyText } from "../lib/touch";
import { Button, MenuButton, Segmented, Switch, toast, type MenuItem } from "./Controls";
import { FactList, Loading, Note } from "./Status";

const PARTS: [key: keyof CardShow, label: string][] = [["repo", "Repository name"], ["ask", "What was asked"], ["cost", "Cost"]];
const SHAPES = [{ value: "wide", label: "Wide, 1200 by 630" }, { value: "tall", label: "Tall, 1080 by 1350" }];

export function ReceiptCard({ source, run, merged, signerSay }: { source: string; run: string; merged: boolean; /** whose key sealed the receipt, the server's sentence */ signerSay?: string | undefined }) {
  const [show, setShow] = useState<CardShow>({ repo: true, ask: true, cost: true });
  const [shape, setShape] = useState<CardShape>("wide");
  const [made, setAnswer] = useState<{ key: string; card: CardAnswer } | null>(null);
  const [rendered, setPng] = useState<{ svg: string; picture: Blob | "none" } | null>(null);
  const [failure, setError] = useState<{ key: string; text: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([source, run, show, attempt]);
  const answer = made?.key === key ? made.card : null;
  const error = failure?.key === key ? failure.text : null;
  // A changed switch clears the old card first: a button never shares a part that was just switched off.
  useEffect(() => {
    let on = true;
    setAnswer(null);
    setError(null);
    getCard(source, run, show).then((a) => { if (on) setAnswer({ key, card: a }); }, (e: Error) => { if (on) setError({ key, text: e.message }); });
    return () => { on = false; };
  }, [key, source, run, show]);
  const svg = answer?.svg[shape] ?? null;
  const png = rendered && rendered.svg === svg ? rendered.picture : null;
  // The picture is made before a press, because a browser lets a page copy or share only right after one.
  useEffect(() => {
    let on = true;
    setPng(null);
    if (svg) pngOf(svg).then((b) => { if (on) setPng({ svg, picture: b }); }, () => { if (on) setPng({ svg, picture: "none" }); });
    return () => { on = false; };
  }, [svg]);

  const act = async (f: () => Promise<void>, done: string | null, failed: string): Promise<void> => {
    try {
      await f();
      if (done) toast({ text: done });
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast({ text: failed, error: true }); // AbortError: the person closed the share sheet
    }
  };
  const picture = png instanceof Blob ? png : null, card = answer?.card ?? null;
  // One button: the best way this browser has to pass the card on. The other ways are in the menu beside it.
  const ways: { label: string; go: () => void }[] = !answer ? [] : [
    ...(picture && canShareImage(picture, run) ? [{ label: "Share", go: () => void act(() => shareImage(picture, run), null, "Could not share the picture. Download it instead.") }] : []),
    ...(picture && canCopyImage() ? [{ label: "Copy image", go: () => void act(() => copyImage(picture), "Picture copied.", "Could not copy the picture. Download it instead.") }] : []),
    ...(picture ? [{ label: "Download image", go: () => saveImage(picture, run) }] : []),
    { label: "Download PDF", go: () => void act(() => saveCardPdf(source, run, show), null, "Could not download the PDF.") },
    { label: "Copy text for a pull request", go: () => void copyText(answer.text) },
  ];
  const [best, ...others] = ways;
  return (
    <>
      {error ? <div className="lk-field"><Note tone="bad">{error}</Note><Button onClick={() => setAttempt(n => n + 1)}>Try again</Button></div> : null}
      {svg && card ? <img src={svgSrc(svg)} alt={`Receipt card: ${card.label}. ${card.under}`} style={{ display: "block", width: "100%", maxWidth: shape === "wide" ? 600 : 360, height: "auto" }} /> : error ? null : <Loading what="Drawing the card" />}
      <p className="lk-f2">The preview shows what will be shared. Use the receipt to verify the signature and inspect the evidence for this run.</p>
      <Segmented label="Shape of the picture" value={shape} options={SHAPES} onChange={(v) => setShape(v === "tall" ? "tall" : "wide")} />
      {PARTS.map(([part, label]) => <p key={part} className="lk-line"><Switch label={label} checked={show[part]} onChange={(v) => setShow({ ...show, [part]: v })} /><span>{label}</span></p>)}
      {answer && card ? (
        <>
          <div className="lk-line">
            {png === null ? <Button busy>Making the picture</Button> : best ? <Button onClick={best.go}>{best.label}</Button> : null}
            <MenuButton align="end" ariaLabel="More ways to share the receipt card" items={(png === null ? ways : others).map((w): MenuItem => ({ label: w.label, onSelect: w.go }))} />
          </div>
          {png === "none" ? <Note>This browser cannot make the picture. Download the PDF instead.</Note> : canCopyImage() ? null : <p className="lk-f2">This browser cannot copy a picture from this page. Download it instead.</p>}
          <p><b>{card.label}</b>. {answer.lowered ? answer.lowered.sentence : card.under}{card.shown_as ? ` Shown on the Hub as ${card.shown_as}.` : ""}</p>
          {signerSay ? <p>{signerSay}</p> : null}
          {answer.lowered ? (
            <>
              <p>Why: {answer.lowered.why}</p>
              <p>What to do: {todoOf(answer.lowered, merged)}</p>
            </>
          ) : null}
          <FactList items={[["What was asked", card.ask], ["Repository", card.repo], ...card.rows, ["Date", card.date], ["Receipt", card.id], ["Source", source], ["Run", run]]} />
          <p className="lk-f2">{card.check}</p>
        </>
      ) : null}
    </>
  );
}
