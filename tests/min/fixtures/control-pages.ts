import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Hub pages of 13.x, each with the route that feeds it: the public proof page (#925), the rounds of a run (#949),
// what waits on a person (#959), the goal page (#974), knowledge (#987), administration and audit (#1003), deploys and the scorecard (#1016), and moves
// (#1024). Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: control-ui.ts owns the frame and control-hub.ts the work routes; none owns these pages.
// In-process on SQLite files under the temp directory, its HOME inside it; no model, no network, nothing spawned but git. Views are drawn from fixed data.
// Usage: bun control-pages.ts <repo root> <temp dir> [only legs whose name holds this text]
//
// Plants for these legs (written with them, to be run with the suites after the release; expected red leg in brackets):
//   X1 proof_page.ts publicText: drop MACHINE_PATH (925 redaction). X2 labelOf: return VERIFIED when only the lines hold (925 label).
//   R1 lib/detail.ts roundsOf: read a group's sample into sent_back (949 rounds). R2 isBlindCheck returns false (949 rounds). R3 a cost with no price counted as 0 (949 rounds).
//   N1 needs.ts: the viewer check dropped (959 role). N2 the open items not filtered by decision (959 queue). N3 runner_entry.ts: waiting() left out of one message (959 messages).
//   L1 Goals.tsx LedgerRow: a proposed drop drawn as left out (974 lines). L2 the statement link dropped (974 lines).
//   K1 store.ts page: the tenant left out of the query (987 route). K2 Knowledge.tsx: why_stale not drawn (987 states). K3 a missing measurement drawn as 0 (987 states).
//   D1 Deploys.tsx wordOf: a rolled back deploy drawn as accepted (1016 history). D2 an unsigned line drawn as any other (1016 history). D3 measures/compute.ts moneyOf: the sum of nothing known (1016 scorecard).
//   M1 moves.ts: a damaged log left out without a word (1024 route). M2 Moves.tsx: a held slice's reason dropped (1024 states).
//   A1 company_endpoints.ts endpointRefusal: always null (1003 endpoints). A2 auth.ts: /v1/audit/records given runs:read (1003 role). A3 audit_export.ts
//   matches: the filter not applied to the export (1003 audit). A4 recordPage: the cursor's marks not kept (1003 audit pages). A5 Org.tsx: mayAdminister always true (1003 viewer).
//   T1 spawn.ts: ".." refused in a description again (814 server). T2 hub-pages.ts FIELDS without one field (814 every field). T3 lib/issues.ts normalizeTarget keeps the first dash
//   (814 server, and the browser leg of control-ui.ts).
//   X5 proof_page.ts pageOf: match by the app's name (925 two apps). X6 pageOf: the source and run no longer tried (925 two apps). A6 endpoints.ts keeps the port (1003 endpoints).
//   A7 recordFacets without the policy records (1003 audit). R4 lib/detail.ts capped: slice(-MAX_KEPT) alone (949 long run).
//   Hub fix release (written with them): F1 work.ts listWork counts a goal or a piece once and drops `distrusted` from the waitingOf call (hub fix needs). F2 answers.ts
//   answerStands: the ten minutes dropped (hub fix needs). F3 work.ts appOf: the folder sent to everybody (hub fix needs). F4 issues.ts: ISSUE_ONLY or PULL_URL falls through to the
//   idea (hub fix start). F5 WorkDetail.tsx: the delivery card drawn for an app (hub fix pages).
//   F1b montrics_facts.ts: the waiting of a piece made without standReader, or `goes_on` or `app` not set (hub fix needs).
//   F6 work.ts waitingOf: the sign-in line after the one of Loki's turn (hub fix needs). F7 FourLines.tsx: left_raw always drawn (hub fix pages).
//   Hub review fixes: G1 work.ts groupOf: `change:` for every retry (hub fix again). G2 waitingOf without the DISTRUSTED_SAY line (hub fix untrusted). G3 mayStart: any caller on
//   this machine (hub fix leave to start). G4 routes/montrics.ts: `held` left out of the note (hub fix held deploy).
//   X7 proof_page.ts refusalOf: the stop check dropped (hands check view). X8 0055_proof_asks: the index made non-unique (hands check claim). X9 costSay: null counted
//   as 0 (hands check cost). X10 AppProof.tsx: the button drawn when `can` is empty (hands check card).
//   X11 proof_page.ts endCheck: the signal sent on every call, or without checkRuns (hands check stop).
//   X3 the video regex accepts any name (925 files). X4 the problem check dropped from the POST (925 edited proof).
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
// the pages read their address; a server render has none, so this driver gives them the Hub's first one
(globalThis as any).location ??= { hash: "", hostname: "127.0.0.1", pathname: "/", search: "", origin: "http://127.0.0.1", href: "http://127.0.0.1/" };
let hubs = 0;
const hub = (o: { loopback?: boolean; repoDir?: string; more?: Record<string, unknown> } = {}) => {
  const dir = join(T, `hub-${++hubs}`);
  mkdirSync(join(dir, "repo"), { recursive: true });
  const made = createApp({ dbPath: join(dir, "control.db"), repoDir: o.repoDir ?? join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: o.loopback ?? true, token: OWNER, tenancy: true, owner: "ana", shareFile: join(dir, "share.json"), ...o.more }); // serve.ts always names a share file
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

await leg("Hub providers: Pi runs in the image and uses its own model setting", async () => {
  const { listProviders } = await import(join(CP, "server/routes/providers.ts"));
  const { runFlags } = await import(join(CP, "server/spawn.ts"));
  const saved = { PATH: process.env.PATH, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL };
  try {
    process.env.PATH = ""; // never probe the host's CLIs
    process.env.OPENAI_BASE_URL = "https://models.example.invalid/v1";
    const { providers } = await listProviders();
    eq(providers.map((p: any) => p.id), ["claude", "opencode", "pi"], "selected agents");
    const pi = providers[2];
    ok(pi.in_image && !pi.installed && pi.auth_env_set.includes("OPENAI_BASE_URL"), "Pi with a custom endpoint needs no local CLI");
    ok(!JSON.stringify(pi).includes("models.example.invalid"), "the probe exposes environment names only");
    const { ProvidersTable } = await view("Settings.tsx");
    ok(/\bpi\b/.test(text(draw(ProvidersTable, { rows: providers }))), "Pi appears in Settings");
    const { ModelField } = await view("RunChoices.tsx");
    const field = draw(ModelField, { role: "dev", name: "Build model", value: { provider: "pi", roles: {} }, onChange: () => {} });
    ok(field.includes("openrouter/vendor/model"), "Pi prompts for a model id");
    const model = "openrouter/vendor/model:free";
    const start = runFlags({ provider: "pi", model });
    ok(start.ok, "Pi accepts an OpenRouter model id");
    eq(start.env, { LOKI_PI_MODEL: model }, "Pi model routing");
    for (const provider of ["codex", "gemini", "loki"]) {
      const old = runFlags({ provider });
      ok(!old.ok && old.error.includes("no longer supported"), `migration message for ${provider}`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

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
    ok(good.includes("VERIFIED The checks Loki ran for this passed.") && !good.includes("not proven"), good.slice(0, 200));
    const low = publicProof(proof([line(1)]), { label: "TESTED", label_version: "1" }, plain);
    eq([low.label, low.unproven], ["TESTED", "Every line was shown, and other checks of the build did not pass, so its label is TESTED."], "a lower label");
    eq(publicProof(proof([line(1)]), { label: null, label_version: null }, plain).label, "NOT PROVEN", "a run with no label");
  });
  await leg("912: the page says what a named person accepted and why, never who, and of open findings only how many", () => {
    const finding = (plain: string, more: Record<string, unknown> = {}) => ({ check: "open_route", where: "GET /x", id: "0a1b2c3d", of: "d", plain, ...more });
    const safety = { schema: "loki.app_safety/1", ok: false, checked: [], findings: [finding("GET /api/prices returns data to a visitor who has not signed in", { accepted: { by: "dana@example.com", at: "2026-12-20T10:00:00Z", reason: "the price list is public" } }), finding("table public.staff has row level security off")] };
    const p = publicProof(proof([line(1)], { safety }), { label: "VERIFIED", label_version: "1" }, plain);
    const t = text(proofHtml(p, () => null));
    for (const w of ["The safety list 1 finding is open.", "GET /api/prices returns data to a visitor who has not signed in Accepted on purpose by a named person on 2026-12-20. The reason: the price list is public"]) ok(t.includes(w), `missing: ${w} in ${t}`);
    ok(!t.includes("dana") && !t.includes("public.staff"), "who accepted it, or which finding is open, reached the page");
    ok(!text(proofHtml({ ...p, safety: undefined }, () => null)).includes("The safety list"), "a page made earlier says nothing about it");
  });
  await leg("925 redaction: no secret, token, private path or local address reaches the page, from any field", () => {
    const dirty = `key ${KEY} and ${GH} in ${HOME}/app/.env, /Users/sam/secret/notes.txt, C:\\Users\\sam\\x.txt, http://sam:pw123456@internal.example.com/x and http://localhost:4100/api`;
    const l = line(1, { line: dirty, local: seen("shown", dirty, "app-proof/line-1.local.log"), live: seen("shown", dirty, "app-proof/line-1.live.log"), reason: dirty });
    const html = proofHtml(publicProof(proof([l], { url_live: `https://sam:pw123456@preview.example.com/a?token=${GH}#${KEY}` }), { label: "VERIFIED", label_version: "1" }, { ...plain, app: "acme/shop", transcript: () => dirty }), () => null);
    for (const bad of [KEY, GH, HOME, "/Users/", "C:\\Users", "sam", "pw123456", "localhost", "127.0.0.1", "npm start"]) ok(!html.includes(bad), `the page holds ${bad.slice(0, 12)}`);
    ok(text(html).includes("[path removed]") && text(html).includes("[local address]/api"), "what was taken out is not said");
    for (const [said, want] of [
      ["cwd:/Users/sam/app failed", "cwd:[path removed] failed"], ["at C:/Users/sam/app", "at C:[path removed]"], ["connect ECONNREFUSED 127.0.0.1:5432", "connect ECONNREFUSED [local address]"],
      ["open localhost:4100/pay", "open [local address]/pay"], ["ws://10.0.0.8:9000/x", "[local address]/x"], ["version 10.1.2.3 on localhost", "version 10.1.2.3 on localhost"],
    ]) eq(publicText(said!), want, "what a failed check prints");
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
    eq(again.json.page.current, true, "the page says what the proof says");
    h.db.$client.query("insert into run_trust (source_id, run_id, org_id, state, why, marked_by, marked_at) values (?, ?, ?, 'not_trusted', ?, ?, ?)").run("src-shop", "e10-p1", tenancy.ownerOrg(h.db), "bad", "owner", "2026-12-20T00:00:00Z");
    eq([(await h.ask("GET", made.json.page.path, undefined, null)).status, (await h.ask("GET", `${made.json.page.path}/line-1-live.webm`, undefined, null)).status], [404, 404], "the page of a run marked not trusted is not shown");
    eq((await h.ask("POST", `${at}/page`, {})).json.code, "proof_not_trusted", "and none is made of it");
    h.db.$client.query("delete from run_trust").run();
    rmSync(join(runDir, "app-proof", "line-1.live.webm"));
    const gone = await h.ask("POST", `${at}/page`, { videos: true });
    const said = text((await h.ask("GET", made.json.page.path, undefined, null)).text);
    ok(said.includes("A video was recorded and is not shared here.") && !said.includes("Nothing was recorded.") && gone.json.page.current === true, "a video that is gone is not said never to have been recorded");
    writeRecord(runDir, proof([line(1, { live: seen("not_shown", "the button is missing", null), state: "not_shown" })]));
    eq((await h.ask("GET", at)).json.page.current, false, "the lines ran again on the live link, so the page is old");
    eq((await h.ask("DELETE", `${at}/page`, {})).status, 200, "taken down");
    eq((await h.ask("GET", made.json.page.path, undefined, null)).status, 404, "gone");
    writeFileSync(join(runDir, "app-proof.json"), JSON.stringify(proof([line(1)], { made_at: "2026-12-21T00:00:00Z" })));
    eq((await h.ask("POST", `${at}/page`, {})).json.code, "proof_not_trusted", "an unsigned proof");
    h.close();
  });
  await leg("925 two apps: two folders of one name and no repository are two pages, and a page can be taken down once the run's folder is gone", async () => {
    const h = hub();
    const made: string[] = [];
    for (const who of ["one", "two"]) {
      const app = join(T, who, "app");
      const runDir = join(app, ".loki", "runs", `e10-${who}`);
      mkdirSync(join(runDir, "app-proof"), { recursive: true });
      writeRecord(runDir, proof([line(1)], { run_id: `e10-${who}` }));
      h.db.insert(schema.localRepos).values({ sourceId: `src-${who}`, realpath: app, name: "app", discoveredAt: "2026-12-20T00:00:00Z" } as never).run();
      await h.ship(`src-${who}`, `e10-${who}`, [{ type: "run.started", data: { model: "a-model" } }, { type: "run.completed", data: { verdict: "NOT_PROVEN", not_proven: ["a line"] } }]);
      made.push((await h.ask("POST", `/v1/runs/src-${who}/e10-${who}/app-proof/page`, {})).json.page.path);
    }
    ok(made[0] !== made[1], "the second app took the first one's page");
    eq((await h.ask("GET", made[0]!, undefined, null)).status, 200, "the first is still there");
    rmSync(join(T, "one", "app"), { recursive: true });
    const at = "/v1/runs/src-one/e10-one/app-proof";
    const left = (await h.ask("GET", at)).json;
    eq([left.proof, left.page.path], [null, made[0]], "the page is still named");
    eq([(await h.ask("DELETE", `${at}/page`, {})).status, (await h.ask("GET", made[0]!, undefined, null)).status, (await h.ask("GET", made[1]!, undefined, null)).status], [200, 404, 200], "only that one is taken down");
    h.close();
  });
  await leg("925: the Proof tab offers the page, says what is taken out, warns about the video and never offers a page of a proof that cannot be relied on", async () => {
    const { AppProofCard } = await view("AppProof.tsx");
    const a = { proof: publicProof(proof([line(1)]), { label: "VERIFIED", label_version: "1" }, plain), problem: null, videos: 1, page: null, reach: "this_computer" };
    const props = { busy: false, msg: null, origin: "", onShare: () => undefined, onUnshare: () => undefined };
    const t = text(draw(AppProofCard, { a, ...props }));
    for (const w of ["1 of 1 line shown.", "Line 1 holds saw 3 rows", "Secrets and paths of this computer are taken out.", "Loki cannot check what is on screen in a video, so watch it first.", "Make the page"]) ok(t.includes(w), `missing: ${w} in ${t}`);
    const on = draw(AppProofCard, { a: { ...a, page: { id: "x", path: "/proof/x", run_id: "e10-p1", videos: true, shared_at: "", current: true } }, ...props });
    ok(on.includes('href="/proof/x"') && text(on).includes("save it and send them the file") && !text(on).includes("Make the page"), "once it is there");
    const bad = text(draw(AppProofCard, { a: { ...a, problem: "it was edited" }, ...props }));
    ok(bad.includes("cannot be relied on: it was edited.") && !bad.includes("Make the page"), "an edited proof");
    const page = { id: "x", path: "/proof/x", run_id: "e10-p1", videos: true, shared_at: "", current: false };
    ok(bad.includes("cannot") && !bad.includes("Take it down"), "no page, nothing to take down");
    ok(text(draw(AppProofCard, { a: { ...a, problem: "it was edited", page }, ...props })).includes("Take it down"), "a page of a proof that no longer holds can be taken down");
    ok(text(draw(AppProofCard, { a: { ...a, proof: null, page }, ...props })).includes("Take it down"), "and one whose proof is gone");
    const hid = draw(AppProofCard, { a: { ...a, page: { ...page, withheld: true } }, ...props });
    ok(text(hid).includes("is not shown, because its run is marked as not trusted") && text(hid).includes("Take it down") && !hid.includes('href="/proof/x') && !text(hid).includes("can read it"), "a page of a run marked not trusted is not offered");
    const old = draw(AppProofCard, { a: { ...a, page }, ...props });
    ok(text(old).includes("an earlier result of this run") && text(old).includes("Put this run on the page") && !/checked=""/.test(old), "an old page can be made new, and newer videos are not put on it unasked");
  });
}

// ---- #949: the rounds of a run ----
const ev = (seq: number, type: string, stage: string | null = null, data: Record<string, unknown> = {}) => ({ seq, ts: new Date(Date.parse("2026-12-20T10:00:00Z") + seq * 60_000).toISOString(), type, stage, data });
/** Two rounds and one move to a stronger model, as a run of 13.x records them: a regression and a blind test went back. */
const TWO_ROUNDS = [
  ev(0, "run.started", null, { model: "small-model" }), ev(1, "wall.sealed", "wall", { files: [{ path: "tests/wall/pay.test.ts", sha256: "x" }] }),
  ev(2, "cost", "intake", { usd: 0.05 }), ev(3, "stage.started", "implement"), ev(4, "session.started", "implement", { model: "small-model" }), ev(5, "cost", "implement", { usd: 1.2, model: "small-model" }),
  ev(6, "stage.completed", "implement"), ev(7, "stage.started", "verify"), ev(8, "stage.completed", "verify"),
  ev(9, "next.decided", "fix", { round: 0, next: "change_model", reason: "The same test failed twice", by: "model", fallback: false }),
  ev(10, "route.escalated", "fix", { from: "small-model", to: "strong-model", reason: "The same test failed twice", by: "model" }),
  ev(11, "stage.started", "fix"), ev(12, "session.started", "fix", { model: "strong-model" }), ev(13, "cost", "fix", { usd: 0.8 }), ev(14, "cost", "fix", { usd: null }),
  ev(15, "fix.round", "fix", { round: 1, model: "strong-model", escalated: true, escalation_reason: "stall", withheld: 1, groups: [{ signature: "vitest:tests/total.test.ts AssertionError: expected SAMPLE-A", count: 1, sample: "x" }, { signature: "vitest:tests/total.test.ts", count: 1, sample: "expected SAMPLE-A" }, { signature: "vitest:tests/wall/pay.test.ts", count: 1, sample: "expected SAMPLE-B" }] }),
  ev(16, "stage.completed", "fix"), ev(17, "next.decided", "verify", { round: 1, next: "hold", reason: "Nothing in this run can fix it.", by: "rule", fallback: true }), ev(18, "run.completed", null, { verdict: "NOT_PROVEN" }),
];
const finished = (o: Record<string, unknown> = {}): any => ({ source_id: "s", run_id: "e10-r1", origin_repo: "acme/shop", issue_ref: "acme/shop#4", title: "Round the totals", task_source: "issue", provider: "claude", model: "small-model", started_at: "2026-12-20T10:00:00Z", ended_at: "2026-12-20T11:00:00Z", verdict: "NOT_PROVEN", status: "completed", pr_url: null, pr_draft: null, cost_usd: null, partial_usd: 2.05, measured_sessions: 3, total_sessions: 4, input_tokens: 1, output_tokens: 1, wall_s: 60, last_seq: 18, last_event_at: null, tampered: false, conflict: false, stages: [], stages_completed: [], receipt: null, not_proven: [], adapter: "claude-code", adapter_version: "2.1.0", isolation_tier: "container", ...o });
await leg("949 rounds: a run with two rounds and one escalation shows who built it, why it moved, what went back and dollars per round and in total, and never a blind test", async () => {
  const { RunPage } = await view("WorkDetail.tsx");
  const { roundsOf, roundTotal } = await import(join(UI, "src/lib/detail.ts"));
  const rs = roundsOf(TWO_ROUNDS);
  eq(rs.map((r: any) => [r.n, r.model, r.sent_back, r.withheld, r.moves.length, r.usd, r.unpriced]), [[1, "small-model", [], 0, 0, 1.25, 0], [2, "strong-model", [{ name: "vitest:tests/total.test.ts", count: 2 }], 2, 1, 0.8, 1]], "the two rounds");
  eq(roundTotal(rs), { usd: 2.05, unpriced: 1, sessions: 4 }, "in total");
  const d = finished();
  const html = draw(RunPage, { r: d, d, err: null, section: "rounds", onGone: () => undefined, events: TWO_ROUNDS });
  const t = text(html);
  ok(/<button[^>]*aria-expanded="true"[^>]*>(?:(?!<\/button>).)*Rounds/.test(html), "the old address of Rounds opens it");
  for (const w of ["Why it took what it took Work went back to the builder once. It changed models once.", "Built with claude-code 2.1.0", "Model small-model", "Built at not recorded", "Label rules not recorded", "Spent $2.05 and 1 session not measured", "Round 1: the build $1.25", "Then: moved to a stronger model. The same test failed twice.", "Round 2: sent back to the builder $0.80 and 1 session not measured", "Changed model from small-model to strong-model. The same test failed twice. A model decided this.", "vitest:tests/total.test.ts (2 times)", "2 independent checks did not pass.", "Then: stopped working on it. Nothing in this run can fix it. Loki's own rule decided this."]) ok(t.includes(w), `missing: ${w} in ${t.slice(t.indexOf("Why it took"))}`);
  for (const no of ["SAMPLE-A", "SAMPLE-B", "pay.test.ts", "tests/wall"]) ok(!html.includes(no), `the page shows ${no}`);
  const named = finished({ endpoint: "api.example.test", label_version: "2" }), nt = text(draw(RunPage, { r: named, d: named, err: null, section: "rounds", onGone: () => undefined, events: TWO_ROUNDS }));
  for (const w of ["Built at api.example.test", "Label rules 2"]) ok(nt.includes(w), `missing: ${w}`);
});
await leg("949: an older run with one round says so; a run whose events name no round has no Rounds tab; a round that started and handed nothing back is not one", async () => {
  const { roundsOf } = await import(join(UI, "src/lib/detail.ts"));
  const one = TWO_ROUNDS.slice(0, 9);
  eq(roundsOf(one).length, 1, "one round");
  eq(roundsOf([...one, ev(20, "stage.started", "fix"), ev(21, "stage.skipped", "fix")]).length, 1, "a skipped fix");
  eq(roundsOf([ev(0, "run.started")]), [], "nothing built");
  const { RunPage } = await view("WorkDetail.tsx");
  const d = finished();
  ok(!text(draw(RunPage, { r: d, d, err: null, section: "rounds", onGone: () => undefined, events: null })).includes("Rounds"), "a tab with nothing in it");
});

await leg("949 long run: a run of many hours keeps its first round, its dollars and its sealed tests; the oldest heartbeats go first, and a blind test is known by its name as well", async () => {
  const { mergeEvents, roundsOf, roundTotal } = await import(join(UI, "src/lib/detail.ts"));
  const beats = Array.from({ length: 3000 }, (_, i) => ev(1000 + i, "heartbeat"));
  const kept = mergeEvents(TWO_ROUNDS, beats);
  eq([kept.length, kept.at(-1).seq, roundTotal(roundsOf(kept)).usd], [2000, 3999, 2.05], "what is kept");
  const named = ev(15, "fix.round", "fix", { groups: [{ signature: "vitest:tests/loki_wall_pay.test.ts", count: 1 }] });
  eq(roundsOf([ev(3, "stage.started", "implement"), ev(11, "stage.started", "fix"), named]).map((r: any) => [r.sent_back, r.withheld]), [[[], 0], [[], 1]], "with no wall.sealed event");
});

// ---- #959: what waits on a person ----
await leg("959 queue: one list holds every question, approval and hold of the caller's organisation, with the question itself; answering and approving go the way chat's do and take it off", async () => {
  const h = hub();
  const start = { task_source: "text", origin_repo: "acme/shop" };
  const intake = (title: string) => ({ type: "stage.completed", stage: "intake", data: { title } });
  await h.ship("src-a", "e10-q1", [{ type: "run.started", data: start }, intake("Export the invoices"), { type: "stage.completed", stage: "implement", data: { exit: "spec_conflict", spec_conflict_reason: "The request names two formats.", spec_conflict_question: { summary: "Which format should the export use?", choices: ["CSV", "PDF"], details: "The request names two formats.", source: "model", decidable: true } } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT", not_proven: [] } }]);
  await h.ship("src-a", "e10-t1", [{ type: "run.started", data: start }, intake("Round the totals"), { type: "run.completed", data: { verdict: "FAILED", not_proven: [] } }, { type: "outcome", data: { ended: "failed", command: "loki start", next: "Name a test command, then start it again." } }]);
  const a = (await h.ask("GET", "/v1/needs")).json;
  const q = a.items.find((n: any) => n.run?.run_id === "e10-q1");
  eq([q?.kind, q?.title, q?.question?.summary, q?.question?.choices, q?.link], ["question", "Export the invoices", "Which format should the export use?", ["CSV", "PDF"], `#work/e10-q1`], "the question itself");
  const held = a.items.find((n: any) => n.run?.run_id === "e10-t1");
  eq([held?.kind, held?.why], ["hold", "This Hub no longer knows the repository of this run, so it cannot start it again. Add the repository again under Repositories, or start the task from New work."], "a hold with what can work here");
  eq((await h.ask("POST", "/v1/runs/src-a/e10-q1/answer", { answer: "CSV" })).status, 200, "the route chat answers on");
  // a finished run that reads TESTED: one edited test waits for a yes, as chat lists it
  const tested = JSON.parse(readFileSync(join(ROOT, "tests/min/fixtures/display-label-run.json"), "utf8")).events as { type: string; stage: string | null; data: any }[];
  const np = tested.find((e) => e.type === "stage.completed" && e.stage === "seal")!.data.not_proven;
  const events = [{ type: "run.started", data: start }, ...tested, { type: "outcome", data: { label: "TESTED", ended: "finished", command: null, next: "Read the change" } }, { type: "run.completed", data: { verdict: "NOT_PROVEN", not_proven: np } }];
  for (const e of events) if (e.type === "receipt.sealed") (e.data as any).receipt_sha256 = "ab".repeat(32);
  await h.ship("src-a", "e10-y1", events as never);
  const waits = async () => (await h.ask("GET", "/v1/needs")).json.items.find((n: any) => n.run?.run_id === "e10-y1");
  const yes = await waits();
  eq([yes?.kind, yes?.why, yes?.items.length], ["approval", "One thing needs a yes from a person before it can be merged.", 1], "an approval");
  eq((await h.ask("POST", "/v1/runs/src-a/e10-y1/decisions", { item: yes.items[0].id, decision: "fair" })).status, 200, "the route chat approves on");
  const after = await waits();
  eq([after.items, after.why], [[], "Everything that held it is approved. Review the pull request, then merge it."], "it no longer asks for that yes");
  h.close();
});
await leg("spec acceptance: the Hub, live console and pull request retain the source of the lines", async () => {
  const h = hub(), { RunPage } = await view("WorkDetail.tsx"), { LiveConsole } = await import(join(LK, "e10ext/console.ts")), { acceptanceHead } = await import(join(LK, "engine10/stages/pr.ts"));
  const line = "Empty baskets cost zero", rows = [{ line, status: "met" }], from = "from the specification";
  const intake = { type: "stage.completed", stage: "intake", data: { spec_sha256: "a".repeat(64), issue_acceptance: [line] } };
  const proof = { type: "proof.rerun", stage: null, data: { source: "issue", statuses: rows } };
  const seal = { type: "stage.completed", stage: "seal", data: { issue_acceptance_source: "spec", issue_acceptance: rows } };
  for (const [id, events] of [["e10-intake", [intake]], ["e10-proof", [intake, proof]], ["e10-seal", [seal]]] as const) {
    await h.ship("src-p", id, [{ type: "run.started", data: { task_source: "text" } }, ...events]);
    const d = (await h.ask("GET", `/v1/runs/src-p/${id}`)).json;
    eq(d.acceptance_source, "spec", id);
    const page = text(draw(RunPage, { r: d, d, err: null, section: "promised", onGone: () => undefined, events: [] }));
    ok(page.includes(from) && page.includes(line), `Hub: ${id}`);
    const con = new LiveConsole({ hookStd: false, stdin: null, write: () => {} });
    for (const event of events) con.onEvent(event);
    ok(con.frame(true).join("\n").includes(from), `console: ${id}`);
    con.clear();
  }
  ok(acceptanceHead("VERIFIED", seal.data).includes(from), "pull request");
  h.close();
});
await leg("proof sentence: a row with every promise met and no pass says what is missing, every other row reads as before, and no stored label moves", async () => {
  const h = hub(), seal = (met: number) => ({ type: "stage.completed", stage: "seal", data: { issue_acceptance: Array.from({ length: 17 }, (_, i) => ({ status: i < met ? "met" : "not_met" })) } });
  const run = (id: string, met: number, verdict: string, left: string[]) => h.ship("src-p", id, [{ type: "run.started", data: { task_source: "text", origin_repo: "acme/shop" } }, seal(met), { type: "run.completed", data: { verdict, not_proven: left } }]);
  await run("e10-all", 17, "NOT_PROVEN", ["the full test run did not pass"]);
  await run("e10-few", 3, "NOT_PROVEN", ["the full test run did not pass"]);
  await run("e10-ok", 17, "VERIFIED", []);
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1 where run_id = 'e10-ok'").run();
  const rows = (await h.ask("GET", "/v1/work?state=all")).json.work;
  const proof = (id: string): any => rows.find((w: any) => w.latest.run_id === id).proof;
  eq(["e10-all", "e10-few", "e10-ok"].map((id) => [proof(id).label, "missing" in proof(id)]), [["not_proven", true], ["not_proven", false], ["verified", false]], "which rows carry it, and their labels");
  const csv = (await h.ask("GET", "/v1/work?format=csv")).text;
  ok(proof("e10-all").missing && csv.includes(`Not proven: 17 of 17 met, but ${String(proof("e10-all").missing).replace(/"/g, '""')}.`), `the sentence names it: ${csv}`);
  ok(csv.includes('"Not proven 3 of 17"') && csv.includes('"Verified 17 of 17"'), "the other rows read as before");
  const { metWords } = await view("Status.tsx");
  ok(metWords("Not proven", 17, 17, null) === "", "nothing named, nothing said");
  ok(metWords("Failed", 9, 9, "the record was changed after it was sealed") === "9 of 9 met, but the record was changed after it was sealed.", "a changed record");
  h.close();
});
await leg("959 role: a viewer is shown no question to answer and told how much waits for others; a member of another organisation sees none of it", async () => {
  const h = hub();
  await h.ship("src-a", "e10-q1", [{ type: "run.started", data: { task_source: "text", origin_repo: "acme/shop" } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT", not_proven: [] } }]);
  const viewer = (await h.ask("GET", "/v1/needs", undefined, h.person("vic", "viewer"))).json;
  eq([viewer.items, viewer.can, viewer.others], [[], { answer: false, start: false }, 1], "a viewer");
  eq((await h.ask("GET", "/v1/needs", undefined, h.person("mia", "member"))).json.items.length, 1, "a member may answer");
  tenancy.createOrg(h.db, { id: "beta" });
  eq((await h.ask("GET", "/v1/needs", undefined, h.person("bob", "member", "beta"))).json, { queue: [], groups: { harm: 0, questions: 0, yes: 0, review: 0, stopped: 0, old: 0 }, count: 0, items: [], changes: [], odd: [], total: 0, next_cursor: null, can: { answer: true, start: false }, others: 0 }, "another organisation");
  h.close();
});
const goalRow = (o: Record<string, unknown> = {}): any => ({ program_id: "1a2b3c4d5e6f7a8b", goal: "Add an invoice export.", repo: "shop", origin: "acme/shop", bucket: "needs", state: "waiting", questions: [], waiting_for: null, ...o });
await leg("959: a goal gives one entry for each question, each line Loki proposes to leave out and what holds it; a held deploy is one too", async () => {
  const { needsOfDeploys, needsOfGoal } = await import(join(CP, "server/routes/needs.ts"));
  const asks = needsOfGoal(goalRow({ questions: [{ part: "p1", run_id: "e10-g1", question: "Which tax rate applies?" }], ledger: { lines: [{ id: "L2", text: "The export has a PDF", state: "open", proposed_drop: "no PDF library is allowed" }], asks: { open: [{ id: "Q1", kind: "drop", text: "drop L2" }, { id: "Q2", kind: "question", text: "Who may export?" }] } } }), () => null);
  eq(asks.map((n: any) => [n.kind, n.question?.summary ?? n.why]), [["question", "Which tax rate applies?"], ["approval", "Loki proposes to leave a line out: The export has a PDF. Its reason: No PDF library is allowed."], ["question", "Who may export?"]], "three asks");
  eq(needsOfGoal(goalRow({ waiting_for: { reason: "login" } }), () => null).map((n: any) => [n.kind, n.why]), [["hold", "Sign in to your AI provider again, then it goes on."]], "a hold");
  eq(needsOfGoal(goalRow({ plan_waits: true, asked_at: { plan: "2026-12-20T09:00:00Z" } }), () => null).map((n: any) => [n.kind, n.at]), [["hold", "2026-12-20T09:00:00Z"]], "since when it waits");
  const line = { v: 1, id: "ship-20261220T100000Z-aaaabc", kind: "deploy", at: "2026-12-20T10:00:00Z", target: "web", environment: "production", commit: "c", by: "ana", trusted: true, data: { end: "held", now: { commit: "c", state: "held", healthy: true, url: null }, decision: { action: "hold", reason: "the error count could not be read" } } };
  eq(needsOfDeploys("acme/shop", [line]).map((n: any) => [n.kind, n.title, n.why]), [["hold", "web in production", "A build is there and nobody has accepted it. The error count could not be read."]], "a held deploy");
  const decisions = needsOfDeploys("acme/shop", [line])[0].actions;
  const { ActionButtons } = await view("NeedsYou.tsx");
  const review = (actions: unknown[], repo = "acme/shop") => draw(ActionButtons, {
    actions, onDone: () => undefined, need: { id: "deploy:acme/shop:web:production", repo },
  });
  const destination = review(decisions);
  eq(needsOfDeploys("acme/shop", [{ ...line, data: { ...line.data, provider: "gitops" } }]), [], "a GitOps push that no check saw is not offered for acceptance");
  const gitops = needsOfDeploys("acme/shop", [{ ...line, data: { ...line.data, provider: "gitops", checks: { health: { status: "healthy" } } } }])[0];
  eq([gitops.actions, gitops.link], [[], needsOfDeploys("acme/shop", [line])[0].link], "GitOps review uses the same scoped destination without inline decisions");
  ok(destination.includes(gitops.link.replaceAll("&", "&amp;")), "the review button and server-provided full page open the exact same move");
  eq((destination.match(/href="#live\?/g) ?? []).length, 1, "both deployment decisions share one review");
  ok(destination.includes("expected_deploy=" + line.id) && destination.includes("open=acme%2Fshop%7Cweb") &&
    destination.includes("at=production") && text(destination).includes("Review in Live for production") &&
    !destination.includes("<form") && !destination.includes("Accept it"), "the review names the original move without an inline decision");
  for (const invalid of [review(decisions, "elsewhere/shop"), ...[undefined, "ship-20261220T100000Z-bbbbbb"].map(expected_deploy =>
    review([decisions[0], { ...decisions[1], body: { ...decisions[1].body, expected_deploy } }]))])
    ok(!invalid.includes('href="#live?') && text(invalid).includes("could not be confirmed"), "conflicting or missing scope offers no decision");
  const action = decisions.find((a: any) => a.id === "roll_back");
  eq(decisions.map((candidate: any) => candidate.body.expected_deploy), [line.id, line.id], "both held decisions pin the displayed deployment");
  const { doorsOf } = await import(join(CP, "server/routes/ship.ts"));
  const door = doorsOf("acme/shop", [{ ...line, deploy: line.id, state: "held" }], true, () => "a".repeat(40))[0].actions.find((a: any) => a.id === "take_back");
  eq(door.body.expected_deploy, line.id, "take back pins the displayed deployment");
  for (const candidate of [action, door]) {
    eq(candidate.ask.map((a: any) => [a.name, a.required]), [["reason", true], ["confirm", true]], "rollback still asks for a reason and production confirmation");
    for (const phrase of ["web in production", "migrations", "later writes", "queued jobs", "actions already sent"]) ok(candidate.confirm.includes(phrase), candidate.confirm);
    ok(!candidate.confirm.includes("code and data"), "no blanket recovery promise");
  }
  ok(door.confirm.includes("build aaaaaaaaaaaa"), "the specific earlier build stays visible");
  const unseen = { ...line, kind: "rollback", data: { end: "held", now: line.data.now, rolled_back: { unseen: true } } };
  const waiting = needsOfDeploys("acme/shop", [unseen])[0].why;
  ok(waiting.includes("Check which build is running") && waiting.includes("pending migrations"), waiting);
});
await leg("959: the page draws one question, one approval and one hold in plain words, each with its answer on it; empty, failed, loading and not-allowed each have a sentence and a next step", async () => {
  const { NeedsView } = await view("NeedsYou.tsx");
  const base = { repo: "acme/shop", at: null, run: { source_id: "s", run_id: "r" }, question: null, items: [], pr_url: null, goal: null };
  const items = [
    { ...base, id: "1", kind: "question", title: "Export the invoices", why: "The run stopped on a question that only a person can answer.", link: "#work/a", question: { summary: "Which format should the export use?", choices: ["CSV", "PDF"], details: "Which format should the export use?", source: "model", decidable: true } },
    { ...base, id: "2", kind: "approval", title: "Round the totals", why: "2 things need a yes from a person before it can be merged.", link: "#work/b", items: [{ id: "i1", plain: "A test was edited", file: "tests/a.test.ts" }, { id: "i2", plain: "A snapshot changed", file: null }] },
    { ...base, id: "3", kind: "hold", title: "Keep the search text", why: "The run left items that need a decision.", link: "#work/c" },
  ];
  const on = { error: null, loading: false, onRetry: () => undefined, onDone: () => undefined };
  const at = (hash: string): string => { const l = globalThis.location as { hash: string }, was = l.hash; l.hash = hash; try { return draw(NeedsView, { ...on, a: { items, total: 3, next_cursor: null, can: { answer: true }, others: 0 } }); } finally { l.hash = was; } };
  // one line a row with one button; the answer is in the panel its row opens (?open=<id>)
  const html = at("#needs");
  const t = text(html);
  for (const w of ["Needs you 3", "Export the invoices", "Keep the search text", "Round the totals", "Answer", "Open"]) ok(t.includes(w), `missing: ${w} in ${t}`);
  ok(text(at("#needs?open=2")).includes("Open full page") || at("#needs?open=2").includes('href="#work/b"'), "the panel leads to the page"); ok(!/r&quot;|e10-/.test(html), "a run id in the words");
  for (const [id, words] of [["1", ["Which format should the export use?", "CSV", "PDF", "Let Loki decide"]], ["2", ["A test was edited", "tests/a.test.ts", "A snapshot changed", "Approve all 2"]], ["3", ["Keep the search text", "The run left items that need a decision."]]] as const) {
    const p = text(at(`#needs?open=${id}`));
    for (const w of words) ok(p.includes(w), `the panel of ${id} is missing: ${w} in ${p}`);
  }
  const say = (props: Record<string, unknown>): string => text(draw(NeedsView, { ...on, ...props })).replace(/ Reading the proposals$/, ""); // the section after it, still read
  eq([say({ a: { items: [], total: 0, next_cursor: null, can: { answer: true }, others: 0 } }), say({ a: { items: [], total: 0, next_cursor: null, can: { answer: false }, others: 2 } }), say({ a: null, error: "The Hub did not answer." }), say({ a: null })],
    ["Nothing needs you.", "Nothing needs you. 2 things wait on other people.", "Needs you Decisions could not be read: The Hub did not answer. Try again", "Needs you"], "the four states");
});
await leg("959 messages: every chat and ticket message that needs a person links to the page, one that needs nobody does not, and with no Hub there is no link", async () => {
  const { Entry } = await import(join(LK, "features/runner_entry.ts"));
  const said: string[] = [];
  const answers: Record<string, unknown> = {
    "/v1/queue/items/i1": { view: { run_id: "e10-q1", source_id: "src-a" }, item: {} },
    "/v1/runs/src-a/e10-q1": { ended_at: "t1", blocked_question: "x", question: { summary: "Which format?", choices: ["CSV"], decidable: true } },
  };
  const hubCall = { url: "https://hub.example", call: async (method: string, path: string) => (method === "POST" ? { status: 201, body: { item: { id: "i1" } } } : { status: 200, body: answers[path] ?? {} }) };
  const e = new Entry({ from: "chat", hub: hubCall, page: "https://hub.example", places: new Map([["C1", "acme/shop"]]), people: () => new Set(["U1"]), approvers: new Set(["U1"]), file: join(T, "talks.json"), say: async (_p: string, _t: string, x: string) => { said.push(x); } });
  await e.heard("C1", "t1", "U1", "export the invoices as a file", true);
  await e.look();
  await e.look();
  const page = "https://hub.example/#needs/answer";
  ok(said.at(-1)!.includes("Loki needs a decision: Which format?") && said.at(-1)!.includes(page), `the question: ${said.at(-1)}`);
  ok(!said[0]!.includes(page) && !said[1]!.includes(page), "a message that needs nobody");
  answers["/v1/runs/src-a/e10-q1"] = { ended_at: "t2", display_label: "TESTED" };
  answers["/v1/runs/src-a/e10-q1/decisions"] = { decidable: true, items: [{ id: "a", plain: "A test was edited", decision: null }] };
  await e.look();
  ok(said.at(-1)!.includes("A person has to say yes to:") && said.at(-1)!.includes(page), `the approval: ${said.at(-1)}`);
  const { commentText } = await import(join(LK, "integrations/writeback.ts"));
  const ticket = (o: Record<string, unknown>): boolean => commentText({ verdict: "VERIFIED", prUrl: null, receiptSha256: null, task: "x", needsUrl: page, ...o }).includes(page);
  eq([ticket({ phase: "blocked" }), ticket({ phase: "failed" }), ticket({ verdict: "NOT_PROVEN" }), ticket({ prUrl: "https://x/pull/1" }), ticket({}), ticket({ phase: "started" })], [true, true, true, true, false, false], "a ticket comment");
  const { needsYouLink } = await import(join(CP, "shipper/discover.ts"));
  eq([await needsYouLink({ LOKI_CONTROL_PUBLIC_URL: "https://hub.example/" }), await needsYouLink({ HOME }), await needsYouLink({ LOKI_CONTROL: "0", LOKI_CONTROL_PUBLIC_URL: "https://hub.example" })], [page, null, null], "the address");
});

// ---- #974: the goal page, from the ledger ----
await leg("974 lines: a goal shows each line in every state with its orders and statement, what is left, who is needed now, and the way to everything that waits", async () => {
  const { GoalsView } = await view("Goals.tsx");
  const part = (id: string, title: string, state: string, ran = true) => ({ id, wave: 1, title, state, run_id: ran ? `e10-${id}` : null, receipt: `.loki/runs/e10-${id}/receipt.json`, note: null, label: "VERIFIED", run: ran ? { source_id: "s", run_id: `e10-${id}`, label: state === "done" ? "VERIFIED" : "RUNNING" } : null });
  const lines = [
    { id: "L1", text: "An owner can invite a person", state: "shown", shown_by: { order: "p1", statement: ".loki/runs/e10-p1/receipt.json", statement_sha256: "x", tree: null }, carried_by: ["p1"] },
    { id: "L2", text: "The page shows who joined", state: "open", carried_by: ["p2", "p3"] },
    { id: "L3", text: "An invite works by text message", state: "open", proposed_drop: "this project sends no text messages", carried_by: [] },
    { id: "L4", text: "Old invites are deleted", state: "open", carried_by: [] },
    { id: "L5", text: "The page is in two languages", state: "dropped", dropped: { reason: "one language is enough for now", agreed_by: "ana", at: "2026-12-19T09:00:00Z" }, carried_by: [] },
  ];
  const ledger = { lines, shown: 1, open: 3, dropped: 1, asks: { total: 1, open: [{ id: "Q1", kind: "drop", text: "drop L3" }] }, days: 1.5 };
  const g = goalRow({ goal: "Let teams share one account.", state: "running", record: ".loki/milestones/x.json", wave: 1, parts: [part("p1", "Invites by email", "done"), part("p2", "The people page", "running"), part("p3", "Dates on the page", "not started", false)], acceptance: { proven: 1, total: 5, open: 3, dropped: [] }, answers: 0, usd_so_far: 2, cost_measured: 1, cost_runs: 1, elapsed_s: 60, opened_by: { host: "studio", pid: 1, this_host: true, alive: true }, next: "x", ledger });
  const read = { data: g, error: null, status: 200, loading: false, at: 0 };
  const html = draw(GoalsView, { list: { ...read, data: { read_at: "", programs: [g], skipped: [] } }, id: g.program_id, one: read, codeOnly: false, back: { href: "#needs", label: "Needs you" } });
  const t = text(html);
  for (const w of ["Who is needed now You. 1 line Loki wants to leave out.", "Everything waiting on you", "The goal, line by line 1 of 5 shown 3 lines are left, and 1 was left out with agreement.", "An invite works by text message Loki proposes to leave it out: this project sends no text messages. It stays until you agree. Needs you", "The page shows who joined The people page is being built now ; Dates on the page has not started Not shown yet", "Old invites are deleted No order carries it yet. Not shown yet", "An owner can invite a person Shown by Invites by email ( its statement ) Shown", "The page is in two languages Why: one language is enough for now. Agreed by ana on 2026-12-19. Left out"]) ok(t.includes(w), `missing: ${w} in ${t.slice(0, 1600)}`);
  ok(html.includes('href="#needs"') && html.includes('href="#run/s/e10-p1/proof"'), "the links");
  const quiet = { ...g, bucket: "running", ledger: { ...ledger, lines: lines.slice(0, 1), shown: 1, open: 0, dropped: 0, asks: { total: 0, open: [] } } };
  ok(text(draw(GoalsView, { list: { ...read, data: { read_at: "", programs: [quiet], skipped: [] } }, id: g.program_id, one: { ...read, data: quiet }, codeOnly: false, back: { href: "#needs", label: "Needs you" } })).includes("Who is needed now Nobody. It goes on by itself."), "nobody is needed");
});

// ---- #987: what is known ----
await leg("987 route: the facts of the owner's own sources come with their source, date, commit and state, retired ones too, by source, state and words, with the last measurement; a scoped token gets none", async () => {
  const { KnowledgeStore, knowledgeDir, keepMeasured, LOCAL } = await import(join(LK, "knowledge/store.ts"));
  const h = hub();
  const store = new KnowledgeStore(h.db.$client, knowledgeDir(), tenancy.ownerOrg(h.db));
  const item = (id: string, title: string, at: string) => ({ id, kind: "issue", title, body: title, at, url: `https://github.com/acme/shop/issues/${id}`, commit: "abcdef1234567" });
  const shop = store.addSource({ kind: "code_host", name: "github:acme/shop", location: "github:acme/shop" });
  store.replace(shop.id, { readers: [LOCAL], items: [item("1", "Totals round half up", "2026-12-01T00:00:00Z"), item("2", "Refunds need a manager", "2026-12-02T00:00:00Z"), item("3", "Prices are in cents", "2026-12-03T00:00:00Z")] });
  const docs = store.addSource({ kind: "documents", name: "confluence:SHOP", location: "confluence:SHOP" });
  store.replace(docs.id, { readers: ["somebody-else"], items: [item("9", "Hidden page", "2026-12-04T00:00:00Z")] });
  store.setState(`${shop.id}/2`, "stale", "src/refund.ts changed on 2026-12-19");
  store.setState(`${shop.id}/3`, "retired", "its check failed");
  const other = new KnowledgeStore(h.db.$client, knowledgeDir(), "beta");
  const theirs = other.addSource({ kind: "code_host", name: "github:beta/x", location: "github:beta/x" });
  other.replace(theirs.id, { readers: [LOCAL], items: [item("7", "Another organisation's fact", "2026-12-05T00:00:00Z")] });
  const get = async (q = "") => (await h.ask("GET", `/v1/knowledge/facts${q}`)).json;
  const first = await get();
  eq(first.facts.map((f: any) => [f.title, f.source, f.date.slice(0, 10), f.commit, f.state, f.why_stale ?? null]), [["Refunds need a manager", "github:acme/shop", "2026-12-02", "abcdef1234567", "stale", "src/refund.ts changed on 2026-12-19"], ["Totals round half up", "github:acme/shop", "2026-12-01", "abcdef1234567", "current", null], ["Prices are in cents", "github:acme/shop", "2026-12-03", "abcdef1234567", "retired", "its check failed"]], "each fact");
  eq([first.total, first.measured], [3, null], "never measured is null, not a zero");
  eq([(await get("?state=retired")).total, (await get("?q=refunds")).facts.length, (await get("?source=confluence:SHOP")).code], [1, 1, "unknown_source"], "the filters, and a source the owner cannot read");
  keepMeasured({ at: "2026-12-20T00:00:00Z", stale: { cases: 9, served: 0 }, leaks: { cases: 12, served: 1 } });
  eq((await get()).measured, { at: "2026-12-20T00:00:00Z", stale: { cases: 9, served: 0 }, leaks: { cases: 12, served: 1 } }, "the last measurement");
  eq((await h.ask("GET", "/v1/knowledge/facts", undefined, h.person("ada", "admin"))).status, 403, "a scoped token");
  h.close();
});
await leg("987 states: the page draws a fresh, a stale and a retired fact with where it came from, the two counts with what they were measured on, and a sentence for every state of the page", async () => {
  const { KnowledgeView, sourceColumns, mineOf } = await view("Knowledge.tsx");
  const { DataTable } = await view("Table.tsx");
  const fact = (id: string, state: string, o: Record<string, unknown> = {}) => ({ id, source: "acme/shop", kind: "issue", title: `Fact ${id}`, text: `Fact ${id}`, date: "2026-12-01T00:00:00Z", commit: "abcdef1234567", url: "https://github.com/acme/shop/issues/1", path: null, state, ...o });
  const sources = [{ id: "a", name: "acme/shop", kind: "code", synced_at: null, commit: "c", items: { current: 1, stale: 1, retired: 1 }, behind: true, note: null }];
  const facts = { facts: [fact("one", "current"), fact("two", "stale", { why_stale: "src/a.ts changed" }), fact("three", "retired", { why_stale: "its check failed", url: "javascript:alert(1)" })], total: 3, next_cursor: null, measured: { at: new Date().toISOString(), stale: { cases: 9, served: 0 }, leaks: { cases: 12, served: 2 } } };
  const on = { sources, facts, err: null, loading: false, busy: null, msg: null, filtered: false, onSync: () => undefined, onRetry: () => undefined, onMore: () => undefined };
  const html = draw(KnowledgeView, on);
  const t = text(html);
  const none = draw(KnowledgeView, { ...on, facts: { ...facts, facts: [], total: 0 }, filtered: true });
  ok(none.includes("Clear the filters") && !none.includes('href="#knowledge"'), "clearing the filters leaves the page the list is drawn on");
  for (const w of ["Stale facts given as true 0 of 9 planted cases", "Facts shown to someone who may not read them 2 of 12 planted cases", "Where it comes from 1", "Fact one acme/shop 2026-12-01 abcdef1 Fresh", "Fact two src/a.ts changed acme/shop 2026-12-01 abcdef1 Stale", "Fact three its check failed acme/shop 2026-12-01 abcdef1 Retired"]) ok(t.includes(w), `missing: ${w} in ${t}`);
  // the sources are folded away until asked for: their rows are drawn here as the unfolded table draws them
  const rows = text(draw(DataTable, { label: "Sources", columns: sourceColumns(() => undefined, null), rows: sources, rowId: (x: any) => x.id }));
  ok(rows.includes("acme/shop It has changed since it was read. Repository on this computer never 1 1 1"), `the source row: ${rows}`);
  ok(!html.includes("javascript:"), "a link that is not https");
  const say = (o: Record<string, unknown>): string => text(draw(KnowledgeView, { ...on, ...o }));
  // Plant: draw facts.total for a search, which the server counts no further than one page.
  const full = say({ facts: { ...facts, facts: Array.from({ length: 50 }, (_, i) => fact(`m${i}`, "current")), total: 50 }, words: true, filtered: true });
  ok(full.includes("50 or more facts match.") && !full.includes("50 facts.") && say({ words: true, filtered: true }).includes("3 facts."), "a full page of a search is told as the total");
  const named = [{ kind: "code", name: "price/api" }, { kind: "code_host", name: "github:stock/api" }, { kind: "code", name: "stock/api" }];
  eq(mineOf("github.com/stock/api", named).map((x: any) => x.name), ["stock/api", "github:stock/api"], "the owner and complete repository name decide which facts appear");
  eq(mineOf("other/api", named), [], "a shared last name is insufficient");
  const review = { from: "shop/checkout", to: "stock/api", name: "Ambiguous trace service name", kind: "unresolved", path: "trace.json", line: 1 };
  const map = { sources, edges: [], unresolved: [review] };
  ok(say({ map, scope: "stock/api" }).includes("1 to review Ambiguous trace service name") && !say({ map, scope: "price/api" }).includes(review.name), "unresolved evidence is distinct and scoped");
  ok(!say({ map: { sources } }).includes("Service dependencies"), "a server with no map is not an empty graph");
  ok(say({ facts: { ...facts, measured: null } }).startsWith("Stale facts given as true not measured The check has not run on this computer."), `never measured: ${say({ facts: { ...facts, measured: null } }).slice(0, 300)}`);
  ok(say({ sources: [], facts: { ...facts, facts: [], total: 0 } }).includes("Add a repository"), "an empty Knowledge page leads to where a repository is added");
  eq([say({ sources: null, facts: null }), say({ err: { status: 403, message: "x" } }), say({ sources: [], facts: { ...facts, facts: [], total: 0 } }), say({ err: { status: 409, message: "x" } })].map((x) => x.split(". ")[0]!.slice(0, 60)),
    ["Reading what is known", "Not shown from here What Loki knows is read from the compute", "Nothing to learn from yet Loki has not been connected to a f", "Checked too long ago Who may read these sources was checked "], "loading, not allowed, empty, too old");
});

// ---- #1016: deploys, rollbacks and the scorecard ----
await leg("1016 words: a deploy command that ends with an exit code and speaks on stdout is quoted; only one that could not start says so", async () => {
  const { runCollect } = await import(join(CP, "server/spawn.ts")), { deploySay } = await import(join(CP, "server/routes/ship.ts"));
  eq(deploySay(await runCollect(["sh", "-c", "echo 'The files are back. Look, then accept.'; exit 1"], T)), { ok: false, say: "The files are back. Look, then accept." }, "its own words");
  eq([deploySay({ exit: 0, stdout: "rollback of staging: rolled back\n  staging of web is back at 0123456789ab\n  data: nothing to take back\n  statement: deploys/x.json", stderr: "" }).say, deploySay({ exit: 1, stdout: "", stderr: "Not done: x.\n  - no target web is set up\n  - name the person" }).say], ["Rollback of staging: rolled back. Staging of web is back at 0123456789ab. Data: nothing to take back.", "No target web is set up. Name the person."], "each line is a sentence of its own");
  ok(/^could not run/.test((await runCollect([join(T, "no-such-program")], T)).stderr), "a program that is not there");
});
// Plant: drop the unconfirmed() line from wordOf, or put "Failed" back for an unknown standing in cellOf.
await leg("an unknown move reads as unknown and a withdrawn one as not started", async () => {
  const { DeploysView } = await view("Deploys.tsx");
  const on = { tab: "now", repos: null, err: null, onRetry: () => undefined };
  const now = { target: "web", environment: "production", commit: "a".repeat(40), state: "unknown", healthy: true, url: null, at: "2026-12-20T10:00:00Z", verified: true, rehearsal: false, database: null, deploy: "ship-u" };
  const line = (id: string, kind: string, data: Record<string, unknown>) => ({ id, kind, at: "2026-12-20T10:00:00Z", target: "web", environment: "production", commit: "1234567890", by: null, trusted: true, data });
  for (const [kind, data] of [["deploy", { end: "failed", now: { state: "unknown" } }], ["deploy", { end: "held", now: { state: "unknown" } }], ["rollback", { end: "held", now: { state: "unknown" } }]] as const) {
    const h = draw(DeploysView, { ...on, tab: "history", open: "app:r|ship-u", at: "production", repos: [{ repo: "r", environments: [now], history: [line("ship-u", kind, data)] }] });
    ok(h.includes('data-mark="Unknown"') && !h.includes('data-mark="Failed"') && !/>(Failed|Taken back|Take-back failed|Take-back on hold)</.test(h) && text(h).includes("Check what is serving before another move."), `an unknown move reads as settled: ${text(h)}`);
  }
  const withdrawn = draw(DeploysView, { ...on, tab: "history", open: "app:r|ship-w", at: "production", repos: [{ repo: "r", environments: [], history: [line("ship-w", "deploy", { end: "withdrawn", reason: "the data step was blocked" })] }] });
  const past = { ...on, tab: "history", repos: [{ repo: "r", environments: [], history: [line("ship-w", "deploy", { end: "withdrawn" })] }] };
  ok(text(draw(DeploysView, { ...past, query: { q: "no-such-app" } })).includes("Nothing in the record matches") && !text(draw(DeploysView, past)).includes("Nothing in the record matches"), "History does not read its search from the address");
  ok(text(withdrawn).includes("Not started") && text(withdrawn).includes("The new build was not put there.") && !withdrawn.includes('data-mark="Failed"'), "a withdrawn move reads as failed");
});
await leg("1016 history: a deploy and a rollback are listed under their environment with their checks, statement and what is there now; an unsigned line says nothing relies on it", async () => {
  const { DeploysView, incidentReadback, originalIncidentDeployment } = await view("Deploys.tsx");
  const on = { tab: "now", repos: null, err: null, onRetry: () => undefined };
  const checks = (o: Record<string, unknown> = {}) => ({ health: { status: "healthy", url: "https://shop.example.com", note: "answered 200" }, scripts: [{ script: "checks/pay.sh", ok: true, note: "passed" }], errors: { state: "watched", note: "0 new errors in 300 seconds (2 allowed)" }, ...o });
  const line = (id: string, kind: string, data: Record<string, unknown>, o: Record<string, unknown> = {}) => ({ id, kind, at: "2026-12-20T10:00:00Z", target: "web", environment: "production", commit: "1234567890", by: null, trusted: true, data, ...o });
  const history = [
    line("ship-1", "deploy", { end: "accepted", statement: "deploys/ship-1.json", checks: checks(), decision: { action: "accept", reason: "the app answers and every check that ran passed", by: "rule" } }, { commit: "aaaaaaa111" }),
    line("ship-2", "deploy", { end: "rolled back", statement: "deploys/ship-2.json", checks: checks({ health: { status: "FAILED_HEALTH", url: null, note: "answered 500" }, scripts: [] }), decision: { action: "roll_back", reason: "the app answered 500", by: "model" }, rolled_back: { ok: true, to: "aaaaaaa111", data: { note: "no migration was recorded for reversal" } } }),
    line("ship-3", "rollback", { end: "rolled back", reason: "prices were wrong", rolled_back: { ok: true, to: "bbbbbbb222" } }, { by: "ana" }),
    line("ship-4", "yes", {}, { trusted: false, by: "eve" }),
    line("ship-5", "approval", { class: "production-data" }, { target: null, environment: null, by: "sam" }),
    line("ship-8", "accept", { finding: { plain: "GET /api/prices returns data to a visitor who has not signed in" }, reason: "the price list is public" }, { target: null, environment: null, commit: null, by: "sam" }),
    line("ship-9", "accept", { end: "accepted", held_for: "the total is wrong", reason: "the script reads an old label" }, { environment: "preview", by: "ana" }),
  ];
  const incident = line("incident-1", "incident", { deploy: "ship-2" });
  eq(originalIncidentDeployment(history, incident), history[1], "incident links to its exact deployment, including an earlier rollout");
  eq(originalIncidentDeployment([history[1], history[1]], incident), null, "ambiguous deployment IDs offer no link");
  eq(originalIncidentDeployment(history, { ...incident, commit: "another-head" }), null, "matching ID cannot substitute for the wrong revision");
  eq(originalIncidentDeployment(history, { ...incident, data: {} }), null, "missing deployment evidence never follows the latest build");
  // the read accepts only the shapes the record writes: a digest for the incident, a ship id for the deploy
  const row = { id: "1a".repeat(32), target: "web", environment: "production", release: "1234567890",
    opened: "2026-12-20T10:00:00.000Z", team: "orders", deploy_id: "ship-20261220T100000Z-abc123" };
  eq(incidentReadback("acme/shop", { repo: "acme/shop", incidents: [row] }), [row], "repository readback holds the exact incident");
  eq(incidentReadback("acme/shop", { repo: "foreign/shop", incidents: [row] }), null, "a foreign repository cannot attach incidents");
  eq(incidentReadback("acme/shop", { repo: "acme/shop", incidents: [row, { ...row, recovered_at: "2026-12-20T11:00:00.000Z" }] }),
    null, "conflicting duplicate recovery evidence cannot be reported as confirmed");
  const now = { target: "web", environment: "production", commit: "bbbbbbb222", state: "live", healthy: true, url: "https://shop.example.com", at: "2026-12-20T10:00:00Z", verified: true, rehearsal: false, database: null };
  // the record of a place is in the side panel of its app
  const html = draw(DeploysView, { ...on, open: "github.com/acme/shop|web", repos: [{ repo: "github.com/acme/shop", environments: [now, { ...now, environment: "preview", state: "held" }], history }] });
  const scoped = [{ repo: "github.com/acme/shop", environments: [now, { ...now, environment: "preview", state: "held" }], history }];
  const previewOnly = draw(DeploysView, { ...on, open: "github.com/acme/shop|web", at: "preview", repos: scoped });
  ok(previewOnly.includes('aria-label="Preview of web"') && !previewOnly.includes('aria-label="Production of web"') &&
    previewOnly.includes("See every environment for this app"), "environment-specific panels preserve the selected scope");
  const badEnv = draw(DeploysView, { ...on, open: "github.com/acme/shop|web", at: "unknown", repos: scoped });
  ok(badEnv.includes("Record unavailable") && !badEnv.includes('data-testid="place"'), "unsupported environments cannot open current actions");
  const t = text(html);
  for (const w of ["web acme/shop Production Taken back It answered at the last recorded check, which is not a check made now. Build bbbbbbb had a VERIFIED receipt on 2026-12-20.", "The app answered 500. It went back to aaaaaaa.", "Does it answer: answered 500", "No acceptance script ran against it.", "Data: No migration was recorded for reversal.", "Taken back by ana: prices were wrong. It went back to bbbbbbb.", `Accepted ${Math.floor((Date.now() - Date.parse(now.at)) / 86_400_000)}d ago, build aaaaaaa The app answers and every check that ran passed.`, "1 of 1 acceptance script passed against it.", "Errors after it: 0 new errors in 300 seconds (2 allowed)", "signed statement: deploys/ship-1.json", "This line is not signed by this computer, so nothing relies on it.", "Preview Held A build is there and nobody has accepted it.", "Ask the Hub owner to review the original deployment in Live.", "Accepted by ana: the script reads an old label. It was held because: The total is wrong.", "A safety finding was accepted by sam: GET /api/prices returns data to a visitor who has not signed in. The reason: The price list is public.", "Approvals and notes (2)", "Approved production data by sam."]) ok(t.includes(w), `missing: ${w} in ${t}`);
  const rehearsal = draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [{ ...now, rehearsal: true }], history: [line("local", "deploy", { end: "accepted", rehearsal: true })] }] });
  ok(rehearsal.includes('data-mark="Rehearsal"') && !rehearsal.includes('data-mark="Live"') && !rehearsal.includes("https://shop.example.com"), "a rehearsal never looks like a live app");
  const unsigned = draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("old", "deploy", { end: "accepted", checks: checks() }, { trusted: false })] }] });
  ok(unsigned.includes('data-mark="Unknown"') && !unsigned.includes('data-mark="Live"') && !unsigned.includes("Passed"), "an unsigned line cannot prove a deployment or a check");
  const over = draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("ship-6", "deploy", { end: "held", checks: checks({ errors: { state: "watched", note: "7 new errors", new_errors: 7, allowed: 2 } }) })] }] });
  const red = /data-state="Failed"[^>]*><b>Failed<\/b><\/span> /;
  ok(new RegExp(`${red.source}Errors after it: 7 new errors`).test(over) && !red.test(draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("ship-7", "deploy", { end: "accepted", checks: checks() })] }] })), "more errors than allowed look like a pass");
  const cannotSee = text(draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("ship-10", "rollback", { end: "held", reason: "prices were wrong", rolled_back: { ok: true, to: "bbbbbbb222", unseen: true, data: { note: "the data waits for a person" } } }, { by: "ana" }), line("ship-11", "accept", { end: "held", reason: "it runs", data_back: { note: "the reversal failed" } }, { by: "ana" })] }] }));
  ok(cannotSee.includes("Waits for you") && cannotSee.includes("The files of build bbbbbbb are back in the repository. Loki cannot see when they run") && !/Take-back failed|It went back to/.test(cannotSee), `a take-back nobody can see yet: ${cannotSee}`);
  ok(cannotSee.includes("Still held") && cannotSee.includes("Data: The reversal failed.") && !cannotSee.includes("Accepted by a person"), "an accept whose data did not go back reads as accepted");
  const unfinished = (data: object) => text(draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("ship-12", "rollback", data, { by: "ana" })] }] }));
  for (const data of [{ end: "started" }, { end: "held", rolled_back: { ok: false, to: null } }, { end: "held", rolled_back: { ok: false, to: "bbbbbbb222", data: { note: "check the migration" } } }]) {
    const partial = unfinished(data);
    ok(!/Taken back by|It went back to/.test(partial) && partial.includes("Check the running build"), partial);
  }
  ok(!cannotSee.includes("Taken back by"), "an unseen version was only requested");
  const simulated = unfinished({ end: "rolled back", rehearsal: true, rolled_back: { ok: true, to: "bbbbbbb222" } });
  ok(simulated.includes("Rollback rehearsed by ana") && !simulated.includes("Taken back by"), simulated);
  const unknown = text(draw(DeploysView, { ...on, open: "r|web", repos: [{ repo: "r", environments: [], history: [line("ship-13", "rollback", { end: "rolled back", rolled_back: { ok: true, to: "bbbbbbb222", data: { note: "all rows restored" } } }, { by: "ana", trusted: false })] }] }));
  ok(unknown.includes("Unverified record") && !/Taken back by|It went back to|[Aa]ll rows restored/.test(unknown), unknown);
  ok(t.indexOf("Taken back by ana") < t.indexOf("The app answered 500"), "the newest first");
  const say = (o: Record<string, unknown>): string => text(draw(DeploysView, { ...on, ...o })).replace("Deploys and rollbacks Scorecard ", "").replace("What is live where, since when, and what is waiting for a yes.", "").trim();
  eq([say({}), say({ repos: [] }).split(". ")[0], say({ err: { status: 403, message: "x" } }).split(". ")[0], say({ err: { status: 500, message: "The control service hit an error." } })], ["Reading what was deployed", "Now History 0 No deployments recorded Set up a place for an app before deploying its first build", "The Hub could not confirm access to deployment history Check your sign-in and organization", "Something went wrong The control service hit an error. Reading what was deployed failed. Try again"], "the four states");
});
await leg("first place: Deploys offers the set-up to who decides, and a local address is a link only on this computer", async () => {
  const { DeploysView, PlacePanel, placeLinesFor } = await view("Deploys.tsx"), { appHref } = await view("AppDoor.tsx");
  const on = { repos: [], err: null, onRetry: () => undefined, noPlace: [{ repo: "github.com/acme/notes", kind: "node" }] };
  // Plant: leave Hold enabled, or drop the line about a failed read.
  const again = { ...on, canDecide: true, noPlace: [{ repo: "r", name: "r" }] };
  const reading = draw(DeploysView, { ...again, earlier: { turn: 1, off: true, failed: null } }), missed = draw(DeploysView, { ...again, earlier: { turn: 1, off: true, failed: "The Hub did not answer." } });
  ok(/<fieldset disabled=""[^>]*><section[^>]*data-testid="no-place"/.test(reading) && !/<fieldset disabled/.test(draw(DeploysView, again)), "a decision stays on while the page is read again");
  ok(text(missed).includes("Could not read again: The Hub did not answer. What is shown was read earlier and may be old") && !text(reading).includes("may be old"), "a failed read is not said to leave old figures");
  // Plant: draw the warning above the tabs while a panel is open too.
  eq(text(draw(DeploysView, { ...again, open: "app:none", earlier: { turn: 1, off: true, failed: "The Hub did not answer." } })).split("Could not read again").length - 1, 1, "one warning with a panel open");
  const mine = text(draw(DeploysView, { ...on, canDecide: true })), theirs = text(draw(DeploysView, on));
  for (const t of [mine, theirs]) ok(t.includes("Apps with no place yet") && t.includes("acme/notes needs a place to run."), `the part: ${t}`);
  ok(mine.includes("Set up a place on this computer") && !theirs.includes("Set up a place on this computer"), "the press is for who decides");
  const none = () => undefined;
  const panel = text(draw(PlacePanel, { repo: "github.com/acme/notes", start: "", port: "4300", lines: "{}", found: false, fixed: false, busy: false, ready: false, onStart: none, onPort: none, onYes: none, onClose: none }));
  ok(panel.includes("not on the internet") && !/\blive\b|internet/i.test(panel.replace("not on the internet", "")), `the panel claims no more than this computer: ${panel}`);
  eq(JSON.parse((placeLinesFor as (l: string, s: string, p: number) => string)(JSON.stringify({ name: "this-computer", local: { start: ["sh", "-c", ""], port: 4300 } }, null, 2), "npm start", 4400)), { name: "this-computer", local: { start: ["sh", "-c", "npm start"], port: 4400 } }, "the lines follow the fields");
  const { AppHome } = await view("GitHubCard.tsx");
  ok(text(draw(AppHome, { app: { name: "notes" }, source: "s", run: "r", recordHref: "#x" })).includes("Reading the code-host connection."), "the page of an app says what it reads");
  const href = appHref as (u: string) => string | null, here = globalThis.location as { hostname: string }, was = here.hostname;
  try {
    here.hostname = "hub.example.test";
    eq([href("http://127.0.0.1:4300"), href("http://example.test"), href("https://shop.example.com")], [null, null, "https://shop.example.com/"], "away from this computer");
    here.hostname = "127.0.0.1";
    eq([href("http://127.0.0.1:4300"), href("http://example.test")], ["http://127.0.0.1:4300", null], "on this computer");
  } finally {
    here.hostname = was;
  }
});
await leg("1016 scorecard: Montrics, where the scorecard is since 13.8.0, shows what stayed out of what is known, a share of nothing in words, and a cost nobody measured as not measured, never as $0.00 or 0%", async () => {
  const { MontricsView, askedOf, questionOf } = await view("Montrics.tsx");
  const { costPerDelivered, figure, split, weeks } = await import(join(LK, "measures/compute.ts"));
  const { SIX } = await import(join(LK, "measures/defs.ts"));
  const p = { from: "2026-11-01T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" };
  const piece = (id: string, stayed: boolean | null, usd: number | null, merged = "2026-11-02T00:00:00Z") => ({ id, title: id, org: null, teams: [], repo: "acme/shop", asked_at: null, goal_id: null, waiting: null, pr: { url: "u", state: "merged", merged_at: merged, reverted: stayed === false, stayed, edited: false, fixed: false, grade: "reviewed", checked_at: null },
    tries: [{ source_id: "s", run_id: `e10-${id}`, n: 1, started_at: "2026-11-01T10:00:00Z", ended_at: "2026-11-01T11:00:00Z", last_heard_at: null, state: "ended", label: "VERIFIED", model: null, person: null, usd, partial_usd: 0, agent_sessions: 1, trace_id: null, cause: null, whose: null }] });
  const draws = (pieces: unknown[], cost?: unknown): { t: string; f: unknown } => {
    const f = { now: "2026-12-21T12:00:00.000Z", pieces, deploys: [], read_at: { runs: "2026-12-21T12:00:00.000Z", prs: null }, late: [], removed_runs: 0 }, fig = (id: string) => figure(id, f, {}, p, () => `/v1/montrics/rows?measure=${id}`);
    const page = { period: p, before: p, days: 51, scope: {}, tz: "UTC", read_at: f.read_at, late: [], say: "", six: SIX.map(fig), cost_per_delivered: costPerDelivered(f, {}, p), cost_per_kept: "Not enough yet", activity: { sessions: fig("sessions"), pieces: pieces.length, running: fig("running"), lost: fig("lost"), not_now: fig("not_now"), repositories: 1, people: 0 },
      weeks: weeks(f, {}), causes: [], waits: [], deploys: { made: fig("deploys"), taken_back: fig("rollbacks"), held: fig("deploys_held") }, time_buckets: [], removed: null, check: { checked_at: null, differences: null, say: "" }, filters: { orgs: [], teams: [], repos: [] }, people_names: false, definitions: [] };
    return { t: text(draw(MontricsView, { page, cost, asked: askedOf({}), q: questionOf(askedOf({})), here: {}, onOpen: () => undefined, onFilter: () => undefined, said: null, share: () => undefined, csv: () => undefined })), f };
  };
  // the cost tile is read apart from the page: every attempt is in it, and a price that is missing keeps the whole cost unsaid
  const { t } = draws([piece("a", true, 2), piece("b", true, 2), piece("c", false, 5)], { accepted: 2, tries: 3, per_accepted_usd: null, known_usd: 0, missing: 3, stages: [{ stage: "build", known_usd: 0, missing: 3 }] });
  for (const w of ["Not enough yet: 2 of 3 settled (10 are needed)", "Cost per accepted change not measured", "No positive charge has been confirmed", "build Unpriced"]) ok(t.includes(w), `missing: ${w} in ${t}`);
  const priced = draws(["a", "b"].map((id) => piece(id, true, 3)), { accepted: 2, tries: 2, per_accepted_usd: 3, known_usd: 6, missing: 0, stages: [{ stage: "build", known_usd: 6, missing: 0 }] }).t;
  ok(priced.includes("Cost per accepted change $3.00") && priced.includes("Known charges $6.00"), `two changes at $3.00 each: ${priced}`);
  ok(!t.includes("%"), "a share of three is no percent");
  const thin = draws([piece("a", null, null, "2026-12-15T00:00:00Z")]);
  ok(thin.t.includes("Not enough yet: no change has settled") && thin.t.includes("Not measured") && !/NaN|(?:^|\s)0%/.test(thin.t) && !thin.t.slice(0, thin.t.indexOf("Are we delivering")).includes("$0.00") && thin.t.includes("10-26 Not measured"), `nothing invented: ${thin.t}`);
  ok(thin.t.includes("1 started on 1 piece of work in 1 repository, asked for by 0 people."), `one is said as one: ${thin.t.slice(-400)}`);
  eq(weeks(thin.f, {}).filter((w: any) => w.spent_usd !== 0).map((w: any) => [w.from.slice(0, 10), w.spent_usd]), [["2026-10-26", null]], "the one week with a session, whose cost nobody measured");
  const [one] = split(thin.f, {}, p, "repo", () => "");
  eq([one.spent.value, one.spent.text, one.per_delivered], [null, "Not measured", "Not measured"], "a row of the split");
});

