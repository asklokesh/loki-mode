// GET /v1/providers (CPE-15): which provider CLIs are installed, their versions, which auth env var NAMES are set (never values), and the model tiers.
// Behind the /v1 token guard. Every probe is bounded by a timeout; nothing here reads or returns a secret value.
import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Context } from "hono";
import { probeAllowed, ttlCache, type RouteCtx } from "./index.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { ownerOrg, TenancyError } from "../../db/tenancy.ts";
import { policyFor, sayStandInYes, standInYes, takeStandInYesBack } from "../../db/endpoints.ts";
import { hasTable } from "../../db/migrate.ts";
import { standInHost } from "../../../../../loki-ts/src/runner/providers.ts";
import { resolveModelPolicy } from "../../../../../loki-ts/src/runner/router/policy.ts";
import { PROVIDER_DEFAULT_MODEL } from "../../../../../loki-ts/src/util/claude_model.ts";
import { cleanRule, listed, saidYesIn, sayYes, yesKept } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { IMAGE_PROVIDERS, LOOP_READY_VARS, PROTOCOL_KEYS, PROVIDERS } from "../../../../../loki-ts/src/runner/types.ts";

const ORDER = PROVIDERS; // the CLI's one list (loki-ts/src/runner/types.ts)
const AUTH_ENV: Record<string, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  opencode: ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
  ...PROTOCOL_KEYS,
  loki: LOOP_READY_VARS,
};
const DEFAULT_TIMEOUT_MS = 3000;

export interface ProbeResult { installed: boolean; version: string | null; probe: "ok" | "timeout" | "error" | "not_found" }

function findOnPath(bin: string, pathVar: string): string | null {
  for (const d of pathVar.split(delimiter)) {
    if (!d) continue;
    const p = join(d, bin);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Run `<bin> --version` with a hard timeout. Only a version-looking token is returned, never raw output. */
export function probeCli(bin: string, timeoutMs: number, pathVar = process.env.PATH ?? ""): Promise<ProbeResult> {
  const exe = findOnPath(bin, pathVar);
  if (!exe) return Promise.resolve({ installed: false, version: null, probe: "not_found" });
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: ProbeResult): void => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exe, ["--version"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, NO_COLOR: "1" } });
    } catch {
      return resolve({ installed: true, version: null, probe: "error" });
    }
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ installed: true, version: null, probe: "timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { if (out.length < 2048) out += d.toString("utf8"); });
    child.on("error", () => finish({ installed: true, version: null, probe: "error" }));
    child.on("close", () => {
      const m = /\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.]+)?/.exec(out);
      finish({ installed: true, version: m ? m[0] : null, probe: "ok" });
    });
  });
}

function providersDir(): string | null {
  const cands = [process.env.LOKI_PROVIDERS_DIR, join(import.meta.dir, "../../../../../providers"), join(import.meta.dir, "../../../providers")];
  return cands.find((d): d is string => !!d && existsSync(join(d, "model_catalog.json"))) ?? null;
}

interface CatalogModel { id?: string; alias?: string; tier?: string }
interface CatalogProvider { agent_pins?: Record<string, string>; models?: CatalogModel[]; latest_planning?: string; latest_development?: string; latest_fast?: string }

function loadCatalog(dir: string | null): { providers: Record<string, CatalogProvider>; updated: string | null } {
  if (!dir) return { providers: {}, updated: null };
  try {
    const j = JSON.parse(readFileSync(join(dir, "model_catalog.json"), "utf8"));
    return { providers: j.providers ?? {}, updated: typeof j.updated === "string" ? j.updated : null };
  } catch { return { providers: {}, updated: null }; }
}

