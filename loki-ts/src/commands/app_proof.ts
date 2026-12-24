// `loki app-proof`: show that an app does what its acceptance lines say, by using the running app (features/app_proof.ts), check the safety list that blocks a
// publish (features/app_safety.ts), accept one of its findings on purpose, and run the kept line scripts again on a live link. New file: this is the one command over those two modules; the run
// engine (engine10) is not touched, so a record is made after a run, beside its receipt, and cites the receipt's hash.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { appProbe, stopApp } from "../util/app_probe.ts";
import { findBrowser } from "../util/own_browser.ts";
import { lokiDir } from "../util/paths.ts";
import { readPromise } from "../util/intent_card.ts";
import { roleModel } from "../util/claude_model.ts";
import { consultCallFor } from "../features/opus_consult.ts";
import { APP_PROOF_DIR, proofText, proveLines, readRecord, recordNotStarted, recordProblem, rerunLive, type AppProof, type ProveOptions } from "../features/app_proof.ts";
import { databaseHostsOf, findingId, safetyCheck, safetyText, type SafetyFinding, type SafetyResult } from "../features/app_safety.ts";
import { acceptancesOf, acceptFinding, asAccepted, personOf, sessionProblem } from "../ship/ledger.ts";
import { redactSecrets } from "../util/redact.ts";
import { shellWord } from "../util/shell.ts";
import { allRunDirs } from "../util/repo_record.ts";

export const APP_PROOF_HELP = `loki app-proof - show that an app does what its acceptance lines say, by using the running app

Usage:
  loki app-proof run [<run-id>] [--url URL] [--live-url URL] [--lines FILE] [--brief TEXT] [--no-safety]
  loki app-proof safety [<folder>] [--url URL]
  loki app-proof accept <finding>... --by NAME --reason TEXT [--dir FOLDER] [--url URL]
  loki app-proof accept <finding>... --by NAME --withdraw [--dir FOLDER]
  loki app-proof rerun [<run-id>] --live-url URL
  loki app-proof show [<run-id>]

run      Starts the app from a clean checkout of the run's commit with its documented command (or uses --url), has a checker session that did not build
         it write one script per acceptance line, runs each script and keeps a recording per line, runs each again with the line's routes stubbed out (a
         script that still passes there proves nothing), and writes .loki/runs/<run-id>/app-proof.json beside the receipt. Each line ends shown, not shown or
         not runnable, with the reason; the label follows the lines only. Exit 0 when every line is shown, 1 otherwise.
         A line about what a person sees is checked on the page itself with Loki's own browser: the checker acts one step at a time and the steps are
         kept as a script. Each shown script is also run on the version before the change. The cost of the look is printed.
safety   The fixed list run before any preview is published: a secret in what the browser downloads, a route that returns data to a visitor who has not
         signed in (needs --url), row level security off on a Postgres database, a development database pointed at production. Exit 1 on any finding nobody accepted.
accept   A named person takes one finding of the safety list on purpose, for this app and with a reason: a route that is meant to be public, a database with
         no row level rules, or a check that could not find out. The safety list prints the name of each finding. The yes is signed, is shown on the
         statement of a preview and on the proof page, and lapses when the route or the file it is about changes. An agent session cannot give it.
         With --dir or --url the list is read anew; without, the newest reading kept here is used. --withdraw needs no running app.
rerun    Runs the kept scripts again against a live link. A line that held locally and not there is "not shown on the live link" and holds the label.
show     Prints the record of a run.

Lines come from the run's promise list, else its receipt, else --lines (one per line). The checker call is a model call on the test role model.
`;

type Inject = { call?: ProveOptions["call"]; start?: typeof startFresh; cwd?: string; out?: (s: string) => void; err?: (s: string) => void };

function newestRun(runs: string): string | null {
  let best: { id: string; t: number } | null = null;
  try { for (const id of readdirSync(runs)) { const p = join(runs, id, "receipt.json"); try { const t = statSync(p).mtimeMs; if (!best || t > best.t) best = { id, t }; } catch { /* no receipt */ } } } catch { /* no runs */ }
  return best?.id ?? null;
}
const jsonOf = (p: string): Record<string, unknown> | null => { try { const v: unknown = JSON.parse(readFileSync(p, "utf8")); return v && typeof v === "object" ? v as Record<string, unknown> : null; } catch { return null; } };

