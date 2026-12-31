import "./home-guard.ts";
// Settings, Connections through the real Hub app with a stub loki binary that answers the JSON of `doctor --parts` and `control notify test`.
// What each leg holds to (a leg turns red only on its own plant):
//   K1 the list joins the parts with what the Hub stored, in the six groups; a viewer token gets 403 and an admin and the owner get rows
//   K2 Test stores when the part last answered (and that it did not), and the next list shows it
//   K3 Remove then Put back round trip through the loki command, the actions change with them, and removed_by is the actor
//   K4 a default part offers no remove, and asking to remove it changes nothing
//   K5 a bad kind or name runs nothing (the stub's own log stays empty), and a viewer or an agent changes nothing
//   K6 output that is not the JSON of the parts is a 502 with one sentence, never an invented row; no key value ever appears
//   K7 the notice test returns one result per channel, and one channel when asked for one
//   K9 a key handed over for one connection is kept in the key store, never in an answer, a list, an audit row or a test note; Test uses it; Test all runs every test; forgetting it is one call
// Plants (each restored): routes/connections.ts actions with remove offered to a default part -> K4; NAME_RE removed from target() -> K5; rowsOf without the stored join -> K1/K2.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const scratch = process.argv[3]!;
const cp = `${root}/packages/control-plane/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
type App = ReturnType<typeof createApp>;
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };

// The stub loki: one script, its state in files beside it. BREAK makes the list answer something that is not JSON.
const dir = join(scratch, "stub");
const state = join(dir, "state");
mkdirSync(state, { recursive: true });
const log = join(dir, "calls.log");
writeFileSync(log, "");
const bin = join(dir, "loki");
const part = (id: string, def: boolean, removable: boolean, extra = "") => `{"id":"${id}","contract":"${id.split("/")[0]}","adapter":"${id.split("/")[1]}","title":"Part ${id}","default":${def},"stand_in":true,"can":["does one thing"],"cannot":[{"call":"other","why":"not on a stand-in"}],"key_where":"the file ~/.loki/keys","secret_names":["SECRET_NAME"],"mark":"stand-in","against":"a local stand-in","checked_at":"2026-12-22T00:00:00.000Z","loki_version":"13.11.0","failed":[],"removable":${removable},"remove_instead":null,"off":OFF_${id.replace(/[^a-z]/g, "_")}${extra}}`;
const ids: [string, boolean, boolean][] = [["code-host/git", true, true], ["deploy/gitops", false, true], ["notices/webhook", false, true], ["notices/slack", false, true], ["model/endpoint", false, false]];
const offVar = (id: string) => `OFF_${id.replace(/[^a-z]/g, "_")}`;
writeFileSync(bin, `#!/bin/sh
echo "$@" >> '${log}'
S='${state}'
off() { [ -f "$S/$(echo "$1" | tr / _)" ] && echo true || echo false; }
if [ -f "$S/BREAK" ]; then echo "not json at all"; exit 0; fi
case "$1 $2" in
  "doctor --parts")
    if [ "$3" = "--json" ]; then
