import "./home-guard.ts";
// An older Hub stops when a newer one changed its store (server/serve.ts newerStoreCheck). Prints ok/bad lines, exits 1 on any bad. Throwaway HOME.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-newer-store-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const SERVE = join(import.meta.dir, "../../../packages/control-plane/src/server/serve.ts");
let child: ReturnType<typeof Bun.spawn> | null = null;
try {
  // importing the entry starts a Hub on a free loopback port with an in-memory store; it ends with this process
  delete process.env["LOKI_CONTROL_DB"];
  delete process.env["PORT"];
  const { newerStoreCheck } = await import(SERVE);
  const run = (o: { db?: string; values: (number | "throw")[]; kept?: boolean; installed?: string; leaving?: boolean }): { exits: number[]; said: string[]; armed: boolean } => {
    const exits: number[] = [], said: string[] = [], values = [...o.values];
    const tick = newerStoreCheck({ db: o.db ?? "control.db", newest: 5, read: () => { const v = values.shift(); if (v === "throw" || v === undefined) throw new Error("no read"); return { m: v }; }, kept: o.kept ?? false, running: "1.0.0", installed: () => o.installed ?? "1.0.0", leaving: () => o.leaving ?? false, say: (l: string) => said.push(l), exit: (c: number) => exits.push(c) });
    for (let i = 0; tick && i < o.values.length; i++) tick();
    return { exits, said, armed: !!tick };
  };
  const same = run({ values: [5, 5] });
  check("the same value: nothing is said and the Hub goes on", same.exits.length === 0 && same.said.length === 0);
  const wrapped = run({ values: [5, 6], kept: true, installed: "2.0.0" });
  check("higher, a wrapper and a newer install: one line and exit 75", wrapped.exits.join() === "75" && wrapped.said.length === 1 && wrapped.said[0]!.includes("This older Hub (1.0.0) stops"));
  check("higher, a wrapper and the same install: exit 2", run({ values: [5, 6], kept: true }).exits.join() === "2");
  check("higher without a wrapper: exit 2", run({ values: [5, 6], installed: "2.0.0" }).exits.join() === "2");
  const failed = run({ values: [5, "throw"], installed: "2.0.0" });
  check("a read that throws is no finding", failed.exits.length === 0 && failed.said.length === 0);
  check("a first read already higher than this version's newest migration stops the Hub", run({ values: [6] }).exits.join() === "2");
  check("a change is found after a read that failed", run({ values: ["throw", 6] }).exits.join() === "2");
  check(":memory: is never checked", !run({ db: ":memory:", values: [5, 6] }).armed);
  const going = run({ values: [5, 6], leaving: true });
  check("a Hub already leaving says nothing more", going.exits.length === 0 && going.said.length === 0);

  // the wiring: a real Hub on a file, whose store a newer version then changes
  const db = join(root, "control.db");
  const hub = (child = Bun.spawn(["bun", SERVE], { env: { ...process.env, LOKI_CONTROL_DB: db, PORT: "0", LOKI_CONTROL_DB_CHECK_MS: "100" }, stdout: "pipe", stderr: "pipe" }));
  const out = hub.stdout.getReader();
  for (let text = ""; !text.includes("listening on"); ) { const { value, done } = await out.read(); if (done) break; text += new TextDecoder().decode(value); }
  const w = new Database(db);
  w.run("pragma busy_timeout = 5000");
  w.query("insert into __drizzle_migrations (hash, created_at) select 'newer', max(created_at) + 1 from __drizzle_migrations").run();
  w.close();
  const code = await Promise.race([hub.exited, Bun.sleep(10_000).then(() => "still running")]);
  check("a running Hub stops with exit 2 and says why", code === 2 && (await new Response(hub.stderr).text()).includes("a newer version of Loki changed this Hub's data"));
} catch (e) {
  // the Hub imported above keeps the process alive and only logs an uncaught error: a throw must still end the driver
  check(`the driver threw: ${(e as Error).message}`, false);
} finally {
  child?.kill();
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
