// T9 provider failover: when a stage session fails with a classified provider outage or rate limit, that provider is left alone until its
// reset time and the stage goes to the next configured ones in order. Code goes to a new host only after a yes for it, on every route. A code failure is never an outage; a removed provider is never chosen. LOKI_FAILOVER=0 leaves the runner untouched.
import type { SessionResult, SessionRunOptions, SessionRunner } from "../engine10/types.ts";
import type { PolicyRole } from "./router/policy.ts";
import { LOOP_PROVIDER, PROVIDERS } from "./types.ts";
import { LOST_CONNECTION, QUOTA_WAIT_BASE_MS, QUOTA_WAIT_MAX_MS, usageResetAtMs } from "./retry_class.ts";
import { parseRetryAfter } from "./budget.ts";
import { modelEndpoint } from "./providers.ts";
import { readSessionId } from "./session_resume.ts";

export interface FailoverRecord {
  stage: string;
  from: string;
  to: string | null; // null: no other provider was available
  reason: "rate_limit" | "outage";
  evidence: string; // the classified provider output line
  note?: string; // "failover: none available" when to is null
  /** A stand-in named by the policy file: the role, the model that stopped, the one named to take over, and the host that waits. */
  role?: PolicyRole;
  from_model?: string;
  to_model?: string;
  waits_for_yes?: string;
  /** With to null: every model or agent that stopped and is not asked again yet, and the earliest time one of them named for its return. */
  stopped?: string[];
  back_at?: string;
  /** With to null: each stand-in whose session could not start on this machine (session.ts refused it), with the reason. */
  not_started?: { name: string; why: string }[];
}
export const NONE_AVAILABLE = "failover: none available";
const DEFAULT_ORDER: readonly string[] = PROVIDERS; // providers/loader.sh auto_detect_provider order
const ALLOWED = new Set(DEFAULT_ORDER); // removed and unknown names can never be chosen

// Provider wire text only: scanned on the child's stderr tail and the SDK error line, never the agent transcript.
const RATE_LIMIT = /(?:\brate[_ -]?limit(?:ed|_error| exceeded| reached)?\b|\btoo many requests\b|\bhttp[ /:]*429\b|\bstatus[ :=]*429\b|\b429 |\binsufficient_quota\b|\bquota[ _]exceeded\b|\bRESOURCE_EXHAUSTED\b|\b5-hour limit\b)/i;
const OUTAGE = new RegExp(String.raw`(?:\boverloaded(?:_error)?\b|\bservice unavailable\b|\bhttp[ /:]*(?:50[234]|529)\b|\bstatus[ :=]*(?:50[234]|529)\b|\bbad gateway\b|\bgateway timeout\b|\b(?:${LOST_CONNECTION.codes})\b|\busage limit reached\b)`, "i");

/** The first provider-written line that names a rate limit or outage, or null (a code failure, a clean exit, or a kill). */
export function classifyOutage(stderrTail: string, exit: number | null, killed: boolean): { reason: FailoverRecord["reason"]; evidence: string } | null {
  if (killed || exit === 0 || exit === null) return null;
  for (const line of (stderrTail ?? "").split("\n")) {
    const l = line.trim();
    if (!l) continue;
    if (RATE_LIMIT.test(l)) return { reason: "rate_limit", evidence: l.slice(0, 300) };
    if (OUTAGE.test(l) || LOST_CONNECTION.words.test(l)) return { reason: "outage", evidence: l.slice(0, 300) };
  }
  return null;
}

export function failoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean { return env["LOKI_FAILOVER"] !== "0"; }

