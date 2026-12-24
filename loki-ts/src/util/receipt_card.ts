// New file: receipt_surface.ts owns the pull request comment and the proof folder, commands/proof.ts owns the command; nothing owns a card layout that three writers and the Hub share.
// Pure: no file, no network, no clock. Every text from outside is masked, made one line and escaped.
import { maskOutbound, UNSAFE_TERMINAL_CHARS_RE } from "./redact.ts";
import { noLocalPaths, quoteSafe } from "../engine10/hold_labels.ts";

export type CardTone = "ok" | "plain" | "warn" | "bad";
/** What the caller knows about the run. Null: not known, and then the row is left out (cost: "not measured"). */
export interface CardFacts { run_id: string; repo: string | null; ask: string | null; promises: { met: number; total: number } | null; checks: { passed: number; total: number } | null; files_changed: number | null; seconds: number | null; cost_usd: number | null; cost_known: boolean; ended_at: string | null; shown_as: string | null; loki_version: string | null }
/** What the check of the receipt file said. integrity: verifyReceipt's verdict, or "TAMPERED" from runIdGuard, or "UNCHECKED". outcome: outcomeOf's word. */
export interface CardCheck { integrity: string; outcome: string; receipt_sha256: string | null; kid: string | null }
export interface CardShow { repo: boolean; ask: boolean; cost: boolean }
export const CARD_SHOW_DEFAULT: CardShow = { repo: true, ask: true, cost: true };
export interface ReceiptCard { v: 1; label: string; tone: CardTone; under: string; shown_as: string | null; ask: string | null; repo: string | null; rows: [name: string, value: string][]; date: string | null; id: string; check: string; made_by: string }
export const CARD_SIZES = { wide: [1200, 630], tall: [1080, 1350], page: [612, 792] } as const;
export type CardSize = keyof typeof CARD_SIZES;
/** A text's x, y is its left end on the baseline. */
export type DrawOp = { k: "rect"; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; r?: number } | { k: "line"; x1: number; y1: number; x2: number; y2: number; stroke: string; dash?: boolean } | { k: "text"; x: number; y: number; size: number; bold?: boolean; mono?: boolean; fill: string; text: string };
export interface DrawPage { w: number; h: number; ops: DrawOp[] }

const SIGNED = "Signed, and the receipt is exactly what was signed.";
const UNSIGNED = "Not signed: where it came from cannot be proven.";

/** A stored outcome is text from a file: a word that is no outcome, or only looks like VERIFIED, is never drawn as the label. */
const isOutcome = (word: string): boolean => /^[A-Z]+(?:_[A-Z]+)*$/.test(word) && word.length <= 32 && !word.startsWith("VERIFIED_");

export function cardLabel(integrity: string, said: string): { label: string; tone: CardTone; under: string } {
  if (integrity === "TAMPERED") return { label: "TAMPERED", tone: "bad", under: "This receipt was changed after it was sealed." };
  if (integrity !== "VERIFIED" && integrity !== "UNSIGNED") return { label: "NOT CHECKED", tone: "bad", under: "Loki could not check this receipt." };
  const outcome = said === "" || isOutcome(said) ? said : "UNREADABLE";
  const label = outcome.replace(/_/g, " ") || "NO RESULT";
  const half = integrity === "VERIFIED" ? SIGNED : UNSIGNED;
  if (outcome === "VERIFIED" || outcome === "ALREADY_SATISFIED") return { label, tone: integrity === "VERIFIED" ? "ok" : "plain", under: half };
  return { label, tone: outcome === "FAILED" || outcome === "UNREADABLE" ? "bad" : "warn", under: `This run did not prove the change. ${half}` };
}

const clip = (s: string, max: number): string => {
  const c = Array.from(s);
  return c.length > max ? `${c.slice(0, max - 3).join("")}...` : s;
};

