// A live preview (#913, #915): `loki deploy --execute --destination preview`, and the step `loki start "<brief>" --deploy --destination preview` ends in.
// The hosted preview adapter: one hosted host and one hosted Postgres provider, beside the open defaults (docs/DEPLOY-PLAN.md). Each preview gets a new, empty database of its own, made with the preview and
// removed with it. A preview may be made of any committed build that starts, proven or not, because the build is checked against it; one of a build that has
// not earned VERIFIED says so on its link page, in its statement and in the Hub. Before anything is published the app is started from the commit and the safety
// list (features/app_safety.ts) is run on it: any finding a named person did not accept stops the preview. Once it is live, the lines of the run's app proof are run again on the link. It is never production: no custom domain, no data moved, no rollback of data.
// New file: deploy.ts owns the deploy of a proven build; nothing owned a preview's life (make, look, remove). The state of one preview is
// .loki/previews/<id>.json, signed with the receipt key, so `loki deploy down` removes only what Loki made.

import { StringDecoder } from "node:string_decoder";
import { spawnRead } from "../../util/child_output.ts";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { readEvents } from "../../engine10/events.ts";
import { type AppProof, proofOfRun, rerunLive } from "../../features/app_proof.ts";
import { openFindings, safetyCheck, safetyText, safetyWords, type SafetyResult } from "../../features/app_safety.ts";
import { signatureHolds } from "../../integrations/delivery.ts";
import { pubFor, signDeployRecord } from "../../util/receipt_signer.ts";
import { redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "../../util/redact.ts";
import { safeGitSpawn } from "../../util/safe_git.ts";
import { changeOf } from "../change.ts";
import { providerEnv } from "../credentials.ts";
import { askTargetYes, authorizingReceipt, bindingReceipts, deploysDir, noYes, policyRefusal, targetOf, targetYes, treeDirty } from "../gate.ts";
import { holdsOf, holdWords } from "../holds.ts";
import { asAccepted } from "../ledger.ts";
import { commandOnPath, detectType, provenanceRoot } from "../providers.ts";
import { optionsForType } from "./host_cli.ts";
import { GREEN, loadEnvFile, NC, probeHealth, probeLiveBinding, RED, recordOnChange, writeDeployRecord, writeProvenance, YELLOW, type PreviewFacts } from "../record.ts";
import { maskValues } from "../secrets.ts";
import type { DeployOpts, ForTarget } from "../deploy.ts";

export const PREVIEW_SCHEMA = "loki.preview/1";
export const LABEL_PROVEN = "preview of a VERIFIED build";
export const LABEL_UNPROVEN = "preview of an unproven build";
/** The page a preview ships, at <link>/.well-known/loki-preview.html. */
export const PREVIEW_PAGE = "loki-preview.html";
const HOST = { name: "Vercel", cli: "vercel" } as const;
const DATABASE = { name: "Neon Postgres", clis: ["neon", "neonctl"] } as const;
/** The names the preview's own database address is given under. */
export const DATABASE_NAMES: readonly string[] = ["DATABASE_URL", "POSTGRES_URL"];

export interface PreviewDatabase { provider: string; project_id: string; name: string; removed: boolean }
export interface PreviewStep { name: string; seconds: number }
export interface PreviewHealth { status: "answers" | "asks for sign-in" | "does not answer" | "not checked"; code: string }
export interface PreviewState {
  schema: typeof PREVIEW_SCHEMA; id: string; state: "creating" | "live" | "not answering" | "failed" | "partly removed" | "removed";
  label: string; proven: boolean; why: string; run_id: string; receipt_sha256: string; head_sha: string;
  host: string; url: string; host_removed: boolean; health: PreviewHealth;
  /** Set from before the host is run until it ends with an error or gives an address: with no address, a deployment may still be there. */
  publishing?: boolean; link_page: string; database: PreviewDatabase | null;
  steps: PreviewStep[]; created_at: string; removed_at: string | null; signature?: unknown;
  /** The safety list as it was read before the publish. */
  safety: SafetyResult | null;
  /** The lines of the run's app proof on the live link; null when that run has no app proof. */
  live_lines: { shown: number; of: number; reason: string } | null;
  /** Whether the link served this commit's signed build record when it was made. Absent in older files: not confirmed. */
  binding?: "VERIFIED" | "FAILED" | "unchecked";
  /** What a named person must answer for before this build goes to production (holds.ts). A preview does not wait for them. */
  before_production: string[];
}
/** What a preview step gives its caller. `url` is the live address ("" when there is none): the lines of an app proof are run again against it. */
export interface PreviewResult { rc: number; url: string; proven: boolean; state: PreviewState | null; record: string }

const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const err = (s: string): void => { process.stderr.write(`${s}\n`); };
const nowZ = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const git = (dir: string, args: readonly string[]): string => { const r = safeGitSpawn(dir, args, { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : ""; };
const plain = (s: unknown): string => String(s ?? "").replace(UNSAFE_TERMINAL_CHARS_RE, "?");
const ID = /^pv-[0-9]{14}-[0-9a-f]{6}$/;

export const previewsDir = (dir: string, env: NodeJS.ProcessEnv = process.env): string => join(dirname(deploysDir(dir, env)), "previews");

function writeState(dir: string, state: PreviewState, env: NodeJS.ProcessEnv): void {
  const folder = previewsDir(dir, env);
  mkdirSync(folder, { recursive: true });
  const ignore = join(dir, ".loki", ".gitignore");
  if (existsSync(join(dir, ".loki")) && !existsSync(ignore)) writeFileSync(ignore, "*\n"); // as a run leaves it, so the next preview does not find a changed tree
  const body = JSON.parse(JSON.stringify({ ...state, signature: undefined })) as Record<string, unknown>;
  const file = join(folder, `${state.id}.json`);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(signDeployRecord(body) ?? body, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** One preview as its file holds it, and whether this machine's receipt key signed it. Null when it is missing, damaged or not a preview. */
export function readPreview(file: string): { state: PreviewState; signed: boolean } | null {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as PreviewState;
    if (s.schema !== PREVIEW_SCHEMA || !ID.test(s.id) || basename(file) !== `${s.id}.json`) return null;
    return { state: s, signed: signatureHolds(s as unknown as Record<string, unknown>, (kid) => pubFor(kid)) };
  } catch { return null; }
}

/** Every preview of this project, newest first. */
export function listPreviews(dir: string, env: NodeJS.ProcessEnv = process.env): Array<{ state: PreviewState; signed: boolean }> {
  let names: string[] = [];
  try { names = readdirSync(previewsDir(dir, env)); } catch { return []; }
  return names.filter((n) => n.endsWith(".json")).sort().reverse().flatMap((n) => readPreview(join(previewsDir(dir, env), n)) ?? []);
}

/** True when the committed app reads a Postgres address: a Postgres client among its packages, or one of DATABASE_NAMES in its code. */
export function readsDatabase(dir: string, at = "HEAD"): boolean {
  const pkg = git(dir, ["show", `${at}:./package.json`]);
  if (/"(pg|postgres|@neondatabase\/serverless|@vercel\/postgres)"\s*:/.test(pkg)) return true;
  return git(dir, ["grep", "-lE", DATABASE_NAMES.join("|"), at, "--", ".", ":(exclude,glob)**/*.md"]) !== "";
}

/** Runs one provider command with the deploy credentials, and with the target's own values (`given`) when it is one of the allow list. Its output is shown with
 *  every value in `hide` and `given` and every secret shape taken out; stdout is returned. */
async function runHost(dir: string, argv: readonly string[], hide: readonly string[], given: Record<string, string> = {}): Promise<{ rc: number; stdout: string; cut?: boolean }> {
  let stdout = "";
  const clean = (line: string): string => redactSecrets(hide.reduce((t, v) => (v ? t.split(v).join("***") : t), maskValues(line, given)));
  // whole lines only are shown, so a value cut in two by a chunk is still found
  const part = [{ text: new StringDecoder("utf8"), rest: "" }, { text: new StringDecoder("utf8"), rest: "" }];
  const { done } = spawnRead(argv, { cwd: dir, env: { ...providerEnv(), ...given }, live: true, onData: (chunk, stream) => {
    const p = part[stream - 1]!, text = p.text.write(chunk);
    if (stream === 1) stdout += text;
    const lines = (p.rest + text).split("\n");
    p.rest = lines.pop() ?? "";
    for (const l of lines) out(`  ${clean(l)}`);
  } });
  const { code, error } = await done;
  if (error) return { rc: 127, stdout: "" };
  for (const p of part) {
    const tail = p.text.end(), rest = p.rest + tail;
    if (part[0] === p) stdout += tail;
    if (rest) out(`  ${clean(rest)}`);
  }
  return { rc: code ?? 1, stdout, cut: code === null };
}

/** A new, empty database: its own Neon project, so no data, role or password is shared with any other. The address is returned and never printed or stored. */
function createDatabase(dir: string, cli: string, name: string): { db: PreviewDatabase; uri: string } | { error: string } {
  const org = process.env["NEON_ORG_ID"];
  const argv = ["projects", "create", "--name", name, "--output", "json", ...(org ? ["--org-id", org] : [])];
  const r = spawnSync(cli, argv, { cwd: dir, env: providerEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  if (r.status !== 0) return { error: `${cli} projects create exited ${r.status ?? "without a code"}: ${redactSecrets(plain((r.stderr ?? "").trim().split("\n").pop())).slice(0, 300) || "it printed no reason"}${r.status === null ? `. If a project named ${name} is in your Neon account, delete it there` : ""}` };
  try {
    const j = JSON.parse(r.stdout) as { project?: { id?: unknown }; connection_uris?: Array<{ connection_uri?: unknown }> };
    const id = j.project?.id;
    const uri = j.connection_uris?.[0]?.connection_uri;
    if (typeof id === "string" && /^[A-Za-z0-9-]{1,80}$/.test(id) && typeof uri === "string" && /^postgres(ql)?:\/\//.test(uri)) return { db: { provider: DATABASE.name, project_id: id, name, removed: false }, uri };
  } catch { /* said below */ }
  return { error: `${cli} projects create did not answer with a project and its address. If a project named ${name} is in your Neon account, delete it there` };
}

function removeDatabase(dir: string, db: PreviewDatabase, env: NodeJS.ProcessEnv): boolean {
  const cli = DATABASE.clis.find((c) => commandOnPath(c, env));
  if (!cli) return false;
  return spawnSync(cli, ["projects", "delete", db.project_id], { cwd: dir, env: providerEnv(), stdio: ["ignore", "ignore", "inherit"], timeout: 120_000 }).status === 0;
}

/** One commit in a folder of its own, so what ships is the commit: no ignored or untracked file (a .env kept out of git), no .loki. The host's link file (.vercel) is copied in when there is one.
 *  `app` is the project folder inside it, named as the project is, because the host names a new project after its folder. */
function cleanCheckout(dir: string, at: string): { root: string; app: string } | { error: string } {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top) return { error: "the project's git folder could not be read" };
  const root = mkdtempSync(join(realpathSync(tmpdir()), "loki-preview-"));
  const tree = join(root, basename(top));
  mkdirSync(tree);
  const own = { ...process.env, GIT_INDEX_FILE: join(root, "index") }; // an index of its own: the project's index and checkout are not touched
  let r = safeGitSpawn(top, ["read-tree", at], { encoding: "utf8", env: own });
  if (r.status === 0) r = safeGitSpawn(top, ["checkout-index", "-a", "-f", `--prefix=${tree}/`], { encoding: "utf8", env: own });
  if (r.status !== 0) {
    rmSync(root, { recursive: true, force: true });
    return { error: `the commit could not be checked out: ${redactSecrets(plain((r.stderr ?? "").trim().split("\n").pop()))}` };
  }
  rmSync(join(tree, ".loki"), { recursive: true, force: true });
  const app = join(tree, relative(realpathSync(top), realpathSync(resolve(dir))));
  const link = join(dir, ".vercel", "project.json");
  if (existsSync(link)) cpSync(link, join(app, ".vercel", "project.json"), { recursive: true });
  return { root, app };
}

/** The kind of project the commit `at` holds, read from the commit and not from the checkout. "" when no host can run it. */
export function typeAt(dir: string, at: string): string {
  const co = cleanCheckout(dir, at);
  if ("error" in co) return "";
  try { return detectType(co.app); } finally { rmSync(co.root, { recursive: true, force: true }); }
}

const freePort = (): Promise<number | null> => new Promise((done) => {
  const s = createServer();
  s.on("error", () => done(null));
  s.listen(0, "127.0.0.1", () => { const at = s.address(); s.close(() => done(at && typeof at === "object" ? at.port : null)); });
});
const COMPOSED = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "Dockerfile"];

/** The safety list (#912) on the app as this commit runs it: started from a clean checkout, with the preview's own database when it has one. The environment files of
 *  the person's folder are read too, and are not given to the app. An app proof of this same build whose list found nothing is that reading already. */
async function safetyBefore(dir: string, head: string, proof: AppProof | null, database: string): Promise<SafetyResult> {
  if (proof?.safety?.ok && proof.safety.findings.length === 0 && !database) return proof.safety;
  const { startFresh } = await import("../../commands/app_proof.ts");
  const work = mkdtempSync(join(realpathSync(tmpdir()), "loki-safety-"));
  try {
    const port = git(dir, ["ls-tree", "--name-only", head, "--", ...COMPOSED]) !== "" ? null : await freePort(); // a container publishes the port its own file names
    const app = await startFresh(dir, head, work, join(work, ".loki"), { ...(port ? { LOKI_APP_PORT: String(port) } : {}), ...(database ? Object.fromEntries(DATABASE_NAMES.map((k) => [k, database])) : {}) });
    try {
      return await safetyCheck({ dir: app.dir, envDir: dir, url: app.url, routes: proof?.lines.flatMap((l) => l.routes) ?? [] });
    } finally { app.stop(); }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** The kinds of change in this build a named person answers for before production, each with what shows it. */
function heldForProduction(dir: string, head: string, runDir: string): string[] {
  const intake = runDir ? readEvents(join(runDir, "events.jsonl")).findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data : undefined;
  const asked = [intake?.["title"], intake?.["task"]].filter((x) => typeof x === "string").join("\n");
  try { return holdsOf(changeOf(dir, null, head), asked).map((h) => `${holdWords(h.class)} (${h.why})`); } catch { return ["not known: the change could not be read"]; }
}

/** Whether the preview answers. A sign-in wall of the host is named as that: the app may be fine, but nobody without an account at the host can open the link. */
export async function lookAt(url: string, match: string, env: NodeJS.ProcessEnv): Promise<PreviewHealth> {
  const h = await probeHealth(url, match, env);
  if (h.ok) return { status: "answers", code: h.code };
  if (h.code === "401") return { status: "asks for sign-in", code: h.code };
  if (/^3/.test(h.code)) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10_000) });
      const same = new URL(r.url).host === new URL(url).host;
      if (!same) return { status: "asks for sign-in", code: h.code };
      if (r.ok && (!match || (await r.text()).includes(match))) return { status: "answers", code: String(r.status) };
    } catch { /* it does not answer */ }
  }
  return { status: "does not answer", code: h.code };
}

const HEALTH_WORDS: Record<PreviewHealth["status"], (code: string) => string> = {
  "answers": (c) => `it answers (HTTP ${c})`,
  "asks for sign-in": (c) => `the host asks for a sign-in first (HTTP ${c}), so only people with access to your account there can open it; turn off sign-in for previews in the project's settings at ${HOST.name} if you want to share it`,
  "does not answer": (c) => `it does not answer (last status ${c || "000"})`,
  "not checked": () => "not checked",
};
const databaseWords = (db: PreviewDatabase | null): string => (db ? `${db.provider} project ${db.name}, its own, empty when it was made` : "none: the app reads no database address");

const html = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** The page to share: what this preview is, and what it is not. `app` is where the app opens: "/" on the copy that ships with the preview, the full link on the local one. */
export function linkPage(s: Pick<PreviewState, "label" | "proven" | "why" | "head_sha" | "run_id" | "created_at" | "database">, app: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Live preview: ${html(s.label)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem}strong.l{display:inline-block;padding:.2rem .6rem;border:1px solid ${s.proven ? "#1a7f37" : "#9a6700"};border-radius:.4rem}</style>
</head>
<body>
<h1>Live preview</h1>
<p><strong class="l">${html(s.label)}</strong></p>
<p>${html(s.why)}</p>
<p><a href="${html(app)}">Open the app</a></p>
<ul>
<li>Commit ${html(s.head_sha.slice(0, 12))}, Loki run ${html(s.run_id || "none")}, made ${html(s.created_at)}.</li>
<li>Database: ${s.database ? "its own, empty when the preview was made" : "none"}. It is deleted with the preview, and nothing in it is moved anywhere.</li>
<li>This is a preview, not production. Do not put real customer data in it.</li>
<li>Before real use, a person must approve: sign-in, payments, personal data, who can open what, and where the data is kept.</li>
</ul>
</body>
</html>
`;
}

/** Everything that stops a preview, or an empty list. A receipt is not asked for: that is what the label says. */
export function previewRefusals(dir: string, type: string, o: DeployOpts, needsDb: boolean, env: NodeJS.ProcessEnv, commit = "", to?: ForTarget): string[] {
  const reasons: string[] = [];
  if (!optionsForType(type).some((x) => x.cli === HOST.cli)) reasons.push(`previews are made on ${HOST.name}, which does not run a ${type} project`);
  if (!commandOnPath(HOST.cli, env)) reasons.push(`the ${HOST.name} CLI is not installed (npm i -g vercel, then vercel login)`);
  if (needsDb && !DATABASE.clis.some((c) => commandOnPath(c, env))) reasons.push(`the app reads a database address and the Neon CLI, which makes the preview's own database, is not installed (npm i -g neonctl, then neon auth)`);
  if (o.canary || o.autoRollback) reasons.push("--canary and --auto-rollback are for production; a preview is removed (loki deploy down <id>), never rolled back");
  if (o.domain) reasons.push("--domain is for production; a preview keeps the address its host gives it");
  if (!git(dir, ["rev-parse", "--verify", commit || "HEAD"])) reasons.push("there is no commit to make a preview of");
  const dirty = commit ? "" : treeDirty(dir); // a named commit is what ships, whatever the checkout holds
  if (dirty) reasons.push(dirty);
  const policy = policyRefusal(dir, env, to, commit || "HEAD");
  if (policy) reasons.push(policy);
  return reasons;
}

/** Makes one live preview of `commit` (HEAD when empty) and says what it is. `to`: the target of the allow list it is for, when the move came through
 *  environments.ts: being on that list is that target's yes. `rc` 0: it is live; 1 refused; 4 it was made and does not answer; else the provider's own exit code. */
export async function createPreview(dir: string, type: string, o: DeployOpts, env: NodeJS.ProcessEnv = process.env, commit = "", to?: ForTarget): Promise<PreviewResult> {
  const nothing = (rc: number): PreviewResult => ({ rc, url: "", proven: false, state: null, record: "" });
  const at = commit || "HEAD";
  const needsDb = readsDatabase(dir, at);
  const target = targetOf(HOST.cli, "preview");
  const reasons = previewRefusals(dir, type, o, needsDb, env, commit, to);
  let pairs: Array<[string, string]> = [];
  if (o.envFile) {
    const loaded = loadEnvFile(o.envFile, join(dir, ".env.example"), needsDb ? DATABASE_NAMES : []);
    if ("error" in loaded) reasons.push(`--env-file: ${loaded.error}`);
    else pairs = loaded.pairs;
  }
  if (!to && !targetYes(dir, target, env)) {
    const what = `A live preview runs the ${HOST.name} CLI with your login: it uploads this commit, makes a ${HOST.name} project for this folder if there is none, and gives a link others may open.${needsDb ? " It also makes one new, empty Postgres database at Neon for each preview." : ""} Your accounts there may charge for it.`;
    if (reasons.length || !(await askTargetYes(dir, target, what, env))) reasons.push(noYes(target));
  }
  if (reasons.length) {
    err(`${RED}REFUSED: no live preview was made.${NC}`);
    for (const r of reasons) for (const line of r.split("\n")) if (line) err(`  - ${line}`);
    return nothing(1);
  }

  const auth = authorizingReceipt(dir, env, at);
  const proven = auth.kind === "ok";
  const receipt = proven ? auth.path : (bindingReceipts(dir, env, at)[0] ?? "");
  const runId = receipt ? basename(dirname(receipt)) : "";
  let receiptSha = proven ? auth.receiptSha : "";
  if (!proven && receipt) {
    try { receiptSha = String((JSON.parse(readFileSync(receipt, "utf8")) as { receipt_sha256?: unknown }).receipt_sha256 || ""); } catch { /* no receipt */ }
  }
  const head = git(dir, ["rev-parse", at]);
  if (proven && auth.anchor !== head) { err("The preview commit changed during verification. Try again."); return nothing(1); }
  const tree = git(dir, ["rev-parse", `${head}^{tree}`]);
  const runDir = receipt ? dirname(receipt) : "";
  const appProof = proofOfRun(runDir, head);
  const id = `pv-${nowZ().replace(/[^0-9]/g, "")}-${randomBytes(3).toString("hex")}`;
  const state: PreviewState = {
    schema: PREVIEW_SCHEMA, id, state: "creating", label: proven ? LABEL_PROVEN : LABEL_UNPROVEN, proven,
    why: proven ? `Run ${runId} is VERIFIED for this commit.` : auth.kind === "refused" ? `Not VERIFIED: ${auth.reason}.` : "Not VERIFIED: no Loki run of this commit has a receipt.",
    run_id: runId, receipt_sha256: receiptSha, head_sha: head, host: HOST.name, url: "", host_removed: false, health: { status: "not checked", code: "" }, link_page: "",
    database: null, steps: [], created_at: nowZ(), removed_at: null, safety: null, live_lines: null, before_production: heldForProduction(dir, head, runDir),
  };
  const step = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try { return await run(); } finally { state.steps.push({ name, seconds: Math.round((Date.now() - t0) / 100) / 10 }); }
  };
  writeState(dir, state, env);
  out(`Making a live preview (${state.label}) of ${head.slice(0, 12)} on ${HOST.name}.`);

  /** Nothing went live: the database made for it goes away again, and the state says so. */
  const undo = async (why: string, rc: number): Promise<PreviewResult> => {
    err(`${RED}No live preview was made: ${why}.${NC}`);
    if (state.database) {
      state.database.removed = await step("remove the database", () => removeDatabase(dir, state.database!, env));
      err(state.database.removed ? "  Its database was removed again." : `  Its database is still there: loki deploy down ${id}`);
    }
    state.state = "failed";
    writeState(dir, state, env);
    return nothing(rc);
  };

  let uri = "";
  if (needsDb) {
    const cli = DATABASE.clis.find((c) => commandOnPath(c, env))!;
    out(`Making its own database: ${cli} projects create --name loki-preview-${id}`);
    const made = await step("make the database", () => createDatabase(dir, cli, `loki-preview-${id}`));
    if ("error" in made) return await undo(made.error, 1);
    state.database = made.db;
    uri = made.uri;
    writeState(dir, state, env); // before the deploy: whatever happens next, `loki deploy down` can find the database
  }

  out("Starting the app from the commit to check the safety list before anything is published.");
  const safe = state.safety = await step("check the safety list", async () => asAccepted(dir, await safetyBefore(dir, head, appProof, uri), env));
  if (!safe.ok) {
    for (const l of safetyText(safe)) err(l);
    const open = openFindings(safe).length;
    return await undo(`the safety list has ${open} finding${open === 1 ? "" : "s"} nobody accepted`, 1);
  }

  const ship = await step("check out the commit", () => cleanCheckout(dir, head));
  if ("error" in ship) return await undo(ship.error, 1);
  const root = provenanceRoot(ship.app, type);
  const bound = proven && root !== "" && writeProvenance(dir, root, head, tree, receiptSha, runId);
  if (root) {
    mkdirSync(join(root, ".well-known"), { recursive: true });
    writeFileSync(join(root, ".well-known", PREVIEW_PAGE), linkPage(appProof ? { ...state, why: `${state.why} The lines of its app proof are run again on this link; ask whoever sent it what they showed.` } : state, "/"));
  }
  if (uri && pairs.some(([k]) => DATABASE_NAMES.includes(k))) out(`The database address in ${o.envFile} is not used: a preview only ever gets its own database.`);
  const values: Array<[string, string]> = [...pairs.filter(([k]) => !uri || !DATABASE_NAMES.includes(k)), ...(uri ? DATABASE_NAMES.map((k): [string, string] => [k, uri]) : [])];
  const flags = values.flatMap(([k, v]) => ["-e", `${k}=${v}`, "-b", `${k}=${v}`]);
  const shown = `${HOST.cli} --yes${values.map(([k]) => ` -e ${k}=*** -b ${k}=***`).join("")}`;
  const startedAt = nowZ();
  out(`Running: ${shown}`);
  state.publishing = true;
  writeState(dir, state, env);
  const secrets = values.map(([, v]) => v).filter((v) => v.length >= 6);
  if (uri) { try { secrets.push(decodeURIComponent(new URL(uri).password)); } catch { /* the whole address is hidden */ } }
  let deployed: { rc: number; stdout: string; cut?: boolean };
  try { deployed = await step("deploy", () => runHost(ship.app, [HOST.cli, "--yes", ...flags], secrets, to?.secrets)); } finally { rmSync(ship.root, { recursive: true, force: true }); }
  const url = [...deployed.stdout.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]).pop() ?? "";
  if (deployed.rc !== 0 && !deployed.cut) delete state.publishing; // the host ended with an error of its own: nothing went live
  if (state.publishing && !url) err(`${HOST.name} may still have made a deployment: check the project there.`);
  if (deployed.rc !== 0 || !url) return await undo(`${HOST.cli} ${deployed.rc !== 0 ? `exited ${deployed.rc}` : "printed no address"}`, deployed.rc || 4);

  state.url = url;
  delete state.publishing;
  writeState(dir, state, env); // before the checks: `loki deploy down` needs the address if they are cut short
  // --health-url names a path to ask for. Another host's answer says nothing about this link.
  let probe = o.healthUrl || url;
  try {
    const asked = new URL(o.healthUrl);
    if (asked.protocol === "http:" || asked.protocol === "https:") {
      const other = asked.host !== new URL(url).host; // a query may hold a token meant for that other host
      probe = url.replace(/\/$/, "") + asked.pathname + (other ? "" : asked.search);
      if (other) out(`Only the path of --health-url is used for a preview: ${plain(probe)} is checked.`);
    }
  } catch { /* none, or not an address: asked for as given */ }
  state.health = await step("check that it answers", () => lookAt(probe, o.healthMatch, env));
  state.state = state.health.status === "does not answer" ? "not answering" : "live";
  if (appProof && state.health.status === "answers") {
    const again = await step("run the app's lines on the link", () => rerunLive(runDir, url));
    if (again) {
      state.live_lines = { shown: again.lines.filter((l) => l.state === "shown").length, of: again.lines.length, reason: again.label_reason };
      if (again.label !== "VERIFIED") { // a line that holds here and not on the link holds the label (#914)
        state.proven = false;
        state.label = LABEL_UNPROVEN;
        state.why = `Not proven on the live link: ${again.label_reason}.`;
      }
    }
  }
  const shipped = `${url.replace(/\/$/, "")}/.well-known/${PREVIEW_PAGE}`;
  const local = join(previewsDir(dir, env), `${id}.html`);
  let served = false;
  if (root && state.health.status === "answers") { try { const r = await fetch(shipped, { signal: AbortSignal.timeout(10_000) }); served = r.ok && (await r.text()).includes(html(state.label)); } catch { /* the local page is the link page */ } }
  state.link_page = served ? shipped : local;
  let binding = "unchecked";
  if (bound && state.health.status === "answers") binding = ({ 0: "VERIFIED", 1: "FAILED", 2: "unchecked" } as const)[await probeLiveBinding(dir, url, head, env)];
  state.binding = binding as NonNullable<PreviewState["binding"]>;
  writeState(dir, state, env);
  writeFileSync(local, linkPage(state, url));
  chmodSync(local, 0o644);
  const record = previewRecord(dir, state, { command: shown, exitCode: 0, startedAt, treeSha: tree, envKeys: values.map(([k]) => k), envSource: o.envFile, healthMatch: o.healthMatch, liveBinding: binding, removed: false }, env);
  for (const l of statement(state)) out(l);
  if (binding === "FAILED") err(`${RED}The preview serves a Loki provenance file that is not for this commit: an older build may be answering.${NC}`);
  if (record) out(`Statement: ${record} (loki verify ${record})`);
  else err(`${RED}WARNING: the preview was made but its record could not be written.${NC}`);
  if (record) await recordOnChange(dir, record, env);
  // A preview for a target is read by that target's move. A report only, read after the record is kept; it changes neither the label nor the state.
  if (!to && state.health.status === "answers" && binding !== "FAILED") { // an older build's pages are not filed under this commit
    const { untargetedPages } = await import("../after_deploy.ts");
    for (const l of await untargetedPages({ repoDir: dir, where: `${HOST.name} preview`, live: url, proof: appProof ? { runDir, head } : null, build: binding === "VERIFIED" ? head : null, env })) out(l);
  }
  const answers = state.state === "live" && binding !== "FAILED";
  return { rc: answers ? 0 : 4, url: answers ? url : "", proven: state.proven, state, record };
}

