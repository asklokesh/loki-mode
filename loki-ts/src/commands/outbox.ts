// A3 S8: `loki outbox` - the operator view of the outbound spool (util/outbox.ts; LOKI_OUTBOX_DIR, default ~/.loki/outbox). New file: no
// existing command owns the spool (`loki queue` holds issue refs for runs, a different store).
//   loki outbox list [--json]   key, target, ticket, state, attempts, age and last error; never a payload body or a credential
//   loki outbox drain           deliver what is due now with the current settings (the same drain a writeBack runs)
//   loki outbox clear <key>     delete one dead entry (a done entry is refused; a pending one only with --pending, which prints what it removed)
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { shown } from "../integrations/adapter.ts";
import { ticketDeliverer } from "../integrations/writeback.ts";
import { drain, listSpool, spoolDir } from "../util/outbox.ts";

const USAGE = "usage: loki outbox list [--json] | drain | clear [--pending] <key>\n";
const age = (ms: number): string => { const s = Math.max(0, Math.round(ms / 1000)); return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
/** One line of text from a stored value: no control characters, capped. Error texts are written redacted; this also keeps a terminal clean. */
const line = (v: unknown, max: number): string => String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, max);

export async function runOutbox(args: readonly string[], env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s)): Promise<number> {
  const dir = spoolDir(env), [sub, ...rest] = args;
  if (sub === "list") {
    const now = Date.now(), rows = listSpool(dir).sort((a, b) => a.created_at - b.created_at).map((e) => ({
      key: e.key, target: e.target, ticket: shown(e.payload["ref"] ?? ""), kind: e.kind, state: e.state, attempts: e.attempts, age: age(now - e.created_at), held_since: e.held_since !== undefined ? age(now - e.held_since) : null, last_error: e.last_error ? line(e.last_error, 160) : "",
    }));
    if (rest.includes("--json")) { out(JSON.stringify(rows, null, 2) + "\n"); return 0; }
    if (rows.length === 0) { out(`outbox ${dir}: empty\n`); return 0; }
    out(`outbox ${dir}: ${rows.length} entr${rows.length === 1 ? "y" : "ies"}\n`);
    for (const r of rows) out(`${r.key}  ${r.target.padEnd(10)} ${r.ticket.padEnd(12)} ${r.kind.padEnd(18)} ${r.state.padEnd(7)} attempts ${r.attempts}  age ${r.age}${r.held_since ? `  held since ${r.held_since} ago` : ""}${r.last_error ? `  ${r.last_error}` : ""}\n`);
    return 0;
  }
  if (sub === "drain") {
    if (!existsSync(dir)) { out(`outbox ${dir}: nothing to drain\n`); return 0; }
    const r = await drain(dir, ticketDeliverer(env as Record<string, string | undefined>), { deadlineMs: 20_000, max: 50 });
    for (const [target, h] of Object.entries(r.held)) err(`outbox: ${target} refused the credentials (HTTP ${h.status}); held back ${h.count} entries\n`);
    out(`outbox ${dir}: delivered ${r.done}, retrying ${r.retry}, given up ${r.dead}, busy ${r.busy}\n`);
    return 0;
  }
  if (sub === "clear") {
    const pendingToo = rest.includes("--pending"), key = rest.find((a) => a !== "--pending") ?? "";
    if (!/^[0-9a-f]{32}$/.test(key)) { err(`outbox clear: not an entry key: ${line(key, 40)}\n${USAGE}`); return 2; }
    const e = listSpool(dir).find((x) => x.key === key);
    if (!e) { err(`outbox clear: no entry ${key} in ${dir}\n`); return 1; }
    if (e.state === "done") { err(`outbox clear: entry ${key} was delivered; it is pruned 7 days after delivery\n`); return 1; }
    if (e.state === "pending" && !pendingToo) { err(`outbox clear: entry ${key} is pending; pass --pending to remove it without delivering it\n`); return 1; }
    try { unlinkSync(join(dir, `${key}.json`)); } catch { err(`outbox clear: could not remove ${key}\n`); return 1; }
    out(`outbox: cleared ${e.state} entry ${key} (target ${e.target}, ticket ${shown(e.payload["ref"] ?? "")}, age ${age(Date.now() - e.created_at)})\n`);
    return 0;
  }
  (sub === undefined || sub === "--help" || sub === "-h" ? out : err)(USAGE);
  return sub === undefined || sub === "--help" || sub === "-h" ? 0 : 2;
}