/** The providers to try after `current`: LOKI_FAILOVER_PROVIDERS in order, else every installed non-deprecated provider in loader order. */
export function nextProviders(current: string, env: NodeJS.ProcessEnv, installed: (p: string) => boolean): string[] {
  const listed = (env["LOKI_FAILOVER_PROVIDERS"] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  // Selecting the embedded SDK does not authorize launching another coding program on an outage.
  if (current === LOOP_PROVIDER && !listed.length) return [];
  const order = listed.length > 0 ? listed : DEFAULT_ORDER;
  return [...new Set(order)].filter((p) => p !== current && ALLOWED.has(p) && installed(p));
}

/** The host a provider's sessions send code to on this machine; the provider's own name when Loki cannot name it, so it still waits for a yes. */
export const providerHost = (p: string, env: NodeJS.ProcessEnv): string => modelEndpoint(p, env).replace(/:443$/, "").replace(/^host\.docker\.internal/, "localhost") || p;

export function defaultInstalled(p: string): boolean { return ALLOWED.has(p) && Bun.which(p) !== null; }

export interface FailoverDeps {
  provider: string;
  makeRunner: (provider: string) => SessionRunner;
  base: SessionRunner;
  env?: NodeJS.ProcessEnv;
  installed?: (p: string) => boolean;
  onFailover: (rec: FailoverRecord) => void;
  /** The model the policy file names to step in for the model that stopped in this stage, or null. model: the one this session named, when it named one.
   *  Absent: the provider order alone. */
  standIn?: (stage: string, model?: string) => { role: PolicyRole; from: string; to: string | null } | null;
  makeModelRunner?: (model: string) => SessionRunner;
  /** The host a model's calls go to, or null for the agent's own provider. */
  endpointOf?: (model: string) => string | null;
  /** A person said yes to sending code to this host as a stand-in. */
  saidYes?: (host: string) => boolean;
  /** Tests: where a provider's sessions go (default providerHost), the session id a finished session recorded, and the clock. */
  hostOfProvider?: (provider: string) => string;
  sessionIdOf?: (opts: SessionRunOptions) => string | null;
  now?: () => number;
}
/** Wraps the stage session runner. Disabled (LOKI_FAILOVER=0) returns `base` itself, so behavior is byte-identical. */
export function withFailover(d: FailoverDeps): SessionRunner {
  const env = d.env ?? process.env;
  if (!failoverEnabled(env)) return d.base;
  const installed = d.installed ?? defaultInstalled;
  const hostOf = d.hostOfProvider ?? ((p: string) => providerHost(p, env));
  const now = d.now ?? Date.now;
  const unable = new Map<string, string>(); // stand-ins this machine could not start: not asked again in this run
  type Stop = { reason: FailoverRecord["reason"]; evidence: string };
  // Per run: what stopped, by the model's name where the person's list names it, else by the agent's, each with when it may be tried again.
  const down = new Map<string, Stop & { until: number; times: number; named: boolean }>();
  const isDown = (key: string): boolean => unable.has(key) || (down.get(key)?.until ?? 0) > now();
  // The reset the provider named, else its retry-after seconds, else 30 s doubling to 300 s.
  const markDown = (key: string, r: SessionResult, c: Stop): void => {
    const times = down.get(key)?.times ?? 0, after = parseRetryAfter((r as { stderrTail?: string }).stderrTail ?? ""), reset = usageResetAtMs(r, now());
    const until = reset ?? now() + (after > 0 ? after * 1000 : Math.min(QUOTA_WAIT_BASE_MS * 2 ** times, QUOTA_WAIT_MAX_MS));
    down.set(key, { ...c, until, times: times + 1, named: reset !== null || after > 0 });
  };
  type Named = { role: PolicyRole; from: string; to: string | null };
  /** One place a session can run: the run's own agent (model absent), a model of the person's list on it, or another agent. */
  type Place = { key: string; provider: string; model?: string };
  type Waits = { name: string; host: string; listed: boolean };
  /** The next place that is up, untried and allowed to see the code: the person's list first, then the other agents. A listed model that only lacks a yes keeps
   *  the code from going to another agent. `waits` is the first one that lacks a yes. */
  const pick = (stage: string, named: Named | null, tried: ReadonlySet<string>): { to: Place | null; waits: Waits | null } => {
    let waits: Waits | null = null;
    const seen = new Set<string>();
    for (let m = named?.to ?? null; named && m !== null && !seen.has(m); m = d.standIn!(stage, m)?.to ?? null) {
      seen.add(m);
      if (tried.has(m) || isDown(m)) continue;
      const host = d.endpointOf?.(m) ?? null;
      if (host === null || host === (d.endpointOf?.(named.from) ?? null) || (d.saidYes?.(host) ?? false)) return { to: { key: m, provider: d.provider, model: m }, waits };
      waits ??= { name: m, host, listed: true };
    }
    if (waits) return { to: null, waits };
    for (const p of nextProviders(d.provider, env, installed)) {
      if (tried.has(p) || isDown(p)) continue;
      const host = hostOf(p);
      if (host === hostOf(d.provider) || (d.saidYes?.(host) ?? false)) return { to: { key: p, provider: p }, waits };
      waits ??= { name: p, host, listed: false };
    }
    return { to: null, waits };
  };
  // Which provider each session of this run belongs to; one not listed is the run's own provider's.
  const owner = new Map<string, string>();
  const sessionIdOf = d.sessionIdOf ?? ((o: SessionRunOptions) => (o.iterationId ? readSessionId(o.cwd ?? process.cwd(), o.iterationId) : null));
  // Another provider takes its own model, and only the provider that holds a session can resume it.
  const runOn = async (at: Place, opts: SessionRunOptions): Promise<SessionResult> => {
    const { resumeSessionId: resume, ...fresh } = opts;
    const asked = resume !== undefined && (owner.get(resume) ?? d.provider) !== at.provider ? fresh : opts;
    // The session may name the model that stopped: the stand-in replaces that name too, or it would run on the stopped model.
    if (at.model !== undefined) return d.makeModelRunner!(at.model).run({ ...asked, model: at.model, pinSource: "policy" });
    if (at.provider === d.provider) return d.base.run(asked);
    const { model: _model, pinSource: _pin, ...rest } = asked;
    const r = await d.makeRunner(at.provider).run(rest);
    const id = sessionIdOf(opts);
    if (id) owner.set(id, at.provider);
    return r;
  };
  /** What the record says of a move, or of none left: who stopped, who takes over or waits for a yes, and when one may be back. */
  const record = (opts: SessionRunOptions, named: Named | null, from: Place, stop: Stop, next: ReturnType<typeof pick>, note?: string): FailoverRecord => {
    const { to, waits } = next, model = from.model ?? (from.provider === d.provider ? named?.from : undefined);
    const rec: FailoverRecord = { stage: opts.stage, from: from.provider, to: to?.provider ?? null, reason: stop.reason, evidence: stop.evidence };
    if (model !== undefined) rec.from_model = model;
    if (named && (to?.model !== undefined || (!to && waits?.listed))) rec.role = named.role;
    if (to) return { ...rec, ...(to.model === undefined ? {} : { to_model: to.model }), ...(note ? { note } : {}) };
    const out = [...down].filter(([, x]) => x.until > now()), back = out.filter(([, x]) => x.named).map(([, x]) => x.until);
    return {
      ...rec, stopped: out.map(([k]) => k), ...(unable.size ? { not_started: [...unable].map(([name, why]) => ({ name, why })) } : {}), ...(back.length ? { back_at: new Date(Math.min(...back)).toISOString() } : {}),
      ...(waits ? { to_model: waits.name, waits_for_yes: waits.host, note: `failover: ${waits.name} waits for a yes for ${waits.host}` } : { note: NONE_AVAILABLE }),
    };
  };
  return {
    async run(opts: SessionRunOptions): Promise<SessionResult> {
      if (opts.stage === "verify") return runOn({ key: d.provider, provider: d.provider }, opts);
      const named: Named | null = d.standIn && d.makeModelRunner ? d.standIn(opts.stage, opts.model) : null;
      let cur: Place = { key: named?.from ?? d.provider, provider: d.provider };
      const tried = new Set([cur.key, d.provider]);
      const was = down.get(cur.key);
      if (was && isDown(cur.key)) {
        const next = pick(opts.stage, named, tried);
        // With nobody to take over, the run's own model is asked once more: only a stand-in is always left alone until its reset.
        if (next.to) {
          d.onFailover(record(opts, named, cur, was, next, `failover: ${cur.key} is left alone until ${new Date(was.until).toISOString()}`));
          tried.add((cur = next.to).key);
        }
      }
      let last: { r: SessionResult; at: Place; c: Stop } | null = null; // the last one that did run and stopped: the end is told from it, never from one that could not start
      for (;;) {
        const r = await runOn(cur, opts);
        if (opts.signal.aborted) return r;
        if ((r as { neverStarted?: true }).neverStarted && (cur.model !== undefined || cur.provider !== d.provider)) {
          unable.set(cur.key, ((r as { stderrTail?: string }).stderrTail ?? "").trim().slice(0, 300));
          const next = pick(opts.stage, named, tried), own = down.get(named?.from ?? d.provider);
          const from = last ?? (own ? { r, at: { key: named?.from ?? d.provider, provider: d.provider } as Place, c: own as Stop } : null);
          if (!from) return r;
          d.onFailover(record(opts, named, from.at, from.c, next));
          if (!next.to) return from.r;
          tried.add((cur = next.to).key);
          continue;
        }
        const c = classifyOutage((r as { stderrTail?: string }).stderrTail ?? "", r.exit, r.killed);
        if (!c) {
          if (r.exit === 0) down.delete(cur.key);
          return r;
        }
        markDown(cur.key, r, c);
        last = { r, at: cur, c };
        const next = pick(opts.stage, named, tried);
        d.onFailover(record(opts, named, cur, c, next));
        if (!next.to) return r;
        tried.add((cur = next.to).key);
      }
    },
  };
}