const START_LIMIT_MS = 300_000; // a clean checkout installs its packages first
export interface FreshApp { url: string | null; command: string; result: string; database: string; dir: string; pid?: number | null; stop: () => void }
/** The app started from a clean checkout of `head` (tracked files only: none of the working copy's data files, environment files or database) with its documented command.
 *  given: settings of this start only (a port, a database made for it). o.refuse reads the checkout before the app starts and its sentence ends the start;
 *  o.limitMs null waits as long as the start command is alive, or until o.signal ends the wait. */
export async function startFresh(repoDir: string, head: string, runDir: string, lokiRoot: string, given: Record<string, string> = {}, o: { limitMs?: number | null; refuse?: (dir: string) => string | null; signal?: AbortSignal; folder?: string } = {}): Promise<FreshApp> {
  const dir = join(runDir, APP_PROOF_DIR, o.folder ?? "checkout"), ownProject = `loki-proof-${randomBytes(6).toString("hex")}`; // the containers and volumes of a compose app are this start's own
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); // what an earlier start left there (a database, an install) is not a clean checkout
  const x = spawnSync("sh", ["-c", 'git -C "$0" archive "$1" | tar -x -C "$2"', repoDir, head, dir], { encoding: "utf8", timeout: 120_000 });
  const tracked = spawnSync("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", head], { encoding: "utf8", timeout: 30_000 }).stdout?.split("\n").filter((f) => /\.(db|sqlite3?)$/i.test(f)) ?? [];
  const pointed = x.status === 0 ? databaseHostsOf(dir) : [];
  const database = pointed.length ? `not known to be fresh: ${pointed[0]!.file} points the app at the database on ${pointed[0]!.host}` : tracked.length ? `not fresh: the repository tracks database file${tracked.length === 1 ? "" : "s"} ${tracked.slice(0, 3).join(", ")}` : "fresh: only tracked files were checked out, with no data file, environment file or database from the working copy";
  if (x.status !== 0) return { url: null, command: "", result: `the clean checkout of ${head.slice(0, 12)} failed: ${String(x.stderr).trim().slice(0, 200)}`, database, dir, stop: () => undefined };
  const refused = o.refuse?.(dir);
  if (refused) return { url: null, command: "", result: refused, database, dir, stop: () => undefined };
  const limitMs = o.limitMs === null ? 2_147_483_647 : o.limitMs ?? START_LIMIT_MS; // the largest wait a timer takes
  const probe = await appProbe(dir, lokiRoot, { skipStop: true, ownProject, timeoutMs: limitMs, env: given });
  const det = jsonOf(join(dir, ".loki", "app-runner", "detection.json")), command = typeof det?.["command"] === "string" ? det["command"] : "";
  const boot = probe.checks.find((c) => c.name === "app boot"), http = probe.checks.find((c) => c.name === "http probe");
  let ok = boot?.result === "pass" && http?.result === "pass" && !!probe.url;
  // The runner's own health check gives up after a while; with no limit, the wait goes on while the command lives.
  while (o.limitMs === null && !ok && boot?.result === "pass" && probe.url && probe.pid && !o.signal?.aborted) {
    try { process.kill(probe.pid, 0); } catch { break; }
    ok = await fetch(probe.url).then(() => true, () => false);
    if (!ok) await new Promise((r) => setTimeout(r, 250));
  }
  const result = ok ? `started, answers at ${probe.url}` : `did not start: ${boot?.reason ?? "no result"}${http && http.result !== "pass" ? `; ${http.reason ?? ""}` : ""}`.slice(0, 300);
  return { url: ok ? probe.url : null, command, result, database, dir, pid: probe.pid, stop: () => stopApp(dir, { ownProject }) };
}

/** Why the version before the change is not started: an older version on the database the change is using now could change what the lines find there. */
const sharedDatabase = (dir: string): string | null => {
  const at = databaseHostsOf(dir)[0];
  return at ? `${at.file} points it at the database on ${at.host}, which the change may be using` : null;
};
const freePort = (): Promise<number> => new Promise((ok, no) => {
  const s = createServer();
  s.once("error", no);
  s.listen(0, "127.0.0.1", () => {
    const at = s.address();
    s.close(() => (at && typeof at === "object" ? ok(at.port) : no(new Error("no free port"))));
  });
});
/** The findings with this name in the first reading that has one: more than one when the same file was read in two folders and differs. A new reading comes first when
 *  the person named a folder or an address, as the safety command prints it; else the newest reading kept here (a preview that was stopped, or a run's app proof). */