/** What the link itself said it serves. Answering, or passing the app's lines, does not name a build. */
const bindingWords = (s: PreviewState): string => s.binding === "VERIFIED" ? `the link serves the signed build record of ${s.head_sha.slice(0, 12)}`
  : s.binding === "FAILED" ? `the link serves a build record that is not for ${s.head_sha.slice(0, 12)}` : "not confirmed: the link returned no build record that was checked";

/** The statement of a preview, one fact a line: what it is, where it is, whether it answers, and what it is not. */
export function statement(s: PreviewState): string[] {
  const total = s.steps.reduce((n, x) => n + x.seconds, 0);
  return [
    "",
    s.state === "live" ? `${GREEN}Live preview:${NC} ${plain(s.url)}` : `${YELLOW}The preview was made but is not usable:${NC} ${plain(s.url)}`,
    `  Label: ${plain(s.label)}. ${plain(s.why)}`,
    `  Host: ${plain(s.host)}`,
    `  Build on this link: ${bindingWords(s)}`,
    `  Health: ${HEALTH_WORDS[s.health.status]?.(plain(s.health.code)) ?? "not checked"}`,
    `  Database: ${plain(databaseWords(s.database))}`,
    `  Safety list: ${plain(safetyWords(s.safety))}${s.safety ? ` (${plain(s.safety.checked.map((c) => c.note).join("; "))})` : ""}`,
    `  App proof lines on the live link: ${s.live_lines ? `${s.live_lines.shown} of ${s.live_lines.of} shown` : "none: this build has no app proof (loki app-proof run)"}`,
    ...(s.before_production.length ? [`  Before production, a person you name answers for: ${plain(s.before_production.join("; "))}`] : []),
    `  Link page to share: ${plain(s.link_page)}`,
    `  Time: ${total.toFixed(1)} s (${s.steps.map((x) => `${plain(x.name)} ${x.seconds.toFixed(1)} s`).join(", ")})`,
    "  This is a preview, not production: no custom domain, no data moved, and its data is not kept.",
    `  Remove it and its database: loki deploy down ${s.id}`,
  ];
}

