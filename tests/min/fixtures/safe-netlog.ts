// Fixture for the netlog lane of 13.3.0: the outside log chain, the summary, the proxy's request line. Prints "ok <leg>" or "bad <leg>: <why>"; exit 1 on any bad.
// No docker and no network: proxy lines are fed in as the proxy prints them. Runs under a throwaway HOME made here.
// Usage: bun safe-netlog.ts   (needs the shared types module another lane owns, so it runs after the merge)
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const home = mkdtempSync(join(tmpdir(), "safe-netlog-"));
process.env["HOME"] = home;
const root = join(import.meta.dir, "..", "..", "..");
const { appendOutside, readOutside, networkSummary, recordSession, outsideLogPath } = await import(join(root, "loki-ts/src/util/outside_log.ts"));
let bad = 0;
const check = (leg: string, ok: boolean, why = ""): void => { console.log(ok ? `ok ${leg}` : `bad ${leg}: ${why}`); if (!ok) bad++; };
const repo = join(home, "repo"), run = "e10-test-run";
const seat = { runId: run, sessionId: "s1", stage: "implement", provider: "claude", role: "builder", agentId: `${run}/s1`, forPerson: "p", repoDir: repo, runDir: null, cwd: repo, box: "container" } as const;
const events: { type: string; data: Record<string, unknown> }[] = [];
const emit = (type: string, data: Record<string, unknown>): void => { events.push({ type, data }); };
try {
  // One repository, two folders: a run's worktree and the person's checkout read one record; a folder with no remote keeps its own.
  const { outsideRoot } = await import(join(root, "loki-ts/src/util/safe_types.ts"));
  const folder = (name: string, remote: string | null): string => { const d = join(home, name); spawnSync("git", ["init", "-q", d]); if (remote) spawnSync("git", ["-C", d, "remote", "add", "origin", remote]); return d; };
  const checkout = folder("checkout", "git@github.com:acme/app.git"), worktree = folder("worktree", "https://github.com/acme/app"), alone = folder("alone", null);
  check("two folders of one repository share the outside record", outsideRoot(checkout) === outsideRoot(worktree) && outsideRoot(alone) !== outsideRoot(checkout));
  // Proxy line format, from the proxy's own source: extract the python and run log_req under python3.
  const sh = readFileSync(join(root, "autonomy/sandbox.sh"), "utf8"), src = /<<'PYEOF'\n([\s\S]*?)\nPYEOF/.exec(sh)![1]!;
  const py = `${src.split("def main():")[0]}\nlog_req("registry.npmjs.org", 443, "CONNECT", True, 1234)\nlog_req("evil.test", 443, "CONNECT", False, 0, "host not in allowlist")\n`;
  const r = spawnSync("python3", ["-I", "-c", py], { encoding: "utf8" });
  const rows = r.stdout.split("\n").filter((l) => l.startsWith("req ")).map((l) => JSON.parse(l.slice(4)));
  check("proxy prints one req line per call", rows.length === 2 && rows[0].host === "registry.npmjs.org" && rows[0].bytes === 1234 && rows[1].ok === false && rows[1].why === "host not in allowlist", r.stderr || JSON.stringify(rows));
  check("proxy line holds no path or header key", rows.every((x: Record<string, unknown>) => Object.keys(x).every((k) => ["ts", "host", "port", "method", "ok", "bytes", "why"].includes(k))), JSON.stringify(rows));

  const requests = rows.map((x: any) => ({ ts: x.ts, host: x.host, port: x.port, method: x.method, allowed: x.ok, bytes: x.bytes, ...(x.why ? { why: x.why } : {}) }));
  requests.push({ ts: requests[0].ts, host: "registry.npmjs.org/secret/path?token=abc", port: 443, method: "CONNECT", allowed: true, bytes: 10 });
  recordSession(seat as never, { exit: "ok", requests, commands: [{ tool: "Bash", what: "curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' https://x", elapsed_s: 1 }], denied: [{ what: ".claude/settings.json", why: "config fence" }] }, emit as never);
  const log = readOutside(repo, run), file = readFileSync(outsideLogPath(repo, run), "utf8");
  check("chain intact after recordSession", log.intact && log.lines.length === 5, `${log.intact} ${log.lines.length}`);
  check("no path or header in the log", !file.includes("/secret/path") && !file.includes("token=abc") && !file.includes("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"), file);
  const sum = networkSummary(log.lines);
  check("summary counts", sum.reached.find((h: any) => h.host === "registry.npmjs.org")?.count === 2 && sum.reached[0].bytes === 1244 && sum.refused[0]?.host === "evil.test" && sum.commands === 1 && sum.denied === 1, JSON.stringify(sum));
  const ev = events.find((e) => e.type === "network.summary");
  check("network.summary carries the head and source", ev?.data["log_sha256"] === log.head && ev?.data["log_n"] === 5 && ev?.data["source"] === "proxy" && !("verdict" in (ev?.data ?? {})), JSON.stringify(ev));

  const more = appendOutside(repo, run, [{ ts: "t", run, session: "s2", agent: "a", kind: "request", source: "proxy", host: "h", port: 443, method: "CONNECT", allowed: true, bytes: 1 }]);
  check("append continues the chain", readOutside(repo, run).intact && more.n === 6, String(more.n));

  recordSession({ ...seat, runId: "e10-process", box: "process" } as never, { exit: "ok", requests: [], commands: [], denied: [] }, emit as never);
  check("process tier says source none", events[events.length - 1]!.data["source"] === "none", JSON.stringify(events[events.length - 1]));

  const lines = file.split("\n");
  lines[0] = lines[0]!.replace('"bytes":1234', '"bytes":1');
  writeFileSync(outsideLogPath(repo, run), lines.join("\n"));
  check("an edited line breaks the chain", !readOutside(repo, run).intact);
  const cutFile = file.split("\n").filter(Boolean).slice(0, 3).join("\n") + "\n";
  writeFileSync(outsideLogPath(repo, run), cutFile);
  const cutLog = readOutside(repo, run);
  check("a cut tail no longer matches the summary head", cutLog.intact && cutLog.head !== ev?.data["log_sha256"]);
  appendFileSync(outsideLogPath(repo, run), "not json\n");
  check("a torn line breaks the chain", !readOutside(repo, run).intact);
} finally {
  rmSync(home, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
