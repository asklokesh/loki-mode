// Ending boxes: by scope (a stop), and by age (what a run left when everything else was forgotten). Both go through the driver's own list, so they see only
// this install's boxes.
import { BOX_LABEL, type BoxLabels } from "./labels.ts";
import type { Box, BoxDriver } from "./types.ts";

/** Gates (role gate) first, so nothing is left reaching out, then boxes and checks; each is stopped then deleted. A box that could not be ended is named in failed. */
export async function stopBoxes(d: Pick<BoxDriver, "list" | "stop" | "delete">, labels: Partial<BoxLabels>): Promise<{ gates: number; boxes: number; failed: string[] }> {
  const failed: string[] = [];
  const gates = (await d.list("box", { ...labels, role: "gate" })).filter((b) => b.labels[BOX_LABEL.role] === "gate");
  const all = await d.list("box", labels), rest = all.filter((b) => b.labels[BOX_LABEL.role] !== "gate" && !gates.some((g) => g.id === b.id));
  const end = async (b: Box): Promise<boolean> => {
    try { await d.stop(b.id); await d.delete(b.id); return true; } catch (e) { failed.push(`${b.id}: ${e instanceof Error ? e.message.slice(0, 120) : "failed"}`); return false; }
  };
  const g = (await Promise.all(gates.map(end))).filter(Boolean).length; // at once: a runtime may take ten seconds for each
  const n = (await Promise.all(rest.map(end))).filter(Boolean).length;
  return { gates: g, boxes: n, failed };
}

/** Deletes only a box or disk whose end is past and whose run is known and ended; an unknown run is reported, never deleted. An empty list deletes nothing,
 *  and one pass never deletes more than half of what was listed (at least one). */
export async function sweep(d: Pick<BoxDriver, "list" | "delete">, known: (run: string) => "live" | "ended" | "unknown", now: Date): Promise<{ deleted: string[]; reported: string[] }> {
  const listed = [...(await d.list("box", {})), ...(await d.list("disk", {}))], deleted: string[] = [], reported: string[] = [], ripe: Box[] = [];
  if (listed.length === 0) return { deleted, reported };
  for (const b of listed) {
    const run = b.labels[BOX_LABEL.run] ?? "", past = b.end_time !== null && Date.parse(b.end_time) < now.getTime();
    if (!past) continue;
    const k = run === "" ? "unknown" : known(run);
    if (k === "ended") ripe.push(b);
    else if (k === "unknown") reported.push(b.id);
  }
  const share = Math.max(1, Math.floor(listed.length / 2));
  for (const b of ripe.slice(0, share)) {
    try { await d.delete(b.id); deleted.push(b.id); } catch { reported.push(b.id); }
  }
  for (const b of ripe.slice(share)) reported.push(b.id);
  return { deleted, reported };
}