// ---- #1024: an old system moved slice by slice ----
await leg("Montrics money: a cost per accepted change and its charges are written to cents", async () => {
  const { AcceptedSpend } = await view("Montrics.tsx");
  const spend = text(draw(AcceptedSpend, { cost: { accepted: 47, tries: 81, per_accepted_usd: 3.121251, known_usd: 146.698797, missing: 0, stages: [{ stage: "build", known_usd: 0.001234, missing: 0 }] } }));
  for (const w of ["$3.12 per accepted change.", "Known charges $146.70", "build under $0.01"]) ok(spend.includes(w), `${w} in ${spend}`);
  ok(!/\$[\d,]+\.\d{3}/.test(spend), `no amount past cents: ${spend}`);
});
await leg("Home customer effect: what nobody stated is said once for the list, not under every row", async () => {
  const { CustomerLines } = await view("CustomerEffect.tsx");
  const line = (change_id: string, who: unknown, how: unknown) => ({ kind: "change", change_id, repo: "acme/shop", at: null, title: change_id, what: "Merged", who, how, run: null });
  const stated = { text: "Billing staff", source: "request" }, said = (lines: unknown[]) => text(draw(CustomerLines, { lines }));
  const none = said([line("a", null, null), line("b", null, null)]), mixed = said([line("a", null, null), line("b", stated, null)]);
  eq(none.split("not stated").length - 1, 1, `said once for the list: ${none}`);
  ok(mixed.includes("Who is affected: Billing staff (from the request). How: not stated."), `a row with one of the two keeps both: ${mixed}`);
  eq(mixed.split("Who is affected:").length - 1, 1, `the row with neither carries no line: ${mixed}`);
  ok(said([{ ...line("a", null, null), unread: true }]).includes("Who is affected: not known. How: not known."), "what was not read is shown as not known");
});

