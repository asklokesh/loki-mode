// loki start --deploy / --workspace, the front end (loki-ts/src/ship/front.ts): the order of the steps, what each step may hold in its environment, and
// that the start command no longer hands these flags to bash. Fake steps record what they were given; nothing is run. Prints PASS: or FAIL: lines.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [ROOT] = process.argv.slice(2) as [string];
const { runFront, parseFront, hasFrontFlag, workspaceBrief } = await import(join(ROOT, "loki-ts/src/ship/front.ts"));
const { providerEnv, releaseHeldCredentials } = await import(join(ROOT, "loki-ts/src/ship/credentials.ts"));
const start = await import(join(ROOT, "loki-ts/src/commands/start.ts"));
const chk = (desc: string, cond: boolean, detail: unknown = ""): void => { console.log(`${cond ? "PASS" : "FAIL"}: ${desc}${cond ? "" : ` (${JSON.stringify(detail)})`}`); };

const tmp = mkdtempSync(join(tmpdir(), "loki-ship-front-"));
const quiet = async <T>(fn: () => Promise<T>): Promise<{ v: T; err: string }> => {
  const w = process.stderr.write.bind(process.stderr), o = process.stdout.write.bind(process.stdout);
  let err = "";
  (process.stderr as unknown as { write: unknown }).write = (s: string): boolean => { err += s; return true; };
  (process.stdout as unknown as { write: unknown }).write = (): boolean => true;
  try { return { v: await fn(), err }; } finally { (process.stderr as unknown as { write: unknown }).write = w; (process.stdout as unknown as { write: unknown }).write = o; }
};
const mkEnv = (): NodeJS.ProcessEnv => ({ PATH: "/usr/bin", HOME: "/h", VERCEL_TOKEN: "vt-secret", FLY_API_TOKEN: "ft-secret", NETLIFY_AUTH_TOKEN: "nt-secret", WRANGLER_API_TOKEN: "wt-secret", LOKI_PROVIDER: "claude" });
const TOKENS = ["vt-secret", "ft-secret", "nt-secret", "wt-secret"];
const holds = (env: NodeJS.ProcessEnv | undefined): boolean => env !== undefined && Object.values(env).some((v) => TOKENS.includes(String(v)));

interface Calls { preview: string[][]; build: Array<{ rest: string[]; env: NodeJS.ProcessEnv }>; deploy: Array<{ args: string[]; env: NodeJS.ProcessEnv }>; ws: Array<[string, string]>; publish: number }
const mk = (o: { previewRc?: number; buildRc?: number; wsRc?: number; deployRc?: number | number[]; worktrees?: Record<string, string>; ordered?: string[] } = {}): { calls: Calls; deps: Parameters<typeof runFront>[1] } => {
  const calls: Calls = { preview: [], build: [], deploy: [], ws: [], publish: 0 };
  let di = 0;
  return { calls, deps: {
    build: async (rest: string[], env: NodeJS.ProcessEnv) => { calls.build.push({ rest, env: { ...env } }); return o.buildRc ?? 0; },
    workspace: async (name: string, brief: string) => { calls.ws.push([name, brief]); return { rc: o.wsRc ?? 0, worktrees: o.worktrees ?? {}, ordered: o.ordered ?? [] }; },
    deploy: async (args: string[]) => { calls.deploy.push({ args, env: providerEnv({ PATH: "/usr/bin" }) }); const r = o.deployRc; return Array.isArray(r) ? (r[di++] ?? 0) : (r ?? 0); },
    preview: async (args: string[]) => { calls.preview.push(args); return { rc: o.previewRc ?? 0, url: "https://x.example" }; },
    publish: async () => { calls.publish++; return 0; },
  } };
};

