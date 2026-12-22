// Driver for tests/min/control-ui.sh: the Hub pages of 13.x, each with the route that feeds it: the public proof page (#925), the rounds of a run (#949),
// what waits on a person (#959), the goal page (#974), knowledge (#987), administration and audit (#1003), deploys and the scorecard (#1016), and moves
// (#1024). Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: control-ui.ts owns the frame and control-hub.ts the work routes; none owns these pages.
// In-process on SQLite files under the temp directory, its HOME inside it; no model, no network, nothing spawned but git. Views are drawn from fixed data.
// Usage: bun control-pages.ts <repo root> <temp dir> [only legs whose name holds this text]
//
// Plants for these legs (written with them, to be run with the suites after the release; expected red leg in brackets):
//   X1 proof_page.ts publicText: drop MACHINE_PATH (925 redaction). X2 labelOf: return VERIFIED when only the lines hold (925 label).
//   X3 the video regex accepts any name (925 files). X4 the problem check dropped from the POST (925 edited proof).
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!;
mkdirSync(process.argv[3]!, { recursive: true });
const T = realpathSync(process.argv[3]!);
const ONLY = process.argv[4] ?? "";
const HOME = join(T, "home");
mkdirSync(join(HOME, ".loki", "control"), { recursive: true });
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR", "LOKI_QUEUE", "LOKI_DATA_DIR"]) delete process.env[k];
const CP = join(ROOT, "packages/control-plane/src");
const LK = join(ROOT, "loki-ts/src");
const UI = join(ROOT, "packages/control-plane/ui");
const { createApp } = await import(join(CP, "server/app.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const tenancy = await import(join(CP, "db/tenancy.ts"));
const { renderToStaticMarkup } = await import(join(UI, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(UI, "node_modules/react/index.js"));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  if (!name.includes(ONLY)) return;
  try {
    await f();
    out.push(`PASS ${name}`);
  } catch (e) {
    out.push(`FAIL ${name}: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 700)}`);
  }
};
const eq = (a: unknown, b: unknown, w: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);
};
const ok = (c: unknown, w: string): void => {
  if (!c) throw new Error(w);
};
const draw = (component: unknown, props: Record<string, unknown>): string => renderToStaticMarkup(createElement(component, props));
/** What a reader sees: no tags, one space between words. */
const text = (html: string): string => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const view = (file: string): Promise<Record<string, unknown>> => import(join(UI, "src/components", file));

// ---- a Hub with an owner token and organisations on ----
const OWNER = "pages-suite-owner";
let hubs = 0;
const hub = (o: { loopback?: boolean; repoDir?: string } = {}) => {
  const dir = join(T, `hub-${++hubs}`);
  mkdirSync(join(dir, "repo"), { recursive: true });
  const made = createApp({ dbPath: join(dir, "control.db"), repoDir: o.repoDir ?? join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: o.loopback ?? true, token: OWNER, tenancy: true, owner: "ana" });
  const peer = { requestIP: () => ({ address: "127.0.0.1" }) };
  const ask = async (method: string, path: string, body?: unknown, token: string | null = OWNER) => {
    const headers: Record<string, string> = { host: "127.0.0.1", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
    const r: Response = await made.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), peer);
    const said = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(said);
    } catch { /* a page, not JSON */ }
    return { status: r.status, json, text: said, headers: r.headers };
  };
  /** A finished run, as its runner ships it. */
  const ship = async (source: string, run: string, events: { type: string; stage?: string | null; ts?: string; data?: Record<string, unknown> }[]) => {
    const at = Date.parse("2026-12-20T10:00:00Z");
    const r = await ask("POST", "/v1/ingest", { source, run_id: run, events: events.map((e, i) => ({ v: 1, seq: i, ts: e.ts ?? new Date(at + i * 60_000).toISOString(), run, type: e.type, stage: e.stage ?? null, data: e.data ?? {} })) });
    if (r.status !== 200) throw new Error(`ingest: ${r.status} ${r.text.slice(0, 200)}`);
  };
  /** A person of the owner's organisation with this role, signed in: their token. */
  const person = (id: string, role: string, orgId: string = tenancy.ownerOrg(made.db)): string => {
    tenancy.createUser(made.db, { id });
    tenancy.setMembership(made.db, { orgId, userId: id, role });
    return tenancy.createToken(made.db, { orgId, name: `${id}-token`, userId: id }).token;
  };
  return { ...made, dir, ask, ship, person };
};

