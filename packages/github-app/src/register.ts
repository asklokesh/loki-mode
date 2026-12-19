// `bun run register`: registers the App from a manifest, on github.com or on a company's GitHub Enterprise Server (GH_HOST). It serves one page on
// 127.0.0.1, which posts the manifest to GitHub from the person's browser; GitHub redirects back with a one-time code; the code is exchanged for
// the App id, private key and webhook secret, which go to a file with mode 600 that the person names. Nothing secret is printed or logged.
import { Octokit } from "octokit";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { hostInfo, installUrl } from "./config.ts";
import { manifest } from "./manifest.ts";

const USAGE = `Usage: bun run register -- --url https://where-the-service-runs.example --out ./loki-verify-app.env [--org ORG] [--name NAME] [--private]
  --url      the public address GitHub will send webhooks to (the service's own address, without /webhook)
  --out      a new file for the credentials (mode 600; refused if it exists)
  --org      register under this organization instead of your own account
  --name     the App name (default "Loki verify"; GitHub names are unique)
  --private  only the account that owns the App can install it (default: anyone can)
GH_HOST=ghe.example.com registers on a company's GitHub Enterprise Server instead of github.com.
Serves a page on 127.0.0.1 only; open the printed address, click the button, approve on GitHub. Prints no secret.
`;
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function parseArgs(argv: string[]): { url?: string; out?: string; org?: string; name: string; isPublic: boolean; help: boolean; error?: string } {
  const r: ReturnType<typeof parseArgs> = { name: "Loki verify", isPublic: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, next = (): string | undefined => argv[++i];
    if (a === "--help" || a === "-h") r.help = true;
    else if (a === "--private") r.isPublic = false;
    else if (a === "--url") { const v = next(); if (v) r.url = v; else r.error = "--url needs a value"; }
    else if (a === "--out") { const v = next(); if (v) r.out = v; else r.error = "--out needs a value"; }
    else if (a === "--org") { const v = next(); if (v) r.org = v; else r.error = "--org needs a value"; }
    else if (a === "--name") { const v = next(); if (v) r.name = v; else r.error = "--name needs a value"; }
    else if (a !== "--") r.error = `unknown argument: ${a}`;
  }
  return r;
}

/** The credentials file: one KEY=value per line, no quotes, the key on one line with literal backslash-n (docker --env-file and the service both read it). */
export function envFile(c: { id: number; slug: string; pem: string; webhook_secret: string }, host: string | undefined): string {
  return [`# Loki verify GitHub App credentials. Keep this file private (mode 600) and out of version control.`, `APP_ID=${c.id}`, `APP_SLUG=${c.slug}`, `WEBHOOK_SECRET=${c.webhook_secret}`,
    `PRIVATE_KEY=${c.pem.trim().replace(/\r?\n/g, "\\n")}`, ...(host ? [`GH_HOST=${host}`] : [])].join("\n") + "\n";
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const a = parseArgs(argv);
  if (a.help) { process.stdout.write(USAGE); return 0; }
  if (a.error || !a.url || !a.out) { process.stderr.write(`${a.error ?? "--url and --out are required"}\n\n${USAGE}`); return 2; }
  let hi;
  try { hi = hostInfo(env["GH_HOST"]); new URL(a.url); if (!/^https?:\/\//i.test(a.url)) throw new Error("--url must start with http:// or https://"); } catch (e) { process.stderr.write(`${(e as Error).message}\n`); return 2; }
  // The file is made before anything is registered: the one-time code and the key exist only once, so a path that cannot be written must fail now.
  let fd: number;
  try { fd = openSync(a.out, "wx", 0o600); } catch (e) {
    process.stderr.write((e as { code?: string }).code === "EEXIST" ? `${a.out} already exists; name a new file so no credentials are overwritten\n` : `cannot create ${a.out}: ${(e as Error).message.split("\n")[0]}\n`);
    return 2;
  }
  let wrote = false, closed = false;

  const state = randomBytes(16).toString("hex");
  let done = false;
  let finish: (code: number) => void = () => {};
  const finished = new Promise<number>((r) => { finish = r; });
  let port = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: Number(env["REGISTER_PORT"] ?? 0),
    async fetch(req) {
      const u = new URL(req.url), host = req.headers.get("host") ?? "";
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return new Response("wrong host\n", { status: 400 }); // DNS rebinding guard
      const redirectUrl = `http://127.0.0.1:${port}/callback`;
      if (req.method === "GET" && u.pathname === "/") {
        const action = `${hi.web}${a.org ? `/organizations/${encodeURIComponent(a.org)}` : ""}/settings/apps/new?state=${state}`;
        const m = JSON.stringify(manifest({ name: a.name, url: a.url!, redirectUrl, isPublic: a.isPublic }));
        return new Response(`<!doctype html><meta charset="utf-8"><title>Register Loki verify</title><body style="font:16px system-ui;max-width:40rem;margin:3rem auto">
<h1>Register the Loki verify GitHub App</h1><p>This posts the App manifest to ${esc(hi.web)}. GitHub shows you what it will create and asks you to confirm.</p>
<form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(m)}"><button type="submit">Register on ${esc(new URL(hi.web).host)}</button></form></body>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (req.method === "GET" && u.pathname === "/callback") {
        const got = Buffer.from(u.searchParams.get("state") ?? ""), want = Buffer.from(state);
        if (got.length !== want.length || !timingSafeEqual(got, want)) return new Response("state does not match; start again from the first page\n", { status: 400 });
        const code = u.searchParams.get("code");
        if (!code || done) return new Response("no code, or already used\n", { status: 400 });
        done = true;
        try {
          const ox = new Octokit({ ...(hi.api ? { baseUrl: hi.api } : {}), userAgent: "loki-verify-app-register" });
          const c = (await ox.request("POST /app-manifests/{code}/conversions", { code })).data as { id: number; slug: string; pem: string; webhook_secret: string; html_url?: string };
          try { writeSync(fd, envFile(c, hi.host && hi.web.startsWith("http://") ? hi.web : hi.host)); wrote = true; } finally { closeSync(fd); closed = true; }
          process.stdout.write(`Registered App ${c.slug} (id ${c.id}).\nWrote ${a.out} (mode 600): APP_ID, APP_SLUG, WEBHOOK_SECRET, PRIVATE_KEY${hi.host ? ", GH_HOST" : ""}. Nothing secret was printed.\nInstall link: ${c.html_url ? `${c.html_url.replace(/\/+$/, "")}/installations/new` : installUrl(hi, c.slug)}\nNext: run the service with these values in its environment (packages/github-app/README.md).\n`);
          setTimeout(() => finish(0), 200);
          return new Response("Registered. The credentials were written to the file you named. You can close this tab.\n");
        } catch (e) {
          process.stderr.write(`registration failed: ${(e as { status?: number }).status ?? ""} ${e instanceof Error ? e.message.split("\n")[0]!.slice(0, 160) : "unknown error"}\n`);
          setTimeout(() => finish(1), 200);
          return new Response("Registration failed; see the terminal.\n", { status: 502 });
        }
      }
      return new Response("not found\n", { status: 404 });
    },
  });
  port = server.port as number;
  process.stdout.write(`Open http://127.0.0.1:${port}/ in your browser to register on ${hi.web}.\n`);
  for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => finish(wrote ? 0 : 130)); // Ctrl-C: the empty file is removed below
  const code = await finished;
  void server.stop();
  if (!wrote) { if (!closed) closeSync(fd); try { unlinkSync(a.out); } catch { /* nothing to remove */ } }
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