/** A path of any machine that noLocalPaths left: an absolute, home, temp, drive or share path, by its shape. */
const PATH_RE = /(^|[\s"'`(\[{=,:;|])(?:\$TMPDIR|~[\w.-]*[\/\\]|~(?![\w.])|\/+(?=[\w.~-])|\\\\|[A-Za-z]:[\\/])[^\s"'`)\]}>,;|]*/g;

/** Outside text as the card holds it: masked, one line, no path, no live link, cut. */
const oneLine = (s: string, max: number): string => {
  const flat = noLocalPaths(s).replace(UNSAFE_TERMINAL_CHARS_RE, (c) => (c < " " ? " " : ""));
  const safe = noLocalPaths(flat).replace(/\bhttps?:\/\//gi, "link:").replace(PATH_RE, "$1[path]");
  return clip(safe.replace(/\s+/g, " ").trim(), max);
};

/** "owner/name" of a remote, or the folder's own name; null when it cannot be shown as it is. */
const repoName = (s: string): string | null => {
  if (noLocalPaths(s) === "~") return null; // the home folder's own name is a person's name
  const bare = s.trim().replace(/[\/\\]+$/, "").replace(/\.git$/, "");
  const remote = bare.includes("://") || bare.includes("@") || /^[\w.-]+\/[\w.-]+$/.test(bare);
  const parts = bare.split(/[\/\\:]/).slice(remote ? -2 : -1);
  if (!parts.every((p) => /^[A-Za-z0-9._-]{1,100}$/.test(p))) return null;
  const name = parts.join("/");
  return maskOutbound(name) === name ? name : null;
};

const measured = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;

const duration = (seconds: number): string => {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};

export function cardOf(facts: CardFacts, check: CardCheck, show?: Partial<CardShow>): ReceiptCard {
  const on: CardShow = { ...CARD_SHOW_DEFAULT, ...show };
  const said = cardLabel(check.integrity, check.outcome), shown = facts.shown_as?.replace(/_/g, " ") ?? "";
  // The receipt is sealed before the last check and before a stop: when what came after took the result back, the big word is the result the run has now.
  const good = (w: string): boolean => w === "VERIFIED" || w === "ALREADY SATISFIED", lowered = good(said.label) && shown !== "" && !good(shown);
  const { label, tone, under } = !lowered ? said : { label: isOutcome(shown.replace(/ /g, "_")) ? shown : "UNREADABLE", tone: (shown === "FAILED" || shown === "TAMPERED" ? "bad" : "warn") as CardTone, under: "The receipt was sealed with a better result. What came after took it back." };
  const rows: ReceiptCard["rows"] = [];
  const p = facts.promises;
  if (p && measured(p.met) && measured(p.total)) rows.push(["Promises met", `${p.met} of ${p.total}`]);
  const c = facts.checks;
  if (c && measured(c.passed) && measured(c.total)) rows.push(["Checks passed", `${c.passed} of ${c.total}`]);
  if (measured(facts.files_changed)) rows.push(["Files changed", String(facts.files_changed)]);
  if (measured(facts.seconds)) rows.push(["Time", duration(facts.seconds)]);
  if (on.cost) rows.push(["Cost", facts.cost_known && measured(facts.cost_usd) ? `$${facts.cost_usd.toFixed(2)}` : "not measured"]);
  const sha = check.receipt_sha256 !== null && /^[0-9a-f]{64}$/.test(check.receipt_sha256) ? check.receipt_sha256.slice(0, 12) : null;
  const run = /^[A-Za-z0-9._-]{1,128}$/.test(facts.run_id) ? facts.run_id : "this run";
  const version = facts.loki_version !== null && /^\d+\.\d+\.\d+$/.test(facts.loki_version) ? ` ${facts.loki_version}` : "";
  return {
    v: 1,
    label,
    tone,
    under,
    shown_as: /^[A-Z ]{1,24}$/.test(shown) && shown !== label && !shown.includes("VERIFIED") ? shown : null,
    ask: on.ask && facts.ask !== null ? oneLine(facts.ask, 120) || null : null,
    repo: on.repo && facts.repo !== null ? repoName(facts.repo) : null,
    rows,
    date: /^(\d{4}-\d{2}-\d{2})T[\d:.]+(?:Z|\+00:00)$/.exec(facts.ended_at ?? "")?.[1] ?? null,
    id: sha ?? "no receipt",
    check: `Check it: loki receipt verify ${run}${sha ? `, receipt sha256 ${sha}` : ""}`,
    made_by: `Loki Mode${version}`,
  };
}

const INK = "#16181D", DIM = "#454B55", WHITE = "#FFFFFF", EDGE = "#DCDFE4", MARK = "#3D3A9C";
const TONE: Record<CardTone, string> = { ok: "#17714A", plain: "#454B55", warn: "#8A5200", bad: "#B4261E" };

/** Words onto at most `lines` lines of `max` characters; what does not fit ends with "...". The width of a character is an estimate. */
const wrap = (text: string, max: number, lines: number): string[] => {
  const out: string[] = [];
  let rest = text;
  while (rest && out.length < lines - 1 && Array.from(rest).length > max) {
    const head = Array.from(rest).slice(0, max + 1).join("");
    const space = head.lastIndexOf(" ");
    const cut = space > 0 ? head.slice(0, space) : Array.from(rest).slice(0, max).join("");
    out.push(cut);
    rest = rest.slice(cut.length).trimStart();
  }
  if (rest) out.push(clip(rest, max));
  return out;
};

export function cardDraw(card: ReceiptCard, size: CardSize): DrawPage {
  const [w, h] = CARD_SIZES[size];
  const u = w / 1200;
  const tall = size !== "wide";
  const gap = tall ? 1.6 : 1;
  const left = 48 * u, width = w - 2 * left;
  const ops: DrawOp[] = [
    { k: "rect", x: 0, y: 0, w, h, fill: WHITE },
    { k: "rect", x: 8 * u, y: 8 * u, w: w - 16 * u, h: h - 16 * u, stroke: EDGE, r: 16 * u },
  ];
  const rect = (x: number, y: number, rw: number, rh: number, fill: string, r?: number): void => {
    ops.push({ k: "rect", x, y, w: rw, h: rh, fill, ...(r ? { r } : {}) });
  };
  const line = (x1: number, y1: number, x2: number, y2: number, stroke: string, dash?: boolean): void => {
    ops.push({ k: "line", x1, y1, x2, y2, stroke, ...(dash ? { dash } : {}) });
  };
  const text = (value: string, x: number, y: number, px: number, fill: string, o: { bold?: boolean; mono?: boolean } = {}): void => {
    ops.push({ k: "text", x, y, size: px * u, fill, text: value, ...o });
  };
  const fit = (value: string, px: number, room: number, lines: number, mono = false): string[] => wrap(value, Math.max(4, Math.floor(room / ((mono ? 0.6 : 0.56) * px * u))), lines);

  // The mark: the 24 unit square of the Hub's logo with its L, as rectangles.
  const s = 2 * u, top = 36 * u;
  rect(left, top, 24 * s, 24 * s, MARK, 6 * s);
  rect(left + 6.5 * s, top + 6 * s, 3 * s, 12 * s, WHITE);
  rect(left + 6.5 * s, top + 15 * s, 10 * s, 3 * s, WHITE);
  text("Loki Mode receipt", left + 64 * u, top + 33 * u, 26, INK, { bold: true });

  const bandTop = (36 + 48 + 20 * gap) * u, bandH = 84 * u;
  const color = TONE[card.tone];
  if (card.tone === "ok") {
    rect(left, bandTop, width, bandH, color, 12 * u);
    line(left + 28 * u, bandTop + 44 * u, left + 42 * u, bandTop + 58 * u, WHITE);
    line(left + 42 * u, bandTop + 58 * u, left + 68 * u, bandTop + 26 * u, WHITE);
    text(card.label, left + 92 * u, bandTop + 58 * u, 44, WHITE, { bold: true });
  } else {
    rect(left, bandTop, width, bandH, WHITE);
    const right = left + width, bottom = bandTop + bandH;
    line(left, bandTop, right, bandTop, color, true);
    line(right, bandTop, right, bottom, color, true);
    line(right, bottom, left, bottom, color, true);
    line(left, bottom, left, bandTop, color, true);
    text(fit(card.label, 44, width - 56 * u, 1)[0] ?? "", left + 28 * u, bandTop + 58 * u, 44, color, { bold: true });
  }

  let y = bandTop + bandH;
  const put = (value: string, px: number, step: number, fill: string, lines: number, bold = false): void => {
    for (const part of fit(value, px, width, lines)) {
      y += step * u;
      text(part, left, y, px, fill, bold ? { bold } : {});
    }
  };
  put(card.under, 22, 32, DIM, 2);
  if (card.shown_as) put(`Shown on the Hub as ${card.shown_as}`, 18, 28, DIM, 1);
  if (card.ask) {
    y += 8 * gap * u;
    put(card.ask, 26, 32, INK, 2, true);
  }
  if (card.repo) put(card.repo, 20, 30, DIM, 1);

  y += 8 * gap * u;
  const columns = tall ? 1 : 2, column = width / columns, step = 36 * gap * u;
  card.rows.forEach(([name, value], i) => {
    const x = left + (i % columns) * column;
    const at = y + (Math.floor(i / columns) + 1) * step;
    text(name, x, at, 22, DIM);
    text(value, x + 220 * u, at, 22, INK, { bold: true });
  });

  const foot = h - 20 * u;
  const check = fit(card.check, 16, width, 2, true);
  const firstCheck = foot - (check.length * 24) * u;
  line(left, firstCheck - 52 * u, left + width, firstCheck - 52 * u, EDGE);
  text(card.date ? `${card.date}  receipt ${card.id}` : `receipt ${card.id}`, left, firstCheck - 24 * u, 16, DIM, { mono: true });
  check.forEach((part, i) => text(part, left, firstCheck + i * 24 * u, 16, DIM, { mono: true }));
  text(card.made_by, left, foot, 16, DIM, { mono: true });
  return { w, h, ops };
}

/** Text and attribute values: characters XML 1.0 does not allow are removed, the five markup characters escaped. */
const xml = (s: string): string => s.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const num = (n: number): string => String(Math.round(n * 100) / 100);
const SANS = "system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif";
const MONO = "ui-monospace, Menlo, Consolas, monospace";

/** The xmlns below is the SVG namespace, a name and not a link: the only address in the output. */
export function cardSvg(card: ReceiptCard, size: "wide" | "tall"): string {
  const page = cardDraw(card, size);
  const stroke = num(page.w / 300);
  const body = page.ops.map((op) => {
    if (op.k === "rect") return `<rect x="${num(op.x)}" y="${num(op.y)}" width="${num(op.w)}" height="${num(op.h)}"${op.r ? ` rx="${num(op.r)}"` : ""} fill="${xml(op.fill ?? "none")}"${op.stroke ? ` stroke="${xml(op.stroke)}"` : ""}/>`;
    if (op.k === "line") return `<line x1="${num(op.x1)}" y1="${num(op.y1)}" x2="${num(op.x2)}" y2="${num(op.y2)}" stroke="${xml(op.stroke)}" stroke-width="${stroke}" stroke-linecap="round"${op.dash ? ` stroke-dasharray="14 10"` : ""}/>`;
    return `<text x="${num(op.x)}" y="${num(op.y)}" font-family="${op.mono ? MONO : SANS}" font-size="${num(op.size)}"${op.bold ? ` font-weight="700"` : ""} fill="${xml(op.fill)}">${xml(op.text)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${page.w}" height="${page.h}" viewBox="0 0 ${page.w} ${page.h}" role="img" aria-label="${xml(`${card.label}. ${card.under}`)}">\n${body.join("\n")}\n</svg>\n`;
}

/** The card as markdown for a pull request. */
export function cardText(card: ReceiptCard): string {
  const out = ["<!-- loki-card -->", `**Loki receipt: ${card.label}**`, "", card.under];
  if (card.shown_as) out.push(`Shown on the Hub as ${card.shown_as}`);
  if (card.ask) out.push("", `> ${quoteSafe(card.ask)}`);
  out.push("");
  if (card.repo) out.push(`- Repository: ${quoteSafe(card.repo)}`);
  for (const [name, value] of card.rows) out.push(`- ${name}: ${value}`);
  if (card.date) out.push(`- Date: ${card.date}`);
  out.push("", `\`${card.check}\``, "", card.made_by);
  return `${out.join("\n")}\n`;
}

/** The same facts as bare lines for a terminal or a chat. */
export function cardPlain(card: ReceiptCard): string {
  const out = [`Loki receipt: ${card.label}`, card.under];
  if (card.shown_as) out.push(`Shown on the Hub as ${card.shown_as}`);
  if (card.ask) out.push(card.ask);
  if (card.repo) out.push(`Repository: ${card.repo}`);
  for (const [name, value] of card.rows) out.push(`${name}: ${value}`);
  if (card.date) out.push(`Date: ${card.date}`);
  out.push(card.check, card.made_by);
  return `${out.map((l) => l.replace(UNSAFE_TERMINAL_CHARS_RE, "?")).join("\n")}\n`;
}