export async function listProviders(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
  // the same "cannot" list `loki doctor` prints for each agent; the PATH probe is left out, this route does its own
  const { agentRows } = await import("../../../../../loki-ts/src/commands/doctor.ts");
  const cannot = new Map<string, string[]>((await agentRows(async () => null)).map((r) => [r.name, r.cannot]));
  const cat = loadCatalog(providersDir());
  const agents: readonly string[] = IMAGE_PROVIDERS, names = [...ORDER, ...agents];
  const rows = await Promise.all(names.map(async (name) => {
    const inImage = agents.includes(name); // in the sandbox image at its pinned version, never on this machine's PATH
    const probe: ProbeResult = inImage ? { installed: false, version: cat.providers[name]?.agent_pins?.[name] ?? null, probe: "not_found" } : await probeCli(name, timeoutMs);
    const envNames = AUTH_ENV[name] ?? [];
    const envSet = envNames.filter((n) => (process.env[n] ?? "") !== "");
    const cp = cat.providers[name];
    const tiers: Record<string, string | null> = cp
      ? { planning: cp.latest_planning ?? null, development: cp.latest_development ?? null, fast: cp.latest_fast ?? null }
      : {};
    const models = (cp?.models ?? []).filter((m) => m.id).map((m) => ({ id: m.id as string, alias: m.alias ?? null, tier: m.tier ?? null }));
    return {
      id: name,
      installed: probe.installed,
      ...(inImage ? { in_image: true } : {}),
      version: probe.version,
      probe: probe.probe,
      auth_env_names: envNames,
      auth_env_set: envSet,
      auth_present: envSet.length > 0,
      tiers,
      models,
      cannot: cannot.get(name) ?? [],
    };
  }));
  return { providers: rows, catalog_updated: cat.updated, probe_timeout_ms: timeoutMs };
}

/** What each provider was used for, from the runs this Hub holds for the caller's organisation (S13): how many runs, on which models, and when one last wrote an event,
 *  which is when the provider last answered. A provider no run used has no entry. The owner of the Hub sees every run. */
export interface ProviderUse { runs: number; last_answered_at: string | null; models: { model: string; runs: number }[]; is_default: boolean }
export function providerUse(sqlite: Database, org: string | null, defaultName: string): Record<string, ProviderUse> {
  const rows = sqlite.query(`select provider, model, count(*) n, max(coalesce(last_event_at, ended_at, started_at)) at from runs where provider is not null and provider != ''${org === null ? "" : " and org_id = ?"} group by provider, model`).all(...(org === null ? [] : [org])) as { provider: string; model: string | null; n: number; at: string | null }[];
  const out: Record<string, ProviderUse> = {};
  for (const r of rows) {
    const u = (out[r.provider] ??= { runs: 0, last_answered_at: null, models: [], is_default: r.provider === defaultName });
    u.runs += r.n;
    if (r.at && (!u.last_answered_at || r.at > u.last_answered_at)) u.last_answered_at = r.at;
    if (r.model) u.models.push({ model: r.model, runs: r.n });
  }
  for (const u of Object.values(out)) u.models.sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
  return out;
}

// ---- who steps in when a model stops (E5): the order the repository's policy file gives, and which hosts a person said yes to ----
export interface StandInsAnswer {
  from: string;
  when_stops: string;
  can_say_yes: boolean;
  error: string | null;
  roles: { role: string; name: string; order: { model: string; endpoint: string | null; yes: "said" | "needed" | "not needed" }[] }[];
  /** Every other host a person said yes to, so each yes can be taken back here. */
  also: string[];
}
/** Whether this person may give or take back a yes: the owner, or an administrator of the organisation. Never an agent or a service. */
export const maySayYes = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (!isAgentActor(a) && a.kind !== "service" && a.scopes.includes("org:admin")); };
/** Whether a person said yes to this host for the runs of this organisation: the one reading the run itself is given. */
export const yesIsSaid = (db: RouteCtx["db"], org: string | null, host: string): boolean => saidYesIn(policyFor(db, org), host, yesKept());
const NEXT_AGENT = `the next agent installed on that machine (${PROVIDERS.join(", then ")}) takes over with its own model. One on another host is passed over until a person says yes to that host. Each is asked once until its limit resets. When none is left, the run ends, keeps what it did and says so in Needs you, where a yes can be given. LOKI_FAILOVER=0 turns that off.`;
const whenStops = (listed: boolean): string => `When the model that builds stops answering, ${listed ? `the next one in this list takes over. One on another host is passed over until a person says yes to that host, and while one waits for that yes no other agent gets the code. When every model of the list has stopped, ${NEXT_AGENT}` : NEXT_AGENT}`;

