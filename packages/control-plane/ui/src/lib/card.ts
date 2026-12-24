// The receipt card of a run in the browser: read it, make its PNG, copy, save and share it. New file: lib/detail.ts holds the run's events and its receipt, no picture.
import { failIfNotOk } from "../api";
import { base, headers, runPath, saveBlob } from "./detail";

export interface CardShow { repo: boolean; ask: boolean; cost: boolean }
export type CardShape = "wide" | "tall";
/** GET .../card. The server lays the card out; this page never words one. */
export interface CardAnswer {
  card: { label: string; tone: string; under: string; shown_as: string | null; ask: string | null; repo: string | null; rows: [string, string][]; date: string | null; id: string; check: string; made_by: string };
  svg: Record<CardShape, string>;
  text: string;
  plain: string;
  show: CardShow;
  /** The run was sealed VERIFIED and reads lower today. */
  lowered?: { sentence: string; why: string; todo: string } | null;
  lowered_now?: boolean;
}

async function read(source: string, run: string, show: CardShow, pdf: boolean): Promise<Response> {
  const q = new URLSearchParams();
  for (const k of ["repo", "ask", "cost"] as const) if (!show[k]) q.set(k, "0");
  if (pdf) q.set("format", "pdf");
  const res = await fetch(`${base()}${runPath(source, run)}/card?${q}`, { headers: headers() });
  await failIfNotOk(res);
  return res;
}
/** The card, or an error the page can say: an answer that lacks a part would break the whole tab. */
export async function getCard(source: string, run: string, show: CardShow): Promise<CardAnswer> {
  const a = (await (await read(source, run, show, false)).json()) as Partial<CardAnswer> | null;
  if (typeof a?.svg?.wide !== "string" || typeof a.svg.tall !== "string" || !Array.isArray(a.card?.rows)) throw new Error("The Hub's answer about this card could not be read. Reload the page.");
  return a as CardAnswer;
}
export const saveCardPdf = async (source: string, run: string, show: CardShow): Promise<void> => saveBlob(await (await read(source, run, show, true)).blob(), `loki-receipt-${run}.pdf`);

export const svgSrc = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
/** The SVG drawn at its own size on a canvas, as a PNG. */
export async function pngOf(svg: string): Promise<Blob> {
  const img = new Image();
  img.src = svgSrc(svg);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const pen = canvas.getContext("2d");
  if (!pen) throw new Error("no canvas");
  pen.drawImage(img, 0, 0);
  const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!png) throw new Error("no picture");
  return png;
}

const pngFile = (png: Blob, run: string): File => new File([png], `loki-receipt-${run}.png`, { type: "image/png" });
/** A browser offers the picture clipboard only on this computer's own address or over https. */
export const canCopyImage = (): boolean => typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function";
export const copyImage = (png: Blob): Promise<void> => navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
export const canShareImage = (png: Blob, run: string): boolean => typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [pngFile(png, run)] });
export const shareImage = (png: Blob, run: string): Promise<void> => navigator.share({ files: [pngFile(png, run)] });
export const saveImage = (png: Blob, run: string): void => saveBlob(png, `loki-receipt-${run}.png`);
