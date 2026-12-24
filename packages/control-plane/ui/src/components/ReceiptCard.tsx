// The receipt card on a run's Record tab: the picture, what is on it, and the buttons that share it. New file: WorkDetail.tsx holds the tab, not a card.
import { useEffect, useState } from "react";
import { canShareImage, getCard, pngOf, saveCardPdf, saveImage, shareImage, svgSrc, type CardAnswer, type CardShape, type CardShow } from "../lib/card";
import { todoOf } from "../lib/detail";
import { canCopyImage, copyImage, copyText } from "../lib/touch";
import { Button, Segmented, Switch, toast } from "./Controls";
import { FactList, Loading, Note } from "./Status";

const PARTS: [key: keyof CardShow, label: string][] = [["repo", "Repository name"], ["ask", "What was asked"], ["cost", "Cost"]];
const SHAPES = [{ value: "wide", label: "Wide, 1200 by 630" }, { value: "tall", label: "Tall, 1080 by 1350" }];

export function ReceiptCard({ source, run, merged, signerSay }: { source: string; run: string; merged: boolean; /** whose key sealed the receipt, the server's sentence */ signerSay?: string | undefined }) {
  const [show, setShow] = useState<CardShow>({ repo: true, ask: true, cost: true });
  const [shape, setShape] = useState<CardShape>("wide");
  const [answer, setAnswer] = useState<CardAnswer | null>(null);
  const [png, setPng] = useState<Blob | "none" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A changed switch clears the old card first: a button never shares a part that was just switched off.
  useEffect(() => {
    let on = true;
    setAnswer(null);
    setError(null);
    getCard(source, run, show).then((a) => { if (on) setAnswer(a); }, (e: Error) => { if (on) setError(e.message); });
    return () => { on = false; };
  }, [source, run, show]);
  const svg = answer?.svg[shape] ?? null;
  // The picture is made before a press, because a browser lets a page copy or share only right after one.
  useEffect(() => {
    let on = true;
    setPng(null);
    if (svg) pngOf(svg).then((b) => { if (on) setPng(b); }, () => { if (on) setPng("none"); });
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
  return (
    <>
      {error ? <Note tone="bad">{error}</Note> : null}
      {svg && card ? <img src={svgSrc(svg)} alt={`Receipt card: ${card.label}. ${card.under}`} style={{ display: "block", width: "100%", maxWidth: shape === "wide" ? 600 : 360, height: "auto" }} /> : error ? null : <Loading what="Drawing the card" />}
      {error && !card ? null : (
        <>
          <p className="lk-f2">This picture is everything that is shared. Nothing leaves this page until you press a button.</p>
          <Segmented label="Shape of the picture" value={shape} options={SHAPES} onChange={(v) => setShape(v === "tall" ? "tall" : "wide")} />
          {PARTS.map(([key, label]) => <p key={key} className="lk-line"><Switch label={label} checked={show[key]} onChange={(v) => setShow({ ...show, [key]: v })} /><span>{label}</span></p>)}
        </>
      )}
      {answer && card ? (
        <>
          <div className="lk-line">
            {png !== "none" && canCopyImage() ? <Button busy={!picture} onClick={() => { if (picture) void act(() => copyImage(picture), "Picture copied.", "Could not copy the picture. Download it instead."); }}>Copy image</Button> : null}
            {png !== "none" ? <Button busy={!picture} onClick={() => { if (picture) saveImage(picture, run); }}>Download image</Button> : null}
            <Button onClick={() => void act(() => saveCardPdf(source, run, show), null, "Could not download the PDF.")}>Download PDF</Button>
            <Button onClick={() => void copyText(answer.text)}>Copy text for a pull request</Button>
            {picture && canShareImage(picture, run) ? <Button onClick={() => void act(() => shareImage(picture, run), null, "Could not share the picture. Download it instead.")}>Share</Button> : null}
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
          <FactList items={[["What was asked", card.ask], ["Repository", card.repo], ...card.rows, ["Date", card.date], ["Receipt", card.id]]} />
          <p className="lk-f2">{card.check}</p>
        </>
      ) : null}
    </>
  );
}
