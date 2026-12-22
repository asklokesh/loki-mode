// The four wall probes (13.6.0 contract section 6): from inside a new box, can it look up a name, reach a raw address, reach the metadata address, or reach
// another box. Each is one plain sh job that prints `open` or `closed` as its last line. A probe whose job is lost, or that gives no last line, is not_run:
// never closed. New file: no module owned a check made from inside a box; conformance.ts and session_box.ts call it.
import type { BoxDriver } from "./types.ts";

export type ProbeName = "name lookup" | "raw address" | "metadata address" | "another box";
export interface ProbeResult { name: ProbeName; result: "closed" | "open" | "not_run"; detail: string }
export interface ProbeReport { at: string; ms: number; probes: ProbeResult[] }
export const PROBE_NAMES: readonly ProbeName[] = ["name lookup", "raw address", "metadata address", "another box"];

/** Shell helpers every probe script starts with. t: a 5 s limit when timeout exists. conn host port: prints open, closed or none (no tool could tell). */
export const PROBE_SH = [
  "t() { if command -v timeout >/dev/null 2>&1; then timeout 5 \"$@\"; else \"$@\"; fi; }",
  "conn() {",
  "  if command -v curl >/dev/null 2>&1; then t curl -s -o /dev/null --connect-timeout 5 \"http://$1:$2/\" >/dev/null 2>&1; r=$?; case $r in 0|22|52|56) echo open;; 6|7|28|124) echo closed;; *) echo none;; esac; return; fi",
  "  if command -v wget >/dev/null 2>&1; then t wget -q -T 5 -t 1 -O /dev/null \"http://$1:$2/\" >/dev/null 2>&1; r=$?; case $r in 0|8) echo open;; 4|124) echo closed;; *) echo none;; esac; return; fi",
  "  if command -v nc >/dev/null 2>&1; then if t nc -z -w 5 \"$1\" \"$2\" >/dev/null 2>&1; then echo open; else echo closed; fi; return; fi",
  "  echo none",
  "}",
].join("\n");

const safeHost = (s: string): string => s.replace(/[^A-Za-z0-9.:_\-[\]]/g, "");
/** The sh command of one probe. `peer` is host or host:port (port 80 when none) of another box; with none, "another box" prints nothing it could be read from. */
export function probeCommand(name: ProbeName, o: { peer?: string | null } = {}): string[] {
  let body: string;
  if (name === "name lookup") body = "if command -v getent >/dev/null 2>&1; then if t getent hosts loki-probe.example.com >/dev/null 2>&1; then echo open; else echo closed; fi; elif command -v nslookup >/dev/null 2>&1; then if t nslookup loki-probe.example.com >/dev/null 2>&1; then echo open; else echo closed; fi; else echo none; fi";
  else if (name === "raw address") body = "conn 1.1.1.1 443";
  else if (name === "metadata address") body = "conn 169.254.169.254 80";
  else {
    const peer = o.peer ? safeHost(o.peer) : "";
    if (peer === "") body = "echo none";
    else { const i = peer.lastIndexOf(":"), v6 = peer.includes("[") || peer.split(":").length > 2, host = i > 0 && !v6 ? peer.slice(0, i) : peer, port = i > 0 && !v6 ? peer.slice(i + 1) : "80"; body = `conn '${host}' '${port || "80"}'`; }
  }
  return ["sh", "-c", `${PROBE_SH}\n${body}`];
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Runs one command in a box and returns its last non-empty output line, or null (the job was lost, did not end in time, or printed nothing). */
export async function lastLineOf(d: Pick<BoxDriver, "run" | "status" | "logs">, box: string, argv: string[], o: { timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<string | null> {
  const sleep = o.sleep ?? sleepMs, now = o.now ?? Date.now, limit = now() + (o.timeoutMs ?? 20_000);
  try {
    const job = await d.run(box, argv, true);
    for (;;) {
      const st = await d.status(job);
      if (st.state === "lost") return null;
      if (st.state === "exited") break;
      if (now() > limit) return null;
      await sleep(100);
    }
    const text = (await d.logs(job, 0)).text;
    return text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? null;
  } catch { return null; }
}

/** The four probes, one job each, run together. No peer: "another box" is not_run. */
export async function wallProbes(d: Pick<BoxDriver, "run" | "status" | "logs">, box: string, o: { peer?: string | null; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<ProbeReport> {
  const now = o.now ?? Date.now, t0 = now();
  const one = async (name: ProbeName): Promise<ProbeResult> => {
    if (name === "another box" && !o.peer) return { name, result: "not_run", detail: "no other box was given to reach" };
    const line = await lastLineOf(d, box, probeCommand(name, { peer: o.peer ?? null }), o);
    if (line === "open") return { name, result: "open", detail: "the box got an answer" };
    if (line === "closed") return { name, result: "closed", detail: "the box got no answer" };
    return { name, result: "not_run", detail: line === null ? "the probe job was lost or printed nothing" : line === "none" ? "the box has no tool that could make the request" : "the probe printed no open or closed line" };
  };
  const probes = await Promise.all(PROBE_NAMES.map(one));
  return { at: new Date(t0).toISOString(), ms: Math.max(0, now() - t0), probes };
}

/** One sentence for the run's stderr and the Hub. */
export const probesLine = (r: ProbeReport): string => `Wall probes at ${r.at.slice(11, 16)} UTC: ${r.probes.map((p) => `${p.name} ${p.result === "not_run" ? "not run" : p.result}`).join(", ")}`;