export function mount(ctx: RouteCtx): void {
  const cached = ttlCache<unknown>();
  ctx.app.get("/v1/providers", async (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback only without a token" }, 403);
    const t = Number.parseInt(process.env.LOKI_PROVIDER_PROBE_TIMEOUT_MS ?? "", 10);
    const ms = t > 0 ? t : DEFAULT_TIMEOUT_MS;
    const read = (await cached(String(ms), () => listProviders(ms))) as { providers: { id: string }[] } & Record<string, unknown>;
    // the machine's probe is shared; what the runs show is the caller's own organisation's, so it is added here and never cached
    const a = currentActor(), use = providerUse(ctx.db.$client, a && a.kind !== "owner" ? a.orgId : null, process.env["LOKI_PROVIDER"] || "claude");
    return c.json({ ...read, providers: read.providers.map((p) => ({ ...p, use: use[p.id] ?? null })) });
  });
  const orgOf = (c: Context): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : c.req.query("org") || ownerOrg(ctx.db) || null; };
  const answer = (org: string | null): StandInsAnswer => {
    const adapter = process.env["LOKI_PROVIDER"] || "claude";
    const m = resolveModelPolicy({ env: process.env, adapter, runModel: PROVIDER_DEFAULT_MODEL, repoDir: ctx.repoDir });
    const can = maySayYes(), hosts = [...new Set([...standInYes(ctx.db, org), ...(org ? [] : yesKept())])];
    if ("error" in m) return { from: "", when_stops: whenStops(false), can_say_yes: can, error: m.error, roles: [], also: hosts };
    const policy = policyFor(ctx.db, org);
    // Only the build has stand-ins, and only from a list a person wrote in the policy file: the checkers never move to another model by themselves
    const list = m.source === "file" ? m.build : [];
    const order = list.map((model, i) => {
      const endpoint = standInHost(adapter, model), before = i === 0 ? null : standInHost(adapter, list[i - 1]!);
      return { model, endpoint, yes: i === 0 || endpoint === null || endpoint === before ? "not needed" as const : saidYesIn(policy, endpoint, yesKept()) ? "said" as const : "needed" as const };
    });
    const roles = order.length > 0 ? [{ role: "build", name: "Building", order }] : [];
    return { from: m.file ? `${m.file} (model_policy)` : m.basis, when_stops: whenStops(order.length > 0), can_say_yes: can, error: null, roles, also: hosts.filter((h) => !order.some((o) => o.endpoint !== null && listed(o.endpoint, [h]))) };
  };
  ctx.app.get("/v1/providers/stand-ins", (c) => c.json(answer(orgOf(c))));
  // A yes is a person's: JSON only, never an agent or a service. Every yes and every taking back leaves one audit row.
  const change = async (c: Context, said: boolean): Promise<Response> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const a = currentActor();
    if (a && (isAgentActor(a) || a.kind === "service")) return c.json({ error: "An agent cannot do this for a person.", code: "agent_refused" }, 403);
    let body: { host?: unknown } = {};
    try { body = JSON.parse(await c.req.text()) as { host?: unknown }; } catch { /* answered below */ }
    const org = orgOf(c), host = typeof body.host === "string" ? cleanRule(body.host) : null, kind = said ? "stand_in.yes" : "stand_in.yes_removed";
    const detail = (say: string): string => JSON.stringify({ trace_id: null, source: null, run: null, goal: null, work: null, session: null, say });
    if (host === null) return c.json({ error: "host must be a host name such as llm.example.com, with a port when only that port is meant: no scheme, user or path" }, 400);
    if (!hasTable(ctx.db.$client, "stand_in_yes")) return c.json({ error: "This Hub has not been updated to keep a yes yet." }, 409);
    try {
      const was = standInYes(ctx.db, org).includes(host);
      if (said) sayStandInYes(ctx.db, org, host, actorLabel()); else takeStandInYesBack(ctx.db, org, host);
      if (!org) sayYes(host, process.env, said); // with no organisation a run reads this machine's own file, the one `loki doctor --yes-stand-in` writes
      audit(ctx.db, { kind, target: host, result: "ok", org, detail: detail(said ? `Yes to a stand-in model on ${host}${was ? " (it was already said)" : ""}.` : `Yes to a stand-in model on ${host} taken back.`) });
      return c.json({ ...answer(org), say: said ? `Yes recorded. Code may go to ${host}.` : `Taken back. Code no longer goes to ${host}.` });
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(ctx.db, { kind, target: host, result: "refused", org, detail: detail(e.message) });
      return c.json({ error: e.message }, 400);
    }
  };
  ctx.app.post("/v1/providers/stand-ins/yes", (c) => change(c, true));
  ctx.app.delete("/v1/providers/stand-ins/yes", (c) => change(c, false));
}
