import "./home-guard.ts";
// The shipper's 300 ms loop against a stand-in Hub (a fetch function), and one pass each against a redirect (a loopback server) and an unreadable log.
// New file: no fixture drives startShipLoop. Run: bun --no-env-file tests/min/fixtures/control-ship.ts <empty dir>
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const CP = resolve(import.meta.dir, "../../../packages/control-plane/src");
const { shipRun, startShipLoop } = await import(join(CP, "shipper/ship.ts"));
const T = process.argv[2]!, sleep = (ms: number): Promise<unknown> => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (good: boolean, name: string): void => { console.log(`${good ? "ok" : "FAIL"} ${name}`); if (!good) failed++; };
const line = (seq: number): string => JSON.stringify({ v: 1, run: "e10-ship", seq, ts: "2026-01-01T00:00:00.000Z", type: "stage.started", stage: "implement", data: {} }) + "\n";
async function until(f: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (f()) return true;
  return f();
}

const runDir = join(T, "run"), log = join(runDir, "events.jsonl");
mkdirSync(runDir, { recursive: true });
appendFileSync(log, line(1) + line(2));
let down = true, during = "";
const got: number[] = [];
let posts = 0;
const fetchImpl = (async (_u: unknown, init: { body: string }) => {
  posts++;
  if (down) return new Response("", { status: 503 });
  got.push(...(JSON.parse(init.body) as { events: { seq: number }[] }).events.map((e) => e.seq));
  if (during) { appendFileSync(log, during); during = ""; } // lands after the loop read the log
  return new Response("{}", { status: 200 });
}) as unknown as typeof fetch;
startShipLoop({ runDir, url: "http://hub.invalid", source: "0123456789abcdef", fetchImpl });
const keep = setInterval(() => {}, 1000); // the loop's own timer is unref'd

await until(() => posts > 0, 2000);
down = false; // Hub back, no new line
check(await until(() => got.join() === "1,2", 5000), "Hub down then up with no new line still delivers the last lines");

rmSync(join(runDir, "ship.json")); // a pass that reads the log again would now send everything again
const before = posts;
await sleep(1000);
check(posts === before, "nothing new: the log is not read again");

during = line(4);
appendFileSync(log, line(3));
check(await until(() => got.includes(4), 3000), "an append made after the read is sent by the next tick");
// Plant: ship.ts without the redirected check: the sign-in page's 200 counts the events as sent and they never reach the Hub.
const moved = join(T, "moved");
mkdirSync(moved, { recursive: true });
appendFileSync(join(moved, "events.jsonl"), line(1));
const login = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new URL(r.url).pathname === "/login" ? new Response("<html>sign in</html>") : new Response(null, { status: 302, headers: { location: "/login" } }) });
const bounced = await shipRun({ runDir: moved, url: `http://127.0.0.1:${login.port}`, source: "0123456789abcdef" });
check(!bounced.ok && bounced.acked_seq === -1, "a redirect to a sign-in page is not counted as sent");
login.stop(true);

// Plant: ship.ts reading the log outside its try: one log that cannot be read throws and ends a backfill of every later run.
const odd = join(T, "odd");
mkdirSync(join(odd, "events.jsonl"), { recursive: true });
const unread = await shipRun({ runDir: odd, url: "http://hub.invalid", source: "0123456789abcdef", fetchImpl }).catch(() => null);
check(unread?.ok === false, "a log that cannot be read is a failed pass, not a throw");
clearInterval(keep);
process.exit(failed ? 1 : 0);
