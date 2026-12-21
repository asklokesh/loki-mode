// Workspaces in TypeScript (loki-ts/src/workspace): goal-driven repo selection, inferred ordering, read-only checkouts for unselected repos, the
// selection recorded in integration.json, linked PR comments and the summary line, the infer output, the loki.yaml schema key and the CLI.
// Driven by tests/min/workspace.sh (it makes the repos, the stub launcher and the fake gh). Prints PASS: / FAIL: / INFO: lines.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const T = process.env["T"]!, ROOT = process.env["ROOT"]!;
// a run that never ends (a repo whose predecessor can never pass) is a failure of this test, not a hang of the suite
setTimeout(() => { console.log("FAIL: the workspace fixture did not finish in 150 s (a workspace run that never ends)"); process.exit(1); }, 150_000).unref();
const W = (n: string): Promise<any> => import(join(ROOT, "loki-ts/src/workspace", n));
const ws = await W("config.ts"), sel = await W("select.ts"), run = await W("run.ts"), cli = await W("index.ts"), cm = await W("comment.ts");
const chk = (desc: string, cond: boolean, detail: unknown = ""): void => { console.log(`${cond ? "PASS" : "FAIL"}: ${desc}${cond ? "" : ` (${JSON.stringify(detail)})`}`); };
const lines = (): { say: (s: string) => void; text: () => string } => { const l: string[] = []; return { say: (s) => { l.push(s); }, text: () => `${l.join("\n")}\n` }; };

const R = join(T, "repos");
const repo = (n: string) => ({ repo: `acme/${n}`, path: join(R, n) });
const cfg = (names: string[], extra: Record<string, unknown> = {}) => ({ workspaces: { shop: { repos: names.map(repo), ...extra } } });
const cfgAfter = (names: string[], extra: Record<string, unknown> = {}) => ({ workspaces: { shop: { repos: names.map((n) => (n === "web" ? { ...repo(n), after: ["acme/api"] } : repo(n))), ...extra } } });
const load = (c: object): any => { const l = ws.loadWorkspaces(c); return l.workspaces; };

const G = "rename customer id everywhere";
const t = sel.goalTerms(G);
const need = ["customer_id", "customerId", "CustomerId", "customer-id", "CUSTOMER_ID", "customerID", "customerid"];
chk("goal_terms yields the customer id variants and no single word", need.every((x) => t.includes(x)) && !t.includes("customer"), t);
chk("goal_terms ignores a goal of plain single words", !sel.goalTerms("add dark mode").includes("dark"), sel.goalTerms("add dark mode"));
chk("goal_terms takes explicit identifiers verbatim", sel.goalTerms("use fooBar here").includes("fooBar") && sel.goalTerms("fix tax_rate").includes("tax_rate"));
chk("goal_terms is capped", sel.goalTerms(Array.from({ length: 30 }, (_, i) => `alpha${i}x beta${i}y gamma${i}z`).join(" ")).length <= 40);

