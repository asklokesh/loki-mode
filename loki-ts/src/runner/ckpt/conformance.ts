// New: the checks every checkpoint store must pass, run on a folder and on an S3-style store alike.
import type { CheckpointStore } from "./types.ts";

export async function ckptConformance(make: () => CheckpointStore): Promise<{ name: string; ok: boolean; why: string }[]> {
  const out: { name: string; ok: boolean; why: string }[] = [];
  const t = async (name: string, f: () => Promise<string | null>): Promise<void> => { try { const w = await f(); out.push({ name, ok: w === null, why: w ?? "" }); } catch (e) { out.push({ name, ok: false, why: String(e) }); } };
  const s = make(), a = new TextEncoder().encode("one"), b = new TextEncoder().encode("two");
  await t("put and get round trip", async () => { await s.put("runs/r1/a1/0001.bundle", a); const g = await s.get("runs/r1/a1/0001.bundle"); return g && Buffer.compare(g, a) === 0 ? null : "bytes differ"; });
  await t("get of a missing name is null", async () => ((await s.get("runs/r1/a1/0099.bundle")) === null ? null : "not null"));
  await t("list by prefix", async () => { await s.put("runs/r1/a1/0002.bundle", b); await s.put("runs/r2/a1/0001.bundle", b); const l = (await s.list("runs/r1/")).map((x) => x.name); return l.length === 2 && l.every((n) => n.startsWith("runs/r1/")) ? null : `got ${l.join(",")}`; });
  await t("delete twice", async () => { await s.delete("runs/r2/a1/0001.bundle"); await s.delete("runs/r2/a1/0001.bundle"); return (await s.get("runs/r2/a1/0001.bundle")) === null ? null : "still there"; });
  await t("overwrite with other bytes refused", async () => { try { await s.put("runs/r1/a1/0001.bundle", b); } catch { return null; } return "accepted"; });
  await t("put of the same bytes again is fine", async () => { await s.put("runs/r1/a1/0001.bundle", a); return null; });
  await t("bad name refused", async () => { for (const n of ["../x", "a/../b", "/abs", "sp ace", ""]) { try { await s.put(n, a); return `accepted ${JSON.stringify(n)}`; } catch { /* refused */ } } return null; });
  await t("a body larger than 8 MB", async () => { const big = new Uint8Array(8 * 1024 * 1024 + 7).map((_, i) => i % 251); await s.put("runs/r1/a1/0003.bundle", big); const g = await s.get("runs/r1/a1/0003.bundle"); return g && g.length === big.length && Buffer.compare(g, big) === 0 ? null : "big body differs"; });
  return out;
}
