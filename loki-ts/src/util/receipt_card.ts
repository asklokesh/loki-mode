// New file: receipt_surface.ts owns the pull request comment and the proof folder, commands/proof.ts owns the command; nothing owns a card layout that three writers and the Hub share.
// Pure: no file, no network, no clock. Every text from outside is masked, made one line and escaped.
import { maskOutbound, UNSAFE_TERMINAL_CHARS_RE } from "./redact.ts";
import { noLocalPaths, quoteSafe } from "../engine10/hold_labels.ts";

export type CardTone = "ok" | "plain" | "warn" | "bad";
/** What the caller knows about the run. Null: not known, and then the row is left out (cost: "not measured"). */
export interface CardFacts { run_id: string; repo: string | null; ask: string | null; promises: { met: number; total: number } | null; checks: { passed: number; total: number; before?: number } | null; files_changed: number | null; seconds: number | null; cost_usd: number | null; cost_known: boolean; ended_at: string | null; shown_as: string | null; signed_as?: string | null; loki_version: string | null }
/** What the check of the receipt file said. integrity: verifyReceipt's verdict, or "TAMPERED" from runIdGuard, or "UNCHECKED". outcome: outcomeOf's word. */
export interface CardCheck { integrity: string; outcome: string; receipt_sha256: string | null; kid: string | null }
export interface CardShow { repo: boolean; ask: boolean; cost: boolean }
export const CARD_SHOW_DEFAULT: CardShow = { repo: true, ask: true, cost: true };
export interface ReceiptCard { v: 1; label: string; tone: CardTone; under: string; shown_as: string | null; ask: string | null; repo: string | null; /** what the seal is drawn from; null when the run did not say */ lines: { met: number; total: number } | null; rows: [name: string, value: string][]; date: string | null; id: string; check: string; made_by: string }
export const CARD_SIZES = { wide: [1200, 630], tall: [1080, 1350], page: [612, 792] } as const;
export type CardSize = keyof typeof CARD_SIZES;
/** A text's x, y is its left end on the baseline. */
export type DrawOp = { k: "rect"; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; r?: number } | { k: "line"; x1: number; y1: number; x2: number; y2: number; stroke: string; dash?: boolean; width?: number } | { k: "text"; x: number; y: number; size: number; bold?: boolean; mono?: boolean; fill: string; text: string };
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
  // Signed under older rules that today's rules read lower: the card says so, for the reader who saw the better word somewhere else.
  const older = !good(said.label) && said.tone !== "bad" && facts.signed_as === "VERIFIED" ? { ...said, under: `It was signed as verified. By the rules Loki has today it reads ${said.label.toLowerCase()}.` } : said;
  const { label, tone, under } = !lowered ? older : { label: isOutcome(shown.replace(/ /g, "_")) ? shown : "UNREADABLE", tone: (shown === "FAILED" || shown === "TAMPERED" ? "bad" : "warn") as CardTone, under: "The receipt was sealed with a better result. What came after took it back." };
  const rows: ReceiptCard["rows"] = [];
  const p = facts.promises;
  if (p && measured(p.met) && measured(p.total)) rows.push(["Promises met", `${p.met} of ${p.total}`]);
  const c = facts.checks;
  if (c && measured(c.passed) && measured(c.total)) rows.push(["Checks passed", `${c.passed} of ${c.total}`]);
  if (c && measured(c.before ?? null) && c.before! > 0) rows.push(["Already failing", String(c.before)]);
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
    lines: p && measured(p.met) && measured(p.total) && p.total > 0 ? { met: Math.min(Math.floor(p.met), Math.floor(p.total)), total: Math.floor(p.total) } : null,
    rows,
    date: /^(\d{4}-\d{2}-\d{2})T[\d:.]+(?:Z|\+00:00)$/.exec(facts.ended_at ?? "")?.[1] ?? null,
    id: sha ?? "no receipt",
    check: `Check it: loki receipt verify ${run}${sha ? `, receipt sha256 ${sha}` : ""}`,
    made_by: `Loki Mode${version}`,
  };
}

