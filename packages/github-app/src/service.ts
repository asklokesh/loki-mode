// The service core: the Octokit App (official `octokit` package: JWT, installation tokens, webhook signature check), the rate-limit-aware client,
// the queue, the two webhook handlers, and the startup pass. Nothing is stored: GitHub already keeps the installations and their repositories.
import { App, Octokit } from "octokit";
import { lstatSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { incidentProviderPin, type IncidentProvider, type IncidentProviderScope } from "../../../loki-ts/src/util/code_host.ts";
import { incidentConnectorHandler, openIncidentAuthority } from "../../../loki-ts/src/util/incident_connector.ts";
import { installUrl, type Config } from "./config.ts";
import { errText, type Log } from "./log.ts";
import { ALL, InstallQueue, type Item } from "./queue.ts";
import { openVerifyPr, type RepoInfo } from "./repos.ts";
import { workflowText } from "./workflow.ts";

const MAX_QUEUE = 20000, PARALLEL_INSTALLATIONS = 4, MAX_RATE_WAIT_MS = 3_600_000, LOW_REMAINING = 10;
const sleepReal = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Rate { remaining: number | null; reset: number | null }
/** How long to wait before retrying a response that GitHub refused for rate reasons, or null when it was refused for another reason. */
export function limitWaitMs(status: number | undefined, headers: Record<string, string | undefined> | undefined, message: string, now = Date.now()): number | null {
  if (status !== 403 && status !== 429) return null;
  const ra = Number(headers?.["retry-after"]);
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000 + 250, MAX_RATE_WAIT_MS);
  const reset = Number(headers?.["x-ratelimit-reset"]);
  if (headers?.["x-ratelimit-remaining"] === "0" && Number.isFinite(reset)) return Math.min(Math.max(reset * 1000 - now, 0) + 500, MAX_RATE_WAIT_MS);
  if (/rate limit|abuse/i.test(message)) return 60_000;
  return null;
}

export interface Service {
  app: App;
  queue: InstallQueue;
  /** Reads every installation from GitHub and queues all their repositories; opens only missing pull requests, so it is safe on every start. */
  startupPass(): Promise<void>;
  /** The link that installs the App, from APP_SLUG or one call to GitHub (which gives the App's own page address); undefined when neither is known. */
  installLink(): Promise<string | undefined>;
}

type IncidentReaders = [cfg: Pick<Config, "appId" | "hostInfo">, app: Pick<Octokit, "request">,
  installation: Pick<Octokit, "request"> & { installationId: number }];

function incidentReaderScope(scope: IncidentProviderScope, { appId, hostInfo }: IncidentReaders[0],
    app: IncidentReaders[1], installation: IncidentReaders[2]) {
  const pin = incidentProviderPin(scope), web = hostInfo.web, api = hostInfo.api;
  if (!pin || !api || pin.host !== hostInfo.host || pin.app_id !== appId || pin.installation_id !== installation.installationId ||
      web !== "https://" + pin.host || api !== web + "/api/v3" ||
      app.request.endpoint.DEFAULTS.baseUrl !== api || installation.request.endpoint.DEFAULTS.baseUrl !== api) return null;
  return { pin, web, api };
}

/** Inject already authenticated App and installation readers for one server-side enrollment.
 * This performs only metadata GETs. It never starts the service or falls back to webhook inventory. */
export function incidentIdentityProvider(...readers: IncidentReaders): IncidentProvider {
  const [, app, installation] = readers;
  return async (scope, signal) => {
    try {
      const current = incidentReaderScope(scope, ...readers);
      if (!current || signal.aborted) return null;
      const { pin, web, api } = current;
      const [owner, repo] = pin.repo.split("/");
      if (!owner || !repo) return null;
      const params = { owner, repo, baseUrl: api, headers: { "cache-control": "no-cache, no-store" },
        request: { signal, redirect: "error" as const, retries: 0 } };
      const fresh = (r: { status: number; url: string; headers: Record<string, string | number | undefined> }, suffix: string) =>
        !signal.aborted && r.status === 200 && r.url === api + "/repos/" + pin.repo + suffix &&
        (r.headers.age === undefined || r.headers.age === "0" || r.headers.age === 0) &&
        typeof r.headers.date === "string" && Math.abs(Date.now() - Date.parse(r.headers.date)) <= 60_000;
      // A readable repository alone does not prove the App is still installed for it.
      const membership = async () => {
        const response = await app.request("GET /repos/{owner}/{repo}/installation", params);
        const i = response.data;
        if (!fresh(response, "/installation") || i.id !== pin.installation_id || i.app_id !== pin.app_id ||
            i.target_type !== "Organization" || i.target_id !== pin.account_id || !i.account || i.account.id !== pin.account_id ||
            !("login" in i.account) || i.account.login.toLowerCase() !== owner ||
            i.suspended_at !== null || i.suspended_by !== null || !["all", "selected"].includes(i.repository_selection) ||
            typeof i.updated_at !== "string" || !Number.isFinite(Date.parse(i.updated_at))) return null;
        return i.repository_selection + "/" + i.updated_at;
      };
      const before = await membership();
      if (!before || signal.aborted) return null;
      const response = await installation.request("GET /repos/{owner}/{repo}", params);
      const r = response.data;
      if (!fresh(response, "") || r.archived !== false || r.disabled !== false || r.id !== pin.repository_id ||
          r.owner.id !== pin.account_id || r.owner.login.toLowerCase() !== owner || r.name.toLowerCase() !== repo ||
          r.full_name.toLowerCase() !== pin.repo || r.html_url !== web + "/" + r.full_name) return null;
      return await membership() === before ? pin : null;
    } catch { return null; }
  };
}

