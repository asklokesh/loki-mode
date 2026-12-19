// The Loki verify GitHub App service: GET / (install page), GET /healthz, POST /webhook. `bun src/server.ts`; `--check` renders the workflow
// text and exits (the Dockerfile runs it, so a bundle that cannot load fails the image build, not the first install).
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { errText, jsonLog, type Log } from "./log.ts";
import { createService, type Service } from "./service.ts";
import { workflowText } from "./workflow.ts";

const MAX_BODY = 26 * 1024 * 1024; // GitHub's webhook payload cap is 25 MB
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function installPage(installUrl: string | undefined): string {
  const link = installUrl
    ? `<p><a href="${esc(installUrl)}">Install the App</a>, choose the repositories you want, and a pull request appears in each.</p>`
    : "<p>The install link is not available yet: this service could not read its own App name. Ask whoever runs it to set APP_SLUG.</p>";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki verify</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem;color:#1f2328}code{background:#f0f2f4;padding:.1em .3em;border-radius:3px}</style></head>
<body>
<h1>Loki verify</h1>
<p>Install this GitHub App on the repositories you pick and it opens one pull request in each, adding a single file, <code>.github/workflows/loki-verify.yml</code>, which runs the Loki verify check on every later pull request.</p>
<h2>What it can touch</h2>
<p>To add one file, GitHub makes an App ask for write access to the contents of the repositories you pick, plus their workflow files and pull requests. The service uses that to create one branch named <code>loki/add-verify</code>, commit that one file to it and open one pull request. It reads no other code, never pushes to your default branch, never merges, and keeps no database: GitHub already holds the installation. If you close the pull request it never opens another in that repository.</p>
${link}
<h2>If you will not grant write access</h2>
<p>Run <code>loki verify-pr init --link</code> in a repository, or copy the file yourself. Nothing here is needed for either.</p>
</body></html>
`;
}

export function handler(cfg: Config, svc: Service, log: Log): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return Response.json({ ok: true, waiting: svc.queue.waiting });
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(installPage(await svc.installLink()), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname !== "/webhook") return new Response("not found\n", { status: 404 });
    if (req.method !== "POST") return new Response("method not allowed\n", { status: 405, headers: { allow: "POST" } });
    const sig = req.headers.get("x-hub-signature-256"), name = req.headers.get("x-github-event"), id = req.headers.get("x-github-delivery") ?? "";
    if (!sig) { log("webhook-refused", { reason: "no signature" }); return new Response("signature required\n", { status: 401 }); }
    const text = await req.text();
    if (text.length > MAX_BODY) return new Response("payload too large\n", { status: 413 });
    let valid = false;
    try { valid = await svc.app.webhooks.verify(text, sig); } catch { valid = false; }
    if (!valid) { log("webhook-refused", { reason: "bad signature" }); return new Response("bad signature\n", { status: 401 }); }
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return new Response("bad json\n", { status: 400 }); }
    if (!name) return new Response("event name required\n", { status: 400 });
    try { await svc.app.webhooks.receive({ id, name, payload } as Parameters<typeof svc.app.webhooks.receive>[0]); } catch (e) { log("error", { reason: "webhook handler failed", event: name.slice(0, 60), error: errText(e) }); }
    return new Response("accepted\n", { status: 202 });
  };
}

/** Runs the startup pass until it has succeeded once: nothing else picks up what a lost queue or a missed webhook left behind. */
export async function startupUntilDone(svc: Pick<Service, "startupPass" | "queue">, log: Log, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  for (let wait = 30_000; !svc.queue.stopping; wait = Math.min(wait * 2, 600_000)) {
    try { await svc.startupPass(); return; } catch (e) { log("error", { reason: "startup pass failed", error: errText(e), retry_in_ms: wait }); }
    await Promise.race([sleep(wait), svc.queue.whenStopped]);
  }
}

export function main(argv: string[], env: Record<string, string | undefined>): void {
  if (argv.includes("--check")) {
    const a = workflowText();
    // A server file must carry the runner label and point at no github.com workflow.
    const b = workflowText({ host: "ghe.example.test", runsOn: "ci-check" });
    if (!a.includes("name: Loki verify") || !b.includes("name: Loki verify") || !b.includes("ci-check") || b.includes("asklokesh/loki-mode/.github")) { process.stderr.write("loki-verify-app: --check: the workflow text is wrong\n"); process.exit(1); }
    process.stdout.write("loki-verify-app: --check ok\n");
    return;
  }
  let cfg: Config;
  try { cfg = loadConfig(env); } catch (e) {
    if (e instanceof ConfigError) { process.stderr.write(`loki-verify-app: cannot start: ${e.message}\n`); process.exit(2); }
    throw e;
  }
  let svc: Service;
  try { svc = createService(cfg, jsonLog); } catch (e) {
    if (e instanceof ConfigError) { process.stderr.write(`loki-verify-app: cannot start: ${e.message}\n`); process.exit(2); }
    throw e;
  }
  const server = Bun.serve({ port: cfg.port, maxRequestBodySize: MAX_BODY, fetch: handler(cfg, svc, jsonLog) });
  jsonLog("listening", { port: server.port, host: cfg.hostInfo.host ?? "github.com" });
  void startupUntilDone(svc, jsonLog);
  const stop = (): void => { void server.stop().then(() => svc.queue.stop()).then(() => { jsonLog("stopped"); process.exit(0); }); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}

if (import.meta.main) main(process.argv.slice(2), process.env);
