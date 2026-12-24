// Workspaces in TypeScript (loki-ts/src/workspace): goal-driven repo selection, inferred ordering, read-only checkouts for unselected repos, the
// the workspace check on the final trees, the status of an older version's run, the infer output, the loki.yaml schema key and the CLI.
// Driven by tests/min/workspace.sh (it makes the repos and the fake gh). Prints PASS: / FAIL: / INFO: lines.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const T = process.env["T"]!, ROOT = process.env["ROOT"]!;
// a fixture that never ends is a failure of this test, not a hang of the suite
setTimeout(() => { console.log("FAIL: the workspace fixture did not finish in 150 s "); process.exit(1); }, 150_000).unref();
const W = (n: string): Promise<any> => import(join(ROOT, "loki-ts/src/workspace", n));
const ws = await W("config.ts"), sel = await W("select.ts"), cli = await W("index.ts"), cm = await W("comment.ts");
const integ: any = await import(join(ROOT, "loki-ts/src/plan/integrate.ts")), epic: any = await import(join(ROOT, "loki-ts/src/commands/issues_epic.ts"));
const chk = (desc: string, cond: boolean, detail: unknown = ""): void => { console.log(`${cond ? "PASS" : "FAIL"}: ${desc}${cond ? "" : ` (${JSON.stringify(detail)})`}`); };
const lines = (): { say: (s: string) => void; text: () => string } => { const l: string[] = []; return { say: (s) => { l.push(s); }, text: () => `${l.join("\n")}\n` }; };

const R = join(T, "repos");
const repo = (n: string) => ({ repo: `acme/${n}`, path: join(R, n) });
const cfg = (names: string[], extra: Record<string, unknown> = {}) => ({ workspaces: { shop: { repos: names.map(repo), ...extra } } });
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

// the workspace's own check on the final trees (plan/integrate.ts runWorkspaceCheck)
{
  const ran: [string, string][] = [];
  const run = async (dir: string, cmd: string): Promise<any> => { ran.push([dir, cmd]); return { exitCode: 0, stdout: "", stderr: "" }; };
  chk("runWorkspaceCheck is null when the workspace names no command", (await integ.runWorkspaceCheck({}, { "acme/api": T }, run)) === null && ran.length === 0, ran);
  const odd = join(T, "o'dd"); mkdirSync(odd, { recursive: true });
  const r = await integ.runWorkspaceCheck({ integration: { command: "true" } }, { "acme/api": T, "acme/web": odd }, run);
  const sent = ran[0]?.[1] ?? "";
  chk("runWorkspaceCheck runs in the first tree and exports one LOKI_WS_DIR per tree, quoted", ran.length === 1 && ran[0]![0] === T && sent.includes(`export LOKI_WS_DIR_ACME_API='${T}';`) && sent.includes(`export LOKI_WS_DIR_ACME_WEB='${odd.replace(/'/g, `'\\''`)}';`), ran);
  chk("runWorkspaceCheck returns the bare command", r.cmd === "true", r);
}
// the workspace check is one more command row of the closing check, pushed before the label is decided, so it can only take it down
{
  const src = readFileSync(join(ROOT, "loki-ts/src/plan/integrate.ts"), "utf8"), row = src.indexOf('commands.push({ order: "workspace"');
  chk("closeOnFinal adds the workspace check's exit before it decides the label", row > 0 && row < src.indexOf("const all = rows.length > 0"), row);
}
// every name commands/issues_run.ts imports from commands/issues_epic.ts still resolves there
{
  const names = /import \{([^}]*)\} from "\.\/issues_epic\.ts"/.exec(readFileSync(join(ROOT, "loki-ts/src/commands/issues_run.ts"), "utf8"))?.[1]?.split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type ")) ?? [];
  const values = names.filter((n) => !["Decomposition", "Slice", "SliceResult", "EpicProgress", "CombinedSummary", "DecomposeOutcome"].includes(n));
  chk("issues_epic.ts still exports what issues_run.ts imports", values.length > 0 && values.every((n) => n in epic), values.filter((n) => !(n in epic)));
}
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
{ const r = await capture(() => cli.runWorkspaceCli(["run", "shop"], w3)); chk("CLI run without a goal exits 2", r.rc === 2, r.rc); }
// the cost limit a person set holds for a workspace goal: one that cannot be read stops it before anything is asked or started
{
  const at = join(T, "capped");
  mkdirSync(join(at, "web"), { recursive: true });
  for (const d of [at, join(at, "web")]) Bun.spawnSync(["git", "init", "-q", d]);
  writeFileSync(join(at, "loki.yaml"), `workspaces:\n  shop:\n    repos:\n      - repo: acme/api\n        path: ${at}\n      - repo: acme/web\n        path: ${join(at, "web")}\n`);
  process.chdir(at);
  process.env["LOKI_BUDGET_LIMIT"] = "ten";
  const two = { shop: { repos: [{ repo: "acme/api", path: at }, { repo: "acme/web", path: join(at, "web") }] } };
  try { const r = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], two)); chk("a workspace goal reads the person's cost limit before it starts", r.rc === 2 && r.out.includes("LOKI_BUDGET_LIMIT must be a positive number"), r); }
  finally { delete process.env["LOKI_BUDGET_LIMIT"]; process.chdir(cwd); }
}
// list, show, status (capability b)
{
  const r = await capture(() => cli.runWorkspaceCli(["list"], w3));
  chk("CLI list names each workspace and its repos", r.rc === 0 && r.out.trim() === "shop: acme/api, acme/web, acme/docs", r.out);
  const sh = await capture(() => cli.runWorkspaceCli(["show", "shop"], w3));
  chk("CLI show prints the repos, their paths and the integration command", sh.rc === 0 && sh.out.includes("shop (concurrency 2)") && sh.out.includes("acme/api  path: ") && sh.out.includes("integration: not configured"), sh.out);
  const base = join(T, "base"), old = join(base, ".loki", "workspaces", "shop", "20260101T000000000000Z");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "integration.json"), JSON.stringify({ status: "passed", outcomes: { "acme/api": "ok" } }));
  const st = await capture(async () => cli.status(base, null, (x: string) => process.stdout.write(`${x}\n`)));
  chk("status says a run of an older version was made by one, and exits 0", st.rc === 0 && st.out.includes("made by an older version of Loki") && st.out.includes("acme/api") && st.out.includes("integration"), st.out);
  const none = await capture(async () => cli.status(base, "no-such-run", (x: string) => process.stdout.write(`${x}\n`)));
  chk("status of an unknown run exits 1 and says so", none.rc === 1 && none.out.includes("workspace: no such run no-such-run"), none);
  const off = await capture(async () => { process.env["LOKI_WORKSPACES"] = "0"; try { return await cli.runWorkspaceCli(["list"], w3); } finally { delete process.env["LOKI_WORKSPACES"]; } });
  chk("LOKI_WORKSPACES=0 disables the command with exit 2", off.rc === 2 && off.out.includes("disabled"), off);
}
console.log(`INFO: ${cm.verdict({ status: "passed", exit_code: 0 })}`);
