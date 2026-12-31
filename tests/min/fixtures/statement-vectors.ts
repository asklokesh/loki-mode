import "./home-guard.ts";
// Writes the conformance set of docs/STATEMENT-SPEC.md into schemas/statement-conformance: run it only when the format changes, and raise the
// specification's version with it. The receipt half is made here from the shipped demo receipt with a throwaway key whose private part is never
// written; the pull request half is the forge set (attest-forge.ts --write). tests/min/receipt-roundtrip.sh runs the written set through `loki verify`.
// Usage: bun tests/min/fixtures/statement-vectors.ts <repo root> <scratch dir> [output folder]
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!;
const SCRATCH = process.argv[3]!;
const OUT = process.argv[4] ?? join(ROOT, "schemas/statement-conformance");
const { PROOF } = await import(join(ROOT, "tests/min/fixtures/proof.ts"));
const D = await import(join(ROOT, "loki-ts/src/features/receipt_dsse.ts"));
const K = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
type Rec = Record<string, unknown>;
type Envelope = { payloadType: string; payload: string; signatures: { keyid: string; sig: string }[] };

const pair = (): KeyObject => generateKeyPairSync("ed25519").privateKey;
const key = pair();
const stranger = pair();
const kid = (k: KeyObject): string => K.kidOf(createPublicKey(k)) as string;
/** The demo receipt with `change` made to it, then hashed and signed again as the engine does. */
function receipt(change: Rec = {}, by: KeyObject = key): Rec {
  const r = { ...(JSON.parse(readFileSync(join(ROOT, "skills/fixtures/demo-receipt/receipt.json"), "utf8")) as Rec), proof: PROOF, ...change };
  delete r["receipt_sha256"];
  delete r["verification"];
  const hash = computeReceiptHash(r) as string;
  process.env["LOKI_RECEIPT_SIGNING_KEY"] = by.export({ format: "pem", type: "pkcs8" }) as string;
  return { ...r, receipt_sha256: hash, verification: K.signReceipt(r["run_id"], hash) };
}
const envelope = (r: Rec, by: KeyObject = key): Envelope => D.signEnvelope(r, by, kid(by)) as Envelope;
const signed = (statement: Rec, by: KeyObject = key): Envelope => D.signStatement(statement, by, kid(by)) as Envelope;
const good = receipt();
const goodEnvelope = envelope(good);
const statement = D.buildStatement(good) as Rec;
const OTHER = "e".repeat(40);

