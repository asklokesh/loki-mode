// What `loki status` says about a long goal run as a program: its pull request and each part's label (loki-ts/src/commands/status.ts programStatus).
// Real git, real sealed and signed receipts (stages/seal.ts receiptSha256, util/receipt_signer.ts) under a throwaway HOME, the real printer
// (commands/run_status.ts runModernStatus). Driven by tests/min/decompose-and-intake.sh. Prints PASS/FAIL lines in the lib.sh format.
// New file: the program legs in decompose-and-intake.sh drive startProgram on receipts with no seal, and no fixture owns what status reads back.
// Planted defects, each run and seen red, then restored: the label taken from the part's state or from the record's own verdict (S2); the receipt's seal
// or its signature not checked (S2b); the run id not compared (S2c); a pull request with no recorded draft flag read as ready (S1); a field dropped (S3).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.env.ROOT!, D = process.env.PS_T!, HOME = process.env.HOME ?? "";
if (!D || !HOME.startsWith(D)) { process.stdout.write("  FAIL: program status fixture: HOME must be inside PS_T (it makes a signing key)\n"); process.exit(1); }
const src = `${ROOT}/loki-ts/src`;
const rg = await import(`${src}/features/speed/run_group.ts`), st = await import(`${src}/commands/status.ts`), rs = await import(`${src}/commands/run_status.ts`);
const seal = await import(`${src}/engine10/stages/seal.ts`), ev = await import(`${src}/engine10/events.ts`), signer = await import(`${src}/util/receipt_signer.ts`);
const check = (c: boolean, d: string, why = ""): void => { process.stdout.write(c ? `  PASS: ${d}\n` : `  FAIL: ${d}${why ? ` (${why})` : ""}\n`); };
const j = (x: unknown): string => JSON.stringify(x);
const g = (cwd: string, ...a: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = (n: string): string => { const r = join(D, n); mkdirSync(r, { recursive: true }); g(r, "init", "-q", "-b", "main"); g(r, "commit", "-q", "--allow-empty", "-m", "base"); return r; };
const print = async (r: string, argv: string[]): Promise<string> => {
  const w = process.stdout.write.bind(process.stdout); let o = "";
  process.stdout.write = ((s: string) => { o += s; return true; }) as typeof process.stdout.write;
  try { await rs.runModernStatus(argv, { LOKI_CONTROL: "0", LOKI_E10_REPO_DIR: r, HOME }); } finally { process.stdout.write = w; }
  return o;
};
const sha = async (s: string): Promise<string> => new Bun.CryptoHasher("sha256").update(s).digest("hex");
/** A run folder whose receipt is sealed as a run seals it: bound to its event log, hashed, then signed (or not). Returns the receipt's path in the repository. */
async function sealed(r: string, run: string, verdict: string, signed = true): Promise<string> {
  const rel = `.loki/runs/${run}/receipt.json`, log = new ev.EventLog(join(r, ".loki/runs", run, "events.jsonl"), run);
  log.append("run.started", null, {});
  const body = { schema: "loki.v10.receipt/1", run_id: run, verdict, head_sha: g(r, "rev-parse", "HEAD"), checks: [], not_proven: [], time: { stages: {} }, events_sha256: await sha(readFileSync(log.path, "utf8")) };
  const hash = seal.receiptSha256(body), sig = signed ? signer.signReceipt(run, hash) : { jwt: null, kid: null };
  writeFileSync(join(r, rel), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } }));
  return rel;
}
const edit = (r: string, rel: string, f: (x: Record<string, any>) => void): void => { const x = JSON.parse(readFileSync(join(r, rel), "utf8")); f(x); writeFileSync(join(r, rel), JSON.stringify(x)); };

const R = repo("prog"), head = g(R, "rev-parse", "HEAD"), p = rg.openProgram(R, "move the billing pages to the new design");
const ids = ["ok", "held", "lost", "unsigned", "running", "edited", "resigned", "gone", "broken", "again", "copied", "none", "close"];
rg.addProgramWave(p, ids.map((id) => ({ id, title: `part ${id}`, slice: "s" })));
const run = (id: string): string => `e10-20261219T010000Z-${id}`;
const end = (id: string, verdict: string, receipt: string | null): void => rg.finishPart(R, p, id, { run_id: run(id), verdict, rc: verdict === "VERIFIED" ? 0 : 1, head_sha: head, receipt }, "HEAD");
end("ok", "VERIFIED", await sealed(R, run("ok"), "VERIFIED"));
// held although its receipt says VERIFIED (it did not merge); the record says FAILED where the receipt says PARTIAL; done and then lost
end("held", "VERIFIED", await sealed(R, run("held"), "VERIFIED")); rg.findPart(p.rec, "held").state = "held";
end("lost", "VERIFIED", await sealed(R, run("lost"), "VERIFIED")); rg.findPart(p.rec, "lost").state = "lost";
end("unsigned", "FAILED", await sealed(R, run("unsigned"), "PARTIAL", false));
rg.startPart(p, "running", { run_id: run("running"), worktree: null });
// done in the record, but no receipt that can stand for it: edited after the seal, signed for another receipt, missing, not JSON, or another run's
end("edited", "VERIFIED", await sealed(R, run("edited"), "PARTIAL")); edit(R, rg.findPart(p.rec, "edited").result.receipt, (x) => { x.verdict = "VERIFIED"; });
end("resigned", "VERIFIED", await sealed(R, run("resigned"), "PARTIAL")); edit(R, rg.findPart(p.rec, "resigned").result.receipt, (x) => { x.verdict = "VERIFIED"; x.receipt_sha256 = seal.receiptSha256(x); });
end("gone", "VERIFIED", ".loki/runs/gone/receipt.json");
end("broken", "VERIFIED", await sealed(R, run("broken"), "VERIFIED")); writeFileSync(join(R, rg.findPart(p.rec, "broken").result.receipt), "{");
end("again", "VERIFIED", await sealed(R, run("again"), "VERIFIED")); rg.startPart(p, "again", { run_id: `${run("again")}2`, worktree: null }); // a second attempt is running; the record still names the first one's receipt
end("copied", "VERIFIED", await sealed(R, run("other"), "VERIFIED"));
end("none", "VERIFIED", null);
writeFileSync(p.path.replace(/\.json$/, ".close-1.json"), JSON.stringify({ verdict: "VERIFIED", lines: [] })); end("close", "VERIFIED", `.loki/milestones/${p.rec.spec_sha256.slice(0, 16)}.close-1.json`); // the closing check writes a plain file, not a receipt
rg.writeProgram(p.path, p.rec);

