// The service core: the Octokit App (official `octokit` package: JWT, installation tokens, webhook signature check), the rate-limit-aware client,
// the queue, the two webhook handlers, and the startup pass. Nothing is stored: GitHub already keeps the installations and their repositories.
import { App, Octokit } from "octokit";
import type { Config } from "./config.ts";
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
  /** The App's slug (the install link needs it), from APP_SLUG or one call to GitHub. */
  slug(): Promise<string | undefined>;
}

export function createService(cfg: Config, log: Log, sleep: (ms: number) => Promise<void> = sleepReal): Service {
  const Client = Octokit.defaults({ ...(cfg.hostInfo.api ? { baseUrl: cfg.hostInfo.api } : {}), userAgent: "loki-verify-app", retry: { doNotRetry: [400, 401, 403, 404, 409, 410, 422, 451] } });
  const app = new App({ appId: cfg.appId, privateKey: cfg.privateKey, webhooks: { secret: cfg.webhookSecret }, Octokit: Client as unknown as typeof Octokit });
  const workflow = workflowText({ host: cfg.hostInfo.host, runsOn: cfg.runsOn });
  const rates = new Map<number, Rate>();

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
        await sleep(ms); rate.remaining = null;
      }
      for (let attempt = 0; ; attempt++) {
        try { const res = await request(options); track(res.headers as Record<string, string | undefined>); return res; } catch (e) {
          const err = e as { status?: number; response?: { headers?: Record<string, string | undefined> } };
          track(err.response?.headers);
          const ms = limitWaitMs(err.status, err.response?.headers, e instanceof Error ? e.message : "");
          if (ms === null || attempt >= 3) throw e;
          log("rate-wait", { installation: inst, ms, status: err.status });
          await sleep(ms); rate.remaining = null;
        }
      }
    });
    return o as unknown as Octokit;
  }

  async function handle(inst: number, item: Item): Promise<"drop" | void> {
    let o: Octokit;
    try { o = await octokitFor(inst); } catch (e) {
      if ((e as { status?: number }).status === 404) { log("skipped", { installation: inst, reason: "installation not found, dropping its queue" }); return "drop"; }
      throw e;
    }
    const one = async (info: RepoInfo): Promise<void> => {
      try {
        const out = await openVerifyPr(o, info, { workflow, host: cfg.hostInfo, paceMs: cfg.paceMs, sleep });
        log(out.result === "opened" ? "opened" : "skipped", { installation: inst, repo: info.full_name, ...(out.result === "opened" ? { pr: out.pr } : { reason: out.reason }) });
      } catch (e) { log("error", { installation: inst, repo: info.full_name, error: errText(e) }); }
    };
    if (item.name !== ALL) { await one(item.info ?? { full_name: item.name }); return; }
    // An "all repositories" install: stream the pages and handle each repository as it arrives, so thousands never sit in memory.
    let n = 0;
    for await (const page of o.paginate.iterator("GET /installation/repositories", { per_page: 100 })) {
      for (const r of page.data) {
        n++;
        await one({ full_name: r.full_name, default_branch: r.default_branch, archived: r.archived, disabled: r.disabled, fork: r.fork });
      }
    }
    log("enumerated", { installation: inst, repositories: n });
  }

  const queue = new InstallQueue(handle, { max: MAX_QUEUE, parallel: PARALLEL_INSTALLATIONS, log });

  // Handlers only queue: GitHub gets its 202 at once and the work happens after.
  app.webhooks.on("installation.created", ({ payload }) => {
    const sel = payload.installation.repository_selection, listed = sel === "selected" && Array.isArray(payload.repositories), names = listed ? (payload.repositories ?? []).map((r) => r.full_name) : [];
    log("webhook", { event: "installation.created", installation: payload.installation.id, selection: sel, repositories: names.length });
    queue.push(payload.installation.id, listed ? names.map((name) => ({ name, info: null })) : [{ name: ALL, info: null }]);
  });
  app.webhooks.on("installation_repositories.added", ({ payload }) => {
    const names = payload.repositories_added.map((r) => r.full_name);
    log("webhook", { event: "installation_repositories.added", installation: payload.installation.id, selection: payload.repository_selection, repositories: names.length });
    queue.push(payload.installation.id, payload.repository_selection === "all" ? [{ name: ALL, info: null }] : names.map((name) => ({ name, info: null })));
  });

  let slugP: Promise<string | undefined> | undefined;
  return {
    app, queue,
    async startupPass() {
      let n = 0;
      for await (const { installation } of app.eachInstallation.iterator()) {
        if (installation.suspended_at) { log("skipped", { installation: installation.id, reason: "installation suspended" }); continue; }
        n++; queue.push(installation.id, [{ name: ALL, info: null }]);
      }
      log("startup-pass", { installations: n });
    },
    slug() {
      if (cfg.appSlug) return Promise.resolve(cfg.appSlug);
      slugP ??= app.octokit.request("GET /app").then((r) => (r.data as { slug?: string } | null)?.slug, (e) => { log("error", { reason: "could not read the App slug", error: errText(e) }); slugP = undefined; return undefined; });
      return slugP;
    },
  };
}
