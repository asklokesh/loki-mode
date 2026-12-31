// The order of a wide change: what goes first and what waits for what. New file: plan/orders.ts holds the work orders of one goal; workspace/select.ts
// orders a set listed by hand.
import { redactSecrets } from "../util/redact.ts";
import { changeTry, isGood, isStood } from "./counts.ts";
import { asData } from "./way.ts";
import type { Wave, WideDeps, WideItem, WideRecord } from "./types.ts";

/** A cycle is listed together for review, but cannot provide its own prerequisites. */
export interface Layer { repos: string[]; cycle: boolean }

const key = (s: string): string => s.toLowerCase();
const live = (it: WideItem): boolean => it.place === "in" && it.state !== "left_out";

/** Strongly connected groups of the given items (Tarjan), over needs that point at another given item. Groups come out with their needs first. */
function groups(items: readonly WideItem[]): { members: WideItem[]; cycle: boolean }[] {
  const by = new Map(items.map((i) => [key(i.repo), i] as const));
  const out = (i: WideItem): string[] => i.needs.map(key).filter((k) => by.has(k) && k !== key(i.repo));
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const found: { members: WideItem[]; cycle: boolean }[] = [];
  let counter = 0;
  const visit = (k: string): void => {
    index.set(k, counter); low.set(k, counter); counter++;
    stack.push(k); onStack.add(k);
    for (const w of out(by.get(k)!)) {
      if (!index.has(w)) { visit(w); low.set(k, Math.min(low.get(k)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(k, Math.min(low.get(k)!, index.get(w)!));
    }
    if (low.get(k) === index.get(k)) {
      const members: WideItem[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        members.push(by.get(w)!);
        if (w === k) break;
      }
      found.push({ members, cycle: members.length > 1 });
    }
  };
  for (const i of [...items].sort((a, b) => a.repo.localeCompare(b.repo))) if (!index.has(key(i.repo))) visit(key(i.repo));
  return found;
}

/** The "in" items by what they need, first layer first. Needs that are not "in" are ignored. */
export function layers(items: readonly WideItem[]): Layer[] {
  const use = items.filter(live);
  const gs = groups(use);
  const groupOf = new Map<string, number>();
  gs.forEach((g, n) => g.members.forEach((m) => groupOf.set(key(m.repo), n)));
  const depth: number[] = new Array(gs.length).fill(-1);
  // Tarjan emits a group after every group it needs, so one pass in that order is enough.
  gs.forEach((g, n) => {
    let d = 0;
    for (const m of g.members) for (const need of m.needs) {
      const o = groupOf.get(key(need));
      if (o !== undefined && o !== n) d = Math.max(d, depth[o]! + 1);
    }
    depth[n] = d;
  });
  const result: Layer[] = [];
  const top = depth.reduce((a, b) => Math.max(a, b), -1);
  for (let d = 0; d <= top; d++) {
    const at = gs.filter((_, n) => depth[n] === d);
    const singles = at.filter((g) => !g.cycle).flatMap((g) => g.members.map((m) => m.repo)).sort((a, b) => a.localeCompare(b));
    if (singles.length) result.push({ repos: singles, cycle: false });
    const cycles = at.filter((g) => g.cycle).map((g) => g.members.map((m) => m.repo).sort((a, b) => a.localeCompare(b)));
    cycles.sort((a, b) => a[0]!.localeCompare(b[0]!));
    for (const c of cycles) result.push({ repos: c, cycle: true });
  }
  return result;
}

const waveSize = (rec: WideRecord, n: number): number => {
  const w = rec.plan.wave_size;
  if (typeof w === "number" && Number.isFinite(w) && w >= 1) return Math.floor(w);
  return 5 * Math.pow(2, Math.max(0, n - 1));
};

/** The waves after the pilot, numbered from 1, for the items that are "in", not left out and not in the pilot. Sizes double from 5, or are plan.wave_size;
 *  a layer never goes before one it needs. A wave that has started is never changed. */
export function proposeWaves(rec: WideRecord): Wave[] {
  const fixed = rec.waves.filter((w) => w.n >= 1 && (w.started_at !== null || w.let_go_by !== null)).map((w) => ({ ...w, repos: [...w.repos] }));
  const taken = new Set(fixed.flatMap((w) => w.repos.map(key)));
  const pending = rec.items.filter((i) => live(i) && i.wave !== 0 && !taken.has(key(i.repo)));
  const byName = new Map(pending.map((i) => [key(i.repo), i] as const));
  const needsOf = (repo: string): string[] => (byName.get(key(repo))?.needs ?? []).map(key).filter((k) => byName.has(k) && k !== key(repo));
  const base = fixed.reduce((a, w) => Math.max(a, w.n), 0) + 1;
  const fresh: Wave[] = [];
  let cur: string[] = [];
  const cap = (): number => waveSize(rec, base + fresh.length);
  const flush = (): void => {
    if (!cur.length) return;
    fresh.push({ n: base + fresh.length, repos: cur, started_at: null, ended_at: null, let_go_by: null });
    cur = [];
  };
  const needsCurrent = (repo: string): boolean => {
    const here = new Set(cur.map(key));
    return needsOf(repo).some((x) => here.has(x));
  };
  for (const layer of layers(pending)) {
    if (layer.cycle) {
      flush();
      cur.push(...layer.repos);
      flush();
      continue;
    }
    for (const r of layer.repos) {
      if (needsCurrent(r)) flush();
      cur.push(r);
      if (cur.length >= cap()) flush();
    }
  }
  flush();
  return [...fixed.sort((a, b) => a.n - b.n), ...fresh];
}

const candidateLine = (i: WideItem, dependents: number): string => {
  const paths = [...new Set(i.hits.map((h) => h.path))].slice(0, 3).join(", ");
  return `${i.repo} | lines found: ${i.hits_total}${i.hits_more ? "+" : ""} | owners: ${i.owners.join(" ") || "none"} | used by ${dependents} here | needs: ${i.needs.join(" ") || "none"} | files: ${paths || "none"}`;
};

/** The first JSON array in a model's answer, or the array under "pilot"; [] when there is none. */
function pickedBy(answer: string): { repo: string; why: string }[] {
  const tries = [answer, answer.match(/\[[\s\S]*\]/)?.[0] ?? "", answer.match(/\{[\s\S]*\}/)?.[0] ?? ""];
  for (const t of tries) {
    if (!t) continue;
    try {
      const v: unknown = JSON.parse(t);
      const arr = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { pilot?: unknown }).pilot) ? (v as { pilot: unknown[] }).pilot : null;
      if (!arr) continue;
      return arr.flatMap((e) => {
        if (typeof e === "string") return [{ repo: e, why: "" }];
        if (e && typeof e === "object" && typeof (e as { repo?: unknown }).repo === "string") {
          const why = (e as { why?: unknown }).why;
          return [{ repo: (e as { repo: string }).repo, why: typeof why === "string" ? why : "" }];
        }
        return [];
      });
    } catch { /* try the next shape */ }
  }
  return [];
}

/** plan.pilot repositories that are "in" and differ most, always with those that others in scope depend on first. With no model answer: by order and by
 *  number of hits. A repository a pilot one needs comes with it, so the pilot can end. */
export async function pickPilot(rec: WideRecord, ask: WideDeps["ask"]): Promise<{ repo: string; why: string }[]> {
  const count = Math.floor(rec.plan.pilot);
  const cands = rec.items.filter(live);
  if (!(count >= 1) || cands.length === 0) return [];
  const by = new Map(cands.map((i) => [key(i.repo), i] as const));
  const dependents = new Map<string, number>();
  for (const c of cands) for (const n of new Set(c.needs.map(key))) if (by.has(n) && n !== key(c.repo)) dependents.set(n, (dependents.get(n) ?? 0) + 1);
  const used = (i: WideItem): number => dependents.get(key(i.repo)) ?? 0;
  const byLines = (a: WideItem, b: WideItem): number => b.hits_total - a.hits_total || a.repo.localeCompare(b.repo);

  const chosen = new Map<string, string>();
  const take = (i: WideItem, why: string): void => {
    if (chosen.has(key(i.repo))) return;
    chosen.set(key(i.repo), why);
    for (const c of withNeeds(rec, [{ repo: i.repo, why }])) if (!chosen.has(key(c.repo))) chosen.set(key(c.repo), c.why);
  };
  const providers = cands.filter((c) => used(c) > 0).sort((a, b) => used(b) - used(a) || byLines(a, b));
  for (const p of providers) {
    if (chosen.size >= count) break;
    take(p, used(p) === 1 ? "1 repository in scope depends on it" : `${used(p)} repositories in scope depend on it`);
  }
  if (chosen.size < count && cands.length > chosen.size) {
    const answer = await ask("pilot", [
      `A change is to be tried first in ${count} repositories, then carried into the rest. Pick the ${count - chosen.size} more that differ from each other and from these most, so the trial shows the most (language, size, owner, shape of the code found): ${[...chosen.keys()].join(", ") || "none yet"}.`,
      `Answer with only a JSON array of objects {"repo": "<name exactly as listed>", "why": "<one short sentence>"}.`,
      asData("repositories", cands.filter((c) => !chosen.has(key(c.repo))).map((c) => candidateLine(c, used(c))).join("\n")),
    ].join("\n\n"));
    if (answer) {
      for (const p of pickedBy(answer)) {
        if (chosen.size >= count) break;
        const i = by.get(key(p.repo.trim()));
        if (!i || chosen.has(key(i.repo))) continue;
        take(i, redactSecrets(p.why).replace(/\s+/g, " ").trim() || "picked because it differs from the others");
      }
    }
  }
  for (const i of [...cands].sort(byLines)) {
    if (chosen.size >= count) break;
    take(i, `${i.hits_total} line${i.hits_total === 1 ? "" : "s"} found${i.hits_more ? " or more" : ""}`);
  }
  const order = new Map(layers(cands).flatMap((l) => l.repos).map((r, n) => [key(r), n] as const));
  return [...chosen.entries()]
    .map(([k, why]) => ({ repo: by.get(k)!.repo, why }))
    .sort((a, b) => (order.get(key(a.repo)) ?? 0) - (order.get(key(b.repo)) ?? 0));
}

/** The chosen ones with everything they need first that is also "in", so a pilot can always end. */
export function withNeeds(rec: WideRecord, chosen: readonly { repo: string; why: string }[]): { repo: string; why: string }[] {
  const by = new Map(rec.items.filter(live).map((i) => [key(i.repo), i] as const));
  const out = new Map(chosen.map((c) => [key(c.repo), c] as const));
  const take = (k: string): void => {
    const it = by.get(k);
    for (const n of it?.needs ?? []) {
      const need = by.get(key(n));
      if (!it || !need || out.has(key(need.repo))) continue;
      out.set(key(need.repo), { repo: need.repo, why: `needed first by ${it.repo}` });
      take(key(need.repo));
    }
  };
  for (const c of chosen) take(key(c.repo));
  const order = new Map(layers([...by.values()]).flatMap((l) => l.repos).map((r, n) => [key(r), n] as const));
  return [...out.values()].sort((a, b) => (order.get(key(a.repo)) ?? 0) - (order.get(key(b.repo)) ?? 0));
}

/** Whether a repository an item needs lets it start. The pilot goes by the label alone (its pull requests are drafts and wait for the way). After the pilot
 *  an item waits until what it needs is merged: good is not enough, because proof made against a version nobody can install proves little. A repository that
 *  opened no pull request has nothing to wait for; a person may let the others go (the newest try is then marked stood). */
function lets(item: WideItem, need: WideItem): boolean {
  if (isStood(need)) return true;
  if (!isGood(need)) return false;
  if (item.wave === 0) return true;
  const t = changeTry(need);
  return t === undefined || t.pr_url === null || t.pr_state === "merged";
}

/** Repositories in unfinished scope cycles, kept as one group for the operator. */
export function pendingCycle(rec: WideRecord, waiting: readonly WideItem[]): string[] {
  const pending = new Set(waiting.map(i => key(i.repo)));
  return groups(rec.items.filter(live)).find(group => group.cycle &&
    group.members.every(i => pending.has(key(i.repo))))?.members.map(i => i.repo).sort() ?? [];
}

/** What keeps an item from starting: an included dependency that does not let it start (see lets). */
export function blockedBy(rec: WideRecord, item: WideItem): string[] {
  const by = new Map(rec.items.map((i) => [key(i.repo), i] as const));
  const names: string[] = [];
  for (const n of item.needs) {
    const need = by.get(key(n));
    if (!need || need.place !== "in" || need.state === "left_out" || key(need.repo) === key(item.repo)) continue;
    if (lets(item, need)) continue;
    if (!names.includes(need.repo)) names.push(need.repo);
  }
  return names;
}

/** The blockers of an item that are good and wait only for their pull request to be merged. */
export function mergeWaits(rec: WideRecord, item: WideItem): string[] {
  return blockedBy(rec, item).filter((r) => { const b = rec.items.find((i) => key(i.repo) === key(r)); return b !== undefined && isGood(b) && !isStood(b); });
}

/** For the card: each repository others wait for, its pull request and its owners. */
export function waitsOf(rec: WideRecord, repos: readonly string[]): { repo: string; pr_url: string | null; owners: string[] }[] {
  return repos.flatMap((r) => {
    const it = rec.items.find((i) => key(i.repo) === key(r));
    return it ? [{ repo: it.repo, pr_url: changeTry(it)?.pr_url ?? null, owners: it.owners }] : [];
  });
}

/** The first owner by name who closed a pull request of this change unmerged, has repositories of it that have not started, and was not asked about
 *  yet (rec.owner_no). repo: the first by name they closed. A repository with no owner never answers for one. */
export function ownerNo(rec: WideRecord): { owner: string; repo: string; repos: string[] } | null {
  const ins = rec.items.filter((i) => i.place === "in");
  const owners = [...new Set(ins.flatMap((i) => i.owners))].sort((a, b) => a.localeCompare(b));
  for (const owner of owners) {
    if (rec.owner_no?.includes(owner)) continue;
    const theirs = ins.filter((i) => i.owners.includes(owner));
    const closed = theirs.filter((i) => changeTry(i)?.pr_state === "closed").map((i) => i.repo).sort((a, b) => a.localeCompare(b))[0];
    const repos = theirs.filter((i) => i.state === "none" || i.state === "waiting").map((i) => i.repo);
    if (closed !== undefined && repos.length > 0) return { owner, repo: closed, repos };
  }
  return null;
}

/** plan.per_owner_open, when a person set it: the owner whose pull requests of this change (open, or about to be) are already that many, and how many. Null:
 *  nothing holds the item back. */
export function ownerFull(rec: WideRecord, item: WideItem): { owner: string; open: number } | null {
  const limit = rec.plan.per_owner_open;
  if (typeof limit !== "number" || !(limit >= 1)) return null;
  for (const o of item.owners) {
    const open = rec.items.filter((i) => key(i.repo) !== key(item.repo) && i.owners.includes(o) && ((changeTry(i)?.pr_state === "open") || (i.state === "running" && changeTry(i)?.ended_at === null))).length;
    if (open >= limit) return { owner: o, open };
  }
  return null;
}
