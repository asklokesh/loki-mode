import "./home-guard.ts";
// Go on after a stop, and the hold after an owner's no, where a person acts: `loki wide` with a Hub and with none, routes/wide.ts and the Stop block of the
// page. New file: tests/min/fixtures/wide.ts is another change's. The records are written by hand, so no company, no model and no run is needed.
// Run with a throwaway HOME: bun wide-go-on.ts <repo root>. Prints PASS: / FAIL: lines.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE|OPENROUTER|OPENCODE|AI_AGENT|GH_HOST|LOKI|_LOKI)/.test(k)) delete process.env[k];
process.env["LOKI_JUDGE"] = "off";
process.env["LOKI_CONTROL"] = "0";
const HOME = process.env["HOME"]!;
const src = `${root}/loki-ts/src`, cp = `${root}/packages/control-plane/src`, ui = `${root}/packages/control-plane/ui`;

const { runWide } = await import(`${src}/commands/wide.ts`);
const machine = await import(`${src}/wide/machine.ts`);
const record = await import(`${src}/wide/record.ts`);
const { createApp } = await import(`${cp}/server/app.ts`);
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { StopBlock } = await import(join(ui, "src/components/Wide.tsx"));
type Rec = import("../../../loki-ts/src/wide/types.ts").WideRecord;
type Item = import("../../../loki-ts/src/wide/types.ts").WideItem;

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 700)}`}`);
const ana = { kind: "person", id: "ana" } as const;
const at = "2026-12-22T09:00:00.000Z";
const deps = { now: () => new Date().toISOString(), save: (r: Rec) => record.save(r), emit: (r: Rec, e: never) => record.appendEvent({ id: r.id, org: r.org }, e) };
const item = (repo: string, o: Partial<Item> = {}): Item => ({ repo, source_id: null, folder: null, place: "in", reason: "", hits: [], hits_total: 0, hits_more: false, owners: ["team-a"], needs: [], wave: 1, pilot_why: null, state: "none", tries: [], note: null, ...o }) as unknown as Item;
function make(change: (r: Rec) => void): string {
  const r: Rec = machine.open({ text: "replace the old call", by: ana, org: null, asker: null, only: null, signs: [], plan: {}, at }, deps);
  r.items = [item("a"), item("b")];
  r.waves = [{ n: 1, repos: ["a", "b"], started_at: null, ended_at: null, let_go_by: null }];
  change(r);
  record.save(r);
  return r.id;
}
const stoppedOne = (): string => make((r) => { r.stage = "stopped"; r.stopped = { by: ana, at, reason: "wait for the release", from: "way_waiting" }; });
const saidNo = (): string => make((r) => {
  r.items[0] = item("a", { state: "ended", tries: [{ n: 1, request_id: "x", source_id: "src", run_id: "run-1", started_at: at, ended_at: at, label: "VERIFIED", pr_url: "https://example.invalid/a/pull/1", pr_state: "closed", cost_usd: null, way_sha256: null, note: null, said: null, owner_said: "not now" }] });
  r.stage = "held";
  r.held = { why: "team-a closed the pull request in a. 1 more of theirs has not started.", wave: 1, repos: ["b"], kind: "owner_no", owner: "team-a" };
});
const stageOf = (id: string): string => record.load({ id, org: null })!.stage;

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ rc: number; out: string }> {
  let text = "";
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
  const keep = (s: string | Uint8Array): boolean => { text += String(s); return true; };
  process.stdout.write = keep as never;
  process.stderr.write = keep as never;
  try { return { rc: await runWide(args, { ...process.env, ...env }), out: text }; }
  finally { process.stdout.write = o; process.stderr.write = e; }
}