function previewRecord(dir: string, s: PreviewState, f: { command: string; exitCode: number; startedAt: string; treeSha: string; envKeys: string[]; envSource: string; healthMatch: string; liveBinding: string; removed: boolean }, env: NodeJS.ProcessEnv): string {
  const facts: PreviewFacts = { id: s.id, label: s.label, proven: s.proven, why: s.why, host: s.host, database: s.database ? { provider: s.database.provider, project_id: s.database.project_id, name: s.database.name } : null, removed: f.removed, safety: safetyWords(s.safety), live_lines: s.live_lines ? `${s.live_lines.shown} of ${s.live_lines.of} shown` : null, before_production: s.before_production };
  const health = f.removed ? "unchecked" : s.health.status === "answers" ? "healthy" : s.health.status === "does not answer" ? "FAILED_HEALTH" : "unchecked";
  const gone = f.removed || s.host_removed; // no link to state once the host took it down, though the database may remain
  return writeDeployRecord(dir, {
    command: f.command, exitCode: f.exitCode, runId: s.run_id || "unknown", anchor: s.head_sha, healthStatus: health, healthUrl: gone ? "" : s.url, rollbackAttempted: false, rollbackExit: null,
    receiptSha: s.receipt_sha256, startedAt: f.startedAt, finishedAt: nowZ(), target: HOST.cli, canary: false, postRollbackHealth: "unchecked", healthHttpCode: s.health.code, healthMatch: f.healthMatch,
    treeSha: f.treeSha, destination: "preview", deployedUrl: gone ? "" : s.url, healthUrlSource: gone ? "" : "captured", envKeys: f.envKeys, envSource: f.envSource, domain: "", domainStatus: "",
    tlsStatus: "unchecked", tlsNotAfter: "", domainProvenance: "", liveBinding: f.liveBinding, preview: facts,
  }, env);
}