const w3 = load(cfg(["api", "web", "docs"]));
const w = w3.shop;
const s = await sel.selectAffected(w, G, () => {});
chk("select_affected picks api and web, not docs", JSON.stringify(s.selected) === '["acme/api","acme/web"]' && s.not_selected["acme/docs"] === "no match", s);
chk("api evidence starts at src/customer.ts:1", (s.evidence["acme/api"] ?? "").startsWith("src/customer.ts:1"), s.evidence);
{
  const o = lines(); const rc = await cli.affected("shop", w3, G, true, o.say); const j = JSON.parse(o.text());
  const truth = new Set(["acme/api", "acme/web"]), got = new Set<string>(j.selected), hit = [...got].filter((x) => truth.has(x)).length;
  chk("affected --json recall 1.0 precision 1.0 with an order key", rc === 0 && hit / truth.size === 1 && hit / got.size === 1 && JSON.stringify(j.order) === '["acme/api","acme/web"]', j);
  console.log(`INFO: recall=${(hit / truth.size).toFixed(1)} precision=${(hit / got.size).toFixed(1)}`);
}
{
  const o = lines(); const rc = await cli.affected("shop", w3, G, false, o.say); const x = o.text();
  chk("affected prints rows and the order line", rc === 0 && x.includes("acme/docs") && x.includes("not selected (no match)") && x.includes("order: acme/api -> acme/web"), x);
}
const w4 = load(cfg(["api", "web", "docs", "crm"]));
chk("customerIdentity does not match customerId (boundary)", !(await sel.selectAffected(w4.shop, G, () => {})).selected.includes("acme/crm"));
const s5 = await sel.selectAffected(w, "add dark mode", () => {});
chk("no match falls back to every repo", JSON.stringify(s5.selected) === '["acme/api","acme/web","acme/docs"]' && s5.fallback === "no repo matched the goal; running every repo", s5);
const s6 = await sel.selectAffected(w, "acme/docs#7", () => {});
chk("issue-ref goal selects the owner plus the repos the issue text hits", JSON.stringify(s6.selected) === '["acme/api","acme/web","acme/docs"]' && s6.evidence["acme/docs"] === "issue owner", s6);
process.env["GH_ISSUE_FAIL"] = "1";
{ const o = lines(); const s7 = await sel.selectAffected(w, "acme/docs#7", o.say);
  chk("issue fetch failure still selects the owner and says so", s7.selected.includes("acme/docs") && o.text().includes("issue text unavailable"), o.text()); }
delete process.env["GH_ISSUE_FAIL"];
const w8 = load(cfg(["api", "web"]));
w8.shop.repos.push({ repo: "acme/ghost", path: join(T, "nope") });
const s8 = await sel.selectAffected(w8.shop, G, () => {});
chk("a repo with no checkout is included unscanned", JSON.stringify(s8.selected) === '["acme/api","acme/web","acme/ghost"]' && s8.evidence["acme/ghost"].includes("unscanned"), s8);

// golden: the infer output
let inf: string;
{ const o = lines(); const rc = await cli.infer("shop", w3, o.say); inf = o.text();
  chk("infer prints web after api with manifest evidence", rc === 0 && inf.includes("acme/web") && inf.includes("acme/api") && inf.includes("manifest dependency"), inf); }
console.log(`INFER_BEGIN\n${inf}INFER_END`);

const base = join(T, "base");
const calls = (): string[] => { try { return readFileSync(join(T, "calls"), "utf8").split("\n"); } catch { return []; } };
const reset = (): void => { for (const f of ["calls", "api.done"]) try { unlinkSync(join(T, f)); } catch { /* absent */ } };
const evOf = (p: string): any => JSON.parse(readFileSync(p, "utf8"));
const runWs = async (name: string, goal: string, wss: any, o: Record<string, unknown> = {}): Promise<{ rc: number; evp: string; out: string }> => {
  const l = lines(); const r = await run.runWorkspace(name, goal, wss, { baseDir: base, say: l.say, install: false, ...o });
  return { rc: r.rc, evp: r.evidencePath, out: l.text() };
};

process.env["LOKI_WORKSPACE_AFFECTED"] = "1";
reset(); process.env["WS_API_SLEEP"] = "1.5"; // api outlasts web's worktree preparation, so a lost `after` edge shows as web-early
{
  const { evp } = await runWs("shop", G, w3); const c = calls(), ev = evOf(evp);
  chk("affected run starts api before web, no docs, no web-early", c.includes("start acme__api") && c.includes("start acme__web") && c.indexOf("start acme__api") < c.indexOf("start acme__web") && !c.includes("web-early") && !c.some((x) => x.includes("docs")), c);
  chk("integration.json records the selection", JSON.stringify(ev.selection?.selected) === '["acme/api","acme/web"]', ev.selection);
}
delete process.env["LOKI_WORKSPACE_AFFECTED"]; delete process.env["WS_API_SLEEP"];