${ids.map(([id]) => `      ${offVar(id)}=$(off ${id})`).join("\n")}
      echo '{"version":"13.11.0","parts":['
      ${ids.map(([id, d, r], i) => `${i ? "echo ','; " : ""}printf '%s' "${part(id, d, r).replace(/"/g, '\\"').replace(new RegExp(`OFF_${id.replace(/[^a-z]/g, "_")}`), `$${offVar(id)}`)}"`).join("\n      ")}
      echo ']}'
      exit 0
    fi
    id="$3"
    case "$4" in
      --test) if [ -f "$S/NOTCALLED" ]; then echo "{\\"id\\":\\"$id\\",\\"ok\\":true,\\"called\\":false,\\"note\\":\\"nothing is missing\\",\\"at\\":\\"2026-12-22T01:00:00.000Z\\"}"; elif [ "$id" = "deploy/gitops" ]; then echo "{\\"id\\":\\"$id\\",\\"ok\\":false,\\"note\\":\\"the stand-in did not answer\\",\\"at\\":\\"2026-12-22T01:00:00.000Z\\"}"; else echo "{\\"id\\":\\"$id\\",\\"ok\\":true,\\"note\\":\\"answered on a stand-in\${SECRET_NAME:+ $SECRET_NAME}\\",\\"at\\":\\"2026-12-22T01:00:00.000Z\\"}"; fi ;;
      --off) case "$id" in code-host/git) echo "{\\"id\\":\\"$id\\",\\"off\\":false,\\"ok\\":false,\\"note\\":\\"$id is the default and stays on\\"}" ;; *) touch "$S/$(echo "$id" | tr / _)"; echo "{\\"id\\":\\"$id\\",\\"off\\":true,\\"ok\\":true,\\"note\\":\\"$id was removed\\"}" ;; esac ;;
      --on) rm -f "$S/$(echo "$id" | tr / _)"; echo "{\\"id\\":\\"$id\\",\\"off\\":false,\\"ok\\":true,\\"note\\":\\"$id is back\\"}" ;;
    esac ;;
  "deliver undo") echo '{"ok":true,"say":"ann took production back."}' ;;
  "control notify")
    if [ "$4" = "--channel" ]; then
      echo "{\\"results\\":[{\\"channel\\":\\"$5\\",\\"outcome\\":\\"delivered\\",\\"note\\":\\"sent to a local stand-in\\",\\"at\\":\\"2026-12-22T01:00:00.000Z\\",\\"stand_in\\":true}],\\"none_set\\":false}"
    else
      echo '{"results":[{"channel":"webhook","outcome":"delivered","note":"sent to a local stand-in","at":"2026-12-22T01:00:00.000Z","stand_in":true},{"channel":"slack","outcome":"failed","note":"the stand-in refused","at":"2026-12-22T01:00:01.000Z","stand_in":true}],"none_set":false,"silent":[{"channel":"email","note":"it is set, and it was removed"},{"channel":7}]}'
    fi ;;
