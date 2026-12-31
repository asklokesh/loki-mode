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
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
