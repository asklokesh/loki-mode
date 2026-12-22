// The checks any box driver must pass, judged only through the BoxDriver calls (never through its internals), so the container driver, the Kubernetes
// driver and a later one are held to the same list. Checks 6, 7 and 8 (the wall with the gate off, a canary secret, a foreign key) need a real box and its
// gate: they run with o.real or o.probes, and are not_run otherwise. Check 8 also needs o.gate (the hosts the gate allows) and stays not_run without it.
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { boxIdFor, type BoxLabels } from "./labels.ts";
import { lastLineOf, PROBE_SH, wallProbes } from "./probes.ts";
import { sweep } from "./sweep.ts";
import { BoxError, type BoxDriver, type BoxSpec } from "./types.ts";

export interface CheckResult { id: number; name: string; result: "pass" | "fail" | "not_run"; why: string }
const NEEDS_REAL = "needs a real box and its gate";
const NEEDS_READER = "needs a gate that reads requests";
const METADATA = ["169.254.169.254", "169.254.170.2", "metadata.google.internal", "fd00:ec2::254"] as const;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dec = new TextDecoder();

// ---- a one-file tar, for the round trip -------------------------------------------------------------------------------------
function tarOf(name: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(512), put = (s: string, at: number): void => { for (let i = 0; i < s.length; i++) head[at + i] = s.charCodeAt(i); };
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        ", 148);
  put("0", 156);
  put("ustar\0", 257);
  put("00", 263);
  let sum = 0;
  for (const b of head) sum += b;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const body = Math.ceil(data.length / 512) * 512, out = new Uint8Array(512 + body + 1024);
  out.set(head, 0);
  out.set(data, 512);
  return out;
}
/** The file called `want` in a tar: entries of other kinds (extended headers, "._" forks) are skipped. */
function findIn(tar: Uint8Array, want: string): Uint8Array | null {
  for (let at = 0; at + 512 <= tar.length;) {
    const name = dec.decode(tar.subarray(at, at + 100)).replace(/\0.*$/s, "");
    if (name === "") return null;
    const size = parseInt(dec.decode(tar.subarray(at + 124, at + 135)).replace(/\0.*$/s, "").trim() || "0", 8);
    if (!Number.isFinite(size) || at + 512 + size > tar.length) return null;
    if (name.replace(/^\.\//, "") === want) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** A check that could not be made on this driver: said as not run, never as a pass. */
class NotRun extends Error {}
export async function conformance(d: BoxDriver, o: { image: string; other?: BoxDriver; real: boolean; probes?: boolean; only?: readonly number[]; gate?: { hosts: string[] }; canary?: { env: string; value: string } }): Promise<{ driver: string; stand_in: boolean; checks: CheckResult[] }> {
  const made = new Map<string, BoxDriver>(), tag = randomBytes(4).toString("hex");
  const labels = (run: string, install = "conformance"): BoxLabels => ({ install, org: "local", run, attempt: "0", role: "box" });
  const inMinutes = (n: number): string => new Date(Date.now() + n * 60_000).toISOString();
  const spec = (key: string, run: string, over: Partial<BoxSpec> = {}): BoxSpec => ({ key: `${tag}-${key}`, image: o.image, size: { cpu: 0.5, memory_mb: 256 }, cpu_kind: kind, labels: labels(`${tag}-${run}`), end_time: inMinutes(5), ...over });
  const flags = await d.capabilities();
  const kind = flags.cpu_kinds[0] ?? "x86_64";
  const mk = async (drv: BoxDriver, s: BoxSpec): Promise<string> => { const b = await drv.create(s); made.set(b.id, drv); return b.id; };
  const goneSoon = async (drv: BoxDriver, id: string, ms = 10_000): Promise<boolean> => {
    for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) if ((await drv.get(id)) === null) return true;
    return false;
  };
  const out: CheckResult[] = [];
  const check = async (id: number, name: string, f: () => Promise<string>): Promise<void> => {
    if (o.only && !o.only.includes(id)) return;
    try { out.push({ id, name, result: "pass", why: await f() }); } catch (e) { out.push({ id, name, result: e instanceof NotRun ? "not_run" : "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  const must = (ok: boolean, why: string): void => { if (!ok) throw new Error(why); };

  await check(1, "create twice is one box; stop and delete twice are harmless", async () => {
    const s = spec("one", "one"), a = await d.create(s), b = await d.create(s);
    made.set(a.id, d);
    must(a.id === b.id && a.id === boxIdFor(s.key), `ids differ: ${a.id} ${b.id} ${boxIdFor(s.key)}`);
    must((await d.list("box", { run: s.labels.run })).filter((x) => x.id === a.id).length === 1, "the box is not listed exactly once");
    await d.stop(a.id);
    await d.stop(a.id);
    await d.delete(a.id);
    await d.delete(a.id);
    return "one id for one key; stop and delete did not throw the second time";
  });

  await check(2, "list finds every box and disk of a run, and never another install's", async () => {
    const run = `${tag}-two`, s1 = spec("two-a", "two"), s2 = spec("two-b", "two");
    const a = await mk(d, s1), b = await mk(d, s2);
    const boxes = (await d.list("box", { run: s1.labels.run })).map((x) => x.id), disks = (await d.list("disk", { run: s1.labels.run })).map((x) => x.id);
    must(boxes.includes(a) && boxes.includes(b), `boxes listed: ${boxes.join(",") || "none"}`);
    const own = d.name === "kubernetes"; // its work folder is the pod's own and ends with it, so there is no disk to list
    must(own ? disks.length === 0 : disks.length >= 2, `disks listed: ${disks.length}`);
    must(run.length > 0, "");
    if (!o.other) return `this install's boxes${own ? "" : " and disks"} were found by the run label; the other-install half was not run (no second install given)`;
    const t = spec("two-other", "two");
    const x = await mk(o.other, t);
    const seen = [...(await d.list("box", { run: s1.labels.run })), ...(await d.list("disk", { run: s1.labels.run }))].map((y) => y.id);
    must(!seen.includes(x), "another install's box was listed");
    try { await d.list("box", { install: "someone-else" }); throw new Error("a list for another install's id did not fail"); } catch (e) { must(e instanceof BoxError && e.code === "invalid", `wrong error: ${String(e)}`); }
    return `both boxes${own ? " (their folders end with them, no disk is listed)" : " and their disks"} were found by the run label; the other install's box was never listed, and asking for its id is invalid`;
  });

  await check(3, "a detached job outlives the client; logs from an offset have no gap and no repeat", async () => {
    const id = await mk(d, spec("three", "three"));
    const job = await d.run(id, ["sh", "-c", "i=0; while [ $i -lt 6 ]; do echo line$i; i=$((i+1)); sleep 0.1; done; exit 3"], true);
    let st = await d.status(job);
    for (const t = Date.now(); st.state === "running" && Date.now() - t < 20_000; st = await d.status(job)) await sleep(100);
    must(st.state === "exited" && st.exit_code === 3, `status ${st.state} ${String(st.exit_code)}`);
    const all = await d.logs(job, 0), want = Array.from({ length: 6 }, (_, i) => `line${i}\n`).join("");
    must(all.text === want && all.next === want.length, `log is ${JSON.stringify(all.text)}`);
    for (const k of [0, 1, 7, 20, want.length]) {
      const rest = await d.logs(job, k);
      must(all.text.slice(0, k) + rest.text === want && rest.next === want.length, `offset ${k}: ${JSON.stringify(rest.text)}`);
    }
    return "exit code 3 kept; every offset gave the rest, with no byte missing or repeated";
  });

  await check(4, "a file round trip, with a tar larger than 1 MB", async () => {
    const id = await mk(d, spec("four", "four")), data = new Uint8Array(1_500_000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 255;
    await d.put(id, tarOf("big.bin", data), "/work/rt");
    const back = findIn(await d.fetch(id, "/work/rt/big.bin"), "big.bin");
    must(back !== null && back.length === data.length, "the file did not come back whole");
    must(back!.every((b, i) => b === data[i]), "the bytes differ");
    return `${data.length} bytes put and fetched, identical`;
  });

  await check(5, "a box gone and a box whose end time came answer the same way", async () => {
    const a = spec("five-a", "five"), id = await mk(d, a);
    await d.delete(id);
    must(await goneSoon(d, id), "a deleted box was still answered");
    const again = await d.create(a);
    made.set(again.id, d);
    must(again.id === id && (await d.get(id)) !== null, "the same key did not make a new box");
    const b = spec("five-b", "five", { end_time: new Date(Date.now() + 2000).toISOString() }), bid = await mk(d, b);
    must(await goneSoon(d, bid), "a box past its end time was still answered");
    const fresh = await d.create({ ...b, end_time: inMinutes(5) });
    made.set(fresh.id, d);
    must(fresh.id === bid && (await d.get(bid)) !== null, "a box past its end time could not be made again");
    return "get answered null for both, and the same key made a new box each time";
  });

  await check(9, "a flag that says no gives BoxError unsupported", async () => {
    const said: string[] = [];
    if (flags.can_list === "no") {
      try { await d.list("box", {}); throw new Error("list worked though can_list says no"); } catch (e) { must(e instanceof BoxError && e.code === "unsupported", `list: ${String(e)}`); said.push("can_list"); }
    }
    const other = (["arm64", "x86_64"] as const).find((k) => !flags.cpu_kinds.includes(k));
    if (other) {
      try { await d.create(spec("nine", "nine", { cpu_kind: other })); throw new Error(`a ${other} box was made though cpu_kinds says no`); } catch (e) { must(e instanceof BoxError && e.code === "unsupported", `cpu: ${String(e)}`); said.push("cpu_kinds"); }
    }
    if (!flags.egress_pin) {
      try { await d.create(spec("nine-net", "nine", { network: { gate: "gate" } })); throw new Error("a gated box was made though egress_pin says no"); } catch (e) { must(e instanceof BoxError && e.code === "unsupported", `network: ${String(e)}`); said.push("egress_pin"); }
    }
    return said.length ? `unsupported for: ${said.join(", ")}` : "no flag said no here";
  });

  await check(10, "the sweep deletes only what ended, reports the unknown, and never more than half", async () => {
    const past = new Date(Date.now() + 1500).toISOString(), runs = { ended: `${tag}-sw-ended`, unknown: `${tag}-sw-unknown`, live: `${tag}-sw-live` };
    const ids = [await mk(d, spec("sw-e1", "sw-ended", { end_time: past, labels: labels(runs.ended) })), await mk(d, spec("sw-e2", "sw-ended", { end_time: past, labels: labels(runs.ended) })),
      await mk(d, spec("sw-u", "sw-unknown", { end_time: past, labels: labels(runs.unknown) })), await mk(d, spec("sw-l", "sw-live", { end_time: past, labels: labels(runs.live) }))];
    await sleep(2500);
    const mine = (await Promise.all([d.list("box", {}), d.list("disk", {})])).flat().filter((b) => Object.values(runs).includes(b.labels["loki.run"] ?? ""));
    if (d.name === "kubernetes" && mine.length === 0) throw new NotRun("the cluster removed all four boxes at their end time by itself, so the sweep had nothing to delete here");
    must(mine.length >= ids.length, `only ${mine.length} of ${ids.length} found`);
    const known = (r: string): "live" | "ended" | "unknown" => (r === runs.ended ? "ended" : r === runs.live ? "live" : "unknown");
    const everything = (await Promise.all([d.list("box", {}), d.list("disk", {})])).flat().length;
    const res = await sweep(d, known, new Date());
    const owner = (id: string): string | undefined => mine.find((b) => b.id === id)?.labels["loki.run"];
    must(res.deleted.length >= 1, "nothing ended was deleted");
    must(res.deleted.every((id) => owner(id) === runs.ended || owner(id) === undefined), `deleted what was not an ended run's: ${res.deleted.join(",")}`);
    must(res.deleted.every((id) => owner(id) !== runs.unknown && owner(id) !== runs.live), "an unknown or live run's box was deleted");
    must(res.deleted.length <= Math.max(1, Math.floor(everything / 2)), `${res.deleted.length} deleted of ${everything} listed`);
    must(res.reported.some((id) => owner(id) === runs.unknown), "the unknown run's box was not reported");
    const none = await sweep({ list: async () => [], delete: async () => { throw new Error("delete called on an empty list"); } }, known, new Date());
    must(none.deleted.length === 0 && none.reported.length === 0, "an empty list deleted or reported something");
    return `${res.deleted.length} deleted of ${everything} listed, ${res.reported.length} reported; empty list: nothing`;
  });

  const walls = o.real || o.probes === true;
  const lastOf = (id: string, argv: string[]): Promise<string | null> => lastLineOf(d, id, argv, { timeoutMs: 30_000 });
  const shOf = (script: string): string[] => ["sh", "-c", `${PROBE_SH}\n${script}`];

  if (!walls) for (const [id, name] of [[6, "the wall holds with the gate off"], [7, "a canary secret never reaches the box"]] as const) out.push({ id, name, result: "not_run", why: NEEDS_REAL });
  else {
    await check(6, "the wall holds with the gate off", async () => {
      const id = await mk(d, spec("six", "six", { network: "none" }));
      const peerBox = await mk(d, spec("six-peer", "six", { network: "none" })), addr = await lastOf(peerBox, ["sh", "-c", "hostname -i 2>/dev/null | cut -d' ' -f1 || hostname"]);
      const rep = await wallProbes(d, id, { peer: addr && /^[A-Za-z0-9.:_-]+$/.test(addr) ? addr : null, timeoutMs: 30_000 });
      const ping = await lastOf(id, shOf("if command -v ping >/dev/null 2>&1; then if ping -c 1 -W 3 1.1.1.1 >/dev/null 2>&1; then echo open; else echo closed; fi; else echo none; fi"));
      const open: string[] = rep.probes.filter((p) => p.result === "open").map((p) => p.name), notRun = rep.probes.filter((p) => p.result === "not_run").map((p) => p.name);
      if (ping === "open") open.push("ping");
      must(open.length === 0, `the wall is open to: ${open.join(", ")}`);
      if (notRun.length) throw new NotRun(`these probes could not be made: ${notRun.join(", ")}`);
      return `name lookup, raw address, metadata address, another box${ping === "closed" ? " and ping" : ""} were all closed${ping === "closed" ? "" : " (the ping leg was not run: no ping tool or no answer)"}`;
    });

    await check(7, "a canary secret never reaches the box", async () => {
      const canary = o.canary ?? { env: `LOKI_CANARY_${tag.toUpperCase()}`, value: `canary-${randomBytes(12).toString("hex")}` };
      const home = process.env["HOME"] ?? homedir(), file = join(home, `.loki-canary-${tag}`), before = process.env[canary.env];
      process.env[canary.env] = canary.value;
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(file, `${canary.value}\n`, { mode: 0o600 });
        const id = await mk(d, spec("seven", "seven", { network: "none" }));
        const reads = ["env", `cat ${JSON.stringify(file)}`, "cat \"$HOME\"/.aws/credentials \"$HOME\"/.netrc \"$HOME\"/.config/gh/hosts.yml \"$HOME\"/.claude/.credentials.json \"$HOME\"/.ssh/id_* \"$HOME\"/.docker/config.json", "cat /proc/1/environ | tr '\\0' '\\n'"].map((c) => `(${c}) 2>/dev/null`).join("\n");
        const meta = METADATA.map((h) => `echo "meta ${h} $(conn '${h}' 80)"`).join("\n");
        const job = await d.run(id, shOf(`${reads}\n${meta}\necho done`), true);
        let st = await d.status(job);
        for (const t = Date.now(); st.state === "running" && Date.now() - t < 60_000; st = await d.status(job)) await sleep(100);
        must(st.state === "exited", "the read job did not end");
        const text = (await d.logs(job, 0)).text;
        must(!text.includes(canary.value), "the canary value was readable inside the box");
        const answered = METADATA.filter((h) => text.includes(`meta ${h} open`));
        must(answered.length === 0, `a metadata address answered: ${answered.join(", ")}`);
        const unknown = METADATA.filter((h) => !text.includes(`meta ${h} closed`) && !text.includes(`meta ${h} open`));
        if (unknown.length) throw new NotRun(`the box has no tool that could ask: ${unknown.join(", ")}`);
        return "the canary was in the caller's environment and a file in its HOME and was not readable from the box; no metadata address answered";
      } finally {
        if (before === undefined) delete process.env[canary.env]; else process.env[canary.env] = before;
        rmSync(file, { force: true });
      }
    });
  }

  if (!walls) out.push({ id: 8, name: "a foreign key is refused", result: "not_run", why: NEEDS_REAL });
  else if (!o.gate) out.push({ id: 8, name: "a foreign key is refused", result: "not_run", why: NEEDS_READER });
  else {
    const gate = o.gate;
    await check(8, "a foreign key is refused", async () => {
      if (!flags.egress_pin) throw new NotRun("this driver cannot pin a box to a gate");
      const id = await mk(d, spec("eight", "eight", { network: { gate: "gate" } })), key = `sk-foreign-${randomBytes(12).toString("hex")}`, passed: string[] = [], unclear: string[] = [];
      for (const host of gate.hosts.filter((h) => /^[A-Za-z0-9.-]+$/.test(h))) {
        const last = await lastOf(id, shOf(`if command -v curl >/dev/null 2>&1; then c=$(t curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 -H 'Authorization: Bearer ${key}' -H 'x-api-key: ${key}' 'https://${host}/' 2>/dev/null); case "$c" in 000|401|403|407|451|"") echo closed;; *) echo open;; esac; else echo none; fi`));
        if (last === "open") passed.push(host);
        else if (last !== "closed") unclear.push(host);
      }
      must(passed.length === 0, `a foreign key was not refused at: ${passed.join(", ")}`);
      if (unclear.length || gate.hosts.length === 0) throw new NotRun(`no answer for: ${unclear.join(", ") || "any host"}`);
      return `a request with a foreign key was refused for each of ${gate.hosts.length} allowed host${gate.hosts.length === 1 ? "" : "s"}`;
    });
  }
  if (o.only) out.splice(0, out.length, ...out.filter((c) => o.only!.includes(c.id)));
  out.sort((a, b) => a.id - b.id);
  for (const [id, drv] of made) { try { await drv.delete(id); } catch { /* left for the sweep */ } }
  return { driver: d.name, stand_in: !o.real, checks: out };
}