await leg("1024 route: each move of a folder on this machine is listed with its slices as its log says; a log that cannot be read is named; a scoped token gets none", async () => {
  const { TransformLog, transformDir } = await import(join(LK, "transform/record.ts"));
  const dir = join(T, "old-billing");
  const id = "mod-20261220T100000Z-abc123";
  mkdirSync(transformDir(dir, id), { recursive: true });
  const log = new TransformLog(dir, id);
  log.append("transform.started", { to: "python3", branch: `loki/transform-${id}`, old_commit: "a".repeat(40) });
  log.append("slices.planned", { slices: ["totals", "refunds", "export", "report"], sha256: "x" });
  for (const slice of ["totals", "refunds", "export"]) log.append("slice.captured", { slice, tests: 12, held_out: ["t1", "t2"], sha256: "x", old_commit: "a", runtime: "Python 2.7.18", python: "python2", python2: true, branch_pct: 81.4, inputs_from: "a file", dropped: 0, program_runs: null, classes: [] });
  log.append("slice.proven", { slice: "totals", commit: "b".repeat(40), compared: 12, statement: "x" });
  log.append("slice.cutover", { slice: "totals", target: "staging", side: "new", commit: "b", by: "ana", ok: true, deploy_record: null });
  log.append("slice.held", { slice: "refunds", at_step: "prove", reasons: ["2 recorded tests differ", "test 4: 10.00 became 10.0"] });
  const torn = "mod-20261219T100000Z-abc124";
  mkdirSync(join(transformDir(dir, torn), "events.jsonl"), { recursive: true }); // a folder where the log should be: it cannot be read
  const h = hub({ repoDir: dir });
  const a = (await h.ask("GET", "/v1/transforms")).json;
  eq(a.moves.map((m: any) => [m.id, m.repo, m.to]), [[id, "old-billing", "python3"]], "the move");
  eq(a.moves[0].slices.map((x: any) => [x.slice, x.step, x.tests, x.proven?.compared ?? null, x.held?.reasons.length ?? null, x.targets.map((t: any) => `${t.target} ${t.side}`)]), [["totals", "proven", 12, 12, null, ["staging new"]], ["refunds", "held", 12, null, 2, []], ["export", "captured", 12, null, null, []], ["report", "planned", null, null, null, []]], "each slice");
  ok(!JSON.stringify(a).includes(dir) && !JSON.stringify(a).includes('"t1"'), "no path of this machine, and no name of a held out test");
  eq((await h.ask("GET", "/v1/transforms", undefined, h.person("ada", "admin"))).status, 403, "a scoped token");
  const checkout = (path: string, host: string, move: string, source?: string) => {
    mkdirSync(transformDir(path, move), { recursive: true });
    for (const args of [["init", "-q"], ["remote", "add", "origin", `https://${host}/acme/billing.git`]])
      eq(Bun.spawnSync(["git", "-C", path, ...args]).exitCode, 0, "synthetic checkout");
    if (move !== id) new TransformLog(path, move).append("transform.started", { to: "python3", branch: `loki/transform-${move}`, old_commit: "c".repeat(40) });
    if (source) h.db.insert(schema.localRepos).values({ sourceId: source, realpath: path, name: "old-billing", discoveredAt: "2026-12-20T00:00:00Z" }).run();
  };
  checkout(dir, "github.com", id);
  const enterpriseId = "mod-20261220T100000Z-abc125";
  checkout(join(T, "enterprise", "old-billing"), "github.example.com", enterpriseId, "source-enterprise-move");
  const scoped = (repo: string) => h.ask("GET", `/v1/transforms?repo=${encodeURIComponent(repo)}`);
  const github = await scoped("acme/billing"), enterprise = await scoped("github.example.com/acme/billing");
  eq([github.json.scope, github.json.moves.map((m: any) => m.id)], ["github.com/acme/billing", [id]], "GitHub slug cannot select Enterprise");
  eq([enterprise.json.scope, enterprise.json.moves.map((m: any) => m.id)], ["github.example.com/acme/billing", [enterpriseId]], "Enterprise history needs the exact host and path");
  checkout(join(T, "duplicate", "old-billing"), "github.com", "mod-20261220T100000Z-abc126", "source-duplicate-move");
  const ambiguous = await scoped("github.com/acme/billing");
  eq([ambiguous.status, ambiguous.json.code], [409, "move_scope_ambiguous"], "duplicate checkouts refuse scoped history");
  h.close();
});
await leg("1024 states: the page draws a slice in each state with its tests, whether it is the same as the old code and what each place runs, and folds away a plan nobody went on with", async () => {
  const { MovesView } = await view("Moves.tsx");
  const slice = (name: string, step: string, o: Record<string, unknown> = {}) => ({ slice: name, step, tests: step === "planned" ? null : 12, held_out: 2, branch_pct: null, runtime: null, built: null, proven: null, held: null, targets: [], ...o });
  const move = { id: "mod-1", repo: "old-billing", to: "python3", branch: "loki/transform-mod-1", old_commit: "a", started_at: "2026-12-20T10:00:00Z", pr_url: null, slices: [
    slice("totals", "proven", { proven: { compared: 12, commit: "b" }, targets: [{ target: "production", side: "new", at: "2026-12-21T10:00:00Z", by: "ana" }] }), slice("tax_rates", "proven", { proven: { compared: 1, commit: "b" }, targets: [{ target: "staging", side: "old", at: "2026-12-21T10:00:00Z", by: "ana" }] }),
    slice("refunds", "held", { held: { at_step: "prove", reasons: ["2 recorded tests differ", "test 4: 10.00 became 10.0"] } }), slice("export", "captured"), slice("report", "planned")] };
  const on = { moves: [move], unread: [], err: null, onRetry: () => undefined };
  const t = text(draw(MovesView, { ...on, moves: [move, { ...move, id: "mod-0", slices: [slice("x", "planned")] }], unread: [{ repo: "crm", id: "mod-9" }] }));
  for (const w of ["old-billing to python3", "2 of 5 slices proven equal. 1 with a recorded cutover to new code.", "Check the target to confirm what is serving now.", "Proven equal All 12 recorded tests gave the same result with the old code deleted. production: new code recorded 2026-12-21, by ana", "tax rates", "staging: old code recorded 2026-12-21, by ana", "On hold It stopped: 2 recorded tests differ. No target cutover recorded.", "Tests recorded The new code is not written yet.", "- Not started Nothing was recorded from the old code yet.", "1 plan nobody went on with", "A move in crm could not be read (mod-9)."]) ok(t.includes(w), `missing: ${w} in ${t}`);
  const say = (o: Record<string, unknown>): string => text(draw(MovesView, { ...on, ...o }));
  eq([say({ moves: null }), say({ moves: [] }).split(". ")[0], say({ err: { status: 403, message: "x" } }).split(". ")[0], say({ err: { status: 0, message: "The Hub did not answer." } })], ["Reading the moves on this computer", "No old system is being moved A move is listed here when Loki starts to move an old system slice by slice on this computer", "Not shown from here Moves are read from the folders of the computer that runs this Hub", "Something went wrong The Hub did not answer. The Hub may be down. Try again"], "the four states");
});
await leg("Live recovery binds acceptance notes to the exact signed move rather than a repeated SHA", async () => {
  const { Recovery } = await view("Deploys.tsx");
  const now = { deploy: "move-current", target: "web", environment: "staging", commit: "a".repeat(40), state: "held" };
  const base = { target: now.target, environment: now.environment, commit: now.commit, trusted: true };
  const move = { ...base, id: now.deploy, kind: "deploy", data: { decision: { reason: "Reviewing the rollout" }, data: { note: "A delayed job still holds the schema." } } };
  const held = (accepts: string) => ({ ...base, id: "accept-1", kind: "accept", data: { accepts, end: "held", data_back: { note: "Specific rollback blockers." } } });
  const old = text(draw(Recovery, { now, lines: [held("move-previous"), move] }));
  const exact = text(draw(Recovery, { now, lines: [held("move-current"), move] }));
  ok(old.includes("A delayed job still holds the schema.") && !old.includes("Specific rollback blockers."), old);
  ok(exact.includes("Specific rollback blockers.") && exact.includes("Still on hold"), exact);
});
await leg("Work goal links preserve the checkout when an opaque list return is attached", async () => {
  const { goalSummary } = await view("WorkList.tsx");
  const { withWorkReturn } = await import(join(UI, "src/lib/nav.ts"));
  const { parse } = await import(join(UI, "src/lib/router.ts"));
  const goal = { program_id: "abcd1234", goal: "Compare order counters", bucket: "running", state: "running", waiting_for: null, questions: [] };
  const id = "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf";
  const first = parse(withWorkReturn(goalSummary({ ...goal, repo: "acme/orders" }).href, id));
  const second = parse(withWorkReturn(goalSummary({ ...goal, repo: "beta/orders" }).href, id));
  eq([first.goal, first.query?.repo, first.query?.back, second.goal, second.query?.repo, second.query?.back],
    [goal.program_id, "acme/orders", id, goal.program_id, "beta/orders", id], "the same goal ID and return token still open distinct checkouts");
});