// the build and its check sessions hold no deploy credential; the deploy step does
{
  releaseHeldCredentials();
  const env = mkEnv(), { calls, deps } = mk();
  const { v } = await quiet(() => runFront(["--deploy", "fix the bug", "--health-url", "https://x.test/h"], deps, env));
  chk("start --deploy: the build runs first with no deploy credential in its environment", calls.build.length === 1 && !holds(calls.build[0]!.env) && calls.build[0]!.rest.join(" ") === "fix the bug", calls.build);
  chk("start --deploy: the process environment holds none either, so nothing the build starts inherits one", !holds(env), Object.keys(env));
  chk("start --deploy: the deploy step runs after the build with the credentials, only there", v === 0 && calls.deploy.length === 1 && TOKENS.every((t) => Object.values(calls.deploy[0]!.env).includes(t)), calls.deploy.map((d) => Object.keys(d.env)));
  chk("start --deploy: the deploy gets --execute and the health flag", calls.deploy[0]!.args.join(" ") === "--execute --health-url https://x.test/h", calls.deploy[0]!.args);
  chk("start --deploy: the front-end flags are not passed to the build", !calls.build[0]!.rest.some((a: string) => a.startsWith("--health") || a === "--deploy"), calls.build[0]!.rest);
}
// a build that fails is not deployed
{
  releaseHeldCredentials();
  const { calls, deps } = mk({ buildRc: 7 });
  const { v, err } = await quiet(() => runFront(["--deploy", "fix"], deps, mkEnv()));
  chk("start --deploy: a build that exits 7 is not deployed and returns 7", v === 7 && calls.deploy.length === 0 && err.includes("start exited 7: not deploying"), [v, err]);
}
// #915: a preview is made of a build that is there but not proven; the run's own exit code stays the answer, and no other deploy runs
for (const [buildRc, made] of [[0, 1], [6, 1], [1, 1], [2, 0], [4, 0], [130, 0]] as const) {
  releaseHeldCredentials();
  const { calls, deps } = mk({ buildRc });
  const { v } = await quiet(() => runFront(["--deploy", "--destination", "preview", "an app"], deps, mkEnv()));
  chk(`start --deploy --destination preview after a build that exits ${buildRc}: ${made ? "a preview is made" : "nothing is made"} and the start exits ${buildRc}`, v === buildRc && calls.preview.length === made && calls.deploy.length === 0, [v, calls.preview, calls.deploy]);
}
{
  releaseHeldCredentials();
  const { calls, deps } = mk({ buildRc: 6 });
  const { v } = await quiet(() => runFront(["--deploy", "--destination", "production", "an app"], deps, mkEnv()));
  chk("start --deploy --destination production after a build that exits 6 deploys nothing", v === 6 && calls.preview.length === 0 && calls.deploy.length === 0, [v, calls]);
}
// --github runs after a good deploy only
{
  releaseHeldCredentials();
  const a = mk({ deployRc: 0 });
  await quiet(() => runFront(["--deploy", "--github", "fix"], a.deps, mkEnv()));
  releaseHeldCredentials();
  const b = mk({ deployRc: 4 });
  const { v } = await quiet(() => runFront(["--deploy", "--github", "fix"], b.deps, mkEnv()));
  chk("start --deploy --github: publish runs after a deploy that exited 0 and not after one that exited 4", a.calls.publish === 1 && b.calls.publish === 0 && v === 4, [a.calls.publish, b.calls.publish, v]);
}
// --workspace and --deploy in one run
{
  releaseHeldCredentials();
  const next = (n: string): string => { const d = join(tmp, n); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "package.json"), '{"dependencies":{"next":"14"}}'); return d; };
  const plain = join(tmp, "docs"); mkdirSync(plain, { recursive: true });
  const wt = { "acme/api": next("api"), "acme/docs": plain, "acme/web": next("web") };
  const ordered = ["acme/api", "acme/docs", "acme/web"];
  const { calls, deps } = mk({ worktrees: wt, ordered });
  const { v } = await quiet(() => runFront(["--workspace", "shop", "--deploy", "rename customer id", "--destination", "staging"], deps, mkEnv()));
  chk("--workspace with --deploy: the workspace runs for the brief, no separate build", v === 0 && calls.ws.length === 1 && calls.ws[0]!.join("|") === "shop|rename customer id" && calls.build.length === 0, [calls.ws, calls.build.length]);
  chk("--workspace with --deploy: each repo with a deployable project is deployed from its own worktree, in order; the others are not", calls.deploy.length === 2 && calls.deploy[0]!.args.join(" ").endsWith(`--dir ${wt["acme/api"]}`) && calls.deploy[1]!.args.join(" ").endsWith(`--dir ${wt["acme/web"]}`) && calls.deploy[0]!.args.includes("staging"), calls.deploy.map((d) => d.args));
  releaseHeldCredentials();
  const f = mk({ wsRc: 1, worktrees: wt, ordered });
  const r1 = await quiet(() => runFront(["--workspace", "shop", "--deploy", "x"], f.deps, mkEnv()));
  chk("--workspace with --deploy: a workspace run that exits 1 deploys nothing", r1.v === 1 && f.calls.deploy.length === 0 && r1.err.includes("not deploying"), [r1.v, r1.err]);
  releaseHeldCredentials();
  const g = mk({ worktrees: wt, ordered, deployRc: [6, 0] });
  const r2 = await quiet(() => runFront(["--workspace", "shop", "--deploy", "x"], g.deps, mkEnv()));
  chk("--workspace with --deploy: a repo whose deploy fails stops the rest and returns its code", r2.v === 6 && g.calls.deploy.length === 1, [r2.v, g.calls.deploy.length]);
  releaseHeldCredentials();
  const h = mk({ worktrees: { "acme/docs": plain }, ordered: ["acme/docs"] });
  const r3 = await quiet(() => runFront(["--workspace", "shop", "--deploy", "x"], h.deps, mkEnv()));
  chk("--workspace with --deploy: no repo with a deployable project is a refusal, not a silent success", r3.v === 1 && r3.err.includes("nothing was deployed"), [r3.v, r3.err]);
}
// workspace alone, and the refusals
{
  releaseHeldCredentials();
  const { calls, deps } = mk({ wsRc: 3 });
  const { v } = await quiet(() => runFront(["--workspace=shop", "--brief", "do it", "--max-cost", "5"], deps, mkEnv()));
  chk("--workspace NAME: the runner's exit code is returned and the brief is the --brief value", v === 3 && calls.ws[0]!.join("|") === "shop|do it" && calls.deploy.length === 0, [v, calls.ws]);
  const e1 = await quiet(() => runFront(["--workspace", "shop"], mk().deps, mkEnv()));
  chk("--workspace NAME without a brief exits 2", e1.v === 2 && e1.err.includes("needs a brief or an issue ref"), [e1.v, e1.err]);
  const e2 = await quiet(() => runFront(["--health-url", "https://x.test", "fix"], mk().deps, mkEnv()));
  chk("a deploy flag without --deploy exits 2", e2.v === 2 && e2.err.includes("apply only with --deploy"), [e2.v, e2.err]);
  const e3 = await quiet(() => runFront(["--deploy", "--destination", "--canary", "fix"], mk().deps, mkEnv()));
  chk("a flag value that starts with a dash exits 2", e3.v === 2 && e3.err.includes("--destination requires"), [e3.v, e3.err]);
  const e4 = await quiet(() => runFront(["--deploy", "--auto-rollback", "fix"], mk().deps, mkEnv()));
  chk("--auto-rollback without --health-url exits 2", e4.v === 2 && e4.err.includes("requires --health-url"), [e4.v, e4.err]);
}
chk("parseFront: --env-file and --github belong to the deploy only when --deploy is on the line", (parseFront(["--env-file", "a.yaml", "x"]) as { rest: string[] }).rest.join(" ") === "--env-file a.yaml x" && (parseFront(["--deploy", "--env-file", "e", "x"]) as { envFile: string }).envFile === "e");
chk("hasFrontFlag matches --deploy, --workspace and the deploy companions, not a plain start", hasFrontFlag(["--deploy"]) && hasFrontFlag(["--workspace=a"]) && hasFrontFlag(["--domain", "x.example.com"]) && !hasFrontFlag(["fix", "--no-pr", "--env-file", "x"]));
chk("workspaceBrief skips value-flag values and rejects an unknown flag", (workspaceBrief(["--provider", "claude", "fix it", "-y"]) as string[]).join("|") === "fix it" && "error" in (workspaceBrief(["--bogus"]) as object));
chk("the start command no longer has a bash-only route: isBashOnlyStart, textifyBashArgs and scopedStartEnv are gone", !("isBashOnlyStart" in start) && !("textifyBashArgs" in start) && !("scopedStartEnv" in start), Object.keys(start).filter((k) => /Bash|scoped/i.test(k)));
chk("start still checks the deploy flags before the build (deployFlagError)", typeof start.deployFlagError === "function" && String(start.deployFlagError(["--deploy", "--health-url", "nope"])).includes("--health-url must be an http or https URL"), start.deployFlagError(["--deploy", "--health-url", "nope"]));
rmSync(tmp, { recursive: true, force: true });
