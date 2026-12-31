import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the agreement in the Hub's contract preview (packages/control-plane/src/server/routes/contract.ts, POST and GET
// /v1/contract) with a stub dry run. New file: control-contract.ts owns the preview and the start, and no fixture covers the agreement in the view.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Nothing is bound and no run is started.
// Usage: bun contract-agreement.ts <repo root> <temp dir>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const CP = join(ROOT, "packages/control-plane");
process.env.HOME = join(T, "home");
mkdirSync(process.env.HOME, { recursive: true });
const { Hono } = await import(join(CP, "node_modules/hono/dist/index.js"));
const { openDb } = await import(join(CP, "src/db/migrate.ts"));
const auth = await import(join(CP, "src/server/auth.ts"));
const C = await import(join(CP, "src/server/routes/contract.ts"));

const out: string[] = [];
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

const R = join(T, "repo");
mkdirSync(R, { recursive: true });
writeFileSync(join(R, "a.txt"), "a\n");
for (const a of [["init", "-q"], ["config", "maintenance.auto", "false"], ["config", "user.name", "t"], ["config", "user.email", "t@example.com"], ["add", "a.txt"], ["commit", "-qm", "a"]]) spawnSync("git", a, { cwd: R });

const { db } = openDb(":memory:");
const h = new Hono();
const local = (c: { req: { header: (n: string) => string | undefined } }) => auth.peerIsLoopback(c) && auth.isLoopbackHost(c.req.header("host"));
const ok = JSON.stringify({ ok: true, exit: 0, reason: null, acceptance: [], cannot: [], merges: null, estimate: null });
C.registerContract({ app: h, act: h, db, repoDir: R, peerIsLoopback: auth.peerIsLoopback, local, startBin: "loki" }, { runDryRun: async () => ({ exit: 0, stdout: `${ok}\n`, stderr: "", timedOut: false }) });
const req = (method: string, path: string, body?: unknown) =>
  h.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
type View = { id: string; agreement?: Record<string, unknown> | null; agreement_say?: string };
const preview = async (input: string): Promise<View> => { const r = await req("POST", "/v1/contract", { input, repo: R }); eq(r.status, 200, "preview status"); return await r.json() as View; };

await leg("G1 words with no stated line: an agreement with nothing filled and no requester for the Hub's own service", async () => {
  const a = (await preview("add a health endpoint")).agreement!;
  eq([a.requester, a.owner, a.deadline, a.baseline, a.reversal], [undefined, undefined, undefined, undefined, "none known"], "terms");
});
await leg("G2 stated lines fill the agreement, a field stated twice keeps both, a secret arrives redacted", async () => {
  const v = await preview("add a health endpoint\nOwner: Maren\nConstraint: no new packages\nConstraints: keep the API\nBaseline: token ghp_0123456789abcdefghijklmnopqrstuvwxyz");
  const a = v.agreement!;
  eq(a.owner, "Maren", "owner");
  eq(a.constraints, ["no new packages", "keep the API"], "constraints");
  eq([typeof a.baseline, String(a.baseline).includes("ghp_0123456789")], ["string", false], "secret");
});
await leg("G3 deadline words nobody can read are kept as unread", async () => {
  const a = (await preview("add a health endpoint\nDeadline: soon after the launch")).agreement!;
  eq([a.deadline, a.deadline_unread], [undefined, "soon after the launch"], "deadline");
});
await leg("G4 an issue reference has no agreement yet and says why", async () => {
  const v = await preview("acme/api#7");
  eq([v.agreement, v.agreement_say], [null, "The agreement is read from the issue when the run starts."], "issue");
});
await leg("G5 GET answers what POST answered", async () => {
  const v = await preview("add a health endpoint\nOwner: Maren");
  const got = await (await req("GET", `/v1/contract/${v.id}`)).json() as View;
  eq(v.agreement?.owner, "Maren", "the preview carries it");
  eq([got.agreement, got.agreement_say], [v.agreement, v.agreement_say], "read back");
});
console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