// ---- #1003: administration and audit ----
const orgsOf = (h: ReturnType<typeof hub>) => {
  tenancy.createOrg(h.db, { id: "acme", name: "Acme" });
  tenancy.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/shop"] });
  return { ada: h.person("ada", "admin", "acme"), vic: h.person("vic", "viewer", "acme") };
};
const lines = (t: string): any[] => t.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
await leg("1003 role: an admin reads and changes people, endpoints, retention and audit of their own organisation; a viewer, a member and an operator are refused each of them, and only the owner makes an organisation", async () => {
  const h = hub();
  const { ada, vic } = orgsOf(h);
  const pages = ["/v1/org/retention", "/v1/orgs", "/v1/org/tokens", "/v1/audit/records", "/v1/audit/export"];
  for (const [who, token] of [["viewer", vic], ["member", h.person("mia", "member", "acme")], ["operator", h.person("oli", "operator", "acme")]] as const) {
    const got = [];
    for (const p of pages) got.push((await h.ask("GET", p, undefined, token)).status);
    got.push((await h.ask("PUT", "/v1/org/endpoints", { host: "api.example.com" }, token)).status, (await h.ask("PUT", "/v1/org/members/mia", { role: "admin" }, token)).status);
    eq(got, Array(7).fill(403), `a ${who}`);
    eq((await h.ask("GET", "/v1/org/endpoints", undefined, token)).json.org, "acme", `a ${who} reads the list a run of theirs is held to`);
  }
  for (const p of pages) eq((await h.ask("GET", p, undefined, ada)).status, 200, `an admin: ${p}`);
  eq((await h.ask("PUT", "/v1/org/members/smm", { role: "member" }, ada)).status, 400, "a name nobody knows, when a role was to be changed");
  eq([(await h.ask("PUT", "/v1/org/members/sam", { role: "member", add: true }, ada)).status, (await h.ask("GET", "/v1/org/members", undefined, ada)).json.members.map((m: any) => m.user_id).includes("sam")], [200, true], "an admin adds a person");
  eq((await h.ask("GET", "/v1/orgs", undefined, ada)).json.orgs.map((o: any) => [o.id, o.people > 0, o.repos]), [["acme", true, ["acme/shop"]]], "an admin sees their own organisation only");
  eq((await h.ask("POST", "/v1/orgs", { id: "x", name: "X" }, ada)).status, 403, "an admin makes none");
  eq((await h.ask("POST", "/v1/orgs", { id: "beta", name: "Beta" })).json.orgs.map((o: any) => o.id).sort(), ["acme", "beta", "main"], "the owner does");
  eq([(await h.ask("POST", "/v1/orgs/beta/repos", { repo: "acme/shop" })).status, (await h.ask("POST", "/v1/orgs/beta/repos", { repo: "beta/app" })).json.orgs.find((o: any) => o.id === "beta").repos], [400, ["beta/app"]], "a repository belongs to one");
  eq((await h.ask("GET", "/v1/org/members?org=acme")).json.members.length, 5, "the owner opens any of them");
  eq((await h.ask("GET", "/v1/org/endpoints?org=beta", undefined, ada)).json.org, "acme", "an admin's own is used whatever is asked");
  h.close();
});
await leg("1003 endpoints: with no list nothing is held; with one, a run that would send code elsewhere, or cannot say where, is stopped before it starts, and the run asks with its own endpoint", async () => {
  const h = hub();
  const { ada } = orgsOf(h);
  const held = async (repo: string): Promise<string[] | null> => (await h.ask("GET", `/v1/caps/check?person=mia&repo=${repo}`)).json.policy.hosts;
  const list = (host: string, allowed = true) => h.ask("PUT", "/v1/org/endpoints", { host, allowed }, ada);
  eq(await held("acme/shop"), null, "no list");
  await list("API.Example.com");
  eq((await list("*.models.example.net")).json.endpoints.map((e: any) => e.host), ["*.models.example.net", "api.example.com"], "set");
  eq([await held("acme/shop"), await held("ana/own")], [["*.models.example.net", "api.example.com"], null], "a run of the organisation is told the list, another one's work is not held");
  const { listed } = await import(join(LK, "util/company_endpoints.ts"));
  const hosts = (await held("acme/shop"))!;
  eq(["api.example.com:443", "eu.models.example.net:443", "api.elsewhere.com:443", "models.example.net.evil.com:443", "models.example.net:443"].map((e) => listed(e, hosts)), [true, true, false, false, false], "what the list covers");
  eq(["gw.example.com:8443", "gw.example.com:443"].map((e) => listed(e, ["gw.example.com:8443"])), [true, false], "a port in the list means that port, and a run says its own");
  for (const bad of ["https://api.example.com", "api.example.com/v1", "user@api.example.com", "*", "*.com", ""]) eq((await list(bad)).status, 400, `refused: ${bad}`);
  eq((await list("nobody.example.com", false)).status, 400, "taken off a list it is not on");
  eq(h.db.$client.query("select count(*) n from actions where kind like 'endpoint.%' and org_id = 'acme'").get().n, 9, "each change and refusal is on record");
  const { budgetStart } = await import(join(LK, "e10ext/budget_cap.ts"));
  const repo = join(T, "endpoint-checkout");
  mkdirSync(repo, { recursive: true });
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/shop.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const real = process.stderr.write.bind(process.stderr);
  let said = "";
  process.stderr.write = ((x: string) => { said += x; return true; }) as typeof process.stderr.write;
  const fetchImpl = ((u: string, i: RequestInit) => { const r = new Request(u, i); r.headers.set("host", "127.0.0.1"); return h.app.fetch(r, { requestIP: () => ({ address: "127.0.0.1" }) }); }) as unknown as typeof fetch;
  const start = (base: string) => budgetStart(repo, "r", { usd: 0, source: "default" }, { HOME, PATH: process.env.PATH, LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: OWNER, ANTHROPIC_BASE_URL: base }, { fetchImpl, provider: "claude" });
  let codes: unknown[] = [];
  try {
    codes = [await start("https://api.example.com"), await start("https://api.elsewhere.com")];
  } finally {
    process.stderr.write = real;
  }
  eq(codes, [null, 3], `a start: ${said}`);
  ok(said.includes("loki: run not started: api.elsewhere.com is not an endpoint acme sends code to; an admin listed: *.models.example.net, api.example.com"), said);
  h.close();
});
await leg("1003 audit: the page and the export hold the same records; a person, a run and an action each narrow both the same way, and every page of the list is read once and in order", async () => {
  const h = hub();
  const { ada } = orgsOf(h);
  for (let i = 0; i < 70; i++) await h.ship("src-a", `e10-n${i}`, [{ type: "run.started", ts: `2026-12-19T10:${String(i % 60).padStart(2, "0")}:00Z`, data: { origin_repo: "acme/shop", actor: i % 2 ? "mia" : "bo", task_source: "text" } }, { type: "run.completed", ts: `2026-12-19T12:${String(i % 60).padStart(2, "0")}:00Z`, data: { verdict: "FAILED", not_proven: [] } }]);
  await h.ask("POST", "/v1/runs/src-a/e10-n1/decisions", { item: "x", decision: "fair" }, ada);
  await h.ask("PUT", "/v1/org/retention", { audit: 400 }, ada);
  const id = (r: any): string => `${r.type} ${r.action} ${r.id}`;
  const all = async (q: string): Promise<any[]> => {
    const got: any[] = [];
    let cursor: string | null = null;
    do {
      const p = (await h.ask("GET", `/v1/audit/records?${q}${cursor ? `&cursor=${cursor}` : ""}`, undefined, ada)).json;
      got.push(...p.records);
      cursor = p.next_cursor;
    } while (cursor);
    return got;
  };
  const file = async (q: string): Promise<any[]> => lines((await h.ask("GET", `/v1/audit/export?${q}`, undefined, ada)).text);
  // each reading is itself an audit row, so the export's own rows are left out of both
  const plain = (rs: any[]): string[] => rs.filter((r) => r.action !== "audit.export").map(id);
  for (const q of ["", "person=mia", "run=e10-n1", "action=run.end", "action=run.", "person=ada", "since=2026-12-19T12:30:00Z", "person=mia&action=run.start"]) {
    const page = plain(await all(q));
    eq([...page].sort(), plain(await file(q)).sort(), `the same rows: ${q || "no filter"}`);
    eq(new Set(page).size, page.length, "once each");
    ok(page.length > 0, `nothing matched: ${q}`);
  }
  const times = (await all("action=run.end")).map((r) => r.ts);
  eq(times, [...times].sort().reverse(), "the newest first");
  eq([(await all("person=mia&action=run.start")).length, (await all("run=e10-n1")).map((r) => r.action).sort()], [35, ["run.decision", "run.end", "run.start"]], "what the filters pick");
  await h.ship("src-a", "e10-pol", [{ type: "run.started", data: { origin_repo: "acme/shop", actor: "pia" } }, { type: "policy.decided", data: { action: "deploy", decision: "deny", subject: "production" } }]);
  const f = (await h.ask("GET", "/v1/audit/records", undefined, ada)).json.facets;
  ok(f.actions.includes("deploy"), "a policy decision cannot be picked");
  ok(f.people.includes("mia") && f.people.includes("user:ada@acme") && f.actions.includes("retention.set"), JSON.stringify(f));
  h.close();
});
await leg("1003 pages: each admin page draws what it changes in plain words; an organisation's admin is offered no new organisation; the audit page names each record's person and action and offers the export", async () => {
  const { PersonPanel, Access, Refused } = await view("Org.tsx");
  const { RolesTable, Endpoints, RetentionForm, Tenants, Tokens, Audit, auditFilters, moreOf } = await view("Admin.tsx");
  const { RunnersView } = await view("Runners.tsx");
  const nothing = async () => undefined, none = () => undefined;
  const admin = { kind: "user", actor: "user:ada@acme", role: "admin", scopes: ["org:admin"] };
  const has = (t: string, words: string[]): void => { for (const w of words) ok(t.includes(w), `missing: ${w} in ${t}`); };
  has(text(draw(RolesTable, {})), ["operator", "Also starts and stops work."]);
  const person = (o: Record<string, unknown>, leave: unknown[] = []): string => draw(PersonPanel, { m: { user_id: "mia", role: "member", email: "mia@example.com", name: "Mia", spent_usd: null, unpriced_runs: 0, last_seen: null, ...o }, cap: null, each: null, leave, onClose: none, company: false, qs: "", acts: Object.fromEntries(["onRole", "onRemove", "onCap", "onTakeBack"].map((k) => [k, nothing])) });
  const mia = person({});
  has(text(mia), ["Mia", "mia@example.com", "Remove Mia"]);
  ok(/<button[^>]*aria-label="Role of Mia"[^>]*><span[^>]*>Member[:<]/.test(mia), `a role to choose, the one the person has chosen: ${mia.slice(0, 1500)}`);
  // a command a page gives says which store it must run against, or it would read the default file
  const atStore = "on the Hub's machine, with the same LOKI_CONTROL_DB (or --db) the Hub runs with";
  has(text(person({ user_id: "ana", role: "owner", name: null, email: null })), ["ana", "owner. A role like this is kept on the command line", `Run this ${atStore}: loki control tenancy member add`]);
  // the key page's replace sentence; a key is revoked by its button, so no revoke command is written
  const keys = text(draw(Tokens, { tokens: [] }));
  ok(/create a replacement with loki control tenancy token create [^.]* on the Hub's machine, with the same LOKI_CONTROL_DB \(or --db\) the Hub runs with\./.test(keys), keys);
  const { ORG_CLI } = await import(join(UI, "src/lib/model.ts"));
  for (const [cli, command] of [[ORG_CLI.members, "member add"], [ORG_CLI.tokens, "token create"]]) has(text(draw(Refused, { what: "the list", err: { status: 403 }, cli, retry: none })), ["may not see the list", `Run this ${atStore}: loki control tenancy ${command}`]);
  const orgSrc = readFileSync(join(ROOT, "packages/control-plane/ui/src/components/Org.tsx"), "utf8");
  ok(orgSrc.includes('what="the list of people" err={people.err} cli={ORG_CLI.members}') && orgSrc.includes("(d) => <Tokens tokens={d} />, ORG_CLI.tokens)") && orgSrc.includes("<Refused what={what} err={r.err} cli={cli}"), "a refused member list or key list is not given its command");
  // a hold that gives nothing says so, also from a Hub that sends no `waiting`; emptying a hold gives the whole organisation, so it is asked first (red: the form saves at once)
  ok(text(person({ held_to: { teams: ["gone"], named: [], repos: [] } })).includes("so Mia sees no repository.") && !text(mia).includes("sees no repository"), "a hold that gives nothing");
  ok(/if \(widens\) setWiden\(true\);\s+else save\(\);/.test(readFileSync(join(ROOT, "packages/control-plane/ui/src/components/Org.tsx"), "utf8")), "an emptied hold is asked about before it is saved");
  // leave is named by the goal's words, a stop by one sentence with the time a person reads
  const grant = (o: Record<string, unknown>) => ({ id: "g1", goal: "0123456789abcdef", actions: ["merge"], targets: [], repos: ["acme/shop"], until: "2027-01-31T23:59:59Z", limit: 3, used: 1, limit_usd: null, given_by: "ana", given_at: "2026-12-20T00:00:00Z", taken_back_at: null, ...o });
  const byWords = person({}, [grant({ goal_words: "Let teams share one account. Owners invite people." })]), byRepo = person({}, [grant({ goal_words: null })]);
  ok(text(byWords).includes("Let teams share one account, 1 of 3 used") && text(byRepo).includes("A goal in acme/shop, 1 of 3 used") && !text(byWords + byRepo).includes("0123456789abcdef"), `leave: ${text(byWords).slice(0, 600)}`);
  const stop = { id: "st1", kind: "all", target: "", by: "ana", at: new Date(Date.now() - 7_200_000).toISOString(), reason: "too many failures. ", lifted_at: null, reached: { gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [] } };
  const stopped = text(draw(RunnersView, { d: { rows: [], thresholds: null, err: null, missing: false, fleet: null }, origin: null, stops: [stop] }));
  ok(/Stopped by ana .*ago : too many failures \(everything\)\./.test(stopped) && !/\d{4}-\d\d-\d\dT/.test(stopped), stopped);
  has(text(draw(Access, { who: admin })), ["Signed in as user:ada@acme, role admin."]);
  has(text(draw(Endpoints, { endpoints: [], onSet: nothing })), ["Endpoint restrictions are off. Add a model host to restrict where runs can send code.", "Allow host"]);
  has(text(draw(Endpoints, { endpoints: [{ host: "api.example.com", set_by: "user:ada@acme", set_at: "2026-12-20T00:00:00Z" }], onSet: nothing })), ["Endpoint restrictions are active. If a run is blocked, check its model host against this list before retrying.", "api.example.com", "user:ada@acme", "Remove"]);
  const kept = draw(RetentionForm, { retention: { runs: null, events: 90, audit: null, facts: null }, onSet: nothing });
  has(text(kept), ["How many days each kind of record is kept.", "Logs of finished runs", "Save"]);
  ok(kept.includes('value="90"') && kept.includes('placeholder="Kept"'), "the days as they are");
  const tenants = [{ id: "ana", name: "Ana", owner: true, people: 1, repos: [] }, { id: "acme", name: "Acme", owner: false, people: 3, repos: ["acme/shop"] }];
  ok(!text(draw(Tenants, { tenants, onAdd: null, onRepo: null })).includes("Add an organisation"), "an admin is offered one");
  has(text(draw(Tenants, { tenants, onAdd: nothing, onRepo: nothing })), ["Acme 3 acme/shop", "Every repository no other one has", "Add an organisation"]);
  const record = { type: "run", id: "s/e10-1", ts: "2026-12-20T00:00:00Z", actor: "mia", action: "run.start", target: "s/e10-1", result: null, detail: null, repo: "acme/shop", issue: null, started_by: "cli", session: "attended", trigger: "cli", login_kind: "subscription", runner: null, provider: "claude", model: "a-model", loki_version: "13.0.0", pr_url: null, cost_usd: null };
  const audit = (page: Record<string, unknown>, filter: Record<string, string> = {}): string => text(draw(Audit, { page, loading: false, filter, onFilter: none, onMore: none, onExport: nothing, onOpen: none, openId: null }));
  const facets = { people: ["mia"], actions: ["run.start"] };
  ok(auditFilters(facets, {}, none)[1].options.some((o: any) => o.label === "Everything about run"), "a group of actions");
  ok(moreOf(record).some(([k, v]: string[]) => k === "Repository" && v === "acme/shop"), "the repository of a record");
  has(audit({ records: [record], next_cursor: "x", facets }, { person: "mia" }), ["mia", "run.start", "s/e10-1", "Show older records", "Save as a table"]);
  has(audit({ records: [], next_cursor: null, facets: { people: [], actions: [] } }), ["Nothing has been recorded yet", "Changes made here and by the command line show up in this list."]);
});
await leg("organisations: the owner and an organisation's admin are both told the command that takes a repository out, and the store to run it with, on a desk and on a phone", async () => {
  const { Tenants } = await view("Admin.tsx");
  const { MEDIA } = await import(join(UI, "src/lib/touch.ts"));
  const tenants = [{ id: "acme", name: "Acme", owner: false, people: 3, repos: ["acme/shop"] }];
  const g = globalThis as any, before = g.matchMedia;
  try {
    for (const phone of [false, true]) {
      g.matchMedia = (q: string) => ({ matches: phone && q === MEDIA.phone, addEventListener: () => undefined, removeEventListener: () => undefined });
      for (const [who, act, lead] of [["owner", async () => [], "From a terminal, run"], ["admin", null, "To take a repository out of an organisation, run"]] as const) {
        const html = draw(Tenants, { tenants, onAdd: act, onRepo: act, onRemove: act }), said = text(html), at = `${who}, ${phone ? "phone" : "desk"}: ${said}`;
        eq(html.includes("lk-cards"), phone, `the width drawn, ${at}`);
        ok(said.includes(`${lead} loki control tenancy org repos &lt;org&gt; --remove owner/name on the Hub's machine, with the same LOKI_CONTROL_DB (or --db) the Hub runs with`), at);
        ok(said.includes("The command says what stays."), at);
      }
    }
  } finally { g.matchMedia = before; }
});
await leg("1003 viewer: a person who is no admin is shown one sentence instead of these pages, and no way to them in the sidebar", async () => {
  const { NotAdmin } = await view("Org.tsx");
  const { mayAdminister } = await import(join(UI, "src/lib/model.ts"));
  const viewer = { kind: "user", actor: "user:vic@acme", role: "viewer", scopes: ["runs:read", "org:read"] };
  eq([mayAdminister(viewer), mayAdminister(null), mayAdminister({ kind: "owner" }), mayAdminister({ ...viewer, scopes: ["org:admin"] })], [false, false, true, true], "who may");
  eq(text(draw(NotAdmin, { who: viewer })), "These pages are for admins Ask an admin of your organisation if you need them. Your role here is viewer.", "the sentence");
});

// ---- #814: what a person types. The fields themselves are typed into in a browser (control-ui.ts, hub-pages.ts FIELDS); here is what the server does with it ----
await leg("814 every field: each text field of the Hub's source is in the list the browser types into, so a new one cannot be left out", async () => {
  const { FIELDS, NOT_TYPED, SAME } = await import("./hub-pages.ts");
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = join(UI, "src/components");
  const found: Record<string, number> = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".tsx"))) {
    // the parts TextField and TextArea are how most pages draw a box; a bare input or textarea counts too
    const source = readFileSync(join(dir, f), "utf8");
    if (f === "ApplicationOverview.tsx") ok(/<TextArea\s[^>]*label="Plain text preview"[^>]*\sreadOnly\s/.test(source), "only the read-only ticket preview is excluded");
    const n = [...source.matchAll(/<(?:textarea|input|TextField|TextArea)\s(?![^>]*type="(?:checkbox|radio)")/g)].length
      - NOT_TYPED.filter((x) => x.file === f).reduce((sum, x) => sum + x.n, 0);
    if (n) found[f] = n;
  }
  const listed: Record<string, Set<string>> = {};
  for (const f of FIELDS.filter((x) => !x.again)) (listed[f.file] ??= new Set()).add(f.box);
  const have = Object.fromEntries(Object.entries(listed).map(([f, boxes]) => [f, boxes.size + (SAME[f] ?? 0)]));
  eq(Object.entries(have).sort(), Object.entries(found).sort(), "fields listed, and fields in the source");
});
await leg("814 server: a long text of several lines with quotes, a colon, an ellipsis, a list and a path is taken whole by a start, a contract, an answer, a goal and a run; a list's first dash is not read as an option", async () => {
  const { WORDS, LINE } = await import("./hub-pages.ts");
  const { normalizeTarget } = await import(join(UI, "src/lib/issues.ts"));
  const { cleanSteerText } = await import(join(CP, "server/routes/steer.ts"));
  const { readFileSync } = await import("node:fs");
  const typed = normalizeTarget(WORDS);
  ok(typed.startsWith("* Please") && typed.slice(1) === WORDS.slice(1), "only the first mark changed");
  const argv: string[][] = [];
  const spawnImpl = async (a: string[], _cwd: string, done: () => void) => { argv.push(a); done(); return { pid: 4242 }; };
  // stands for the loki command of a contract's dry run: it keeps the words it was given and does nothing else
  const bin = join(T, "loki-stub");
  const kept = join(T, "contract-words");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$3" > '${kept}'\nexit 1\n`, { mode: 0o755 });
  const dir = join(T, "typed");
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "-C", dir, "init", "-q"]);
  const h = hub({ repoDir: dir, more: { spawnImpl, startBin: bin } });
  for (const words of [typed, LINE, "Use ../utils: it's shorter..."]) {
    const r = await h.ask("POST", "/v1/start", { target: words, repo: dir });
    eq([r.status, argv.at(-1)?.slice(0, 4)], [200, [bin, "start", "--brief", words]], `a start: ${r.text.slice(0, 200)}`);
    await h.ask("POST", "/v1/contract", { input: words, repo: dir });
    eq(readFileSync(kept, "utf8"), words, "a contract");
  }
  await h.ship("src-a", "e10-q1", [{ type: "run.started", data: { origin_repo: "acme/shop" } }, { type: "stage.completed", stage: "implement", data: { exit: "spec_conflict", spec_conflict_reason: "Two formats are named.", spec_conflict_question: { summary: "Which way?", choices: ["CSV", "JSON"], decidable: true, details: "x", source: "model" } } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT", not_proven: [] } }]);
  const a = await h.ask("POST", "/v1/runs/src-a/e10-q1/answer", { answer: WORDS });
  eq(a.status, 200, `an answer: ${a.text.slice(0, 200)}`);
  eq(readFileSync(join(h.dir, "answers", "src-a", "e10-q1.answer.txt"), "utf8").trim(), WORDS, "the answer as it is kept");
  for (const words of [WORDS, LINE]) eq([cleanSteerText(words).ok, cleanSteerText(words).text], [true, words], "a goal and a run take the same cleaning");
  eq((await h.ask("POST", "/v1/orgs", { id: "north", name: `Acme "EU" & Sons: it's the north...` })).json.orgs.find((o: any) => o.id === "north").name, `Acme "EU" & Sons: it's the north...`, "a name");
  h.close();
});

await leg("1016 changes: a change across repositories is one card with its order, where it stopped and the button that fits; a take-back asks why, production asks for its name; a yes shows who, where from and when", async () => {
  const { DeploysView } = await view("Deploys.tsx"), pm = await view("ProgramMoves.tsx");
  const steps = ["api", "web", "worker"], row = (step: string, end: string) => ({ step, ship: `s-${step}`, end });
  const P = (id: string, at: string, environment: string, o: { reverse?: boolean; ok?: boolean; moved?: unknown[]; back?: unknown[]; program?: string; target?: string; waits?: string; now?: Record<string, string>; going?: boolean; running?: boolean }) => ({ id, kind: "program", at, target: o.target ?? "web", environment, ...(o.now ? { now: o.now } : {}), ...(o.running === undefined ? {} : { running: o.running }), by: "Mia", trusted: true, data: { program: o.program ?? "prog-1", order: o.reverse ? [...steps].reverse() : steps, moved: o.moved ?? [], rolled_back: o.back ?? [], reverse: !!o.reverse, rehearsal: false, ok: o.ok ?? true, waits: o.waits ?? null, ...(o.going ? { end: "started" } : {}) } });
  const held = P("p2", "2026-12-21T10:00:00Z", "staging", { ok: false, moved: [row("api", "accepted"), row("web", "held"), row("worker", "not reached")], back: [row("api", "rolled back")] });
  eq([pm.stoppedAt(held), pm.stoppedAt(P("p1", "2026-12-21T09:00:00Z", "preview", { moved: steps.map((x) => row(x, "accepted")) }))], ["It stopped at step 2 of 3, web: did not pass, and its new build is not there. The step before it was taken back.", null], "where it stopped");
  const live = P("p3", "2026-12-21T11:00:00Z", "staging", { moved: steps.map((x) => row(x, "accepted")) }), back = P("p4", "2026-12-21T12:00:00Z", "staging", { reverse: true, back: [row("worker", "rolled back"), row("web", "rolled back"), row("api", "rolled back")] });
  const completedRollback = pm.wentThrough(back, true);
  ok(completedRollback.includes("build") && completedRollback.includes("queued jobs") && completedRollback.includes("actions already sent"), completedRollback);
  const lead = (...ls: unknown[]) => pm.leadOf(pm.changesOf(ls)[0]);
  const rehearsed = { ...live, data: { ...live.data, rehearsal: true } }, untrusted = { ...live, trusted: false };
  eq([pm.standingOf(rehearsed), pm.standingOf(untrusted), lead(untrusted)], ["rehearsal", "unknown", { lead: null, other: null }], "unconfirmed moves do not count as live or open an action");
  const partial = P("rb", "2026-12-21T13:00:00Z", "staging", { reverse: true, ok: false, back: [row("worker", "not there"), row("web", "failed"), row("api", "not reached")] });
  const halted = pm.stoppedAt(partial);
  ok(!!halted && halted.includes("Later steps were not checked") && !/still live|were taken back/.test(halted), "a skipped step is neither live nor rolled back");
  eq(lead(rehearsed), { lead: null, other: null }, "rehearsing is not permission to put a change live");
  const simulated = text(draw(pm.ChangeView, { repo: "acme/app", c: pm.changesOf([rehearsed])[0], canDecide: true, onDone: () => {} }));
  ok(simulated.includes("Rehearsal") && simulated.includes("1 api Simulated") && !/\bLive\b|Put live|Take back/.test(simulated), "every simulated step is labelled");
  const probe = { service: "local/pricing", environment: "preview", at: "2026-12-21T10:01:01.000Z", attempts: 1, status: "healthy", http: 204 };
  const health = { ...rehearsed, phase_health: [probe, { ...probe, environment: "staging", service: "local/labels", attempts: 3, status: "FAILED_HEALTH", http: null }] };
  const healthView = (...rows: unknown[]) => draw(pm.ChangeView, { repo: "acme/app", c: pm.changesOf(rows)[0], canDecide: false, onDone: () => {} });
  const seen = healthView(health), earlierChecks = text(healthView(health, back));
  for (const words of ["2 recorded, 1 failed", "pricing in preview", "labels in staging", "No response", "3 attempts", "HTTP 204", "2026-12-21 10:01 UTC"]) {
    ok(text(seen).includes(words) && earlierChecks.includes(words), "latest and earlier checks show " + words);
  }
  ok(/<details[^>]*open/.test(seen) && !/Customer outcomes|Put live|Take back|local\//.test(seen), "a failed service stays visible without granting a customer result or a deployment action");
  const previewOnly = text(healthView({ ...health, phase_health: [probe] }));
  ok(previewOnly.includes("1 recorded") && !previewOnly.includes("in staging Passed"), "preview alone never proves staging");
  for (const item of [simulated, healthView({ ...health, trusted: false }), healthView({ ...health, data: live.data })])
    ok(!item.includes("Service checks ("), "service responses are for signed rehearsals only");
  const sample = { state: "degraded", sample: 2, samples: 3, auto_rollback: true, at: "2026-12-21T11:12:07.000Z",
    checks: [{ ...probe, service: "local/cart", environment: "staging", status: "FAILED_HEALTH", http: 503, at: "2026-12-21T11:12:06.000Z" }] };
  const monitored = { ...rehearsed, phase_health: [probe, { ...probe, service: "local/cart", environment: "staging" }], monitoring: sample };
  for (const view of [healthView(monitored), healthView(monitored, back)]) {
    const words = text(view);
    for (const piece of ["pricing in preview", "Latest monitoring sample", "Service failure", "Sample 2 of 3 requested",
      "2026-12-21 11:12 UTC", "cart in staging", "HTTP 503", "Automatic rollback was allowed"]) ok(words.includes(piece), words);
  }
  ok(!/recovered|rolled back|Put live|Take back/.test(text(healthView(monitored))), "permission alone never confirms recovery");
  const examples = (state: string, status: string, reads: number) => ({
    ...monitored, data: { ...rehearsed.data, release_sha256: "af".repeat(32) },
    phase_health: [{ ...probe, environment: "staging", service: "local/cart", customer: { status: "passed", reads: 4 } }],
    monitoring: { ...sample, state, checks: [{ ...sample.checks[0], status: "healthy", http: 200, customer: { status, reads } }] },
  });
  const different = examples("degraded", "failed", 4), incomplete = examples("held", "unknown", 0);
  for (const words of [text(healthView(different)), text(healthView(different, back))]) {
    ok(words.includes("Customer examples passed") && words.includes("Customer examples failed") && words.includes("4 reads") &&
      words.includes("Service health passed") && !/Service failure|Put live|Take back/.test(words), words);
  }
  const heldExamples = text(healthView(incomplete));
  ok(heldExamples.includes("Check held") && heldExamples.includes("Customer examples unconfirmed") && heldExamples.includes("0 reads"), heldExamples);
  eq([pm.moveResult(different)[0], pm.moveResult(incomplete)[0]], ["Rehearsal issue", "Rehearsal check held"], "customer results reach the work list");
  for (const status of ["failed", "unknown"]) ok(!healthView(examples("healthy", status, 4)).includes("Latest monitoring sample"), "customer issues cannot appear healthy");
  const noProbes = text(healthView({ ...monitored, monitoring: { ...sample, state: "held", checks: [], auto_rollback: false } }));
  ok(noProbes.includes("Check held") && noProbes.includes("No service responses were recorded."), noProbes);
  for (const p of [{ ...monitored, trusted: false }, ...[{ ok: false }, { reverse: true }, { rehearsal: false }, { end: "started" }]
    .map(change => ({ ...monitored, data: { ...monitored.data, ...change } }))])
    ok(!healthView(p).includes("Latest monitoring sample"), "only a signed successful rehearsal has monitoring");
  const outcomes = (p: typeof rehearsed, canDecide = true) => text(draw(pm.ChangeView, {
    repo: "acme/app", c: pm.changesOf([{ ...p, effects_required: true }])[0], canDecide, onDone: () => {} }));
  const checking = outcomes(rehearsed);
  ok(checking.includes("Checking the application report") && !/Put live|Take back|Approve/.test(checking), "a read-only check for a trusted rehearsal");
  ok(outcomes(rehearsed, false).includes("local owner"), "reader cannot refresh");
  const review = (result: object) => text(draw(pm.CustomerOutcomeResult, { result, onRefresh: () => {} }));
  const pendingPair = { environment: "staging", move: rehearsed.id, state: "waiting", plan_passed: false,
    matched_operations: true, intake_pinned: true, outcome_pinned: true, checked_at: "2026-12-21T11:15:00.000Z" };
  const waiting = review(pendingPair);
  ok(waiting.includes("Waiting for current sender and receiver reports") && waiting.includes("expected results and signer identities before rollout") &&
    !/signatures verified|Expected results matched/.test(waiting), waiting);
  const counts = { expected: 2, settled: 2, pending: 0, failed: 0, duplicate: 0, unknown: 0 };
  const reportAtCheck = { state: "observed_clear", reports_verified: true, observed_at: "2026-12-21T11:11:55.000Z", totals: counts };
  const unresolved = { ...reportAtCheck, state: "outstanding", totals: { ...counts, settled: 1, failed: 1 } };
  const serviceOk = [{ ...sample.checks[0], status: "healthy", http: 200 }];
  const atCheck = (outcome: object, change = {}) => ({ ...monitored, effects_required: true,
    monitoring: { ...sample, checks: serviceOk, auto_rollback: false, outcome, ...change } });
  const historical = atCheck(unresolved);
  eq([pm.moveResult(historical)[0], pm.moveResult(historical, true)[0], pm.moveResult(atCheck(reportAtCheck, { state: "healthy" }))[0],
    pm.moveResult(atCheck({ state: "waiting" }, { state: "held" }))[0], pm.moveResult({ ...historical, trusted: false })[0]],
    ["Rehearsal issue", "Rehearsal", "Rehearsal", "Rehearsal check held", "Unverified record"],
    "the work list surfaces later failures without rewriting history or trusting unsigned results");
  for (const history of [text(healthView(historical)), text(healthView(historical, back))]) {
    for (const piece of ["Unresolved outcomes", "1 of 2 customer operations settled, 1 failed", "Both report signatures were verified",
      "2026-12-21 11:11 UTC", "2026-12-21 11:12 UTC", "Automatic rollback was off"]) ok(history.includes(piece), history);
    ok(!/Service failure|Checks passed|Put live|Take back/.test(history), "unsettled customer results do not imply a service failure or grant authority");
  }
  const healthySample = text(healthView(atCheck(reportAtCheck, { state: "healthy" })));
  ok(healthySample.includes("Checks passed") && healthySample.includes("2 of 2 customer operations settled, 0 failed"), healthySample);
  const both = text(healthView(atCheck(unresolved, { checks: sample.checks })));
  ok(both.includes("Service failure and unresolved outcomes"), both);
  const waitingSample = text(healthView(atCheck({ state: "waiting" }, { state: "held" })));
  ok(waitingSample.includes("Signed customer reports were unconfirmed") && !waitingSample.includes("signatures were verified"), waitingSample);
  for (const item of [atCheck(unresolved, { state: "healthy" }), atCheck(reportAtCheck), atCheck(unresolved, { auto_rollback: true }),
    atCheck({ ...unresolved, reports_verified: undefined }), atCheck({ ...unresolved, observed_at: "2026-12-21T11:14:00.000Z" })])
    ok(!healthView(item).includes("Latest monitoring sample"), "inconsistent monitoring results stay hidden");
  const matched = { ...pendingPair, state: "observed_clear", plan_passed: true, reports_verified: true, totals: counts,
    observed_at: "2026-12-21T11:14:58.000Z", expires_at: "2026-12-21T11:15:58.000Z" };
  const resolved = review(matched), planHeld = review({ ...matched, plan_passed: false });
  for (const words of ["Expected results matched", "Sender and receiver signatures verified", "No deployment authorized",
    "Different signing keys can belong to the same organization", "No requests are retried"]) ok(resolved.includes(words), resolved);
  ok(planHeld.includes("Local plan still on hold") && planHeld.includes("Both reports match the expected results."), planHeld);
  const wrong = review({ ...matched, state: "outstanding", plan_passed: false, totals: { ...counts, settled: 1, failed: 1 } });
  ok(wrong.includes("1 unresolved") && wrong.includes("1 failed") && wrong.includes("signatures verified") &&
    wrong.includes("wrong result counts as a failure") && !wrong.includes("Expected results matched"), wrong);
  const idsOnly = review({ ...matched, outcome_pinned: undefined, reports_verified: undefined });
  ok(idsOnly.includes("Operation IDs matched") && !idsOnly.includes("signatures verified"), idsOnly);
  for (const malformed of [{ ...pendingPair, reports_verified: true }, { ...pendingPair, plan_passed: true },
    ...[{ outcome_pinned: undefined }, { intake_pinned: undefined }, { matched_operations: undefined }, { reports_verified: undefined },
      { state: "unknown" }, { totals: { ...counts, failed: 1 } }].map(change => ({ ...matched, ...change }))])
    ok(review(malformed).includes("Outcome unconfirmed"), "invalid reports cannot confirm outcomes");
  for (const item of [simulated, outcomes({ ...rehearsed, trusted: false }), outcomes({ ...rehearsed, data: { ...rehearsed.data, rehearsal: false } })])
    ok(!item.includes("Customer outcomes"), "old, unsigned and real moves have no rehearsal report");
  const stoppedSimulation = pm.stoppedAt({ ...partial, data: { ...partial.data, rehearsal: true } });
  ok(!!stoppedSimulation && stoppedSimulation.includes("rehearsal stopped") && !/live/.test(stoppedSimulation), "a partial rehearsal does not report a live step");
  // its new build is there and held: the step before it stays, and the change is taken back or goes on after a yes
  const wait = (now: Record<string, string>) => P("p6", "2026-12-21T14:00:00Z", "staging", { ok: false, waits: "web", moved: [row("api", "accepted"), row("web", "held"), row("worker", "not reached")], now }), waits = wait({ api: "live", web: "held" }), said = wait({ api: "live", web: "live" });
  eq([pm.stoppedAt(waits), pm.standingOf(waits), lead(waits)], ["It waits at step 2 of 3, web: its new build is there, on hold. The step before it stays, because that build may need it. Accept that build on its own card, then put the change live again to go on with the rest, or take the change back.", "waiting", { lead: "back", other: "live" }], "held");
  eq([pm.stoppedAt(said), lead(said)], ["Web, step 2 of 3, was accepted since. Put the change live again to go on with the rest.", { lead: "live", other: "back" }], "accepted since");
  // the card says what is there today
  const all = steps.map((x) => row(x, "accepted")), is = (now?: Record<string, string>) => P("p7", "2026-12-21T15:00:00Z", "staging", { moved: all, now }), four = is({ api: "live", web: "gone", worker: "live" });
  eq([pm.wentThrough(is(), true), pm.wentThrough(is({ api: "live", web: "live", worker: "live" }), true), pm.wentThrough(four, true), pm.standingOf(four)], ["Every step was accepted when the move ended. Current evidence is missing for one or more steps.", "Every step is live.", "Every step was live when it ended. Today web is not there any more.", "changed"], "what is so today");
  // one move of the same environment for each of two targets
  const two = pm.changesOf([P("w1", "2026-12-21T08:00:00Z", "preview", { moved: all }), P("a1", "2026-12-21T09:00:00Z", "preview", { target: "api", reverse: true, back: [...all].reverse().map((x) => ({ ...x, end: "rolled back" })) })])[0];
  eq([pm.placesFor(two, "back"), pm.firstPlace(two, "back"), pm.placesFor(two, "live").length], [[{ target: "web", environment: "preview" }], { target: "web", environment: "preview" }, 6], "a take-back names the target that holds it");
  // it goes on without the page, and a cut leaves how far it got
  const go = (running: boolean) => P("p8", "2026-12-21T16:00:00Z", "staging", { ok: false, going: true, running, moved: [row("api", "accepted")] });
  eq([pm.stoppedAt(go(true)), lead(go(true)), pm.stoppedAt(go(false)), lead(go(false))], ["Deployment in progress. 1 of 3 steps accepted.", { lead: null, other: null }, "Deployment interrupted. 1 of 3 steps accepted. Check web and the current state of each service before retrying.", { lead: "live", other: "back" }], "moving, and cut off");
  const cut = P("cut", live.at, "staging", { reverse: true, ok: false, going: true, back: [row("worker", "rolled back")] });
  const recovering = P("recovering", live.at, "staging", { ok: false, going: true, moved: [row("api", "accepted"), row("web", "failed")], back: [row("api", "rolled back")] });
  eq(pm.stepsOf(cut).map((x: any) => x.end), ["rolled back", "unconfirmed", "unconfirmed"], "absence of a result cannot prove the step never ran");
  eq(pm.stepsOf(partial).at(-1).end, "not reached", "an explicit skipped step stays distinct");
  eq(pm.stoppedAt(cut), "Rollback interrupted. 1 of 3 steps rolled back. Check web and the current state of each service before retrying.", "an interrupted reversal keeps its confirmed progress");
  eq(pm.stoppedAt(recovering), "Automatic rollback interrupted. 1 step rolled back. Check the current state of each service before retrying.", "a reversed service is not reported as still deployed");
  const simulatedCut = pm.stoppedAt({ ...cut, data: { ...cut.data, rehearsal: true } });
  ok(simulatedCut.includes("1 of 3 steps reversed in simulation") && simulatedCut.includes("does not confirm a deployment"), "rehearsal reversal counts stay separate from deployments");
  eq([lead(live), lead(live, back), lead(held), lead(live, P("p5", "2026-12-21T13:00:00Z", "staging", { reverse: true, ok: false, back: [row("worker", "rolled back"), row("web", "failed"), row("api", "not reached")] }))], [{ lead: "back", other: "live" }, { lead: "live", other: null }, { lead: "live", other: null }, { lead: "back", other: "live" }], "which button leads");
  const repo = (history: unknown[], programs: unknown[]) => ({ repo: "github.com/acme/web", environments: [], history, programs });
  const on = { tab: "now", err: null, onRetry: () => undefined };
  // Replay one selected row, never the newest of another folder or the current action form.
  const undo = { ...back, goal_words: "Return stock", data: { ...back.data, rehearsal: true, composite_sha256: "c".repeat(64), release_sha256: "d".repeat(64) } };
  const forward = { ...rehearsed, goal_words: "Test stock", at: "2026-12-21T13:30:00+02:00" };
  const alternate = { ...undo, data: { ...undo.data, order: ["worker"], rolled_back: [row("worker", "not there")], release_sha256: "e".repeat(64) } };
  const recorded = (repos: unknown[], open?: string) => text(draw(DeploysView, { ...on, tab: "history", open, canDecide: true, repos }));
  const history = recorded([repo([], [forward, undo])]);
  ok(history.includes("History 2") && history.includes("Rollback rehearsal") && history.indexOf("Return stock") < history.indexOf("Test stock"), "both moves in time order, including an offset");
  eq(pm.changesOf([forward, undo])[0].latest.id, undo.id, "Now and History agree on the newest move");
  eq(pm.stamp(forward.at), "2026-12-21 11:30 UTC", "offset time is displayed in UTC");
  const tied = recorded([repo([], [forward, { ...undo, at: forward.at }])]);
  ok(tied.indexOf("Return stock") < tied.indexOf("Test stock"), "newest entry first on the same timestamp");
  const scoped = draw(DeploysView, { ...on, filter: "acme/web", repos: [repo([], [undo])] });
  ok(scoped.includes("#live/history?repo=acme%2Fweb"), "switching tabs keeps the repository filter");
  const selected = "move:github.com/acme/web|p4";
  const sameId = { ...repo([], [alternate]), repo: "github.com/demo/web" };
  const rehearsal = { ...undo, environment: "production", phase_health: [
    { service: "local/cart", environment: "production", status: "healthy", http: 200, attempts: 1, at: undo.at }] };
  ok(recorded([repo([], [rehearsal])], selected).includes("cart in production rehearsal"), "a successful simulation cannot read as live production");
  const read = recorded([sameId, repo([], [forward, undo])], selected);
  for (const w of ["1 worker Simulated rollback", "2 web Simulated rollback", "Merged release", "d".repeat(64), "c".repeat(64), "It does not confirm a deployment."]) ok(read.includes(w), `history lacks ${w}: ${read.slice(-300)}`);
  ok(!/Put live|Take back|Who decides this/.test(read) && !read.includes("e".repeat(64)), "read only, no other repository's evidence");
  ok(recorded([sameId], selected).includes("That move is unavailable") && !recorded([sameId], selected).includes("Signed record"), "a missing repository cannot switch the selected result");
  const rejected = recorded([repo([], [{ ...undo, trusted: false }])], selected);
  ok(rejected.includes("Unverified record") && !/Signed record|Simulated rollback|Return stock/.test(rejected), "no reliance on an untrusted line");
  for (const entry of [[], [repo([], [])]]) ok(recorded(entry).includes("No rollout history yet") && !recorded(entry).includes("Clear filters"), "empty history is not a failed search");
  const stoppedHistory = recorded([repo([], [{ ...partial, data: { ...partial.data, rehearsal: true } }])], "move:github.com/acme/web|rb");
  ok(stoppedHistory.includes("Rehearsal stopped") && stoppedHistory.includes("Not reached") && !/Put live|Take back/.test(stoppedHistory), "partial simulation");
  const previous = recorded([repo([], [live, four])], "move:github.com/acme/web|p3");
  ok(previous.includes("Every step was accepted when the move ended.") && previous.includes("1 api Accepted") && !previous.includes("Every step is live."), "historical deployment is not today's state");
  // a change is opened in the side panel
  const card = text(draw(DeploysView, { ...on, open: "change:prog-1", canDecide: true, repos: [repo([], [held, live])] }));
  ok(draw(DeploysView, { ...on, open: "change:prog-1", canDecide: true, repos: [repo([], [held, live])] }).includes('title="Change prog-1"'), "the id of the change is kept");
  for (const w of ["A change in 3 steps", "staging of web", "1 api Live 2 web Live 3 worker Live", "Take back", "Earlier moves (1)"]) ok(card.includes(w), `missing "${w}" in ${card.slice(0, 500)}`);
  ok(!card.includes("Put it live"), "no Put it live beside a change whose steps are all live");
  // the change is named by what it is for, the second button by where else it can go, and nothing is offered once it is live in production
  const named = text(draw(DeploysView, { ...on, open: "change:prog-1", canDecide: true, repos: [repo([], [{ ...live, goal_words: "Let teams share one account. Owners invite people." }])] }));
  for (const w of ["Let teams share one account", "3 steps", "staging of web", "Put live in production too"]) ok(named.includes(w), `missing "${w}" in ${named.slice(0, 500)}`);
  const identity = named.indexOf("Change record identity");
  ok(identity > 0 && !named.slice(0, identity).includes("Change prog-1"), "the id is not its name; it is kept under the record's identity");
  const prodLive = P("p9", "2026-12-21T18:00:00Z", "production", { moved: steps.map((x) => row(x, "accepted")) });
  eq([lead(prodLive), pm.firstPlace(pm.changesOf([live])[0], "live")], [{ lead: "back", other: null }, { target: "web", environment: "production" }], "live in production: nothing is left to put anywhere");
  ok(text(draw(DeploysView, { ...on, open: "change:prog-1", canDecide: false, repos: [repo([], [live])] })).includes("The person who runs this Hub decides this: loki deploy program prog-1 --target web --environment staging"), "someone else reads who decides and the command");
  const yes = { id: "y1", kind: "yes", at: "2026-12-21T14:03:00Z", target: "web", environment: "production", commit: null, by: "Mia Chen", trusted: true, data: { via: "slack:U0123" } };
  ok(text(draw(DeploysView, { ...on, open: "github.com/acme/web|web", repos: [repo([yes], [])] })).includes("Mia Chen, a named approver, said yes, from slack:U0123, on 2026-12-21 14:03 UTC."), "who, where from and when");
  eq([repo([yes], []), repo([], [])].map((r) => text(draw(DeploysView, { ...on, repos: [r] })).includes("No deployments recorded")), [false, true], "a repository with a record is not empty, and one with none is said to be");
  // the home repository is "." in the record: the server names it, and says when one repository moves in two steps; the page never shows the record's own names
  const { moveEnd, stepNames } = await import(join(CP, "server/routes/ship.ts"));
  const names = stepNames([".", "caller", "home~contract"], "shop");
  eq([names, stepNames([".", "home"], "shop").twice], [{ titles: { ".": "shop", caller: "caller", "home~contract": "shop, the contract step" }, twice: true }, false], "the steps in words");
  const homely = (o: Record<string, unknown> = {}) => { const p = P("h1", "2026-12-21T17:00:00Z", "preview", { ok: false, moved: [row(".", "accepted"), row("caller", "held"), row("home~contract", "not reached")], back: [row(".", "rolled back")] }); return { ...p, data: { ...p.data, order: [".", "caller", "home~contract"] }, ...names, ...o }; };
  const shown = text(draw(DeploysView, { ...on, open: "change:prog-1", canDecide: true, repos: [repo([], [homely()])] }));
  ok(shown.includes("1 shop Live then Taken back") && shown.includes("3 shop, the contract step") && !/ \. (Live|Taken)|~contract/.test(shown), `the card: ${shown.slice(0, 400)}`);
  eq([pm.placesFor(pm.changesOf([homely()])[0], "live"), pm.placesFor(pm.changesOf([homely({ twice: false })])[0], "live").length], [[{ target: "web", environment: "preview" }], 3], "past preview is not offered when one repository moves in two steps");
  const did = (step: string, end: string) => ({ ...row(step, end), say: [] }), failed = { ok: false, moved: [did(".", "accepted"), did("caller", "held")], rolled_back: [did(".", "rolled back")], waits: null };
  const said2 = text(draw(pm.Answer, { a: { ok: false, error: "It stopped.", move: failed, command: null }, titles: names.titles }));
  ok(said2.includes("caller : did not pass, and its new build is not there") && said2.includes("shop : live") && !said2.includes("waiting for a yes"), `the answer: ${said2}`);
  const log = join(T, "move.log");
  writeFileSync(log, `${JSON.stringify({ ...failed, order: [".", "caller", "home~contract"], phase_health: [probe] })}\n`);
  const reply = moveEnd({ log, exit: 1, signal: null, command: "c", cwd: "/work/shop" }) as any;
  eq(reply.error, "The change did not go through: shop accepted, caller did not pass, and its new build is not there.", "the sentence of a move that failed");
  ok(!("phase_health" in reply.move), "the CLI log cannot supply trusted service responses");
});

await leg("Settings names a loki.yaml problem even when the other settings were read", async () => {
  const st = await view("Settings.tsx");
  const h = text(draw(st.WhereSettingsView, { a: { sources: [{ key: "base", from: "default" }], errors: ["unknown key bsae"] }, open: false, onToggle: () => undefined }));
  ok(h.includes("loki.yaml has a problem: unknown key bsae"), "the problem is drawn");
});

await leg("974 plan: the plan of a waiting goal is lines to change or drop, a time left and one Go; each state has its own sentence; nothing is drawn when nothing waits", async () => {
  const ps = await view("PlanStep.tsx"), now = Date.parse("2026-12-21T12:00:00Z"), until = (sec: number) => new Date(now + sec * 1000).toISOString();
  eq([ps.leftOf(until(612), now), ps.leftOf(until(45), now), ps.leftOf(until(-5), now), ps.leftOf(null, now)], ["10\u00a0min 12\u00a0s", "45\u00a0s", "now", null], "the time left");
  const plan = (o: Record<string, unknown> = {}) => ({ program_id: "p", text: "Plan", lines: [{ id: "L1", text: "Each team sees its own settings", state: "open" }, { id: "L2", text: "Invites by text message", state: "dropped" }], shown: { at: "2026-12-21T11:58:00Z", on: "terminal", waits: true, until: until(600) }, waiting: true, how: ["go"], ...o });
  const v = (o: Record<string, unknown>) => text(draw(ps.PlanView, { plan: null, err: null, loading: false, now, busy: false, said: null, sent: [], onSend: () => undefined, onRetry: () => undefined, ...o }));
  const full = v({ plan: plan() });
  for (const w of ["The plan, before it builds", "builds by itself in 10 min 00 s", "L1 Each team sees its own settings", "Change Drop", "L2 Invites by text message Dropped", "Go", "Add a line"]) ok(full.includes(w), `missing "${w}" in ${full}`);
  const denied = v({ err: { status: 403, message: "x" } });
  eq([v({}), v({ loading: true }), v({ err: { status: 500, message: "The goal's record could not be read." } }).startsWith("The plan could not be read The goal's record could not be read."), denied.includes("Plan unavailable") && denied.includes("Check plan access again"), v({ plan: plan({ waiting: false }) }).startsWith("No plan is waiting for your go."), v({ plan: plan({ waiting: false, shown: null }) }), v({ plan: plan({ shown: { at: "2026-12-21T11:58:00Z", on: "record", waits: true, until: null } }) }).includes("It builds when you say go.")],
    ["", "Reading the plan", true, true, true, "", true], "the denied plan names the access check");
  ok(v({ plan: plan(), sent: ["change L1"] }).includes("Sent, not read yet: change L1."), "what was sent and is not read yet");
  // a changed line takes the plan off the page until Loki has planned again: it keeps asking, and says so
  eq([ps.planOver(plan(), null), ps.planOver(plan({ waiting: false, shown: null }), null), ps.planOver(null, null), ps.planOver(plan({ waiting: false }), null), ps.planOver(null, { status: 404, message: "x" }), ps.planOver(null, { status: 500, message: "x" })], [false, false, false, true, true, false], "when it stops asking");
  ok(v({ plan: plan({ waiting: false, shown: null }), said: { t: "Sent." } }).includes("Loki is planning again with your change."), "planning again");
  // LOKI_PLAN_WAIT=go: the goal is held by its plan, and its page still draws the plan
  const gs = await view("Goals.tsx"), g = (o: Record<string, unknown>) => ({ program_id: "p", state: "stopped", wanted: "held", plan_waits: true, opened_by: { host: "h", pid: 1, this_host: true, alive: false }, ...o });
  eq([gs.showsPlan(g({})), gs.showsPlan(g({ plan_waits: false })), gs.showsPlan(g({ wanted: "stopped" })), gs.showsPlan(g({ state: "running", wanted: "running" })), gs.showsPlan(g({ state: "finished" }))], [true, false, false, true, false], "a goal held by its plan");
  ok(v({ held: true, plan: plan({ shown: { at: "2026-12-21T11:58:00Z", on: "record", waits: true, until: null } }) }).includes("Press Go, then continue the goal below"), "what a held goal needs");
  const bound = { goal_sha256: "a".repeat(64), hub_request: { owner: "owner", request_ref: "a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf" },
    shown: { at: "2026-12-21T11:58:00Z", on: "record", waits: true, until: null } };
  const required = v({ plan: plan({ ...bound, outcome_state: "absent" }) });
  ok(required.includes("Machine owner") && required.includes("a69ea91d-c1fb-4a2a-8c1e-c67e81e3e9bf") && required.includes("Define and review a metric") && !required.includes("builds by itself"), required);
  const home = { alias: ".", host: "git.example.test:8443", repo: "acme/web", base_ref: "refs/heads/main",
    base_sha: "1".repeat(40), start_sha: "2".repeat(40) };
  const peer = { ...home, alias: "Shared/API", repo: "shared/api", base_ref: "refs/heads/release/next",
    base_sha: "3".repeat(64), start_sha: "4".repeat(64) };
  const roster = { revision: "d".repeat(64), members: [home, peer] };
  const ownerGoal = { ...bound, revision: "e".repeat(64), outcome_state: "confirmed", outcome: {
    ...bound.hub_request, goal_sha256: bound.goal_sha256, id: "b".repeat(64), metric: "order_errors",
    baseline: 1, target: 0, direction: "decrease", window_seconds: 60 } };
  const multi = plan({ ...ownerGoal, workspace_approval: roster });
  const review = v({ plan: multi });
  for (const expected of ["Repositories in this plan", roster.revision, ". (home)", peer.alias, ...roster.members.flatMap(m =>
    [m.host + "/" + m.repo, m.base_ref, m.base_sha, m.start_sha])]) ok(review.includes(expected), "workspace review omitted " + expected);
  eq(ps.planApproval(multi), { go: true, outcome_id: ownerGoal.outcome.id }, "Go uses the existing agreement and outer plan revision");
  const base_ref = "refs/heads/loki/prog-" + bound.goal_sha256.slice(0, 16);
  const existing = { alias: "home~contract", member: ".", base_ref, base_sha: home.start_sha, start_sha: "6".repeat(40) };
  const deferred = { alias: "Shared/API~contract", member: peer.alias, base_ref, base_sha: null, start_sha: null };
  const compatibility = (transitions: unknown) => plan({ ...ownerGoal, workspace_approval: { ...roster, transitions } });
  const scopeReview = v({ plan: compatibility([deferred, existing]) });
  for (const label of [base_ref, existing.alias, deferred.alias, existing.start_sha, "Predecessor commit",
    "Contract starting commit", "Pending.", "result of the approved expansion"])
    ok(scopeReview.includes(label), "missing workspace transition " + label);
  eq(ps.planApproval(compatibility([deferred, existing])), ps.planApproval(multi), "the server revision binds planned transitions");
  eq(ps.planApproval(compatibility([{ ...deferred, base_sha: peer.start_sha }])), ps.planApproval(multi),
    "a known predecessor can still be waiting for the contract branch");
  for (const invalid of [null, [], [existing, existing], [existing, deferred], [{ ...existing, member: "unreviewed" }],
    [{ ...existing, base_sha: peer.start_sha }], [{ ...deferred, start_sha: peer.start_sha }],
    [{ ...deferred, alias: existing.alias }], [{ ...deferred, base_ref: "main" }]]) {
    const changed = compatibility(invalid);
    ok(v({ plan: changed }).includes("Workspace approval on hold"), "inconsistent contract step is held");
    eq(ps.planApproval(changed), null, "no approval for a partial contract scope");
  }
  for (const change of [{ workspace_changed: true, waiting: false, revision: null }, { workspace_changed: true, workspace_approval: roster },
    { workspace_approval: null }, { workspace_approval: { ...roster, revision: "" } },
    ...[[peer], [home, home], [home, { ...peer, repo: home.repo }], [home, { ...peer, base_ref: "next" }],
      [home, { ...peer, base_sha: "0".repeat(40) }], [home, { ...peer, start_sha: undefined }],
      [home, { ...peer, host: "user@git.example.test" }]].map(members => ({ workspace_approval: { ...roster, members } }))]) {
    const changed = plan({ ...ownerGoal, ...change }), held = v({ plan: changed });
    ok(held.includes("Workspace approval on hold") && held.includes("Refresh plan") &&
      !held.includes("Add a line") && !held.includes("Go") && !held.includes(home.base_sha), held);
    eq(ps.planApproval(changed), null, "a changed or incomplete workspace has no approval action");
  }
  const unavailable = v({ plan: plan({ ...bound, request_unavailable: true }) });
  ok(unavailable.includes("Refresh plan") && !unavailable.includes("Add a line") && !unavailable.includes("Go"), unavailable);
  const mismatch = v({ plan: plan({ ...bound, outcome_state: "confirmed", outcome: { ...bound, id: "b".repeat(64), owner: "owner",
    request_ref: "other-request", metric: "order_errors", baseline: 1, target: 0, direction: "decrease", window_seconds: 60 } }) });
  ok(mismatch.includes("could not confirm this goal’s agreement") && !mismatch.includes("other-request"), mismatch);
  const assignment = { owner: "operator-1", request_ref: "work-assignment-7", expectation_sha256: "b".repeat(64), assignment_sha256: "c".repeat(64) };
  const delegated = { ...bound, outcome_state: "absent", hub_request: { ...bound.hub_request, assignment } };
  const metric = { id: assignment.expectation_sha256, goal_sha256: bound.goal_sha256, owner: assignment.owner,
    request_ref: assignment.request_ref, metric: "order_errors", baseline: 1, target: 0, direction: "decrease", window_seconds: 60 };
  const sealed = v({ plan: plan({ ...delegated, assigned_outcome: metric }) });
  ok(sealed.includes("Machine owner") && sealed.includes("operator-1") && sealed.includes("work-assignment-7") &&
    sealed.includes("order_errors") && sealed.includes("Go confirms it for this plan as the machine owner") &&
    !sealed.includes("Define success"), sealed);
  eq(ps.planApproval(plan({ ...delegated, assigned_outcome: metric })), { go: true, outcome_id: metric.id }, "assigned Go names the retained agreement only");
  eq(ps.planApproval(plan({ ...delegated, assigned_outcome: metric, revision: ownerGoal.revision, workspace_approval: roster })),
    null, "one assigned checkout cannot approve an entire workspace");
  const writers = roster.members.map(m => ({ ...m, start_sha: m.base_sha }));
  const encoded = new TextEncoder().encode(JSON.stringify(["loki.goal.writers/1", writers.map(m =>
    [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])]));
  const pin = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoded)), b => b.toString(16).padStart(2, "0")).join("");
  const workspace = { workspace_sha256: pin, members: writers };
  await ps.matchWriterWorkspace(workspace, home.repo);
  ok(!ps.writerWorkspace(workspace, peer.repo), "writer offer must name the selected home");
  const assignedWriters = { ...delegated, assigned_outcome: metric, revision: ownerGoal.revision,
    hub_request: { ...delegated.hub_request, assignment: { ...assignment, workspace_sha256: pin } } };
  const writerPlan = plan({ ...assignedWriters, workspace_approval: { ...roster, members: writers } });
  ok(v({ plan: writerPlan }).includes("Go authorizes this worker to change the listed repositories"), "writer consent names its effect");
  eq(ps.planApproval(writerPlan), { go: true, outcome_id: metric.id }, "workspace Go retains the sealed outcome");
  eq(ps.planApproval(plan(assignedWriters)), null, "writer consent is held when its roster is unavailable");
  const changedWriters = writers.map((m, i) => i ? { ...m, base_sha: "b".repeat(64), start_sha: "b".repeat(64) } : m);
  let mismatched = false;
  try { await ps.matchWriterWorkspace({ workspace_sha256: pin, members: changedWriters }, home.repo); }
  catch { mismatched = true; }
  ok(mismatched, "replacing a writer revision with a syntactically valid SHA cannot retain consent");
  for (const receipt of [null, { ...metric, owner: "other-operator" }, { ...metric, id: "d".repeat(64) }]) {
    const held = v({ plan: plan({ ...delegated, ...(receipt ? { assigned_outcome: receipt } : {}) }) });
    ok(held.includes("Refresh plan") && !held.includes("Define success") && !held.includes("order_errors"), held);
    eq(ps.planApproval(plan({ ...delegated, ...(receipt ? { assigned_outcome: receipt } : {}) })), null, "unconfirmed assignment produces no Go");
  }
  const draft = { ...ps.blankSuccess, metric: " order_errors ", direction: "decrease", baseline: "1.5", target: "0", window_seconds: "60" };
  const chosen = { metric: "order_errors", direction: "decrease", baseline: 1.5, target: 0, window_seconds: 60 };
  eq(ps.goalMetric(draft), chosen, "operator metric trims its ID and preserves exact finite amounts");
  eq(ps.goalAgreement(draft, assignment.owner, assignment.request_ref, bound.goal_sha256), {
    goal_sha256: bound.goal_sha256, owner: assignment.owner, request_ref: assignment.request_ref, ...chosen,
  }, "operator agreement carries the exact owner, request and goal hash");
  eq(ps.goalMetric({ ...draft, direction: "increase", baseline: "-1", target: "0.25", window_seconds: "31536000" }), {
    metric: "order_errors", direction: "increase", baseline: -1, target: 0.25, window_seconds: 31536000,
  }, "the upper supported window and increasing metrics remain available");
  for (const invalid of [{ metric: "order errors" }, { metric: "a".repeat(65) }, { direction: "other" }, { baseline: "" },
    { baseline: "Infinity" }, { target: "NaN" }, { target: "1.5" }, { target: "2" }, { window_seconds: "" },
    { window_seconds: "0" }, { window_seconds: "1.5" }, { window_seconds: "31536001" }])
    eq(ps.goalMetric({ ...draft, ...invalid }), null, "invalid operator metric cannot reach submission");
  for (const identity of [["bad owner", assignment.request_ref, bound.goal_sha256],
    [assignment.owner, "bad request ref", bound.goal_sha256], [assignment.owner, assignment.request_ref, "bad-hash"]])
    eq(ps.goalAgreement(draft, ...identity), null, "an invalid identity cannot bind a valid metric");
  for (const changed of [{ request_ref: "other-request" }, { goal_sha256: "f".repeat(64) }, { window_seconds: 0 }])
    eq(ps.planApproval(plan({ ...delegated, assigned_outcome: { ...metric, ...changed } })), null,
      "the owner cannot approve a changed operator agreement");
});