/** `loki deploy previews`: every preview of this project, what it is and whether it is still there. */
export function printPreviews(dir: string, env: NodeJS.ProcessEnv = process.env): number {
  const all = listPreviews(dir, env);
  if (!all.length) out("No live preview was made from this project.");
  for (const { state: s, signed } of all) out(`${s.id}  ${plain(s.state)}  ${plain(s.label)}${signed ? "" : " (its file is not signed by this machine)"}  ${plain(s.url) || "no address"}${s.database ? `  database ${plain(s.database.name)}${s.database.removed ? " (removed)" : ""}` : ""}`);
  return 0;
}

/** `loki deploy down <id | address>`: removes one preview and its database, and nothing else. Only a state file this machine signed is acted on. */
export async function removePreview(dir: string, which: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const hit = listPreviews(dir, env).find((p) => p.state.id === which || (which !== "" && p.state.url.replace(/\/$/, "") === which.replace(/\/$/, "")));
  if (!hit) { err(`loki deploy down: ${which ? `no preview here is ${plain(which)}` : "name the preview to remove"} (loki deploy previews lists them)`); return 2; }
  const s = hit.state;
  if (s.state === "removed") { out(`Preview ${s.id} is already removed.`); return 0; }
  const host = s.url ? new URL(s.url).host : "";
  const commands = [...(host && !s.host_removed ? [[HOST.cli, "remove", host, "--yes"]] : []), ...(s.database && !s.database.removed ? [["neon", "projects", "delete", s.database.project_id]] : [])];
  if (!hit.signed) {
    err(`${RED}REFUSED: ${s.id} was not signed by this machine's receipt key, so Loki cannot tell that it made what the file names. Nothing was removed.${NC}`);
    for (const c of commands) err(`  If you know these are yours, run: ${c.map(plain).join(" ")}`);
    return 1;
  }
  const startedAt = nowZ();
  if (host && !s.host_removed) {
    out(`Removing the preview: ${HOST.cli} remove ${host} --yes`);
    s.host_removed = (await runHost(dir, [HOST.cli, "remove", host, "--yes"], [])).rc === 0;
  }
  if (s.database && !s.database.removed) {
    out(`Removing its database: Neon project ${s.database.name}`);
    s.database.removed = removeDatabase(dir, s.database, env);
  }
  const unknownHost = !host && !s.host_removed && s.publishing === true;
  const done = !unknownHost && (!host || s.host_removed) && (!s.database || s.database.removed);
  s.state = done ? "removed" : "partly removed";
  s.removed_at = done ? nowZ() : null;
  writeState(dir, s, env);
  previewRecord(dir, done ? s : { ...s, health: { status: "not checked", code: "" } }, { command: commands.map((c) => c.join(" ")).join("; "), exitCode: done ? 0 : 1, startedAt, treeSha: git(dir, ["rev-parse", `${s.head_sha}^{tree}`]), envKeys: [], envSource: "", healthMatch: "", liveBinding: "unchecked", removed: done }, env);
  if (done) { out(`${GREEN}Preview ${s.id}${s.database ? " and its database are" : " is"} removed.${NC}`); return 0; }
  if (host && !s.host_removed) err(`${RED}${HOST.name} did not remove ${host}.${NC}`);
  if (s.database && !s.database.removed) err(`${RED}The database project ${s.database.name} was not removed.${NC}`);
  if (unknownHost) err(`${RED}Loki does not know whether ${HOST.name} made a deployment: the publish gave no address. Check the project at ${HOST.name} and remove it there.${NC}`);
  if ((host && !s.host_removed) || (s.database && !s.database.removed)) err(`  Run loki deploy down ${s.id} again once the reason above is fixed.`);
  return 1;
}
