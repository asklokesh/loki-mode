// T9 provider failover: when a stage session fails with a classified provider outage or rate limit, that provider is left alone until its
// reset time and the stage goes to the next configured ones in order. Code goes to a new host only after a yes for it, on every route. A code failure is never an outage; a removed provider is never chosen. LOKI_FAILOVER=0 leaves the runner untouched.
import type { SessionResult, SessionRunOptions, SessionRunner } from "../engine10/types.ts";
import type { PolicyRole } from "./router/policy.ts";
import { PROVIDERS } from "./types.ts";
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
  type Stop = { reason: FailoverRecord["reason"]; evidence: string };
  // Per run: the providers that stopped, each with when it may be tried again and, when the policy file lists it, the model that stopped.
  const down = new Map<string, Stop & { until: number; times: number; model?: string }>();
  const isDown = (p: string): boolean => (down.get(p)?.until ?? 0) > now();
  // The reset the provider named, else its retry-after seconds, else 30 s doubling to 300 s.
  const markDown = (p: string, r: SessionResult, c: Stop, model?: string): void => {
    const times = down.get(p)?.times ?? 0, after = parseRetryAfter((r as { stderrTail?: string }).stderrTail ?? "");
    const until = usageResetAtMs(r, now()) ?? now() + (after > 0 ? after * 1000 : Math.min(QUOTA_WAIT_BASE_MS * 2 ** times, QUOTA_WAIT_MAX_MS));
    down.set(p, { ...c, until, times: times + 1, ...(model === undefined ? {} : { model }) });
  };
  /** The next provider that is up, untried and allowed to see the code; `waits` is the first one that only lacks a yes. */
  const pick = (tried: ReadonlySet<string>): { to: string | null; waits: { provider: string; host: string } | null } => {
    let waits: { provider: string; host: string } | null = null;
    for (const p of nextProviders(d.provider, env, installed)) {
      if (tried.has(p) || isDown(p)) continue;
      const host = hostOf(p);
      if (host === hostOf(d.provider) || (d.saidYes?.(host) ?? false)) return { to: p, waits };
      waits ??= { provider: p, host };
    }
    return { to: null, waits };
  };
  // Which provider each session of this run belongs to; one not listed is the run's own provider's.
  const owner = new Map<string, string>();
  const sessionIdOf = d.sessionIdOf ?? ((o: SessionRunOptions) => (o.iterationId ? readSessionId(o.cwd ?? process.cwd(), o.iterationId) : null));
  // Another provider takes its own model, and only the provider that holds a session can resume it.
  const runOn = async (p: string, opts: SessionRunOptions): Promise<SessionResult> => {
    const { resumeSessionId: resume, ...fresh } = opts;
    const asked = resume !== undefined && (owner.get(resume) ?? d.provider) !== p ? fresh : opts;
    if (p === d.provider) return d.base.run(asked);
    const { model: _model, pinSource: _pin, ...rest } = asked;
    const r = await d.makeRunner(p).run(rest);
    const id = sessionIdOf(opts);
    if (id) owner.set(id, p);
    return r;
  };
  const namedFor = (opts: SessionRunOptions) => (d.standIn && d.makeModelRunner ? d.standIn(opts.stage, opts.model) : null);
  /** The host the named stand-in still needs a person's yes for, or null. */
  const waitsFor = (n: { from: string; to: string | null }): string | null => {
    const host = n.to === null ? null : d.endpointOf?.(n.to) ?? null;
    return host !== null && host !== (d.endpointOf?.(n.from) ?? null) && !(d.saidYes?.(host) ?? false) ? host : null;
  };
  // The session may name the model that stopped: the stand-in replaces that name too, or it would run on the stopped model.
  const runNamed = (to: string, opts: SessionRunOptions): Promise<SessionResult> => d.makeModelRunner!(to).run({ ...opts, model: to, pinSource: "policy" });
  return {
    async run(opts: SessionRunOptions): Promise<SessionResult> {
      let cur = d.provider;
      const tried = new Set([cur]);
      const was = down.get(cur);
      const next = was && isDown(cur) && opts.stage !== "verify" ? namedFor(opts) : null;
      // A person's list names who steps in before the provider order does, and a model of it that did not stop is still asked.
      if (was && isDown(cur) && opts.stage !== "verify" && was.model === next?.from) {
        const note = `failover: ${next?.from ?? cur} is left alone until ${new Date(was.until).toISOString()}`;
        if (next?.to && waitsFor(next) === null) {
          d.onFailover({ stage: opts.stage, from: cur, to: cur, reason: was.reason, evidence: was.evidence, role: next.role, from_model: next.from, to_model: next.to, note });
          return runNamed(next.to, opts);
        }
        const { to } = next?.to ? { to: null } : pick(tried);
        if (to) {
          d.onFailover({ stage: opts.stage, from: cur, to, reason: was.reason, evidence: was.evidence, note });
          tried.add((cur = to));
        }
      }
      let r = await runOn(cur, opts);
      for (;;) {
        if (opts.stage === "verify" || opts.signal.aborted) return r;
        const c = classifyOutage((r as { stderrTail?: string }).stderrTail ?? "", r.exit, r.killed);
        if (!c) {
          if (r.exit === 0) down.delete(cur);
          return r;
        }
        const named = cur === d.provider ? namedFor(opts) : null;
        markDown(cur, r, c, named?.from);
        if (named?.to) {
          // Another host needs a person's yes first; with none, nothing switches and the record says which host waits.
          const waits = waitsFor(named);
          const rec: FailoverRecord = { stage: opts.stage, from: d.provider, to: waits ? null : d.provider, reason: c.reason, evidence: c.evidence, role: named.role, from_model: named.from, to_model: named.to, ...(waits ? { waits_for_yes: waits, note: `failover: ${named.to} waits for a yes for ${waits}` } : {}) };
          d.onFailover(rec);
          if (waits) return r;
          return runNamed(named.to, opts);
        }
        const { to, waits } = pick(tried);
        const held = !to && waits ? { to_model: waits.provider, waits_for_yes: waits.host, note: `failover: ${waits.provider} waits for a yes for ${waits.host}; a person says it with: loki doctor --model ${waits.provider} --yes-stand-in` } : {};
        d.onFailover({ stage: opts.stage, from: cur, to, reason: c.reason, evidence: c.evidence, ...(to ? {} : { note: NONE_AVAILABLE }), ...held });
        if (!to) return r;
        tried.add((cur = to));
        r = await runOn(cur, opts);
      }
    },
  };
}
