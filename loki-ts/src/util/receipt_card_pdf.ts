// The PDF byte format is a second writer of the DrawPage of receipt_card.ts and would double that file.
import { cardDraw, type DrawOp, type ReceiptCard } from "./receipt_card.ts";

const PAGE_W = 612, PAGE_H = 792, MARGIN = 72, WRAP = 86;
const MEANINGS: readonly string[] = [
  "VERIFIED: the checks ran outside the model and passed.",
  "ALREADY SATISFIED: the code already did what was asked.",
  "NOT PROVEN: the run did not prove the change.",
  "FAILED: a check failed.",
  "TAMPERED: the receipt was changed after it was sealed.",
  "NOT CHECKED: Loki could not check the receipt.",
];

const num = (n: number): string => (Number.isFinite(n) ? n : 0).toFixed(2);
/** A PDF literal string. Every output character is Latin-1, so a string's length is its byte count. */
const pdfStr = (s: string): string => {
  const one = s.replace(/[\r\n\t]/g, " ");
  const latin = one.replace(/[^\x20-\xff]/gu, "?");
  return `(${latin.replace(/[\\()]/g, "\\$&")})`;
};
const color = (c: string): string => {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
  return [1, 2, 3].map((i) => (hex ? parseInt(hex[i]!, 16) / 255 : 0).toFixed(3)).join(" ");
};
const textOp = (x: number, y: number, size: number, font: string, fill: string, text: string): string => `BT /${font} ${num(size)} Tf ${color(fill)} rg ${num(x)} ${num(y)} Td ${pdfStr(text)} Tj ET`;

/** One drawing operation in PDF coordinates, which start at the bottom left. */
const drawn = (op: DrawOp): string => {
  if (op.k === "text") return textOp(op.x, PAGE_H - op.y, op.size, op.mono ? "F3" : op.bold ? "F2" : "F1", op.fill, op.text);
  if (op.k === "line") return `q ${color(op.stroke)} RG ${op.width ? `${num(op.width)} w 1 J ` : ""}${op.dash ? "[7 6] 0 d " : ""}${num(op.x1)} ${num(PAGE_H - op.y1)} m ${num(op.x2)} ${num(PAGE_H - op.y2)} l S Q`;
  if (!op.fill && !op.stroke) return "";
  const paint = op.fill && op.stroke ? "B" : op.fill ? "f" : "S";
  const set = `${op.fill ? `${color(op.fill)} rg ` : ""}${op.stroke ? `${color(op.stroke)} RG ` : ""}`;
  return `q ${set}${num(op.x)} ${num(PAGE_H - op.y - op.h)} ${num(op.w)} ${num(op.h)} re ${paint} Q`;
};

const wrapped = (text: string): string[] => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > WRAP) {
      lines.push(line);
      line = "";
    }
    line = line ? `${line} ${word}` : word;
    while (line.length > WRAP) {
      lines.push(line.slice(0, WRAP));
      line = line.slice(WRAP);
    }
  }
  if (line) lines.push(line);
  return lines;
};

/** Page two: how a reader checks the receipt. An empty entry is a blank line. */
const howToCheck = (card: ReceiptCard, sha256: string | null): string => {
  const sha = sha256 && /^[0-9a-f]{64}$/.test(sha256) ? `Receipt sha256: ${sha256}` : card.id === "no receipt" ? "" : `Receipt sha256 begins: ${card.id}`;
  const body = [card.check, sha, "", ...MEANINGS, "", "The whole signed record is receipt.json: for agents and auditors."];
  let y = PAGE_H - MARGIN;
  const ops = [textOp(MARGIN, y, 14, "F2", "#000000", "How to check this receipt")];
  y -= 28;
  for (const entry of body) {
    for (const line of entry ? wrapped(entry) : [""]) {
      if (line) ops.push(textOp(MARGIN, y, 11, "F1", "#000000", line));
      y -= 16;
    }
  }
  return ops.join("\n");
};

/** The receipt card as a two page PDF: the card, then how to check it. `sha256` is the receipt's full hash when the caller has it; the card holds only its start. */
export function cardPdf(card: ReceiptCard, sha256: string | null = null): Uint8Array {
  const stream = (body: string): string => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  const page = (content: number): string => `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 7 0 R /F2 8 0 R /F3 9 0 R >> >> /Contents ${content} 0 R >>`;
  const font = (name: string): string => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] >>`,
    page(4),
    stream(cardDraw(card, "page").ops.map(drawn).filter(Boolean).join("\n")),
    page(6),
    stream(howToCheck(card, sha256)),
    font("Helvetica"),
    font("Helvetica-Bold"),
    font("Courier"),
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
