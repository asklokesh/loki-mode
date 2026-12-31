// The offline check of the files folder that sits beside a copy (loki control backup): every listed file is there, unchanged, and nothing else is.
// New file: no module checks a folder of copied files, and this one needs only the runtime, so it can also be run by itself: bun export_verify.ts <folder>
// It shows that the files are the ones written down when the copy was made. The list is not signed, so it does not show who made the copy.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

export const FILES_SCHEMA = "loki.files/1";
export const MANIFEST = "manifest.json";
export const SUMS = "SHA256SUMS";
export interface Listed { path: string; sha256: string; size: number; org: string | null }
export interface LeftOut { path: string; why: string }
export interface Manifest {
  schema: string; org: string | null; made_at: string; records_sha256: string | null; files: Listed[]; left_out: LeftOut[];
  /** Files whose organisation could not be established, counted by kind and not named. Only in an organisation's copy. */
  unattributed: Record<string, number>; never: string;
}
export interface Checked { ok: boolean; files: number; problems: string[]; manifest: Manifest | null }

/** A relative path made of plain names: nothing absolute, no `..`, no control character. */
export const safeRel = (p: unknown): boolean =>
  typeof p === "string" && p.length > 0 && !/[\u0000-\u001f\\]/.test(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

/** Reads a regular file without following a link; null for anything else. */
export function readPlain(path: string): Buffer | null {
  let fd: number;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally { closeSync(fd); }
}

export const sha256Of = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

export function verifyFiles(folder: string): Checked {
  const problems: string[] = [];
  const no = (why: string): Checked => ({ ok: false, files: 0, problems: [why], manifest: null });
  try { if (!lstatSync(folder).isDirectory()) return no(`${folder} is not a folder`); } catch { return no(`there is no folder ${folder}`); }
  const raw = readPlain(join(folder, MANIFEST)), sums = readPlain(join(folder, SUMS));
  if (!raw || !sums) return no(`${MANIFEST} or ${SUMS} is missing`);
  let m: Manifest;
  try { m = JSON.parse(raw.toString("utf8")) as Manifest; } catch { return no(`${MANIFEST} cannot be read`); }
  if (m?.schema !== FILES_SCHEMA || !Array.isArray(m.files)) return no(`${MANIFEST} is not a list this version knows`);

  const want = new Map<string, string>([[MANIFEST, sha256Of(raw)]]);
  for (const f of m.files) {
    if (!safeRel(f?.path) || want.has(f.path)) { problems.push("the list names a path that is not plain, or names it twice"); continue; }
    want.set(f.path, f.sha256);
  }
  const summed = new Map(sums.toString("utf8").split("\n").filter(Boolean).map((l) => [l.slice(66), l.slice(0, 64)]));
  if (summed.size !== want.size || [...want].some(([p, h]) => summed.get(p) !== h)) problems.push(`${SUMS} and ${MANIFEST} do not say the same`);

  const found = new Set<string>();
  const walk = (dir: string, under: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const rel = under ? `${under}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), rel);
      else if (!e.isFile()) problems.push(`${rel} is a link or not a regular file`);
      else found.add(rel);
    }
  };
  walk(folder, "");
  for (const [path, hash] of want) {
    const b = found.has(path) ? readPlain(join(folder, path)) : null;
    if (!b) problems.push(`${path} is missing`);
    else if (sha256Of(b) !== hash) problems.push(`${path} was changed`);
  }
  // README.txt is written for a person to read and is not listed; .DS_Store is macOS Finder's own and is never restored
  for (const path of found) if (!want.has(path) && path !== SUMS && path !== "README.txt" && !/(^|\/)\.DS_Store$/.test(path)) problems.push(`${path} is not on the list`);
  return { ok: problems.length === 0, files: m.files.length, problems, manifest: m };
}

if (import.meta.main) {
  const folder = process.argv[2];
  if (!folder) { process.stderr.write("Usage: export_verify <folder of files>\n"); process.exit(2); }
  const r = verifyFiles(folder);
  process.stdout.write(r.ok ? `${r.files} files match the list.\n` : `${r.problems.join("\n")}\n`);
  process.exit(r.ok ? 0 : 1);
}