esac
`);
chmodSync(bin, 0o755);
const calls = (): string[] => readFileSync(log, "utf8").split("\n").filter(Boolean);

const a = createApp({ dbPath: ":memory:", token: "owner-token", tenancy: true, owner: "me", startBin: bin, answerDir: join(scratch, "answers") }) as App;
tn.createOrg(a.db, { id: "red" });
tn.addProjectRepos(a.db, { orgId: "red", repos: ["red/api"] });
const tokens: Record<string, string> = {};
for (const [u, role] of [["ann", "admin"], ["vic", "viewer"]] as const) {
  tn.createUser(a.db, { id: u });
  tn.setMembership(a.db, { orgId: "red", userId: u, role });
  tokens[u] = tn.createToken(a.db, { orgId: "red", name: u, userId: u }).token;
}
async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text), text }; } catch { return { status: r.status, body: text, text }; }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const row = (b: any, id: string) => b.rows.find((r: any) => r.id === id);
const GROUP_TITLES = ["Where the code lives", "Where apps go", "Databases", "Where keys are kept", "Where you are told", "Model endpoints", "When work starts by itself"];

// K1
const viewer = await call("GET", "/v1/connections", tokens.vic!);
const admin = await call("GET", "/v1/connections", tokens.ann!);
const owner = await call("GET", "/v1/connections", "owner-token");
say("K1 a viewer token is refused", viewer.status === 403, viewer);
say("K1 an admin and the owner get the rows", admin.status === 200 && owner.status === 200 && admin.body.rows.length === 5 && owner.body.rows.length === 5, [admin.status, owner.status]);
say("K1 the seven groups come in the order and words of the page", JSON.stringify(admin.body.groups?.map((g: any) => g.title)) === JSON.stringify(GROUP_TITLES), admin.body.groups);
const git = row(admin.body, "code-host/git"), gitops = row(admin.body, "deploy/gitops");
say("K1 a row carries its words and mark, and never a secret name or value", git?.mark_words === "passed on a test copy" && git.key_where === "the file ~/.loki/keys" && !admin.text.includes("SECRET_NAME") && typeof admin.body.read_at === "string", git);
say("K1 before any test a row has no answer", gitops?.last_answered_at === null && gitops.last_answer === null, gitops);

// K2
const t1 = await call("POST", "/v1/connections/deploy/gitops/test", tokens.ann!, {});
await wait(3100);
const after = row((await call("GET", "/v1/connections", tokens.ann!)).body, "deploy/gitops");
say("K2 Test returns what the part said and stores that it did not answer", t1.status === 200 && t1.body.ok === false && t1.body.id === "deploy/gitops" && after.last_answer === "did not answer" && after.last_note === "the stand-in did not answer" && typeof after.last_answered_at === "string", [t1.body, after]);
const t2 = await call("POST", "/v1/connections/notices/webhook/test", tokens.ann!, {});
say("K2 Test of a notice channel runs the notice test for that channel only", t2.status === 200 && t2.body.ok === true && calls().some((l) => l === "control notify test --channel webhook --json"), [t2, calls()]);
const vt = await call("POST", "/v1/connections/deploy/gitops/test", tokens.vic!, {});
say("K2 a viewer cannot Test", vt.status === 403, vt);

writeFileSync(join(state, "NOTCALLED"), "");
const quiet = await call("POST", "/v1/connections/code-host/git/test", tokens.ann!, {}), kept = row((await call("GET", "/v1/connections", tokens.ann!)).body, "code-host/git");
rmSync(join(state, "NOTCALLED"));
say("K2 a part that was only looked at, not called, is never stored or answered as one that passed", quiet.status === 200 && quiet.body.called === false && kept.last_answer === "not called" && kept.last_note === "nothing is missing", [quiet.body, kept]);

// K3
const before = row(admin.body, "deploy/gitops");
say("K3 a removable part offers test and remove", JSON.stringify(before.actions) === JSON.stringify(["test", "remove"]), before.actions);
const rm = await call("DELETE", "/v1/connections/deploy/gitops", tokens.ann!, {});
say("K3 Remove answers the command's own sentence", rm.status === 200 && rm.body.off === true && rm.body.note === "deploy/gitops was removed", rm);
await wait(10);
const gone = row((await call("GET", "/v1/connections", tokens.ann!)).body, "deploy/gitops");
const stored = a.db.$client.query("select removed_by r, removed_at t from connections where id = 'deploy/gitops'").get() as any;
say("K3 the row is off, offers put back only, and who removed it is kept", gone.off === true && JSON.stringify(gone.actions) === JSON.stringify(["test", "put_back"]) && stored.r !== "" && stored.r !== null && stored.t !== null, [gone.actions, stored]);
const back = await call("POST", "/v1/connections/deploy/gitops/restore", tokens.ann!, {});
const home = row((await call("GET", "/v1/connections", tokens.ann!)).body, "deploy/gitops");
const stored2 = a.db.$client.query("select removed_by r, removed_at t from connections where id = 'deploy/gitops'").get() as any;
say("K3 Put back round trips and clears who removed it", back.status === 200 && back.body.off === false && home.off === false && JSON.stringify(home.actions) === JSON.stringify(["test", "remove"]) && stored2.r === null && stored2.t === null, [back.body, home.actions, stored2]);

// K4
say("K4 a default part offers test and nothing else", JSON.stringify(git.actions) === JSON.stringify(["test"]), git.actions);
const rd = await call("DELETE", "/v1/connections/code-host/git", tokens.ann!, {});
const still = row((await call("GET", "/v1/connections", tokens.ann!)).body, "code-host/git");
say("K4 asking to remove a default part changes nothing", rd.status === 409 && still.off === false && !a.db.$client.query("select 1 from connections where id = 'code-host/git' and removed_at is not null").get(), [rd, still]);

say("K4 a model endpoint offers no Test, because only a person can name its address", JSON.stringify(row(admin.body, "model/endpoint")?.actions) === "[]", row(admin.body, "model/endpoint"));

// K5
const nf = calls().length;
const far = await Promise.all([["DELETE", "/v1/connections/deploy/gitops"], ["POST", "/v1/connections/deploy/gitops/test"], ["POST", "/v1/connections/deploy/gitops/restore"], ["POST", "/v1/notices/test"]].map(async ([m, p]) => (await a.app.fetch(new Request(`http://127.0.0.1${p}`, { method: m, headers: { host: "127.0.0.1", origin: "https://other.example", authorization: "Bearer owner-token", "content-type": "application/json" }, body: "{}" }), LOOP)).status));
say("K5 a page of another site is refused on every act, and the binary is not run", far.every((s) => s === 403) && calls().length === nf, [far, calls().slice(nf)]);
const n0 = calls().length;
const bad = [["DELETE", "/v1/connections/Deploy/gitops"], ["DELETE", "/v1/connections/deploy/git%20ops"], ["POST", "/v1/connections/deploy/..%2Fx/test"], ["POST", "/v1/connections/nothing/gitops/test"], ["POST", "/v1/connections/deploy/a;b/restore"], ["DELETE", "/v1/connections/deploy/-x$(id)"]] as const;
const answers = [];
for (const [m, p] of bad) answers.push((await call(m, p, tokens.ann!, {})).status);
const vr = await call("DELETE", "/v1/connections/notices/slack", tokens.vic!, {});
const nopass = await call("POST", "/v1/notices/test", tokens.ann!, { channel: "web hook;x" });
say("K5 a bad kind or name is refused and the binary is not run", answers.every((s) => s === 404 || s === 400) && nopass.status === 400 && calls().length === n0, [answers, nopass.status, calls().slice(n0)]);
say("K5 a viewer's remove runs nothing", vr.status === 403 && calls().length === n0, [vr.status, calls().slice(n0)]);