/** Explicit opt-in for an operator embedding existing authenticated readers.
 * The caller owns shutdown. Never replace even a stale socket or start a webhook service. */
export async function listenForIncidentReads(dir: string, keyPin: string, ...readers: IncidentReaders): Promise<Server> {
  const authority = openIncidentAuthority(dir, keyPin), enrolled = authority?.current();
  if (!authority || !enrolled || authority.socket !== join(dir, "incident.sock") ||
      process.platform === "win32" || Buffer.byteLength(authority.socket) > 103)
    throw new Error("A current private incident enrollment and short local socket path are required.");
  if (!incidentReaderScope(enrolled.scope, ...readers) || lstatSync(authority.socket, { throwIfNoEntry: false }))
    throw new Error("Incident enrollment, installation or local socket could not be confirmed.");
  const server = createServer(incidentConnectorHandler(authority, incidentIdentityProvider(...readers)));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(authority.socket, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    const socket = lstatSync(authority.socket);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || authority.current()?.digest !== enrolled.digest)
      throw new Error("Incident socket or enrollment changed during startup.");
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}

export function createService(cfg: Config, log: Log, sleep: (ms: number) => Promise<void> = sleepReal): Service {
  // 403 and 429 are not the retry plugin's: it ignores Retry-After, and limitWaitMs below waits as long as GitHub says.
  const Client = Octokit.defaults({ ...(cfg.hostInfo.api ? { baseUrl: cfg.hostInfo.api } : {}), userAgent: "loki-verify-app", throttle: { enabled: false }, retry: { doNotRetry: [400, 401, 403, 404, 409, 410, 422, 429, 451] } });
  const app = new App({ appId: cfg.appId, privateKey: cfg.privateKey, webhooks: { secret: cfg.webhookSecret }, Octokit: Client as unknown as typeof Octokit });
  const workflow = workflowText({ host: cfg.hostInfo.host, runsOn: cfg.runsOn });
  const rates = new Map<number, Rate>();
  // The queue is made below; handlers and waits reach it only after it exists.
  let queue: InstallQueue;
  const sleepOrStop = (ms: number): Promise<void> => Promise.race([sleep(ms), queue.whenStopped]);

  // Each installation client reads GitHub's rate headers, waits when the quota is nearly spent, and waits and retries when GitHub says to slow down.
  async function octokitFor(inst: number): Promise<Octokit> {
    const o = await app.getInstallationOctokit(inst);
    const rate = rates.get(inst) ?? { remaining: null, reset: null };
    rates.set(inst, rate);
    const track = (h: Record<string, string | undefined> | undefined): void => {
      const rem = Number(h?.["x-ratelimit-remaining"]), rs = Number(h?.["x-ratelimit-reset"]);
      if (h?.["x-ratelimit-remaining"] !== undefined && Number.isFinite(rem)) rate.remaining = rem;
      if (h?.["x-ratelimit-reset"] !== undefined && Number.isFinite(rs)) rate.reset = rs;
    };
    o.hook.wrap("request", async (request, options) => {
      if (rate.remaining !== null && rate.remaining <= LOW_REMAINING && rate.reset !== null && rate.reset * 1000 > Date.now()) {
        const ms = Math.min(rate.reset * 1000 - Date.now() + 500, MAX_RATE_WAIT_MS);
        log("rate-wait", { installation: inst, ms });
        await sleepOrStop(ms); rate.remaining = null;
        if (queue.stopping) throw new Error("the service is stopping");
      }
      for (let attempt = 0; ; attempt++) {
        try { const res = await request(options); track(res.headers as Record<string, string | undefined>); return res; } catch (e) {
          const err = e as { status?: number; response?: { headers?: Record<string, string | undefined> } };
          track(err.response?.headers);
          const ms = limitWaitMs(err.status, err.response?.headers, e instanceof Error ? e.message : "");
          if (ms === null || attempt >= 3) throw e;
          log("rate-wait", { installation: inst, ms, status: err.status });
          await sleepOrStop(ms); rate.remaining = null;
          if (queue.stopping) throw e;
        }
      }
    });
    return o as unknown as Octokit;
  }

  async function handle(inst: number, item: Item): Promise<"drop" | void> {
    let o: Octokit;
    try { o = await octokitFor(inst); await (o as unknown as { auth: (a: { type: string }) => Promise<unknown> }).auth({ type: "installation" }); } catch (e) {
      if ((e as { status?: number }).status === 404) { log("skipped", { installation: inst, reason: "installation not found, dropping its queue" }); return "drop"; }
      throw e;
    }
    const one = async (info: RepoInfo): Promise<void> => {
      try {
        const out = await openVerifyPr(o, info, { workflow, host: cfg.hostInfo, paceMs: cfg.paceMs, sleep: sleepOrStop });
        log(out.result === "opened" ? "opened" : "skipped", { installation: inst, repo: info.full_name, ...(out.result === "opened" ? { pr: out.pr } : { reason: out.reason }) });
      } catch (e) { log("error", { installation: inst, repo: info.full_name, error: errText(e) }); }
    };
    if (item.name !== ALL) { await one({ full_name: item.name }); return; }
    // An "all repositories" install: stream the pages and handle each repository as it arrives, so thousands never sit in memory.
    let n = 0;
    for await (const page of o.paginate.iterator("GET /installation/repositories", { per_page: 100 })) {
      for (const r of page.data) {
        if (queue.stopping) { log("skipped", { installation: inst, reason: "stopping", enumerated: n }); return; }
        n++;
        await one({ full_name: r.full_name, default_branch: r.default_branch, archived: r.archived, disabled: r.disabled, fork: r.fork });
      }
    }
    log("enumerated", { installation: inst, repositories: n });
  }

  queue = new InstallQueue(handle, { max: MAX_QUEUE, parallel: PARALLEL_INSTALLATIONS, log });

  // Handlers only queue: GitHub gets its 202 at once and the work happens after.
  app.webhooks.on("installation.created", ({ payload }) => {
    const sel = payload.installation.repository_selection, listed = sel === "selected" && Array.isArray(payload.repositories), names = listed ? (payload.repositories ?? []).map((r) => r.full_name) : [];
    log("webhook", { event: "installation.created", installation: payload.installation.id, selection: sel, repositories: names.length });
    queue.push(payload.installation.id, listed ? names.map((name) => ({ name })) : [{ name: ALL }]);
  });
  app.webhooks.on("installation_repositories.added", ({ payload }) => {
    const names = payload.repositories_added.map((r) => r.full_name);
    log("webhook", { event: "installation_repositories.added", installation: payload.installation.id, selection: payload.repository_selection, repositories: names.length });
    queue.push(payload.installation.id, payload.repository_selection === "all" ? [{ name: ALL }] : names.map((name) => ({ name })));
  });

  // An uninstalled or suspended installation has nothing left to do: its token requests would only fail one repository at a time.
  for (const ev of ["installation.deleted", "installation.suspend"] as const) {
    app.webhooks.on(ev, ({ payload }) => { log("webhook", { event: ev, installation: payload.installation.id }); queue.drop(payload.installation.id); });
  }

  // A suspension dropped whatever was queued, and the startup pass skips a suspended installation: look at all of it again. Repositories that already
  // have the pull request or the branch are left alone (repos.ts).
  app.webhooks.on("installation.unsuspend", ({ payload }) => {
    log("webhook", { event: "installation.unsuspend", installation: payload.installation.id });
    queue.push(payload.installation.id, [{ name: ALL }]);
  });

  let linkP: Promise<string | undefined> | undefined;
  return {
    app, queue,
    async startupPass() {
      let n = 0;
      for await (const { installation } of app.eachInstallation.iterator()) {
        if (installation.suspended_at) { log("skipped", { installation: installation.id, reason: "installation suspended" }); continue; }
        n++; queue.push(installation.id, [{ name: ALL }]);
      }
      log("startup-pass", { installations: n });
    },
    installLink() {
      if (cfg.appSlug) return Promise.resolve(installUrl(cfg.hostInfo, cfg.appSlug));
      linkP ??= app.octokit.request("GET /app").then((r) => {
        const d = r.data as { slug?: string; html_url?: string } | null;
        return d?.html_url ? `${d.html_url.replace(/\/+$/, "")}/installations/new` : d?.slug ? installUrl(cfg.hostInfo, d.slug) : undefined;
      }, (e) => { log("error", { reason: "could not read the App's address", error: errText(e) }); linkP = undefined; return undefined; });
      return linkP;
    },
  };
}
