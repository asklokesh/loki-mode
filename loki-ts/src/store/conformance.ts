// What any back end of the store contract must do. Each check gets a store of its own from make(); the checks that need time use a lease of a few
// hundredths of a second and a short real wait, because the store's clock is the only clock a lease has.
import type { Store } from "./types.ts";

export interface StoreCheck { name: string; ok: boolean; why: string }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let n = 0;
const runId = (): string => `r${Date.now().toString(36)}${(n++).toString(36)}`;

export async function storeConformance(make: () => Promise<Store> | Store): Promise<StoreCheck[]> {
  const out: StoreCheck[] = [];
  const check = async (name: string, f: (s: Store, run: string) => Promise<string | null>): Promise<void> => {
    try {
      const why = await f(await make(), runId());
      out.push({ name, ok: why === null, why: why ?? "" });
    } catch (e) { out.push({ name, ok: false, why: `threw: ${(e as Error).message}` }); }
  };
  const want = (cond: boolean, why: string): string | null => (cond ? null : why);

  await check("append in order and read back", async (s, run) => {
    const l = await s.lease.take(run, "a", 30);
    if (!l) return "no lease";
    for (const i of [1, 2, 3]) { const r = await s.append(run, i, l.epoch, `e${i}`); if (!r.ok) return `append ${i}: ${r.why}`; }
    const all = await s.read(run, 0);
    return want(all.map((e) => e.body).join() === "e1,e2,e3" && all.map((e) => e.seq).join() === "1,2,3", `read gave ${all.map((e) => e.body)}`);
  });
  await check("a wrong sequence number is refused", async (s, run) => {
    const l = (await s.lease.take(run, "a", 30))!;
    await s.append(run, 1, l.epoch, "x");
    const skip = await s.append(run, 3, l.epoch, "y");
    const again = await s.append(run, 1, l.epoch, "z");
    return want(!skip.ok && skip.why === "wrong_seq" && !again.ok && again.why === "wrong_seq" && (await s.read(run, 0)).length === 1, "a bad seq was written or the reason was not wrong_seq");
  });
  await check("an append with no lease is refused", async (s, run) => {
    const r = await s.append(run, 1, 1, "x");
    return want(!r.ok && r.why === "no_lease", "an append with no lease was not refused as no_lease");
  });
  await check("two takes raise the epoch and the older epoch is refused and kept as late", async (s, run) => {
    const a = (await s.lease.take(run, "a", 0.02))!;
    await sleep(60);
    const b = await s.lease.take(run, "b", 30);
    if (!b) return "the second take of an expired lease gave null";
    if (b.epoch <= a.epoch) return `epoch did not rise: ${a.epoch} then ${b.epoch}`;
    const old = await s.append(run, 1, a.epoch, "from the old holder");
    if (old.ok || old.why !== "stale_epoch") return "the old epoch was not refused as stale_epoch";
    const ok = await s.append(run, 1, b.epoch, "from the new holder");
    const late = await s.late(run);
    return want(ok.ok && late.length === 1 && late[0]!.body === "from the old holder" && (await s.read(run, 0)).length === 1, "late or events do not hold what they should");
  });
  await check("a live lease cannot be taken, a same-holder take raises the epoch", async (s, run) => {
    const a = (await s.lease.take(run, "a", 30))!;
    if (await s.lease.take(run, "b", 30)) return "another holder took a live lease";
    const a2 = await s.lease.take(run, "a", 30);
    return want(a2 !== null && a2.epoch > a.epoch, "a take by the same holder gave no lease or did not raise the epoch");
  });
  await check("read from N", async (s, run) => {
    const l = (await s.lease.take(run, "a", 30))!;
    for (const i of [1, 2, 3, 4]) await s.append(run, i, l.epoch, `e${i}`);
    const r = await s.read(run, 3);
    return want(r.map((e) => e.seq).join() === "3,4", `read from 3 gave ${r.map((e) => e.seq)}`);
  });
  await check("renew of an expired untaken lease works, after another holder took it it fails", async (s, run) => {
    const a = (await s.lease.take(run, "a", 0.02))!;
    await sleep(60);
    const r = await s.lease.renew(run, a.token, 0.15);
    if (!r) return "renew of an expired lease nobody took gave null";
    if (r.epoch !== a.epoch) return "renew changed the epoch";
    const b = await s.lease.take(run, "b", 30);
    if (b) return "a renewed live lease was taken by another holder";
    await sleep(250);
    const c = await s.lease.take(run, "c", 30);
    if (!c) return "take after expiry gave null";
    return want((await s.lease.renew(run, a.token, 30)) === null, "renew succeeded after another holder took the lease");
  });
  await check("release", async (s, run) => {
    const a = (await s.lease.take(run, "a", 30))!;
    if (await s.lease.release(run, "wrong")) return "release with a wrong token worked";
    if (!(await s.lease.release(run, a.token))) return "release with the token failed";
    const b = await s.lease.take(run, "b", 30);
    return want(b !== null && b.epoch > a.epoch, "a released lease could not be taken at a higher epoch");
  });
  await check("timer set, due, clear", async (s, run) => {
    await s.timer(run, "t1", "2020-01-01T00:00:00.000Z");
    await s.timer(run, "t2", "2999-01-01T00:00:00.000Z");
    const due = (await s.due(await s.now())).filter((d) => d.run === run);
    if (due.length !== 1 || due[0]!.name !== "t1") return `due gave ${JSON.stringify(due)}`;
    await s.timer(run, "t1", null);
    return want((await s.due(await s.now())).filter((d) => d.run === run).length === 0, "a cleared timer was still due");
  });
  await check("inbox put and take after an id", async (s, run) => {
    const a = await s.inbox.put(run, "alice", "one");
    const b = await s.inbox.put(run, "bob", "two");
    if (b <= a) return `ids did not rise: ${a} then ${b}`;
    const after = await s.inbox.take(run, a);
    return want(after.length === 1 && after[0]!.body === "two" && after[0]!.sender === "bob" && (await s.inbox.take(run, 0)).length === 2, "take after an id gave the wrong rows");
  });
  await check("two writers racing one seq: exactly one wins", async (s, run) => {
    const l = (await s.lease.take(run, "a", 30))!;
    const rs = await Promise.all([s.append(run, 1, l.epoch, "x"), s.append(run, 1, l.epoch, "y")]);
    return want(rs.filter((r) => r.ok).length === 1 && (await s.read(run, 0)).length === 1, `winners: ${rs.filter((r) => r.ok).length}`);
  });
  return out;
}
