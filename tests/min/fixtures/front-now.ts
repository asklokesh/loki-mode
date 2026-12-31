import "./home-guard.ts";
// The front door (front/): which sentences read the runs, and the next step `loki` offers for a stopped run nothing can go on with. New file: no fixture
// owns front/. Prints ok/bad lines, exits 1 on any bad. Throwaway HOME.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "front-now-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean, got?: unknown): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : ` ${JSON.stringify(got)}`}`); if (!ok) bad++; };
try {
  const { asksRuns } = await import("../../../loki-ts/src/front/index.ts");
  const { nowIn } = await import("../../../loki-ts/src/front/now.ts");
  for (const words of ["would you resume", "hey, continue", "just keep going"]) check(`"${words}" reads the runs`, asksRuns(words.split(" ")));
  check("a plain request does not", !asksRuns(["add", "a", "button"]));
  const repo = join(root, "repo"), run = join(repo, ".loki", "runs", "e10-killed");
  mkdirSync(run, { recursive: true });
  spawnSync("git", ["init", "-q", repo]);
  writeFileSync(join(run, "events.jsonl"), `${JSON.stringify({ v: 1, seq: 0, ts: new Date().toISOString(), run: "e10-killed", type: "run.started", stage: null, data: {} })}\n`);
  const now = await nowIn(repo);
  check("a run killed before any stage settled points at its status, not a bare start", now.needs[0]?.next === "loki status e10-killed", now.needs);

  // A question answered on the Hub is not asked again: the next step goes on with the answer.
  const asked = join(root, "asked"), q = join(asked, ".loki", "runs", "e10-asked"), line = (seq: number, type: string, data: object): string => `${JSON.stringify({ v: 1, seq, ts: new Date().toISOString(), run: "e10-asked", type, stage: null, data })}\n`;
  mkdirSync(q, { recursive: true });
  spawnSync("git", ["init", "-q", asked]);
  writeFileSync(join(q, "events.jsonl"), line(0, "run.started", {}) + line(1, "run.completed", { verdict: "SPEC_CONFLICT" }));
  const { sourceId } = await import("../../../packages/control-plane/src/shipper/ship.ts");
  const answers = join(process.env["HOME"]!, ".loki", "control", "answers", sourceId(asked));
  mkdirSync(answers, { recursive: true });
  writeFileSync(join(answers, "e10-asked.answer.txt"), "keep the old name\n");
  const after = await nowIn(asked);
  check("an answer given on the Hub is not asked for again", after.needs[0]?.next === "loki answer e10-asked" && /You answered/.test(after.needs[0].say), after.needs);

  // Every checkout Loki recorded is listed, registered or not.
  const { repoRecord } = await import("../../../loki-ts/src/util/repo_record.ts");
  const { collectRuns } = await import("../../../loki-ts/src/commands/run_status.ts");
  repoRecord(asked);
  check("loki runs lists a run of a folder nobody registered", collectRuns(process.env, Date.now()).some((r) => r.id === "e10-asked"));

  // What waits on the Hub is said by bare loki; a Hub that does not answer is unknown, never "nothing".
  const { nowScreen } = await import("../../../loki-ts/src/front/now.ts");
  const clean = join(root, "clean");
  spawnSync("git", ["init", "-q", clean]);
  const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ queue: [{ title: "Put the batch live", repo: "acme/api" }], total: 1, can: { answer: true } }) });
  const up = await nowScreen(clean, null, { ...process.env, LOKI_CONTROL: "1", LOKI_CONTROL_URL: `http://127.0.0.1:${hub.port}` }); // the suite turns the Hub off (lib.sh)
  check("a decision that waits only on the Hub is on the screen, with its page", up.includes("Put the batch live") && up.includes("#needs/answer") && !up.includes("Nothing needs you"), up);
  await hub.stop(true);
  const down = await nowScreen(clean, null, { ...process.env, LOKI_CONTROL: "1", LOKI_CONTROL_URL: "http://127.0.0.1:9" });
  check("a Hub that does not answer is unknown", down.includes("unknown") && !down.includes("Nothing needs you."), down);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
