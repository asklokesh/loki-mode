// New: the one place LOKI_CHECKPOINT_STORE is read; it picks the store.
import { isAbsolute } from "node:path";
import { folderStore } from "./folder.ts";
import { s3Store } from "./s3.ts";
import type { CheckpointStore } from "./types.ts";

export function openCheckpointStore(env: NodeJS.ProcessEnv = process.env): CheckpointStore | null {
  const v = (env["LOKI_CHECKPOINT_STORE"] ?? "").trim();
  if (!v) return null;
  const s = /^s3:\/\/([A-Za-z0-9._-]+)(?:\/(.*))?$/.exec(v);
  if (s) { const ep = (env["LOKI_CHECKPOINT_S3_ENDPOINT"] ?? "").trim(); return s3Store({ bucket: s[1]!, prefix: s[2] ?? "", ...(ep ? { endpoint: ep } : {}) }); }
  if (isAbsolute(v)) return folderStore(v);
  process.stderr.write("loki: LOKI_CHECKPOINT_STORE is neither an absolute folder nor s3://bucket/prefix, so checkpoints stay on this machine\n");
  return null;
}