async function findingsNamed(dir: string, id: string, fresh: () => Promise<SafetyResult>, given: boolean): Promise<SafetyFinding[]> {
  const named = (r: SafetyResult | null | undefined): SafetyFinding[] => (r?.findings ?? []).filter((f, i, all) => f.id === id && findingId(f) === id && all.findIndex((x) => x.id === id && x.of === f.of) === i);
  const kept = async (): Promise<SafetyFinding[]> => {
    const { listPreviews } = await import("../ship/adapters/hosted_preview.ts");
    const readings = [
      ...listPreviews(dir).filter((p) => p.signed).map(({ state }) => ({ at: state.created_at, safety: state.safety })),
      ...allRunDirs(dir).flatMap((d) => { const p = readRecord(d); return p && recordProblem(d, basename(d), p) === null ? [{ at: p.made_at, safety: p.safety }] : []; }),
    ].sort((a, b) => b.at.localeCompare(a.at));
    return readings.map((k) => named(k.safety)).find((f) => f.length > 0) ?? [];
  };
  const read = async (): Promise<SafetyFinding[]> => named(await fresh());
  const first = given ? await read() : await kept();
  if (first.length) return first;
  return given ? kept() : read();
}
async function runAccept(ids: readonly string[], opt: Record<string, string>, withdraw: boolean, cwd: string, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const session = sessionProblem();
  if (session) { err(`loki app-proof accept: ${session}\n`); return 1; }
  const by = personOf(opt["--by"] ?? null), reason = redactSecrets((opt["--reason"] ?? "").replace(/\s+/g, " ").trim()).slice(0, 300);
  if (by.startsWith("error:")) { err(`loki app-proof accept: ${by.slice(7)}\n`); return 2; }
  if (!ids.length) { err("loki app-proof accept: name the finding (loki app-proof safety prints the name of each)\n"); return 2; }
  if (!reason && !withdraw) { err("loki app-proof accept: --reason is needed: say why this is meant to be so\n"); return 2; }
  const dir = resolve(cwd, opt["--dir"] ?? ".");
  let read: Promise<SafetyResult> | null = null;
  const fresh = (): Promise<SafetyResult> => (read ??= safetyCheck({ dir, url: opt["--url"] ?? null }));
  const found: SafetyFinding[] = [];
  const said = withdraw ? acceptancesOf(dir) : [];
  for (const id of ids) {
    if (withdraw) { // the record says what was accepted: the app need not run, and the finding may be gone
      const yes = said.findLast((x) => x.id === id);
      if (!yes) { err(`loki app-proof accept: nobody accepted a finding named ${id} for the app in ${dir}, so there is nothing to take back\n`); return 1; }
      found.push(yes.finding);
      continue;
    }
    const named = await findingsNamed(dir, id, fresh, opt["--url"] !== undefined || opt["--dir"] !== undefined);
    if (!named.length) { err(`loki app-proof accept: no reading of ${dir} has a finding named ${id}, so nothing was accepted. Read the list again with: loki app-proof safety --url <the running app>, and give the same --url here\n`); return 1; }
    const loose = named.find((f) => !f.of);
    if (loose) { err(`loki app-proof accept: this reading cannot tell when ${loose.where} changes, so nothing was accepted. Read the list again first: loki app-proof safety\n`); return 1; }
    found.push(...named);
  }
  try {
    for (const f of found) {
      acceptFinding(dir, f, { by, reason, withdraw });
      out(withdraw ? `Taken back by ${by}: ${f.plain}. It counts again.\n` : `Accepted by ${by}: ${f.plain}.\n  Reason: ${reason}\n  It holds for this app until ${f.where} changes. Take it back with: loki app-proof accept ${f.id} --withdraw --by "${by}"${opt["--dir"] ? ` --dir ${shellWord(opt["--dir"])}` : ""}\n`);
    }
  } catch (e) {
    err(`loki app-proof accept: ${(e as Error).message}\n`);
    return 1;
  }
  out("It is signed by this machine's key; it shows who said it here, not that a second person looked.\n");
  return 0;
}

