// One number about a live change, read before and after it went live. Read only: no traffic, flag or deploy is touched. New file: nothing owns
// reading a number about a live change.
// The default source speaks the instant query of the open metrics query interface, as published at
// https://prometheus.io/docs/prometheus/latest/querying/api/ : GET /api/v1/query with query and time (RFC3339), answered as
// { status, data: { resultType: "vector" | "scalar", result } }, where a sample is [unix_time, "value"].
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { AdapterResult } from "../integrations/adapter.ts";
import type { CheckResult } from "../runner/box/conformance.ts";
import { linkLocal } from "../util/code_host.ts";

export interface NumberSource {
  /** The value of the query at `at`, null when there is no data (never zero). `$window` in the query stands for the window the person chose. */
  read(address: string, key: string | null, query: string, at: string, windowMin: number): Promise<AdapterResult<{ value: number | null }>>;
}

const fail = (reason: string, retryable: boolean): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable });

/** Null when the address may be asked; else the sentence that refuses it. A name is resolved, so one that points at a link-local address is refused too. */
export async function addressRefusal(address: string): Promise<string | null> {
  let u: URL;
  try { u = new URL(address); } catch { return "address is an http or https URL"; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) return "address is an http or https URL with no user name, password or query";
  const no = "this address is not one a number source can have";
  if (linkLocal(u.host)) return no;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return null;
  try { return (await lookup(host, { all: true })).some((a) => linkLocal(a.address)) ? no : null; } catch { return `${host} does not resolve`; }
}

const sample = (data: unknown): number | null => {
  const d = data as { resultType?: unknown; result?: unknown } | null;
  const pair = d?.resultType === "scalar" ? d.result : d?.resultType === "vector" && Array.isArray(d.result) ? (d.result[0] as { value?: unknown } | undefined)?.value : undefined;
  const n = Array.isArray(pair) && typeof pair[1] === "string" ? Number(pair[1]) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** The default source. No timeout of its own: one is set only when the caller gives it. */
export function httpSource(o: { timeoutMs?: number } = {}): NumberSource {
  return {
    async read(address, key, query, at, windowMin) {
      const refused = await addressRefusal(address);
      if (refused) return fail(refused, false);
      const u = new URL(`${address.replace(/\/+$/, "")}/api/v1/query`);
      u.searchParams.set("query", query.replaceAll("$window", `${windowMin}m`));
      u.searchParams.set("time", at);
      try {
        const res = await fetch(u, { redirect: "manual", headers: key ? { authorization: `Bearer ${key}` } : {}, ...(o.timeoutMs ? { signal: AbortSignal.timeout(o.timeoutMs) } : {}) });
        if (res.status === 401 || res.status === 403) return fail("the source refused the key", false);
        const b = (await res.json().catch(() => null)) as { status?: unknown; data?: unknown; error?: unknown } | null;
        if (!res.ok || b?.status !== "success") return fail(typeof b?.error === "string" ? b.error.slice(0, 300) : `the source answered ${res.status}`, res.status === 429 || res.status >= 500);
        return { ok: true, value: { value: sample(b.data) } };
      } catch { return fail("the source did not answer", true); }
    },
  };
}

/** A source that answers from a map, keyed by the query. A query the map does not hold has no data. */
export function standInSource(answers: Record<string, number | "refused" | "slow">): NumberSource {
  return {
    async read(_address, _key, query) {
      const a = Object.hasOwn(answers, query) ? answers[query]! : null;
      if (a === "refused") return fail("the source refused the key", false);
      if (a === "slow") return fail("the source did not answer", true);
      return { ok: true, value: { value: a } };
    },
  };
}

/** What any source has to do. The defaults are the stand-in's: standInSource({ one: 1, refused: "refused", slow: "slow" }). Written, run by the test round. */
export async function conformance(s: NumberSource, x: { address: string; key: string | null; one: string; empty: string; refused: string; slow: string } = { address: "http://127.0.0.1:1", key: null, one: "one", empty: "empty", refused: "refused", slow: "slow" }): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const at = new Date().toISOString();
  const check = async (id: number, name: string, query: string, good: (r: AdapterResult<{ value: number | null }>) => boolean): Promise<void> => {
    try { const ok = good(await s.read(x.address, x.key, query, at, 5)); out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : "the answer was not the one the contract asks for" }); }
    catch (e) { out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  await check(1, "a value is read", x.one, (r) => r.ok && typeof r.value.value === "number");
  await check(2, "no data is null, not zero", x.empty, (r) => r.ok && r.value.value === null);
  await check(3, "a refused key is not ok", x.refused, (r) => !r.ok);
  await check(4, "a slow answer may be tried again", x.slow, (r) => !r.ok && r.retryable);
  return out;
}

export const movedLine = (name: string, before: number | null, after: number | null): string =>
  before === null ? `${name} could not be read before the change`
    : after === null ? `${name} could not be read after the change`
      : before === after ? `${name} did not change (${before})`
        : `${name} went from ${before} to ${after}`;
