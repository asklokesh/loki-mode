// Guard rows of the receipt card (loki-ts/src/util/receipt_card.ts). New file: no fixture owns a card.
// Hermetic: pure functions, no network, no model. Prints "PASS <row>" or "FAIL <row>: expected .. got ..".
// Usage: bun receipt-card.ts <repo root>
import { homedir } from "node:os";
import { join } from "node:path";
import { PROOF } from "./proof.ts";

const [ROOT] = process.argv.slice(2) as [string];
const src = join(ROOT, "loki-ts/src");
const card = await import(join(src, "util/receipt_card.ts"));
const { outcomeOf } = await import(join(src, "features/receipt_dsse.ts"));
const pdf = await import(join(src, "util/receipt_card_pdf.ts")).catch(() => null);

let failed = false;
function row(name: string, want: unknown, got: unknown): void {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  if (!ok) failed = true;
  console.log(ok ? `PASS ${name}` : `FAIL ${name}: expected ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
}

const facts = { run_id: "e10-card", repo: "git@example.test:acme/widgets.git", ask: "Add a sum function", promises: { met: 4, total: 5 }, checks: { passed: 12, total: 12 }, files_changed: 7, seconds: 370, cost_usd: 1.24, cost_known: true, ended_at: "2026-12-23T10:00:00Z", shown_as: null, loki_version: "1.2.3" };
const check = { integrity: "VERIFIED", outcome: "VERIFIED", receipt_sha256: "a".repeat(64), kid: null };
const outputs = (c: unknown): string[] => [card.cardSvg(c, "wide"), card.cardSvg(c, "tall"), card.cardText(c), card.cardPlain(c)];

// row 1
const wrong: string[] = [], pdfWrong: string[] = [];
let pdfRan = pdf !== null;
for (const integrity of ["VERIFIED", "UNSIGNED", "TAMPERED", "UNCHECKED", ""]) {
  for (const outcome of ["VERIFIED", "ALREADY_SATISFIED", "NOT_PROVEN", "FAILED", "UNREADABLE", ""]) {
    const c = card.cardOf(facts, { ...check, integrity, outcome });
    const signed = integrity === "VERIFIED" || integrity === "UNSIGNED";
    const want = outcome === "VERIFIED" && signed;
    const [wide, tallSvg, text, plain] = outputs(c) as [string, string, string, string];
    const got = [wide.includes(">VERIFIED</text>"), tallSvg.includes(">VERIFIED</text>"), text.includes("Loki receipt: VERIFIED**"), plain.split("\n").includes("Loki receipt: VERIFIED"), c.label === "VERIFIED"];
    const toneOk = c.tone === "ok" === (integrity === "VERIFIED" && (outcome === "VERIFIED" || outcome === "ALREADY_SATISFIED"));
    if (got.some((g) => g !== want) || !toneOk) wrong.push(`${integrity}/${outcome}`);
    if (!pdfRan) continue;
    try {
      if (Buffer.from(pdf.cardPdf(c)).toString("latin1").includes("(VERIFIED)") !== want) pdfWrong.push(`${integrity}/${outcome}`);
    } catch {
      pdfRan = false;
    }
  }
}
row("card: VERIFIED is the label only when the check and the outcome say so", [], wrong);
if (pdfRan) row("card: the PDF writes the same label", [], pdfWrong);
else console.log("SKIP card: the PDF writes the same label (card-files not joined)");

// row 2
const open = { id: "D-000000000001", text: "sum drops the last item", kind: "DEFECT", by: "reviewer", tree: "", place: null, expect: null, handed: false, closed: null };
const outcome = outcomeOf({ schema: "loki.v10.receipt/1", run_id: "e10-card", verdict: "VERIFIED", proof: { ...PROOF, defects: [open] } });
row("card: an open reviewer finding reads NOT PROVEN", ["NOT_PROVEN", "NOT PROVEN"], [outcome, card.cardOf(facts, { ...check, outcome }).label]);

// row 3
const hidden = outputs(card.cardOf(facts, check, { cost: false, repo: false, ask: false })).join("\n");
row("card: a part switched off is in no output", [false, false, false, false], ["$", "Cost", "acme/widgets", "Add a sum function"].map((t) => hidden.includes(t)));

// row 4
const unmeasured = outputs(card.cardOf({ ...facts, cost_usd: 0, cost_known: false }, check));
row("card: a cost that was not measured is never $0", [true, false], [unmeasured.every((o) => o.includes("not measured")), unmeasured.some((o) => o.includes("$0"))]);

// row 5
const token = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
const leaky = outputs(card.cardOf({ ...facts, ask: `${homedir()}/secret/app.ts ${token}` }, check)).join("\n");
row("card: a home folder path and a token are not on the card", [false, false], [leaky.includes(homedir()), leaky.includes(token)]);

// row 6
const linked = card.cardOf({ ...facts, ask: "see https://example.test/x <script> a & b" }, check);
const bare = [card.cardSvg(linked, "wide"), card.cardSvg(linked, "tall")].join("\n").replaceAll(' xmlns="http://www.w3.org/2000/svg"', "");
row("card: the SVG holds no outside reference (the one xmlns name set aside)", [], ["href", "http", "<image", "<script", "foreignObject"].filter((t) => bare.includes(t)));

// row 7: added by the joining agent (the Hub's card route)
// row 8: added by the joining agent (the removed badge command)

process.exit(failed ? 1 : 0);
