// The labels every box, disk and gate carries, so what a run left behind is found by label after everything else is forgotten, and one install never
// reads or removes another's. loki.run is the label container_check.ts RUN_LABEL already puts on a session or a check.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const BOX_LABEL = { install: "loki.install", org: "loki.org", run: "loki.run", attempt: "loki.attempt", role: "loki.role", end: "loki.end", key: "loki.key" } as const;
/** org is "local" when there is none; attempt is the lease epoch as text, "0" with no Hub. */
export interface BoxLabels { install: string; org: string; run: string; attempt: string; role: "box" | "gate" | "check" }

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
/** LOKI_INSTALL_ID, else ~/.loki/install-id, made once: 12 hex, mode 600. */
export function installId(env: NodeJS.ProcessEnv = process.env, home: string = env["HOME"] || homedir()): string {
  const given = (env["LOKI_INSTALL_ID"] ?? "").trim();
  if (given !== "") return given;
  const file = join(home, ".loki", "install-id");
  try {
    const have = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{12}$/.test(have)) return have;
  } catch { /* made below */ }
  const made = randomBytes(6).toString("hex"), tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${made}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch { /* a read-only home: the id is used for this process only; or another process made it first, and theirs is read */ }
  try { return readFileSync(file, "utf8").trim() || made; } catch { return made; }
}
/** "loki-box-" + first 20 hex of sha256(key): the same on every driver, so the id can be recorded before create. */
export const boxIdFor = (key: string): string => `loki-box-${sha(key).slice(0, 20)}`;
const base = (l: BoxLabels): Record<string, string> => ({ [BOX_LABEL.install]: l.install, [BOX_LABEL.org]: l.org, [BOX_LABEL.run]: l.run, [BOX_LABEL.attempt]: l.attempt, [BOX_LABEL.role]: l.role });
/** ["--label","loki.install=..", ...] for docker; loki.end is the end time as epoch seconds, when given. */
export function labelArgs(l: BoxLabels, endEpochS?: number): string[] {
  const m = base(l);
  if (endEpochS !== undefined) m[BOX_LABEL.end] = String(Math.floor(endEpochS));
  return Object.entries(m).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
}
/** The same labels for Kubernetes; loki.key is the first 20 hex of sha256(key). */
export function labelMap(l: BoxLabels, key?: string): Record<string, string> {
  const m = base(l);
  if (key !== undefined) m[BOX_LABEL.key] = sha(key).slice(0, 20);
  return m;
}
