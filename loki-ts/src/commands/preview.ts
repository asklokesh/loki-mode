// loki control preview: bring up an app's own preview with Point on it, list previews, take one down. New file: no command owned a preview.
import { resolve } from "node:path";
import { originRepo } from "../integrations/delivery.ts";
import { manifestModel } from "../runner/repo_profile.ts";
import { localHost } from "../ship/preview_host.ts";
import { hubHeaders } from "../util/credential_env.ts";

const USAGE = `Usage: loki control preview <command>
  up <dir> [--cmd C] [--work ID]   Start the app in dir and serve it here with a Point switch; Ctrl-C takes it down
  list                             The previews the Hub knows
  down <id>                        Take a preview down
`;

/** The start command the manifests name for the first package with a screen. */
function startCommand(dir: string): { cmd: string; cwd: string } | null {
  const m = manifestModel(dir) as { packages?: { ui?: { boot: { cmd: string; cwd: string } | null } }[] } | null;
  return m?.packages?.find((p) => p.ui?.boot)?.ui?.boot ?? null;
}

export async function previewCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const args = [...rest];
  const flag = (name: string): string | null => {
    const i = args.indexOf(name);
    return i < 0 ? null : (args.splice(i, 2)[1] ?? "");
  };
  const cmd = flag("--cmd"), work = flag("--work"), [act, arg] = args;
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
  type Row = { id: string; address: string; state: string; by: string; at: string };

  if (act === "list" && args.length === 1) {
    const r = await call("GET", "/v1/preview");
    if (r.status !== 200) return fail(why(r));
    process.stdout.write(`${String(r.body["say"] ?? "")}\n`);
    for (const p of (r.body["previews"] ?? []) as Row[]) process.stdout.write(`${p.id}  ${p.state}  ${p.address}  ${p.by}  ${p.at}\n`);
    return 0;
  }
  if (act === "down" && arg && args.length === 2) {
    const r = await call("PUT", "/v1/preview", { id: arg, state: "down" });
    if (r.status !== 200) return fail(why(r));
    process.stdout.write(`${String(r.body["say"] ?? "")}\n`);
    return 0;
  }
  if (act !== "up" || !arg || args.length !== 2) {
    process.stderr.write(USAGE);
    return 2;
  }
  const dir = resolve(arg), repo = originRepo(dir);
  if (!repo) return fail("this folder has no origin on the code host, so a change could not be started for it");
  const found = cmd ? { cmd, cwd: "." } : startCommand(dir);
  if (!found) return fail("no start command was found; pass one with --cmd");
  let id = "";
  const host = localHost(async (p) => {
    const r = await call("PUT", "/v1/preview/points", { preview_id: id, ...p });
    return r.status === 200 ? { ok: true, say: String(r.body["say"] ?? "") } : { ok: false, say: why(r) };
  });
  const port = Number(env["LOKI_PREVIEW_PORT"] ?? 0) || 0;
  let running: { address: string; stop(): Promise<void> };
  try {
    running = await host.up(resolve(dir, found.cwd), found.cmd, port);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  const up = await call("PUT", "/v1/preview", { state: "up", repo, address: running.address, ...(work ? { work } : {}) });
  if (up.status !== 200) {
    await running.stop();
    return fail(why(up));
  }
  id = String(up.body["id"]);
  process.stdout.write(`${String(up.body["say"] ?? "")}\n${running.address}\n`);
  // Ends on Ctrl-C, or when the preview is taken down on the Hub.
  await new Promise<void>((done) => {
    const poll = setInterval(() => {
      void call("GET", "/v1/preview").then((r) => {
        if (((r.body["previews"] ?? []) as Row[]).some((p) => p.id === id && p.state === "down")) end();
      });
    }, 5_000);
    const end = (): void => {
      clearInterval(poll);
      done();
    };
    process.once("SIGINT", end);
    process.once("SIGTERM", end);
  });
  await running.stop();
  const down = await call("PUT", "/v1/preview", { id, state: "down" });
  if (down.status !== 200) return fail(why(down));
  process.stdout.write("The preview is down.\n");
  return 0;
}
