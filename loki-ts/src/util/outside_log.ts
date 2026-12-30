// OUTSIDE LOG: what a session did that the session itself cannot edit. A hash-chained file under outsideRoot (~/.loki/outside/<repo>/runs/<run>.jsonl, dir 0700,
// file 0600), outside every mount a container session has. Lines come from three places: the egress proxy (host, port, method, bytes; never a path, header or
// body), the session's own stream (commands, masked) and Loki's guards (denied). recordSession appends them when a session ends and emits network.summary with the
// head hash, so the sealed event log vouches for this file. `loki runs --network` reads both and says whether the log is intact.
// Process tier: there is no proxy, so the summary says source "none" and the report says hosts are not recorded; it is never an empty success.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactSecrets } from "./redact.ts";
import { repoRuns } from "./repo_record.ts";
import { outsideRoot, proxyAuthority, type NetworkSummary, type SeatEmit, type SessionEnd, type SessionSeat } from "./safe_types.ts";

export interface OutsideLine { v: 1; n: number; ts: string; run: string; session: string; agent: string; kind: "request" | "command" | "denied"; source: "proxy" | "session" | "guard"; host?: string; port?: number; method?: string; allowed?: boolean; bytes?: number; tool?: string; what?: string; /** a command: how long the session waited on it */ seconds?: number; why?: string; prev: string }
const ZERO = "0".repeat(64);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const hostOnly = (h: string): string => h.split(/[\/?#\s]/)[0]!.slice(0, 253);
const cut = (s: string, n: number): string => redactSecrets(s).replace(/[\r\n]+/g, " ").slice(0, n);

export const outsideLogPath = (repoDir: string, runId: string, env: NodeJS.ProcessEnv = process.env): string => join(outsideRoot(repoDir, env), "runs", `${runId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);

/** Parses the file and checks the chain: each line's n follows the last and its prev is the sha256 of the previous line's bytes. */
export function readOutside(repoDir: string, runId: string, env: NodeJS.ProcessEnv = process.env): { lines: OutsideLine[]; intact: boolean; head: string | null } {
  const file = outsideLogPath(repoDir, runId, env), lines: OutsideLine[] = [];
  if (!existsSync(file)) return { lines, intact: true, head: null };
  let prev = ZERO, intact = true, head: string | null = null;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (raw === "") continue;
    try {
      const l = JSON.parse(raw) as OutsideLine;
      if (l.v !== 1 || l.n !== lines.length + 1 || l.prev !== prev) intact = false;
      lines.push(l);
    } catch {
      intact = false;
    }
    prev = head = sha(raw);
  }
  return { lines, intact, head };
}

/** Appends lines to the chain; the new count and the head hash (sha256 of the last line's bytes). */
export function appendOutside(repoDir: string, runId: string, add: Omit<OutsideLine, "v" | "n" | "prev">[], env: NodeJS.ProcessEnv = process.env): { n: number; head: string } {
  const file = outsideLogPath(repoDir, runId, env), cur = readOutside(repoDir, runId, env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(file), 0o700); } catch { /* keep */ }
  let n = cur.lines.length, head = cur.head ?? ZERO, out = "";
  for (const a of add) {
    const raw = JSON.stringify({ v: 1, n: ++n, ...a, prev: head });
    out += `${raw}\n`;
    head = sha(raw);
  }
  if (out) appendFileSync(file, out, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* keep */ }
  return { n, head };
}

const top = <T extends { count: number }>(m: Map<string, T>): ({ host: string } & T)[] => [...m].map(([host, v]) => ({ host, ...v })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host)).slice(0, 20);
/** Hosts reached and refused, how often, bytes; commands and denied counts. */
export function networkSummary(lines: readonly OutsideLine[]): NetworkSummary {
  const reached = new Map<string, { count: number; bytes: number }>(), refused = new Map<string, { count: number }>();
  let commands = 0, denied = 0;
  for (const l of lines) {
    if (l.kind === "command") commands++;
    else if (l.kind === "denied") denied++;
    else if (l.host) {
      if (l.allowed) { const r = reached.get(l.host) ?? { count: 0, bytes: 0 }; r.count++; r.bytes += l.bytes ?? 0; reached.set(l.host, r); }
      else { const r = refused.get(l.host) ?? { count: 0 }; r.count++; refused.set(l.host, r); }
    }
  }
  return { reached: top(reached), refused: top(refused), commands, denied };
}

/** sessionEnded listener: appends this session's requests (proxy), commands (as the session reported them, masked) and denials (guards), then emits network.summary. */
export function recordSession(seat: SessionSeat, end: SessionEnd, emit: SeatEmit): void {
  if (!seat.runId) return;
  const base = { run: seat.runId, session: seat.sessionId, agent: seat.agentId };
  const add: Omit<OutsideLine, "v" | "n" | "prev">[] = [
    ...end.requests.map((r) => ({ ...base, ts: r.ts || new Date().toISOString(), kind: "request" as const, source: "proxy" as const, host: hostOnly(r.host), port: r.port, method: r.method.slice(0, 16), allowed: r.allowed, bytes: r.bytes, ...(r.why ? { why: cut(r.why, 120) } : {}) })),
    ...end.commands.map((c) => ({ ...base, ts: new Date().toISOString(), kind: "command" as const, source: "session" as const, tool: c.tool.slice(0, 40), what: cut(c.what, 200), ...(c.timed === false ? {} : { seconds: c.elapsed_s }) })),
    ...end.denied.map((d) => ({ ...base, ts: new Date().toISOString(), kind: "denied" as const, source: "guard" as const, what: cut(d.what, 200), why: cut(d.why, 200) })),
  ];
  const at = appendOutside(seat.repoDir, seat.runId, add), sum = networkSummary(add.map((a, i) => ({ v: 1, n: i, prev: "", ...a })));
  // The opt-in audit projection is independent of the top-host summary. Never copy
  // paths, method, credentials, command text, byte counts or the proxy explanation.
  if (seat.box === "container" && process.env.LOKI_AUDIT_OUTBOUND === "1") {
    for (const request of end.requests) {
      emit("network.decided", {
        decision: request.allowed ? "allow" : "deny",
        authority: proxyAuthority(request.host, request.port),
      });
    }
  }
  emit("network.summary", { session_id: seat.sessionId, agent_id: seat.agentId, reached: sum.reached, refused: sum.refused, commands: sum.commands, denied: sum.denied, log_n: at.n, log_sha256: at.head, source: seat.box === "container" ? "proxy" : "none" });
}

const eventsOf = (file: string): { type: string; data: Record<string, unknown> }[] => {
  try { return readFileSync(file, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }); } catch { return []; }
};

/** `loki runs --network [run] [--json] [--commands]`: every command on the log with --commands; hosts reached, hosts refused, how often, and whether the outside log is intact against the last network.summary. */
export async function runNetworkReport(args: string[]): Promise<number> {
  const repoDir = process.cwd(), json = args.includes("--json"), each = args.includes("--commands"), wanted = args.find((a) => !a.startsWith("-"));
  const runs = repoRuns(repoDir).filter((r) => existsSync(join(r.dir, "events.jsonl"))), at = wanted ? runs.find((r) => r.id === wanted) : runs.at(-1); // a run works in a worktree of its own by default
  if (!at) { console.error(wanted ? `No run ${wanted} in this repository. List them: loki runs` : "No run found. Name one: loki runs --network <run>"); return 2; }
  const run = at.id, sums = eventsOf(join(at.dir, "events.jsonl")).filter((e) => e.type === "network.summary"), last = sums[sums.length - 1]?.data;
  const log = readOutside(repoDir, run), sum = networkSummary(log.lines);
  const proxy = sums.some((e) => e.data["source"] === "proxy");
  const vouched = !!last && (log.head ?? ZERO) === last["log_sha256"]; // a run whose sessions left nothing to log has no file, and its summary vouches for the empty chain
  const intact = log.intact && (last ? vouched : log.lines.length === 0);
  const source = proxy ? "proxy" : "none";
  const ran = log.lines.filter((l) => l.kind === "command");
  if (json) { console.log(JSON.stringify({ run, source, intact, ...sum, ...(each ? { command_lines: ran } : {}) }, null, 2)); return intact ? 0 : 1; }
  console.log(`Run ${run}`);
  if (!proxy) console.log(sums.length ? "No proxy on this run (process tier): hosts reached are not recorded." : "No network record for this run.");
  else {
    console.log(`Hosts reached: ${sum.reached.length ? sum.reached.map((h) => `${h.host} x${h.count} (${h.bytes} bytes)`).join(", ") : "none"}`);
    console.log(`Hosts refused: ${sum.refused.length ? sum.refused.map((h) => `${h.host} x${h.count}`).join(", ") : "none"}`);
  }
  console.log(`Commands on the log: ${sum.commands}. Denied by Loki: ${sum.denied}.`);
  if (each) for (const l of ran) console.log(`${l.session} ${l.tool ?? ""} ${l.seconds === undefined ? "not timed" : `${l.seconds} s`}  ${l.what || "not shown: this session writes independent tests"}`);
  console.log(log.lines.length === 0 && intact ? "Log: nothing was logged, and the event log says the same." : intact ? "Log intact: it matches the last network.summary in the event log." : "Log NOT intact: the outside log was edited, cut, or does not match the event log.");
  return intact ? 0 : 1;
}
