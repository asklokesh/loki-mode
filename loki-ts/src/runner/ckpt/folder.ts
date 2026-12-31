// New: the checkpoint store on a folder (a mounted volume); the one store with no network.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fullFlush } from "../../util/full_flush.ts";
import { nameProblem, refusedOverwrite, sameBytes, type CheckpointStore } from "./types.ts";

export function folderStore(dir: string): CheckpointStore {
  const at = (name: string): string => { const p = nameProblem(name); if (p) throw new Error(p); return join(dir, name); };
  return {
    kind: "folder", where: dir,
    async put(name, bytes) {
      const to = at(name);
      if (existsSync(to)) { if (sameBytes(new Uint8Array(readFileSync(to)), bytes)) return; throw refusedOverwrite(name); }
      mkdirSync(dirname(to), { recursive: true });
      const tmp = `${to}.tmp-${process.pid}-${Date.now()}`;
      const fd = openSync(tmp, "wx", 0o600);
      try { writeFileSync(fd, bytes); fullFlush(fd); } catch (e) { try { closeSync(fd); } catch { /* closed */ } rmSync(tmp, { force: true }); throw e; }
      closeSync(fd);
      try { chmodSync(tmp, 0o600); renameSync(tmp, to); } catch (e) { rmSync(tmp, { force: true }); throw e; }
    },
    async get(name) { const p = at(name); return existsSync(p) ? new Uint8Array(readFileSync(p)) : null; },
    async list(prefix) {
      if (prefix && nameProblem(prefix)) throw new Error(nameProblem(prefix)!);
      const out: { name: string; bytes: number; at: string }[] = [];
      const walk = (rel: string): void => {
        let ents: string[] = [];
        try { ents = readdirSync(join(dir, rel)); } catch { return; }
        for (const e of ents) {
          const r = rel ? `${rel}/${e}` : e, st = statSync(join(dir, r));
          if (st.isDirectory()) walk(r);
          else if (r.startsWith(prefix) && !e.includes(".tmp-")) out.push({ name: r, bytes: st.size, at: st.mtime.toISOString() });
        }
      };
      walk("");
      return out.sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async delete(name) { rmSync(at(name), { force: true }); },
  };
}