// K7
const nt = await call("POST", "/v1/notices/test", tokens.ann!, {});
const one = await call("POST", "/v1/notices/test", tokens.ann!, { channel: "slack" });
const nv = await call("POST", "/v1/notices/test", tokens.vic!, {});
say("K7 the notice test returns one result per channel", nt.status === 200 && nt.body.results.length === 2 && nt.body.none_set === false && nt.body.results[1].outcome === "failed" && JSON.stringify(nt.body.silent) === '[{"channel":"email","note":"it is set, and it was removed"}]' && one.body.results.length === 1 && one.body.results[0].channel === "slack" && nv.status === 403, [nt.body, one.body, nv.status]);

// K6
writeFileSync(join(state, "BREAK"), "");
await wait(3100);
const broke = await call("GET", "/v1/connections", tokens.ann!);
const brokeTest = await call("POST", "/v1/connections/deploy/gitops/test", tokens.ann!, {});
const brokeNotice = await call("POST", "/v1/notices/test", tokens.ann!, {});
say("K6 output that is not the parts JSON is a 502 with one sentence and no rows", broke.status === 502 && typeof broke.body.error === "string" && broke.body.rows === undefined && brokeTest.status === 502 && brokeNotice.status === 502, [broke, brokeTest.status, brokeNotice.status]);