// ===== the command with no Hub =====
{
  const id = stoppedOne();
  const shown = await cli(["show", id]);
  say("S1 show of a stopped change says how to go on", shown.out.includes(`Go on with: loki wide go ${id}`), shown);
  const flag = await cli(["go", id, "--rest", "again"]);
  say("S2 go on a stopped change takes no other go flag", flag.rc === 2 && stageOf(id) === "stopped", flag);
  const member = await machine.act(record.load({ id, org: null })!, { act: "go" }, ana, deps as never, ["a"]);
  say("S3 a member held to some repositories cannot let it go on: 403", !member.ok && member.status === 403, member);
  const went = await cli(["go", id]);
  say("S4 go with no Hub lets a stopped change go on", went.rc === 0 && stageOf(id) === "way_waiting", went);
  const no = saidNo();
  for (const flags of [["--stand", "b"], ["--rest", "stand"]]) {
    const r = await cli(["go", no, ...flags]);
    say(`S5 after an owner's no ${flags[0]} is refused`, r.rc === 2 && r.out.includes("Send them anyway (--again) or leave them out (--leave-out).") && stageOf(no) === "held", r);
  }
}

// ===== the Hub =====
mkdirSync(join(HOME, ".loki", "control"), { recursive: true, mode: 0o700 }); // `loki control start` makes this folder; createApp is handed a path in one that exists
const app = (loopbackOnly: boolean): any => createApp({ dbPath: join(HOME, ".loki", "control", "control.db"), token: "owner-token", owner: "me", loopbackOnly, repoDir: HOME, startBin: "loki", spawnImpl: async () => ({ pid: 0 }) as never, answerDir: join(HOME, "answers") });
const hub = app(true), reached = app(false);
const local = { requestIP: () => ({ address: "127.0.0.1" }) };
async function call(to: any, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r: Response = await to.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: "Bearer owner-token", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), local);
  return { status: r.status, body: await r.json() };
}
{
  const id = stoppedOne();
  const far = await call(reached, "POST", `/v1/wide/${id}/go`, {});
  say("H1 a Hub others reach starts nothing: 409 starts_elsewhere", far.status === 409 && far.body.code === "starts_elsewhere" && stageOf(id) === "stopped", far);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => hub.app.fetch(req, s) });
  const went = await cli(["go", id, "--no-wait"], { LOKI_CONTROL: "1", LOKI_CONTROL_URL: `http://127.0.0.1:${server.port}`, LOKI_CONTROL_TOKEN: "owner-token" });
  say("H2 go with a Hub lets a stopped change go on", went.rc === 0 && stageOf(id) === "way_waiting", went);
  server.stop(true);
  const no = saidNo();
  const card = (await call(hub, "GET", `/v1/wide/${no}`)).body.needs?.[0];
  say("H3 the card after an owner's no has two actions", JSON.stringify(card?.actions.map((a: any) => [a.label, a.body])) === JSON.stringify([["Send them anyway", { all: "again" }], ["Leave them out", { all: "leave_out" }]]), card);
  const row = (await call(hub, "GET", `/v1/wide/${no}`)).body.by_owner?.[0];
  say("H4 the owner's row holds merged, said no and not started", row?.merged === 0 && row.said_no === 1 && row.not_started === 1, row);
}

// ===== the page =====
{
  const draw = (whole: boolean, why_not: string | null): string => renderToStaticMarkup(createElement(StopBlock, { id: "wc-000000000000", done: () => undefined, v: { stage: "stopped", stopped: { by: ana, at, reason: "wait for the release" }, can: { act: true, whole, start: why_not === null, why_not } } }));
  const may = draw(true, null);
  say("P1 a stopped change says who and why, has Go on and no Stop button", may.includes("Stopped by ana") && may.includes("wait for the release") && may.includes(">Go on<") && !may.includes("Stop this change"), may);
  const held = draw(false, null);
  say("P2 a member held to some repositories has no button", !held.includes("<button"), held);
  const far = draw(true, "Runs start elsewhere.");
  say("P3 a Hub that starts no runs shows why and no button", far.includes("Runs start elsewhere.") && !far.includes("<button"), far);
}

process.exit(0);
