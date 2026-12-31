import "./home-guard.ts";
// tools/statement-verify.py shares no code with Loki. This driver writes statements with Loki's own code and asks that second verifier about them.
// New file: no driver owned the second verifier. Usage: bun tests/min/fixtures/statement-second.ts <repo root> <scratch dir>
import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = process.argv[3]!;
mkdirSync(T, { recursive: true });
const { PROOF } = await import(join(ROOT, "tests/min/fixtures/proof.ts"));
const D = await import(join(ROOT, "loki-ts/src/features/receipt_dsse.ts"));
const K = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
type Rec = Record<string, unknown>;

const TOOL = join(ROOT, "tools/statement-verify.py"), SET = join(ROOT, "schemas/statement-conformance");
const check = (name: string, ok: boolean, got: string): void => { console.log(ok ? `PASS: ${name}` : `FAIL: ${name}: ${got.replace(/\n/g, " | ").slice(0, 300)}`); };
const file = (name: string, body: unknown): string => { const p = join(T, name); writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body)); return p; };
const run = (...args: string[]): { rc: number | null; out: string } => { const r = spawnSync("python3", ["-I", TOOL, ...args], { encoding: "utf8" }); return { rc: r.status, out: `${r.stdout}${r.stderr}` }; };

const manifest = JSON.parse(readFileSync(join(SET, "manifest.json"), "utf8")) as { cases: { file: string; statement: string; exit: number; verify: { public_key?: string } }[] };
const receipts = manifest.cases.filter((c) => c.statement === "receipt");
const wrong = receipts.map((c) => ({ c, r: run("--pubkey", join(SET, c.verify.public_key!), join(SET, c.file)) })).filter((x) => x.r.rc !== x.c.exit);
check("every receipt case gets its listed exit", receipts.length >= 10 && wrong.length === 0, wrong.map((x) => `${x.c.file}: ${x.r.rc} not ${x.c.exit}`).join("; "));
const all = run("--conformance", SET);
check("--conformance agrees, and lists the Sigstore cases apart", all.rc === 0 && all.out.includes("Sigstore: not checked") && !all.out.includes("DIFFERS"), all.out);

const key = generateKeyPairSync("ed25519").privateKey;
const jwkOf = (k: KeyObject): unknown => createPublicKey(k).export({ format: "jwk" });
const kid = (k: KeyObject): string => K.kidOf(createPublicKey(k)) as string;
const pub = file("key.jwk", jwkOf(key)), strangers = file("stranger.jwk", jwkOf(generateKeyPairSync("ed25519").privateKey));
process.env["LOKI_RECEIPT_SIGNING_KEY"] = key.export({ format: "pem", type: "pkcs8" }) as string;
function receipt(change: Rec = {}): Rec {
  const r = { ...(JSON.parse(readFileSync(join(ROOT, "skills/fixtures/demo-receipt/receipt.json"), "utf8")) as Rec), proof: PROOF, verdict: "VERIFIED", label_definition_version: 1, ...change };
  delete (r as Rec)["receipt_sha256"];
  delete (r as Rec)["verification"];
  const hash = computeReceiptHash(r) as string;
  return { ...r, receipt_sha256: hash, verification: K.signReceipt((r as Rec)["run_id"], hash) };
}
const envelope = (r: Rec): { payload: string } & Rec => D.signEnvelope(r, key, kid(key));

// Text and numbers that the two languages write differently: exit 0 only when both hash the same bytes.
const odd = receipt({ assumptions: ["del \u007f high \u00e9 astral \ud83d\ude00 lone \ud800"], numbers: [3, 0.093, 1e-7, 1e21, -0, 123456789012345680000, 5e-324], "\ue000": 1, "\ud83d\ude00": 2 });
const oddRun = run("--pubkey", pub, file("odd.json", envelope(odd)));
check("U+007F, 1e-7 and key order hash as computeReceiptHash", oddRun.rc === 0, oddRun.out);
const bare = run("--pubkey", pub, file("bare.json", receipt()));
check("a bare receipt is not checked, and says what was left", bare.rc === 2 && bare.out.includes("Not checked: its event log"), bare.out);