reset();
{ const { evp } = await runWs("shop", G, w3); const c = calls();
  chk("default off: every repo starts and no selection key", c.some((x) => x.includes("docs")) && !("selection" in evOf(evp)), c); }

// integration sees unselected repos read-only
const wsi = load(cfg(["api", "web", "docs"], { integration: { command: 'test -d "$LOKI_WS_DIR_ACME_DOCS"', timeout_s: 30 } }));
reset();
{ const { evp } = await runWs("shop", G, wsi, { affected: true });
  chk("integration sees LOKI_WS_DIR for an unselected repo", evOf(evp).status === "passed", evOf(evp)); }

// linked PRs
process.env["GH_PRS"] = "1";
reset();
{
  const wsp = load(cfg(["api", "web", "docs"]));
  const { out } = await runWs("shop", G, wsp, { affected: true });
  const c: Record<string, string> = {};
  for (const n of ["acme_api", "acme_web"]) { try { c[n] = readFileSync(join(T, "comments", `${n}.md`), "utf8"); } catch { c[n] = ""; } }
  const both = Object.values(c).every((v) => v.includes("Linked PRs:") && v.includes("https://github.com/acme/api/pull/1") && v.includes("https://github.com/acme/web/pull/1"));
  chk("each comment links both sibling PRs", both, c);
  const lineOf = (body: string, r: string): string => body.split("\n").find((l) => l.startsWith(`- ${r}: `)) ?? "";
  chk("this PR marker sits on the commenting repo's own line", lineOf(c["acme_api"]!, "acme/api").includes("(this PR)") && !lineOf(c["acme_api"]!, "acme/web").includes("(this PR)"), c["acme_api"]);
  chk("draft marker on web", lineOf(c["acme_api"]!, "acme/web").includes("(draft)"), c["acme_api"]);
  chk("summary line counts linked PRs", out.includes("linked PRs: 2 of 2 repos have an open PR (1 ready, 1 draft)"), out);
}
delete process.env["GH_PRS"];

