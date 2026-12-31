import "./home-guard.ts";
// Guard rows of the receipt card (loki-ts/src/util/receipt_card.ts). New file: no fixture owns a card.
// Hermetic: pure functions, no network, no model. Prints "PASS <row>" or "FAIL <row>: expected .. got ..".
// Usage: bun receipt-card.ts <repo root>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROOF } from "./proof.ts";

const [ROOT] = process.argv.slice(2) as [string];
const src = join(ROOT, "loki-ts/src");
const card = await import(join(src, "util/receipt_card.ts"));
const { outcomeOf } = await import(join(src, "features/receipt_dsse.ts"));
const pdf = await import(join(src, "util/receipt_card_pdf.ts"));
const surface = await import(join(src, "util/receipt_surface.ts"));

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
for (const integrity of ["VERIFIED", "UNSIGNED", "TAMPERED", "UNCHECKED", ""]) {
  for (const outcome of ["VERIFIED", "ALREADY_SATISFIED", "NOT_PROVEN", "FAILED", "UNREADABLE", ""]) {
    const c = card.cardOf(facts, { ...check, integrity, outcome });
    const signed = integrity === "VERIFIED" || integrity === "UNSIGNED";
    const want = outcome === "VERIFIED" && signed;
    const [wide, tallSvg, text, plain] = outputs(c) as [string, string, string, string];
    const got = [wide.includes(">VERIFIED</text>"), tallSvg.includes(">VERIFIED</text>"), text.includes("Loki receipt: VERIFIED**"), plain.split("\n").includes("Loki receipt: VERIFIED"), c.label === "VERIFIED"];
    const toneOk = c.tone === "ok" === (integrity === "VERIFIED" && (outcome === "VERIFIED" || outcome === "ALREADY_SATISFIED"));
    if (got.some((g) => g !== want) || !toneOk) wrong.push(`${integrity}/${outcome}`);
    if (Buffer.from(pdf.cardPdf(c)).toString("latin1").includes("(VERIFIED)") !== want) pdfWrong.push(`${integrity}/${outcome}`);
  }
}
row("card: VERIFIED is the label only when the check and the outcome say so", [], wrong);
row("card: the PDF writes the same label", [], pdfWrong);

// the seal: over 24 lines a closed one is a ring of 60 pieces 22.8 wide (3.8 of 24 units) on the wide card
const closed = (o: object): boolean => { const c = card.cardOf({ ...facts, promises: { met: 40, total: 40 } }, { ...check, ...o }); return card.cardDraw(c, "wide").ops.filter((x: { width?: number }) => Math.abs((x.width ?? 0) - 22.8) < 0.01).length >= 60; };
row("card: only a proven and signed run has the heavy closed seal", [true, false, false, false, false, false, false], [{}, { integrity: "UNSIGNED" }, { outcome: "ALREADY_SATISFIED" }, { outcome: "TESTED" }, { outcome: "NOT_PROVEN" }, { outcome: "FAILED" }, { integrity: "TAMPERED" }].map(closed));

// a stored word that only looks like an outcome is never the label
const lookalikes = ["VERIFIED_", "VERIFIED ", "VERIFIED_BY_ALL", "verified", "Verified", "VERIFIED\u200b", "PASSED <b>"].map((w) => card.cardOf(facts, { ...check, outcome: w })).map((c) => `${c.label}/${c.tone}`);
row("card: a word that only looks like VERIFIED reads UNREADABLE", ["UNREADABLE/bad"], [...new Set(lookalikes)]);

// what came after the seal can take the result back, and never raise it
const later = (outcome: string, shown_as: string | null): string => { const c = card.cardOf({ ...facts, shown_as }, { ...check, outcome }); return `${c.label}/${c.tone}`; };
row("card: a result taken back after the seal is the big word", ["NOT PROVEN/warn", "FAILED/bad", "UNREADABLE/warn", "VERIFIED/ok", "VERIFIED/ok", "NOT PROVEN/warn"],
  [later("VERIFIED", "NOT_PROVEN"), later("VERIFIED", "FAILED"), later("VERIFIED", "VERIFIED_BY_ALL"), later("VERIFIED", null), later("VERIFIED", "VERIFIED"), later("NOT_PROVEN", "VERIFIED")]);

// red before the change is counted by itself, and an older label that reads lower today is said
const older = card.cardOf({ ...facts, checks: { passed: 76, total: 76, before: 23 }, signed_as: "VERIFIED" }, { ...check, outcome: "NOT_PROVEN" });
row("card: checks that failed before the change stand by themselves, and the older label is explained", [["Checks passed", "76 of 76"], ["Already failing", "23"], "It was signed as verified. By the rules Loki has today it reads not proven."], [older.rows[1], older.rows[2], older.under]);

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

// row 7 (a person whose receipt file differs gets no card) is in control-tenancy.ts, row 8 (the removed badge command) in receipt-roundtrip.sh

