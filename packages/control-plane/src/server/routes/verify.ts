// The receipt of a run: the file, its check, and the public key (CPE-16). Calls the engine's own verifyReceipt in process (loki-ts verify_cmd.ts), never reimplements the crypto.
// It reads receipt.json (and events.jsonl beside it) from the run's folder or the record's copy (repos.ts runFileOf). A check may lower the run's row (work_index.ts lowerNow) and changes
// nothing else. This machine's signer key (/v1/keys) stays on `act`; receipt/key gives the public half of the key that sealed one run's receipt.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicKey, type KeyObject } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { events, runs } from "../../db/schema.ts";
import { checkAttestation, computeReceiptHash, verifyReceipt } from "../../../../../loki-ts/src/engine10/verify_cmd.ts";
import { kidOf, loadSigningKey } from "../../../../../loki-ts/src/engine10/stages/seal.ts";
import { outcomeOf, runIdGuard } from "../../../../../loki-ts/src/features/receipt_dsse.ts";
import { cardOf, cardPlain, cardSvg, cardText, type CardShow } from "../../../../../loki-ts/src/util/receipt_card.ts";
import { cardPdf } from "../../../../../loki-ts/src/util/receipt_card_pdf.ts";
import { cardFacts } from "../../../../../loki-ts/src/util/receipt_surface.ts";
import { readRecord } from "../../../../../loki-ts/src/util/atomic.ts";
import { currentActor } from "../actor.ts";
import { readVerdict } from "../../../../../loki-ts/src/util/label_gate.ts";
import { hubKeyKind, pubkeysFromEnv, readResult, type ReadResult } from "../integrity.ts";
import { runnerKeyRows } from "../changes.ts";
import { lowerNow } from "../work_index.ts";
import { audit } from "../audit.ts";
import { runFileOf } from "../repos.ts";
import { runDetail } from "../runs.ts";
import type { RouteCtx } from "./index.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const safeId = (s: string) => ID.test(s) && !s.includes("..");

