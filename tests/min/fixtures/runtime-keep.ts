import "./home-guard.ts";
// Fixture for the 13.4.0 keep lane: full flush, torn-tail repair, parent watch and Slack dedup confirm. Usage: bun runtime-keep.ts <repo root>
// New file: no fixture owns these. Uses its own HOME and temp folder; no network, no model.
import { appendFileSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "keep-fx-"));
process.env["HOME"] = tmp;
let bad = 0;
const check = (name: string, ok: boolean, why = ""): void => { if (!ok) bad++; console.log(`${ok ? "ok" : "bad"} ${name}${ok || !why ? "" : ": " + why}`); };
const src = (p: string): string => join(root, "loki-ts", "src", p);

try {
  const { fullFlush } = await import(src("util/full_flush.ts"));
  const f = join(tmp, "flush.txt");
  writeFileSync(f, "x");
  const fd = openSync(f, "a");
  const r = fullFlush(fd);
  closeSync(fd);
  check("fullFlush answers full or fsync", r === "full" || r === "fsync", String(r));
  check("fullFlush on a closed fd does not throw", (() => { try { fullFlush(99999); return true; } catch { return false; } })());

  const { EventLog, repairTornTail, readEvents, FLUSH_TYPES } = await import(src("engine10/events.ts"));
  const { resumePoint } = await import(src("util/run_outputs.ts"));
  check("FLUSH_TYPES holds act.intent", FLUSH_TYPES.has("act.intent") && !FLUSH_TYPES.has("cost"));
  const log = join(tmp, "events.jsonl");
  const a = new EventLog(log, "e10-keep");
  a.append("run.started", null, { task: "t" });
  a.append("stage.completed", "intake", { base_sha: "abc" });
  appendFileSync(log, '{"v":1,"seq":2,"ts":"2026');
  check("repairTornTail cuts a half line", repairTornTail(log) === true && readFileSync(log, "utf8").endsWith("\n"));
  check("repairTornTail on a whole log is false", repairTornTail(log) === false);
  appendFileSync(log, '{"v":1,"seq":2,"ts":"2026');
  const b = new EventLog(log, "e10-keep");
  check("EventLog constructor repairs a torn tail", readFileSync(log, "utf8").endsWith("\n") && readEvents(log).length === 2 && b.path === log);
  appendFileSync(log, '{"v":1,"seq":2,"ts":"2026');
  repairTornTail(log);
  const rp = resumePoint(readEvents(log), readFileSync(log, "utf8"));
  check("resumePoint accepts the repaired raw log", rp.ok === true, JSON.stringify(rp));
  appendFileSync(log, "this is not json\n");
  const rg = resumePoint(readEvents(log), readFileSync(log, "utf8"));
  check("a complete garbage line is still refused", rg.ok === false);

  const { watchParent } = await import(src("util/run_control.ts"));
  let alive = true, gone = 0;
  const stop = watchParent(() => { gone++; }, 10, () => alive);
  await new Promise((r2) => setTimeout(r2, 40));
  check("watchParent is quiet while the parent lives", gone === 0);
  alive = false;
  await new Promise((r2) => setTimeout(r2, 60));
  check("watchParent calls onGone once when the parent is gone", gone === 1);
  stop();
  const kid = join(tmp, "kid.ts"), starter = join(tmp, "starter.ts");
  // The grandchild reports its own shutdown and has a separate hard deadline.
  // Never signal a PID parsed from stdout, even during cleanup.
  const stopped = join(tmp, "stopped");
  writeFileSync(kid, `
    import { writeFileSync } from "node:fs";
    setTimeout(() => process.exit(124), 5000);
    const { endWithStarter } = await import(${JSON.stringify(src("util/run_control.ts"))});
    process.once("SIGTERM", () => { writeFileSync(${JSON.stringify(stopped)}, String(process.pid)); process.exit(0); });
    endWithStarter(process.env, 50);
    console.log(process.pid);
  `);
  writeFileSync(starter, `Bun.spawn([process.execPath, ${JSON.stringify(kid)}], { stdout: "inherit", env: { ...process.env, LOKI_E10_END_WITH: String(process.pid) } }); setTimeout(() => process.exit(124), 8000);`);
  const first = Bun.spawn([process.execPath, starter], { stdout: "pipe" });
  const childStopped = (): string => { try { return readFileSync(stopped, "utf8"); } catch { return ""; } };
  let kidPid = "", before = false;
  try {
    kidPid = new TextDecoder().decode((await first.stdout.getReader().read()).value).trim();
    await Bun.sleep(200);
    before = /^[1-9][0-9]*$/.test(kidPid) && Number(kidPid) > 1 && first.exitCode === null && first.signalCode === null && !childStopped();
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill("SIGKILL");
    await first.exited;
  }
  for (let i = 0; i < 40 && !childStopped(); i++) await Bun.sleep(50);
  check("a run that ends with its starter lives while it does and stops after a hard kill of it",
    before && first.signalCode === "SIGKILL" && childStopped() === kidPid);

  const s = await import(src("contrib/slack_inbound.ts"));
  const dd = join(tmp, "dedup");
  const st = s.newInboundState(dd);
  check("firstSeen without persist is first", s.firstSeen(st, "Ev1", false) === true);
  check("nothing is in the dedup file before confirm", (() => { try { return !readFileSync(dd, "utf8").includes("Ev1"); } catch { return true; } })());
  s.confirmSeen(st, "Ev1");
  check("confirmSeen writes the id", readFileSync(dd, "utf8").includes("Ev1"));
  check("a repeat is not first", s.firstSeen(st, "Ev1", false) === false);
  s.firstSeen(st, "Ev2", false);
  s.forgetSeen(st, "Ev2");
  check("forgetSeen makes the id new again", s.firstSeen(st, "Ev2", false) === true);
  // one thread mention arrives as app_mention and message: two event ids, one ts
  for (const order of [["app_mention", "message"], ["message", "app_mention"]]) {
    const ts = s.newInboundState();
    ts.threads.set(s.threadKey("C1", "1.0"), { runId: "e10-a", task: "t", state: "blocked", question: "q" });
    let starts = 0, steers = 0, posts = 0;
    const deps = { allowed: () => new Set(["*"]), post: async () => { posts++; }, steer: async () => { steers++; return "steered"; },
      startRun: async () => { starts++; return { runId: "e10-b", done: new Promise(() => {}) }; } };
    const bodies: string[] = [];
    for (const [i, type] of order.entries())
      bodies.push((await s.handleSlackEvent(ts, deps, { type: "event_callback", event_id: `Ev-${i}`, event: { type, user: "U1", channel: "C1", ts: "2.0", thread_ts: "1.0", text: "<@U012AB3CD> use the blue one" } })).body);
    await Bun.sleep(20);
    check(`a blocked thread acts once on ${order.join(" then ")}`, bodies.join() === "answer,duplicate" && starts === 1 && steers === 0 && posts === 1, JSON.stringify({ bodies, starts, steers, posts }));
  }
  // two launches at once, each run dir showing up after a delay: each call gets its own run
  const launchRepo = join(tmp, "launch");
  mkdirSync(launchRepo, { recursive: true });
  let spawned = 0;
  const spawnLate = () => {
    const n = ++spawned;
    setTimeout(() => mkdirSync(join(launchRepo, ".loki", "runs", `e10-${n}`), { recursive: true }), 150 * n);
    return { pid: n, on: () => {} };
  };
  const launcher = s.spawnRunDeps(launchRepo, {}, "loki-not-run", spawnLate);
  const ids = (await Promise.all([launcher.startRun("first task"), launcher.startRun("second task")])).map((h: { runId: string }) => h.runId);
  check("two concurrent startRun calls get their own run ids", ids.join() === "e10-1,e10-2", ids.join());
  const allowFile = join(tmp, "allowed-users");
  writeFileSync(allowFile, "U1 U2\n");
  let warned = "";
  const realErr = process.stderr.write;
  process.stderr.write = ((chunk: string) => { warned += chunk; return true; }) as typeof process.stderr.write;
  let served = -1;
  try {
    served = await s.runSlackCli(["serve"], { SLACK_BOT_TOKEN: "not-a-token", SLACK_SIGNING_SECRET: "not-a-secret", LOKI_SLACK_ALLOWED_USERS_FILE: allowFile }, { serve: () => ({ port: 1 }), wait: false });
  } finally { process.stderr.write = realErr; }
  check("slack serve with only an allow file does not warn that every mention is rejected", served === 0 && !warned.includes("every mention is rejected"), `${served} ${warned}`);
  mkdirSync(join(tmp, "x"), { recursive: true });
  // what a model writes, as the chat system shows it (toMrkdwn). Plant: escaped() returning its text unchanged.
  const md = (name: string, text: string, want: string): void => { const got = s.toMrkdwn(text); check(`chat marks: ${name}`, got === want, JSON.stringify(got)); };
  md("a link", "see [#115](https://example.com/a?b=1&c=2) now", "see <https://example.com/a?b=1&amp;c=2|#115> now");
  md("a link in bold", "**[a|b](https://example.com/x_(y))**", "*<https://example.com/x_(y)|a b>*");
  md("a link that is not a web address", "[here](javascript:alert) and [page](#work/1)", "here and page");
  md("bold and a heading", "## The **state** ##\n**two** done", "*The state*\n*two* done");
  md("a table", "| Repo | State |\n|---|:--:|\n| **a/b** | [#1](https://example.com/1) |\n| c | x \\| y | z |\nafter", "*a/b* <https://example.com/1|#1>\n*c* x | y, z\nafter");
  md("escaping", "a < b & c > d &lt;", "a &lt; b &amp; c &gt; d &amp;lt;");
  md("code is left as it is", "`**x** <y>`\n```ts\n**a** [b](https://example.com)\n```", "`**x** &lt;y&gt;`\n```\n**a** [b](https://example.com)\n```");
  for (const t of ["<!channel>", "<!here|x>", "<@U012AB3CD>", "<#C012AB3CD>", "[x](<!channel>)", "[<!channel>](https://example.com)", "**<!everyone>**", "# <@U012AB3CD>", "| <!here> |\n|---|\n| <@U012AB3CD> |", "`<!channel>`", "<https://example.com|<!here>"])
    check(`chat marks: no mention from ${JSON.stringify(t)}`, !/<[!@#]/.test(s.toMrkdwn(t)), s.toMrkdwn(t));
  // marks a person's message carries into a task. Plant: parseMention stripping user marks only.
  for (const [text, want] of [["<@U012AB3CD> <!here> <#C012AB3CD|dev> <!subteam^S1|@team> fix acme/api#12", "fix acme/api#12"], ["<!channel>", null], ["<#C1> <!here|here>", null], ["see <https://example.com/a|the page> <!everyone>", "see https://example.com/a"], ["a &lt;!here&gt; b", "a <!here> b"]] as const)
    check(`chat task: ${JSON.stringify(text)}`, s.parseMention(text) === want, JSON.stringify(s.parseMention(text)));
  const steps = s.slackChat.steps("socket").join(" ");
  check("the setup steps name what the chat system's pages show", ["Paste a manifest", "Continue", "Install App", "Add Scope", "connections:write", "OAuth Tokens", "/invite @Loki"].every((w) => steps.includes(w)) && !steps.includes("From a manifest"));
} catch (e) {
  bad++;
  console.log(`bad fixture crashed: ${(e as Error).message}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