const INK = "#0E0E0E", DIM = "#5F5D58", PAPER = "#F4F3F1", EDGE = "#D9D7D1", VIOLET = "#6D3AE8";
/** Autonomi's six dots, in a 24 unit box. */
const DOTS = [[12, 4], [8, 12], [16, 12], [4, 20], [12, 20], [20, 20]] as const;

/** The width of a text in units of its size: an estimate, on the wide side, as no font is measured here. */
const em = (text: string, mono = false): number => Array.from(text).reduce((n, c) => n + (c > "\u10ff" ? 1.02 : mono ? 0.61 : /[MW@%]/.test(c) ? 0.95 : /[A-Zmw]/.test(c) ? 0.72 : /[ .,:;'|ijlt!()\/-]/.test(c) ? 0.36 : 0.58), 0);

/** Words onto at most `lines` lines of `room` (in units of the size); what does not fit ends with "...". */
const wrap = (text: string, room: number, lines: number, mono = false): string[] => {
  const out: string[] = [];
  let rest = Array.from(text);
  const fits = (): number => { let n = rest.length; while (n > 1 && em(rest.slice(0, n).join(""), mono) > room) n--; return n; };
  while (rest.length) {
    let n = fits();
    if (n < rest.length && out.length === lines - 1) { while (n > 1 && em(`${rest.slice(0, n).join("")}...`, mono) > room) n--; out.push(`${rest.slice(0, n).join("").trimEnd()}...`); break; }
    if (n < rest.length && rest[n] !== " ") { const space = rest.lastIndexOf(" ", n); if (space > 0) n = space; }
    out.push(rest.slice(0, n).join(""));
    rest = Array.from(rest.slice(n).join("").trimStart());
  }
  return out;
};

/**
 * The seal of the run, as the Hub draws it (ui/src/components/Mark.tsx, which the engine cannot import), in a box of 24 units of `s` around cx, cy.
 * It is made of round ended lines, the one stroke both writers (SVG and PDF) have. Only a proven and signed run gets the heavy closed ring.
 */
function seal(card: ReceiptCard, cx: number, cy: number, s: number): DrawOp[] {
  const ops: DrawOp[] = [], rad = (a: number): number => (a - 90) * Math.PI / 180;
  const stroke = (x1: number, y1: number, x2: number, y2: number, w: number, color = INK): void => { ops.push({ k: "line", x1: cx + x1 * s, y1: cy + y1 * s, x2: cx + x2 * s, y2: cy + y2 * s, stroke: color, width: w * s }); };
  /** An arc whose round ends stay inside a0 to a1. */
  const arc = (a0: number, a1: number, w: number, color = INK, whole = false): void => {
    const cap = whole ? 0 : w / 16 * 180 / Math.PI, m = (a0 + a1) / 2, half = Math.max((a1 - a0) / 2 - cap, 0.3), n = Math.max(1, Math.ceil(half / 3));
    for (let i = 0; i < n; i++) { const p = rad(m - half + 2 * half * i / n), q = rad(m - half + 2 * half * (i + 1) / n); stroke(8 * Math.cos(p), 8 * Math.sin(p), 8 * Math.cos(q), 8 * Math.sin(q), w, color); }
  };
  const broke = (a0: number, a1: number, w: number): void => {
    const m = rad((a0 + a1) / 2), h = Math.min(3.6, Math.max(1.2, 8 * Math.sin((a1 - a0) * Math.PI / 360) - w / 2)), k = m + Math.PI / 2 + 0.42;
    stroke(10.2 * Math.cos(m) - h * Math.cos(k), 10.2 * Math.sin(m) - h * Math.sin(k), 10.2 * Math.cos(m) + h * Math.cos(k), 10.2 * Math.sin(m) + h * Math.sin(k), w);
  };
  // a changed receipt's numbers are nobody's: every piece is out
  if (card.label === "TAMPERED") { for (let i = 0; i < 3; i++) broke(i * 120 + 4.5, (i + 1) * 120 - 4.5, 3); return ops; }
  if (!card.lines || card.tone === "bad" && card.label !== "FAILED") { for (let i = 0; i < 13; i++) arc(i * 360 / 13, i * 360 / 13 + 8.5, 1); return ops; }
  const { met, total } = card.lines, passed = ["VERIFIED", "ALREADY SATISFIED", "TESTED"].includes(card.label), failed = card.label === "FAILED";
  const light = passed && !(card.tone === "ok" && card.label === "VERIFIED"), done = passed ? met : Math.min(met, total - 1);
  if (total <= 24) {
    const step = 360 / total, gap = total === 1 ? 14 : Math.min(9, step * 0.24), full = Math.min(3, step * Math.PI * 8 / 180 * 0.72), w = light ? full * 0.6 : full;
    for (let i = 0; i < total; i++) { const a = i * step + gap / 2, b = (i + 1) * step - gap / 2; if (i < done) arc(a, b, w); else if (failed && i === done) broke(a, b, full); else arc(a, b, light ? Math.min(1, w / 2) : 1); }
    return ops;
  }
  const w = light ? 2 : 3.8, span = done ? Math.max(Math.min(360 * done / total, 360 - (failed ? 100 : total > done ? 60 : 0)), 30) : 0;
  arc(0, 360, 1.2, "#535352", true);
  if (span) arc(0, span, w, INK, span === 360);
  if (failed) broke(span + 18, span + 84, 3.8);
  return ops;
}

/** The result and its seal fill the top, then what was asked, then the numbers, then how to check it. Only a proven and signed run gets the solid rule and the heavy word. */
export function cardDraw(card: ReceiptCard, size: CardSize): DrawPage {
  const [w, h] = CARD_SIZES[size], u = w / 1200, tall = size !== "wide", left = 56 * u, width = w - 2 * left;
  const ops: DrawOp[] = [{ k: "rect", x: 0, y: 0, w, h, fill: PAPER }];
  const line = (x1: number, y1: number, x2: number, y2: number, stroke: string, o: { dash?: boolean; width?: number } = {}): void => { ops.push({ k: "line", x1, y1, x2, y2, stroke, ...o }); };
  const text = (value: string, x: number, y: number, px: number, fill: string, o: { bold?: boolean; mono?: boolean } = {}): void => { ops.push({ k: "text", x, y, size: px * u, fill, text: value, ...o }); };
  const fit = (value: string, px: number, room: number, lines: number, mono = false): string[] => wrap(value, room / (px * u), lines, mono);
  /** The largest size up to `px` at which the text stands on one line. */
  const sized = (value: string, px: number, room: number): number => Math.min(px, room / (em(value) * u));

  // The logo: a line of no length with round ends is a dot in both writers (0.02 keeps it one after rounding).
  const dot = 1.75 * u, top = 32 * u;
  for (const [x, y] of DOTS) line(left + x * dot, top + y * dot, left + x * dot + 0.02, top + y * dot, VIOLET, { width: 6 * dot });
  text("LOKI MODE RECEIPT", left + 58 * u, top + 29 * u, 22, VIOLET, { bold: true });

  // The result: the seal, the word, what the word means here. A failure stands on ink.
  const ok = card.tone === "ok", s = (tall ? 8 : 6) * u, sealY = (tall ? 220 : 170) * u, x = left + 24 * s + (tall ? 28 : 24) * u, room = left + width - x;
  ops.push(...seal(card, left + 11 * s, sealY, card.label === "TAMPERED" ? s * 0.85 : s)); // its pieces lie outside the ring
  const block = { FAILED: 3.6, TAMPERED: 5.6 }[card.label], inset = block ? 14 * u : 0; // the width of the bold word in units of its size
  const labelY = (tall ? 214 : 162) * u, labelPx = sized(card.label, tall ? 104 : 76, room - 2 * inset), under = fit(card.under, tall ? 28 : 24, room, 3), underStep = (tall ? 38 : 32) * u;
  if (block) ops.push({ k: "rect", x, y: labelY - labelPx * 0.86 * u, w: block * labelPx * u + 2 * inset, h: labelPx * 1.02 * u, fill: INK });
  text(card.label, x + inset, labelY, labelPx, block ? PAPER : INK, { bold: !!block || ok && card.label === "VERIFIED" });
  const underY = labelY + (tall ? 24 : 16) * u;
  under.forEach((part, i) => text(part, x, underY + (i + 0.8) * underStep, tall ? 28 : 24, INK));
  const band = Math.max(sealY + 12 * s, underY + under.length * underStep) + (tall ? 36 : 22) * u;
  line(left, band, left + width, band, INK, ok ? { width: 3 * u } : { dash: true, width: 3 * u });

  // What was asked, and where.
  let y = band + (tall ? 36 : 14) * u;
  const put = (value: string, px: number, fill: string, lines: number, bold = false): void => {
    for (const part of fit(value, px, width, lines)) { y += px * 1.24 * u; text(part, left, y, px, fill, bold ? { bold } : {}); }
  };
  if (card.ask) put(card.ask, tall ? 46 : 34, INK, tall ? 4 : 2, true);
  const where = [card.repo, card.shown_as ? `shown on the Hub as ${card.shown_as}` : null].filter(Boolean).join(", ");
  if (where) { y += 8 * u; put(where, tall ? 28 : 22, DIM, 1); }

  // How to check it, from the bottom up.
  const mono = tall ? 18 : 16, step = mono * 1.45 * u, foot = h - (tall ? 44 : 26) * u, check = fit(card.check, mono, width, 2, true);
  const firstCheck = foot - check.length * step, rule = firstCheck - 2.4 * step;
  line(left, rule, left + width, rule, EDGE);
  text(card.date ? `${card.date}  receipt ${card.id}` : `receipt ${card.id}`, left, firstCheck - step, mono, DIM, { mono: true });
  check.forEach((part, i) => text(part, left, firstCheck + i * step, mono, DIM, { mono: true }));
  text(card.made_by, left, foot, mono, DIM, { mono: true });

  // The numbers: large, each over its name; in one row, or two beside each other on a tall card.
  const columns = tall ? 2 : Math.max(card.rows.length, 4), column = width / columns, lines = Math.ceil(card.rows.length / columns);
  const cell = tall ? Math.min(170 * u, (rule - y - 60 * u) / Math.max(lines, 1)) : 0;
  const px = card.rows.reduce((n, [, value]) => Math.min(n, sized(value, tall ? 68 : 44, column - 24 * u)), tall ? 68 : 44);
  card.rows.forEach(([name, value], i) => {
    const x = left + (i % columns) * column, at = tall ? y + 40 * u + (Math.floor(i / columns) + 0.55) * cell : rule - 62 * u;
    text(value, x, at, px, INK, { bold: true });
    text(name, x, at + (tall ? 38 : 30) * u, tall ? 26 : 20, DIM);
  });
  if (size !== "page") ops.push({ k: "rect", x: 1, y: 1, w: w - 2, h: h - 2, stroke: INK });
  return { w, h, ops };
}

/** Text and attribute values: characters XML 1.0 does not allow are removed, the five markup characters escaped. */
const xml = (s: string): string => s.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const num = (n: number): string => String(Math.round(n * 100) / 100);
const SANS = "Inter, system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif";
const MONO = "JetBrains Mono, ui-monospace, Menlo, Consolas, monospace";

/** The xmlns below is the SVG namespace, a name and not a link: the only address in the output. */
export function cardSvg(card: ReceiptCard, size: "wide" | "tall"): string {
  const page = cardDraw(card, size);
  const body = page.ops.map((op) => {
    if (op.k === "rect") return `<rect x="${num(op.x)}" y="${num(op.y)}" width="${num(op.w)}" height="${num(op.h)}"${op.r ? ` rx="${num(op.r)}"` : ""} fill="${xml(op.fill ?? "none")}"${op.stroke ? ` stroke="${xml(op.stroke)}"` : ""}/>`;
    if (op.k === "line") return `<line x1="${num(op.x1)}" y1="${num(op.y1)}" x2="${num(op.x2)}" y2="${num(op.y2)}" stroke="${xml(op.stroke)}" stroke-width="${num(op.width ?? page.w / 600)}" stroke-linecap="round"${op.dash ? ` stroke-dasharray="14 10"` : ""}/>`;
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
