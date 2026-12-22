// New: the checkpoint store on an S3-style bucket. Bun's S3Client reads the standard S3 and AWS credential variables itself; this file reads no variable.
import { nameProblem, refusedOverwrite, sameBytes, type CheckpointStore } from "./types.ts";

export interface S3Like {
  write(k: string, b: Uint8Array): Promise<unknown>;
  file(k: string): { exists(): Promise<boolean>; bytes(): Promise<Uint8Array> };
  list(o: { prefix: string }): Promise<{ contents?: { key: string; size?: number; lastModified?: string }[] }>;
  delete(k: string): Promise<unknown>;
}
export function s3Store(o: { bucket: string; prefix: string; endpoint?: string; client?: S3Like }): CheckpointStore {
  let made: S3Like | null = o.client ?? null;
  const client = (): S3Like => { // built on the first call, so no credential is needed to hold the store
    if (!made) made = new (Bun as unknown as { S3Client: new (c: Record<string, unknown>) => S3Like }).S3Client({ bucket: o.bucket, ...(o.endpoint ? { endpoint: o.endpoint } : {}) });
    return made;
  };
  const pre = o.prefix.replace(/^\/+|\/+$/g, ""), key = (name: string): string => { const p = nameProblem(name); if (p) throw new Error(p); return pre ? `${pre}/${name}` : name; };
  return {
    kind: "s3", where: `s3://${o.bucket}${pre ? `/${pre}` : ""}`,
    async put(name, bytes) {
      const k = key(name), c = client(), f = c.file(k);
      if (await f.exists()) { if (sameBytes(await f.bytes(), bytes)) return; throw refusedOverwrite(name); }
      await c.write(k, bytes);
    },
    async get(name) { const f = client().file(key(name)); return (await f.exists()) ? await f.bytes() : null; },
    async list(prefix) {
      const base = pre ? `${pre}/` : "", r = await client().list({ prefix: `${base}${prefix}` });
      return (r.contents ?? []).filter((c) => c.key.startsWith(base)).map((c) => ({ name: c.key.slice(base.length), bytes: c.size ?? 0, at: c.lastModified ? new Date(c.lastModified).toISOString() : "" }));
    },
    async delete(name) { await client().delete(key(name)); },
  };
}