// ---- the Hub fix release: one number of what waits, the start line, the pages that tell the truth ----
// The period around what ship() dates (2026-12-20). A Montrics request with none reads the last 30 days of the real clock.
const SHIPPED = "from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z";
await leg("hub fix needs: items over all pages, the total, counts.needs and Waiting on people of Montrics are one number at the start, after a mark, an answer and a seen", async () => {
  process.env.LOKI_APPS_DIR = join(T, "apps");
  const app = join(T, "apps", "todo-app");
  mkdirSync(app, { recursive: true });
  const h = hub();
  const one = async (): Promise<number> => {
    let cur: string | null = null, n = 0, total = -1;
    do {
      const r = (await h.ask("GET", `/v1/needs${cur ? `?cursor=${cur}` : ""}`)).json;
      n += r.items.length;
      total = r.total;
      cur = r.next_cursor;
    } while (cur);
    const counted = (await h.ask("GET", "/v1/work")).json.counts.needs;
    const montrics = (await h.ask("GET", "/v1/montrics")).json, waits = montrics.six.find((f: any) => f.id === "waiting");
    eq([n, total, waits.n, montrics.waits.reduce((k: number, w: any) => k + w.n, 0)], [counted, counted, counted, counted], "cards, total, counts.needs, Montrics and its reasons");
    return counted;
  };
  const { forgetFacts } = await import(join(CP, "server/montrics_facts.ts"));
  const listed = async (m: string): Promise<string[]> => (await h.ask("GET", `/v1/montrics/rows?measure=${m}&${SHIPPED}`)).json.rows.map((r: any) => r.run_id).sort();
  const begun = { type: "run.started", data: { task_source: "text", origin_repo: "acme/shop" } };
  await h.ship("src-n", "e10-ask", [begun, { type: "stage.completed", stage: "implement", data: { exit: "spec_conflict", spec_conflict_reason: "Two formats are named.", spec_conflict_question: { summary: "Which way?", choices: ["CSV", "JSON"], decidable: true } } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT", cost_usd: 1 } }]);
  await h.ship("src-n", "e10-edited", [begun, { type: "run.completed", data: { verdict: "VERIFIED", cost_usd: 1 } }]);
  await h.ship("src-app", "e10-app", [{ type: "run.started", data: { task_source: "text" } }, { type: "run.completed", data: { verdict: "VERIFIED", cost_usd: 1 } }]);
  h.db.$client.query("update runs set tampered = 1 where run_id = 'e10-edited'").run();
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1 where run_id = 'e10-app'").run();
  h.db.insert(schema.localRepos).values({ sourceId: "src-app", realpath: app, name: "todo-app", discoveredAt: "2026-12-20T10:00:00Z" }).run();
  const before = await one();
  const cards = (await h.ask("GET", "/v1/needs")).json.items;
  const appCard = cards.find((n: any) => n.app);
  eq([appCard?.app, appCard?.actions.map((a: any) => a.label)], [{ name: "todo-app", folder: app }, ["Open its page", "Mark as seen"]], "the card of a finished new app");
  eq((await h.ask("POST", "/v1/runs/src-n/e10-edited/distrust", { why: "I did not make this" })).status, 200, "the mark");
  eq(await one(), before - 1, "after the mark");
  eq((await h.ask("POST", "/v1/runs/src-n/e10-ask/answer", { answer: "CSV" })).status, 200, "the answer");
  eq(await one(), before - 2, "after the answer");
  eq((await listed("not_delivered")).includes("e10-ask"), false, "a question that has its answer is not work that was not delivered");
  // nothing went on with the answer for more than ten minutes: the question is back in front of the people
  h.db.$client.query("update run_answers set created_at = '2026-12-20T10:00:00.000Z'").run();
  forgetFacts(h.db);
  eq(await one(), before - 1, "an answer that led nowhere");
  h.db.$client.query("update run_answers set created_at = ?").run(new Date().toISOString());
  forgetFacts(h.db);
  eq((await h.ask("POST", appCard.actions[1].path, appCard.actions[1].body)).status, 200, "seen");
  eq(await one(), before - 3, "after seen");
  for (const verdict of ["VERIFIED", "TESTED"]) {
    h.db.$client.query("update runs set verdict = ? where run_id = 'e10-app'").run(verdict);
    forgetFacts(h.db);
    eq([(await listed("finished_no_pr")).includes("e10-app"), (await listed("not_delivered")).includes("e10-app")], [true, false], `a ${verdict} new app somebody looked at is finished, never not delivered`);
  }
  h.db.$client.query("update runs set verdict = 'VERIFIED' where run_id = 'e10-app'").run();
  // a refused sign-in is a person's turn, and says which; a record that was edited still comes first
  const { waitingOf } = await import(join(CP, "server/routes/work.ts"));
  const refused = { verdict: "FAILED", pr: null, hasPr: false, outcome: { command: "claude auth login", ended: "finished", next: "Sign in", label: "FAILED" } };
  ok(waitingOf(refused).waiting.why.startsWith("Your AI provider did not take the sign-in."), "a refused sign-in");
  eq(waitingOf({ ...refused, verdict: "TAMPERED" }).waiting.on, "check", "an edited record comes first");
  // Plants: routes/work.ts waitingOf or routes/needs.ts signInSteps knowing a refused sign-in by claude's command alone.
  const { signInNext } = await import("../../../loki-ts/src/engine10/hold_labels.ts"), { signInSteps } = await import(join(CP, "server/routes/needs.ts"));
  for (const agent of ["opencode", "pi"]) {
    const n = signInNext(agent), run = { who: "you", command: n.command, ended: "finished", next: n.say, label: "FAILED" };
    ok(waitingOf({ ...refused, outcome: run }).waiting.why.startsWith("Your AI provider did not take the sign-in."), `a refused sign-in of ${agent}`);
    ok(!signInSteps("then", run).join(" ").includes("claude"), `the steps for ${agent} never name claude's command`);
  }
  for (const command of ["opencode auth login", null]) ok(waitingOf({ ...refused, outcome: { ...refused.outcome, command, next: "Sign in or add credit, then start it again" } }).waiting.why.startsWith("Your AI provider did not take the sign-in."), `a refused sign-in of another provider (${command})`);
  // a person of the organisation is told the app's name and never a path of this machine
  h.db.$client.query("update runs set org_id = ? where run_id = 'e10-app'").run(tenancy.ownerOrg(h.db));
  const theirs = await h.ask("GET", "/v1/work", undefined, h.person("bo", "member"));
  ok(!theirs.text.includes(join(T, "apps")), "a path of this machine reached a person who is not the owner");
  h.close();
  delete process.env.LOKI_APPS_DIR;
});
/** What the badge, the cards and Montrics say waits, which is one number; and the cards. */
const waitsOn = async (h: ReturnType<typeof hub>): Promise<{ n: number; cards: any[]; note: string }> => {
  const needs = (await h.ask("GET", "/v1/needs")).json, counted = (await h.ask("GET", "/v1/work")).json.counts, tile = (await h.ask("GET", "/v1/montrics")).json.six.find((f: any) => f.id === "waiting");
  eq([needs.total, needs.items.length, tile.n + counted.held_deploys], [counted.needs, counted.needs, counted.needs], "total, cards, Montrics with the held deploys");
  return { n: counted.needs, cards: needs.items, note: tile.note };
};
await leg("hub fix again: starting a task given in words again moves the same piece on, so its card and the four numbers follow; a mark kept under the change id still holds", async () => {
  const h = hub(), begun = { task_source: "text", origin_repo: "acme/shop" };
  const refused = [{ type: "escalated", data: { stop: "fatal:auth" } }, { type: "run.completed", data: { verdict: "FAILED", not_proven: [] } }].map((e, i) => ({ ...e, ts: `2026-12-20T11:0${i + 5}:00Z` }));
  await h.ship("src-r", "e10-r1", [{ type: "run.started", data: { ...begun, change_id: "e10-r1" } }, ...refused.map((e) => ({ ...e, ts: undefined }))]);
  const one = await waitsOn(h);
  eq([one.n, one.cards[0].id, one.cards[0].actions[0].label], [1, "run:src-r/e10-r1", "Start it again"], "the card of a refused sign-in");
  // what Start it again makes: a run of the same source that records the first run's change (routes/control.ts retry)
  const again = { type: "run.started", ts: "2026-12-20T11:00:00Z", data: { ...begun, change_id: "e10-r1" } };
  await h.ship("src-r", "e10-r2", [again]);
  const list = (await h.ask("GET", "/v1/work")).json;
  eq([(await waitsOn(h)).n, list.work.map((w: any) => [w.id, w.bucket, w.attempts])], [0, [["run:src-r/e10-r1", "running", 2]]], "one piece, running, and nothing waits");
  eq((await h.ask("GET", "/v1/runs/src-r/e10-r2/trace")).json.work_id, "run:src-r/e10-r1", "the trace names the same piece");
  await h.ship("src-r", "e10-r2", [again, ...refused]);
  eq((await waitsOn(h)).n, 1, "the retry failed the same way: one card, not two");
  h.db.$client.query("insert into work_acks (work_id, run_id, actor, at) values ('change:e10-r1', 'e10-r2', 'ana', '2026-12-20T11:59:00Z')").run();
  const { forgetFacts } = await import(join(CP, "server/montrics_facts.ts"));
  forgetFacts(h.db);
  eq((await waitsOn(h)).n, 1, "a mark that records no source cannot be proven to be this run's, so the card stays");
  // a new mark, at a new time, as the Hub writes one
  h.db.$client.query("update work_acks set source_id = 'src-r', at = '2026-12-20T12:00:00Z' where work_id = 'change:e10-r1'").run();
  forgetFacts(h.db);
  eq((await waitsOn(h)).n, 0, "a mark made before the two were one piece");
  const ack = `/v1/work/${encodeURIComponent("run:src-r/e10-r1")}/ack`;
  eq([(await h.ask("DELETE", ack)).status, (await waitsOn(h)).n], [409, 0], "a bare delete cannot say which of two attempts it means");
  const undone = await h.ask("POST", ack, { attempt: { source_id: "src-r", run_id: "e10-r2" }, undo: { by: "ana", at: "2026-12-20T12:00:00Z" } });
  eq([undone.status, (await waitsOn(h)).n], [200, 1], "and it can be taken back");
  // the same change id on another source, or one that names no run, joins nothing it does not belong to
  await h.ship("src-x", "e10-x1", [{ type: "run.started", data: { ...begun, change_id: "e10-r1" } }]);
  await h.ship("src-x", "e10-x2", [{ type: "run.started", data: { ...begun, change_id: "chg-1" } }]);
  eq((await h.ask("GET", "/v1/work")).json.work.map((w: any) => w.id).sort(), ["change:chg-1", "change:e10-r1", "run:src-r/e10-r1"], "other sources");
  h.close();
});
// Plants, each alone: waitingOf without the checks; checksHeld with no age limit; needs.ts worded and mergeOne without `held`; checksFor without the organisation test.
await leg("a red or running host check is said first, and the change is not offered for merging while it stands", async () => {
  const { waitingOf, checkReads, checksHeld, checksFor } = await import(join(CP, "server/routes/work.ts"));
  const now = Date.now(), url = "https://github.com/acme/shop/pull/11", ready = { verdict: "VERIFIED", pr: "open", hasPr: true, outcome: { ended: "finished", next: "Review and merge the pull request", label: "VERIFIED" } };
  const why = (checks: object | null): string => waitingOf({ ...ready, checks }).waiting.why;
  eq(why({ red: ["build"], running: [], at: now }), "A check is red: build. Do not merge yet.", "red");
  eq(why({ red: [], running: ["build"], at: now }), "A check is still running: build. Wait for it.", "running");
  eq(why(null), "Review and merge the pull request.", "no checks read");
  const h = hub();
  await h.ship("src-c", "e10-c1", [{ type: "run.started", data: { task_source: "issue", issue_ref: "acme/shop#7", origin_repo: "acme/shop" } }, { type: "pr.opened", data: { url, draft: false } }, { type: "stage.completed", stage: "seal", data: { issue_acceptance: [{ status: "met" }] } }, { type: "receipt.sealed", data: { verdict: "VERIFIED", signed: true, receipt_sha256: "c".repeat(64), path: null, not_proven: [] } }, { type: "run.completed", data: { verdict: "VERIFIED", not_proven: [], pr_url: url } }]);
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1").run();
  h.db.insert(schema.prState).values({ prUrl: url, state: "open", mergedAt: null, checkedAt: new Date().toISOString() }).run();
  const { forgetFacts } = await import(join(CP, "server/montrics_facts.ts"));
  const card = async (red: string[], at = Date.now()) => { checkReads.set(url, { red, running: [], at }); forgetFacts(h.db); return (await waitsOn(h)).cards[0]; };
  const held = await card(["build"]), open = held.actions.find((x: any) => x.id === "open_pr");
  eq([open?.label, held.short, held.actions.some((x: any) => x.id === "merge_one")], ["Review the change", "A check is red: build. Do not merge yet.", false], "the card");
  const green = await card([]);
  eq([green.actions.find((x: any) => x.id === "open_pr")?.label, green.actions.some((x: any) => x.id === "merge_one")], ["Review and merge", false], "a green host check without a local receipt only links to the change");
  checkReads.set(url, { red: ["build"], running: [], at: now - 11 * 60_000 });
  eq(checksHeld(url), null, "an old read says nothing");
  checkReads.set(url, { red: ["build"], running: [], at: Date.now() });
  eq([checksFor(h.db, "another-org", url), checksFor(h.db, null, url)?.red], [null, ["build"]], "another organisation learns nothing");
  checkReads.delete(url);
  h.close();
});
await leg("hub fix untrusted: a verified run with an open pull request that a person does not trust is never offered for merging, on the card, the work page or the list", async () => {
  const h = hub(), url = "https://github.com/acme/shop/pull/9";
  await h.ship("src-u", "e10-u1", [{ type: "run.started", data: { task_source: "text", origin_repo: "acme/shop" } }, { type: "pr.opened", data: { url, draft: false } }, { type: "receipt.sealed", data: { verdict: "VERIFIED", signed: true, receipt_sha256: "c".repeat(64), path: null, not_proven: [] } }, { type: "run.completed", data: { verdict: "VERIFIED", not_proven: [], pr_url: url } }]);
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1").run();
  h.db.insert(schema.prState).values({ prUrl: url, state: "open", mergedAt: null, checkedAt: new Date().toISOString() }).run();
  const ids = (n: any): string[] => n.actions.map((x: any) => x.id), result = async () => (await h.ask("GET", "/v1/runs/src-u/e10-u1/result")).json;
  const before = await waitsOn(h);
  eq([ids(before.cards[0]), ids(await result()).includes("open_pr")], [["open_pr", "open", "seen"], true], "before the mark");
  eq((await h.ask("POST", "/v1/runs/src-u/e10-u1/distrust", { why: "I did not ask for this" })).status, 200, "the mark");
  const { n, cards: [card] } = await waitsOn(h), page = await result(), row = (await h.ask("GET", "/v1/work")).json.work[0];
  eq([n, card.kind, card.why, card.lines, ids(card), ids(page).includes("open_pr")], [1, "hold", "A person marked this run as not trusted. Do not merge it.", null, ["open", "seen"], false], "the card");
  for (const [w, x] of [["card", card], ["result", page], ["row", row]] as const) ok(!/Review and merge|then merge it/.test(JSON.stringify(x)), `the ${w} still says to merge it: ${JSON.stringify(x).slice(0, 300)}`);
  const { NeedsView } = await view("NeedsYou.tsx");
  ok(!text(draw(NeedsView, { a: { items: [card], total: 1, next_cursor: null, can: { answer: true }, others: 0 }, error: null, loading: false, onRetry: () => undefined, onDone: () => undefined })).includes("VERIFIED"), "the card still carries the label nobody trusts");
  h.db.$client.query("update pr_state set state = 'merged', merged_at = ?").run(new Date().toISOString());
  (await import(join(CP, "server/montrics_facts.ts"))).forgetFacts(h.db);
  eq((await h.ask("GET", "/v1/montrics/rows?measure=delivered")).json.rows.map((r: any) => r.result), ["delivered, marked as not trusted"], "merged all the same");
  h.close();
});
await leg("hub fix leave to start: on a Hub only this machine reaches, nobody but the owner is offered Start; on a shared Hub with a queue, a person with leave is", async () => {
  const { canDo } = await import(join(UI, "src/lib/model.ts"));
  const { HomeView } = await view("Home.tsx");
  const on = { error: null, loading: false, onRetry: () => undefined, onDone: () => undefined };
  const asked = async (h: ReturnType<typeof hub>, role: string | null): Promise<unknown[]> => {
    const token = role ? h.person(`p-${role}`, role) : undefined, caps = (await h.ask("GET", "/v1/work?limit=1", undefined, token)).json.caps, start = await h.ask("POST", "/v1/start", { target: "", repo: "x" }, token);
    const quiet = { rows: [], asOf: null, error: null, onRetry: () => undefined }, offered = text(draw(HomeView, { needs: { ...on, a: { ...(await h.ask("GET", "/v1/needs", undefined, token)).json, items: [], can: { answer: true, start: caps.start } } }, running: quiet, done: quiet, total: 0, canStart: caps.start, repos: [], onStarted: () => undefined, onMore: () => undefined })).includes("What should Loki build or fix?");
    eq([caps.start, canDo("start", caps).ok, caps.start_who === null, offered], Array(4).fill(start.status !== 403), `${role ?? "owner"}: what is offered is what POST /v1/start (${start.status}) takes`);
    // a held deploy, a change across repositories and a plan that waits: offered by the same rule (Deploys.tsx draws its buttons from can_decide, PlanStep.tsx
    // draws nothing unless the plan answers), and refused to everybody else
    const past = await h.ask("GET", "/v1/ship/history", undefined, token), goal = "/v1/programs/0123456789abcdef";
    const shut = [await h.ask("POST", "/v1/ship/program", {}, token), await h.ask("GET", `${goal}/plan`, undefined, token), await h.ask("POST", `${goal}/plan`, { go: true }, token), await h.ask("POST", `${goal}/stop`, {}, token)].map((r) => r.status);
    eq([past.status === 200 && past.json.can_decide === true, shut], [caps.act, caps.act ? [400, 404, 404, 404] : [403, 403, 403, 403]], `${role ?? "owner"}: deploys, changes and plans are the owner's, on this machine`);
    return [caps.act, caps.start];
  };
  for (const queue of [false, true]) {
    const h = hub({ more: { queue } });
    eq([await asked(h, null), await asked(h, "viewer"), await asked(h, "member"), await asked(h, "operator")], [[true, true], [false, false], [false, false], [false, false]], `this machine only, queue ${queue}`);
    h.close();
  }
  const shared = hub({ loopback: false, more: { queue: true } });
  eq([await asked(shared, "viewer"), await asked(shared, "operator")], [[false, false], [false, true]], "a shared Hub");
  shared.close();
});
await leg("hub fix held deploy: the Montrics tile says how many held deploys are counted in Needs you and not in it, to the owner alone", async () => {
  const { appendShip } = await import(join(LK, "ship/ledger.ts")), { repoRecord } = await import(join(LK, "util/repo_record.ts")), { loadSigningKey } = await import(join(LK, "util/receipt_signer.ts"));
  const dir = join(T, "held"), git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, ...a]);
  mkdirSync(dir, { recursive: true });
  git("init", "-q"); git("remote", "add", "origin", "https://github.com/acme/held.git");
  const h = hub({ repoDir: dir }), rec = repoRecord(dir).dir;
  loadSigningKey(true);
  eq((await waitsOn(h)).note.includes("held"), false, "none is held");
  appendShip(rec, { id: "ship-1", kind: "deploy", at: "2026-12-20T10:00:00Z", target: "web", environment: "production", commit: "c", by: "ana", data: { end: "held", now: { commit: "c", state: "held", healthy: true, url: null } } });
  (await import(join(CP, "server/montrics_facts.ts"))).forgetFacts(h.db);
  await h.ship("src-h", "e10-h1", [{ type: "run.started", data: { task_source: "text", origin_repo: "acme/held" } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT", not_proven: [] } }]);
  const w = await waitsOn(h), note = async (q: string, token?: string): Promise<string> => (await h.ask("GET", `/v1/montrics${q}`, undefined, token)).json.six.find((f: any) => f.id === "waiting").note;
  ok(w.n === 2 && w.note.endsWith("; 1 held deploy is counted in Needs you, not here"), w.note);
  eq([(await note("?repo=acme/held")).includes("held deploy"), (await note("?repo=acme/other")).includes("held deploy"), (await note("", h.person("vic", "viewer"))).includes("held deploy")], [true, false, false], "by repository, and to nobody who has no such card");
  // the same record feeds Montrics' own deploy figures and the Needs you list: one deploy, one card, and never a part of what waits
  const page = (await h.ask("GET", `/v1/montrics?${SHIPPED}`)).json, needs = (await h.ask("GET", "/v1/needs")).json, work = (await h.ask("GET", "/v1/work")).json.counts;
  eq([page.deploys.made.n, page.deploys.held.n, needs.items.filter((n: any) => n.title === "web in production").length, work.held_deploys, needs.total, work.needs], [1, 1, 1, 1, w.n, w.n], "one held deploy, counted once");
  h.close();
});
await leg("hub fix start: a bare issue number and a pull request link are never a new app, and the line of a start names it and leads to it", async () => {
  const { readStartText, startLine } = await import(join(UI, "src/lib/issues.ts"));
  const { noteStarted, startedFrom, clearStarted } = await import(join(UI, "src/lib/started.ts"));
  const { StartedLine } = await view("Started.tsx");
  const shop = { value: "shop", label: "acme/shop" };
  const chosen = readStartText("#46", [shop], shop), none = readStartText("#46", [shop]), pull = readStartText("https://github.com/acme/shop/pull/7", [shop]);
  eq([chosen.kind, chosen.target, chosen.known], ["issue", "acme/shop#46", true], "#46 with a repository chosen");
  eq([none.kind, none.repo, none.known], ["issue", null, false], "#46 with none chosen");
  ok(startLine(none, { chosen: null, app: "" }).startsWith("Which repository is issue 46 in?"), "the question it asks");
  eq([pull.kind, startLine(pull, { chosen: null, app: "" })], ["pull", "This is a pull request. Paste its issue, or say in words what should change."], "a pull request link");
  noteStarted(startedFrom({ state: "running", run_id: "e10-s1", source_id: "src-s", folder: "/apps/todo" }, { text: "Build a todo list. With tags.", kind: "app", where: "todo" }));
  const html = draw(StartedLine, {});
  ok(html.includes('role="status"') && html.includes("#run/src-s/e10-s1") && text(html).includes('Loki is building "Build a todo list" in todo. Follow it'), text(html));
  clearStarted();
  eq(draw(StartedLine, {}), "", "closed");
});
await leg("hub fix pages: a new app has a folder and no pull request, a pause names its places first, untrusted work has no next step, and a list that is loading or failed is not called empty", async () => {
  const { RunPage } = await view("WorkDetail.tsx");
  const { Repos } = await view("Repos.tsx");
  const { Settings } = await view("Settings.tsx");
  const d = { source_id: "s", run_id: "e10-w", title: "Todo", status: "completed", verdict: "VERIFIED", started_at: "2026-12-20T10:00:00Z", ended_at: "2026-12-20T10:05:00Z", last_event_at: "2026-12-20T10:05:00Z", stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], cost_usd: 1, pr_url: null, origin_repo: null, issue_ref: null, task_source: "text" };
  const lines = { label: "VERIFIED", done: "all of it", left: "nothing", left_raw: null, who: "you", next: "Look at the change, then merge it", command: "git merge loki/e10-w", left_items: [], left_count: 0, can_rerun: false, ended: "finished" };
  const work = { id: "run:s/e10-w", change_id: "e10-w", bucket: "delivered", waiting: null, ack: null, attempts: 1, runs: [], latest: { source_id: "s", run_id: "e10-w" }, lines, odd: null, app: null, trust: null };
  const page = (o: Record<string, unknown>, r: Record<string, unknown> = {}): string => draw(RunPage, { caps: { act: true, queue: false, repo_local: false, start: true, start_who: null }, r: { ...d, ...r }, d: { ...d, ...r }, err: null, section: "overview", back: null, onGone: () => undefined, events: [], work: { ...work, ...o } });
  const todo = { app: { name: "todo-app", folder: "/apps/todo-app" } }, app = text(page(todo));
  ok(!text(page(todo, { ended_at: null, status: "running", verdict: null })).includes("Its signed record is under History"), "a proof is offered while the app is still being built");
  for (const w of ["todo-app", "lives in a folder on the machine that runs this Hub", "Its signed record is under History."]) ok(app.includes(w), `missing: ${w}`);
  const record = text(draw(RunPage, { r: d, d, err: null, section: "record", back: null, onGone: () => undefined, events: [], work: { ...work, ...todo } }));
  ok(record.includes("Folder /apps/todo-app"), `the folder of the app, under History: ${record.slice(-600)}`);
  for (const w of ["No pull request was opened", "Open the pull request"]) ok(!app.includes(w), `said of an app: ${w}`);
  // one word for a run that is not at work: the page of a run says what Work says, and offers no Pause or Stop for a process that is not there
  const doing = (label: string, waiting: unknown): string => text(page({ label, bucket: "needs", waiting, runs: [{ source_id: "s", run_id: "e10-w", label }] }, { ended_at: null, status: "running", verdict: null }));
  const inQueue = doing("HELD", { on: "held", why: "It was given back three times." }), going = text(page({ label: "RUNNING", bucket: "running", runs: [{ source_id: "s", run_id: "e10-w", label: "RUNNING" }] }, { ended_at: null, status: "running", verdict: null }));
  ok(!/\bRUNNING\b|Running now/.test(inQueue) && inQueue.includes("It is held for you"), `a run held in the queue: ${inQueue.slice(0, 500)}`);
  ok(going.includes("RUNNING") || going.includes("Running"), "one at work still runs");
  const held = text(page({ odd: { kind: "paused", say: "It paused.", places: ["a.example", "b.example"] } }, { ended_at: null, status: "running", verdict: null }));
  // the hosts are read from the run's safety record after the first draw, so the first draw says why it paused and that it is reading
  ok(held.includes("It paused.") && held.includes("Reading the run’s blocked network requests."), "a pause says why and that its hosts are being read");
  const marked = page({ trust: "not_trusted" });
  ok(text(marked).includes("A person marked this attempt as not trusted, so it is not offered for merging.") && !text(marked).includes(lines.next) && !text(marked).includes(lines.command) && app.includes(lines.next), `untrusted work: ${text(marked).slice(0, 600)}`);
  const repos = (o: Record<string, unknown>): string => text(draw(Repos, { repos: [], tick: 0, onHandIn: () => undefined, loading: false, error: null, onRetry: () => undefined, ...o }));
  ok(repos({ loading: true }).includes("Reading the repositories") && !repos({ loading: true }).includes("No repository yet"), "loading");
  ok(repos({ error: "The Hub did not answer." }).includes("Try again") && !repos({ error: "x" }).includes("No repository yet"), "failed");
  // the page reads the work itself before it says there is none; the empty sentence is checked in a browser (control-ui.ts, "No repository yet")
  ok(repos({}).includes("Reading the repositories") && !repos({}).includes("No repository yet"), "not yet read is not called empty");
  const people = (tenancyState: string): string => text(draw(Settings, { tab: "people", who: null, tenancy: false, tenancyState }));
  ok(!people("loading").includes("not turned on") && people("error").includes("Try again") && people("ready").includes("not turned on"), "people and limits");
});

// ---- hub open: the network switch, the browsers signed in, the company sign-in and the first steps (written with them, not yet run) ----
await leg("hub open settings: the network switch reads and writes /v1/share and the card shows each address with a Copy button", async () => {
  const { NetworkView } = await view("Settings.tsx");
  const share = { on: true, port: 47821, addresses: [{ url: "http://10.0.0.5:47821", kind: "ip" }, { url: "http://loki.lan:47821", kind: "name" }], names: ["loki.lan"], encrypted: false, cert: null, sign_in: "invite", public_url: null };
  const card = (o: Record<string, unknown>, restarting = false): string => text(draw(NetworkView, { share: { ...share, ...o }, busy: false, restarting, onSwitch: () => undefined, onCert: () => undefined, onNames: () => undefined, onInvite: () => undefined }));
  const on = card({});
  for (const w of ["http://10.0.0.5:47821", "http://loki.lan:47821", "Copy", "The connection is not encrypted.", "People sign in with: Invite links", "Invite people", "Add a certificate", "Other names for this Hub"]) ok(on.includes(w), `missing: ${w} in ${on}`);
  ok(card({ on: false, addresses: [] }).includes("Only this computer can open this Hub."), "off");
  ok(card({ encrypted: true, cert: { subject: "loki.lan", ends_at: "2027-12-01T00:00:00Z" } }).includes("The connection is encrypted with your certificate."), "with a certificate");
  ok(card({ sign_in: "company" }).includes("People sign in with: Company sign-in"), "company");
  ok(card({}, true).includes("Loki Hub is restarting"), "restarting");
  const stuck = card({ problem: "Another program uses port 47822 on this computer.", addresses: [] }); ok(stuck.includes("This Hub does not answer on the network") && stuck.includes("Another program uses port 47822"), `the switch is on and the listener is not: ${stuck}`);
  const h = hub(), got = await h.ask("GET", "/v1/share");
  eq([got.status, typeof got.json.on, Array.isArray(got.json.addresses)], [200, "boolean", true], "GET /v1/share");
  const put = await h.ask("PUT", "/v1/share", { on: got.json.on });
  ok(put.status === 200 && typeof put.json.restarting === "boolean", `PUT /v1/share: ${put.status}`);
});
await leg("hub open settings: Switch on stays disabled until a good test of this draft, and a person's sign-ins name sign out everywhere", async () => {
  const { CompanyView, formOf, TestResult, SignInsPart, InviteDialog, typedDomains } = await view("Org.tsx");
  const read = (o: Record<string, unknown>) => ({ org: "acme", provider: { kind: "oidc", issuer: "https://login.example.com", client_id: "abc", client_secret: "env:S", base_url: "https://loki.example.com", default_role: "member", group_claim: "groups", group_roles: {}, redirect_uri: "https://loki.example.com/auth/callback" }, domains: [], required: false, draft: null, last_test: null, enabled: false, ...o });
  const props = (r: any, o: Record<string, unknown> = {}) => ({ read: r, form: formOf(r), dirty: false, busy: false, confirm: false, onForm: () => undefined, onSave: () => undefined, onTest: () => undefined, onOn: () => undefined, onDomains: () => undefined, onRequire: () => undefined, onConfirm: () => undefined, ...o });
  const none = draw(CompanyView, props(read({})));
  ok(/aria-disabled="true"[^>]*>Switch on</.test(none) && text(none).includes("Test the sign-in first."), "no test");
  ok(/aria-disabled="true"[^>]*>Switch on</.test(draw(CompanyView, props(read({ last_test: { at: "2026-12-22T10:00:00Z", by: "me", ok: false, error: "bad secret" } })))), "a failed test");
  const good = read({ last_test: { at: "2026-12-22T10:00:00Z", by: "me", ok: true, email: "sam@example.com", name: "Sam", groups: ["eng"], role: "member" } });
  ok(!/aria-disabled="true"[^>]*>Switch on</.test(draw(CompanyView, props(good))), "a good test");
  ok(/aria-disabled="true"[^>]*>Switch on</.test(draw(CompanyView, props(good, { dirty: true }))), "a good test, then a change");
  ok(text(draw(TestResult, { last: good.last_test })).includes("The provider says you are Sam, sam@example.com. Groups: eng. Role you would get: member."), "the result sentence");
  ok(text(draw(CompanyView, props(read({ enabled: true }), { confirm: true }))).includes("The owner link of this Hub still works: loki dashboard link"), "require asks first");
  // the address to register is in a box a person copies from, so it is read from the markup
  ok(none.includes('value="https://loki.example.com/auth/oidc/callback"'), "the redirect address to register");
  for (const w of ["Redirect address", "Role on first sign-in", "E-mail domains", "Test sign-in"]) ok(text(none).includes(w), `missing: ${w}`);
  const part = text(draw(SignInsPart, { user: "sam", name: "Sam", company: false }));
  ok(part.includes("Sign out everywhere") && part.includes("Make a sign-in link"), "the sign-ins of a person");
  ok(!text(draw(SignInsPart, { user: "sam", name: "Sam", company: true })).includes("Make a sign-in link"), "no link with a company sign-in");
  const unread = draw(InviteDialog, { org: undefined, company: null, onClose: () => undefined, onDone: () => undefined });
  ok(text(unread).includes("How people sign in here is not read") && !text(unread).includes("This Hub has no company sign-in") && /aria-disabled="true"/.test(unread), "an unread sign-in is not shown as none");
  const was = formOf(read({}));
  ok(typedDomains({ ...was, domains: "acme.example" }, was) === "acme.example" && typedDomains(was, was) === null, "Save keeps the typed domains");
});
await leg("hub open settings: browsers signed in show how and when, mark this one, and sign out everywhere asks first", async () => {
  const { SessionsView } = await view("Settings.tsx");
  const rows = [{ id: "a", kind: "browser", label: "Chrome on Mac", how: "link", created_at: "2026-12-22T09:00:00Z", last_used_at: "2026-12-22T09:30:00Z", current: true }, { id: "b", kind: "browser", label: "Firefox on Mac", how: "allowed_tab", created_at: "2026-12-22T09:10:00Z", last_used_at: null, current: false }];
  const t = (confirm: boolean): string => text(draw(SessionsView, { rows, busy: false, confirm, onOut: () => undefined, onAll: () => undefined, onConfirm: () => undefined }));
  for (const w of ["Chrome on Mac", "This browser", "Opened by loki dashboard", "Allowed from another browser", "End session", "End all owner browser sessions"]) ok(t(false).includes(w), `missing: ${w}`);
  ok(!t(false).includes("Revokes every"), "no question before the click");
  ok(t(true).includes("Revokes every Hub owner browser session."), "the question");
  const own = text(draw(SessionsView, { rows, busy: false, confirm: true, mine: true, onOut: () => undefined, onAll: () => undefined, onConfirm: () => undefined })); ok(own.includes("your account in this organisation") && !own.includes("run loki dashboard"), "a person ends their own and comes back through a sign-in");
});
await leg("hub open setup: one confirmed profile opens Goals, while optional settings and an unconfirmed profile remain distinct", async () => {
  const { SetupView } = await view("Setup.tsx");
  const p = (o: Record<string, unknown>) => ({ address: "", name: "", email: "", youDone: false, addressDone: false, busy: false, inviting: false, onAddress: () => undefined, onName: () => undefined, onEmail: () => undefined, onSaveAddress: () => undefined, onSaveYou: () => undefined, onInvite: () => undefined, onOpen: () => undefined, ...o });
  const open = (o: Record<string, unknown>): string => draw(SetupView, p(o));
  ok(!text(open({})).includes("Open the Hub"), "an incomplete profile cannot open Goals");
  const ready = text(open({ youDone: true }));
  for (const w of ["Your profile is ready", "Open the Hub", "Company sign-in", "Invite people"]) ok(ready.includes(w), `missing: ${w}`);
  const uncertain = open({ profileError: "unconfirmed", onReadProfile: () => undefined });
  ok(text(uncertain).includes("It may already exist") && text(uncertain).includes("Check original profile") &&
    /aria-disabled="true"[^>]*>Create profile</.test(uncertain), "a lost response can be checked without resubmission");
  const recovered = text(open({ fixed: true, youDone: true, recovered: true }));
  ok(recovered.includes("Open People") && !recovered.includes("Open the Hub"), "a read receipt does not restore the lost sign-in");
  const server = text(open({ address: "https://loki.example.com", fixed: true })); ok(server.includes("This address was set when the Hub was installed.") && !server.includes("Save the address"), `a Hub on a server shows its address, with nothing to save: ${server.slice(0, 300)}`);
  ok(text(open({ address: "http://loki.lan:47821" })).includes("Use an HTTPS address to encrypt the connection."), "plain address");
  ok(!text(open({ address: "https://loki.example.com" })).includes("Use an HTTPS address"), "https address");
  for (const w of ["The address people will type to reach this Hub", "Your name", "Your email address"]) ok(text(open({})).includes(w), `missing: ${w}`);
});
await leg("hub open audit: the Sign-ins filter stands for sign_in, sign_in.*, invite.use, open.*, session.*, setup.admin and computer.connect", async () => {
  const { auditFilters, SIGN_INS } = await view("Admin.tsx");
  const f = (auditFilters as any)({ people: [], actions: ["run.start"] }, {}, () => undefined).find((x: any) => x.key === "action");
  eq(f.options[0], { value: SIGN_INS, label: "Sign-ins" }, "the first option");
  eq(String(SIGN_INS).split(","), ["sign_in", "sign_in.", "invite.use", "open.", "session.", "setup.admin", "computer.connect"], "what it covers");
});

// hands: the check in the running app
const checkFacts = (o: Record<string, unknown> = {}) => ({ who: null, folder: true, stopped: false, trusted: true, other: null, cost: null, ...o });
await leg("hands check view: no button where the start would be refused, one line says why", async () => {
  const { proofRunView } = await import(join(CP, "server/routes/proof_page.ts"));
  const no = (o: Record<string, unknown>, say: string): void => { const v = proofRunView(null, checkFacts(o)); eq(v.can, [], say); eq(v.say, say, "the sentence"); };
  no({ folder: false }, "This run's folder is not on this computer, and no connected runner can check an app.");
  no({ stopped: true }, "Everything on this Hub is stopped, so nothing starts until a person lifts the stop.");
  no({ trusted: false }, "This run is marked as not trusted, so Loki does not check it.");
  no({ who: "Your role does not start work." }, "Your role does not start work.");
  eq(proofRunView(null, checkFacts()).can, ["start"], "offered");
  eq(proofRunView({ state: "running", where_at: "here", by: "sam", asked_at: "2026-12-24T00:00:00Z", note: null }, checkFacts()).can, ["stop"], "running");
  const queued = proofRunView({ state: "waiting", where_at: "runner", by: "sam", asked_at: "2026-12-24T00:00:00Z", note: "q-1" }, checkFacts({ folder: false, runner: true }));
  eq([queued.can, queued.say, queued.where], [["stop"], "Waiting for a runner to take it.", "runner"], "waiting for a runner");
  eq(proofRunView(null, checkFacts({ folder: false, runner: true })).can, ["start"], "a runner can check it");
});
await leg("hands check claim: one open check per run, and a done one allows the next", () => {
  const { Database } = require("bun:sqlite");
  const d = new Database(":memory:");
  for (const s of readFileSync(join(CP, "../drizzle/0055_proof_asks.sql"), "utf8").split("--> statement-breakpoint")) d.run(s);
  const add = (id: string): number => d.query(`insert into proof_asks (id, org_id, source_id, run_id, state, where_at, "by", asked_at) values (?, 'o', 's', 'r', 'running', 'here', 'sam', 'now') on conflict do nothing`).run(id).changes;
  eq([add("a"), add("b")], [1, 0], "two presses");
  d.run("update proof_asks set state = 'done' where id = 'a'");
  eq(add("c"), 1, "after it ended");
});
await leg("hands check stop: one signal to the recorded process, none to another program or another organisation's check", async () => {
  const { endChecks } = await import(join(CP, "server/routes/proof_page.ts"));
  const { Database } = require("bun:sqlite");
  const d = new Database(":memory:"), heard = join(T, "hands-stop.txt");
  for (const s of readFileSync(join(CP, "../drizzle/0055_proof_asks.sql"), "utf8").split("--> statement-breakpoint")) d.run(s);
  writeFileSync(heard, "");
  const child = Bun.spawn(["bash", "-c", `trap 'echo x >> "${heard}"' INT; echo ready; exec >/dev/null; while :; do sleep 0.1; done`, "loki", "app-proof", "run", "e10-stop"], { stdout: "pipe", stderr: "ignore" });
  const add = (id: string, org: string, run: string, pid: number) => d.query(`insert into proof_asks (id, org_id, source_id, run_id, state, where_at, "by", asked_at, pid) values (?, ?, 's', ?, 'running', 'here', 'sam', '2026-12-24T00:00:00.000Z', ?)`).run(id, org, run, pid);
  const at = (id: string) => (d.query("select state, note from proof_asks where id = ?").get(id) as { state: string; note: string | null });
  try {
    add("a", "acme", "e10-stop", child.pid);
    add("b", "acme", "e10-other", process.pid);
    await child.stdout.getReader().read(); // its trap is set; a child that exits first ends this wait too
    eq(endChecks(d, "beta"), [], "another organisation");
    eq(at("a").state, "running", "another organisation's check goes on");
    eq([endChecks(d, "acme"), endChecks(d, null)], [[], []], "reached");
    await Bun.sleep(500);
    eq(readFileSync(heard, "utf8"), "x\n", "one signal");
    eq([at("a").note, at("b").note], ["Stopped. Nothing new was recorded.", "Stopped. The computer that runs the check ends it in a moment."], "what is said");
  } finally { child.kill("SIGKILL"); }
  ok(readFileSync(join(CP, "server/routes/proof_page.ts"), "utf8").includes("policy: policyFor(db, k.org)"), "a runner is told which endpoints the organisation allows");
});
await leg("hands check cost: only a measured number is said, never $0 for one that was not", async () => {
  const { costSay } = await import(join(CP, "server/routes/proof_page.ts"));
  eq(costSay([null]), "What it costs is not measured here yet.", "none");
  eq(costSay([null, 0.4]), "The last check of this repository cost $0.40.", "one");
  eq(costSay([1.5, null, 0.4]), "Earlier checks of this repository cost between $0.40 and $1.50.", "two");
});
await leg("hands check card: no button when nothing can be started, and no word of a folder", async () => {
  const { AppProofCard } = await view("AppProof.tsx");
  const card = (can: string[]): string => draw(AppProofCard, { a: { proof: null, problem: null, videos: 0, page: null, reach: "network" }, busy: false, msg: null, origin: "", onShare: () => undefined, onUnshare: () => undefined, check: { can, state: "none", where: null, say: "Your role does not start work.", cost: null, by: null, asked_at: null } });
  eq(card([]), "", "a check nobody here can start and that never ran draws nothing"); // plant: AppProof.tsx draws the line of a check with an empty `can`
  ok(text(card(["start"])).includes("Check it in the running app"), "the button");
  ok(!readFileSync(join(CP, "server/routes/proof_page.ts"), "utf8").includes("in its folder"), "no road to a terminal");
});
await leg("left hub screens: the added person, the handed goal, the plan's limit, a Hub without the links route, and the endpoints heading", async () => {
  const { InviteDialog, PersonGoal } = await view("Org.tsx"), { PlanText } = await view("AppDoor.tsx"), { notServed } = await view("JourneyLinks.tsx") as { notServed: (s: number, c?: string) => boolean }, { Endpoints } = await view("Admin.tsx");
  const none = (): undefined => undefined;
  // plant: InviteDialog promises the company sign-in with no condition
  ok(text(draw(InviteDialog, { org: undefined, company: true, onClose: none, onDone: none })).includes("Where your identity provider adds people here, they are refused until it gives them access too."), "a provisioned sign-in is promised");
  // plant: PersonGoal names a goal by its repository alone
  const goal = draw(PersonGoal, { item: { id: "i1", repo: "github.com/acme/shop", state: "queued", updated_at: "2026-12-22T10:00:00Z", request: { by: "user:mia@acme", brief: "Add a Save button\nand more" } }, name: "Mia", others: [], busy: false, onPriority: none, onHandOver: none });
  ok(goal.includes("Add a Save button") && goal.includes("Hand acme/shop: Add a Save button to") && !goal.includes("and more"), "two goals of one repository look alike");
  // plant: PlanText drops the exposure sentence
  const plan = { target: "web", environment: "production", provider: "x", commit: "4f1c2ab9d0e8", keys_from: "", ok: true, changes: [], note: "", tried: { adapter: "x", mark: "not run", words: "", against: null, checked_at: null }, exposure: "A limited stage of 5 percent, which this provider cannot enforce." };
  ok(text(draw(PlanText, { plans: [plan] })).includes(plan.exposure), "the exposure limit is not shown");
  // plant: JourneyLinks says "not allowed" for every 404
  eq([notServed(404), notServed(404, "route_not_served"), notServed(404, "repo_not_found"), notServed(403)], [true, true, false, false], "which answers draw nothing");
  // plant: Endpoints heads its part with h2
  ok(draw(Endpoints, { endpoints: [], onSet: none }).includes("<h3>Places Loki may reach</h3>"), "the heading level");
});
await leg("left hub screens: one press for the signer's key reads the route once and saves that reply", async () => {
  const { signerKey } = await view("WorkDetail.tsx") as { signerKey: (s: string, r: string) => Promise<{ t: string; bad: boolean }> };
  const g = globalThis as unknown as Record<string, unknown>, was = { fetch: g.fetch, document: g.document };
  let reads = 0;
  const saved: string[] = [];
  g.fetch = async () => { reads++; return new Response(JSON.stringify({ state: "trusted", say: `reply ${reads}`, kid: "k" }), { headers: { "content-type": "application/json" } }); };
  g.document = { createElement: () => ({ set download(n: string) { saved.push(n); }, click: () => undefined, remove: () => undefined }), body: { appendChild: () => undefined } };
  try {
    eq([await signerKey("s", "r1"), reads, saved], [{ t: "reply 1", bad: false }, 1, ["signer-key-r1.jwk"]], "one read, one save"); // plant: signerKey downloads the path a second time
  } finally { g.fetch = was.fetch; g.document = was.document; }
});

await leg("a handed goal shows its words and who had it before, and a team's spend links to its runs", async () => {
  const { HandedGoalRow } = await view("Home.tsx"), { teamRuns } = await view("TeamPools.tsx");
  const goal = { id: "g", repo: "github.com/acme/api", request: { brief: "Ship the export" }, handover: { from: "bo", by: "ada", at: "2026-12-02T00:00:00Z" } };
  const shown = text(draw(HandedGoalRow, { goal, passed: [{ from: "al", to: "bo", at: "2026-12-01T00:00:00Z" }, { from: "bo", to: "cy", at: "2026-12-02T00:00:00Z" }, { from: "dee", to: "eve", at: "2026-12-03T00:00:00Z" }] }));
  ok(shown.includes("Ship the export") && shown.includes("Before that: from al to bo") && !shown.includes("from bo to cy") && !shown.includes("from dee to eve"), shown);
  ok(text(draw(HandedGoalRow, { goal, passed: "unread" })).includes("Earlier handovers could not be read."), "an unread history says so");
  eq((teamRuns as (...a: string[]) => string)("core", "2026-12", "2026-12-30", "acme"), "#montrics?period=dates&from=2026-12-01&to=2026-12-30&team=core&org=acme", "the rows of the team's month");
});

await leg("925: the public page says what the change reaches in counts, with no name or path, and unknown as unknown", async () => {
  const { publicProof, proofHtml } = await import(join(CP, "server/routes/proof_page.ts"));
  const proof: any = { run_id: "e10-r1", head_sha: null, url_live: null, lines: [], safety: null, label: "NOT_PROVEN", made_at: "2026-12-20T12:00:00Z" };
  const reach: any = { systems: null, counts: { units: 3, dependents: null, unread: 1, elsewhere: 2 }, needs_yes: [], unread: [{ kind: "abap", file: "src/secret_name.abap", line: 1, why: "not parsed" }], elsewhere: [], removed: [], units: [], left_out: 0 };
  const view = publicProof(proof, { label: null, label_version: null }, { app: "acme/shop", folders: [], videos: false, transcript: () => null, reach });
  const t = text(proofHtml(view, () => null));
  for (const w of ["Systems: unknown.", "Units the change touches: 3.", "Dependents: unknown.", "Needs a person's yes: unknown.", "Not read", "In what the change reaches: 1."]) ok(t.includes(w), `missing: ${w} in ${t}`);
  ok(!t.includes("secret_name"), "no path of the repository");
});
await leg("versions page: a repository with no version says so, and a person's Start that failed is said", async () => {
  const { readSay, startSay } = (await view("Estate.tsx")) as any;
  eq(readSay({ repo: "a/b", facts: [], at: "", failed: true, not_read: "x" }), ["no version read", "The last reading of this repository failed.", "Not read: x"], "the row");
  eq(startSay({ started: { state: "failed", by: "ada", note: "no room." }, alone: null }), "The last start, by ada, failed: no room.", "a failed start");
  eq(startSay({ started: { state: "started", by: "ada", note: null } }), null, "a start that opened says nothing");
});

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
