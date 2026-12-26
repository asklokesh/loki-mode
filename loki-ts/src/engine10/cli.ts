// Loki 10 engine subcommand router (ENGINE.md section 11, slice E-12). Reached only through `loki-ts/src/cli.ts` case "engine10", which bin/loki selects. Every target module is loaded lazily, and no sibling module (types.ts included) is imported statically, so this file works before its siblings exist: a missing module prints "loki: <module> not built yet" and exits 2. Module contract: each target exports `main(args: string[])` returning an exit code (or void for 0); stages/deep.ts exports `deepWorker` instead.
export interface Route {
  module: string; // path relative to this directory
  fn: string; // exported function name
  args: string[];
}
export const TABLE: Record<string, { module: string; fn: string }> = { // exported for tests/min/cli-entrypoints.sh ROUTE TABLE (#328): every route resolves to a real export
  status: { module: "status.ts", fn: "main" },
  verify: { module: "verify_cmd.ts", fn: "main" },
  keys: { module: "keys_cmd.ts", fn: "main" },
  "export-sarif": { module: "../commands/export_sarif.ts", fn: "main" },
  modernize: { module: "../transform/cli.ts", fn: "main" },
  plan: { module: "plan_cmd.ts", fn: "main" },
  resume: { module: "supervisor.ts", fn: "resumeMain" },
  // Hidden subcommands spawned by the supervisor.
  worker: { module: "worker.ts", fn: "main" },
  session: { module: "session.ts", fn: "main" },
  "box-session": { module: "../runner/box/session_box.ts", fn: "boxSessionMain" },
  "deep-worker": { module: "stages/deep.ts", fn: "deepWorker" },
  "deep-post": { module: "stages/deep.ts", fn: "deepPost" },
};
export const USAGE = `Usage:
  loki "<task>"                   run the engine on a free-text task
  loki <issue-url|owner/repo#N>   run on an issue
  loki status [run-id]            latest run by default
  loki verify [--pubkey <file>] [run-id|receipt.json]  check receipt hashes and signature
  loki keys export                print the receipt-signing public key (JWK + kid)
  loki export --sarif [run-id]    write .loki/runs/<id>/findings.sarif (SARIF 2.1.0)
  loki modernize <repo> --to "<target>"  move a system in slices proven equal to the old one
  loki plan <task> --spec         write the acceptance criteria to .loki/specs/<slug>.md for you to edit
  loki start --spec <file>        run against an edited spec as the authoritative intent (receipt records its sha256)
Flags: --spec <file>, --deep, --provider <name>, --no-pr, --seal-existing <patch> (seal changes already made, no implement session), --max-cost <usd> (per-run cap; default none, with an API key or on a subscription; env LOKI_BUDGET_LIMIT or loki.yaml budgets.per_run set it)
`;
// The options of a run: the args before `--` (after it is task text, #759).
const optsOf = (args: readonly string[]): readonly string[] => { const k = args.indexOf("--"); return k < 0 ? args : args.slice(0, k); };
const asksHelp = (args: readonly string[]): boolean => optsOf(args).some((a) => a === "--help" || a === "-h");
// Returns null for an empty or help invocation.
export function route(args: string[]): Route | null {
  const [first, ...rest] = args;
  if (first === undefined || first === "" || first === "--help" || first === "-h") return null;
  const hit = TABLE[first];
  if (hit) return { ...hit, args: rest };
  // Anything else is a run: a task, an issue ref, or flags plus either.
  return { module: "supervisor.ts", fn: "main", args };
}
export type Loader = (specifier: string) => Promise<Record<string, unknown>>;
// A non-literal specifier keeps `bun build` from trying to bundle modules that do not exist yet. Production already switched to literal imports (registry.ts, E-32).
const defaultLoader: Loader = (spec) => import(spec);
function isMissing(err: unknown, spec: string): boolean {
  const e = err as { code?: string; message?: string } | null;
  const msg = String(e?.message ?? "");
  const notFound =
    e?.code === "ERR_MODULE_NOT_FOUND" ||
    e?.code === "MODULE_NOT_FOUND" ||
    /Cannot find module|Module not found/i.test(msg);
  // Only the target itself counts: Bun names the specifier ("./status.ts"), while a missing import inside it names that import plus the importer's absolute path, which never contains "./<module>".
  return notFound && msg.includes(spec);
}
export async function runEngine10(args: string[], load: Loader = defaultLoader): Promise<number> {
  const r = route(args);
  if (!r) {
    const help = args[0] === "--help" || args[0] === "-h";
    (help ? process.stdout : process.stderr).write(USAGE);
    return help ? 0 : 2;
  }
  if (r.module === "supervisor.ts" && process.stderr.isTTY && !asksHelp(r.args)) {
    const { registryLoader } = await import("./registry.ts");
    const fc = (await registryLoader("./forecast.ts").catch(() => null)) as { printForecast: (d: string, r: unknown, w: (s: string) => void) => Promise<void> } | null;
    const { defaultUsageReading } = await import("../commands/queue.ts");
    await fc?.printForecast(process.env["LOKI_DIR"] ?? `${process.cwd()}/.loki`, defaultUsageReading, (s) => void process.stderr.write(s));
  }
  const spec = `./${r.module}`;
  let mod: Record<string, unknown>;
  try {
    mod = await load(spec);
  } catch (err) {
    if (!isMissing(err, spec)) throw err;
    process.stderr.write(`loki: ${r.module} not built yet\n`);
    return 2;
  }
  const fn = mod[r.fn];
  if (typeof fn !== "function") {
    process.stderr.write(`loki: ${r.module} does not export ${r.fn}\n`);
    return 2;
  }
  const startedMs = Date.now();
  const follow = r.module === "supervisor.ts" && !asksHelp(r.args) ? (await import("../commands/issues_watch.ts")).followStart(r.args) : null; // a person's start goes on following the pull request it opens
  const code = await (fn as (a: string[]) => unknown)(follow?.args ?? r.args);
  const rc = typeof code === "number" ? code : 0;
  if (r.module === "supervisor.ts" && !asksHelp(r.args)) await (await import("../util/funnel.ts")).funnelAfterRun(rc, process.cwd(), startedMs, optsOf(r.args)); // TEN-UX-03, AN-05
  await follow?.after(rc);
  return rc;
}