// ---- #925: the public proof page ----
{
  const { publicProof, publicText, publicLink, proofHtml } = await import(join(CP, "server/routes/proof_page.ts"));
  const { APP_PROOF_SCHEMA, writeRecord } = await import(join(LK, "features/app_proof.ts"));
  // made of parts, so no scanner reads this file as holding a key; none was ever valid
  const KEY = ["sk", "ant", "api03", "Zq7".repeat(12)].join("-");
  const GH = `ghp_${"A1b2C3d4".repeat(5)}`;
  const seen = (state: string, reason: string, recording: string | null) => ({ state, reason, recording });
  const line = (n: number, o: Record<string, unknown> = {}) => ({ n, line: `Line ${n} holds`, kind: "http", routes: ["GET /api"], script_file: null, script_sha256: null, local: seen("shown", "saw 3 rows", `app-proof/line-${n}.local.log`), stub_out: { result: "fails", reason: "404" }, live: seen("shown", "saw 3 rows", `app-proof/line-${n}.live.log`), state: "shown", reason: "saw 3 rows (also on the live link)", ...o });
  const proof = (lines: unknown[], o: Record<string, unknown> = {}): any => ({ schema: APP_PROOF_SCHEMA, run_id: "e10-p1", receipt_sha256: null, head_sha: "a".repeat(40), proof_kind: "used the running app", start: { command: `cd ${HOME}/app && npm start`, result: "started", database: `fresh in ${HOME}` }, url_local: "http://127.0.0.1:4100", url_live: `https://preview.example.com/?token=${GH}`, lines_from: "the run's receipt", lines, safety: null, label: "VERIFIED", label_reason: "all shown", made_at: "2026-12-20T12:00:00Z", ...o });
  const plain = { app: "acme/shop", folders: [join(T, "app")], videos: false, transcript: () => "opened the page\nsaw 3 rows" };

  await leg("925: each line is on the page with its recording, its result here and on the live link, and the label with its definition version", () => {
    const lines = [line(1), line(2, { line: "A guest can pay", live: seen("not_shown", "the button is missing", "app-proof/line-2.live.log"), state: "not_shown", reason: "not shown on the live link: the button is missing" })];
    const html = proofHtml(publicProof(proof(lines, { label: "NOT_PROVEN" }), { label: "NOT_PROVEN", label_version: "1" }, plain), () => null);
    const t = text(html);
    ok(t.startsWith("What was proven: acme/shop This build is not proven. 1 line was not shown to work. The live link is a preview of an unproven build."), `the page does not begin with it: ${t.slice(0, 200)}`);
    for (const w of ["NOT PROVEN", "Label definition version 1.", "1 of 2 lines shown", "Line 1 holds Shown", "A guest can pay Not shown", "On a copy started for the check", "On the live link Not shown the button is missing", "What the check saw opened the page saw 3 rows"]) ok(t.includes(w), `missing: ${w} in ${t}`);
    ok(html.includes('href="https://preview.example.com"'), "the live link");
  });
  await leg("925: the page of a proven build says VERIFIED and nothing about an unproven one; lines that hold do not better a run whose label is lower", () => {
    const good = text(proofHtml(publicProof(proof([line(1)]), { label: "VERIFIED", label_version: "1" }, plain), () => null));
    ok(good.includes("VERIFIED Every promise is proven") && !good.includes("not proven"), good.slice(0, 200));
    const low = publicProof(proof([line(1)]), { label: "TESTED", label_version: "1" }, plain);
    eq([low.label, low.unproven], ["TESTED", "Every line was shown, and other checks of the build did not pass, so its label is TESTED."], "a lower label");
    eq(publicProof(proof([line(1)]), { label: null, label_version: null }, plain).label, "NOT PROVEN", "a run with no label");
  });
  await leg("925 redaction: no secret, token, private path or local address reaches the page, from any field", () => {
    const dirty = `key ${KEY} and ${GH} in ${HOME}/app/.env, /Users/sam/secret/notes.txt, C:\\Users\\sam\\x.txt, http://sam:pw123456@internal.example.com/x and http://localhost:4100/api`;
    const l = line(1, { line: dirty, local: seen("shown", dirty, "app-proof/line-1.local.log"), live: seen("shown", dirty, "app-proof/line-1.live.log"), reason: dirty });
    const html = proofHtml(publicProof(proof([l], { url_live: `https://sam:pw123456@preview.example.com/a?token=${GH}#${KEY}` }), { label: "VERIFIED", label_version: "1" }, { ...plain, app: "acme/shop", transcript: () => dirty }), () => null);
    for (const bad of [KEY, GH, HOME, "/Users/", "C:\\Users", "sam", "pw123456", "localhost", "127.0.0.1", "npm start"]) ok(!html.includes(bad), `the page holds ${bad.slice(0, 12)}`);
    ok(text(html).includes("[path removed]") && text(html).includes("[local address]/api"), "what was taken out is not said");
    eq(publicText("Open /settings/profile and GET /api/home"), "Open /settings/profile and GET /api/home", "the app's own addresses stay");
    eq([publicLink("http://preview.example.com"), publicLink("javascript:alert(1)"), publicLink(null)], [null, null, null], "links that are not https");
  });
  await leg("925: a person makes the page, anyone with the address reads it, one app keeps one address, and Take it down ends it; an edited proof and a viewer make none", async () => {
    const h = hub();
    const app = join(T, "shop");
    const runDir = join(app, ".loki", "runs", "e10-p1");
    mkdirSync(join(runDir, "app-proof"), { recursive: true });
    writeFileSync(join(runDir, "app-proof", "line-1.local.log"), `opened the page in ${app}\nsaw 3 rows\n`);
    writeFileSync(join(runDir, "app-proof", "line-1.live.webm"), "not a real video");
    writeRecord(runDir, proof([line(1, { live: seen("shown", "saw it", "app-proof/line-1.live.webm") })]));
    h.db.insert(schema.localRepos).values({ sourceId: "src-shop", realpath: app, name: "shop", discoveredAt: "2026-12-20T00:00:00Z" } as never).run();
    await h.ship("src-shop", "e10-p1", [{ type: "run.started", data: { origin_repo: "acme/shop", model: "a-model" } }, { type: "run.completed", data: { verdict: "NOT_PROVEN", not_proven: ["a line"] } }]);
    const at = "/v1/runs/src-shop/e10-p1/app-proof";
    const before = (await h.ask("GET", at)).json;
    eq([before.page, before.videos, before.problem, before.reach], [null, 1, null, "this_computer"], "nothing is public before the person says so");
    const made = await h.ask("POST", `${at}/page`, { videos: false });
    eq([made.status, made.json.page.videos], [201, false], "made");
    const page = await h.ask("GET", made.json.page.path, undefined, null);
    eq([page.status, page.headers.get("content-type")?.split(";")[0]], [200, "text/html"], "read with no sign-in");
    ok(page.text.includes("A video was recorded and is not shared here.") && page.text.includes("[path removed]") && !page.text.includes(app), "what is kept back");
    eq((await h.ask("GET", `${made.json.page.path}/line-1-live.webm`, undefined, null)).status, 404, "the video is not there");
    const again = await h.ask("POST", `${at}/page`, { videos: true });
    eq([again.status, again.json.page.path], [200, made.json.page.path], "the same address");
    eq((await h.ask("GET", `${made.json.page.path}/line-1-live.webm`, undefined, null)).text, "not a real video", "the video, once shared");
    ok((await h.ask("GET", `${made.json.page.path}?save=1`, undefined, null)).text.includes("data:video/webm;base64,"), "one file to send holds the video");
    for (const x of ["page.json", "..%2f..%2fcontrol.db", "line-1-here.webm"]) eq((await h.ask("GET", `${made.json.page.path}/${x}`, undefined, null)).status, 404, `not a file of the page: ${x}`);
    eq([(await h.ask("POST", `${at}/page`, {}, null)).status, (await h.ask("POST", `${at}/page`, {}, h.person("vic", "viewer"))).status], [401, 403], "no sign-in, and a viewer, make no page");
    eq((await h.ask("DELETE", `${at}/page`, {})).status, 200, "taken down");
    eq((await h.ask("GET", made.json.page.path, undefined, null)).status, 404, "gone");
    writeFileSync(join(runDir, "app-proof.json"), JSON.stringify(proof([line(1)], { made_at: "2026-12-21T00:00:00Z" })));
    eq((await h.ask("POST", `${at}/page`, {})).json.code, "proof_not_trusted", "an unsigned proof");
    h.close();
  });
  await leg("925: the Proof tab offers the page, says what is taken out, warns about the video and never offers a page of a proof that cannot be relied on", async () => {
    const { AppProofCard } = await view("AppProof.tsx");
    const a = { proof: publicProof(proof([line(1)]), { label: "VERIFIED", label_version: "1" }, plain), problem: null, videos: 1, page: null, reach: "this_computer" };
    const props = { busy: false, msg: null, origin: "", onShare: () => undefined, onUnshare: () => undefined };
    const t = text(draw(AppProofCard, { a, ...props }));
    for (const w of ["1 of 1 line shown. Every line works in the running app.", "Secrets and paths of this computer are taken out.", "Loki cannot check what is on screen in a video, so watch it first.", "Make the page"]) ok(t.includes(w), `missing: ${w} in ${t}`);
    const on = draw(AppProofCard, { a: { ...a, page: { id: "x", path: "/proof/x", run_id: "e10-p1", videos: true, shared_at: "" } }, ...props });
    ok(on.includes('href="/proof/x"') && text(on).includes("save it and send them the file") && !text(on).includes("Make the page"), "once it is there");
    const bad = text(draw(AppProofCard, { a: { ...a, problem: "it was edited" }, ...props }));
    ok(bad.includes("cannot be relied on: it was edited.") && !bad.includes("Make the page"), "an edited proof");
  });
}

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