// K8: with a second organisation beside theirs, an admin neither reads nor changes the machine's parts, and nothing is run; the owner still does
rmSync(join(state, "BREAK"));
await wait(3100);
tn.createOrg(a.db, { id: "blue" });
const n8 = calls().length;
const shared = [await call("GET", "/v1/connections", tokens.ann!), await call("DELETE", "/v1/connections/deploy/gitops", tokens.ann!, {}), await call("POST", "/v1/notices/test", tokens.ann!, {})];
say("K8 with two organisations an admin of one is refused and the binary is not run", shared.every((r) => r.status === 403 && /only its owner/.test(r.body.error)) && calls().length === n8, shared);
say("K8 the owner still reads the rows", (await call("GET", "/v1/connections", "owner-token")).status === 200, "owner");
// K9
const KEY = "sk-test-0123456789abcdefghij";
const k0 = await call("PUT", "/v1/connections/code-host/git/key", "owner-token", { value: "" });
const k1 = await call("PUT", "/v1/connections/code-host/git/key", "owner-token", { value: "two\nlines" });
const kv = await call("PUT", "/v1/connections/code-host/git/key", tokens.vic!, { value: KEY });
const kn = await call("PUT", "/v1/connections/model/nothing/key", "owner-token", { value: KEY });
say("K9 an empty or many-line key, a viewer, and a part that is not there are each refused, and nothing is kept", k0.status === 400 && k1.status === 400 && kv.status === 403 && kn.status === 404 && !existsSync(join(HOME, ".loki", "secrets")), [k0.status, k1.status, kv.status, kn.status]);
const kp = await call("PUT", "/v1/connections/code-host/git/key", "owner-token", { value: KEY });
say("K9 the key is kept and tested, and the answer holds neither the key nor the name of its setting", kp.status === 200 && kp.body.kept === true && kp.body.test?.ok === true && !kp.text.includes(KEY) && !kp.text.includes("SECRET_NAME") && /\[kept\]/.test(kp.body.test.note), kp);
const kl = await call("GET", "/v1/connections", "owner-token");
const audits = JSON.stringify(a.db.$client.query("select * from actions").all());
say("K9 the list says a key is kept and never gives it back; no audit row holds it", row(kl.body, "code-host/git")?.key_kept === true && row(kl.body, "deploy/gitops")?.key_kept === false && !kl.text.includes(KEY) && !audits.includes(KEY) && /connection\.key/.test(audits), [row(kl.body, "code-host/git"), audits.length]);
const kd = readFileSync(join(HOME, ".loki", "secrets", "connections", "code-host-git.key.json"), "utf8");
say("K9 the key sits in the key store as one document of the Hub's own", kd.includes(KEY), kd.slice(0, 40));
const all = await call("POST", "/v1/connections/test", "owner-token", {});
say("K9 Test all runs every part that can be tested, one after another, and one that fails does not stop the others", all.status === 200 && JSON.stringify(all.body.results.map((r: any) => r.id).sort()) === JSON.stringify(["code-host/git", "deploy/gitops", "notices/slack", "notices/webhook"]) && all.body.results.find((r: any) => r.id === "deploy/gitops").ok === false && all.body.results.find((r: any) => r.id === "code-host/git").ok === true && !all.text.includes(KEY), all.body);
const va = await call("POST", "/v1/connections/test", tokens.vic!, {});
say("K9 a viewer cannot Test all", va.status === 403, va.status);
const kf = await call("DELETE", "/v1/connections/code-host/git/key", "owner-token", {});
const kl2 = await call("GET", "/v1/connections", "owner-token");
say("K9 forgetting the key leaves none kept", kf.status === 200 && kf.body.kept === false && row(kl2.body, "code-host/git")?.key_kept === false && !existsSync(join(HOME, ".loki", "secrets", "connections", "code-host-git.key.json")), [kf.body, row(kl2.body, "code-host/git")]);

// K10 a change taken back from production is told once
const { tellDelivery } = await import(`${cp}/server/notices.ts`);
const got: string[] = [];
const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { got.push(await req.text()); return new Response("ok"); } });
const toldRows = () => a.db.$client.query("select outcome from notice_record where question_key like 'delivery:taken:%'").all() as { outcome: string }[];
const own = tn.tenantOf(a.db, null) ?? "";
const env = { LOKI_NOTIFY_ORDER: "webhook", LOKI_WEBHOOK_URL: `http://127.0.0.1:${hook.port}/x`, LOKI_WEBHOOK_SECRET: "stand-in-secret", LOKI_CONTROL_PUBLIC_URL: "http://127.0.0.1:1" };
const step = { repo: "red/api", change: "4", state: "taken_back", say: "A journey failed twice after this change went live.", by: null };
await tellDelivery(a.db, own, step, {});
say("K10 with no channel nothing is sent and no row is written", got.length === 0 && toldRows().length === 0, [got, toldRows()]);
await tellDelivery(a.db, own, { ...step, state: "live" }, env);
await tellDelivery(a.db, "red", step, env);
say("K10 another state, or an organisation that is not the Hub owner's, sends nothing", got.length === 0 && toldRows().length === 0, [got, toldRows()]);
await tellDelivery(a.db, own, { ...step, title: "Outside title" } as typeof step, env);
await tellDelivery(a.db, own, { ...step, say: "Said another way." }, env);
say("K10 a taken back change is told once", got.length === 1 && toldRows().filter((r) => r.outcome === "delivered").length === 1, [got, toldRows()]);
say("K10 the notice links the Hub's page and holds no title", got[0]?.includes("http://127.0.0.1:1/#needs") && got[0].includes("No repair was started.") && !got[0].includes("Outside title"), got[0]);