interface Case { name: string; valid: boolean; exit: number; shows: string; body: unknown }
const cases: Case[] = [
  { name: "run-verified", valid: true, exit: 0, shows: "the receipt of a run whose outcome is VERIFIED", body: goodEnvelope },
  { name: "run-already-satisfied", valid: true, exit: 0, shows: "the receipt of a run that found the work already done", body: envelope(receipt({ verdict: "ALREADY_SATISFIED" })) },
  { name: "isolation-wall", valid: true, exit: 0, shows: "a receipt whose isolation names the wall and says DNS was not checked", body: envelope(receipt({ isolation: { tier: "container (docker loki-session)", asked: "off", wall: "runsc", dns: "not checked" } })) },
  { name: "unknown-field", valid: true, exit: 0, shows: "a receipt with a field this version of the specification does not name: it is covered by the hash and is not an error", body: envelope(receipt({ a_later_field: { value: 1 } })) },
  { name: "outcome-not-proven", valid: false, exit: 4, shows: "an intact receipt of a run that ended NOT_PROVEN", body: envelope(receipt({ verdict: "NOT_PROVEN", label_definition_version: 1 })) },
  { name: "outcome-partial", valid: false, exit: 4, shows: "an intact receipt sealed before label definition version 1, with the word that version retired", body: envelope(receipt({ verdict: "PARTIAL" })) },
  { name: "commit-edited", valid: false, exit: 1, shows: "the commit changed after signing", body: { ...goodEnvelope, payload: Buffer.from(JSON.stringify(statement).replaceAll(String(good["head_sha"]), OTHER)).toString("base64") } },
  { name: "outcome-edited", valid: false, exit: 1, shows: "a NOT_PROVEN outcome changed to VERIFIED, with the envelope signed again but not the receipt", body: signed({ ...statement, predicate: { ...receipt({ verdict: "NOT_PROVEN" }), verdict: "VERIFIED" } }) },
  { name: "subject-another-commit", valid: false, exit: 1, shows: "a subject that names another commit than the receipt", body: signed({ ...statement, subject: [{ name: `git+commit:${OTHER}`, digest: { gitCommit: OTHER } }] }) },
  { name: "receipt-signature-of-another-run", valid: false, exit: 1, shows: "a receipt that carries the signature of another run's receipt", body: envelope({ ...good, verification: receipt({ run_id: "e10-another-run" })["verification"] }) },
  { name: "receipt-unsigned", valid: false, exit: 1, shows: "a signed envelope around a receipt with no signature of its own", body: envelope({ ...good, verification: { jwt: null, kid: null } }) },
  { name: "other-predicate", valid: false, exit: 1, shows: "a signed statement of another kind", body: signed({ ...statement, predicateType: "https://slsa.dev/provenance/v1" }) },
  { name: "other-statement-type", valid: false, exit: 1, shows: "a payload that is not an in-toto Statement v1", body: signed({ ...statement, _type: "https://in-toto.io/Statement/v0.1" }) },
  { name: "other-payload-type", valid: false, exit: 1, shows: "an envelope whose payload type is not the in-toto one", body: { ...goodEnvelope, payloadType: "application/json" } },
  { name: "envelope-extra-key", valid: false, exit: 1, shows: "a word added beside the signed payload, outside the signature", body: { ...goodEnvelope, approved: true } },
  { name: "no-signature", valid: false, exit: 1, shows: "an envelope with no signature", body: { ...goodEnvelope, signatures: [] } },
  { name: "signed-by-another-key", valid: false, exit: 2, shows: "a statement signed by a key the verifier was not given: it cannot be checked, which is not a verdict", body: envelope(receipt({}, stranger), stranger) },
  { name: "signed-by-another-key-under-this-name", valid: false, exit: 1, shows: "another key's signature under the name of the verifier's key", body: { ...goodEnvelope, signatures: [{ keyid: kid(key), sig: envelope(good, stranger).signatures[0]!.sig }] } },
];
// The private key stays in this process. createPrivateKey proves the constant above is one, so a wrong export fails here and not in a reader's tool.
createPrivateKey(key.export({ format: "pem", type: "pkcs8" }));
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "receipt"), { recursive: true });
writeFileSync(join(OUT, "receipt/public-key.jwk.json"), `${JSON.stringify({ ...createPublicKey(key).export({ format: "jwk" }), kid: kid(key), alg: "EdDSA", use: "sig" }, null, 2)}\n`);
for (const c of cases) writeFileSync(join(OUT, `receipt/${c.name}.json`), `${JSON.stringify(c.body)}\n`);
const receipts = cases.map((c) => ({ file: `receipt/${c.name}.json`, statement: "receipt", valid: c.valid, exit: c.exit, shows: c.shows, verify: { public_key: "receipt/public-key.jwk.json" } }));

const forge = Bun.spawnSync(["bun", "--no-env-file", join(ROOT, "tests/min/fixtures/attest-forge.ts"), ROOT, SCRATCH, "--write", join(OUT, "pull-request")], { env: { ...process.env, LOKI_RECEIPT_SIGNING_KEY: "", LOKI_CONTROL: "0" } });
const said = forge.stdout.toString();
if (!said.includes("FORGE-DONE") || said.includes("FAIL ")) {
  process.stderr.write(`the forge set did not pass, so no set was written:\n${said}\n${forge.stderr.toString()}\n`);
  process.exit(1);
}
const pulls = JSON.parse(readFileSync(join(OUT, "pull-request/cases.json"), "utf8")) as Rec[];
rmSync(join(OUT, "pull-request/cases.json"));
const manifest = { specification: "docs/STATEMENT-SPEC.md", specification_version: 1, exits: { 0: "holds, and the label is VERIFIED", 1: "does not hold", 2: "not checked", 4: "holds, and the label is another one" }, cases: [...receipts, ...pulls] };
writeFileSync(join(OUT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`wrote ${receipts.length + pulls.length} statements to ${OUT}\n`);