const before = await print(R, []), s1 = JSON.parse(await print(R, ["--json"])).program;
const at = (s: any, id: string): any => s.parts.find((x: any) => x.id === id), lab = (...xs: string[]): string => xs.map((id) => `${id}:${at(s1, id).state}:${at(s1, id).label}`).join(" ");
check(lab("ok", "held", "lost", "unsigned") === "ok:done:VERIFIED held:held:VERIFIED lost:lost:VERIFIED unsigned:held:PARTIAL", "program status S2: a part's label is the verdict its sealed receipt holds, not its state and not the record's own note of it (a held or lost part keeps VERIFIED, an unsigned PARTIAL receipt reads PARTIAL)", lab("ok", "held", "lost", "unsigned"));
check(lab("running", "none", "gone", "broken", "close") === "running:running:null none:done:null gone:done:null broken:done:null close:done:null", "program status S2a: no receipt, a missing one, one that is not JSON and the closing check's plain file give no label, even for a part that is done", lab("running", "none", "gone", "broken", "close"));
check(lab("edited", "resigned") === "edited:done:null resigned:done:null", "program status S2b: a receipt edited after its seal gives no label, also when its hash was worked out again but its signature was not", lab("edited", "resigned"));
check(lab("again", "copied") === "again:running:null copied:done:null", "program status S2c: a receipt of another run gives no label (a second attempt does not show the first one's verdict)", lab("again", "copied"));

// the pull request: null until the record names one
const prLine = (t: string): string => t.split("\n").filter((l) => l.startsWith("  Pull request: ")).join("|");
p.rec.publish = { origin: "https://github.com/acme/billing.git" }; rg.writeProgram(p.path, p.rec); // one is wanted, none is open yet
const s2 = (await st.programStatus(R)).status, t2 = await print(R, []);
const URL8 = "https://github.com/acme/billing/pull/8", open = async (more: object): Promise<[any, string]> => { p.rec.publish = { origin: "https://github.com/acme/billing.git", url: URL8, ...more }; rg.writeProgram(p.path, p.rec); return [(await st.programStatus(R)).status.pull_request, prLine(await print(R, []))]; };
const draft = await open({ draft: true }), ready = await open({ draft: false }), unsaid = await open({});
check(s1.pull_request === null && prLine(before) === "" && s2.pull_request === null && prLine(t2) === "", "program status S1: pull_request is null and no line is printed before the record names a pull request", j([s1.pull_request, prLine(before), s2.pull_request, prLine(t2)]));
check(j([draft, ready, unsaid]) === j([[{ url: URL8, draft: true }, `  Pull request: ${URL8} (draft)`], [{ url: URL8, draft: false }, `  Pull request: ${URL8} (ready for review)`], [{ url: URL8, draft: true }, `  Pull request: ${URL8} (draft)`]]), "program status S1a: once recorded, the pull request is in the JSON and is one line of the text, draft or ready for review; one not recorded as ready is called a draft", j([draft, ready, unsaid]));
p.rec.repos = { lib: { path: R, branch: null, base_branch: null, integration: null, label_on: null, publish: { origin: "x", url: "https://github.com/acme/lib/pull/3", draft: true } } }; await open({ draft: false });
const s3 = (await st.programStatus(R)).status, t3 = await print(R, []);
check(s3.pull_request?.url === URL8 && j(s3.repos.map((x: any) => x.pull_request)) === j([URL8, "https://github.com/acme/lib/pull/3"]) && prLine(t3) === "" && t3.split(URL8).length === 2, "program status S1b: with several repositories pull_request is this folder's own, every repository keeps its own, and the text names each once", j([s3.pull_request, prLine(t3)]));

// S3: the fields as they were on 11.250.0 (a003d2e426), all still there, and only the two new ones beside them
const keys = (x: object): string => Object.keys(x).sort().join(",");
const was = ["program_id", "goal", "record", "wave", "state", "waiting_for", "counts", "parts", "acceptance", "questions", "answers", "usd_so_far", "cost_measured", "cost_runs", "elapsed_s", "opened_by", "next"], wasPart = ["id", "wave", "title", "state", "run_id", "receipt", "note"];
const more = (want: string[], got: object): string => { const k = Object.keys(got); return `missing ${want.filter((x) => !k.includes(x)).join("+") || "none"}, new ${k.filter((x) => !want.includes(x)).join("+") || "none"}`; };
check(more(was, s1) === "missing none, new pull_request" && more(wasPart, at(s1, "ok")) === "missing none, new label" && s1.parts.every((x: object) => keys(x) === keys(s1.parts[0])), "program status S3: loki status --json keeps every field of the program and of a part that 11.250.0 printed, and adds only pull_request and label", `${more(was, s1)}; part ${more(wasPart, at(s1, "ok"))}`);
process.exit(0);
