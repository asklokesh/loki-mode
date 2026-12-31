import "./home-guard.ts";
// Bug fixes on the Knowledge tab: GET /v1/learning carries misses from missRows (loki-ts/src/commands/review_misses.ts), through the route's seam
// learningIo, on a Hub with a store of its own. No checkout leaves misses out, an error becomes say, a viewer gets the rows.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME. Usage: bun --no-env-file hub-misses.ts
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-misses-")));
process.env["HOME"] = join(root, "home");
process.env["LOKI_WORKSPACE_FILE"] = join(root, "workspace.json");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
try {
  const cp = join(import.meta.dirname, "../../../packages/control-plane/src");
  const { createApp } = await import(join(cp, "server/app.ts"));
  const { learningIo } = await import(join(cp, "server/routes/improve.ts"));
  const ten = await import(join(cp, "db/tenancy.ts"));
  const row = { fix: "a".repeat(40), change: "b".repeat(40), case_id: "tb-1", confirmed: false, run_id: null, pr_url: null, verdict: null, checks: [], say: "no record" };
  let answer: () => Promise<unknown> = async () => ({ rows: [row], complete: false });
  Object.assign(learningIo, {
    loopView: async () => ({ candidates: [] }), aloneState: async () => ({ kinds: [] }), cardParts: async () => null,
    missRows: async () => answer(),
  });

  const repo = join(root, "api");
  spawnSync("git", ["init", "-q", repo]);
  spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/api.git"]);
  const owner = "hub-misses-owner";
  const hub = createApp({ dbPath: join(root, "control.db"), repoDir: root, answerDir: join(root, "answers"), loopbackOnly: false, token: owner, tenancy: true, owner: "owner" });
  ten.createOrg(hub.db, { id: "acme" }); ten.addProjectRepos(hub.db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
  hub.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run("s-api", repo, "api", new Date().toISOString());
  ten.createUser(hub.db, { id: "vi" }); ten.setMembership(hub.db, { orgId: "acme", userId: "vi", role: "viewer" });
  const viewer = ten.createToken(hub.db, { orgId: "acme", name: "t-vi", userId: "vi" }).token as string;
  const get = async (name: string, token: string): Promise<{ status: number; json: any }> => {
    const r = await hub.app.request(`/v1/learning?repo=${name}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json() };
  };

  const none = await get("acme/web", owner);
  check("no checkout: the answer has no misses", none.status === 200 && none.json.local === false && !("misses" in none.json));
  const seen = await get("acme/api", viewer);
  check("a viewer gets the rows", seen.status === 200 && seen.json.can_act === false && seen.json.misses?.rows?.[0]?.fix === row.fix && seen.json.misses.complete === false);
  answer = async () => ({ error: "no history here" });
  const said = await get("acme/api", owner);
  check("an error becomes say", said.status === 200 && String(said.json.misses?.say).includes("no history here") && !("rows" in said.json.misses));
  answer = async () => { throw new Error("git stopped"); };
  const thrown = await get("acme/api", owner);
  check("a throw becomes say", thrown.status === 200 && String(thrown.json.misses?.say).includes("git stopped"));
  hub.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