// order, parallel start, skipped dependents, exit codes (capability c, g)
{
  const wsa = load(cfgAfter(["api", "web", "docs"], { concurrency: 3 }));
  reset(); process.env["WS_API_SLEEP"] = "1.5";
  const ok = await runWs("shop", G, wsa);
  const c = calls(), tm = evOf(ok.evp).timing;
  chk("repos with no pending `after` start together: docs starts before api finishes, web only after", c.includes("start acme__docs") && tm["acme/docs"].started_at < tm["acme/api"].finished_at && tm["acme/web"].started_at >= tm["acme/api"].finished_at && !c.includes("web-early"), [c, tm]);
  chk("a run where every repo is ok and no integration is configured exits 0", ok.rc === 0 && evOf(ok.evp).status === "not_configured", [ok.rc, evOf(ok.evp)]);
  process.env["LOKI_WORKSPACE_CONCURRENCY"] = "1"; reset();
  const sr = await runWs("shop", G, wsa); const stm = evOf(sr.evp).timing;
  chk("LOKI_WORKSPACE_CONCURRENCY=1 runs one repo at a time (docs starts after api is done)", stm["acme/docs"].started_at >= stm["acme/api"].finished_at, stm);
  delete process.env["LOKI_WORKSPACE_CONCURRENCY"]; delete process.env["WS_API_SLEEP"];
  process.env["WS_API_RC"] = "1"; reset();
  const f = await runWs("shop", G, wsa); const fev = evOf(f.evp);
  chk("a failing repo does not stop the others; its dependent is SKIPPED; the run exits 1", f.rc === 1 && fev.outcomes["acme/api"] === "FAILED: exit 1" && fev.outcomes["acme/web"] === "SKIPPED (predecessor failed: acme/api)" && fev.outcomes["acme/docs"] === "ok", [f.rc, fev.outcomes]);
  process.env["WS_API_RC"] = "3"; reset();
  const b = await runWs("shop", G, wsa);
  chk("when the only non-ok outcomes are budget stops (a child exited 3, a dependent skipped behind it) the run exits 3", b.rc === 3, [b.rc, evOf(b.evp).outcomes]);
  delete process.env["WS_API_RC"];
  const u = await runWs("nope", G, wsa);
  chk("an unknown workspace exits 2 and names the known ones", u.rc === 2 && u.out.includes("known: shop"), u.out);
  const cyc = load({ workspaces: { loop: { repos: [{ ...repo("api"), after: ["acme/web"] }, { ...repo("web"), after: ["acme/api"] }] } } });
  const cy = await runWs("loop", G, cyc);
  chk("a cycle in `after` exits 2 and names the repos", cy.rc === 2 && cy.out.includes("cycle in `after`"), cy.out);
}
// the task each repo gets (capability d)
{
  const e = (r: string) => ({ repo: r });
  const own = run.taskFor(e("acme/api"), "acme/api#12", ["/w/web", "/w/docs"]);
  const other = run.taskFor(e("acme/web"), "acme/api#12", ["/w/api"]);
  chk("the repo that owns the issue ref gets the ref itself", own.arg === "acme/api#12" && Object.keys(own.extra).length === 0, own);
  chk("another repo gets a task text naming the ref, itself and the sibling worktrees as read-only context", other.arg.includes("acme/api#12") && other.arg.includes("acme/web") && other.arg.includes("/w/api") && other.extra["LOKI_E10_TASK_TEXT"] === other.arg, other);
  const planned = run.taskFor(e("acme/web"), "x", [], { "acme/web": "  update the client  " });
  chk("a planned task is used, trimmed, with the ref and siblings appended", planned.arg.startsWith("update the client\n\nPart of: x.") && planned.arg.includes("none"), planned);
}
// integration (capability e) and the evidence (capability f)
{
  const slow = load(cfg(["api"], { integration: { command: "sleep 5", timeout_s: 1 } }));
  reset(); const t0 = Date.now();
  const r = await runWs("shop", G, slow); const ev = evOf(r.evp);
  chk("an integration command past its timeout is killed and counts as failed (exit 124, noted), and the run exits 1", ev.status === "failed" && ev.exit_code === 124 && ev.note === "timeout after 1s" && r.rc === 1 && Date.now() - t0 < 4500, [ev, r.rc]);
  const good = load(cfg(["api", "web"], { integration: { command: 'echo "api at $LOKI_WS_DIR_ACME_API web at $LOKI_WS_DIR_ACME_WEB"', timeout_s: 30 } }));
  reset();
  const g = await runWs("shop", G, good); const gev = evOf(g.evp);
  const { createHash } = await import("node:crypto");
  const log = readFileSync(join(g.evp, "..", "integration.log"));
  chk("integration runs once after every repo with LOKI_WS_DIR_* for each worktree; the evidence names each head, the exit code and the log hash", gev.status === "passed" && gev.exit_code === 0 && gev.log_sha256 === createHash("sha256").update(log).digest("hex") && Object.keys(gev.heads).join() === "acme/api,acme/web" && /^[0-9a-f]{40}$/.test(gev.heads["acme/api"]) && log.toString().includes("/worktrees/acme__api"), [gev, log.toString()]);
  chk("integration.json records per repo start and finish times", Object.keys(gev.timing).join() === "acme/api,acme/web" && gev.timing["acme/api"].finished_at >= gev.timing["acme/api"].started_at, gev.timing);
  const staged = load(cfgAfter(["api", "web"], { integration: { command: "exit 1", per_stage: true } }));
  reset();
  const st = await runWs("shop", G, staged); const sev = evOf(st.evp);
  chk("per_stage: a failing layer SKIPs every later layer, and the run exits 1", sev.outcomes["acme/web"] === "SKIPPED (stage 0 integration failed)" && st.rc === 1 && !calls().includes("start acme__web"), [sev.outcomes, st.rc]);
  const staged2 = load(cfgAfter(["api", "web"], { integration: { command: "true", per_stage: true } }));
  reset();
  const s2 = await runWs("shop", G, staged2); const s2ev = evOf(s2.evp);
  chk("per_stage: every passing layer is gated and recorded as a stage", s2.rc === 0 && Array.isArray(s2ev.stages) && s2ev.stages.length === 2 && s2ev.stages[0].layer === 0, s2ev.stages);
}
// the composite: sealed when every repo is ok with a receipt, else the reason is said (capability f)
{
  const wsa = load(cfg(["api", "web"]));
  process.env["WS_RECEIPT"] = "1"; reset();
  const verifyLog = join(T, "verify.args");
  writeFileSync(join(T, "verify-ok.sh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${verifyLog}"\nexit 0\n`, { mode: 0o755 });
  process.env["LOKI_WORKSPACE_VERIFY"] = join(T, "verify-ok.sh");
  const r = await runWs("shop", G, wsa);
  chk("with every repo ok and a receipt in each worktree the composite is sealed through `verify --seal-composite <run dir>`", r.out.includes("workspace: composite sealed:") && readFileSync(verifyLog, "utf8").startsWith("verify --seal-composite ") && readFileSync(verifyLog, "utf8").includes(join(r.evp, "..")), [r.out, existsSync(verifyLog) ? readFileSync(verifyLog, "utf8") : ""]);
  process.env["LOKI_WORKSPACE_VERIFY"] = "/usr/bin/false";
  const r2 = await runWs("shop", G, wsa);
  chk("a seal that fails is said, never silent, and does not change the run's exit code", r2.out.includes("composite not sealed: verify exit 1") && r2.rc === 0, r2.out);
  delete process.env["WS_RECEIPT"]; reset();
  const r3 = await runWs("shop", G, wsa);
  chk("a repo with no receipt means no composite, and the run says so", r3.out.includes("composite not sealed: acme/api has no receipt"), r3.out);
}
// plan (capability j)
{
  const planned = load(cfg(["api", "web"], { plan: true }));
  process.env["WS_PLAN"] = JSON.stringify({ "acme/api": "add the field", "acme/web": "show the field" });
  try { unlinkSync(join(T, "tasks")); } catch { /* absent */ } reset();
  const r = await runWs("shop", G, planned);
  const tasks = readFileSync(join(T, "tasks"), "utf8");
  chk("plan: true gives each repo its own planned task", r.out.includes("workspace: plan accepted for acme/api, acme/web") && tasks.includes("task acme__api: add the field") && tasks.includes("task acme__web: show the field"), [r.out, tasks]);
  process.env["WS_PLAN"] = JSON.stringify({ "acme/zzz": "x" }); reset();
  const r2 = await runWs("shop", G, planned);
  chk("an invalid plan falls back to the generic text and prints why", r2.out.includes("plan not used (plan.json names repos outside the workspace: acme/zzz)"), r2.out);
  delete process.env["WS_PLAN"];
  const lp = run.loadPlan(join(T, "no-such-dir"), new Set(["acme/api"]));
  chk("a plan that was never written says so", lp.reason === "plan.json was not written", lp);
}
// comments off (capability i)
{
  process.env["GH_PRS"] = "1"; process.env["LOKI_WORKSPACE_COMMENT"] = "0";
  rmCommentFiles();
  await runWs("shop", G, load(cfg(["api", "web"])));
  chk("LOKI_WORKSPACE_COMMENT=0 posts no comment", !existsSync(join(T, "comments", "acme_api.md")), readdirSync(join(T, "comments")));
  process.env["LOKI_WORKSPACE_COMMENT"] = "1"; delete process.env["GH_PRS"];
}
function rmCommentFiles(): void { for (const f of readdirSync(join(T, "comments"))) unlinkSync(join(T, "comments", f)); }

// schema
{
  const sch = ws.loadSchema();
  chk("schema accepts affected: true", ws.validate({ workspaces: { shop: { repos: [], affected: true } } }, sch).length === 0);
  const errs = ws.validate({ workspaces: { shop: { repos: [], afected: true } } }, sch);
  chk("schema rejects a misspelled key and names it", errs.length > 0 && JSON.stringify(errs).includes("afected"), errs);
}

// CLI
const capture = async (fn: () => Promise<number>): Promise<{ rc: number; out: string }> => {
  const o = process.stdout.write.bind(process.stdout); let out = "";
  (process.stdout as unknown as { write: unknown }).write = (s: string): boolean => { out += s; return true; };
  try { return { rc: await fn(), out }; } finally { (process.stdout as unknown as { write: unknown }).write = o; }
};
const cwd = join(T, "cliwd"); mkdirSync(cwd); process.chdir(cwd);
{ const r = await capture(() => cli.runWorkspaceCli(["affected", "shop", "--json", G], w3));
  chk("CLI affected --json exits 0 with an order key and writes no files", r.rc === 0 && "order" in JSON.parse(r.out) && readdirSync(cwd).length === 0, [r.rc, r.out, readdirSync(cwd)]); }
{ const r = await capture(() => cli.runWorkspaceCli(["affected", "nope", "x"], w3)); chk("CLI affected on an unknown workspace exits 2", r.rc === 2, r.rc); }
{ const r = await capture(() => cli.runWorkspaceCli(["run", "shop"], w3)); chk("CLI run without a goal exits 2", r.rc === 2, r.rc); }
{
  const argf = join(T, "args");
  const wsa = load(cfg(["api"]));
  process.env["LOKI_WORKSPACE_LAUNCHER"] = join(T, "argslauncher.sh");
  reset(); try { unlinkSync(argf); } catch { /* absent */ }
  await capture(() => cli.runWorkspaceCli(["run", "shop", "--affected", "x"], wsa));
  const seen = existsSync(argf) ? readFileSync(argf, "utf8") : "";
  chk("run has no --affected flag (selection is yaml or env only): the words are the task", seen.includes("--affected x"), seen);
  process.env["LOKI_WORKSPACE_LAUNCHER"] = join(T, "launcher.sh");
}
// list, show, status (capability b)
{
  const r = await capture(() => cli.runWorkspaceCli(["list"], w3));
  chk("CLI list names each workspace and its repos", r.rc === 0 && r.out.trim() === "shop: acme/api, acme/web, acme/docs", r.out);
  const sh = await capture(() => cli.runWorkspaceCli(["show", "shop"], w3));
  chk("CLI show prints the repos, their paths and the integration command", sh.rc === 0 && sh.out.includes("shop (concurrency 2)") && sh.out.includes("acme/api  path: ") && sh.out.includes("integration: not configured"), sh.out);
  const st = await capture(async () => run.status(base, null, (x: string) => process.stdout.write(`${x}\n`)));
  chk("status prints a row per repo and the integration status for each recorded run", st.rc === 0 && st.out.includes("shop 2026") && st.out.includes("acme/api") && st.out.includes("integration"), st.out.slice(0, 300));
  const none = await capture(async () => run.status(base, "no-such-run", (x: string) => process.stdout.write(`${x}\n`)));
  chk("status of an unknown run exits 1 and says so", none.rc === 1 && none.out.includes("workspace: no such run no-such-run"), none);
  const off = await capture(async () => { process.env["LOKI_WORKSPACES"] = "0"; try { return await cli.runWorkspaceCli(["list"], w3); } finally { delete process.env["LOKI_WORKSPACES"]; } });
  chk("LOKI_WORKSPACES=0 disables the command with exit 2", off.rc === 2 && off.out.includes("disabled"), off);
}
// the composite is sealed or its absence is said
{
  const l = lines();
  const seal = run.sealComposite([{ repo: "acme/api" }], { "acme/api": "FAILED: exit 1" }, { status: "passed" }, join(T, "x"), l.say);
  chk("a repo that did not finish ok means no composite, and the run says why", seal === false && l.text().includes("composite not sealed: acme/api did not finish ok"), l.text());
}
console.log(`INFO: ${cm.verdict({ status: "passed", exit_code: 0 })}`);
