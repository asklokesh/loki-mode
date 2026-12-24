// The laptop back end of the store contract: one folder per run under dir. events.jsonl holds one line per event ({seq, epoch, at, body}), late.jsonl the
// bodies a stale epoch sent, lease.json the lease (written through a temp file and a rename), timers.json the timers, inbox.jsonl the inbox. Every change
// to a run happens under a lock file made with an exclusive open that holds the taker's process id, so two writers on one folder of one machine take
// turns. A lock is taken from its holder only when it is older than 10 s and that process is gone; a lock is removed on the way out only by the
// process named in it.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { alive } from "../ship/ledger.ts";
import type { AppendResult, Lease, Store, StoreEvent } from "./types.ts";

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The text of a lock and the process id in it; null when the lock is gone. */
function holderOf(lock: string): { text: string; pid: number | null } | null {
  let text: string;
  try { text = readFileSync(lock, "utf8"); } catch { return null; }
  return { text, pid: /^\d+\n?$/.test(text) ? Number(text) : null };
}

/** A run id as one folder name: anything but letters, digits, underscore and hyphen is written as %hex, so no id can leave dir. */
export function runFolderName(run: string): string {
  if (!run) throw new Error("a run id is needed");
  return run.replace(/[^A-Za-z0-9_-]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}
const unname = (name: string): string => name.replace(/%([0-9a-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

interface LeaseFile { run: string; holder: string | null; token: string | null; epoch: number; expires_at: string | null }
interface Line { seq: number; epoch: number; at: string; body: string }

function readLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (!l) continue;
    try { out.push(JSON.parse(l) as T); } catch { /* a torn last line from a crash is not an event */ }
  }
  return out;
}

export function fileStore(dir: string, o: { now?: () => Date; flush?: (fd: number) => void } = {}): Store {
  const clock = (): Date => (o.now ? o.now() : new Date());
  const flush = o.flush ?? ((fd: number): void => fsyncSync(fd));
  const folder = (run: string): string => {
    const d = join(dir, runFolderName(run));
    mkdirSync(d, { recursive: true });
    return d;
  };
  function locked<T>(d: string, f: () => T): T {
    const lock = join(d, "lock");
    const mine = `${process.pid}\n`;
    const until = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(lock, "wx");
        try { writeSync(fd, mine); } finally { closeSync(fd); }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          const h = holderOf(lock);
          // An empty lock is a crash between open and write. Text that is not a process id is never removed.
          if (h && Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS && (h.text === "" || (h.pid !== null && !alive(h.pid)))) {
            // Read again: another taker may have removed the dead lock and made its own.
            if (holderOf(lock)?.text === h.text) unlinkSync(lock);
          }
        } catch { /* the holder just let go */ }
        if (Date.now() > until) throw new Error(`the run folder is locked: ${d}`);
        pause(5);
      }
    }
    try { return f(); } finally {
      try {
        if (holderOf(lock)?.text === mine) unlinkSync(lock);
      } catch { /* already gone */ }
    }
  }
  const readLease = (d: string): LeaseFile | null => {
    try { return JSON.parse(readFileSync(join(d, "lease.json"), "utf8")) as LeaseFile; } catch { return null; }
  };
  const writeLease = (d: string, l: LeaseFile): void => {
    const tmp = join(d, `lease.json.${randomBytes(4).toString("hex")}.tmp`);
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, JSON.stringify(l)); flush(fd); } finally { closeSync(fd); }
    renameSync(tmp, join(d, "lease.json"));
  };
  const appendLine = (file: string, text: string): void => {
    const fd = openSync(file, "a", 0o600);
    try {
      const size = statSync(file).size;
      let torn = false;
      if (size > 0) {
        const probe = readFileSync(file);
        torn = probe[probe.length - 1] !== 0x0a;
      }
      writeSync(fd, (torn ? "\n" : "") + text + "\n");
      flush(fd);
    } finally { closeSync(fd); }
  };
  const toEvent = (run: string, l: Line): StoreEvent => ({ run, seq: l.seq, epoch: l.epoch, body: l.body, at: l.at });
  const asLease = (run: string, l: LeaseFile, token: string): Lease => ({ run, holder: l.holder ?? "", token, epoch: l.epoch, expires_at: l.expires_at ?? "" });
  const expiry = (life: number): string => new Date(clock().getTime() + life * 1000).toISOString();

  return {
    async append(run, expectedSeq, epoch, body): Promise<AppendResult> {
      const d = folder(run);
      return locked(d, (): AppendResult => {
        const lease = readLease(d);
        if (!lease) return { ok: false, why: "no_lease" };
        const at = clock().toISOString();
        if (epoch !== lease.epoch) {
          appendLine(join(d, "late.jsonl"), JSON.stringify({ seq: expectedSeq, epoch, at, body }));
          return { ok: false, why: "stale_epoch" };
        }
        const events = readLines<Line>(join(d, "events.jsonl"));
        const last = events.length ? events[events.length - 1]!.seq : 0;
        if (expectedSeq !== last + 1) return { ok: false, why: "wrong_seq" };
        appendLine(join(d, "events.jsonl"), JSON.stringify({ seq: expectedSeq, epoch, at, body }));
        return { ok: true, seq: expectedSeq };
      });
    },
    async read(run, from) {
      return readLines<Line>(join(folder(run), "events.jsonl")).filter((l) => l.seq >= from).map((l) => toEvent(run, l));
    },
    lease: {
      async take(run, holder, lifeSeconds) {
        const d = folder(run);
        return locked(d, () => {
          const cur = readLease(d);
          if (cur?.holder && cur.holder !== holder && cur.expires_at && cur.expires_at > clock().toISOString()) return null;
          const token = randomBytes(24).toString("hex");
          const next: LeaseFile = { run, holder, token: sha(token), epoch: (cur?.epoch ?? 0) + 1, expires_at: expiry(lifeSeconds) };
          writeLease(d, next);
          return asLease(run, next, token);
        });
      },
      async renew(run, token, lifeSeconds) {
        const d = folder(run);
        return locked(d, () => {
          const cur = readLease(d);
          if (!cur || !cur.holder || !cur.token || cur.token !== sha(token)) return null;
          const next: LeaseFile = { ...cur, expires_at: expiry(lifeSeconds) };
          writeLease(d, next);
          return asLease(run, next, token);
        });
      },
      async release(run, token) {
        const d = folder(run);
        return locked(d, () => {
          const cur = readLease(d);
          if (!cur || !cur.holder || !cur.token || cur.token !== sha(token)) return false;
          writeLease(d, { ...cur, holder: null, token: null, expires_at: clock().toISOString() });
          return true;
        });
      },
    },
    async timer(run, name, at) {
      const d = folder(run);
      locked(d, () => {
        const file = join(d, "timers.json");
        let t: Record<string, string> = {};
        try { t = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>; } catch { /* none yet */ }
        if (at === null) delete t[name]; else t[name] = at;
        const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
        writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 });
        renameSync(tmp, file);
      });
    },
    async due(now) {
      const out: { run: string; name: string; at: string }[] = [];
      if (!existsSync(dir)) return out;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        let t: Record<string, string> = {};
        try { t = JSON.parse(readFileSync(join(dir, e.name, "timers.json"), "utf8")) as Record<string, string>; } catch { continue; }
        for (const [name, at] of Object.entries(t)) if (at <= now) out.push({ run: unname(e.name), name, at });
      }
      return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    },
    inbox: {
      async put(run, sender, body) {
        const d = folder(run);
        return locked(d, () => {
          const file = join(d, "inbox.jsonl");
          const rows = readLines<{ id: number }>(file);
          const id = (rows.length ? rows[rows.length - 1]!.id : 0) + 1;
          appendLine(file, JSON.stringify({ id, sender, body, at: clock().toISOString() }));
          return id;
        });
      },
      async take(run, after) {
        return readLines<{ id: number; sender: string; body: string; at: string }>(join(folder(run), "inbox.jsonl")).filter((r) => r.id > after);
      },
    },
    async late(run) {
      return readLines<Line>(join(folder(run), "late.jsonl")).map((l) => toEvent(run, l));
    },
    async now() { return clock().toISOString(); },
  };
}