// K11 a take-back a person pressed is told too, and the press and the pass together tell it once
const pressed = { repo: "red/api", change: "5", state: "taken_back", say: "ann took production back.", by: "ann" };
await tellDelivery(a.db, own, pressed, env);
say("K11 a person's take-back names the person", got.length === 2 && got[1]?.includes("ann") && got[1].includes("A change was taken back from production"), got);
await tellDelivery(a.db, own, { ...pressed, say: "Said by the pass.", by: null }, env);
say("K11 the pass after the press does not tell it again", got.length === 2 && a.db.$client.query("select 1 from notice_record where outcome = 'delivered' and question_key like 'delivery:taken:red/api:5:%'").all().length === 1, [got, toldRows()]);
await Promise.all([tellDelivery(a.db, own, { ...pressed, change: "6" }, env), tellDelivery(a.db, own, { ...pressed, change: "6", by: null }, env)]);
say("K11 two at once tell it once", got.length === 3, got);
// plant: tellDelivery without its notAllBack half (a take-back that was refused is told to nobody)
const { NOT_ALL_BACK, newRecord, readRecords, writeRecord } = await import(join(cp, "../../../loki-ts/src/ship/deliver.ts"));
for (const say of [`${NOT_ALL_BACK} the target refused.`, "Delivery is off for this repository."]) await tellDelivery(a.db, own, { repo: "red/api", change: "9", state: "stopped", say, by: null }, env);
say("K11 a take-back that was refused is told as not taken back whole, and another stop is not told", got.length === 4 && got[3]?.includes("A change could not be taken back whole") && !got[3].includes("was taken back from production"), got);
got.pop();
// the press itself, on a checkout of a repository of the Hub owner's organisation
const checkout = join(scratch, "tool");
mkdirSync(checkout, { recursive: true });
for (const argv of [["init", "-q"], ["remote", "add", "origin", "https://github.com/me/tool.git"]]) Bun.spawnSync(["git", "-C", checkout, ...argv]);
const { localRepos } = await import(`${cp}/db/schema.ts`);
a.db.insert(localRepos).values({ sourceId: "src-me-tool", realpath: checkout, name: "tool", discoveredAt: "2026-12-01T00:00:00Z" }).run();
const { shipRecordDir } = await import(`${root}/loki-ts/src/ship/ledger.ts`);
const records = shipRecordDir(checkout, process.env);
const repo = "me/tool";
for (const [change, state] of [["7", "taken_back"], ["8", "watching"]] as const) {
  const ids = { goal: null, work: null, run: null, session: null };
  const r = newRecord({ repo, change, pr_url: `https://github.com/${repo}/pull/${change}`, branch: "loki/x", base: "main", title: "A change",
    head: null, run_id: null, ids, trace_id: null, targets: ["web"], now: new Date("2026-12-01T00:00:00Z") });
  r.state = state;
  const line = state === "taken_back" ? `ann took production back. Change ${change}.` : `Change ${change} is still live.`;
  r.steps.push({ n: 0, at: r.opened_at, state, act: state === "taken_back" ? "take_back" : null, by: "ann", say: line,
    ok: true, undo: null, undone: false, ids, trace_id: null });
  writeRecord(records, r, "create");
}
const loaded = readRecords(records);
say("K11 the Hub can read both delivery records", loaded.unreadable === 0 && loaded.length === 2 && loaded[0]?.state === "taken_back" && loaded[1]?.state === "watching", [loaded.unreadable, loaded.length]);
Object.assign(process.env, env);
const press = async (change: string) => {
  const response = await call("POST", "/v1/ship/delivery/undo", "owner-token", { repo, change, step: 0 });
  // The route queues the notice without waiting. Join the same per-change queue with no channel so only the route can send.
  await tellDelivery(a.db, own, { ...pressed, repo, change, say: "No channel." }, {});
  return response;
};
const toolRows = () => a.db.$client.query("select question_key, outcome from notice_record where question_key like 'delivery:taken:me/tool:%'").all() as { question_key: string; outcome: string }[];
const first = await press("7"), sent = toolRows();
say("K11 the press of a take-back sends one notice", first.status === 200 && got.length === 4 && got[3]?.includes("Change 7.") &&
  sent.length === 1 && sent[0]?.outcome === "delivered" && sent[0].question_key.startsWith("delivery:taken:me/tool:7:"), [first, got.slice(3), sent]);
