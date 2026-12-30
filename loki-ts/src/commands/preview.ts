// loki control preview: bring up an app's own preview with Point on it, list previews, take one down. New file: no command owned a preview.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { originRepo } from "../integrations/delivery.ts";
import { cleanStart, localHost } from "../ship/preview_host.ts";
import { hubHeaders } from "../util/credential_env.ts";

const USAGE = `Usage: loki control preview <command>
  up [<dir>] [--work ID] [--commit SHA]
                                   Start one commit from a clean copy with its own data and serve it here with a Point switch; Ctrl-C takes it down
  list                             The previews the Hub knows
  down <id>                        Take a preview down
`;

export async function previewCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const args = [...rest];
  const flag = (name: string): string | null => {
    const i = args.indexOf(name);
    return i < 0 ? null : (args.splice(i, 2)[1] ?? "");
  };
  const cmd = flag("--cmd"), work = flag("--work"), sha = flag("--commit"), given = flag("--id"), [act, arg] = args;
  if (cmd !== null) {
    process.stderr.write("loki control preview up no longer takes --cmd: Loki starts the app the way the repository documents it.\n");
    return 2;
  }
  const fail = (say: string): number => {
    process.stderr.write(`loki control preview ${act}: ${say}\n`);
    return 1;
  };
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    try {
      const r = await fetch(`${o.url}${path}`, { method, headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    } catch { return { status: 0, body: { error: `nothing answered at ${o.url}` } }; }
  };
  const why = (r: { status: number; body: Record<string, unknown> }): string => String(r.body["error"] ?? `HTTP ${r.status}`);
  type Row = { id: string; address: string; state: string; by: string; at: string; availability?: "reported" | "unconfirmed" };

  if (act === "list" && args.length === 1) {
    const r = await call("GET", "/v1/preview");
    if (r.status !== 200) return fail(why(r));
    process.stdout.write(`${String(r.body["say"] ?? "")}\n`);
    for (const p of (r.body["previews"] ?? []) as Row[]) {
      const unavailable = p.state === "up" && p.availability !== "reported";
      process.stdout.write(`${p.id}  ${unavailable ? "unconfirmed" : p.state}  ${unavailable ? "" : p.address}  ${p.by}  ${p.at}\n`);
    }
    return 0;
  }
  if (act === "down" && arg && args.length === 2) {
    const r = await call("PUT", "/v1/preview", { id: arg, state: "down" });
    if (r.status !== 200) return fail(why(r));
    process.stdout.write(`${String(r.body["say"] ?? "")}\n`);
    return 0;
  }
  if (act !== "up" || args.length > 2) {
    process.stderr.write(USAGE);
    return 2;
  }
  // A start the Hub asked for is told why it failed, so its row does not stay "starting".
  const failed = async (say: string): Promise<number> => {
    if (given) await call("PUT", "/v1/preview", { state: "failed", id: given, why: say });
    return fail(say);
  };
  const dir = resolve(arg ?? "."), repo = originRepo(dir);
  if (!repo) return failed("this folder has no origin on the code host, so a change could not be started for it");
  const head = spawnSync("git", ["-C", dir, "rev-parse", "--verify", "--end-of-options", `${sha ?? "HEAD"}^{commit}`], { encoding: "utf8" });
  if (head.status !== 0) return failed(`this folder has no commit ${sha ?? "HEAD"}`);
  const commit = head.stdout.trim();
  process.stdout.write(`This preview shows commit ${commit.slice(0, 12)}, not edits that are not committed.\n`);

  // Ends on Ctrl-C, when the preview is taken down on the Hub, or when the app ends.
  const ended = new AbortController();
  const end = (): void => ended.abort();
  // Kept for the whole command: a second signal must not cut the clean-up short.
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, end);
  let id = given ?? "", pid: number | null = null;
  let published: string | null = null, polling = false;
  const poll = setInterval(() => {
    if (pid) {
      try { process.kill(pid, 0); } catch { end(); }
    }
    if (!id || polling || ended.signal.aborted) return;
    polling = true;
    void (async () => {
      if (published) {
        const beat = await call("PUT", "/v1/preview", { state: "heartbeat", id, commit, address: published });
        if (beat.status === 200) return;
        if (beat.body.code === "off" || beat.body.code === "preview_down" || beat.body.code === "preview_changed" || beat.body.code === "no_preview") return end();
      }
      const r = await call("GET", "/v1/preview");
      if (((r.body["previews"] ?? []) as Row[]).some((p) => p.id === id && p.state === "down")) end();
    })().finally(() => { polling = false; });
  }, 5_000);
  const app = await cleanStart(dir, commit, ended.signal);
  if ("why" in app) {
    clearInterval(poll);
    return failed(app.why);
  }
  pid = app.pid;
  let running: { address: string; stop(): Promise<void> } | null = null;
  try {
    running = await localHost(async (p) => {
      const r = await call("PUT", "/v1/preview/points", { preview_id: id, ...p });
      return r.status === 200 ? { ok: true, say: String(r.body["say"] ?? "") } : { ok: false, say: why(r) };
    }).front(app.url, Number(env["LOKI_PREVIEW_PORT"] ?? 0) || 0);
    if (ended.signal.aborted) return await failed("the preview was stopped before the app answered");
    const up = await call("PUT", "/v1/preview", { state: "up", ...(given ? { id: given } : {}), repo, address: running.address, commit, data: app.data, ...(work ? { work } : {}) });
    if (up.status !== 200) return await failed(why(up));
    id = given ?? String(up.body["id"]);
    published = running.address;
    process.stdout.write(`${String(up.body["say"] ?? "")}\n${app.data}\n${running.address}\n`);
    if (!ended.signal.aborted) await new Promise<void>((done) => ended.signal.addEventListener("abort", () => done(), { once: true }));
    const down = await call("PUT", "/v1/preview", { id, state: "down" });
    if (down.status !== 200) return fail(why(down));
    process.stdout.write("The preview is down.\n");
    return 0;
  } catch (e) {
    return await failed(e instanceof Error ? e.message : String(e));
  } finally {
    clearInterval(poll);
    await running?.stop();
    app.stop();
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(s, end);
  }
}