export async function runAppProof(args: readonly string[], d: Inject = {}): Promise<number> {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  const sub = args[0] ?? "";
  if (sub === "" || sub === "--help" || sub === "-h" || sub === "help" || args.includes("--help")) { out(APP_PROOF_HELP); return sub === "" ? 2 : 0; }
  if (!["run", "safety", "accept", "rerun", "show"].includes(sub)) { err(`Unknown subcommand: ${sub}\nRun 'loki app-proof --help' for usage.\n`); return 2; }
  const opt: Record<string, string> = {}, pos: string[] = [], flags = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (["--url", "--live-url", "--lines", "--brief", ...(sub === "accept" ? ["--by", "--reason", "--dir"] : [])].includes(a)) { const v = args[++i]; if (!v || v.startsWith("--")) { err(`loki app-proof: ${a} needs a value\n`); return 2; } opt[a] = v; }
    else if (a === "--no-safety" || (sub === "accept" && a === "--withdraw")) flags.add(a);
    else if (a.startsWith("--")) { err(`Unknown option: ${a}\nRun 'loki app-proof --help' for usage.\n`); return 2; }
    else pos.push(a);
  }
  const cwd = d.cwd ?? process.cwd(), lokiRoot = lokiDir(), runs = join(lokiRoot, "runs");
  if (sub === "safety") {
    const dir = resolve(cwd, pos[0] ?? "."), r = asAccepted(dir, await safetyCheck({ dir, url: opt["--url"] ?? null }));
    for (const l of safetyText(r, ` --dir ${shellWord(pos[0] ?? ".")}${opt["--url"] ? ` --url ${shellWord(opt["--url"])}` : ""}`)) out(`${l}\n`);
    return r.ok ? 0 : 1;
  }
  if (sub === "accept") return runAccept(pos, opt, flags.has("--withdraw"), cwd, out, err);
  const id = pos[0] ?? newestRun(runs);
  if (!id || !existsSync(join(runs, id))) { err(id ? `No run ${id} in ${runs}\n` : "No run with a receipt in this folder; pass a run id.\n"); return 66; }
  const runDir = join(runs, id), noProof = `No app proof for run ${id}. Make one with: loki app-proof run ${id}\n`;
  const say = (p: AppProof): void => { for (const l of proofText({ ...p, safety: p.safety && asAccepted(cwd, p.safety) })) out(`${l}\n`); }; // what people accepted since the record was made counts
  const cannotRely = (why: string): string => `The app proof of run ${id} cannot be relied on: ${why}. Make a new one with: loki app-proof run ${id}\n`;
  if (sub === "show") {
    const p = readRecord(runDir);
    if (!p) { err(noProof); return 66; }
    const bad = recordProblem(runDir, id, p);
    if (bad) { err(cannotRely(bad)); return 1; }
    say(p);
    return p.label === "VERIFIED" ? 0 : 1;
  }
  if (sub === "rerun") {
    if (!opt["--live-url"]) { err("loki app-proof rerun needs --live-url URL\n"); return 2; }
    const kept = readRecord(runDir), bad = kept ? recordProblem(runDir, id, kept) : null;
    if (bad) { err(cannotRely(bad)); return 1; } // a record that was edited is never run again and signed anew
    const p = await rerunLive(runDir, opt["--live-url"]);
    if (!p) { err(noProof); return 66; }
    say(p);
    return p.label === "VERIFIED" ? 0 : 1;
  }
  // run
  const receipt = jsonOf(join(runDir, "receipt.json"));
  let fromFile: string[] | null = null;
  if (opt["--lines"]) {
    try { fromFile = readFileSync(resolve(cwd, opt["--lines"]), "utf8").split("\n").map((l) => l.trim()).filter(Boolean); } catch { err(`loki app-proof: cannot read ${opt["--lines"]}\n`); return 2; }
  }
  const fromReceipt = Array.isArray(receipt?.["issue_acceptance"]) ? (receipt["issue_acceptance"] as { line?: unknown }[]).flatMap((r) => (typeof r.line === "string" ? [r.line] : [])) : [];
  const promised = readPromise(runDir)?.lines.map((l) => l.line).filter(Boolean) ?? [];
  const useLines = fromFile ?? (promised.length ? promised : fromReceipt);
  const linesFrom = fromFile ? `the file given by --lines (${opt["--lines"]}), not the run's own` : promised.length ? "the run's promise list" : "the run's receipt";
  if (useLines.length === 0) { err(`Run ${id} has no acceptance lines (no promise list, none in the receipt). Pass them with --lines FILE, one per line.\n`); return 2; }
  const taskFile = join(runDir, "task.md"), brief = opt["--brief"] ?? (existsSync(taskFile) ? readFileSync(taskFile, "utf8") : useLines.join("\n"));
  const head = typeof receipt?.["head_sha"] === "string" ? receipt["head_sha"] : "HEAD";
  let url = opt["--url"] ?? null, start = { command: "given by --url", result: url ? `used the address ${url}` : "", database: "not started by Loki: the address was given" }, app: FreshApp | null = null;
  let baseApp: FreshApp | null = null;
  const baseLoki = join(runDir, APP_PROOF_DIR, "base-loki"), stopped = new AbortController();
  // A first signal ends the check, keeps what was proved and stops the apps started here; a second one ends Loki. cli.ts leaves both signals to this command.
  const onStop = (): void => {
    if (stopped.signal.aborted) process.exit(130);
    stopped.abort();
  };
  const own = Symbol.for("loki.ownsStopSignals"), gl = globalThis as Record<symbol, unknown>, owned = gl[own];
  gl[own] = true;
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, onStop);
  // A start holds this process, so a signal that came meanwhile is heard only once the event loop turned.
  const isStopped = async (): Promise<boolean> => {
    await new Promise((r) => setTimeout(r, 0));
    return stopped.signal.aborted;
  };
  const NOT_CHECKED = "Stopped before any line was checked. No new record was made.\n";
  try {
    if (!url) {
      app = await (d.start ?? startFresh)(cwd, head, runDir, lokiRoot);
      url = app.url; start = { command: app.command, result: app.result, database: app.database };
    }
    if (await isStopped()) {
      err(NOT_CHECKED);
      return 130;
    }
    const head0 = { runDir, start, linesFrom, runId: id, receiptSha256: typeof receipt?.["receipt_sha256"] === "string" ? receipt["receipt_sha256"] : null, headSha: !app || head === "HEAD" ? null : head }; // an address the person gave says nothing about which commit answers there
    if (!url) {
      err(`The app did not start from a clean checkout with its documented command (${start.command || "none found"}): ${start.result}\n`);
      for (const l of proofText(recordNotStarted({ ...head0, lines: useLines }))) out(`${l}\n`);
      return 1;
    }
    const model = roleModel("test", process.env) ?? "sonnet";
    const call = d.call ?? consultCallFor(model, lokiRoot, process.env, 180_000, { maxTokens: 12_000, thinking: "off", role: "test" });
    const at = url, here = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 10_000 }).stdout?.trim();
    const code = app && head !== "HEAD" && here !== head ? { dir: app.dir, envDir: cwd } : { dir: cwd, ...(app ? { builtDir: app.dir } : {}) }; // the run may have worked elsewhere: its own code is then read, with this folder's environment files
    const baseSha = typeof receipt?.["base_sha"] === "string" && /^[0-9a-f]{7,64}$/i.test(receipt["base_sha"]) ? receipt["base_sha"] : null;
    let baseUrl: string | null = null;
    if (!app) out("the base was not run: the address was given, so Loki started no version itself\n");
    else if (!baseSha) out("the base was not run: the receipt names no base commit\n");
    else {
      try {
        baseApp = await (d.start ?? startFresh)(cwd, baseSha, runDir, baseLoki, { LOKI_APP_PORT: String(await freePort()) }, { folder: "checkout-base", refuse: sharedDatabase });
        // The head's own address answering for the base (one fixed port) would read the change as the version before it.
        if (baseApp.url && new URL(baseApp.url).port !== new URL(at).port) baseUrl = baseApp.url;
        else out(`the base was not run: the version before the change did not start (${baseApp.url ? "it answered on the address of the change" : baseApp.result})\n`);
      } catch (e) {
        out(`the base was not run: the version before the change did not start (${(e as Error).message})\n`);
      }
    }
    if (await isStopped()) {
      err(NOT_CHECKED);
      return 130;
    }
    const askBrowser: NonNullable<ProveOptions["askBrowser"]> = () => findBrowser(process.env);
    const p: AppProof = await proveLines({ ...head0, brief, lines: useLines, url, liveUrl: opt["--live-url"] ?? null, baseUrl, askBrowser, signal: stopped.signal, call, ...(flags.has("--no-safety") ? {} : { safety: async (routes) => asAccepted(cwd, await safetyCheck({ ...code, url: at, routes })) }) }); // the person's own folder holds the environment files; the checkout holds what this start built
    for (const l of proofText(p)) out(`${l}\n`);
    out(`Record: ${join(runDir, "app-proof.json")}\n`);
    return p.label === "VERIFIED" ? 0 : 1;
  } finally {
    if (baseApp) {
      baseApp.stop();
      rmSync(baseApp.dir, { recursive: true, force: true });
      rmSync(baseLoki, { recursive: true, force: true });
    }
    app?.stop();
    if (app?.url) rmSync(app.dir, { recursive: true, force: true }); // one that did not start is kept, with its log, until the next start
    for (const s of ["SIGINT", "SIGTERM"] as const) process.removeListener(s, onStop);
    gl[own] = owned;
  }
}