/** The one check of a receipt file, for the button that checks it and for its card. Same order as `loki verify <run-id>`: the envelope must describe this run, then integrity, then the run outcome. */
async function checkAt(file: string, run: string): Promise<{ integrity: string; reasons: string[]; sha: string | null; outcome: string; receipt: Record<string, unknown> | null }> {
  let integrity: string, reasons: string[], sha: string | null = null, outcome = "UNREADABLE", receipt: Record<string, unknown> | null = null;
  try {
    const bad = runIdGuard(file, run);
    if (bad) { integrity = "TAMPERED"; reasons = [bad]; }
    else { const r = await verifyReceipt(file); integrity = r.verdict; reasons = r.reasons; sha = r.receiptSha256 ?? null; }
    try { const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; outcome = outcomeOf(j); receipt = j; } catch { outcome = "UNREADABLE"; }
  } catch (e) {
    integrity = "UNCHECKED"; reasons = [`verifier error: ${(e as Error).message}`];
  }
  return { integrity, reasons, sha, outcome, receipt };
}
const isIntact = (integrity: string): boolean => integrity === "VERIFIED" || integrity === "UNSIGNED";
const isPassing = (outcome: string): boolean => outcome === "VERIFIED" || outcome === "ALREADY_SATISFIED";

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;

  /** The run's receipt on this computer, or why it is not given. Which source a run has is what the client that sent it says, so a person or a token gets only a
   *  receipt whose own hash is the one this Hub was told when the run was sealed; the owner, whose computer it is, gets the file as it lies there. */
  const receiptAt = (source: string, run: string): { file: string } | { error: string; code: string } => {
    const none = { error: "No run with this id on this Hub.", code: "run_not_found" };
    if (!safeId(source) || !safeId(run) || !db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()) return none;
    const sealed = db.select({ d: events.data }).from(events).where(and(eq(events.sourceId, source), eq(events.runId, run), eq(events.type, "receipt.sealed"))).all().map((e) => (e.d as { receipt_sha256?: unknown } | null)?.receipt_sha256);
    const file = runFileOf(db, source, run, "receipt.json"), who = currentActor();
    if (!file) return sealed.length ? { error: "This Hub's computer no longer has the receipt file of this run. It was made on another computer, or in a folder that was deleted since. What the receipt said is still in the run's log.", code: "receipt_not_here" }
      : { error: "This run ended without a receipt.", code: "no_receipt" };
    if (who && who.kind !== "owner") {
      let own: unknown = null;
      try { own = (JSON.parse(readFileSync(file, "utf8")) as { receipt_sha256?: unknown }).receipt_sha256; } catch { /* not a receipt: refused below */ }
      if (typeof own !== "string" || !sealed.includes(own)) return { error: "The receipt file on this Hub's computer is not the one this run was sealed with, so it is not shown. The owner of this Hub can check it.", code: "receipt_differs" };
    }
    return { file };
  };

  /** A whole receipt that reads lower than its row lowers the row; the answer is then read from the row, the word the list and the page show. */
  const settle = (source: string, run: string, check: Awaited<ReturnType<typeof checkAt>>): { effective_verdict: string | null; lowered: ReadResult["lowered"]; lowered_now?: true } => {
    const now = isIntact(check.integrity) && check.receipt !== null && !isPassing(check.outcome) && lowerNow(db, source, run, check.receipt);
    const row = db.select({ verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, sig_checked: runs.sigChecked, reread: runs.reread }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
    const read = row ? readResult(row) : { word: null, lowered: null };
    if (now) audit(db, { kind: "receipt.lowered", target: `${source}/${run}`.slice(0, 300), result: "ok", detail: read.lowered?.sentence });
    return { effective_verdict: read.word, lowered: read.lowered, ...(now ? { lowered_now: true as const } : {}) };
  };

  // The signed file itself, for everybody who may read the run (the guard checks that), on this computer and from any other.
  app.get("/v1/runs/:source/:run/receipt", (c) => {
    const at = receiptAt(c.req.param("source"), c.req.param("run"));
    if ("error" in at) return c.json(at, 404);
    return new Response(new Uint8Array(readFileSync(at.file)), { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": 'attachment; filename="receipt.json"', "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store" } });
  });

  // The public key that sealed this run's receipt, to check the file with no Hub. Looked up by the file's own kid and never another, and given only when the
  // receipt's signature holds under it (the kid sits outside receipt_sha256). This Hub's own key first (as signerSay does), to a loopback peer only; then a
  // runner's stored key, a revoked row before any other; then one the owner listed (LOKI_CP_RECEIPT_PUBKEYS), to a loopback peer only.
  app.get("/v1/runs/:source/:run/receipt/key", (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    const reply = (status: 200 | 403 | 404, result: string, body: Record<string, unknown>, detail?: unknown) => {
      audit(db, { kind: "receipt.key", target: `${source}/${run}`.slice(0, 300), result, detail: typeof detail === "string" ? detail : undefined });
      return c.json(body, status, { "cache-control": "no-store" });
    };
    const at = receiptAt(source, run);
    if ("error" in at) return reply(404, "not_found", at, at.error);
    let receipt: Record<string, unknown> | null = null;
    try { receipt = JSON.parse(readFileSync(at.file, "utf8")) as Record<string, unknown> | null; } catch { /* not a receipt: it does not check */ }
    const unchecked = () => reply(404, "refused", { error: "This receipt does not check, so no key is given for it.", code: "receipt_does_not_check" }, "receipt_does_not_check");
    if (!receipt) return unchecked();
    const { jwt, kid } = (receipt["verification"] ?? {}) as { jwt?: unknown; kid?: unknown };
    if (jwt === undefined || jwt === null) return reply(404, "not_found", { error: "This receipt is not signed, so no key sealed it.", code: "receipt_unsigned" }, "receipt_unsigned");
    if (typeof jwt !== "string" || typeof kid !== "string" || !kid) return unchecked();
    /** The signature over the hash recomputed from the file holds under this key, and the token names it. */
    const holds = (key: KeyObject): boolean => {
      try { const hash = computeReceiptHash(receipt); return receipt["receipt_sha256"] === hash && checkAttestation(jwt, hash, key).status === "verified"; } catch { return false; }
    };
    const kind = hubKeyKind(kid), own = kind === "own";
    let local = own; // this key goes to a loopback peer only
    const give = (key: ReturnType<ReturnType<typeof pubkeysFromEnv>>, state: "trusted" | "claimed" | "revoked", say: string) => {
      if (!key) return null;
      if (!holds(key)) return unchecked();
      if (local && !ctx.peerIsLoopback(c)) return reply(403, "refused", { error: own ? "Ask the owner of this Hub for its key: loki receipt key" : "Ask the owner of this Hub for this key." }, "loopback only");
      const { kty, crv, x } = key.export({ format: "jwk" });
      return reply(200, "ok", { kty, crv, x, kid, alg: "EdDSA", use: "sig", state, say }, state);
    };
    if (own) {
      const mine = give(pubkeysFromEnv()(kid), "trusted", "Sealed with this Hub's own key.");
      if (mine) return mine;
    } else {
      const held = runnerKeyRows(db).filter((k) => k.kid === kid);
      const row = held.find((k) => k.state === "revoked") ?? held.find((k) => k.state === "trusted") ?? held[0];
      const say = { trusted: "The owner of this Hub trusts this key.", claimed: "The owner of this Hub has not confirmed this key.", revoked: "The owner of this Hub revoked this key." };
      const found = row ? give(pubkeysFromEnv([row])(kid), row.state, say[row.state]) : null; // a stored key whose own kid is another is not given
      if (found) return found;
      if (!row && kind === "listed") { // a runner row, revoked above all, speaks first
        local = true;
        const listed = give(pubkeysFromEnv()(kid), "trusted", "The owner of this Hub listed this key.");
        if (listed) return listed;
      }
    }
    return reply(404, "not_found", { error: "This Hub does not hold the key that sealed this receipt.", code: "key_not_here" }, "key_not_here");
  });

  // The receipt as a card a person can share: the pictures, the text, or the PDF. Given only where the receipt itself is; its check may lower the run's row and changes nothing else.
  app.get("/v1/runs/:source/:run/card", async (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    const at = receiptAt(source, run);
    if ("error" in at) return c.json(at, 404);
    const check = await checkAt(at.file, run), whole = isIntact(check.integrity);
    const settled = settle(source, run, check); // before runDetail, so shown_as is the lowered word
    const show: CardShow = { repo: c.req.query("repo") !== "0", ask: c.req.query("ask") !== "0", cost: c.req.query("cost") !== "0" };
    // A receipt that is not whole gives its label only: no number of it, and none of the Hub's beside it.
    const receipt = whole ? readRecord(at.file) : null, own = receipt?.["receipt_sha256"];
    const sha = check.sha ?? (typeof own === "string" ? own : null); // the check of a combined receipt compares the hash and does not hand it back
    const facts = cardFacts(dirname(at.file), run, receipt), d = whole ? runDetail(db, source, run) : null;
    if (d) {
      facts.repo = d.origin_repo ?? facts.repo;
      facts.ask = d.title ?? facts.ask;
      facts.files_changed = d.diff_stat?.files.length ?? null;
      facts.ended_at = d.ended_at ?? facts.ended_at;
      facts.shown_as ??= d.display_label ?? null; // the run's own folder knows the last check; the list's word only when it does not
    }
    const card = cardOf(facts, { integrity: check.integrity, outcome: check.outcome, receipt_sha256: sha, kid: null }, show);
    if (c.req.query("format") === "pdf") return new Response(new Uint8Array(cardPdf(card, sha)), { headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="loki-receipt-${run}.pdf"`, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store" } });
    return c.json({ card, svg: { wide: cardSvg(card, "wide"), tall: cardSvg(card, "tall") }, text: cardText(card), plain: cardPlain(card), show, lowered: settled.lowered, ...(settled.lowered_now ? { lowered_now: true } : {}) }, 200, { "cache-control": "no-store" });
  });

  app.post("/v1/runs/:source/:run/verify", async (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    const target = `${source}/${run}`.slice(0, 300);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const at = receiptAt(source, run);
    if ("error" in at) { audit(db, { kind: "receipt.verify", target, result: "not_found", detail: at.error }); return c.json(at, 404); }
    const file = at.file;
    const check = await checkAt(file, run);
    const { integrity, sha, outcome, receipt } = check;
    let reasons = check.reasons;
    const settled = settle(source, run, check);
    const signed = typeof receipt?.["verdict"] === "string" ? receipt["verdict"] : null;
    const readWhy = signed && signed !== outcome ? settled.lowered?.why ?? readVerdict(receipt!).why ?? null : null;
    // Intact does not mean passing: an intact receipt of a run that did not verify is NOT_VERIFIED, as in the CLI (exit 4).
    let verdict = integrity;
    if (isIntact(integrity) && !isPassing(outcome)) { verdict = "NOT_VERIFIED"; reasons = [`run outcome ${outcome}; receipt integrity ${integrity === "UNSIGNED" ? "unattested" : "intact"}`, ...reasons]; }
    audit(db, { kind: "receipt.verify", target, result: verdict.toLowerCase(), detail: reasons[0] });
    return c.json({ run, verdict, integrity, outcome, signed, read_why: readWhy, reasons, receipt_sha256: sha, verified_at: new Date().toISOString(), ...settled });
  });

  // The public half of the receipt signer as a JWK. The private key never leaves loadSigningKey.
  act.get("/v1/keys", (c) => {
    if (!ctx.peerIsLoopback(c)) { audit(db, { kind: "keys.read", result: "refused", detail: "loopback only" }); return c.json({ error: "loopback only" }, 403); }
    const priv = loadSigningKey(false);
    if (!priv) { audit(db, { kind: "keys.read", result: "no_key" }); return c.json({ error: "no signing key on this machine (run a sealed build first or set LOKI_RECEIPT_SIGNING_KEY_FILE)" }, 404); }
    const pub = createPublicKey(priv), { kty, crv, x } = pub.export({ format: "jwk" });
    audit(db, { kind: "keys.read", result: "ok" });
    return c.json({ kty, crv, x, kid: kidOf(pub), alg: "EdDSA", use: "sig" });
  });
}
