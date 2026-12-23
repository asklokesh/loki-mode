// Where a preview runs. The local stand-in starts the app's own command with no secret in its environment and serves a loopback-only proxy that adds the
// Point script to html answers. New file: nothing owned a place where a preview runs.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckResult } from "../runner/box/conformance.ts";
import { POINT_SCRIPT, readPoint, type Point } from "./point.ts";

export interface PreviewHost { name: string; up(dir: string, command: string, port: number): Promise<{ address: string; stop(): Promise<void> }> }
export type OnPoint = (p: Point) => Promise<{ ok: boolean; say: string }>;

const TAG = '<script src="/__loki/point.js"></script>';
const freePort = (): Promise<number> => new Promise((ok, no) => {
  const s = createTcp();
  s.once("error", no);
  s.listen(0, "127.0.0.1", () => {
    const a = s.address();
    const port = a && typeof a === "object" ? a.port : 0;
    s.close(() => ok(port));
  });
});

function answer(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A point from the page: only from this preview's own origin. */
function takePoint(req: IncomingMessage, res: ServerResponse, origin: string[], onPoint: OnPoint): void {
  if (!origin.includes(String(req.headers.origin ?? "")) || !String(req.headers["content-type"] ?? "").startsWith("application/json")) return answer(res, 403, { error: "A point is sent by the preview's own page." });
  let raw = "";
  req.on("data", (d) => {
    raw += String(d);
    if (raw.length > 20_000) req.destroy();
  });
  req.on("end", () => {
    let body: unknown = null;
    try { body = JSON.parse(raw); } catch { /* read below as a refused point */ }
    const p = readPoint(body);
    if ("error" in p) return answer(res, 400, p);
    onPoint(p).then((r) => answer(res, r.ok ? 200 : 409, r.ok ? { say: r.say } : { error: r.say }), () => answer(res, 502, { error: "The point could not be kept." }));
  });
}

export function localHost(onPoint: OnPoint): PreviewHost {
  return {
    name: "local",
    async up(dir, command, port) {
      let appPort = await freePort();
      const env: Record<string, string> = { PORT: String(appPort) };
      if (process.env["PATH"]) env["PATH"] = process.env["PATH"];
      if (process.env["HOME"]) env["HOME"] = process.env["HOME"];
      const child = spawn("sh", ["-c", command], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let exited = false;
      child.on("exit", () => { exited = true; });
      // An app that ignores PORT names its own loopback address in what it prints.
      const listen = (d: Buffer): void => {
        process.stdout.write(d);
        const m = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})/.exec(String(d).replace(/\x1b\[[0-9;]*m/g, ""));
        if (m) appPort = Number(m[1]);
      };
      child.stdout?.on("data", listen);
      child.stderr?.on("data", listen);
      const kill = (): void => {
        if (!exited && child.pid) {
          try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
        }
      };
      let origins: string[] = [];
      let hosts: string[] = [];
      const server = createServer((req, res) => {
        if (!hosts.includes(String(req.headers.host ?? ""))) return answer(res, 403, { error: "This preview answers on this machine only." });
        const path = (req.url ?? "/").split("?")[0];
        if (path === "/__loki/point.js") {
          res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
          return void res.end(POINT_SCRIPT);
        }
        if (path === "/__loki/point" && req.method === "POST") return takePoint(req, res, origins, onPoint);
        const out = request({ host: "localhost", port: appPort, method: req.method, path: req.url, headers: { ...req.headers, "accept-encoding": "identity" } }, (up) => {
          if (!String(up.headers["content-type"] ?? "").includes("text/html")) {
            res.writeHead(up.statusCode ?? 502, up.headers);
            return void up.pipe(res);
          }
          const parts: Buffer[] = [];
          up.on("data", (d: Buffer) => parts.push(d));
          up.on("end", () => {
            const html = Buffer.concat(parts).toString("utf8");
            const at = html.lastIndexOf("</body>");
            const body = at < 0 ? html + TAG : html.slice(0, at) + TAG + html.slice(at);
            const headers = { ...up.headers };
            delete headers["content-length"];
            delete headers["transfer-encoding"];
            delete headers["etag"];
            res.writeHead(up.statusCode ?? 200, headers);
            res.end(req.method === "HEAD" ? undefined : body);
          });
        });
        out.on("error", () => answer(res, 502, { error: "The app is not answering yet. Reload in a moment." }));
        req.pipe(out);
      });
      // Live reload of a dev server: pass the upgrade through to the app.
      server.on("upgrade", (req, socket, head) => {
        if (!hosts.includes(String(req.headers.host ?? ""))) return void socket.destroy();
        const up = connect(appPort, "localhost", () => {
          const lines = Object.entries(req.headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
          up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
          up.write(head);
          up.pipe(socket);
          socket.pipe(up);
        });
        up.on("error", () => socket.destroy());
        socket.on("error", () => up.destroy());
      });
      try {
        await new Promise<void>((ok, no) => {
          server.once("error", no);
          server.listen(port, "127.0.0.1", () => ok());
        });
      } catch (e) {
        kill();
        throw e;
      }
      const a = server.address();
      const mine = a && typeof a === "object" ? a.port : port;
      hosts = [`127.0.0.1:${mine}`, `localhost:${mine}`];
      origins = hosts.map((h) => `http://${h}`);
      // No time limit: wait while the command is alive, for the person to stop.
      for (;;) {
        if (exited) {
          server.close();
          throw new Error(`the command ended before the app answered: ${command}`);
        }
        try {
          await fetch(`http://localhost:${appPort}/`);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      return {
        address: `http://127.0.0.1:${mine}`,
        async stop() {
          kill();
          server.closeAllConnections();
          server.close();
        },
      };
    },
  };
}

/** What any preview host must hold. Written, not run. */
export async function conformance(h: PreviewHost): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const check = (id: number, name: string, ok: boolean, why: string): void => { out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : why }); };
  const dir = mkdtempSync(join(tmpdir(), "loki-preview-check-"));
  writeFileSync(join(dir, "app.js"), 'require("node:http").createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<body>env:" + Object.keys(process.env).join(",") + "</body>"); }).listen(Number(process.env.PORT));\n');
  try {
    const p = await h.up(dir, "node app.js", 0);
    try {
      const html = await (await fetch(p.address)).text();
      check(1, "html answers carry the Point script", html.includes("/__loki/point.js"), "no script tag");
      check(2, "the app's environment has no secret", !/TOKEN|SECRET|KEY|PASSWORD/i.test(html), "a secret-shaped name reached the app");
      check(3, "the address is loopback", /^http:\/\/(127\.0\.0\.1|localhost):/.test(p.address), p.address);
    } finally {
      await p.stop();
    }
    const after = await fetch(p.address).then(() => true, () => false);
    check(4, "stop ends the preview", !after, "the address still answers");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}