const good = envelope(receipt()), body = Buffer.from(good.payload, "base64");
body[body.indexOf("run_id") + 10] ^= 1;
const flipped = run("--pubkey", pub, file("flipped.json", { ...good, payload: body.toString("base64") }));
check("a changed byte does not hold", flipped.rc === 1, flipped.out);
const other = run("--pubkey", strangers, file("good.json", good));
check("a stranger's key: not checked", other.rc === 2, other.out);
const twice = run("--pubkey", pub, file("twice.json", `{"payload":"",${JSON.stringify(good).slice(1)}`));
check("a name twice does not hold", twice.rc === 1, twice.out);

const shown = receipt(), forged = run("--pubkey", pub, file("kid.json", { ...shown, verification: { ...(shown.verification as Rec), kid: "someone-else" } }));
check("a bare receipt with an edited verification.kid does not hold", forged.rc === 1, forged.out);
const listed = run("--pubkey", pub, file("listed.json", { ...good, signatures: [["x"], ...(good as unknown as { signatures: unknown[] }).signatures] }));
check("a signature entry that is a list does not hold", listed.rc === 1, listed.out);
const candidate = (PROOF as { candidates: Rec[] }).candidates[0]!;
for (const [what, change] of [["key", { someday: true }], ["reading", { reading: "someday" }], ["word", { after: "someday" }]] as const) {
  const r = run("--pubkey", pub, file(`unknown-${what}.json`, envelope(receipt({ proof: { ...PROOF, candidates: [{ ...candidate, ...change }] } }))));
  check(`an unknown candidate ${what} never gives 0`, r.rc === 4, r.out);
}
const own = run("--pubkey", pub, file("own.json", envelope(receipt({ proof: { ...PROOF, candidates: [{ ...candidate, author: "change" }] } }))));
check("a VERIFIED resting on the change's own test is not verified", own.rc === 4, own.out);

const statement = (predicateType: string, digest: Rec, predicate: Rec, name = "s"): string => file(`${Object.values(digest)[0]}-${Math.random()}.json`, D.signStatement({ _type: D.STATEMENT_TYPE, subject: [{ name, digest }], predicateType, predicate }, key, kid(key)));
const head = "a".repeat(40), prKey = "https://autonomi.dev/loki/pr-check-key/v1", checked = { schema: "loki.pr-check-key/1", head, label: "VERIFIED", limit: null, label_definition_version: 1 };
const pr = [checked, { ...checked, limit: "not the default branch" }, { ...checked, label_definition_version: 2 }, { ...checked, head: "b".repeat(40) }].map((p) => run("--pubkey", pub, statement(prKey, { gitCommit: head }, p)).rc);
check("a key-signed pull request check: 0, limited 4, unknown version 4, other commit 1", pr.join(" ") === "0 4 4 1", pr.join(" "));
const rows = [{ wrong: true, suite: "pass", check: "verified" }, { wrong: true, suite: "fail", check: null }, { wrong: false, suite: "pass", check: "verified" }];
const planted = (r: unknown[], of: unknown[] = r) => run("--pubkey", pub, statement("https://autonomi.dev/loki/planted/v1", { sha256: createHash("sha256").update(K.canonicalJson(of)).digest("hex") }, { schema: "loki.planted/1", repository: "o/r", rows: r }, "planted:o/r"));
const counted = planted(rows), unknown = planted([{ wrong: null, suite: "pass", check: null }]), edited = planted(rows.slice(1), rows);
check("a planted-fault statement is 4 and prints its counts", counted.rc === 4 && counted.out.includes("wrong: 2\npassed by the tests: 1\npassed by the check: 1\nnot judged: 1\n"), counted.out);
check("a row nobody judged wrong or not prints unknown, and dropped rows do not hold", unknown.rc === 4 && unknown.out.includes("wrong: unknown") && edited.rc === 1, `${unknown.out} ${edited.rc}`);
const usage = run("--pubkey", pub);
check("a missing file name is a usage error", usage.rc === 64, usage.out);