const second = await press("7"), live = await press("8");
say("K11 a second press, or an undo that left the change live, sends none", second.status === 200 && live.status === 200 && got.length === 4 &&
  JSON.stringify(toolRows()) === JSON.stringify(sent), [second.status, live.status, got.slice(3), toolRows()]);
// A 200 from the stub alone cannot authorize a notice. The old abbreviated record lacks the fields the reader checks.
writeFileSync(join(records, "deliver", "9.json"), JSON.stringify({ v: 1, change: "9", state: "taken_back", targets: [], done: [],
  steps: [{ by: "ann", say: "ann took production back. Change 9." }] }));
const damaged = await press("9");
say("K11 a successful command with an unreadable record sends no notice", damaged.status === 200 && readRecords(records).unreadable === 1 &&
  got.length === 4 && JSON.stringify(toolRows()) === JSON.stringify(sent), [damaged.status, got.slice(3), toolRows()]);

// K12 the same owner/name on a second code host. plant: noticeName answering owner/name for every host, or repairSaid read for a named host
const { noticeName } = await import(`${cp}/server/notices.ts`);
const { recordAction } = await import(`${cp}/server/audit.ts`);
const elsewhere = "ghe.example.test/red/api";
say("K12 github.com and the GH_HOST server stay owner/name, another server is named with its host",
  noticeName("github.com/red/api", env) === "red/api" && noticeName(elsewhere, env) === elsewhere && noticeName(elsewhere, { ...env, GH_HOST: "ghe.example.test" }) === "red/api",
  [noticeName("github.com/red/api", env), noticeName(elsewhere, env)]);
recordAction(a.db.$client, { actor: "loki", kind: "delivery.repair", target: "red/api#40", result: "ok", org: own, detail: JSON.stringify({ say: "A repair was started for this one." }) });
const toldBefore = got.length, both = { ...step, change: "40" };
await tellDelivery(a.db, own, { ...both, name: noticeName("github.com/red/api", env) }, env);
await tellDelivery(a.db, own, { ...both, name: noticeName(elsewhere, env) }, env);
const keys = a.db.$client.query("select question_key from notice_record where question_key like '%red/api:40:%' order by question_key").all().map((r: any) => String(r.question_key).split(":40:")[0]);
say("K12 both are told, each under its own key, and the second says its host in the Repository line", got.length === toldBefore + 2 &&
  JSON.stringify(keys) === JSON.stringify([`delivery:taken:${elsewhere}`, "delivery:taken:red/api"]) && got[toldBefore + 1]?.includes(`"Repository":"${elsewhere}"`), [keys, got.slice(toldBefore)]);
say("K12 the repair recorded under owner/name is said for github.com, and not claimed for the other server", got[toldBefore]?.includes("A repair was started for this one.") &&
  got[toldBefore + 1]?.includes("repairs are recorded without the code host") && !got[toldBefore + 1].includes("A repair was started for this one."), got.slice(toldBefore));
const was = got.length, older = { ...step, change: "41" }; // told before the upgrade under owner/name alone
await tellDelivery(a.db, own, { ...older, name: "red/api" }, env);
await tellDelivery(a.db, own, { ...older, name: noticeName(elsewhere, env) }, env);
await tellDelivery(a.db, own, { ...older, name: noticeName(elsewhere, env) }, env);
say("K12 one told under owner/name before is told once more under its host, then not again", got.length === was + 2 && got.at(-1)?.includes(`"Repository":"${elsewhere}"`), got.slice(was));
for (const k of Object.keys(env)) delete process.env[k];
hook.stop(true);

console.log(`DONE ${existsSync(bin) ? "stub ran" : "no stub"}`);