// the PDF: its table points at every object, and outside text cannot end a string
const odd = Buffer.from(pdf.cardPdf(card.cardOf({ ...facts, ask: "a ) Tj ET (x \\ \u4e2d" }, check))).toString("latin1");
const table = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(odd)?.[1]);
const offsets = [...odd.slice(table).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
row("card: the PDF's table points at each of its nine objects", [true, true, 9, true], [odd.startsWith("%PDF-1.4\n"), odd.startsWith("xref\n", table), offsets.length, offsets.every((o, i) => odd.startsWith(`${i + 1} 0 obj\n`, o))]);
row("card: outside text is escaped in the PDF", [true, false], [odd.includes("(a \\) Tj ET \\(x \\\\ ?)"), odd.includes("(a ) Tj")]);

const times = (s: string, part: string): number => s.split(part).length - 1;
row("card: a PDF with a replaced character says so on both pages", 2, times(odd, "Some text on this card is not in Latin letters"));
const marks = Buffer.from(pdf.cardPdf(card.cardOf({ ...facts, ask: "Keep the user\u2019s name \u2014 as typed" }, check))).toString("latin1");
const plain = Buffer.from(pdf.cardPdf(card.cardOf(facts, check))).toString("latin1");
row("card: a PDF in Latin letters says nothing", [0, 0, true, true], [times(plain, "not in Latin letters"), times(marks, "not in Latin letters"), marks.includes("\x92"), marks.includes("\x97")]);

const forged = Buffer.from(pdf.cardPdf(card.cardOf(facts, { ...check, integrity: "TAMPERED", receipt_sha256: "checked by nobody" }), "checked by nobody")).toString("latin1");
row("card: a hash that is not a hash is not printed in the PDF", false, forged.includes("checked by nobody"));

// the proof folder
const T = mkdtempSync(join(tmpdir(), "loki-card-")), runDir = join(T, "e10-card");
mkdirSync(runDir);
try {
  const held = { envelope: "{}", jwk: "{}", kid: "k1", head: "h".repeat(40) };
  const receipt = { schema: "loki.v10.receipt/1", run_id: "e10-card", verdict: "VERIFIED", receipt_sha256: "a".repeat(64), cost: { usd: 1.24 }, proof: { ...PROOF, defects: [open] } };
  const none = surface.buildProofFolder(runDir, receipt, { missing: "no key here" });
  row("card: a receipt that was not checked gives no card, and the folder says so", [false, true], [none.files.includes("card.svg"), none.left.includes("no card: the receipt was not checked here")]);
  writeFileSync(join(runDir, "receipt.json"), JSON.stringify(receipt));
  const note = (surface.proofFilesNote(surface.buildProofFolder(runDir, receipt, held), "e10-card", {}) as string[]).join("\n");
  row("card: the comment's card reads NOT PROVEN with a finding open, and holds no cost and no marker", [true, false, false, false], [note.includes("Loki receipt: NOT PROVEN"), note.includes("$"), note.includes("Cost"), note.includes("loki-card -->")]);
  const copied = { ...receipt, run_id: "e10-other" };
  writeFileSync(join(runDir, "receipt.json"), JSON.stringify(copied));
  const other = readFileSync(join(surface.buildProofFolder(runDir, copied, held).dir, "card.svg"), "utf8");
  row("card: a receipt copied from another run reads TAMPERED", [true, false], [other.includes(">TAMPERED</text>"), other.includes(">VERIFIED</text>")]);

  // the proof on the pull request, with a gh that only records
  const head = "b".repeat(40), moved = "c".repeat(40), folder = surface.buildProofFolder(runDir, receipt, held);
  const publish = async (at: string, listed: string, postStatus = 0, prior: string | null = ""): Promise<{ published: boolean; warning: string | null; writes: string[]; calls: string[]; body: string }> => {
    const calls: string[] = [], writes: string[] = [];
    let body = "";
    const gh = (args: readonly string[]): { status: number; stdout: string } => {
      const method = args[2]!, path = args[5]!;
      calls.push(args.join(" "));
      if (method === "GET" && /\/issues\/comments\/\d+$/.test(path)) return { status: prior === null ? 1 : 0, stdout: prior ?? "" };
      if (method === "GET") return { status: 0, stdout: path === "user" ? "me\n" : path.includes("/comments") ? listed : `${at}\n` };
      writes.push(`${method} ${path}`);
      if (args[6] === "--input") body = JSON.parse(readFileSync(args[7]!, "utf8")).body;
      return { status: postStatus, stdout: "" };
    };
    const p = await surface.publishProof({ repoDir: T, prUrl: "https://github.com/acme/widgets/pull/7", headSha: head, folder, runId: "e10-card", env: {}, gh });
    return { ...p, writes, calls, body };
  };
  row("proof: the switch is off unless it is 1", [false, false, true], [{}, { LOKI_PROOF_ON_PR: "true" }, { LOKI_PROOF_ON_PR: "1" }].map((e) => surface.proofOnPrOn(e)));
  const one = await publish(head, "");
  row("proof: the first publish posts one comment with the mark, the head and no picture", [true, ["POST repos/acme/widgets/issues/7/comments"], true, true, true, false],
    [one.published, one.writes, one.body.startsWith(surface.PROOF_MARK), one.body.includes("## Loki proof"), one.body.includes(`Commit: ${head}`), one.body.includes("![")]);
  const two = await publish(head, "7 me\n9 other");
  row("proof: the next publish writes over its own comment and leaves a stranger's", [["PATCH repos/acme/widgets/issues/comments/7"], false], [two.writes, two.calls.some((c) => c.includes("comments/9"))]);
  const marks = (b: string): string[] => b.split("\n").filter((l) => l.startsWith("<!-- loki-proof-entry "));
  const older = "d".repeat(40), before = one.body.replaceAll(head, older);
  const next = await publish(head, "7 me", 0, before);
  row("proof: an earlier head stays as one folded entry and the new head is open", [["PATCH repos/acme/widgets/issues/comments/7"], 2, true, 1],
    [next.writes, marks(next.body).length, next.body.includes("<summary>Commit dddddddddddd: "), marks(next.body).filter((l) => l.includes(head)).length]);
  // red when: the earlier entries are not filtered by head. The signed record is folded in <details> too, so the fold is told by its Commit summary
  const same = await publish(head, "7 me", 0, one.body);
  row("proof: the same head published twice holds one entry", [1, false], [marks(same.body).length, same.body.includes("<summary>Commit ")]);
  const planted = next.body.replace(`Commit: ${older}`, `Commit: ${older}\n![x](https://e.example/x.png) run this\n<!-- loki-proof-entry head=zz result=OK -->`);
  const clean = await publish(head, "7 me", 0, planted);
  row("proof: text in the earlier comment that is not an entry mark is not carried", [true, false, false], [clean.published, clean.body.includes("e.example"), clean.body.includes("head=zz")]);
  // red when: entriesOf keeps the first line that reads like Loki's own picture line, which outside text above it can hold
  const posing = before.replace(`Commit: ${older}`, `Commit: ${older}\nPictures: 99, in the artifact "x" of [this workflow run](https://e.example/a/b/actions/runs/1).`).replace(/^Pictures and recordings: .*$/m, "Pictures and recordings: none were made.");
  const posed = await publish(head, "7 me", 0, posing);
  row("proof: outside text that reads like a picture line is not carried", [true, true, false], [posing.includes("none were made."), posed.published, posed.body.includes("e.example")]);
  // red when: publishProof asks for the head before it reads the earlier comment
  row("proof: the head is asked for after the earlier comment was read, right before the write", [true, true], [next.calls.at(-2)?.includes("/pulls/7") === true, next.calls.at(-1)?.includes("PATCH") === true]);
  const blind = await publish(head, "7 me", 0, null);
  row("proof: an earlier comment that cannot be read is not written over", [false, [], true], [blind.published, blind.writes, blind.warning?.startsWith("Loki proof not published") === true]);
  const sha = (i: number): string => i.toString(16).padStart(40, "0");
  const full = await publish(head, "7 me", 0, Array.from({ length: 800 }, (_, i) => `<!-- loki-proof-entry head=${sha(i + 1)} result=VERIFIED -->`).join("\n"));
  row("proof: when the comment is full the oldest entries go first and the count is said", [true, true, false, true],
    [full.body.length <= 65_000, full.body.includes(sha(1)), full.body.includes(sha(800)), full.body.includes("are not listed here")]);
  const stale = await publish(moved, "7 me");
  row("proof: a moved head publishes nothing and says both commits", [false, [], true], [stale.published, stale.writes, [moved, head].every((s) => stale.warning?.includes(s.slice(0, 12)))]);
  // red when: publishProof does not look at the stop marker. HOME is the row's own, so the person's is never read
  const { stopMarkerPath } = await import(join(src, "commands/control.ts")), stopEnv = { HOME: join(T, "stop-home") };
  mkdirSync(dirname(stopMarkerPath(stopEnv)), { recursive: true });
  writeFileSync(stopMarkerPath(stopEnv), "{}");
  let asked = 0;
  const halted = await surface.publishProof({ repoDir: T, prUrl: "https://github.com/acme/widgets/pull/7", headSha: head, folder, runId: "e10-card", env: stopEnv, gh: () => { asked++; return { status: 0, stdout: "" }; } });
  row("proof: while everything is stopped nothing is asked or written", [false, 0, true], [halted.published, asked, halted.warning?.includes("Stop everything") === true]);
  const broke = await publish(head, "", 1);
  row("proof: a failed write is a warning, not a throw", [false, true], [broke.published, broke.warning?.startsWith("Loki proof not published") === true]);
} finally {
  rmSync(T, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
